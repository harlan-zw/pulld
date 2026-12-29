import type { ServiceExecFn } from '../src/service.ts'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installWatchService, isWatchServiceInstalled, serviceEnvironment, uninstallWatchService, watchLogCommand } from '../src/watch/service.ts'

let home: string
let ran: string[]
let answers: Record<string, { exitCode: number, stdout?: string, stderr?: string }>

/** No test touches the real service manager. Every command only lands in `ran`. */
const exec: ServiceExecFn = async (command, args) => {
  const line = [command, ...args].join(' ')
  ran.push(line)
  return { exitCode: 0, stdout: '', stderr: '', ...answers[line] }
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pulld-service-'))
  ran = []
  answers = {}
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

function options(platform: NodeJS.Platform, changes: Record<string, unknown> = {}) {
  return {
    platform,
    env: { HOME: home, PATH: '/usr/local/bin:/usr/bin', USER: 'ana' },
    exec,
    uid: 501,
    nodeBin: '/usr/bin/node',
    pulldemonBin: '/usr/lib/node_modules/pulldemon/bin/pulld.mjs',
    ...changes,
  }
}

describe('pulldemon watch --install on Linux', () => {
  const unit = () => join(home, '.config/systemd/user/pulldemon-watch.service')

  it('writes one user service that runs the watcher, with no relay and no token', async () => {
    const result = await installWatchService(options('linux'))
    expect(result).toMatchObject({ _tag: 'Ok', value: { unitPath: unit() } })
    const text = readFileSync(unit(), 'utf8')
    expect(text).toContain('ExecStart=/usr/bin/node /usr/lib/node_modules/pulldemon/bin/pulld.mjs watch\n')
    expect(text).toContain('Environment="PATH=/usr/local/bin:/usr/bin"\n')
    expect(text).toContain('WantedBy=default.target\n')
    expect(text).not.toMatch(/relay|token|sandbox/i)
    expect(statSync(unit()).mode & 0o022).toBe(0)
    expect(ran).toEqual([
      'systemctl --user stop pulldemon-watch.service',
      'systemctl --user daemon-reload',
      // The path, because systemd does not know the settings folder of this terminal.
      `systemctl --user enable ${unit()}`,
      'systemctl --user restart pulldemon-watch.service',
      'loginctl show-user ana --property=Linger',
    ])
  })

  it('restarts after a crash, but not after the trial ends or the person stops it', async () => {
    await installWatchService(options('linux'))
    const text = readFileSync(unit(), 'utf8')
    expect(text).toContain('Restart=on-failure\n')
    expect(text).not.toContain('Restart=always')
  })

  it('keeps the folders that this terminal uses, so the service reads the same settings', async () => {
    await installWatchService(options('linux', { env: { HOME: home, PATH: '/usr/bin', XDG_CONFIG_HOME: join(home, 'cfg'), CLAUDE_CONFIG_DIR: join(home, 'claude'), OPENAI_API_KEY: 'secret', GH_TOKEN: 'secret' } }))
    const text = readFileSync(join(home, 'cfg/systemd/user/pulldemon-watch.service'), 'utf8')
    expect(text).toContain(`Environment="XDG_CONFIG_HOME=${join(home, 'cfg')}"\n`)
    expect(text).toContain(`Environment="CLAUDE_CONFIG_DIR=${join(home, 'claude')}"\n`)
    expect(text).not.toContain('secret')
  })

  it('tells the person when a log out would stop the reviews', async () => {
    answers['loginctl show-user ana --property=Linger'] = { exitCode: 0, stdout: 'Linger=no\n' }
    expect(await installWatchService(options('linux'))).toMatchObject({ value: { lingerCommand: 'loginctl enable-linger ana' } })
    answers['loginctl show-user ana --property=Linger'] = { exitCode: 0, stdout: 'Linger=yes\n' }
    expect(await installWatchService(options('linux'))).not.toHaveProperty('value.lingerCommand')
  })

  it('explains a system without user services, and leaves no file behind', async () => {
    answers['systemctl --user daemon-reload'] = { exitCode: 1, stderr: 'Failed to connect to bus: No medium found' }
    expect(await installWatchService(options('linux'))).toEqual({ _tag: 'Err', error: { _tag: 'Configuration', message: 'This system does not run background services for your user. Keep a terminal open instead: npx pulldemon watch' } })
    expect(existsSync(unit())).toBe(false)
  })

  it('shows the reason when the service manager refuses', async () => {
    answers[`systemctl --user enable ${unit()}`] = { exitCode: 1, stderr: 'Unit is masked.' }
    expect(await installWatchService(options('linux'))).toMatchObject({ _tag: 'Err', error: { message: `systemctl --user enable ${unit()} failed: Unit is masked.` } })
    expect(ran.at(-1)).toBe('systemctl --user disable --now pulldemon-watch.service')
    expect(existsSync(unit())).toBe(false)
  })

  it('only shows the plan on a dry run', async () => {
    const result = await installWatchService(options('linux', { dryRun: true }))
    expect(result).toMatchObject({ value: { content: expect.stringContaining('ExecStart='), commands: expect.arrayContaining(['systemctl --user restart pulldemon-watch.service']) } })
    expect(existsSync(unit())).toBe(false)
    expect(ran).toEqual([])
  })

  it('removes everything that it added', async () => {
    await installWatchService(options('linux'))
    expect(isWatchServiceInstalled(options('linux'))).toBe(true)
    ran = []
    expect(await uninstallWatchService(options('linux'))).toEqual({ _tag: 'Ok', value: { removed: true } })
    expect(existsSync(unit())).toBe(false)
    expect(ran).toEqual(['systemctl --user disable --now pulldemon-watch.service', 'systemctl --user daemon-reload'])
    expect(isWatchServiceInstalled(options('linux'))).toBe(false)
    expect(await uninstallWatchService(options('linux'))).toEqual({ _tag: 'Ok', value: { removed: false } })
  })

  it('keeps the file when the service does not stop, so nothing runs unseen', async () => {
    await installWatchService(options('linux'))
    answers['systemctl --user disable --now pulldemon-watch.service'] = { exitCode: 1, stderr: 'Access denied' }
    expect(await uninstallWatchService(options('linux'))).toMatchObject({ _tag: 'Err' })
    expect(existsSync(unit())).toBe(true)
  })

  it('restores the previous service file and restarts it when a reinstall fails', async () => {
    await installWatchService(options('linux'))
    const previous = readFileSync(unit(), 'utf8')
    let failedOnce = false
    const flaky: ServiceExecFn = async (command, args) => {
      const line = [command, ...args].join(' ')
      ran.push(line)
      if (line === 'systemctl --user restart pulldemon-watch.service' && !failedOnce) {
        failedOnce = true
        return { exitCode: 1, stdout: '', stderr: 'Start failed' }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    expect(await installWatchService(options('linux', { exec: flaky, env: { HOME: home, PATH: '/custom/bin', USER: 'ana' } }))).toMatchObject({ _tag: 'Err' })
    expect(readFileSync(unit(), 'utf8')).toBe(previous)
    expect(ran.at(-1)).toBe('systemctl --user restart pulldemon-watch.service')
  })
})

describe('pulldemon watch --install on macOS', () => {
  const plist = () => join(home, 'Library/LaunchAgents/dev.pulld.watch.plist')

  it('writes one launch agent that starts at login and restarts after a crash', async () => {
    const result = await installWatchService(options('darwin'))
    expect(result).toMatchObject({ _tag: 'Ok', value: { unitPath: plist() } })
    const text = readFileSync(plist(), 'utf8')
    expect(text).toContain('<string>/usr/lib/node_modules/pulldemon/bin/pulld.mjs</string>\n    <string>watch</string>')
    expect(text).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/)
    expect(text).not.toMatch(/relay|token/i)
    expect(ran).toEqual([`launchctl bootout gui/501/dev.pulld.watch`, `launchctl bootstrap gui/501 ${plist()}`])
    expect(existsSync(join(home, 'Library/Logs/pulld'))).toBe(true)
  })

  it('waits for the old copy to end', async () => {
    let tries = 0
    const slow: ServiceExecFn = async (command, args) => {
      if (args[0] === 'bootstrap' && ++tries < 3)
        return { exitCode: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' }
      return exec(command, args)
    }
    expect(await installWatchService(options('darwin', { exec: slow, retryMs: 1 }))).toMatchObject({ _tag: 'Ok' })
    expect(tries).toBe(3)
  })

  it('installs when nothing ran before', async () => {
    answers['launchctl bootout gui/501/dev.pulld.watch'] = { exitCode: 3, stderr: 'No such process' }
    expect(await installWatchService(options('darwin'))).toMatchObject({ _tag: 'Ok' })
  })

  it('removes the agent', async () => {
    await installWatchService(options('darwin'))
    expect(await uninstallWatchService(options('darwin'))).toEqual({ _tag: 'Ok', value: { removed: true } })
    expect(existsSync(plist())).toBe(false)
  })

  it('removes the plist when launchd reports the job is already unloaded', async () => {
    await installWatchService(options('darwin'))
    answers['launchctl bootout gui/501/dev.pulld.watch'] = { exitCode: 3, stderr: 'Boot-out failed: 3: No such process' }
    expect(await uninstallWatchService(options('darwin'))).toEqual({ _tag: 'Ok', value: { removed: true } })
    expect(existsSync(plist())).toBe(false)
  })

  it('keeps the plist when launchd refuses to unload the agent', async () => {
    await installWatchService(options('darwin'))
    answers['launchctl bootout gui/501/dev.pulld.watch'] = { exitCode: 1, stderr: 'Operation not permitted' }
    expect(await uninstallWatchService(options('darwin'))).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('Operation not permitted') } })
    expect(existsSync(plist())).toBe(true)
  })

  it('quotes macOS log paths that contain spaces', () => {
    expect(watchLogCommand(options('darwin', { env: { HOME: '/Users/Ana Silva' } }))).toBe('tail -n 50 \'/Users/Ana Silva/Library/Logs/pulld/watch.log\'')
  })
})

describe('what a background service can see', () => {
  it('has the user name, as systemd and launchd set it, and no key from the terminal', () => {
    // Claude Code finds its login in the Mac Keychain by the user name.
    expect(serviceEnvironment({ HOME: '/home/ana', PATH: '/usr/bin', USER: 'ana', LOGNAME: 'ana', CLAUDE_CONFIG_DIR: '/home/ana/claude', OPENAI_API_KEY: 'secret', GH_TOKEN: 'secret', NODE_OPTIONS: '--require x' }))
      .toEqual({ HOME: '/home/ana', PATH: '/usr/bin', USER: 'ana', LOGNAME: 'ana', CLAUDE_CONFIG_DIR: '/home/ana/claude' })
    expect(serviceEnvironment({ HOME: '/home/ana' })).toEqual({ HOME: '/home/ana' })
  })
})

describe('what a background service cannot use', () => {
  it.each([
    '/home/ana/.npm/_npx/1a2b/node_modules/pulldemon/bin/pulld.mjs',
    '/home/ana/.cache/pnpm/dlx/1a2b/node_modules/pulldemon/bin/pulld.mjs',
    '/tmp/bunx-1000-pulldemon@latest/node_modules/pulldemon/bin/pulld.mjs',
  ])('refuses a temporary copy: %s', async (pulldemonBin) => {
    expect(await installWatchService(options('linux', { pulldemonBin }))).toEqual({
      _tag: 'Err',
      error: { _tag: 'Configuration', message: 'This copy of Pulldemon is temporary, so a background service would lose it.\n\nInstall it, then try again:\n  npm install --global pulldemon\n  pulldemon watch --install' },
    })
    expect(ran).toEqual([])
  })

  it('refuses a system that it does not know', async () => {
    expect(await installWatchService(options('win32'))).toMatchObject({ _tag: 'Err', error: { message: 'Background reviews work on Linux, WSL2 and macOS. Keep a terminal open instead: npx pulldemon watch' } })
  })
})
