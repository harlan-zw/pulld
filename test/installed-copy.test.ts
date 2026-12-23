import type { ServiceFs } from '../src/service.ts'
import { execFileSync, spawnSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli.ts'
import { checkInstalledCopy } from '../src/installed-copy.ts'
import { SERVICE_LAUNCHD_LABEL, SERVICE_SYSTEMD_UNIT } from '../src/service.ts'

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
    ['a folder with an empty .git, which Git ignores', `tools/${PROGRAM}`, ['tools/package.json', 'tools/.git/note'], []],
  ])('accepts a copy from %s', async (_name, program, files, repositories) => {
    for (const more of [[], ['.']]) {
      const root = await home([program, ...files], [...repositories, ...more])
      expect(checkInstalledCopy({ program: join(root, program), env: { HOME: root }, command: 'pulldemon service install' })).toMatchObject({ _tag: 'Ok' })
    }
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
    ['Homebrew, which is a Git clone', 'opt/homebrew/Cellar/node/24.0.0/bin/node', ['opt/homebrew']],
    ['pnpm', '.local/share/pnpm/nodejs/24.0.0/bin/node', []],
    ['a global package', '.npm-global/lib/node_modules/node/bin/node', []],
  ])('is accepted from %s', async (_name, node, repositories) => {
    const root = await home([program, node], repositories)
    expect(checkInstalledCopy({ program: join(root, program), node: join(root, node), env: { HOME: root }, command })).toMatchObject({ _tag: 'Ok' })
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
      .toEqual({ _tag: 'Err', error: { _tag: 'Configuration', message: `${inProject}${install(command)}\n\nTo run the service from your own clone of Pulldemon, add --from-source.` } })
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
  async function run(args: string[], options: { platform: NodeJS.Platform, env?: NodeJS.ProcessEnv, files?: Record<string, string>, program?: string }) {
    const { program = `code/app/${PROGRAM}` } = options
    const root = await home([program, 'code/app/package.json'], ['code/app', 'code/pulld'])
    const changes: string[] = []
    const files = Object.fromEntries(Object.entries(options.files ?? {}).map(([path, text]) => [path.replace('~', root), text.replaceAll('~', root)]))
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
    let stdout = ''
    let stderr = ''
    const code = await runCli(args, {
      env: { HOME: root, PATH: '/usr/bin:/bin', ...options.env },
      platform: options.platform,
      pulldBin: join(root, program),
      serviceFs,
      exec: async (command) => {
        changes.push(command)
        return { exitCode: 0, stdout: '', stderr: '' }
      },
      stdout: (text) => { stdout += text },
      stderr: (text) => { stderr += text },
    })
    return { code, stdout, stderr, changes }
  }

  it.each([[['service', 'install']], [['service', 'install', '--dry-run']], [['service', 'install', '--force']]])('%j changes nothing', async (args) => {
    for (const platform of ['linux', 'darwin'] as const)
      expect(await run(args, { platform })).toEqual({ code: 1, stdout: '', stderr: `${inProject}${install('pulldemon service install')}\n`, changes: [] })
  })

  const cgroup = (unit: string) => ({ '/proc/self/cgroup': `0::/user.slice/user-1000.slice/user@1000.service/app.slice/${unit}\n` })

  it.each([
    ['systemd', ['start'], { platform: 'linux', files: cgroup('pulld-daemon.service') }, 'pulldemon service install --force'],
    ['launchd', ['start'], { platform: 'darwin', env: { XPC_SERVICE_NAME: 'dev.pulld.daemon' } }, 'pulldemon service install --force'],
    ['systemd, with the check after sleep', ['start'], { platform: 'linux', files: { ...cgroup('pulld-daemon.service'), '~/.config/systemd/user/pulld-monitors-catchup.service': '' } }, 'pulldemon service install --force --with-catchup'],
    ['systemd, as the check after sleep', ['monitors', 'run'], { platform: 'linux', files: { ...cgroup('pulld-monitors-catchup.service'), '~/.config/systemd/user/pulld-monitors-catchup.service': '' } }, 'pulldemon service install --force --with-catchup'],
  ] as const)('an older service says what to do: %s', async (_name, args, options, command) => {
    expect(await run([...args], options)).toEqual({ code: 1, stdout: '', stderr: `${inProject}${install(command)}\n`, changes: [] })
  })

  it.each(['linux', 'darwin'] as const)('a service from a clone starts after the person chose it on %s', async (platform) => {
    const program = 'code/pulld/bin/pulld.mjs'
    const refused = await run(['service', 'install'], { platform, program })
    expect(refused).toMatchObject({ code: 1, stderr: expect.stringContaining('add --from-source'), changes: [] })
    const planned = await run(['service', 'install', '--from-source', '--with-catchup', '--dry-run', '--json'], { platform, program })
    const files = (JSON.parse(planned.stdout) as { plannedFiles: { content: string }[] }).plannedFiles.map(file => file.content)
    // Each file that starts Pulldemon carries the choice, so that the start does not refuse it.
    const starts = files.filter(text => text.includes(program))
    expect(starts).toHaveLength(2)
    for (const text of starts)
      expect(text).toMatch(/PULLD_SERVICE_FROM_SOURCE(?:=1|<\/key>\s*<string>1<)/)

    const service = platform === 'darwin' ? { XPC_SERVICE_NAME: 'dev.pulld.daemon' } : {}
    const seen = platform === 'darwin' ? {} : cgroup('pulld-daemon.service')
    expect((await run(['start'], { platform, program, files: seen, env: service })).stderr).toContain('add --from-source')
    expect((await run(['start'], { platform, program, files: seen, env: { ...service, PULLD_SERVICE_FROM_SOURCE: '1' } })).stderr).not.toContain('npm install --global')
  })

  it.each([
    ['linux', '~/.config/systemd/user/pulld-daemon.service', (program: string, more = '') => `[Service]\n${more}ExecStart=/usr/bin/node ${program} start --sandbox bwrap\n`],
    ['linux', '~/.config/systemd/user/pulld-daemon.service', (program: string, more = '') => `[Service]\n${more}ExecStart="/home/a b/node" "${program}" start --sandbox bwrap\n`],
    ['darwin', '~/.config/pulld/launch-daemon.sh', (program: string, more = '') => `#!/bin/sh\n${more}exec '/usr/bin/node' '${program}' start --sandbox seatbelt\n`],
  ] as const)('doctor names a service that starts from a project on %s', async (platform, path, unit) => {
    const doctor = async (text: string) => {
      const { stdout } = await run(['doctor', '--json'], { platform, files: { [path]: text } })
      return (JSON.parse(stdout) as { checks: { id: string, status: string, detail: string, remedy?: string }[] }).checks.find(check => check.id === 'service')
    }
    expect(await doctor(unit(`~/code/app/${PROGRAM}`))).toMatchObject({
      status: 'fail',
      detail: expect.stringMatching(/^The background service starts .*\/code\/app\/.* That copy of Pulldemon belongs to a project/),
      remedy: expect.stringContaining('pulldemon service install --force'),
    })
    expect(await doctor(unit(`~/.npm-global/lib/${PROGRAM}`))).toBeUndefined()
    expect(await doctor(unit(`~/.npm-global/lib/${PROGRAM}`).replace(/["']?\/[^"' ]*(?: b)?\/node["']?/, '~/code/app/node_modules/node/bin/node'))).toMatchObject({ detail: expect.stringContaining('That Node.js belongs to a project') })
    expect(await doctor(unit('~/code/pulld/bin/pulld.mjs'))).toMatchObject({ remedy: expect.stringContaining('--from-source') })
    expect(await doctor(unit('~/code/pulld/bin/pulld.mjs', platform === 'darwin' ? 'export PULLD_SERVICE_FROM_SOURCE=1\n' : 'Environment="PULLD_SERVICE_FROM_SOURCE=1"\n'))).toBeUndefined()
  })

  it('doctor says nothing about a service that does not exist', async () => {
    expect((await run(['doctor'], { platform: 'linux' })).stdout).not.toContain('background service')
  })

  // It starts a real service. .github/workflows/sandbox-help.yml installs Pulldemon first, on a throwaway machine.
  it.runIf(process.env.PULLD_TEST_SANDBOX_HELP === 'throwaway-machine')('systemd stops an older service, and a person can still start the same copy', async () => {
    const root = await home(['code/app/package.json'], ['code/app'])
    const program = join(root, 'code/app', PROGRAM)
    await cp(join(execFileSync('npm', ['root', '--global'], { encoding: 'utf8' }).trim(), 'pulldemon'), join(root, 'code/app/node_modules/pulldemon'), { recursive: true })
    const service = spawnSync('systemd-run', ['--user', '--wait', '--pipe', '--collect', `--unit=${SERVICE_SYSTEMD_UNIT}`, `--setenv=HOME=${root}`, process.execPath, program, 'start'], { encoding: 'utf8' })
    expect(service.stderr).toContain(inProject + install('pulldemon service install --force'))
    expect(service.status).not.toBe(0)
    const person = spawnSync(process.execPath, [program, 'start'], { encoding: 'utf8', env: { ...process.env, HOME: root } })
    expect(person.stderr).not.toContain('npm install --global')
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
