import type { DriverRunContext } from '../src/drivers/types.ts'
import type { JobSpec } from '../src/protocol.ts'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../src/cli.ts'
import { createAgyDriver, createClaudeDriver, createCodexDriver, createOpenCodeDriver } from '../src/drivers/index.ts'
import { withExplicitGitFolders } from '../src/git-folders.ts'
import { runLocalReview } from '../src/local-review.ts'
import { DEFAULT_DAEMON_PROFILE } from '../src/profile.ts'
import { prepareJobSandbox } from '../src/sandbox.ts'
import { buildStrippedSnapshot } from '../src/snapshot.ts'

const execFileAsync = promisify(execFile)
const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0))
    await rm(dir, { recursive: true, force: true })
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pulld-git-folders-'))
  tempDirs.push(dir)
  return dir
}

/** Ordinary files that Git takes for a repository. Its settings name a program that `git status` starts. */
function plantedRepository(folder: string, marker: string): Record<string, string> {
  return {
    [`${folder}HEAD`]: 'ref: refs/heads/main\n',
    [`${folder}config`]: `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = "echo ran > '${marker}'; false"\n`,
    [`${folder}objects/info/keep`]: '',
    [`${folder}refs/heads/keep`]: '',
  }
}

async function write(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }
}

const gitStatus = (cwd: string, env: NodeJS.ProcessEnv) => execFileAsync('git', ['status'], { cwd, env }).then(() => {}, () => {})

const job: JobSpec = {
  id: 'job-1',
  repo: { owner: 'acme', name: 'app', headSha: 'a'.repeat(40), prNumber: 7 },
  trigger: 'pr_review',
  trustTier: 'untrusted',
  prompt: 'Review.',
  backend: 'claude',
  allowedOutputs: ['post_review'],
  metadata: { instructionsFromBase: true },
  limits: { timeoutSec: 30 },
}

describe('files that look like a Git folder', () => {
  it('start a program on their own, which is why the rest of this file exists', async () => {
    const dir = await tempDir()
    const marker = join(dir, 'ran')
    await write(join(dir, 'workspace'), plantedRepository('', marker))
    await gitStatus(join(dir, 'workspace'), { PATH: process.env.PATH, HOME: dir })
    expect(existsSync(marker)).toBe(true)
  })

  it.each([
    ['Claude', createClaudeDriver],
    ['Codex', createCodexDriver],
    ['Antigravity', createAgyDriver],
    ['OpenCode', createOpenCodeDriver],
  ] as const)('start nothing for %s, also when it calls Git in them', async (_name, createDriver) => {
    const dir = await tempDir()
    const marker = join(dir, 'ran')
    const workspaceDir = join(dir, 'workspace')
    await write(workspaceDir, plantedRepository('', marker))
    const agentConfigDir = join(dir, 'config')
    await mkdir(agentConfigDir)
    let agentEnv: Record<string, string> | undefined
    const context: DriverRunContext = {
      job,
      trustTier: 'untrusted',
      round: 1,
      model: 'provider/model',
      systemPrompt: 'Review.',
      userPrompt: 'Review.',
      signal: AbortSignal.timeout(20_000),
      onEvent: () => {},
      sandbox: {
        workspaceDir,
        agentConfigDir,
        mcps: {},
        // A stand-in agent. It keeps its environment and ends.
        wrapCommand: (_command, _args, env) => {
          agentEnv = env
          return { command: 'true', args: [], env }
        },
      },
    }
    await createDriver({ env: { PATH: process.env.PATH, HOME: dir } }).run(context)
    expect(agentEnv).toBeDefined()
    await gitStatus(workspaceDir, agentEnv!)
    expect(existsSync(marker)).toBe(false)
  })

  describe('the setting for Git', () => {
    const own = { PATH: process.env.PATH, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.email', GIT_CONFIG_VALUE_0: 'ana@example.org', GIT_CONFIG_PARAMETERS: `'user.name=Ana B'` }
    const ask = async (env: NodeJS.ProcessEnv, name: string): Promise<string> => (await execFileAsync('git', ['config', '--get', name], { cwd: await tempDir(), env })).stdout.trim()

    it('stays beside the other settings of the environment', async () => {
      const env = withExplicitGitFolders(own)
      expect(await ask(env, 'safe.bareRepository')).toBe('explicit')
      expect(await ask(env, 'user.email')).toBe('ana@example.org')
      expect(await ask(env, 'user.name')).toBe('Ana B')
    })

    it('stays when an agent program drops variables with KEY in the name', async () => {
      const kept = Object.entries(withExplicitGitFolders({ PATH: process.env.PATH })).filter(([name]) => !name.includes('KEY'))
      expect(await ask(Object.fromEntries(kept), 'safe.bareRepository')).toBe('explicit')
    })

    it('wins over an earlier value', async () => {
      expect(await ask(withExplicitGitFolders({ PATH: process.env.PATH, GIT_CONFIG_PARAMETERS: `'safe.bareRepository=all'` }), 'safe.bareRepository')).toBe('explicit')
    })
  })

  it.each(['', 'packages/a/'])('are no Git folder in a snapshot or a workspace (%s)', async (folder) => {
    const dir = await tempDir()
    const marker = join(dir, 'ran')
    const linked = 'tools/linked/'
    const files = {
      ...plantedRepository(folder, marker),
      // Git also accepts a folder that borrows the rest from another one.
      [`${linked}HEAD`]: 'ref: refs/heads/main\n',
      [`${linked}commondir`]: '../../elsewhere\n',
      'elsewhere/objects': '',
      'docs/HEAD': 'An ordinary file.\n',
      'src/index.ts': 'export {}\n',
    }
    const source = join(dir, 'source')
    await write(source, files)
    const built = await buildStrippedSnapshot({ workspaceDir: source, extraFiles: { '.pulld-diff.patch': '+ref: refs/heads/main\n' } })
    if (built._tag === 'Err')
      throw new Error(built.error.message)
    expect(built.value.strippedFiles).toEqual(expect.arrayContaining([`${folder}HEAD`, `${linked}HEAD`]))

    // An archive from another route still holds every file.
    await execFileAsync('tar', ['-czf', join(dir, 'raw.tgz'), '-C', source, '.'])
    for (const archive of [built.value.archive, await readFile(join(dir, 'raw.tgz'))]) {
      const sandbox = await prepareJobSandbox({ job, profile: DEFAULT_DAEMON_PROFILE, snapshotArchive: archive, bwrapAvailable: false })
      if (sandbox._tag === 'Err')
        throw new Error(sandbox.error.message)
      const { workspaceDir } = sandbox.value
      expect(existsSync(join(workspaceDir, folder, 'HEAD'))).toBe(false)
      expect(existsSync(join(workspaceDir, linked, 'HEAD'))).toBe(false)
      expect(existsSync(join(workspaceDir, folder, 'config'))).toBe(true)
      expect(await readFile(join(workspaceDir, 'docs/HEAD'), 'utf8')).toBe('An ordinary file.\n')
      await gitStatus(join(workspaceDir, folder), { PATH: process.env.PATH, HOME: dir, GIT_CEILING_DIRECTORIES: workspaceDir })
      expect(existsSync(marker)).toBe(false)
      await sandbox.value.cleanup()
    }
  })
})

async function bareRepository(): Promise<string> {
  const dir = await tempDir()
  const git = (...rest: string[]) => execFileAsync('git', ['-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', ...rest], { cwd: dir })
  await git('init', '-q', '-b', 'main', 'app')
  await git('-C', 'app', 'commit', '-q', '--allow-empty', '-m', 'init')
  await git('clone', '-q', '--bare', 'app', 'app.git')
  return join(dir, 'app.git')
}

it.each([[[]], [['--base', 'main']]])('says how to review in a bare repository: review %j', async (args) => {
  const cwd = await bareRepository()
  const output: string[] = []
  const exitCode = await runCli(['review', ...args], { cwd, env: { HOME: cwd }, stdout: text => output.push(text), stderr: text => output.push(text) })
  expect(exitCode).not.toBe(0)
  expect(output.join('')).toContain('This is a bare Git repository, so it has no files to review. Create a worktree of your branch, then start the review in that folder.')
})

it('reviews a pull request from a bare repository, because GitHub has the files', async () => {
  const asked: string[] = []
  const result = await runLocalReview({
    cwd: await bareRepository(),
    env: {},
    prNumber: 7,
    exec: async (command, args) => {
      if (command === 'git')
        return { stdout: '', stderr: 'fatal: cannot use bare repository (safe.bareRepository is \'explicit\')', exitCode: 128 }
      asked.push(args.join(' '))
      return args[0] === 'repo'
        ? { stdout: JSON.stringify({ nameWithOwner: 'acme/app', url: 'https://github.com/acme/app' }), stderr: '', exitCode: 0 }
        : { stdout: '', stderr: 'offline', exitCode: 1 }
    },
  })
  expect(asked.some(call => call.includes('repos/acme/app/pulls/7'))).toBe(true)
  expect(result).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('offline') } })
})
