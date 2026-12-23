import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { keepMachineFolders } from '../src/machine-folders.ts'

const execFileAsync = promisify(execFile)
const cliEntry = fileURLToPath(new URL('../src/cli-entry.ts', import.meta.url))
// Started by its full path, so that nothing else beside it can stand in for a missing program.
const npxProgram = (process.env.PATH ?? '').split(delimiter).map(folder => join(folder, 'npx')).find(existsSync) ?? 'npx'
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/** A person's machine: a home folder, and a repository with one commit and one edit. */
async function machine() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pulld-machine-')))
  roots.push(root)
  const home = join(root, 'home')
  const repo = join(home, 'code/app')
  const log = join(root, 'started.log')
  const program = async (folder: string, name: string, who: string, body = 'exit 0') => {
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, name), `#!/bin/sh\necho "${who} ${name}" >> ${log}\n${body}\n`)
    await chmod(join(folder, name), 0o755)
  }
  const git = (...args: string[]) => execFileAsync('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo })
  await mkdir(repo, { recursive: true })
  await git('init', '-q', '-b', 'main')
  await git('remote', 'add', 'origin', 'https://github.com/acme/app.git')
  await writeFile(join(repo, 'package.json'), '{ "name": "app", "version": "1.0.0" }\n')
  await writeFile(join(repo, 'app.ts'), 'export const a = 1\n')
  await git('add', '-A')
  await git('commit', '-qm', 'init')
  await writeFile(join(repo, 'app.ts'), 'export const a = 2\n')

  /** Installs Pulldemon as a dev dependency, and stand-ins for other programs beside it. */
  const project = async (folder: string, names: string[]) => {
    const bin = join(folder, 'node_modules/.bin')
    await mkdir(bin, { recursive: true })
    await writeFile(join(bin, 'pulldemon'), `#!/bin/sh\nexec "${process.execPath}" --experimental-strip-types "${cliEntry}" "$@"\n`)
    await chmod(join(bin, 'pulldemon'), 0o755)
    for (const name of names)
      await program(bin, name, 'project')
  }
  const review = JSON.stringify({ type: 'result', result: '```pulld-proposals\n{"proposals":[{"type":"post_review","prNumber":1,"event":"COMMENT","body":"","comments":[],"findings":[]}]}\n```', usage: { input_tokens: 1, output_tokens: 1 } })
  /** The programs that the person installed for the whole machine. */
  const own = async (folder: string, names: string[]) => {
    const bodies: Record<string, string> = {
      claude: `case "$*" in *"auth status"*) echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0;; *--version*) echo "2.9.9 (Claude Code)"; exit 0;; esac\ncat > /dev/null\ncat <<'REVIEW'\n${review}\nREVIEW`,
      gh: 'echo "HTTP 404 Not Found" >&2; exit 1',
    }
    for (const name of names)
      await program(folder, name, 'own', bodies[name])
  }
  /** Runs the real command line in `cwd` through npx, with a clean environment. */
  const npx = async (cwd: string, args: string[], path: string[] = [join(home, '.local/bin')]) => {
    const env = {
      HOME: home,
      PATH: [...path, dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(delimiter),
      npm_config_offline: 'true',
      npm_config_update_notifier: 'false',
      NODE_NO_WARNINGS: '1',
    }
    const run = await execFileAsync(npxProgram, ['--no-install', 'pulldemon', ...args], { cwd, env, timeout: 60_000 }).then(
      ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
      (error: { code: number, stdout: string, stderr: string }) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }),
    )
    const started = existsSync(log) ? [...new Set((await readFile(log, 'utf8')).trim().split('\n'))] : []
    return { ...run, started }
  }
  return { root, home, repo, git, program, project, own, npx }
}

describe('the real command line', () => {
  it('starts git and claude from the machine', async () => {
    const { repo, home, project, own, npx } = await machine()
    await project(repo, ['git', 'claude', 'bwrap', 'tar'])
    await own(join(home, '.local/bin'), ['claude'])
    const run = await npx(repo, ['review', '--driver', 'claude', '--unsafe-no-sandbox', '--json'])
    expect(run.started).toEqual(['own claude'])
    expect(JSON.parse(run.stdout)).toMatchObject({ status: 'reviewed' })
  })

  it('starts gh from the machine for a pull request', async () => {
    const { repo, home, project, own, npx } = await machine()
    await project(repo, ['git', 'gh', 'claude'])
    await own(join(home, '.local/bin'), ['gh', 'claude'])
    const run = await npx(repo, ['review', '--pr', '7', '--driver', 'claude'])
    expect(run.started).toContain('own gh')
    expect(run.started.filter(line => line.startsWith('project'))).toEqual([])
  })

  it.each(['a subfolder', 'a package of a monorepo', 'a worktree', 'a folder above the repository'])('holds for programs in %s', async (place) => {
    const { repo, home, project, own, npx, git } = await machine()
    await own(join(home, '.local/bin'), ['claude', 'gh'])
    let cwd = repo
    if (place === 'a subfolder') {
      cwd = join(repo, 'src/deep')
      await project(repo, ['git', 'claude'])
    }
    else if (place === 'a package of a monorepo') {
      cwd = join(repo, 'packages/web')
      await mkdir(cwd, { recursive: true })
      await writeFile(join(cwd, 'package.json'), '{ "name": "web", "version": "1.0.0" }\n')
      await project(repo, ['git'])
      await project(cwd, ['git', 'claude'])
    }
    else if (place === 'a worktree') {
      cwd = join(home, 'code/app.change')
      await git('worktree', 'add', '-q', '-b', 'change', cwd)
      await writeFile(join(cwd, 'app.ts'), 'export const a = 3\n')
      await project(cwd, ['git', 'claude'])
    }
    else {
      await project(repo, [])
      await project(join(home, 'code'), ['git', 'claude'])
    }
    await mkdir(cwd, { recursive: true })
    const run = await npx(cwd, ['review', '--driver', 'claude', '--unsafe-no-sandbox', '--json'])
    expect(run.started).toEqual(['own claude'])
    expect(JSON.parse(run.stdout)).toMatchObject({ status: 'reviewed' })
  })

  it('says in one sentence when a program is only in the project', async () => {
    const { repo, project, npx } = await machine()
    await project(repo, ['claude', 'codex'])
    const run = await npx(repo, ['review', '--driver', 'claude'])
    expect(run.started).toEqual([])
    expect(run.code).not.toBe(0)
    expect(run.stderr).toContain('Pulldemon starts programs only from your machine\'s own folders, and it found claude and codex only in this project. Install them for your user account.')
  })

  it('says nothing about it when the person has the program too', async () => {
    const { repo, home, project, own, npx } = await machine()
    await project(repo, ['claude'])
    await own(join(home, '.local/bin'), ['claude'])
    expect((await npx(repo, ['doctor'])).stderr).not.toContain('own folders')
  })
})

describe('the folders that stay', () => {
  it('keeps the usual places of a person, also when an installer is a Git clone', async () => {
    const { root, home, repo } = await machine()
    const kept = ['.local/bin', '.nvm/versions/node/v24.0.0/bin', '.volta/bin', '.local/share/mise/shims', '.asdf/shims', '.local/share/pnpm', '.npm-global/bin', '.npm/_npx/0a1b2c/node_modules/.bin', 'setup-pnpm/node_modules/.bin', '.bun/bin', '.cargo/bin']
      .map(folder => join(home, folder))
    kept.push(join(root, 'opt/homebrew/bin'), '/usr/local/bin', '/usr/bin', '/bin')
    for (const folder of kept.slice(0, -3))
      await mkdir(folder, { recursive: true })
    for (const clone of [join(home, '.nvm'), join(home, '.asdf'), join(root, 'opt/homebrew')])
      await mkdir(join(clone, '.git'), { recursive: true })
    const env = { HOME: home, PATH: kept.join(delimiter) }
    expect(keepMachineFolders(env, repo)).toEqual([])
    expect(env.PATH).toBe(kept.join(delimiter))
  })

  it('keeps them when the home folder is a repository too', async () => {
    const { home, repo } = await machine()
    await mkdir(join(home, '.git'))
    const kept = [join(home, '.local/bin'), join(home, '.npm/_npx/0a1b2c/node_modules/.bin'), '/usr/bin']
    for (const folder of kept.slice(0, -1))
      await mkdir(folder, { recursive: true })
    // A background service starts in the home folder.
    for (const cwd of [repo, home, join(home, 'notes')]) {
      const env = { HOME: home, PATH: kept.join(delimiter) }
      keepMachineFolders(env, cwd)
      expect(env.PATH).toBe(kept.join(delimiter))
    }
  })

  it('leaves out every folder of the project, whatever way PATH names it', async () => {
    const { root, home, repo, git } = await machine()
    const inside = join(repo, 'tools')
    await mkdir(inside)
    await symlink(inside, join(home, 'linked-tools'))
    await symlink(repo, join(root, 'app-link'))
    await symlink('/usr/bin', join(repo, 'system'))
    const worktree = join(home, 'code/app.change')
    await git('worktree', 'add', '-q', '-b', 'change', worktree)
    const service = join(home, 'code/other')
    await mkdir(join(service, '.git'), { recursive: true })
    await mkdir(join(service, 'node_modules/.bin'), { recursive: true })
    await mkdir(join(root, 'xfs-1234'))
    const env = {
      HOME: home,
      BERRY_BIN_FOLDER: join(root, 'xfs-1234'),
      PNPM_HOME: join(repo, 'pnpm'),
      PATH: [
        inside,
        `${inside}/`,
        join(repo, 'not-there-yet'),
        join(root, 'app-link/tools'),
        join(home, 'linked-tools'),
        join(repo, 'system'),
        join(home, 'node_modules/.bin'),
        join(service, 'node_modules/.bin'),
        join(root, 'xfs-1234'),
        '',
        '.',
        './bin',
        'node_modules/.bin',
        '/usr/bin',
      ].join(delimiter),
    }
    await mkdir(join(home, 'node_modules/.bin'), { recursive: true })
    keepMachineFolders(env, join(repo, 'tools'))
    expect(env.PATH).toBe('/usr/bin')
    expect(env.PNPM_HOME).toBeUndefined()

    const fromWorktree = { HOME: home, PATH: [inside, join(worktree, 'tools'), '/usr/bin'].join(delimiter) }
    keepMachineFolders(fromWorktree, worktree)
    expect(fromWorktree.PATH).toBe('/usr/bin')
  })

  it('never leaves PATH empty', async () => {
    const { home, repo } = await machine()
    for (const PATH of ['', '.', join(repo, 'node_modules/.bin')]) {
      const env = { HOME: home, PATH }
      keepMachineFolders(env, repo)
      expect(env.PATH).toBe('/usr/bin:/bin')
    }
  })

  it('changes nothing without a PATH, and does not fail when the folder is gone', async () => {
    const env: NodeJS.ProcessEnv = { HOME: '/home/ana' }
    expect(keepMachineFolders(env, '/no/such/folder')).toEqual([])
    expect(env).toEqual({ HOME: '/home/ana' })
  })
})
