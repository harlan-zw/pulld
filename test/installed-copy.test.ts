import type { ServiceFs } from '../src/service.ts'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli.ts'
import { checkInstalledCopy } from '../src/installed-copy.ts'
import { SERVICE_LAUNCHD_LABEL } from '../src/service.ts'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/** A home folder with these files, and with these folders as Git repositories. */
async function home(files: string[], repositories: string[]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pulld-copy-')))
  roots.push(root)
  for (const folder of repositories)
    await mkdir(join(root, folder, '.git'), { recursive: true })
  for (const file of files) {
    await mkdir(join(root, file, '..'), { recursive: true })
    await writeFile(join(root, file), '{}')
  }
  return root
}

const PROGRAM = 'node_modules/pulldemon/bin/pulld.mjs'
const temporary = 'This copy of Pulldemon is temporary, so a background service would lose it.'
const inProject = 'This copy of Pulldemon belongs to a project, so a background service would change with it.'
const install = (command: string) => `\n\nInstall it, then try again:\n  npm install --global pulldemon\n  ${command}`

describe('a background service needs an installed copy', () => {
  it.each([
    ['npx', `.npm/_npx/1a2b/${PROGRAM}`],
    ['pnpm dlx', `.cache/pnpm/dlx/1a2b/19f/node_modules/.pnpm/pulldemon@1.0.0/${PROGRAM}`],
    ['bunx', `tmp/bunx-1000-pulldemon@latest/${PROGRAM}`],
    ['yarn dlx', `tmp/xfs-1a2b/dlx-4242/${PROGRAM}`],
  ])('refuses the copy of %s', async (_name, program) => {
    const root = await home([program], [])
    expect(checkInstalledCopy({ program: join(root, program), env: { HOME: root }, command: 'pulldemon watch --install' }))
      .toEqual({ _tag: 'Err', error: { _tag: 'Configuration', message: temporary + install('pulldemon watch --install') } })
  })

  it.each([
    ['a dev dependency', `code/app/${PROGRAM}`, ['code/app/package.json']],
    ['a dev dependency of pnpm', `code/app/node_modules/.pnpm/pulldemon@1.0.0/${PROGRAM}`, ['code/app/package.json']],
    ['a package of a monorepo', `code/app/packages/web/${PROGRAM}`, ['code/app/packages/web/package.json']],
    ['a package folder of Yarn', `code/app/.yarn/unplugged/pulldemon-npm-1.0.0-1a2b/${PROGRAM}`, ['code/app/package.json']],
  ])('refuses %s', async (_name, program, files) => {
    // The home folder is a repository too, which must not hide the one of the project.
    for (const repositories of [['code/app'], ['code/app', '.']]) {
      const root = await home([program, ...files], repositories)
      expect(checkInstalledCopy({ program: join(root, program), env: { HOME: root }, command: 'pulldemon service install' }))
        .toEqual({ _tag: 'Err', error: { _tag: 'Configuration', message: inProject + install('pulldemon service install') } })
    }
  })

  it.each([
    ['npm', `.npm-global/lib/${PROGRAM}`, [], []],
    ['pnpm', `.local/share/pnpm/global/5/node_modules/.pnpm/pulldemon@1.0.0/${PROGRAM}`, ['.local/share/pnpm/global/5/package.json'], []],
    ['Bun', `.bun/install/global/${PROGRAM}`, ['.bun/install/global/package.json'], []],
    ['nvm, which is a Git clone', `.nvm/versions/node/v24.0.0/lib/${PROGRAM}`, ['.nvm/package.json'], ['.nvm']],
    ['Homebrew, which is a Git clone', `opt/homebrew/lib/${PROGRAM}`, [], ['opt/homebrew']],
    ['a folder of its own', `.local/share/pulldemon/${PROGRAM}`, ['.local/share/pulldemon/package.json'], []],
    ['the source of Pulldemon', 'code/pulld/bin/pulld.mjs', ['code/pulld/package.json'], ['code/pulld']],
  ])('accepts a copy from %s', async (_name, program, files, repositories) => {
    for (const more of [[], ['.']]) {
      const root = await home([program, ...files], [...repositories, ...more])
      expect(checkInstalledCopy({ program: join(root, program), env: { HOME: root }, command: 'pulldemon service install' })).toMatchObject({ _tag: 'Ok' })
    }
  })
})

describe('the commands of the service', () => {
  /** Runs a command from a copy in a project. `files` are the only files that the service code can see. */
  async function run(args: string[], options: { platform: NodeJS.Platform, env?: NodeJS.ProcessEnv, files?: Record<string, string> }) {
    const root = await home([`code/app/${PROGRAM}`, 'code/app/package.json'], ['code/app'])
    const changes: string[] = []
    const files = Object.fromEntries(Object.entries(options.files ?? {}).map(([path, text]) => [path.replace('~', root), text]))
    const change = async (path: string) => void changes.push(path)
    const serviceFs = {
      exists: path => path in files,
      readFile: async (path) => {
        if (path in files)
          return files[path]!
        throw new Error('ENOENT')
      },
      writeFile: change,
      mkdir: change,
      chmod: change,
      rm: change,
    } as ServiceFs
    let stderr = ''
    const code = await runCli(args, {
      env: { HOME: root, PATH: '/usr/bin:/bin', ...options.env },
      platform: options.platform,
      pulldBin: join(root, `code/app/${PROGRAM}`),
      serviceFs,
      exec: async (command) => {
        changes.push(command)
        return { exitCode: 0, stdout: '', stderr: '' }
      },
      stdout: () => {},
      stderr: (text) => { stderr += text },
    })
    return { code, stderr, changes }
  }

  it.each([[['service', 'install']], [['service', 'install', '--dry-run']], [['service', 'install', '--force']]])('%j changes nothing', async (args) => {
    for (const platform of ['linux', 'darwin'] as const)
      expect(await run(args, { platform })).toEqual({ code: 1, stderr: `${inProject}${install('pulldemon service install')}\n`, changes: [] })
  })

  const cgroup = (unit: string) => ({ '/proc/self/cgroup': `0::/user.slice/user-1000.slice/user@1000.service/app.slice/${unit}\n` })

  it.each([
    ['systemd', ['start'], { platform: 'linux', files: cgroup('pulld-daemon.service') }, 'pulldemon service install --force'],
    ['launchd', ['start'], { platform: 'darwin', env: { XPC_SERVICE_NAME: 'dev.pulld.daemon' } }, 'pulldemon service install --force'],
    ['systemd, with the check after sleep', ['start'], { platform: 'linux', files: { ...cgroup('pulld-daemon.service'), '~/.config/systemd/user/pulld-monitors-catchup.service': '' } }, 'pulldemon service install --force --with-catchup'],
    ['systemd, as the check after sleep', ['monitors', 'run'], { platform: 'linux', files: { ...cgroup('pulld-monitors-catchup.service'), '~/.config/systemd/user/pulld-monitors-catchup.service': '' } }, 'pulldemon service install --force --with-catchup'],
  ] as const)('an older service says what to do: %s', async (_name, args, options, command) => {
    expect(await run([...args], options)).toEqual({ code: 1, stderr: `${inProject}${install(command)}\n`, changes: [] })
  })

  // It starts a real job, so it runs only on a hosted Mac.
  it.runIf(process.platform === 'darwin' && process.env.GITHUB_ACTIONS === 'true')('launchd puts the label in the environment of the service', async () => {
    const file = join(await home([], []), 'label')
    execFileSync('launchctl', ['submit', '-l', SERVICE_LAUNCHD_LABEL, '--', '/bin/sh', '-c', `printf %s "$XPC_SERVICE_NAME" > ${file}`])
    try {
      await vi.waitFor(async () => expect(await readFile(file, 'utf8')).toBe(SERVICE_LAUNCHD_LABEL), 10_000)
    }
    finally {
      execFileSync('launchctl', ['remove', SERVICE_LAUNCHD_LABEL])
    }
  })

  it.each([
    ['a person', { platform: 'linux', files: cgroup('claude-remote-control.service') }],
    ['a person on a Mac', { platform: 'darwin', env: { XPC_SERVICE_NAME: 'application.com.apple.Terminal' } }],
    ['a service with another name', { platform: 'linux', files: cgroup('my-pulld-daemon.service') }],
    ['a system without these files', { platform: 'linux' }],
  ] as const)('start still works for %s', async (_name, options) => {
    expect((await run(['start'], options)).stderr).not.toContain('npm install --global')
  })
})
