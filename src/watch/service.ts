import type { ServiceExecFn } from '../service.ts'
import type { Result, TaskFailure } from '../types.ts'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import {
  defaultServiceExec,
  escapeXml,
  quoteSystemdArg,
  quoteSystemdEnvAssignment,
  resolveDefaultPulldBin,
  resolveUserUid,
  validateSafeEnvPathVar,
  validateSafeServicePath,
} from '../service.ts'
import { err, ok } from '../types.ts'

const UNIT = 'pulldemon-watch.service'
const LABEL = 'dev.pulld.watch'
/** Folders that a terminal can move. The service must read the same settings and logins. None of these is a secret. */
const FOLDERS = ['XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GH_CONFIG_DIR'] as const
/** The variables that reach a background service. systemd and launchd set the user name. Keys and tokens from a terminal never get there. */
export function serviceEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(['HOME', 'PATH', 'USER', 'LOGNAME', ...FOLDERS].flatMap(name => env[name] === undefined ? [] : [[name, env[name]]]))
}

/** launchd needs a moment to end the old copy before it accepts the new one. */
const BOOTSTRAP_TRIES = 10

export interface WatchServiceOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  exec?: ServiceExecFn
  uid?: number
  nodeBin?: string
  pulldemonBin?: string
  dryRun?: boolean
  retryMs?: number
  /** Runs before a failed reinstall restores and restarts the previous service file. */
  onRollback?: () => void
}

export interface InstalledWatchService {
  unitPath: string
  content: string
  commands: string[]
  /**
   * Linux ends the services of a user at log out, unless this command ran once. Absent when nothing is needed.
   * It names the user, because without a name it fails in a terminal that has no login session, such as a job runner.
   */
  lingerCommand?: string
}

interface Command { command: string, args: string[], mayFail?: boolean, ignoreIfNotLoaded?: boolean }
interface Plan { unitPath: string, start: Command[], stop: Command[], afterRemoval: Command[] }

const show = ({ command, args }: Command): string => [command, ...args].join(' ')
const quoteShellArg = (value: string): string => /^[\w./:-]+$/.test(value) ? value : `'${value.replaceAll('\'', '\'\\\'\'')}'`
const isLaunchdNotLoaded = (exitCode: number, reason: string): boolean => exitCode === 3 || exitCode === 113 || /no such process|could not find service/i.test(reason)

function readHome(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || homedir()
}

function plan({ platform = process.platform, env = process.env, uid }: WatchServiceOptions): Result<Plan, TaskFailure> {
  const home = readHome(env)
  if (platform === 'linux') {
    const systemctl = (...args: string[]): Command => ({ command: 'systemctl', args: ['--user', ...args] })
    const unitPath = join(env.XDG_CONFIG_HOME?.trim() || join(home, '.config'), 'systemd', 'user', UNIT)
    return ok({
      unitPath,
      // A terminal can move the settings folder, and systemd does not know that. With the path, it still finds the unit.
      start: [{ ...systemctl('stop', UNIT), mayFail: true }, systemctl('daemon-reload'), systemctl('enable', unitPath), systemctl('restart', UNIT)],
      stop: [systemctl('disable', '--now', UNIT)],
      afterRemoval: [{ ...systemctl('daemon-reload'), mayFail: true }],
    })
  }
  if (platform === 'darwin') {
    const domain = `gui/${resolveUserUid(uid)}`
    const unitPath = join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`)
    // bootout returns exit 3 or 113 when the agent is not loaded; any other failure must stay visible.
    const stop: Command = { command: 'launchctl', args: ['bootout', `${domain}/${LABEL}`], ignoreIfNotLoaded: true }
    return ok({ unitPath, start: [stop, { command: 'launchctl', args: ['bootstrap', domain, unitPath] }], stop: [stop], afterRemoval: [] })
  }
  return err({ _tag: 'Configuration', message: 'Background reviews work on Linux, WSL2 and macOS. Keep a terminal open instead: npx pulldemon watch' })
}

function renderSystemd(argv: string[], variables: [string, string][]): string {
  return [
    '[Unit]',
    'Description=Pulldemon reviews your pull requests',
    '',
    '[Service]',
    `ExecStart=${argv.map(quoteSystemdArg).join(' ')}`,
    ...variables.map(([name, value]) => `Environment=${quoteSystemdEnvAssignment(name, value)}`),
    // A normal exit means that the person or the trial date stopped it.
    'Restart=on-failure',
    'RestartSec=30',
    'Nice=10',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n')
}

function renderLaunchd(argv: string[], variables: [string, string][], logPath: string): string {
  const text = (value: string): string => `<string>${escapeXml(value)}</string>`
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${text(LABEL)}
  <key>ProgramArguments</key>
  <array>
${argv.map(item => `    ${text(item)}`).join('\n')}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  ${text(logPath)}
  <key>StandardErrorPath</key>
  ${text(logPath)}
  <key>EnvironmentVariables</key>
  <dict>
${variables.map(([name, value]) => `    <key>${name}</key>\n    ${text(value)}`).join('\n')}
  </dict>
</dict>
</plist>
`
}

function render(options: WatchServiceOptions): Result<string, TaskFailure> {
  const { platform = process.platform, env = process.env } = options
  const pulldemonBin = options.pulldemonBin ?? resolveDefaultPulldBin()
  if (/\/_npx\/|\/dlx\/|\/bunx-/.test(pulldemonBin)) {
    return err({
      _tag: 'Configuration',
      message: 'This copy of Pulldemon is temporary, so a background service would lose it.\n\nInstall it, then try again:\n  npm install --global pulldemon\n  pulldemon watch --install',
    })
  }
  const argv: string[] = []
  for (const [path, label] of [[options.nodeBin ?? process.execPath, 'The path of Node.js'], [pulldemonBin, 'The path of Pulldemon']] as const) {
    const safe = validateSafeServicePath(path, label)
    if (safe._tag === 'Err')
      return safe
    argv.push(safe.value)
  }
  const path = validateSafeEnvPathVar(env.PATH ?? '/usr/local/bin:/usr/bin:/bin')
  if (path._tag === 'Err')
    return path
  const variables: [string, string][] = [['PATH', path.value]]
  for (const name of FOLDERS) {
    const value = env[name]?.trim()
    if (!value)
      continue
    const safe = validateSafeServicePath(value, name)
    if (safe._tag === 'Err')
      return safe
    variables.push([name, safe.value])
  }
  return ok(platform === 'darwin'
    ? renderLaunchd([...argv, 'watch'], variables, watchLogPath(env))
    : renderSystemd([...argv, 'watch'], variables))
}

const watchLogPath = (env: NodeJS.ProcessEnv): string => join(readHome(env), 'Library', 'Logs', 'pulld', 'watch.log')

/** The command that shows the log of the background service. */
export function watchLogCommand({ platform = process.platform, env = process.env }: WatchServiceOptions): string {
  return platform === 'darwin' ? `tail -n 50 ${quoteShellArg(watchLogPath(env))}` : `journalctl --user -u ${UNIT} -n 50`
}

async function run(commands: Command[], { exec = defaultServiceExec, retryMs = 1000 }: WatchServiceOptions): Promise<Result<undefined, TaskFailure>> {
  for (const command of commands) {
    const tries = command.args[0] === 'bootstrap' ? BOOTSTRAP_TRIES : 1
    for (let attempt = 1; ; attempt++) {
      const answer = await exec(command.command, command.args).catch((error: Error) => ({ exitCode: 1, stdout: '', stderr: error.message }))
      const reason = (answer.stderr || answer.stdout).trim() || `exit code ${answer.exitCode}`
      if (answer.exitCode === 0 || command.mayFail || (command.ignoreIfNotLoaded && isLaunchdNotLoaded(answer.exitCode, reason)))
        break
      if (attempt < tries) {
        await wait(retryMs)
        continue
      }
      return err(/connect to bus|not been booted with systemd|ENOENT/.test(reason)
        ? { _tag: 'Configuration', message: 'This system does not run background services for your user. Keep a terminal open instead: npx pulldemon watch' }
        : { _tag: 'Permanent', message: `${show(command)} failed: ${reason}` })
    }
  }
  return ok(undefined)
}

/** Runs `pulldemon watch` in the background, for this user only. It needs no relay, no token and no root. */
export async function installWatchService(options: WatchServiceOptions = {}): Promise<Result<InstalledWatchService, TaskFailure>> {
  const { platform = process.platform, env = process.env, exec = defaultServiceExec } = options
  const planned = plan(options)
  if (planned._tag === 'Err')
    return planned
  const content = render(options)
  if (content._tag === 'Err')
    return content
  const { unitPath, start } = planned.value
  const result: InstalledWatchService = { unitPath, content: content.value, commands: start.map(show) }
  if (options.dryRun)
    return ok(result)

  const isNew = !existsSync(unitPath)
  const previousContent = isNew ? undefined : readFileSync(unitPath, 'utf8')
  mkdirSync(dirname(unitPath), { recursive: true })
  if (platform === 'darwin')
    mkdirSync(dirname(watchLogPath(env)), { recursive: true, mode: 0o700 })
  writeFileSync(unitPath, content.value, { mode: 0o644 })
  const started = await run(start, options)
  if (started._tag === 'Err') {
    if (isNew) {
      const cleanup = await run(planned.value.stop, options)
      if (cleanup._tag === 'Ok' || started.error._tag === 'Configuration')
        rmSync(unitPath, { force: true })
    }
    else if (previousContent !== undefined) {
      options.onRollback?.()
      writeFileSync(unitPath, previousContent, { mode: 0o644 })
      await run(start, options)
    }
    return started
  }
  if (platform !== 'linux')
    return ok(result)
  const user = env.USER?.trim() || userInfo().username
  const linger = await exec('loginctl', ['show-user', user, '--property=Linger']).catch(() => undefined)
  return ok({ ...result, ...(linger?.stdout.trim() === 'Linger=no' ? { lingerCommand: `loginctl enable-linger ${user}` } : {}) })
}

export function isWatchServiceInstalled(options: WatchServiceOptions = {}): boolean {
  const planned = plan(options)
  return planned._tag === 'Ok' && existsSync(planned.value.unitPath)
}

export type WatchServicePid
  = | { _tag: 'Running', pid: number }
    | { _tag: 'NotRunning' }
    | { _tag: 'Unknown' }

/** Reads the PID that the service manager currently runs for the watcher, when the manager reports one. */
export async function readWatchServicePid(options: WatchServiceOptions = {}): Promise<WatchServicePid> {
  const { platform = process.platform, exec = defaultServiceExec, uid } = options
  if (platform === 'linux') {
    const answer = await exec('systemctl', ['--user', 'show', '--property=MainPID', '--value', UNIT]).catch(() => undefined)
    if (!answer || answer.exitCode !== 0)
      return { _tag: 'Unknown' }
    const text = answer.stdout.trim()
    if (!/^\d+$/.test(text))
      return { _tag: 'Unknown' }
    const pid = Number(text)
    return pid > 0 ? { _tag: 'Running', pid } : { _tag: 'NotRunning' }
  }
  if (platform === 'darwin') {
    const target = `gui/${resolveUserUid(uid)}/${LABEL}`
    const answer = await exec('launchctl', ['print', target]).catch(() => undefined)
    if (!answer)
      return { _tag: 'Unknown' }
    if (answer.exitCode !== 0) {
      const reason = (answer.stderr || answer.stdout).trim()
      return isLaunchdNotLoaded(answer.exitCode, reason) ? { _tag: 'NotRunning' } : { _tag: 'Unknown' }
    }
    const text = answer.stdout.trim()
    if (!text)
      return { _tag: 'Unknown' }
    const pidMatch = /\bpid\s*=\s*(\d+)/.exec(text)
    if (pidMatch) {
      const pid = Number(pidMatch[1])
      return pid > 0 ? { _tag: 'Running', pid } : { _tag: 'NotRunning' }
    }
    return /\bstate\s*=/.test(text) ? { _tag: 'NotRunning' } : { _tag: 'Unknown' }
  }
  return { _tag: 'Unknown' }
}

export async function uninstallWatchService(options: WatchServiceOptions = {}): Promise<Result<{ removed: boolean }, TaskFailure>> {
  const planned = plan(options)
  if (planned._tag === 'Err')
    return planned
  const { unitPath, stop, afterRemoval } = planned.value
  if (!existsSync(unitPath))
    return ok({ removed: false })
  const stopped = await run(stop, options)
  if (stopped._tag === 'Err')
    return stopped
  rmSync(unitPath)
  await run(afterRemoval, options)
  return ok({ removed: true })
}
