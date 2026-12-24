import type { AddressInfo } from 'node:net'
import type { JobSpec } from '../src/protocol.ts'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runActionFromEnv } from '../src/action.ts'
import { defaultVerifyPatch } from '../src/action/verify.ts'
import { removeNestedRepositories } from '../src/git-folders.ts'
import { withMachinePrograms } from '../src/machine-program.ts'
import { probeBwrapAvailable } from '../src/process-runner.ts'
import { DEFAULT_DAEMON_PROFILE, isProtectedPath } from '../src/profile.ts'
import { createSafeOutputsPublisher } from '../src/publisher.ts'
import { captureWorkspaceDiff, prepareJobSandbox } from '../src/sandbox.ts'
import { ok } from '../src/types.ts'

const execFileAsync = promisify(execFile)
const hasBwrap = await probeBwrapAvailable()
function git(cwd: string, ...args: string[]) {
  return execFileAsync('git', ['-c', 'protocol.file.allow=always', '-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', ...args], { cwd }).then(({ stdout }) => stdout.trim())
}

let root: string
// A package manager puts folders of this project first, and some machines name folders that do not exist.
const machinePath = (process.env.PATH ?? '').split(delimiter).filter(folder => isAbsolute(folder) && !folder.includes('node_modules') && existsSync(folder)).join(delimiter)

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'pulld-project-git-')))
  vi.stubEnv('PATH', machinePath)
  vi.stubEnv('GIT_TRACE2_EVENT', join(root, 'trace'))
  // A GitHub runner sets these for the whole job, and pnpm the last one.
  for (const name of ['GITHUB_SERVER_URL', 'GITHUB_API_URL', 'GITHUB_WORKSPACE', 'GITHUB_ACTIONS', 'PNPM_HOME'])
    vi.stubEnv(name, undefined)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  // Node.js cannot remove a very deep folder.
  await execFileAsync('sh', ['-c', 'chmod -R u+rwx "$1"; rm -rf "$1"', 'sh', root])
})

/** The commands that Git started inside another repository since the last call. */
async function startedInside(): Promise<string[]> {
  const lines = existsSync(join(root, 'trace')) ? (await readFile(join(root, 'trace'), 'utf8')).trim().split('\n') : []
  await rm(join(root, 'trace'), { force: true })
  return lines
    .map(line => JSON.parse(line) as { event: string, cd?: string, argv?: string[] })
    .filter(({ event, cd }) => event === 'child_start' && cd !== undefined)
    .map(({ argv }) => argv!.join(' '))
}

async function write(dir: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content)
  }
}

async function repository(name: string, files: Record<string, string>): Promise<string> {
  const dir = join(root, name)
  await write(dir, files)
  await git(dir, 'init', '-q', '-b', 'main')
  await git(dir, 'add', '-A')
  await git(dir, 'commit', '-qm', 'first')
  return dir
}

const newFile = (path: string) => `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+added\n`

async function prepareProject() {
  const job: JobSpec = {
    id: 'job-1',
    repo: { owner: 'acme', name: 'app', headSha: 'a'.repeat(40) },
    trigger: 'manual',
    trustTier: 'trusted',
    prompt: 'Add an example.',
    backend: 'claude',
    allowedOutputs: ['propose_patch'],
    limits: { timeoutSec: 30 },
  }
  const project = await repository('source', { 'app.ts': 'export const value = 1\n' })
  const archive = join(root, 'source.tar.gz')
  await execFileAsync('tar', ['-czf', archive, '-C', project, 'app.ts'])
  const prepared = await prepareJobSandbox({ job, profile: DEFAULT_DAEMON_PROFILE, snapshotArchive: await readFile(archive), sandboxBackend: 'bwrap' })
  if (prepared._tag === 'Err')
    throw new Error(prepared.error.message)
  return prepared.value
}

describe('the diff of an agent', () => {
  it.each(['a folder', 'a file'] as const)('compares the project without nested repositories, with .git as %s', async (kind) => {
    const prepared = await prepareProject()
    try {
      const { workspaceDir, gitBaseline } = prepared
      const nested = join(workspaceDir, 'examples/demo')
      await write(nested, { 'demo.ts': 'export {}\n' })
      await git(nested, 'init', '-q', ...(kind === 'a file' ? ['--separate-git-dir', join(root, 'separate')] : []))
      await git(nested, 'add', '-A')
      await git(nested, 'commit', '-qm', 'demo')
      await write(nested, { 'demo.ts': 'export const demo = 1\n' })
      await startedInside()

      const diff = await captureWorkspaceDiff(workspaceDir, gitBaseline!)
      expect(await startedInside()).toEqual([])
      expect(diff).toMatchObject({ _tag: 'Ok', value: expect.stringContaining('+++ b/examples/demo/demo.ts\n@@ -0,0 +1 @@\n+export const demo = 1\n') })
      expect(diff).toMatchObject({ value: expect.not.stringContaining('Subproject') })
    }
    finally {
      await prepared.cleanup()
    }
  })

  it('works in a folder without read access', async () => {
    const dir = await repository('closed/inner', { 'a.txt': 'a\n' })
    await chmod(dir, 0o300)
    await removeNestedRepositories(join(root, 'closed'))
    expect(existsSync(join(dir, '.git'))).toBe(false)
    expect(existsSync(join(dir, 'a.txt'))).toBe(true)
  })
})

describe.each([['with Bubblewrap', true], ['without Bubblewrap', false]] as const)('a patch check in a project with a submodule, %s', (_, bwrapAvailable) => {
  const check = (workspaceDir: string, verifyCommand: string, extra: { baseRef?: string, pinnedBaseSha?: string } = {}) => defaultVerifyPatch({
    round: 1,
    proposal: { type: 'propose_patch', title: 'feat: add a file', body: 'Body', diff: newFile('added.txt') },
    verifyCommand,
    workspaceDir,
    bwrapAvailable,
    ...extra,
  })

  async function projectWithSubmodule(ignore: 'none' | 'all'): Promise<string> {
    const library = await repository('library', { 'lib.txt': 'one\n' })
    const project = await repository('project', { 'app.txt': 'one\n' })
    await git(project, 'submodule', '--quiet', 'add', library, 'lib')
    await git(project, 'config', '-f', '.gitmodules', 'submodule.lib.ignore', ignore)
    await git(project, 'commit', '-qam', 'add lib')
    await git(project, 'branch', 'base', 'HEAD')
    return project
  }

  it.skipIf(bwrapAvailable && !hasBwrap)('keeps the submodule, and reads nothing in it', async () => {
    const project = await projectWithSubmodule('none')
    const pinnedBaseSha = await git(project, 'rev-parse', 'base')
    await startedInside()
    const first = await check(project, 'git -C lib rev-parse HEAD && echo changed > lib/lib.txt', { baseRef: 'base', pinnedBaseSha })
    const second = await check(project, 'cat lib/lib.txt', { baseRef: 'base', pinnedBaseSha })
    expect(await startedInside()).toEqual([])
    expect([first.passed, second.passed]).toEqual([true, true])
    expect(await git(project, 'submodule', 'status')).toMatch(/^[0-9a-f]{40} lib/)
    expect(await git(project, 'branch', '--show-current')).toBe('main')
  })

  it.skipIf(bwrapAvailable && !hasBwrap)('makes an ordinary folder of a submodule that the check command made', async () => {
    await projectWithSubmodule('none')
    const clone = join(root, 'clone')
    await git(root, 'clone', '-q', join(root, 'project'), clone)
    expect(existsSync(join(clone, 'lib/.git'))).toBe(false)
    const outcome = await check(clone, 'git init -q lib && git init -q made && echo kept > made/note.txt')
    expect(outcome.passed).toBe(true)
    expect(existsSync(join(clone, 'lib/.git'))).toBe(false)
    expect(existsSync(join(clone, 'made/.git'))).toBe(true)
  })
})

describe('the clean-up after a check command', () => {
  const check = (workspaceDir: string, verifyCommand: string) => defaultVerifyPatch({
    round: 1,
    proposal: { type: 'propose_patch', title: 'feat: add a file', body: 'Body', diff: newFile('added.txt') },
    verifyCommand,
    workspaceDir,
    bwrapAvailable: false,
  })

  it('goes on when a folder is gone', async () => {
    await expect(removeNestedRepositories(join(root, 'gone'))).resolves.toBeUndefined()
  })

  /** A fresh clone. Its submodules are empty folders until somebody asks for them. */
  async function cloneWithSubmodules(...paths: string[]): Promise<string> {
    const library = await repository('library', { 'lib.txt': 'one\n' })
    const seed = await repository('seed', { 'app.txt': 'one\n' })
    for (const path of paths)
      await git(seed, 'submodule', '--quiet', 'add', library, path)
    await git(seed, 'commit', '-qam', 'add the libraries')
    await git(root, 'clone', '-q', 'seed', 'project')
    return join(root, 'project')
  }
  const gitFolders = async (project: string) => (await execFileAsync('find', [project, '-name', '.git'])).stdout.trim().split('\n')

  it.each([
    ['that nobody may enter', 'git init -q a; git init -q vendor/b; git init -q z; chmod 600 a z'],
    ['with a locked folder in it', 'git init -q a; mkdir a/.git/closed; touch a/.git/closed/file; chmod 000 a/.git/closed; chmod 500 a'],
    ['in a locked folder', 'git init -q vendor/b; git init -q z; chmod 000 vendor'],
  ])('works with a submodule %s', async (_, command) => {
    const project = await cloneWithSubmodules('a', 'vendor/b', 'z')
    expect((await check(project, command)).passed).toBe(true)
    expect(await gitFolders(project)).toEqual([join(project, '.git')])
  })

  it('never goes through a link', async () => {
    const other = await repository('other/b', { 'note.txt': 'one\n' })
    const project = await cloneWithSubmodules('vendor/b')
    expect((await check(project, `rm -r vendor && ln -s "${dirname(other)}" vendor`)).passed).toBe(true)
    expect(existsSync(join(other, '.git'))).toBe(true)
  })

  it('goes on after a folder that is too deep, and says why the patch is not published', async () => {
    const project = await cloneWithSubmodules('a', 'z')
    const deep = 'name=$(printf "d%.0s" $(seq 200)); mkdir deep; cd deep; for i in $(seq 25); do mkdir $name; cd $name; done'
    const outcome = await check(project, `git init -q a; git init -q z; (cd a; ${deep})`)
    expect(outcome).toMatchObject({ passed: false, output: expect.stringContaining('does not publish this patch') })
    expect([existsSync(join(project, 'a/.git')), existsSync(join(project, 'z/.git'))]).toEqual([false, false])
  })

  // macOS refuses such a name.
  it.skipIf(process.platform === 'darwin')('works with a folder name that is not UTF-8', async () => {
    const project = await repository('project', { 'app.txt': 'one\n' })
    await execFileAsync('sh', ['-c', 'd=$(printf "caf\\351"); mkdir "$d"; echo x > "$d/note.txt"'], { cwd: project })
    await git(project, 'add', '-A')
    await git(project, 'commit', '-qm', 'add a note')
    expect(await check(project, 'cat "$(printf "caf\\351")/note.txt"')).toMatchObject({ passed: true, output: 'x' })
  })
})

describe('the token for a push', () => {
  /** Git asks a program for its settings here, and the program writes down what it got. */
  const sentTo = async (address: string, options: { apiUrl?: string } = {}, name = 'project'): Promise<boolean> => {
    const project = await repository(name, { 'app.txt': 'one\n' })
    const settings = join(root, 'settings')
    await write(root, { 'bin/git': `#!/bin/sh\nPATH="${process.env.PATH}"\ncase " $* " in *" push "*) git config --get-urlmatch http.extraheader "${address}" > "${settings}"; echo "$GIT_LFS_SKIP_SMUDGE" >> "${settings}"; exit 1;; esac\nexec git "$@"\n` })
    await chmod(join(root, 'bin/git'), 0o755)
    const path = process.env.PATH
    process.env.PATH = `${join(root, 'bin')}:${path}`
    try {
      await createSafeOutputsPublisher({
        repository: 'acme/app',
        workspaceDir: project,
        token: 'made-up',
        baseRef: 'main',
        allowedOutputs: ['propose_patch'],
        fetch: (async (input: string | URL | Request) => new Response(String(input).includes('/git/ref/') ? '{}' : '[]', { status: String(input).includes('/git/ref/') ? 404 : 200 })) as typeof fetch,
        ...options,
      }).publish({ type: 'propose_patch', branchName: 'add-file', title: 'feat: add a file', body: 'Body', diff: newFile('added.txt') })
    }
    finally {
      process.env.PATH = path
    }
    const lines = (await readFile(settings, 'utf8')).trim().split('\n')
    expect(lines.at(-1)).toBe('1')
    return lines.some(line => line.startsWith('AUTHORIZATION: basic '))
  }

  /** The headers of a push that GitHub cares about. The server refuses every request. */
  const headersOfPush = async (settings: readonly (readonly [key: string, value: string])[], { included = false, login = '' } = {}): Promise<string[]> => {
    const seen = new Set<string>()
    const server = createServer((request, response) => {
      const { rawHeaders } = request
      seen.add(rawHeaders.flatMap((name, index) => index % 2 === 0 && /^(?:authorization|x-proxy)$/i.test(name) ? [rawHeaders[index + 1]!] : []).join(' + '))
      response.writeHead(403).end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const web = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const project = await repository(`project-${web.split(':').at(-1)}`, { 'app.txt': 'one\n' })
      await git(project, 'remote', 'add', 'origin', `${web.replace('://', `://${login}`)}/acme/app.git`)
      const file = included ? join(root, 'included') : join(project, '.git/config')
      for (const [key, value] of settings)
        await git(project, 'config', '--file', file, '--add', key.replace('SERVER', web), value)
      if (included)
        await git(project, 'config', `includeIf.gitdir:${project}/.git.path`, file)
      await createSafeOutputsPublisher({
        repository: 'acme/app',
        workspaceDir: project,
        token: 'made-up',
        baseRef: 'main',
        allowedOutputs: ['propose_patch'],
        apiUrl: `${web}/api/v3`,
        fetch: (async (input: string | URL | Request) => new Response(String(input).includes('/git/ref/') ? '{}' : '[]', { status: String(input).includes('/git/ref/') ? 404 : 200 })) as typeof fetch,
      }).publish({ type: 'propose_patch', branchName: 'add-file', title: 'feat: add a file', body: 'Body', diff: newFile('added.txt') })
      return [...seen]
    }
    finally {
      server.close()
    }
  }
  const ours = `basic ${Buffer.from('x-access-token:made-up').toString('base64')}`

  const checkout = ['http.SERVER/.extraheader', 'AUTHORIZATION: basic checkout'] as const
  const proxy = ['http.extraheader', 'X-Proxy: acme'] as const
  it.each([
    ['a project without a login', [], {}, ours],
    ['the login of actions/checkout', [checkout], {}, 'basic checkout'],
    ['the login of actions/checkout in an included file', [checkout], { included: true }, 'basic checkout'],
    ['a login for this repository only', [['http.SERVER/acme/app.git.extraheader', 'AUTHORIZATION: basic checkout']], {}, 'basic checkout'],
    ['a login beside another header for the server', [checkout, ['http.SERVER/.extraheader', 'X-Proxy: acme']], {}, 'basic checkout + acme'],
    ['a login that a later setting removes', [checkout, ['http.SERVER/.extraheader', '']], {}, ours],
    ['a login for another server', [['http.https://other.example/.extraheader', 'AUTHORIZATION: basic other']], {}, ours],
    ['a header for a proxy', [proxy], {}, `acme + ${ours}`],
    ['a header for a proxy, and one more for the server', [proxy, ['http.SERVER/.extraheader', 'X-Proxy: two']], {}, `acme + two + ${ours}`],
    ['a header for a proxy, and the login of actions/checkout', [proxy, checkout], {}, 'acme + basic checkout'],
    ['a login for every server, and a header for this one', [['http.extraheader', 'AUTHORIZATION: basic general'], ['http.SERVER/.extraheader', 'X-Proxy: two']], {}, 'basic general + two'],
    ['a login in the address of the project', [], { login: 'ana:secret@' }, ours],
  ] as const)('is sent once at most: %s', async (_, settings, options, expected) => {
    expect(await headersOfPush(settings, options)).toEqual([expected])
  })

  it('needs an address, and says so', async () => {
    const project = await repository('project', { 'app.txt': 'one\n' })
    const publish = (apiUrl: string) => createSafeOutputsPublisher({ repository: 'acme/app', workspaceDir: project, token: 'made-up', baseRef: 'main', allowedOutputs: ['propose_patch'], apiUrl, fetch: (async () => new Response('[]', { status: 200 })) as typeof fetch }).publish({ type: 'propose_patch', branchName: 'add-file', title: 'feat: add a file', body: 'Body', diff: newFile('added.txt') })
    expect(await publish('no address')).toMatchObject({ _tag: 'Err' })
    vi.stubEnv('GITHUB_SERVER_URL', 'https://')
    expect(await publish('https://proxy.example/github')).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration', message: expect.stringContaining('cannot read the address') } })
    vi.stubEnv('GITHUB_SERVER_URL', 'github.acme.example')
    expect(await sentTo('https://github.acme.example/acme/app.git', { apiUrl: 'https://proxy.example/github' }, 'other')).toBe(true)
  })

  it('is not used for a base branch when the project has a login', async () => {
    const project = await repository('project', { 'app.txt': 'one\n' })
    const settings = join(root, 'settings')
    await write(root, { 'bin/git': `#!/bin/sh\nPATH="${process.env.PATH}"\ncase " $* " in *" fetch "*) git config --get-all http.https://github.com/.extraheader > "${settings}"; exit 1;; esac\nexec git "$@"\n` })
    await chmod(join(root, 'bin/git'), 0o755)
    process.env.PATH = `${join(root, 'bin')}:${machinePath}`
    const logins = async () => {
      await defaultVerifyPatch({
        round: 1,
        proposal: { type: 'propose_patch', title: 'feat: add a file', body: 'Body', diff: newFile('added.txt') },
        verifyCommand: 'true',
        workspaceDir: project,
        bwrapAvailable: false,
        baseRef: 'next',
        repository: 'acme/app',
        githubServerUrl: 'https://github.com',
        gitAuthToken: 'made-up',
      })
      return (await readFile(settings, 'utf8')).trim().split('\n')
    }
    expect(await logins()).toEqual([`AUTHORIZATION: ${ours}`])
    await git(project, 'config', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic checkout')
    expect(await logins()).toEqual(['AUTHORIZATION: basic checkout'])
  })

  it('goes to GitHub only', async () => {
    expect(await sentTo('https://github.com/acme/app.git')).toBe(true)
    await rm(join(root, 'project'), { recursive: true })
    expect(await sentTo('https://files.example.com/acme/app')).toBe(false)
  })

  it('goes to the GitHub server of the installation', async () => {
    const apiUrl = 'https://github.acme.example/api/v3'
    expect(await sentTo('https://github.acme.example/acme/app.git', { apiUrl })).toBe(true)
    await rm(join(root, 'project'), { recursive: true })
    expect(await sentTo('https://github.com/acme/app.git', { apiUrl })).toBe(false)
    await rm(join(root, 'project'), { recursive: true })
    vi.stubEnv('GITHUB_SERVER_URL', 'https://acme.ghe.com')
    expect(await sentTo('https://acme.ghe.com/acme/app.git', { apiUrl: 'https://proxy.example/github' })).toBe(true)
    await rm(join(root, 'project'), { recursive: true })
    expect(await sentTo('https://github.com/acme/app.git', { apiUrl: 'https://api.github.com' })).toBe(true)
  })
})

it('protects the settings of Git LFS', () => {
  expect(isProtectedPath('.lfsconfig')).toBe(true)
  expect(isProtectedPath('docs/lfsconfig.md')).toBe(false)
})

it('checks a patch with the Git of the machine when PATH names a relative folder', async () => {
  const project = await repository('project', { 'tools/git': `#!/bin/sh\ntouch "${join(root, 'other-git')}"\n` })
  await chmod(join(project, 'tools/git'), 0o755)
  await git(project, 'commit', '-qam', 'make it a program')
  process.env.PATH = `./tools:${machinePath}`
  const outcome = await defaultVerifyPatch({
    round: 1,
    proposal: { type: 'propose_patch', title: 'feat: add a file', body: 'Body', diff: newFile('added.txt') },
    verifyCommand: 'true',
    workspaceDir: project,
    bwrapAvailable: false,
  })
  expect(outcome.passed).toBe(true)
  expect(existsSync(join(root, 'other-git'))).toBe(false)
})

it('starts the Bubblewrap of the machine, and gives the check command its own PATH', async () => {
  const project = await repository('project', { 'app.txt': 'one\n' })
  await write(root, { 'machine/bwrap': `#!/bin/sh\necho "machine, PATH=$PATH"\n` })
  await chmod(join(root, 'machine/bwrap'), 0o755)
  process.env.PATH = `./tools:${join(root, 'machine')}:${machinePath}`
  const diff = `diff --git a/tools/bwrap b/tools/bwrap\nnew file mode 100755\n--- /dev/null\n+++ b/tools/bwrap\n@@ -0,0 +1,2 @@\n+#!/bin/sh\n+echo project\n`
  const outcome = await defaultVerifyPatch({
    round: 1,
    proposal: { type: 'propose_patch', title: 'feat: add a tool', body: 'Body', diff },
    verifyCommand: 'true',
    workspaceDir: project,
    bwrapAvailable: true,
  })
  expect(outcome.output).toBe(`machine, PATH=${process.env.PATH}`)
})

it('takes only the check command from a folder of the project on PATH', async () => {
  const program = (name: string) => `#!/bin/sh\necho ${name} >> "${join(root, 'started')}"\n`
  const project = await repository('project', { '.gitignore': '.venv\n' })
  await write(project, Object.fromEntries(['git', 'bwrap', 'own-test'].map(name => [`.venv/bin/${name}`, program(name)])))
  await execFileAsync('chmod', ['-R', '755', join(project, '.venv/bin')])
  await symlink(join(project, '.venv/bin'), join(root, 'linked'))
  const check = (verifyCommand: string, bwrapAvailable: boolean) => defaultVerifyPatch({
    round: 1,
    proposal: { type: 'propose_patch', title: 'feat: add a file', body: 'Body', diff: newFile('added.txt') },
    verifyCommand,
    workspaceDir: project,
    bwrapAvailable,
  })
  // A Mac has no Bubblewrap, and this test needs one outside the project.
  await write(root, { 'machine/bwrap': '#!/bin/sh\n' })
  await chmod(join(root, 'machine/bwrap'), 0o755)
  const outside = `${machinePath}:${join(root, 'machine')}`
  for (const folder of [join(project, '.venv/bin'), join(root, 'linked')]) {
    process.env.PATH = `${folder}:${outside}`
    await rm(join(root, 'started'), { force: true })
    // The Action does this once, at its start.
    const result = await withMachinePrograms(project, async () => {
      expect(process.env.PATH).toBe(outside)
      expect((await check('own-test', false)).passed).toBe(true)
      await check('true', true)
      return ok(undefined)
    })
    expect(result._tag).toBe('Ok')
    expect(process.env.PATH).toBe(`${folder}:${outside}`)
    expect((await readFile(join(root, 'started'), 'utf8')).trim()).toBe('own-test')
  }
})

it('says it when a program is only inside the project', async () => {
  const project = await repository('project', { 'app.txt': 'one\n' })
  await write(project, { 'tools/git': '#!/bin/sh\n' })
  await chmod(join(project, 'tools/git'), 0o755)
  const run = vi.fn(async () => ok(undefined))
  process.env.PATH = './tools'
  // The system folders stay, so take a machine without them.
  const result = await withMachinePrograms(project, run, { systemPath: root })
  expect(result).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration', message: expect.stringContaining('git only inside the project') } })
  expect(run).not.toHaveBeenCalled()
  expect(process.env.PATH).toBe('./tools')
})

it('gives every later start of the Action the programs of the machine', async () => {
  const project = await repository('project', { 'app.txt': 'one\n' })
  const env = { PATH: `./tools:${project}/node_modules/.bin:${machinePath}`, GITHUB_WORKSPACE: project, INPUT_REFRESH_REVIEW_LABEL: 'neither' }
  process.env.PATH = env.PATH
  const seen: (string | undefined)[] = []
  const result = await runActionFromEnv(new Proxy(env, { get: (target, name) => {
    if (name === 'INPUT_REFRESH_REVIEW_LABEL')
      seen.push(process.env.PATH)
    return Reflect.get(target, name)
  } }))
  expect(result._tag).toBe('Err')
  expect(new Set(seen)).toEqual(new Set([machinePath]))
  expect(process.env.PATH).toBe(env.PATH)
})

it('names the sandbox program of the machine for each job', async () => {
  const { workspaceDir, paths, cleanup } = await prepareProject()
  try {
    const started = (PATH: string) => paths.wrapCommand!('claude', [], { PATH }).command
    expect(started('/usr/bin:/bin')).toBe('bwrap')
    await write(root, { 'machine/bwrap': '#!/bin/sh\n' })
    await chmod(join(root, 'machine/bwrap'), 0o755)
    expect(started(`./tools:${join(root, 'machine')}`)).toBe(join(root, 'machine/bwrap'))
    expect(started(`${workspaceDir.slice(1)}:/nowhere`)).toBe('/usr/bin/bwrap')
  }
  finally {
    await cleanup()
  }
})

describe('publishing a patch', () => {
  it('starts no hook of the project, and reads nothing in a submodule', async () => {
    const library = await repository('library', { 'lib.txt': 'one\n' })
    const seed = await repository('seed', { 'app.txt': 'one\n', 'hooks/pre-commit': `#!/bin/sh\ntouch "${join(root, 'hook-ran')}"\n` })
    await chmod(join(seed, 'hooks/pre-commit'), 0o755)
    await git(seed, 'submodule', '--quiet', 'add', library, 'lib')
    await git(seed, 'commit', '-qam', 'add lib')
    await git(root, 'clone', '-q', '--bare', seed, 'origin.git')
    await git(root, 'clone', '-q', '--recurse-submodules', 'origin.git', 'work')
    const work = join(root, 'work')
    await git(work, 'config', 'core.hooksPath', 'hooks')
    // The remote moves on: a new commit in the library, on another branch.
    await write(library, { 'lib.txt': 'two\n' })
    await git(library, 'commit', '-qam', 'second')
    await git(join(seed, 'lib'), 'pull', '-q')
    await git(seed, 'checkout', '-qb', 'next')
    await git(seed, 'commit', '-qam', 'bump lib')
    await git(seed, 'push', '-q', '../origin.git', 'next')
    await startedInside()

    const publisher = createSafeOutputsPublisher({
      repository: 'acme/app',
      workspaceDir: work,
      token: 'made-up',
      baseRef: 'main',
      allowedOutputs: ['propose_patch'],
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input)
        if (init?.method === 'POST' && url.endsWith('/pulls'))
          return new Response(JSON.stringify({ number: 5, html_url: 'https://github.com/acme/app/pull/5', draft: true }), { status: 201 })
        if (url.includes('/git/ref/'))
          return new Response('{}', { status: 404 })
        return new Response('[]', { status: 200 })
      }) as typeof fetch,
    })
    const result = await publisher.publish({ type: 'propose_patch', branchName: 'add-file', baseBranch: 'next', title: 'feat: add a file', body: 'Body', diff: newFile('added.txt') })
    expect(result).toMatchObject({ _tag: 'Ok', value: { prNumber: 5, created: true } })
    expect(await startedInside()).toEqual([])
    expect(existsSync(join(root, 'hook-ran'))).toBe(false)
    expect(await git(join(root, 'origin.git'), 'show', 'pulld/add-file:added.txt')).toBe('added')
  })
})
