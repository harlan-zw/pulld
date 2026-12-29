import type { ServiceFs } from '../src/service.ts'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli.ts'
import { checkInstalledCopy, chooseServiceFiles } from '../src/installed-copy.ts'
import { renderLaunchdCatchupPlist, renderLaunchdLauncherScript, renderSystemdCatchupService, renderSystemdService, SERVICE_LAUNCHD_LABEL, SERVICE_SYSTEMD_UNIT } from '../src/service.ts'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/** A home folder with these files, and with these folders as Git repositories. */
async function home(files: string[], repositories: string[]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pulld-copy-')))
  roots.push(root)
  for (const folder of repositories) {
    await mkdir(join(root, folder, '.git'), { recursive: true })
    await writeFile(join(root, folder, '.git/HEAD'), 'ref: refs/heads/main\n')
  }
  for (const file of files) {
    await mkdir(join(root, file, '..'), { recursive: true })
    await writeFile(join(root, file), '{}')
  }
  return root
}

const PROGRAM = 'node_modules/pulldemon/bin/pulld.mjs'
const temporary = 'This copy of Pulldemon is temporary, so a background service would lose it.'
const inProject = 'This copy of Pulldemon belongs to a project, so a background service would change with it.'
/** `npm install --global` in the same terminal would use the folder of the project again. */
const installElsewhere = (command: string) => `\n\nOpen a new terminal in your home folder, then run:\n  npm install --global pulldemon\n  ${command}`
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
    ['Yarn, with ~/.config in Git', `.config/yarn/global/${PROGRAM}`, ['.config/yarn/global/package.json'], ['.config']],
    ['pnpm 11, with ~/.local/share in Git', `.local/share/pnpm/global/v11/91316-1a2b-0/node_modules/.pnpm/pulldemon@1.0.0/${PROGRAM}`, ['.local/share/pnpm/global/v11/91316-1a2b-0/package.json'], ['.local/share']],
    ['pnpm, with ~/.local/share in Git', `.local/share/pnpm/global/5/${PROGRAM}`, ['.local/share/pnpm/global/5/package.json'], ['.local/share']],
    ['nvm, which is a Git clone', `.nvm/versions/node/v24.0.0/lib/${PROGRAM}`, ['.nvm/package.json'], ['.nvm']],
    ['Homebrew, which is a Git clone', `opt/homebrew/lib/${PROGRAM}`, ['opt/homebrew/bin/brew'], ['opt/homebrew']],
    ['nvm in a folder that the person chose', `tools/nvm/versions/node/v24.0.0/lib/${PROGRAM}`, ['tools/nvm/nvm.sh'], ['tools/nvm']],
    ['asdf in a folder that the person chose', `tools/asdf/installs/nodejs/24.0.0/lib/${PROGRAM}`, ['tools/asdf/asdf.sh'], ['tools/asdf']],
    ['nodenv in a folder that the person chose', `tools/nodenv/versions/24.0.0/lib/${PROGRAM}`, ['tools/nodenv/bin/nodenv'], ['tools/nodenv']],
    ['a folder of its own', `.local/share/pulldemon/${PROGRAM}`, ['.local/share/pulldemon/package.json'], []],
    ['a folder with an empty .git, which Git ignores', `tools/${PROGRAM}`, ['tools/package.json', 'tools/.git/note'], []],
  ])('accepts a copy from %s', async (_name, program, files, repositories) => {
    for (const more of [[], ['.']]) {
      const root = await home([program, ...files], [...repositories, ...more])
      expect(checkInstalledCopy({ program: join(root, program), env: { HOME: root }, command: 'pulldemon service install' })).toMatchObject({ _tag: 'Ok' })
    }
  })
})

describe('a package store outside the project', () => {
  const store = `.local/share/pnpm/store/v11/links/@/pulldemon/1.0.0/1a2b/${PROGRAM}`
  const command = 'pulldemon service install'

  it('is refused when the project started it', async () => {
    const root = await home([store, 'code/app/package.json', '.local/share/pnpm/global/v11/1a2b/note'], ['code/app', '.nvm'])
    const started = async (from: string) => {
      const link = join(root, from, '../../..')
      await mkdir(dirname(link), { recursive: true })
      await symlink(join(root, store, '../..'), join(root, from, '../..'))
      return checkInstalledCopy({ program: join(root, store), startedFrom: join(root, from), env: { HOME: root }, command })
    }
    await mkdir(join(root, 'code/app/node_modules'), { recursive: true })
    await mkdir(join(root, '.local/share/pnpm/global/v11/1a2b/node_modules'), { recursive: true })
    expect(await started(`code/app/${PROGRAM}`)).toEqual({ _tag: 'Err', error: { _tag: 'Configuration', message: inProject + install(command) } })
    expect(await started(`.local/share/pnpm/global/v11/1a2b/${PROGRAM}`)).toMatchObject({ _tag: 'Ok' })
  })

  // pnpm 10 and 11 can start a dev dependency directly from the store.
  it('is refused when the person stands in the project that has it', async () => {
    const root = await home([store, 'code/app/packages/web/note', 'code/other/note'], ['code/app', 'code/other', '.'])
    await mkdir(join(root, 'code/app/node_modules'), { recursive: true })
    await symlink(join(root, store, '../..'), join(root, 'code/app/node_modules/pulldemon'))
    await mkdir(join(root, 'node_modules'), { recursive: true })
    await symlink(join(root, store, '../..'), join(root, 'node_modules/pulldemon'))
    const check = (cwd: string, startedFrom?: string) => checkInstalledCopy({ program: join(root, store), startedFrom: join(root, startedFrom ?? store), env: { HOME: root }, command, cwd: join(root, cwd) })
    for (const cwd of ['code/app', 'code/app/packages/web'])
      expect(check(cwd)).toEqual({ _tag: 'Err', error: { _tag: 'Configuration', message: inProject + install(command) } })
    for (const cwd of ['code/other', '.'])
      expect(check(cwd)).toMatchObject({ _tag: 'Ok' })

    // The global command shares the file with the project, but it starts through its own link.
    const global = '.local/share/pnpm/global/v11/a00b1c54299c4095be68439757ca076439928580af003e7c19d383019a5549f7'
    await mkdir(join(root, global, 'node_modules'), { recursive: true })
    await symlink(join(root, store, '../..'), join(root, global, 'node_modules/pulldemon'))
    expect(check('code/app', `${global}/${PROGRAM}`)).toMatchObject({ _tag: 'Ok' })
  })

  it('looks only at the file that it started', async () => {
    const root = await home([`.npm-global/lib/${PROGRAM}`, `code/app/${PROGRAM}`, '.nvm/versions/node/v24/bin/pulldemon'], ['code/app', '.nvm'])
    for (const other of [`code/app/${PROGRAM}`, '.nvm/versions/node/v24/bin/pulldemon'])
      expect(checkInstalledCopy({ program: join(root, `.npm-global/lib/${PROGRAM}`), startedFrom: join(root, other), env: { HOME: root }, command })).toMatchObject({ _tag: 'Ok' })
  })
})

describe('the files that a service starts', () => {
  const KEY = 'a00b1c54299c4095be68439757ca076439928580af003e7c19d383019a5549f7'
  /** pnpm gives each version its own folder, and keeps one link to the current one. */
  async function pnpmHome(version: 10 | 11, folder = '.local/share/pnpm', repositories: string[] = []) {
    const [file, link, target] = version === 10
      ? [`${folder}/global/5/.pnpm/pulldemon@1.0.0/${PROGRAM}`, `${folder}/global/5/node_modules/pulldemon`, `${folder}/global/5/.pnpm/pulldemon@1.0.0/node_modules/pulldemon`]
      : [`${folder}/store/v11/links/@/pulldemon/1.0.0/1a2b/${PROGRAM}`, `${folder}/global/v11/${KEY}`, `${folder}/global/v11/29fd21-1a2a4e926ae-c0987b21a0cf3881`]
    const root = await home([file, 'code/app/note'], repositories)
    await mkdir(dirname(join(root, link)), { recursive: true })
    if (version === 11) {
      await mkdir(join(root, target, 'node_modules'), { recursive: true })
      await symlink(join(root, dirname(dirname(file))), join(root, target, 'node_modules/pulldemon'))
    }
    await symlink(join(root, target), join(root, link))
    const stable = version === 10 ? `${link}/bin/pulld.mjs` : `${link}/${PROGRAM}`
    return { root, program: join(root, file), stable: join(root, stable), startedFrom: join(root, version === 10 ? file : stable) }
  }

  it.each([10, 11] as const)('follow an update of pnpm %i', async (version) => {
    const { root, program, stable, startedFrom } = await pnpmHome(version)
    expect(chooseServiceFiles({ program, startedFrom, node: process.execPath, env: { HOME: root } })).toEqual({ program: stable, node: process.execPath })
  })

  it('stay as they are when a project holds the link', async () => {
    const { root, program, stable } = await pnpmHome(11)
    const link = join(root, 'code/app/pnpm/global/v11', KEY)
    await mkdir(dirname(link), { recursive: true })
    await symlink(dirname(dirname(dirname(dirname(stable)))), link)
    const startedFrom = join(link, PROGRAM)
    const choose = () => chooseServiceFiles({ program, startedFrom, node: process.execPath, env: { HOME: root } }).program
    expect(choose()).toBe(startedFrom)
    await mkdir(join(root, 'code/app/.git'), { recursive: true })
    await writeFile(join(root, 'code/app/.git/HEAD'), '')
    expect(choose()).toBe(program)
  })

  it('stay as they are when the link leads to another copy, or there is none', async () => {
    const [own, other] = [await pnpmHome(11), await pnpmHome(11)]
    expect(chooseServiceFiles({ program: own.program, startedFrom: other.startedFrom, node: process.execPath, env: { HOME: own.root } }).program).toBe(own.program)
    const root = await home([`.npm-global/lib/${PROGRAM}`], [])
    const program = join(root, `.npm-global/lib/${PROGRAM}`)
    expect(chooseServiceFiles({ program, startedFrom: program, node: process.execPath, env: { HOME: root } }).program).toBe(program)
  })

  it('follow an upgrade of Node.js in Homebrew', async () => {
    for (const formula of ['node', 'node@24']) {
      const root = await home([`opt/homebrew/Cellar/${formula}/24.1.0/bin/node`, `.npm-global/lib/${PROGRAM}`], ['opt/homebrew'])
      const node = join(root, `opt/homebrew/Cellar/${formula}/24.1.0/bin/node`)
      const choose = () => chooseServiceFiles({ program: join(root, `.npm-global/lib/${PROGRAM}`), node, env: { HOME: root } }).node
      expect(choose()).toBe(node)
      await mkdir(join(root, 'opt/homebrew/opt'))
      await symlink(join(root, `opt/homebrew/Cellar/${formula}/24.1.0`), join(root, `opt/homebrew/opt/${formula}`))
      expect(choose()).toBe(join(root, `opt/homebrew/opt/${formula}/bin/node`))
    }
  })
})

describe('a global folder inside a repository', () => {
  const command = 'pulldemon service install'

  it.each([
    ['nodeenv', `code/app/.venv/lib/${PROGRAM}`],
    ['an npm prefix', `code/app/.npm-global/lib/${PROGRAM}`],
  ])('is refused wherever the person stands: %s', async (_name, program) => {
    const root = await home([program, 'code/app/src/index.ts', 'code/app/libs/shared/src/index.ts', 'other/note'], ['code/app', 'code/app/libs/shared', '.'])
    const check = (cwd: string) => checkInstalledCopy({ program: join(root, program), env: { HOME: root }, command, fromSource: true, cwd: join(root, cwd) })
    for (const cwd of ['code/app', 'code/app/src', 'code/app/libs/shared/src', 'other', '.'])
      expect(check(cwd)).toEqual({ _tag: 'Err', error: { _tag: 'Configuration', message: inProject + installElsewhere(command) } })
  })

  it('is refused for Node.js too', async () => {
    const [program, node] = [`.npm-global/lib/${PROGRAM}`, 'code/app/.tools/node/bin/node']
    const root = await home([program, node], ['code/app'])
    expect(checkInstalledCopy({ program: join(root, program), node: join(root, node), env: { HOME: root }, command, cwd: join(root, 'code/app') }))
      .toMatchObject({ _tag: 'Err', error: { message: `This Node.js belongs to a project, so a background service would change with it.\n\nInstall Node.js for your user account. Then open a new terminal in your home folder and run:\n  ${command}` } })
  })

  it('stays accepted for nvm and Homebrew', async () => {
    const [program, node] = [`.nvm/versions/node/v24.0.0/lib/${PROGRAM}`, 'opt/homebrew/Cellar/node/24.0.0/bin/node']
    const root = await home([program, node, 'code/app/note', 'opt/homebrew/bin/brew'], ['.nvm', 'opt/homebrew', 'code/app'])
    expect(checkInstalledCopy({ program: join(root, program), node: join(root, node), env: { HOME: root }, command, cwd: join(root, 'code/app') })).toMatchObject({ _tag: 'Ok' })
  })
})

describe('node.js for the service', () => {
  const program = `.npm-global/lib/${PROGRAM}`
  const command = 'pulldemon service install'

  it('is refused when it belongs to a project', async () => {
    const node = 'code/app/node_modules/node/bin/node'
    const root = await home([program, node, 'code/app/package.json'], ['code/app'])
    expect(checkInstalledCopy({ program: join(root, program), node: join(root, node), env: { HOME: root }, command })).toEqual({
      _tag: 'Err',
      error: { _tag: 'Configuration', message: `This Node.js belongs to a project, so a background service would change with it.\n\nInstall Node.js for your user account, then try again:\n  ${command}` },
    })
  })

  it.each([
    ['nvm, which is a Git clone', '.nvm/versions/node/v24.0.0/bin/node', ['.nvm']],
    ['Homebrew, which is a Git clone', 'opt/homebrew/Cellar/node/24.0.0/bin/node', ['opt/homebrew'], ['opt/homebrew/bin/brew']],
    ['pnpm', '.local/share/pnpm/nodejs/24.0.0/bin/node', []],
    ['a global package', '.npm-global/lib/node_modules/node/bin/node', []],
  ] as [string, string, string[], string[]?][])('is accepted from %s', async (_name, node, repositories, files = []) => {
    const root = await home([program, node, ...files], repositories)
    expect(checkInstalledCopy({ program: join(root, program), node: join(root, node), env: { HOME: root }, command })).toMatchObject({ _tag: 'Ok' })
  })
})

describe('a Node.js that belongs to the system', () => {
  it('names the installation that works without its rights', async () => {
    const root = await home([`code/app/${PROGRAM}`, 'code/app/package.json', 'usr/bin/node', 'usr/lib/note'], ['code/app'])
    const message = () => {
      const refused = checkInstalledCopy({ program: join(root, `code/app/${PROGRAM}`), node: join(root, 'usr/bin/node'), env: { HOME: root }, command: 'pulldemon service install' })
      return refused._tag === 'Err' ? refused.error.message : ''
    }
    expect(message()).not.toContain('EACCES')
    await chmod(join(root, 'usr/lib'), 0o555)
    try {
      expect(message()).toContain('  pulldemon service install\n\nIf npm says EACCES, run these instead:\n  npm install --global --prefix ~/.local pulldemon\n  ~/.local/bin/pulldemon service install')
    }
    finally {
      await chmod(join(root, 'usr/lib'), 0o755)
    }
  })
})

describe('a clone of Pulldemon', () => {
  const clone = 'code/pulld/bin/pulld.mjs'
  const command = 'pulldemon service install'

  it('is refused too, and the person can choose it', async () => {
    const root = await home([clone, 'code/pulld/package.json'], ['code/pulld'])
    const copy = { program: join(root, clone), env: { HOME: root }, command }
    expect(checkInstalledCopy(copy)).toEqual({ _tag: 'Err', error: { _tag: 'Configuration', message: inProject + install(command) } })
    expect(checkInstalledCopy({ ...copy, fromSource: false }))
      .toEqual({ _tag: 'Err', error: { _tag: 'Configuration', message: `${inProject}${install(command)}\n\nTo run the service from your own clone of Pulldemon, run this inside it:\n  node bin/pulld.mjs service install --from-source` } })
    expect(checkInstalledCopy({ ...copy, fromSource: true })).toMatchObject({ _tag: 'Ok' })
  })

  it('is refused behind a link from the global folder', async () => {
    const root = await home([clone, 'code/pulld/package.json', '.npm-global/lib/node_modules/other'], ['code/pulld'])
    await symlink(join(root, 'code/pulld'), join(root, '.npm-global/lib/node_modules/pulldemon'))
    expect(checkInstalledCopy({ program: join(root, `.npm-global/lib/${PROGRAM}`), env: { HOME: root }, command })).toMatchObject({ _tag: 'Err' })
  })

  it.each([['a temporary copy', `.npm/_npx/1a2b/${PROGRAM}`], ['a dev dependency', `code/app/${PROGRAM}`]])('does not open the way for %s', async (_name, program) => {
    const root = await home([program, 'code/app/package.json'], ['code/app'])
    const refused = checkInstalledCopy({ program: join(root, program), env: { HOME: root }, command, fromSource: true })
    expect(refused).toMatchObject({ _tag: 'Err', error: { message: expect.not.stringContaining('--from-source') } })
  })
})

describe('the commands of the service', () => {
  /** Runs a command from a copy in a project. `files` are the only files that the service code can see. */
  async function run(args: string[], options: { platform: NodeJS.Platform, env?: NodeJS.ProcessEnv, files?: Record<string, string>, program?: string, node?: string, cwd?: string, active?: boolean }) {
    const { program = `code/app/${PROGRAM}` } = options
    const root = await home([program, 'code/app/package.json'], ['code/app', 'code/pulld'])
    // A service file names real files, except for the ones in the folder `old`.
    for (const [, file] of Object.values(options.files ?? {}).join('\n').matchAll(/\/HOME\/((?!old\/)[^"'<\n]*?\/(?:pulld\.mjs|node))(?=["'<\s])/g)) {
      await mkdir(dirname(join(root, file!)), { recursive: true })
      await writeFile(join(root, file!), '', { flag: 'a' })
    }
    const changes: string[] = []
    const waits: number[] = []
    const files = Object.fromEntries(Object.entries(options.files ?? {}).map(([path, text]) => [path.replace('~', root), text.replaceAll('/HOME', root)]))
    const change = async (path: string) => void changes.push(path)
    const serviceFs = {
      exists: path => path in files || existsSync(path),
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
    let stdout = ''
    let stderr = ''
    const code = await runCli(args, {
      env: { HOME: root, PATH: '/usr/bin:/bin', ...options.env },
      platform: options.platform,
      ...(options.cwd ? { cwd: join(root, options.cwd) } : {}),
      wait: async ms => void waits.push(ms),
      pulldBin: join(root, program),
      ...(options.node ? { nodeBin: join(root, options.node) } : {}),
      serviceFs,
      exec: async (command) => {
        changes.push(command)
        return { exitCode: 0, stdout: options.active === false ? 'activating' : 'active', stderr: '' }
      },
      stdout: (text) => { stdout += text },
      stderr: (text) => { stderr += text },
    })
    return { code, stdout, stderr, changes, waits }
  }

  it.each([[['service', 'install']], [['service', 'install', '--dry-run']], [['service', 'install', '--force']]])('%j changes nothing', async (args) => {
    for (const platform of ['linux', 'darwin'] as const)
      expect(await run(args, { platform })).toEqual({ code: 1, stdout: '', stderr: `${inProject}${install(`pulldemon service install${args.includes('--force') ? ' --force' : ''}`)}\n`, changes: [], waits: [] })
  })

  const cgroup = (unit: string) => ({ '/proc/self/cgroup': `0::/user.slice/user-1000.slice/user@1000.service/app.slice/${unit}\n` })

  /** The files that `service install` writes, as every version since 0.24 wrote them. /HOME is the home folder. */
  function installedFiles(platform: 'linux' | 'darwin', { program = `/HOME/code/app/${PROGRAM}` as string, node = process.execPath, fromSource = false, withCatchup = false, relayUrl = '', mode = 'laptop' as 'laptop' | 'server', catchupProgram = undefined as string | undefined } = {}): Record<string, string> {
    const options = { homeDir: '/HOME', nodeBin: node, pulldBin: program, profilePath: '/HOME/.config/pulld/profile.yaml', envFilePath: '/HOME/.config/pulld/daemon.env', fromSource, mode, ...(relayUrl ? { relayUrl } : {}) }
    const [service, catchup] = platform === 'darwin'
      ? [renderLaunchdLauncherScript(options), renderLaunchdCatchupPlist({ ...options, pulldBin: catchupProgram ?? program })]
      : [renderSystemdService(options), renderSystemdCatchupService({ ...options, pulldBin: catchupProgram ?? program })]
    if (service._tag === 'Err' || catchup._tag === 'Err')
      throw new Error('The installer refused a path of this test.')
    return platform === 'darwin'
      ? { '~/.config/pulld/launch-daemon.sh': service.value, ...(withCatchup ? { '~/Library/LaunchAgents/dev.pulld.monitors-catchup.plist': catchup.value } : {}) }
      : { '~/.config/systemd/user/pulld-daemon.service': service.value, ...(withCatchup ? { '~/.config/systemd/user/pulld-monitors-catchup.service': catchup.value } : {}) }
  }

  it.each([
    ['systemd', ['start'], { platform: 'linux', files: { ...cgroup('pulld-daemon.service'), ...installedFiles('linux') } }, 'pulldemon service install --force', [60_000]],
    ['launchd', ['start'], { platform: 'darwin', env: { XPC_SERVICE_NAME: 'dev.pulld.daemon' }, files: installedFiles('darwin') }, 'pulldemon service install --force', [60_000]],
    ['systemd, with the check after sleep', ['start'], { platform: 'linux', files: { ...cgroup('pulld-daemon.service'), ...installedFiles('linux', { withCatchup: true }) } }, 'pulldemon service install --force --with-catchup', [60_000]],
    ['systemd, as the check after sleep', ['monitors', 'run'], { platform: 'linux', files: { ...cgroup('pulld-monitors-catchup.service'), ...installedFiles('linux', { withCatchup: true }) } }, 'pulldemon service install --force --with-catchup', []],
    ['launchd, as the check after sleep', ['monitors', 'run'], { platform: 'darwin', env: { XPC_SERVICE_NAME: 'dev.pulld.monitors-catchup' }, files: installedFiles('darwin', { withCatchup: true }) }, 'pulldemon service install --force --with-catchup', []],
  ] as const)('an older service says what to do, and a restart waits a minute: %s', async (_name, args, options, command, waits) => {
    expect(await run([...args], options)).toEqual({ code: 1, stdout: '', stderr: `${inProject}${install(command)}\n`, changes: [], waits })
  })

  it.each(['linux', 'darwin'] as const)('a service from a clone starts after the person chose it on %s', async (platform) => {
    const program = 'code/pulld/bin/pulld.mjs'
    const refused = await run(['service', 'install'], { platform, program })
    expect(refused).toMatchObject({ code: 1, stderr: expect.stringContaining('\n  node bin/pulld.mjs service install --from-source\n'), changes: [] })
    // The step for a clone keeps the options too.
    const step = '\n  node bin/pulld.mjs service install --force --with-catchup --from-source\n'
    expect((await run(['service', 'install', '--with-catchup'], { platform, program, files: installedFiles(platform) })).stderr).toContain(step)
    expect((await run(['service', 'install', '--from-source'], { platform, program: `.npm-global/lib/${PROGRAM}`, files: installedFiles(platform, { withCatchup: true }) })).stderr).toContain(step)
    const planned = await run(['service', 'install', '--from-source', '--with-catchup', '--dry-run', '--json'], { platform, program })
    const files = (JSON.parse(planned.stdout) as { plannedFiles: { content: string }[] }).plannedFiles.map(file => file.content)
    // Each file that starts Pulldemon carries the choice, so that the start does not refuse it.
    const starts = files.filter(text => text.includes(program))
    expect(starts).toHaveLength(2)
    for (const text of starts)
      expect(text).toMatch(/PULLD_SERVICE_FROM_SOURCE(?:=1|<\/key>\s*<string>1<)/)

    const service = platform === 'darwin' ? { XPC_SERVICE_NAME: 'dev.pulld.daemon' } : {}
    const seen = { ...cgroup('pulld-daemon.service'), ...installedFiles(platform, { program: `/HOME/${program}` }) }
    expect((await run(['start'], { platform, program, files: seen, env: service })).stderr).toContain('service install --force --from-source')
    expect((await run(['start'], { platform, program, files: seen, env: { ...service, PULLD_SERVICE_FROM_SOURCE: '1' } })).stderr).not.toContain('npm install --global')
  })

  it.each(['linux', 'darwin'] as const)('doctor names a service that starts from a project on %s', async (platform) => {
    const doctor = async (service: Parameters<typeof installedFiles>[1], cwd?: string) => {
      const { stdout } = await run(['doctor', '--json'], { platform, files: installedFiles(platform, service), ...(cwd ? { cwd } : {}) })
      return (JSON.parse(stdout) as { checks: { id: string, status: string, detail: string, remedy?: string }[] }).checks.find(check => check.id === 'service')
    }
    const installed = `/HOME/.npm-global/lib/${PROGRAM}`
    expect(await doctor({})).toMatchObject({
      status: 'fail',
      detail: expect.stringMatching(/^The background service starts .*\/code\/app\/.* That copy of Pulldemon belongs to a project/),
      remedy: expect.stringContaining('pulldemon service install --force'),
    })
    expect(await doctor({ program: installed })).toBeUndefined()
    expect(await doctor({ program: installed, node: '/HOME/a b/node' })).toBeUndefined()
    expect(await doctor({ program: installed, node: '/HOME/code/app/node_modules/node/bin/node' })).toMatchObject({ detail: expect.stringContaining('That Node.js belongs to a project') })
    for (const cwd of ['code/app', '.'])
      expect(await doctor({ program: `/HOME/code/app/.venv/lib/${PROGRAM}` }, cwd)).toMatchObject({ status: 'warn', detail: expect.stringContaining('belongs to a project') })
    expect(await doctor({ program: '/HOME/code/pulld/bin/pulld.mjs' })).toMatchObject({ remedy: expect.stringContaining('--from-source') })
    expect(await doctor({ program: '/HOME/code/pulld/bin/pulld.mjs', fromSource: true })).toBeUndefined()
  })

  it('keeps the options of the person in the command that it names', async () => {
    const all = 'pulldemon service install --relay https://relay.example --mode server --with-catchup'
    const asked = await run([...all.split(' ').slice(1), '--dry-run'], { platform: 'linux' })
    expect(asked.stderr).toBe(`${inProject}${install(all)}\n`)
    const token = await run(['service', 'install', '--token-file', 'my token'], { platform: 'linux', cwd: 'code/app' })
    expect(token.stderr).toMatch(/pulldemon service install --token-file '\/.*\/code\/app\/my token'\n/)

    // An installed service brings its own options, and needs --force.
    const files = installedFiles('linux', { relayUrl: 'https://old.example', mode: 'server', withCatchup: true })
    const stored = 'pulldemon service install --force --relay https://old.example --mode server --with-catchup'
    expect((await run(['service', 'install'], { platform: 'linux', files })).stderr).toBe(`${inProject}${install(stored)}\n`)
    expect((await run(['start'], { platform: 'linux', files: { ...files, ...cgroup('pulld-daemon.service') } })).stderr).toBe(`${inProject}${install(stored)}\n`)
  })

  it.each([[['--dry-run']], [[]]])('says what the choice of a clone means: %j', async (more) => {
    const warning = 'Every branch that you check out in this clone becomes the service.'
    const chosen = ['service', 'install', '--from-source', ...more]
    expect((await run(chosen, { platform: 'linux', program: 'code/pulld/bin/pulld.mjs' })).stdout).toContain(warning)
    // A global copy with this option would install itself, not the clone.
    expect(await run(chosen, { platform: 'linux', program: `.npm-global/lib/${PROGRAM}` })).toMatchObject({ code: 1, stderr: 'To run the service from your own clone of Pulldemon, run this inside it:\n  node bin/pulld.mjs service install --from-source\n', changes: [] })
  })

  it('refuses to install from a global folder of the repository around the person', async () => {
    const program = `code/app/.venv/lib/${PROGRAM}`
    expect(await run(['service', 'install'], { platform: 'linux', program, cwd: 'code/app' })).toMatchObject({ code: 1, stderr: `${inProject}${installElsewhere('pulldemon service install')}\n`, changes: [] })
  })

  // Our own guide told people to install the service through npx, and it works until npm cleans its cache.
  it.each(['linux', 'darwin'] as const)('a service from the npx cache keeps running and says it once on %s', async (platform) => {
    const program = `.npm/_npx/1a2b/${PROGRAM}`
    const files = installedFiles(platform, { program: `/HOME/${program}`, withCatchup: true })
    const step = `${temporary}${install('pulldemon service install --force --with-catchup')}`
    for (const [args, name] of [[['start'], 'pulld-daemon.service'], [['monitors', 'run'], 'pulld-monitors-catchup.service']] as const) {
      const label = args[0] === 'start' ? 'dev.pulld.daemon' : 'dev.pulld.monitors-catchup'
      const started = await run([...args], { platform, program, files: { ...files, ...cgroup(name) }, env: platform === 'darwin' ? { XPC_SERVICE_NAME: label } : {} })
      expect(started.stderr.split(step)).toHaveLength(2)
      // It goes on, and stops only because this test has no profile.
      expect(started.stderr.length).toBeGreaterThan(args[0] === 'start' ? step.length + 2 : 0)
      expect(started.waits).toEqual([])
    }
    const doctor = JSON.parse((await run(['doctor', '--json'], { platform, files })).stdout) as { checks: { id: string, status: string, detail: string }[] }
    expect(doctor.checks.find(check => check.id === 'service')).toMatchObject({ status: 'warn', detail: expect.stringContaining('That copy of Pulldemon is temporary') })
    expect(await run(['service', 'restart'], { platform, files })).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Restarted/), stderr: expect.stringContaining('That copy of Pulldemon is temporary') })
  })

  it.each([
    ['a global folder of the project', { program: `code/app/.venv/lib/${PROGRAM}` }, 'copy of Pulldemon'],
    ['a Node.js of the project', { program: `.npm-global/lib/${PROGRAM}`, node: 'code/app/.tools/node/bin/node' }, 'Node.js'],
  ] as [string, { program: string, node?: string }, string][])('a service from %s keeps running and says it once', async (_name, { program, node }, subject) => {
    const files = { ...installedFiles('linux', { program: `/HOME/${program}`, ...(node ? { node: `/HOME/${node}` } : {}) }), ...cgroup('pulld-daemon.service') }
    const reason = `${subject} belongs to a project`
    const started = await run(['start'], { platform: 'linux', program, files, ...(node ? { node } : {}) })
    expect(started.stderr.split(`This ${reason}`)).toHaveLength(2)
    expect(started.waits).toEqual([])
    expect(await run(['service', 'restart'], { platform: 'linux', files })).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Restarted/), stderr: expect.stringContaining(`That ${reason}`) })
  })

  it('stops a service with a safe copy and a package of the project as Node.js', async () => {
    for (const program of [`.npm/_npx/1a2b/${PROGRAM}`, `code/app/.venv/lib/${PROGRAM}`]) {
      const node = 'code/app/node_modules/node/bin/node'
      const files = { ...installedFiles('linux', { program: `/HOME/${program}`, node: `/HOME/${node}` }), ...cgroup('pulld-daemon.service') }
      expect(await run(['start'], { platform: 'linux', program, node, files })).toMatchObject({ code: 1, stderr: expect.stringContaining('This Node.js belongs to a project'), waits: [60_000] })
    }
  })

  it('stops a service whose npx cache is inside a project', async () => {
    const program = `code/app/.npm/_npx/1a2b/${PROGRAM}`
    const files = { ...installedFiles('linux', { program: `/HOME/${program}` }), ...cgroup('pulld-daemon.service') }
    expect(await run(['start'], { platform: 'linux', program, files })).toMatchObject({ code: 1, stderr: expect.stringContaining(inProject), waits: [60_000] })
  })

  it.each(['linux', 'darwin'] as const)('status and restart give the reason on %s', async (platform) => {
    const files = installedFiles(platform)
    const reason = /The background service starts .*\/code\/app\/.* That copy of Pulldemon belongs to a project.*\n\nInstall it.*\n {2}npm install --global pulldemon\n {2}pulldemon service install --force/
    expect((await run(['service', 'status'], { platform, files, active: false })).stdout).toMatch(reason)
    expect(JSON.parse((await run(['service', 'status', '--json'], { platform, files, active: false })).stdout)).toMatchObject({ problem: expect.stringMatching(reason) })
    for (const more of [[], ['--dry-run']])
      expect(await run(['service', 'restart', ...more], { platform, files })).toMatchObject({ code: 1, stdout: '', stderr: expect.stringMatching(reason), changes: [] })

    const good = installedFiles(platform, { program: `/HOME/${global}` })
    expect(await run(['service', 'restart'], { platform, files: good, program: global })).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Restarted/), stderr: '' })
    expect((await run(['service', 'status'], { platform, files: good, program: global })).stdout).not.toContain('Problem')
  })

  it.each(['linux', 'darwin'] as const)('doctor reads the check after sleep too on %s', async (platform) => {
    const files = installedFiles(platform, { program: `/HOME/.npm-global/lib/${PROGRAM}`, catchupProgram: `/HOME/code/app/${PROGRAM}`, withCatchup: true })
    const { stdout } = await run(['doctor', '--json'], { platform, files })
    expect((JSON.parse(stdout) as { checks: { id: string }[] }).checks.find(check => check.id === 'service')).toMatchObject({ status: 'fail', remedy: expect.stringContaining('--force --with-catchup') })
  })

  const global = `.npm-global/lib/${PROGRAM}`

  it.each(['linux', 'darwin'] as const)('names a file that is gone, and the one command for it, on %s', async (platform) => {
    const gone = [
      [installedFiles(platform, { program: '/HOME/old/pulld.mjs', withCatchup: true }), '/old/pulld.mjs', '--force --with-catchup'],
      [installedFiles(platform, { program: `/HOME/${global}`, node: '/HOME/old/node' }), '/old/node', '--force'],
    ] as const
    for (const [files, file, options] of gone) {
      const reason = new RegExp(`The background service starts .*${file}\\. That file is gone\\.\\n\\nSet up the service again:\\n(?: {2}npm install --global pulldemon\\n)? {2}pulldemon service install ${options}`)
      expect((await run(['service', 'status'], { platform, files, program: global, active: false })).stdout).toMatch(reason)
      expect(await run(['service', 'restart'], { platform, files, program: global })).toMatchObject({ code: 1, stdout: '', stderr: expect.stringMatching(reason), changes: [] })
      const doctor = JSON.parse((await run(['doctor', '--json'], { platform, files, program: global })).stdout) as { checks: { id: string }[] }
      expect(doctor.checks.find(check => check.id === 'service')).toMatchObject({ status: 'fail', detail: expect.stringContaining('That file is gone.') })
    }
  })

  it.each([
    `.local/share/pnpm/store/v11/links/@/pulldemon/1.0.0/1a2b/${PROGRAM}`,
    `.local/share/pnpm/global/5/.pnpm/pulldemon@1.0.0/${PROGRAM}`,
  ])('names a service that an update does not reach: %s', async (program) => {
    const files = installedFiles('linux', { program: `/HOME/${program}` })
    const doctor = JSON.parse((await run(['doctor', '--json'], { platform: 'linux', files, program })).stdout) as { checks: { id: string }[] }
    expect(doctor.checks.find(check => check.id === 'service')).toMatchObject({
      status: 'warn',
      detail: expect.stringMatching(/That file belongs to one version, so an update of Pulldemon does not reach the service\.$/),
      remedy: expect.stringContaining('pulldemon service install --force'),
    })
    expect(await run(['service', 'restart'], { platform: 'linux', files, program })).toMatchObject({ code: 0, stderr: expect.stringContaining('belongs to one version') })
  })

  it('explains the choice of a clone in the help', async () => {
    expect((await run(['service', '--help'], { platform: 'linux' })).stdout).toMatch(/--from-source .*own clone of Pulldemon\. Every branch that you check out there becomes the service\./)
  })

  it('leaves a service alone that a person wrote under our name', async () => {
    const own = (await readFile(new URL('../examples/sandbox/pulld-daemon-bwrap.service', import.meta.url), 'utf8'))
      .replace(/^( *)pulld start /m, `$1/usr/bin/node /HOME/code/app/${PROGRAM} start `)
    expect(own).toContain(PROGRAM)
    const files = { ...cgroup('pulld-daemon.service'), '~/.config/systemd/user/pulld-daemon.service': own }
    expect(await run(['start'], { platform: 'linux', files })).toMatchObject({ stderr: expect.not.stringContaining('npm install --global'), waits: [] })
    expect((await run(['doctor'], { platform: 'linux', files })).stdout).not.toContain('Background service')
  })

  it('doctor says nothing about a service that does not exist', async () => {
    expect((await run(['doctor'], { platform: 'linux' })).stdout).not.toContain('background service')
  })

  // It starts a real service. .github/workflows/sandbox-help.yml installs Pulldemon first, on a throwaway machine.
  it.runIf(process.env.PULLD_TEST_SANDBOX_HELP === 'throwaway-machine')('systemd stops an older service, and a person can still start the same copy', async () => {
    const root = await home(['code/app/package.json'], ['code/app'])
    const program = join(root, 'code/app', PROGRAM)
    await cp(join(execFileSync('npm', ['root', '--global'], { encoding: 'utf8' }).trim(), 'pulldemon'), join(root, 'code/app/node_modules/pulldemon'), { recursive: true })
    // The file of an older version, which had no check yet.
    for (const [path, text] of Object.entries(installedFiles('linux'))) {
      await mkdir(dirname(path.replace('~', root)), { recursive: true })
      await writeFile(path.replace('~', root), text.replaceAll('/HOME', root))
    }
    const service = spawnSync('systemd-run', ['--user', '--wait', '--pipe', '--collect', `--unit=${SERVICE_SYSTEMD_UNIT}`, `--setenv=HOME=${root}`, `--setenv=XDG_CONFIG_HOME=${root}/.config`, process.execPath, program, 'start'], { encoding: 'utf8' })
    expect(service.stderr).toContain(inProject + install('pulldemon service install --force'))
    expect(service.status).not.toBe(0)
    const person = spawnSync(process.execPath, [program, 'start'], { encoding: 'utf8', env: { ...process.env, HOME: root, XDG_CONFIG_HOME: `${root}/.config` } })
    expect(person.stderr).not.toContain('npm install --global')
  }, 120_000)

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
    ['a service of our name without our file', { platform: 'linux', files: cgroup('pulld-daemon.service') }],
  ] as const)('start still works for %s', async (_name, options) => {
    expect((await run(['start'], options)).stderr).not.toContain('npm install --global')
  })
})
