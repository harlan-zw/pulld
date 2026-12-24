import type { ServiceExecFn, ServiceFs } from '../src/service.ts'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  getDaemonServiceStatus,
  installDaemonService,
  isForbiddenServiceMount,
  readDaemonServiceLogs,
  renderLaunchdCatchupPlist,
  renderLaunchdLauncherScript,
  renderLaunchdPlist,
  renderSystemdCatchupService,
  renderSystemdCatchupTimer,
  renderSystemdService,
  restartDaemonService,
  SERVICE_LAUNCHD_LABEL,
  SERVICE_STOP_TIMEOUT_SEC,
  SERVICE_SYSTEMD_CATCHUP_TIMER,
  SERVICE_SYSTEMD_UNIT,
  uninstallDaemonService,
  validateSafeServicePath,
} from '../src/service.ts'

const execFileAsync = promisify(execFile)

interface MemoryFile {
  content: string
  mode: number
}

function createMemoryFs(initial: Record<string, string | MemoryFile> = {}): {
  fs: ServiceFs
  files: Map<string, MemoryFile>
  dirs: Set<string>
} {
  const files = new Map<string, MemoryFile>()
  const dirs = new Set<string>()
  for (const [filePath, val] of Object.entries(initial)) {
    if (typeof val === 'string')
      files.set(filePath, { content: val, mode: 0o644 })
    else
      files.set(filePath, val)
  }

  const fs: ServiceFs = {
    exists: p => files.has(p) || dirs.has(p),
    mkdir: async (p) => {
      dirs.add(p)
    },
    readFile: async (p) => {
      const entry = files.get(p)
      if (!entry)
        throw new Error(`ENOENT: ${p}`)
      return entry.content
    },
    writeFile: async (p, content, options) => {
      files.set(p, { content, mode: options?.mode ?? 0o644 })
    },
    chmod: async (p, mode) => {
      const entry = files.get(p)
      if (entry)
        entry.mode = mode
    },
    rm: async (p) => {
      files.delete(p)
    },
  }
  return { fs, files, dirs }
}

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0)
    await rm(tempDirs.pop()!, { recursive: true, force: true })
})

describe('pulld service builders and security invariants', () => {
  it('validates paths strictly against injection (newlines, NULs, XML, shell, systemd specifiers)', () => {
    expect(validateSafeServicePath('/home/alice/.config/pulld/profile.yaml', 'profile')._tag).toBe('Ok')
    expect(validateSafeServicePath('relative/path', 'profile')._tag).toBe('Err')
    expect(validateSafeServicePath('/home/alice/\nExecStart=/bin/evil', 'profile')._tag).toBe('Err')
    expect(validateSafeServicePath('/home/alice/\0bad', 'profile')._tag).toBe('Err')
    expect(validateSafeServicePath('/home/alice/<script>', 'profile')._tag).toBe('Err')
    expect(validateSafeServicePath('/home/alice/$(whoami)', 'profile')._tag).toBe('Err')
    expect(validateSafeServicePath('/home/alice/%h/evil', 'profile')._tag).toBe('Err')
    expect(validateSafeServicePath('/home/alice/../etc/passwd', 'profile')._tag).toBe('Err')
    expect(validateSafeServicePath('/home/alice/a;b', 'profile')._tag).toBe('Err')
  })

  it('renders macOS launchd launcher and plist enforcing --sandbox seatbelt without inline secrets', () => {
    const launcherRes = renderLaunchdLauncherScript({
      nodeBin: '/opt/homebrew/bin/node',
      pulldBin: '/opt/homebrew/lib/node_modules/pulldemon/bin/pulld.mjs',
      profilePath: '/Users/alice/.config/pulld/profile.yaml',
      envFilePath: '/Users/alice/.config/pulld/daemon.env',
      relayUrl: 'https://pulld-relay.alice.workers.dev',
    })
    expect(launcherRes._tag).toBe('Ok')
    if (launcherRes._tag !== 'Ok')
      return
    expect(launcherRes.value).toContain('--sandbox seatbelt')
    expect(launcherRes.value).not.toContain('--unsafe-no-sandbox')
    expect(launcherRes.value).toContain('daemon.env')
    expect(launcherRes.value).toContain('exec \'/opt/homebrew/bin/node\'')
    expect(launcherRes.value).not.toContain('--token')
    expect(launcherRes.value).not.toContain('. "$ENV_FILE"')
    expect(launcherRes.value).not.toContain('source ')
    expect(launcherRes.value).toContain('while IFS= read -r line')

    const plistRes = renderLaunchdPlist({
      launcherScriptPath: '/Users/alice/.config/pulld/launch-daemon.sh',
      homeDir: '/Users/alice',
    })
    expect(plistRes._tag).toBe('Ok')
    if (plistRes._tag !== 'Ok')
      return
    expect(plistRes.value).toContain(`<string>${SERVICE_LAUNCHD_LABEL}</string>`)
    expect(plistRes.value).toContain('<key>RunAtLoad</key>')
    expect(plistRes.value).toContain('<key>KeepAlive</key>')
    expect(plistRes.value).toContain(`<integer>${SERVICE_STOP_TIMEOUT_SEC}</integer>`)
    expect(plistRes.value).toContain('/Users/alice/Library/Logs/pulld/daemon.out.log')
    expect(plistRes.value).toContain('/Users/alice/Library/Logs/pulld/daemon.err.log')
    expect(plistRes.value).toContain('/Users/alice/.config/pulld/launch-daemon.sh')
    expect(plistRes.value).not.toContain('PULLD_DAEMON_TOKEN')
    expect(plistRes.value).not.toContain('PULLD_BRIDGE_SECRET')
    expect(plistRes.value).not.toContain('--unsafe-no-sandbox')

    const catchupRes = renderLaunchdCatchupPlist({
      nodeBin: '/opt/homebrew/bin/node',
      pulldBin: '/opt/homebrew/bin/pulld',
      homeDir: '/Users/alice',
      hour: 8,
      minute: 30,
    })
    expect(catchupRes._tag).toBe('Ok')
    if (catchupRes._tag !== 'Ok')
      return
    expect(catchupRes.value).toContain('<key>StartCalendarInterval</key>')
    expect(catchupRes.value).toContain('<integer>8</integer>')
    expect(catchupRes.value).toContain('<integer>30</integer>')
    expect(catchupRes.value).toContain('<string>monitors</string>')
    expect(catchupRes.value).toContain('<string>run</string>')
  })

  it('parses daemon.env literally in launch-daemon.sh without executing shell metacharacters', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-launcher-sh-'))
    tempDirs.push(dir)

    const pwnedPath = join(dir, 'pwned')
    const outPath = join(dir, 'captured-env.txt')
    const envFilePath = join(dir, 'daemon.env')
    const fakeNodePath = join(dir, 'fake-node.sh')
    const launcherPath = join(dir, 'launch-daemon.sh')

    // Malicious env file containing command substitution, comments, invalid keys, and no trailing newline
    await writeFile(
      envFilePath,
      [
        '# comment line',
        `PULLD_DAEMON_TOKEN=$(touch ${pwnedPath})`,
        'bad-key=nope',
        'lower_key=nope',
        '1BAD=nope',
        'PULLD_RELAY_URL=https://pulld-relay.alice.workers.dev/?x=1=2',
      ].join('\n'),
      'utf8',
    )
    await writeFile(
      fakeNodePath,
      `#!/bin/sh\nprintf 'TOKEN=%s\\nURL=%s\\nLOWER=%s\\n' "\${PULLD_DAEMON_TOKEN:-}" "\${PULLD_RELAY_URL:-}" "\${lower_key:-}" > '${outPath}'\n`,
      'utf8',
    )
    await chmod(fakeNodePath, 0o700)

    const launcherRes = renderLaunchdLauncherScript({
      nodeBin: fakeNodePath,
      pulldBin: '/opt/pulld/bin/pulld.mjs',
      profilePath: join(dir, 'profile.yaml'),
      envFilePath,
    })
    expect(launcherRes._tag).toBe('Ok')
    if (launcherRes._tag !== 'Ok')
      return

    await writeFile(launcherPath, launcherRes.value, 'utf8')
    await chmod(launcherPath, 0o700)

    await execFileAsync('/bin/sh', [launcherPath], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } })

    expect(existsSync(pwnedPath)).toBe(false)
    const captured = await readFile(outPath, 'utf8')
    expect(captured).toContain(`TOKEN=$(touch ${pwnedPath})`)
    expect(captured).toContain('URL=https://pulld-relay.alice.workers.dev/?x=1=2')
    expect(captured).toContain('LOWER=\n')
  })

  it('renders Linux systemd --user unit running pulld start --sandbox bwrap directly without outer bwrap, PULLD_OUTER_SANDBOX, or NoNewPrivileges', () => {
    const unitRes = renderSystemdService({
      homeDir: '/home/alice',
      nodeBin: '/home/alice/.nvm/versions/node/v24.0.0/bin/node',
      pulldBin: '/home/alice/.local/bin/pulld',
      profilePath: '/home/alice/.config/pulld/profile.yaml',
      useBwrap: true,
      bwrapBin: '/usr/bin/bwrap',
      pathEnv: '/opt/My Tools/bin:/home/alice/.local/bin:/usr/bin/%foo:/bin',
      cliDirs: ['/home/alice/.claude', '/home/alice/.codex'],
    })
    expect(unitRes._tag).toBe('Ok')
    if (unitRes._tag !== 'Ok')
      return
    const unit = unitRes.value
    expect(unit).toContain('EnvironmentFile=%h/.config/pulld/daemon.env')
    expect(unit).toContain('Environment="PATH=/opt/My Tools/bin:/home/alice/.local/bin:/usr/bin/%%foo:/bin"')
    expect(unit).toContain('ExecStart=/home/alice/.nvm/versions/node/v24.0.0/bin/node /home/alice/.local/bin/pulld start --sandbox bwrap --profile /home/alice/.config/pulld/profile.yaml')
    expect(unit).toContain('KillSignal=SIGTERM')
    expect(unit).toContain(`TimeoutStopSec=${SERVICE_STOP_TIMEOUT_SEC}`)
    expect(unit).toContain('Restart=always')
    // On Ubuntu 24.04 and later, this line stops every sandbox that the service starts.
    expect(unit).not.toContain('PrivateTmp')

    // Must NOT wrap in outer bwrap, set PULLD_OUTER_SANDBOX=1, or set NoNewPrivileges=yes (which blocks per-job bwrap)
    expect(unit).not.toContain('/usr/bin/bwrap')
    expect(unit).not.toContain('PULLD_OUTER_SANDBOX')
    expect(unit).not.toContain('NoNewPrivileges')
    expect(unit).not.toContain('--unsafe-no-sandbox')
    expect(unit).not.toContain('.ssh')
    expect(unit).not.toContain('.aws')
    expect(unit).not.toContain('.config/gh')
    expect(unit).not.toContain('.git-credentials')
    expect(unit).not.toContain('.gnupg')

    // Explicitly reject every forbidden credential directory, secret file, and ancestor directory
    const forbiddenPaths = [
      '/home/alice/.ssh',
      '/home/alice/.ssh/id_ed25519',
      '/home/alice/.aws',
      '/home/alice/.config',
      '/home/alice/.config/gh',
      '/home/alice/.config/pulld',
      '/home/alice/.config/pulld/daemon.env',
      '/home/alice/.config/pulld/e2ee.key',
      '/home/alice/.git-credentials',
      '/home/alice/.gnupg',
      '/home/alice/.netrc',
      '/home/alice',
      '/',
    ]
    for (const forbidden of forbiddenPaths) {
      expect(isForbiddenServiceMount(forbidden, '/home/alice')).toBe(true)
      const rejected = renderSystemdService({
        homeDir: '/home/alice',
        nodeBin: '/usr/bin/node',
        pulldBin: '/usr/bin/pulld',
        profilePath: '/home/alice/.config/pulld/profile.yaml',
        useBwrap: true,
        cliDirs: [forbidden],
      })
      expect(rejected._tag).toBe('Err')
      if (rejected._tag === 'Err')
        expect(rejected.error._tag).toBe('Authorization')
    }

    // Sibling config directories (e.g. ~/.config/opencode) remain allowed
    expect(isForbiddenServiceMount('/home/alice/.config/opencode', '/home/alice')).toBe(false)
    expect(isForbiddenServiceMount('/home/alice/.local/state/pulld', '/home/alice')).toBe(false)

    // Mounting ~/.config or ~/.config/pulld as stateDir is also blocked
    for (const forbiddenState of ['/home/alice/.config', '/home/alice/.config/pulld']) {
      const rejectedState = renderSystemdService({
        homeDir: '/home/alice',
        nodeBin: '/usr/bin/node',
        pulldBin: '/usr/bin/pulld',
        profilePath: '/home/alice/.config/pulld/profile.yaml',
        stateDir: forbiddenState,
        useBwrap: true,
      })
      expect(rejectedState._tag).toBe('Err')
      if (rejectedState._tag === 'Err')
        expect(rejectedState.error._tag).toBe('Authorization')
    }

    const catchupService = renderSystemdCatchupService({
      nodeBin: '/usr/bin/node',
      pulldBin: '/usr/bin/pulld',
    })
    expect(catchupService._tag).toBe('Ok')
    if (catchupService._tag === 'Ok')
      expect(catchupService.value).toContain('ExecStart=/usr/bin/node /usr/bin/pulld monitors run')

    const catchupTimer = renderSystemdCatchupTimer()
    expect(catchupTimer._tag).toBe('Ok')
    if (catchupTimer._tag === 'Ok')
      expect(catchupTimer.value).toContain('Persistent=true')
  })

  it('supports --dry-run and full install/status/restart/logs/uninstall lifecycle on Linux and macOS', async () => {
    // 1. Linux dry-run does not touch filesystem or exec systemctl
    const linuxMem = createMemoryFs({
      '/usr/bin/bwrap': '',
      '/home/alice/.claude': '',
      '/home/alice/.ssh': '',
      '/home/alice/.aws': '',
    })
    const linuxCalls: Array<{ cmd: string, args: readonly string[] }> = []
    const linuxExec: ServiceExecFn = async (cmd, args) => {
      linuxCalls.push({ cmd, args: [...args] })
      if (cmd === 'systemctl' && args.includes('is-active'))
        return { exitCode: 0, stdout: 'active\n', stderr: '' }
      if (cmd === 'journalctl')
        return { exitCode: 0, stdout: 'pulld daemon connected\n', stderr: '' }
      return { exitCode: 0, stdout: '', stderr: '' }
    }

    const linuxDry = await installDaemonService({
      platform: 'linux',
      homeDir: '/home/alice',
      env: { HOME: '/home/alice' },
      nodeBin: '/usr/bin/node',
      pulldBin: '/usr/local/bin/pulld',
      relayUrl: 'https://pulld-relay.alice.workers.dev',
      withCatchup: true,
      dryRun: true,
      fs: linuxMem.fs,
      exec: linuxExec,
    })
    expect(linuxDry._tag).toBe('Ok')
    if (linuxDry._tag !== 'Ok')
      return
    expect(linuxDry.value.action).toBe('dry_run')
    expect(linuxDry.value.sandbox).toBe('bwrap')
    expect(linuxDry.value.writtenFiles).toEqual([])
    expect(linuxCalls).toEqual([])
    expect(linuxMem.files.has('/home/alice/.config/systemd/user/pulld-daemon.service')).toBe(false)

    // 2. Linux install with --token-file saves secret ONLY in 0o600 daemon.env
    const secretToken = 'pulld_secret_token_do_not_inline_123456'
    linuxMem.files.set('/tmp/token.txt', { content: `${secretToken}\n`, mode: 0o600 })

    const linuxApply = await installDaemonService({
      platform: 'linux',
      homeDir: '/home/alice',
      env: { HOME: '/home/alice' },
      nodeBin: '/usr/bin/node',
      pulldBin: '/usr/local/bin/pulld',
      relayUrl: 'https://pulld-relay.alice.workers.dev',
      tokenFile: '/tmp/token.txt',
      withCatchup: true,
      fs: linuxMem.fs,
      exec: linuxExec,
    })
    expect(linuxApply._tag).toBe('Ok')
    if (linuxApply._tag !== 'Ok')
      return
    expect(linuxApply.value.action).toBe('installed')
    expect(linuxMem.files.get('/home/alice/.config/pulld/daemon.env')?.mode).toBe(0o600)
    expect(linuxMem.files.get('/home/alice/.config/pulld/daemon.env')?.content).toContain(`PULLD_DAEMON_TOKEN=${secretToken}`)
    expect(linuxMem.files.get('/home/alice/.config/pulld/daemon.env')?.content).toContain('PULLD_RELAY_URL=https://pulld-relay.alice.workers.dev')

    const unitContent = linuxMem.files.get('/home/alice/.config/systemd/user/pulld-daemon.service')?.content ?? ''
    expect(unitContent).not.toContain(secretToken)
    expect(unitContent).not.toContain('PULLD_OUTER_SANDBOX')
    expect(unitContent).not.toContain('NoNewPrivileges')
    expect(unitContent).toContain('--sandbox bwrap')
    expect(linuxCalls.map(c => `${c.cmd} ${c.args.join(' ')}`).filter(call => !call.includes(' show '))).toEqual([
      'systemctl --user daemon-reload',
      `systemctl --user enable --now --no-block ${SERVICE_SYSTEMD_UNIT}`,
      `systemctl --user enable --now ${SERVICE_SYSTEMD_CATCHUP_TIMER}`,
    ])

    // Re-install without --force fails
    const dupInstall = await installDaemonService({
      platform: 'linux',
      homeDir: '/home/alice',
      env: { HOME: '/home/alice' },
      nodeBin: '/usr/bin/node',
      pulldBin: '/usr/local/bin/pulld',
      fs: linuxMem.fs,
      exec: linuxExec,
    })
    expect(dupInstall._tag).toBe('Err')

    // Re-install with --force restarts pulld-daemon.service after daemon-reload and enable --now
    linuxCalls.length = 0
    const forceReinstall = await installDaemonService({
      platform: 'linux',
      homeDir: '/home/alice',
      env: { HOME: '/home/alice' },
      nodeBin: '/usr/bin/node',
      pulldBin: '/usr/local/bin/pulld',
      force: true,
      fs: linuxMem.fs,
      exec: linuxExec,
    })
    expect(forceReinstall._tag).toBe('Ok')
    expect(linuxCalls.map(c => `${c.cmd} ${c.args.join(' ')}`).filter(call => !call.includes(' show '))).toEqual([
      'systemctl --user daemon-reload',
      `systemctl --user reset-failed ${SERVICE_SYSTEMD_UNIT}`,
      `systemctl --user enable --now --no-block ${SERVICE_SYSTEMD_UNIT}`,
      `systemctl --user restart --no-block ${SERVICE_SYSTEMD_UNIT}`,
    ])

    // Status, restart, logs, uninstall
    const statusRes = await getDaemonServiceStatus({
      platform: 'linux',
      homeDir: '/home/alice',
      env: { HOME: '/home/alice' },
      fs: linuxMem.fs,
      exec: linuxExec,
    })
    expect(statusRes._tag).toBe('Ok')
    if (statusRes._tag === 'Ok') {
      expect(statusRes.value.installed).toBe(true)
      expect(statusRes.value.active).toBe(true)
      expect(statusRes.value.catchupInstalled).toBe(true)
    }

    const restartRes = await restartDaemonService({
      platform: 'linux',
      exec: linuxExec,
    })
    expect(restartRes._tag).toBe('Ok')

    const logsRes = await readDaemonServiceLogs({
      platform: 'linux',
      lines: 50,
      exec: linuxExec,
    })
    expect(logsRes._tag).toBe('Ok')
    if (logsRes._tag === 'Ok')
      expect(logsRes.value.output).toContain('pulld daemon connected')

    const uninstallEvents: string[] = []
    const trackingFs: ServiceFs = {
      ...linuxMem.fs,
      rm: async (p, opts) => {
        uninstallEvents.push(`rm:${p}`)
        await linuxMem.fs.rm(p, opts)
      },
    }
    const trackingExec: ServiceExecFn = async (cmd, args) => {
      uninstallEvents.push(`exec:${cmd} ${args.join(' ')}`)
      return { exitCode: 0, stdout: '', stderr: '' }
    }

    const uninstallRes = await uninstallDaemonService({
      platform: 'linux',
      homeDir: '/home/alice',
      env: { HOME: '/home/alice' },
      fs: trackingFs,
      exec: trackingExec,
    })
    expect(uninstallRes._tag).toBe('Ok')
    expect(linuxMem.files.has('/home/alice/.config/systemd/user/pulld-daemon.service')).toBe(false)
    // daemon-reload MUST run AFTER unit/timer files are removed from disk
    const reloadIdx = uninstallEvents.indexOf('exec:systemctl --user daemon-reload')
    const rmServiceIdx = uninstallEvents.indexOf('rm:/home/alice/.config/systemd/user/pulld-daemon.service')
    const rmTimerIdx = uninstallEvents.indexOf('rm:/home/alice/.config/systemd/user/pulld-monitors-catchup.timer')
    expect(rmServiceIdx).toBeGreaterThan(-1)
    expect(rmTimerIdx).toBeGreaterThan(-1)
    expect(reloadIdx).toBeGreaterThan(rmServiceIdx)
    expect(reloadIdx).toBeGreaterThan(rmTimerIdx)
    // daemon.env is preserved on uninstall
    expect(linuxMem.files.has('/home/alice/.config/pulld/daemon.env')).toBe(true)

    // 3. macOS launchd lifecycle
    const macMem = createMemoryFs({
      '/tmp/mac-token.txt': `PULLD_DAEMON_TOKEN=${secretToken}\n`,
    })
    const macCalls: Array<{ cmd: string, args: readonly string[] }> = []
    const macExec: ServiceExecFn = async (cmd, args) => {
      macCalls.push({ cmd, args: [...args] })
      return { exitCode: 0, stdout: 'state = running\n', stderr: '' }
    }

    const macInstall = await installDaemonService({
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { HOME: '/Users/alice', PATH: '/opt/homebrew/bin:/usr/bin:/bin' },
      uid: 501,
      nodeBin: '/opt/homebrew/bin/node',
      pulldBin: '/opt/homebrew/lib/node_modules/pulldemon/bin/pulld.mjs',
      tokenFile: '/tmp/mac-token.txt',
      withCatchup: true,
      fs: macMem.fs,
      exec: macExec,
    })
    expect(macInstall._tag).toBe('Ok')
    if (macInstall._tag !== 'Ok')
      return
    expect(macInstall.value.manager).toBe('launchd')
    expect(macInstall.value.sandbox).toBe('seatbelt')
    expect(macMem.files.get('/Users/alice/.config/pulld/launch-daemon.sh')?.mode).toBe(0o700)
    expect(macMem.files.get('/Users/alice/.config/pulld/daemon.env')?.mode).toBe(0o600)
    const plistXml = macMem.files.get('/Users/alice/Library/LaunchAgents/dev.pulld.daemon.plist')?.content ?? ''
    expect(plistXml).not.toContain(secretToken)
    expect(macCalls.some(c => c.cmd === 'launchctl' && c.args[0] === 'bootstrap' && c.args[1] === 'gui/501')).toBe(true)

    macMem.files.set('/Users/alice/Library/Logs/pulld/daemon.out.log', { content: 'line1\nline2\n', mode: 0o644 })
    const macLogs = await readDaemonServiceLogs({
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: { HOME: '/Users/alice' },
      fs: macMem.fs,
      lines: 10,
    })
    expect(macLogs._tag).toBe('Ok')
    if (macLogs._tag === 'Ok')
      expect(macLogs.value.output).toContain('line2')

    // 4. Unsupported platform rejected cleanly
    const winRes = await installDaemonService({ platform: 'win32', dryRun: true })
    expect(winRes._tag).toBe('Err')
  })

  it('writes real 0o600 daemon.env and 0o700 macOS launcher script permissions on disk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-service-perms-'))
    tempDirs.push(dir)
    const tokenSrc = join(dir, 'src-token.txt')
    await writeFile(tokenSrc, 'super_secret_disk_token_789\n', 'utf8')

    const res = await installDaemonService({
      platform: 'darwin',
      homeDir: dir,
      env: { HOME: dir, PATH: '/usr/bin:/bin' },
      uid: 501,
      nodeBin: '/usr/bin/node',
      pulldBin: '/usr/bin/pulld',
      tokenFile: tokenSrc,
      exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    })
    expect(res._tag).toBe('Ok')
    if (res._tag !== 'Ok')
      return

    const envStat = await stat(join(dir, '.config', 'pulld', 'daemon.env'))
    expect(envStat.mode & 0o777).toBe(0o600)

    const launcherStat = await stat(join(dir, '.config', 'pulld', 'launch-daemon.sh'))
    expect(launcherStat.mode & 0o777).toBe(0o700)

    const plistContent = await readFile(join(dir, 'Library', 'LaunchAgents', 'dev.pulld.daemon.plist'), 'utf8')
    expect(plistContent).not.toContain('super_secret_disk_token_789')
  })
})
