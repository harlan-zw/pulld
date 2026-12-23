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
    const alone = await run(['review'])
    expect(alone.out).toContain('Run git add on your new files')
    expect(commands(alone.out)).toEqual(['npx pulldemon review'])

    github.state.mine = [{ number: 12, title: 'Add export', isCrossRepository: false }]
    await github.save()
    const beside = await run(['review'])
    expect(beside.out).toContain('1 new file is not in Git yet. Run git add first to include it.')
    expect(commands(beside.out)).toEqual(['npx pulldemon review --pr 12'])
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

describe('review --pr before the GitHub CLI is ready', () => {
  it.each([
    ['is missing', { stderr: '', missing: true }, 'needs the GitHub CLI', 'https://cli.github.com'],
    ['is not signed in', { stderr: 'To get started with GitHub CLI, please run:  gh auth login', missing: false }, 'not signed in', '  gh auth login'],
    ['has an old login', { stderr: 'gh: Bad credentials (HTTP 401)', missing: false }, 'not signed in', '  gh auth login'],
    ['cannot see the pull request', { stderr: 'gh: Not Found (HTTP 404)', missing: false }, 'did not find pull request #12 in acme/app', 'private'],
  ])('says what to do when it %s', async (_case, { stderr, missing }, problem, step) => {
    let errOut = ''
    const code = await runCli(['review', '--pr', '12'], {
      cwd: github.checkout,
      env: github.env,
      stderr: (text) => { errOut += text },
      stdout: () => {},
      exec: async (command) => {
        if (command === 'gh' && missing)
          throw new Error('spawn gh ENOENT')
        return command === 'gh'
          ? { exitCode: 1, stdout: '', stderr }
          : { exitCode: 0, stdout: 'https://github.com/acme/app.git\n', stderr: '' }
      },
    })
    expect(code).toBe(1)
    expect(errOut).toContain(problem)
    expect(errOut).toContain(step)
    expect(errOut).not.toMatch(/ENOENT|HTTP 4|gh api/)
  })
})

describe('a review that takes minutes', () => {
  it('says what it started, and keeps JSON output clean', async () => {
    const started = 'Reviewing 1 changed file with Claude Code. This can take a few minutes.\n'
    const person = await run(['review', '--pr', '7'])
    expect(person.errOut.startsWith(started)).toBe(true)
    expect((await run(['review', '--pr', '7', '--json'])).errOut).not.toContain('Reviewing')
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

  it('explains a bare repository', async () => {
    const { code, out } = await run([], github.server)
    expect(code).toBe(0)
    expect(out).toContain('This is a bare Git repository. Create a worktree of your branch.')
    expect(commands(out)).toEqual(['npx pulldemon review'])
  })

  it('sees a changed submodule that a Git setting hides', async () => {
    github.git(github.checkout, 'config', 'diff.ignoreSubmodules', 'all')
    github.git(github.checkout, 'switch', '-qc', 'mine')
    github.git(github.checkout, 'update-index', '--add', '--cacheinfo', `160000,${github.headSha},library`)
    github.git(github.checkout, 'commit', '-qm', 'feat: library')
    expect((await run([])).out).toContain('Review your changes:')
  })

  it('still shows every command with --help', async () => {
    expect((await run(['--help'])).out).toContain('Usage:')
  })
})
