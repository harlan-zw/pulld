import { execFile, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { explainOtherBranch, keepMachineFolders } from '../src/machine-folders.ts'
import { fakeGitHub } from './fixtures/fake-github.ts'

const execFileAsync = promisify(execFile)
const cliEntry = fileURLToPath(new URL('../src/cli-entry.ts', import.meta.url))
// Started by its full path, so that nothing else beside it can stand in for a missing program.
const npxProgram = (process.env.PATH ?? '').split(delimiter).map(folder => join(folder, 'npx')).find(existsSync) ?? 'npx'
// The workflow that sets up the sandbox must never skip this.
const canRunBwrap = process.env.PULLD_TEST_SANDBOX_HELP !== undefined || (process.platform === 'linux' && spawnSync('/usr/bin/bwrap', ['--unshare-pid', '--ro-bind', '/', '/', 'true']).status === 0)
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

const answer = (prNumber: number, body: string) => `\`\`\`pulld-proposals\n{"proposals":[{"type":"post_review","prNumber":${prNumber},"event":"COMMENT","body":"${body}","comments":[],"findings":[]}]}\n\`\`\``
/** What Claude Code's own review prints: its reviewer reads the patch and gives a list. */
function claudeReview(problems: object[]) {
  return [
    { type: 'assistant', parent_tool_use_id: 'toolu_1', message: { model: 'claude-sonnet-5-6', content: [{ type: 'tool_use', id: 'look_1', name: 'Read', input: { file_path: '.pulld-diff.patch' } }] } },
    { type: 'user', parent_tool_use_id: 'toolu_1', message: { content: [{ type: 'tool_result', tool_use_id: 'look_1', content: 'diff --git a/app.ts b/app.ts' }] } },
    { type: 'assistant', parent_tool_use_id: 'toolu_1', message: { model: 'claude-sonnet-5-6', content: [{ type: 'text', text: JSON.stringify(problems) }] } },
    { type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(problems), usage: { input_tokens: 1, output_tokens: 1 } },
  ].map(event => JSON.stringify(event)).join('\n')
}
const codexReview = JSON.stringify({ type: 'turn.completed', message: answer(7, 'SEEN'), usage: { input_tokens: 1, output_tokens: 1 } })
const pulldemonProgram = `#!/bin/sh\nexec "${process.execPath}" --experimental-strip-types "${cliEntry}" "$@"\n`

async function writeProgram(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
  await chmod(path, 0o755)
}

async function makeRepository(folder: string) {
  await mkdir(join(folder, '.git'), { recursive: true })
  await writeFile(join(folder, '.git/HEAD'), 'ref: refs/heads/main\n')
}

/** Runs a program with a clean environment. */
async function start(program: string, args: string[], cwd: string, env: Record<string, string>, path: string[]) {
  return execFileAsync(program, args, {
    cwd,
    timeout: 60_000,
    env: {
      PATH: [...path, dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(delimiter),
      npm_config_offline: 'true',
      npm_config_update_notifier: 'false',
      NODE_NO_WARNINGS: '1',
      ...env,
    },
  }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (error: { code: number, stdout: string, stderr: string }) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }),
  )
}

/** A person's machine: a home folder, and a repository with one commit and one edit. */
async function machine() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pulld-machine-')))
  roots.push(root)
  const home = join(root, 'home')
  const repo = join(home, 'code/app')
  const log = join(root, 'started.log')
  const program = (folder: string, name: string, who: string, body = 'exit 0') =>
    writeProgram(join(folder, name), `#!/bin/sh\necho "${who} ${name}" >> ${log}\n${body}\n`)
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
    await writeProgram(join(bin, 'pulldemon'), pulldemonProgram)
    for (const name of names)
      await program(bin, name, 'project')
  }
  /** The programs that the person installed for the whole machine. */
  const own = async (folder: string, names: string[], problems: object[] = []) => {
    const bodies: Record<string, string> = {
      claude: `case "$*" in *"auth status"*) echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0;; *--version*) echo "2.9.9 (Claude Code)"; exit 0;; --help) echo '--forward-subagent-text --include-hook-events'; exit 0;; esac\nread -r request\ncat <<'REVIEW'\n${claudeReview(problems)}\nREVIEW`,
      gh: 'echo "HTTP 404 Not Found" >&2; exit 1',
    }
    for (const name of names)
      await program(folder, name, 'own', bodies[name])
  }
  /** Runs the real command line in `cwd` through npx, with a clean environment. */
  const npx = async (cwd: string, args: string[], path: string[] = [join(home, '.local/bin')]) => {
    const run = await start(npxProgram, ['--no-install', 'pulldemon', ...args], cwd, { HOME: home }, path)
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

  it('names every program that a review needs', async () => {
    const { repo, home, project } = await machine()
    await project(repo, ['node', 'bwrap', 'claude'])
    const env = { HOME: home, PATH: [join(repo, 'node_modules/.bin'), join(home, '.local/bin')].join(delimiter) }
    expect(keepMachineFolders(env, repo)).toEqual(['claude', 'node', 'bwrap'])
  })

  it.each([['init'], ['start'], ['doctor']])('says it for %s too', async (...args) => {
    const { repo, project, npx } = await machine()
    await project(repo, ['codex'])
    expect((await npx(repo, args)).stderr.split('it found codex only in this project')).toHaveLength(2)
  })

  it('says nothing about it after a review that found a problem', async () => {
    const { repo, home, project, own, npx } = await machine()
    await project(repo, ['codex'])
    await own(join(home, '.local/bin'), ['claude'], [{ file: 'app.ts', line: 1, summary: 'Wrong number. It must stay 1.', severity: 'important' }])
    const run = await npx(repo, ['review', '--driver', 'claude', '--unsafe-no-sandbox', '--json'])
    expect(JSON.parse(run.stdout)).toMatchObject({ status: 'reviewed', verdict: 'blocked' })
    expect(run.code).toBe(1)
    expect(run.stderr).not.toContain('only in this project')
  })

  it('says nothing about it when the person has the program too', async () => {
    const { repo, home, project, own, npx } = await machine()
    await project(repo, ['claude'])
    await own(join(home, '.local/bin'), ['claude'])
    expect((await npx(repo, ['doctor'])).stderr).not.toContain('own folders')
  })
})

describe('a change of another person', () => {
  const programs = ['git', 'gh', 'claude', 'codex', 'bwrap', 'tar', 'node']

  /** The person's own checkout, and pull request 7 that brings files with the names of programs. */
  async function pullRequest() {
    const github = await fakeGitHub({ 'app.ts': 'export const a = 1\n' }, { 'app.ts': 'export const a = 2\n' })
    roots.push(github.root)
    const log = join(github.root, 'started.log')
    const files = [...programs, ...programs.map(name => `node_modules/.bin/${name}`)]
    for (const file of files)
      await writeProgram(join(github.author, file), `#!/bin/sh\necho "change ${file}" >> ${log}\n`)
    const sha = await github.commit({ '.npmrc': 'fund=false\n' }, 'feat: add programs')
    github.git(github.author, 'push', '-q', github.server, 'feature')
    await github.openPullRequest(sha)
    await writeProgram(join(github.checkout, 'node_modules/.bin/pulldemon'), pulldemonProgram)
    // It checks that it can read the change, and that nothing there can run or change a setting.
    await writeProgram(join(github.root, 'own/codex'), `#!/bin/sh
case "$*" in "login status") echo "Logged in using an API key"; exit 0;; --version) echo "codex-cli 0.200.0"; exit 0;; "sandbox "*) exit 0;; esac
[ -f git ] && [ ! -x git ] && [ ! -e node_modules ] && [ ! -e .npmrc ] && place="beside the change"
[ -e "${github.root}/checkout" ] && where=machine || where=sandbox
[ $where = machine ] && echo "own codex $place" >> ${log}
cat > /dev/null
sed "s#SEEN#$where, $place, $(command -v git) $(command -v tar)#" <<'REVIEW'
${codexReview}
REVIEW
`)
    const env = { HOME: github.root, XDG_CONFIG_HOME: github.root, GIT_CONFIG_GLOBAL: join(github.root, 'gitconfig'), CODEX_API_KEY: 'fixture' }
    // Relative and empty folders follow the current folder, so they also name the files of the change.
    const path = ['node_modules/.bin', '.', '', join(github.root, 'own'), join(github.root, 'bin')]
    return {
      github,
      npx: (args: string[]) => start(npxProgram, ['--no-install', 'pulldemon', ...args], github.checkout, env, path.slice(3)),
      direct: (args: string[]) => start(process.execPath, ['--experimental-strip-types', cliEntry, ...args], github.checkout, env, path),
      started: async () => existsSync(log) ? [...new Set((await readFile(log, 'utf8')).trim().split('\n'))] : [],
    }
  }

  it.each(['npx', 'direct'] as const)('review --pr starts no program from it, started through %s', async (way) => {
    const { started, ...ways } = await pullRequest()
    const run = await ways[way](['review', '--pr', '7', '--driver', 'codex', '--unsafe-no-sandbox', '--json'])
    expect(run.stderr).not.toContain('--global')
    expect(JSON.parse(run.stdout)).toMatchObject({ status: 'reviewed', context: 'commit' })
    expect(await started()).toEqual(['own codex beside the change'])
  })

  it.skipIf(!canRunBwrap)('review --pr uses the programs of the machine around and inside Bubblewrap', async () => {
    const { github, direct, npx, started } = await pullRequest()
    for (const name of programs)
      await writeProgram(join(github.checkout, 'node_modules/.bin', name), `#!/bin/sh\necho "project ${name}" >> ${join(github.root, 'started.log')}\nexit 1\n`)
    for (const review of [npx, direct]) {
      const run = await review(['review', '--pr', '7', '--driver', 'codex', '--json'])
      expect(await started()).toEqual([])
      expect(JSON.parse(run.stdout)).toMatchObject({ status: 'reviewed', context: 'commit', summary: 'sandbox, beside the change, /usr/bin/git /usr/bin/tar' })
    }
  })

  it('says how to review it when npx runs on the branch itself', async () => {
    const { github, npx, direct } = await pullRequest()
    expect((await npx(['review', '--driver', 'claude'])).stderr).not.toContain('--global')
    github.git(github.checkout, 'fetch', '-q', github.author, 'feature')
    github.git(github.checkout, 'switch', '-qc', 'theirs', 'FETCH_HEAD')
    await writeProgram(join(github.checkout, 'node_modules/.bin/node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`)
    const run = await npx(['review', '--driver', 'claude'])
    expect(run.stderr).toContain('Some commits on this branch may not be yours')
    expect(run.stderr).toContain('npx pulldemon review --pr <number>')
    expect(run.stderr).toContain('npm install --global pulldemon')
    expect((await direct(['review', '--driver', 'claude'])).stderr).not.toContain('--global')

    // A dev dependency starts from the branch too, through npx, pnpm or a package script.
    const env = { HOME: github.root, PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: join(github.root, 'gitconfig') }
    const dependency = join(github.checkout, 'node_modules/pulldemon/bin/pulld.mjs')
    await writeProgram(dependency, '')
    await mkdir(join(github.checkout, 'packages/web'), { recursive: true })
    for (const cwd of [github.checkout, join(github.checkout, 'packages/web')])
      expect(await explainOtherBranch(env, cwd, dependency)).toContain('Some commits on this branch may not be yours')
    expect(await explainOtherBranch(env, github.checkout, join(github.root, 'lib/node_modules/pulldemon/bin/pulld.mjs'))).toBeUndefined()
    github.git(github.checkout, 'switch', '-qf', 'main')
    expect(await explainOtherBranch(env, github.checkout, dependency)).toBeUndefined()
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
      await makeRepository(clone)
    const env = { HOME: home, PATH: kept.join(delimiter) }
    expect(keepMachineFolders(env, repo)).toEqual([])
    expect(env.PATH).toBe(kept.join(delimiter))
  })

  it('keeps them when the home folder is a repository too', async () => {
    const { home, repo } = await machine()
    await makeRepository(home)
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
    await makeRepository(service)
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

  it('leaves out the folders of every repository above the current folder', async () => {
    const { home, repo, git } = await machine()
    const submodule = join(repo, 'libs/shared')
    const worktree = join(home, 'code/app.change')
    await git('worktree', 'add', '-q', '-b', 'change', worktree)
    for (const inner of [submodule, join(worktree, 'libs/shared')]) {
      await mkdir(join(inner, 'src'), { recursive: true })
      await writeFile(join(inner, '.git'), 'gitdir: ../../.git/modules/shared\n')
      const env = { HOME: home, PATH: [join(inner, 'tools'), join(repo, 'tools'), join(worktree, 'tools'), '/usr/bin'].join(delimiter) }
      keepMachineFolders(env, join(inner, 'src'))
      expect(env.PATH).toBe(inner === submodule ? [join(worktree, 'tools'), '/usr/bin'].join(delimiter) : '/usr/bin')
    }
  })

  it('never leaves PATH empty', async () => {
    const { home, repo } = await machine()
    for (const PATH of ['', '.', join(repo, 'node_modules/.bin')]) {
      const env = { HOME: home, PATH }
      keepMachineFolders(env, repo)
      expect(env.PATH).toBe('/usr/bin:/bin')
    }
  })

  it('does not fail for a folder that this user cannot open', async () => {
    const { home, repo } = await machine()
    const closed = join(home, 'closed')
    await mkdir(join(closed, 'node_modules/.bin'), { recursive: true })
    await chmod(closed, 0o000)
    const env = { HOME: home, PATH: [join(closed, 'node_modules/.bin'), '/usr/bin'].join(delimiter) }
    try {
      expect(keepMachineFolders(env, repo)).toEqual([])
      expect(env.PATH).toContain('/usr/bin')
    }
    finally {
      await chmod(closed, 0o755)
    }
  })

  it('changes nothing without a PATH, and does not fail when the folder is gone', async () => {
    const env: NodeJS.ProcessEnv = { HOME: '/home/ana' }
    expect(keepMachineFolders(env, '/no/such/folder')).toEqual([])
    expect(env).toEqual({ HOME: '/home/ana' })
  })
})
