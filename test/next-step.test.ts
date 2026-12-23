import type { AgentDriver } from '../src/drivers/types.ts'
import type { FakeGitHub } from './fixtures/fake-github.ts'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runCli } from '../src/cli.ts'
import { err } from '../src/types.ts'
import { fakeGitHub } from './fixtures/fake-github.ts'

let github: FakeGitHub

beforeEach(async () => {
  github = await fakeGitHub({ 'a.ts': 'export const a = 1\n' }, { 'a.ts': 'export const a = 2\n' })
})

afterEach(() => github.remove())

async function run(args: string[], cwd = github.checkout) {
  let out = ''
  let errOut = ''
  let agentRuns = 0
  const driver: AgentDriver = {
    id: 'claude',
    probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'Fixture' }),
    run: async () => {
      agentRuns++
      return err({ _tag: 'Permanent', message: 'The agent ran.' })
    },
    resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
  }
  const code = await runCli(args, {
    cwd,
    env: github.env,
    platform: 'linux',
    probeSandbox: () => true,
    drivers: [driver],
    stdout: (text) => { out += text },
    stderr: (text) => { errOut += text },
  })
  return { code, out, errOut, agentRuns }
}

/** The commands that a person can copy. One clear step means one command. */
const commands = (out: string) => out.split('\n').filter(line => line.startsWith('  npx ')).map(line => line.trim())

describe('review with nothing to review', () => {
  it('names the newest open pull request of this person', async () => {
    github.state.mine = [
      { number: 12, title: 'Add \u001B[31mexport', isCrossRepository: false },
      { number: 9, title: 'Older', isCrossRepository: false },
    ]
    await github.save()
    const { code, out, agentRuns } = await run(['review'])
    expect(code).toBe(0)
    expect(out).toContain('No changes to review')
    expect(out).toContain('#12, "Add')
    expect(out).not.toContain('\u001B')
    expect(commands(out)).toEqual(['npx pulldemon review --pr 12'])
    expect(agentRuns).toBe(0)
    expect(await github.calls()).toContainEqual(expect.stringContaining('-R acme/app'))
  })

  it('skips a pull request from a fork, because a login never reviews one', async () => {
    github.state.mine = [
      { number: 12, title: 'From my fork', isCrossRepository: true },
      { number: 9, title: 'Here', isCrossRepository: false },
    ]
    await github.save()
    expect(commands((await run(['review'])).out)).toEqual(['npx pulldemon review --pr 9'])
  })

  it.each(['not signed in', 'no pull request'])('names the latest commit when there is %s', async (reason) => {
    if (reason === 'no pull request')
      github.state.mine = []
    await github.save()
    github.git(github.checkout, 'commit', '-q', '--allow-empty', '-m', 'chore: second')
    github.git(github.checkout, 'push', '-q', github.server, 'main')
    github.git(github.checkout, 'fetch', '-q', github.server, 'main:refs/remotes/origin/main')
    const { out } = await run(['review'])
    expect(out).not.toContain('gh auth login')
    expect(commands(out)).toEqual(['npx pulldemon review --base HEAD~1'])
  })

  it('asks for a change when the project has one commit', async () => {
    const { code, out } = await run(['review'])
    expect(code).toBe(0)
    expect(out).toContain('Change a file')
    expect(commands(out)).toEqual(['npx pulldemon review'])
  })

  it('explains why a new file is not in the review', async () => {
    await writeFile(join(github.checkout, 'new.ts'), 'export {}\n')
    const { out } = await run(['review'])
    expect(out).toContain('1 new file is not in Git yet')
    expect(out).toContain('git add')
  })

  it('gives the same step to a program', async () => {
    github.state.mine = [{ number: 12, title: 'Add export', isCrossRepository: false }]
    await github.save()
    expect(JSON.parse((await run(['review', '--json'])).out)).toMatchObject({
      status: 'no_changes',
      nextStep: { command: 'npx pulldemon review --pr 12' },
    })
  })

  it('explains a folder without a project', async () => {
    const folder = join(github.root, 'empty')
    await mkdir(folder)
    const { code, errOut } = await run(['review'], folder)
    expect(code).toBe(1)
    expect(errOut).toContain('not a Git project')
    expect(errOut).not.toContain('--base')
  })
})

describe('pulldemon without a command', () => {
  it('points at the local changes and starts no agent', async () => {
    await writeFile(join(github.checkout, 'a.ts'), 'export const a = 3\n')
    const { code, out, agentRuns } = await run([])
    expect(code).toBe(0)
    expect(out).toContain('changes')
    expect(commands(out)).toEqual(['npx pulldemon review'])
    expect(out).toContain('npx pulldemon --help')
    expect(out.split('\n').length).toBeLessThan(10)
    expect(agentRuns).toBe(0)
  })

  it('points at the committed changes of a branch', async () => {
    github.git(github.checkout, 'switch', '-qc', 'mine')
    await writeFile(join(github.checkout, 'a.ts'), 'export const a = 3\n')
    github.git(github.checkout, 'commit', '-qam', 'feat: three')
    expect(commands((await run([])).out)).toEqual(['npx pulldemon review'])
  })

  it('points at the newest pull request when nothing changed', async () => {
    github.state.mine = [{ number: 12, title: 'Add export', isCrossRepository: false }]
    await github.save()
    expect(commands((await run([])).out)).toEqual(['npx pulldemon review --pr 12'])
  })

  it('explains a folder without a project', async () => {
    const folder = join(github.root, 'empty')
    await mkdir(folder)
    const { code, out } = await run([], folder)
    expect(code).toBe(0)
    expect(out).toContain('project folder')
    expect(commands(out)).toEqual(['npx pulldemon review'])
  })

  it('still shows every command with --help', async () => {
    expect((await run(['--help'])).out).toContain('Usage:')
  })
})
