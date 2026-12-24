import type { AgentDriver } from '../src/drivers/types.ts'
import type { FakeGitHub } from './fixtures/fake-github.ts'
import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli.ts'
import { defaultLocalExec, runLocalReview } from '../src/local-review.ts'
import { startScreen } from '../src/next-step.ts'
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
  })

  it.each([
    ['github.com', 'git@github.com:acme/app.git', undefined],
    ['acme.ghe.com', 'git@acme.ghe.com:acme/app.git', undefined],
    ['git.example.org', 'https://git.example.org/acme/app.git', 'git.example.org'],
  ])('asks %s for pull requests, because it is GitHub', async (host, url, own) => {
    vi.stubEnv('GH_HOST', own)
    github.git(github.checkout, 'remote', 'set-url', 'origin', url)
    await run(['review'])
    await run([])
    expect((await github.calls()).map(call => /^pr list -R (\S+)/.exec(call)?.[1])).toEqual([`${host}/acme/app`, `${host}/acme/app`])
  })

  it('asks no other host', async () => {
    github.git(github.checkout, 'remote', 'set-url', 'origin', 'https://git.example.org/acme/app.git')
    await run(['review'])
    await run([])
    github.git(github.checkout, 'remote', 'remove', 'origin')
    await run([])
    expect(await github.calls()).toEqual([])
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

  it('never asks to add a secret or another checkout', async () => {
    await writeFile(join(github.checkout, '.env'), 'KEY=1\n')
    await mkdir(join(github.checkout, 'other'))
    github.git(join(github.checkout, 'other'), 'init', '-q')
    expect((await run(['review'])).out).not.toContain('git add')
    expect((await run([])).out).not.toContain('git add')
  })

  it('asks for a change when the project has one commit', async () => {
    const { code, out } = await run(['review'])
    expect(code).toBe(0)
    expect(out).toContain('Change a file')
    expect(commands(out)).toEqual(['npx pulldemon review'])
  })

  it.each(['the project folder', 'a folder inside it'])('explains why a new file is not in the review, from %s', async (place) => {
    github.state.mine = [{ number: 12, title: 'Add export', isCrossRepository: false }]
    await github.save()
    await mkdir(join(github.checkout, 'docs'))
    await writeFile(join(github.checkout, 'new.ts'), 'export {}\n')
    const { out } = await run(['review'], place === 'a folder inside it' ? join(github.checkout, 'docs') : github.checkout)
    expect(out).toContain('Not reviewed: 1 new file. Run git add to include it. Then run:')
    expect(commands(out)).toEqual(['npx pulldemon review'])

    expect(out.split('Not reviewed')).toHaveLength(2)

    // The advice is true: after it, a review has something to read.
    github.git(github.checkout, 'add', 'new.ts')
    expect((await run(['review'])).agentRuns).toBe(1)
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
    expect((await run(['review', '--base', 'main'], folder)).errOut).toContain('not a Git project')
    expect(errOut).not.toContain('--base')
  })
})

describe('a folder that Git does not open', () => {
  it.each([[[]], [['review']]])('says that another user owns it, not that it is no project: %j', async (args) => {
    vi.stubEnv('GIT_TEST_ASSUME_DIFFERENT_OWNER', '1')
    // The system settings of a CI machine can trust every folder.
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
    const { out, errOut } = await run(args)
    expect(out + errOut).not.toContain('not a Git project')
    expect(out + errOut).toContain('Git does not open this folder. This command says why:\n  git status\n')
  })

  it.each([[[]], [['review']]])('says that Git is missing: %j', async (args) => {
    vi.stubEnv('PATH', join(github.root, 'bin'))
    const { out, errOut } = await run(args)
    expect(out + errOut).not.toContain('not a Git project')
    expect(out + errOut).toContain('Pulldemon needs Git.')
  })
})

describe('a project without a main branch', () => {
  it.each([[[]], [['review']]])('asks for a first commit: %j', async (args) => {
    const folder = join(github.root, 'fresh')
    await mkdir(folder)
    github.git(folder, 'init', '-q')
    const { out, errOut } = await run(args, folder)
    expect(out + errOut).toContain('This project has no commit yet. Commit your work first.')
  })

  it('names a command that works for each state of the project', async () => {
    const folder = join(github.root, 'develop')
    await mkdir(folder)
    github.git(folder, 'init', '-q', '-b', 'develop')
    await writeFile(join(folder, 'a.ts'), 'export const a = 1\n')
    github.git(folder, 'add', '-A')
    github.git(folder, 'commit', '-qm', 'chore: start')
    expect((await run(['review'], folder)).errOut).toContain('  npx pulldemon review --base HEAD\n')
    expect(commands((await run([], folder)).out)).toEqual(['npx pulldemon review --base HEAD'])

    await writeFile(join(folder, 'a.ts'), 'export const a = 2\n')
    const screen = await run([], folder)
    expect(screen.out).toContain('Review your changes:')
    expect(commands(screen.out)).toEqual(['npx pulldemon review --base HEAD'])
    expect((await run(['review', '--base', 'HEAD'], folder)).agentRuns).toBe(1)
  })
})

describe('a program that does not answer', () => {
  it('waits at most 5 seconds for GitHub, because nobody asked for it', async () => {
    const limits: (number | undefined)[] = []
    await startScreen({
      cwd: github.checkout,
      exec: async (command, args, options) => {
        if (command === 'gh')
          limits.push(options?.timeoutMs)
        return defaultLocalExec(command, args, options)
      },
    })
    expect(limits).toEqual([5000])
  })

  it('does not wait for a program that a wrapper script started', async () => {
    // A process of its own, because only its end shows what still holds it open.
    const script = `const { defaultLocalExec } = await import(${JSON.stringify(new URL('../src/local-review.ts', import.meta.url).href)})
      await defaultLocalExec('sh', ['-c', 'sleep 20; true'], { timeoutMs: 200 }).catch(error => console.log(error.message))`
    const start = Date.now()
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script])
    expect(stdout).toContain('timed out after 200ms')
    expect(Date.now() - start).toBeLessThan(10_000)
  })

  it('says that a pull request can be read later', async () => {
    const result = await runLocalReview({ cwd: github.checkout, env: github.env, target: 'https://github.com/acme/app/pull/7', exec: async () => {
      throw new Error('Command "gh" timed out after 30000ms.')
    } })
    expect(result).toMatchObject({ _tag: 'Err', error: { _tag: 'Transient' } })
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

describe('pulldemon without a command', () => {
  it('points at the local changes and starts no agent', async () => {
    github.state.mine = [{ number: 12, title: 'Add export', isCrossRepository: false }]
    await github.save()
    await writeFile(join(github.checkout, 'a.ts'), 'export const a = 3\n')
    const { code, out, agentRuns } = await run([])
    expect(code).toBe(0)
    expect(out).toContain('Review your changes:')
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

  it('points at the changes of a branch that shares no commit with main', async () => {
    github.state.mine = [{ number: 12, title: 'Add export', isCrossRepository: false }]
    await github.save()
    github.git(github.checkout, 'switch', '-q', '--orphan', 'fresh')
    github.git(github.checkout, 'commit', '-q', '--allow-empty', '-m', 'chore: fresh')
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
    expect(out).toContain('This folder is not a Git project. Go to your project folder, then run:')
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
