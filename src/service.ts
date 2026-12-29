import type { ServiceFileProblem } from './installed-copy.ts'
import type { OnboardExecFn, OnboardExecOptions, OnboardExecResult } from './onboard.ts'
import type { ServiceOutcome } from './service-watch.ts'
import type { Result, TaskFailure } from './types.ts'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkInstalledCopy, chooseServiceFiles, describeOwnCommands, explainCopyProblem, explainFromSource, findCopyProblem, findServiceFileProblem } from './installed-copy.ts'
import { redactSecrets } from './scrubber.ts'
import { FINISHES_JOB, readLastWords, readUnit, watchUnit } from './service-watch.ts'
import { err, ok } from './types.ts'

export type ServiceMode = 'laptop' | 'server'
export type ServiceAction = 'install' | 'status' | 'restart' | 'logs' | 'uninstall'
export type ServiceManagerKind = 'launchd' | 'systemd'

export type ServiceExecOptions = OnboardExecOptions
export type ServiceExecResult = OnboardExecResult
export type ServiceExecFn = OnboardExecFn

export interface ServiceFs {
  exists: (filePath: string) => boolean
  mkdir: (dirPath: string, options?: { recursive?: boolean, mode?: number }) => Promise<void>
  readFile: (filePath: string) => Promise<string>
  writeFile: (filePath: string, content: string, options?: { mode?: number }) => Promise<void>
  chmod: (filePath: string, mode: number) => Promise<void>
  rm: (filePath: string, options?: { force?: boolean }) => Promise<void>
}

export const SERVICE_LAUNCHD_LABEL = 'dev.pulld.daemon'
export const SERVICE_LAUNCHD_CATCHUP_LABEL = 'dev.pulld.monitors-catchup'
export const SERVICE_SYSTEMD_UNIT = 'pulld-daemon.service'
export const SERVICE_SYSTEMD_CATCHUP_SERVICE = 'pulld-monitors-catchup.service'
export const SERVICE_SYSTEMD_CATCHUP_TIMER = 'pulld-monitors-catchup.timer'
export const SERVICE_STOP_TIMEOUT_SEC = 630
/** In the environment of a service that the person runs from their own clone. */
const FROM_SOURCE = 'PULLD_SERVICE_FROM_SOURCE'
/** They show that we wrote the file. Keep them, because services of older versions have them too. */
const SYSTEMD_DESCRIPTION = 'Description=Pulld local agent daemon ('
const SYSTEMD_CATCHUP_DESCRIPTION = 'Description=Pulld scheduled monitors wake catch-up'

const SERVICE_EXEC_TIMEOUT_MS = 30_000
const MAX_EXEC_CAPTURE_CHARS = 64 * 1024
const MAX_URL_CHARS = 2048

/**
 * Host credential paths that must NEVER be bind-mounted into the daemon service sandbox.
 */
export const FORBIDDEN_SERVICE_MOUNT_SUFFIXES: readonly string[] = [
  '.ssh',
  '.aws',
  '.config/gh',
  '.config/pulld/daemon.env',
  '.config/pulld/watch.env',
  '.config/pulld/e2ee.key',
  '.git-credentials',
  '.gnupg',
  '.netrc',
  '.gitconfig',
]

const FORBIDDEN_EXACT_MOUNTS = new Set<string>([
  '/',
  '/home',
  '/root',
  '/etc',
  '/var',
  '/proc',
  '/sys',
  '/run',
  '/tmp',
])

const DETECTABLE_CLI_RELATIVE_DIRS: readonly string[] = [
  '.claude',
  '.codex',
  '.local/share/opencode',
  '.config/opencode',
  '.local/bin',
  '.npm-global',
  '.nvm',
  '.fnm',
  '.volta',
  '.local/share/pnpm',
]

export function createDefaultServiceFs(): ServiceFs {
  return {
    exists: filePath => existsSync(filePath),
    mkdir: async (dirPath, options) => {
      await mkdir(dirPath, {
        recursive: options?.recursive ?? true,
        ...(options?.mode !== undefined ? { mode: options.mode } : {}),
      })
    },
    readFile: filePath => readFile(filePath, 'utf8'),
    writeFile: async (filePath, content, options) => {
      await writeFile(filePath, content, {
        encoding: 'utf8',
        ...(options?.mode !== undefined ? { mode: options.mode } : {}),
      })
    },
    chmod: async (filePath, mode) => {
      await chmod(filePath, mode)
    },
    rm: async (filePath, options) => {
      await rm(filePath, { force: options?.force ?? true })
    },
  }
}

export async function defaultServiceExec(
  command: string,
  args: readonly string[],
  options: ServiceExecOptions = {},
): Promise<ServiceExecResult> {
  return new Promise((resolveExec, rejectExec) => {
    const child = spawn(command, [...args], {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false

    const timer = setTimeout(() => {
      if (settled)
        return
      settled = true
      child.kill('SIGTERM')
      rejectExec(new Error(`Command "${command}" timed out after ${SERVICE_EXEC_TIMEOUT_MS}ms.`))
    }, SERVICE_EXEC_TIMEOUT_MS)

    const finishResolve = (result: ServiceExecResult) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      resolveExec(result)
    }

    const finishReject = (error: unknown) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      rejectExec(error)
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < MAX_EXEC_CAPTURE_CHARS)
        stdout += chunk.slice(0, MAX_EXEC_CAPTURE_CHARS - stdout.length)
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < MAX_EXEC_CAPTURE_CHARS)
        stderr += chunk.slice(0, MAX_EXEC_CAPTURE_CHARS - stderr.length)
    })
    child.stdin.on('error', () => {
      // Ignore EPIPE when child exits before reading stdin.
    })
    child.on('error', finishReject)
    child.on('close', (code) => {
      finishResolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
      })
    })
    if (options.input !== undefined)
      child.stdin.write(options.input)
    child.stdin.end()
  })
}

function normalizePosixPath(value: string): string {
  const replaced = value.replaceAll('\\', '/')
  const normalized = posix.normalize(replaced)
  if (normalized === '/')
    return '/'
  return normalized.replace(/\/+$/, '')
}

/**
 * Validates that a filesystem path contains no control characters, shell/XML/systemd
 * metacharacters, or NUL bytes, and is an absolute path.
 */
export function validateSafeServicePath(rawPath: string, label: string): Result<string, TaskFailure> {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0)
    return err({ _tag: 'Configuration', message: `${label} must be a non-empty path.` })
  // Reject control chars, newlines, NULs, quotes, XML delimiters, shell metachars, and systemd % specifiers.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F"'`$\\;<>&|%*?]/.test(trimmed))
    return err({ _tag: 'Configuration', message: `${label} contains disallowed control or shell characters.` })
  if (trimmed.includes('..')) {
    const segments = trimmed.replaceAll('\\', '/').split('/')
    if (segments.includes('..'))
      return err({ _tag: 'Configuration', message: `${label} must not contain parent directory traversal.` })
  }
  if (!isAbsolute(trimmed))
    return err({ _tag: 'Configuration', message: `${label} must be an absolute path.` })
  return ok(normalizePosixPath(trimmed))
}

function validateServiceRelayUrl(raw: string): Result<string, TaskFailure> {
  const trimmed = raw.trim()
  // eslint-disable-next-line no-control-regex
  if (trimmed.length === 0 || trimmed.length > MAX_URL_CHARS || /[\u0000-\u001F\u007F\s"'`$\\;<>&|()[\]%]/.test(trimmed))
    return err({ _tag: 'Configuration', message: '--relay must be a valid https:// URL without whitespace or control characters.' })
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    return err({ _tag: 'Configuration', message: '--relay must be a valid https:// URL without whitespace or control characters.' })
  }
  const isLoopbackHttp = parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
  if ((parsed.protocol !== 'https:' && !isLoopbackHttp) || parsed.hostname.length === 0 || parsed.username.length > 0 || parsed.password.length > 0)
    return err({ _tag: 'Configuration', message: '--relay must be an https:// URL (or loopback http:// URL) without embedded credentials.' })
  return ok(trimmed.replace(/\/+$/, ''))
}

export function validateSafeEnvPathVar(rawPath: string): Result<string, TaskFailure> {
  const trimmed = rawPath.trim()
  // eslint-disable-next-line no-control-regex
  if (trimmed.length === 0 || /[\u0000-\u001F\u007F"'`$\\;<>&|]/.test(trimmed))
    return err({ _tag: 'Configuration', message: 'PATH contains disallowed characters for service configuration.' })
  return ok(trimmed)
}

/**
 * Returns true if `candidatePath` points to, is inside, or is an ancestor of a forbidden host
 * credential path (`.ssh`, `.aws`, `.config/gh`, `.config/pulld/daemon.env`,
 * `.config/pulld/e2ee.key`, `.git-credentials`, `.gnupg`, `.netrc`, `.gitconfig`)
 * or a broad root/home directory.
 */
export function isForbiddenServiceMount(candidatePath: string, homeDir: string): boolean {
  const normalized = normalizePosixPath(candidatePath)
  const normalizedHome = normalizePosixPath(homeDir)
  if (FORBIDDEN_EXACT_MOUNTS.has(normalized))
    return true
  if (normalized === normalizedHome)
    return true
  for (const suffix of FORBIDDEN_SERVICE_MOUNT_SUFFIXES) {
    const forbiddenHomeTarget = normalizePosixPath(`${normalizedHome}/${suffix}`)
    if (
      normalized === forbiddenHomeTarget
      || normalized.startsWith(`${forbiddenHomeTarget}/`)
      || forbiddenHomeTarget.startsWith(`${normalized}/`)
    ) {
      return true
    }
    if (normalized.endsWith(`/${suffix}`) || normalized.includes(`/${suffix}/`))
      return true
  }
  return false
}

export function detectHostCliDirs(homeDir: string, fs: Pick<ServiceFs, 'exists'> = createDefaultServiceFs()): string[] {
  const normalizedHome = normalizePosixPath(homeDir)
  const detected: string[] = []
  for (const rel of DETECTABLE_CLI_RELATIVE_DIRS) {
    const full = normalizePosixPath(`${normalizedHome}/${rel}`)
    if (isForbiddenServiceMount(full, normalizedHome))
      continue
    if (fs.exists(full))
      detected.push(full)
  }
  return detected
}

export function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&apos;')
}

function quoteShellSingle(value: string): string {
  return `'${value.replaceAll('\'', '\'\\\'\'')}'`
}

export function quoteSystemdArg(value: string): string {
  const escapedSpecifiers = value.replaceAll('%', '%%')
  if (/^[\w./:@+=-]+$/.test(escapedSpecifiers))
    return escapedSpecifiers
  return `"${escapedSpecifiers.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

export function quoteSystemdEnvAssignment(key: string, value: string): string {
  const escaped = `${key}=${value}`.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')
  return `"${escaped}"`
}

function resolveDefaultPaths(env: NodeJS.ProcessEnv, homeOverride?: string): {
  homeDir: string
  configDir: string
  profilePath: string
  daemonEnvPath: string
  stateDir: string
  launchAgentsDir: string
  launchdLogsDir: string
  launchdLauncherPath: string
  launchdPlistPath: string
  launchdCatchupPlistPath: string
  systemdUserDir: string
  systemdServicePath: string
  systemdCatchupServicePath: string
  systemdCatchupTimerPath: string
} {
  const homeDir = normalizePosixPath(homeOverride?.trim() || env.HOME?.trim() || homedir())
  const xdgConfig = env.XDG_CONFIG_HOME?.trim()
  const configDir = normalizePosixPath(xdgConfig ? `${xdgConfig}/pulld` : `${homeDir}/.config/pulld`)
  const xdgState = env.XDG_STATE_HOME?.trim()
  const stateDir = normalizePosixPath(xdgState ? `${xdgState}/pulld` : `${homeDir}/.local/state/pulld`)
  const systemdUserDir = normalizePosixPath(xdgConfig ? `${xdgConfig}/systemd/user` : `${homeDir}/.config/systemd/user`)
  const launchAgentsDir = normalizePosixPath(`${homeDir}/Library/LaunchAgents`)
  const launchdLogsDir = normalizePosixPath(`${homeDir}/Library/Logs/pulld`)

  return {
    homeDir,
    configDir,
    profilePath: `${configDir}/profile.yaml`,
    daemonEnvPath: `${configDir}/daemon.env`,
    stateDir,
    launchAgentsDir,
    launchdLogsDir,
    launchdLauncherPath: `${configDir}/launch-daemon.sh`,
    launchdPlistPath: `${launchAgentsDir}/${SERVICE_LAUNCHD_LABEL}.plist`,
    launchdCatchupPlistPath: `${launchAgentsDir}/${SERVICE_LAUNCHD_CATCHUP_LABEL}.plist`,
    systemdUserDir,
    systemdServicePath: `${systemdUserDir}/${SERVICE_SYSTEMD_UNIT}`,
    systemdCatchupServicePath: `${systemdUserDir}/${SERVICE_SYSTEMD_CATCHUP_SERVICE}`,
    systemdCatchupTimerPath: `${systemdUserDir}/${SERVICE_SYSTEMD_CATCHUP_TIMER}`,
  }
}

export function resolveDefaultPulldBin(): string {
  const currentFile = fileURLToPath(import.meta.url)
  const candidates = [
    resolve(dirname(currentFile), '../bin/pulld.mjs'),
    resolve(dirname(currentFile), '../../bin/pulld.mjs'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate))
      return candidate
  }
  return candidates[0]!
}

function validateEnvKeyValue(key: string, value: string): Result<{ key: string, value: string }, TaskFailure> {
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(key))
    return err({ _tag: 'Configuration', message: `Invalid daemon.env key "${key}".` })
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(value))
    return err({ _tag: 'Configuration', message: `Value for ${key} must be single-line without control characters.` })
  return ok({ key, value })
}

/**
 * Creates or updates `~/.config/pulld/daemon.env` with strict `0o600` file permissions
 * (and `0o700` parent directory permissions), preserving unrelated existing lines.
 */
export async function upsertDaemonEnvFile(options: {
  envFilePath: string
  entries: Readonly<Record<string, string>>
  fs?: ServiceFs
  overwriteKeys?: boolean
}): Promise<Result<string, TaskFailure>> {
  const pathRes = validateSafeServicePath(options.envFilePath, 'daemon.env path')
  if (pathRes._tag === 'Err')
    return pathRes

  const validatedEntries = new Map<string, string>()
  for (const [key, value] of Object.entries(options.entries)) {
    const kv = validateEnvKeyValue(key, value)
    if (kv._tag === 'Err')
      return kv
    validatedEntries.set(kv.value.key, kv.value.value)
  }

  const fs = options.fs ?? createDefaultServiceFs()
  const overwriteKeys = options.overwriteKeys !== false
  const envFilePath = pathRes.value

  let existingLines: string[] = []
  if (fs.exists(envFilePath)) {
    const raw = await fs.readFile(envFilePath).then(ok, () => err<TaskFailure>({
      _tag: 'Configuration',
      message: `Cannot read existing daemon env file: ${envFilePath}.`,
    }))
    if (raw._tag === 'Err')
      return raw
    existingLines = raw.value.replaceAll('\r\n', '\n').split('\n')
    if (existingLines.length > 0 && existingLines[existingLines.length - 1] === '')
      existingLines.pop()
  }

  const remaining = new Map(validatedEntries)
  const nextLines: string[] = []
  for (const line of existingLines) {
    const match = /^\s*([A-Z][A-Z0-9_]*)\s*=/.exec(line)
    if (match?.[1] && remaining.has(match[1])) {
      const key = match[1]
      const val = remaining.get(key)!
      remaining.delete(key)
      nextLines.push(overwriteKeys ? `${key}=${val}` : line)
    }
    else {
      nextLines.push(line)
    }
  }

  for (const [key, val] of remaining)
    nextLines.push(`${key}=${val}`)

  const parentDir = dirname(envFilePath)
  await fs.mkdir(parentDir, { recursive: true, mode: 0o700 })
  const content = nextLines.length > 0 ? `${nextLines.join('\n')}\n` : '# Pulld daemon credentials (chmod 600)\n'
  await fs.writeFile(envFilePath, content, { mode: 0o600 })
  await fs.chmod(envFilePath, 0o600)
  return ok(envFilePath)
}

function parseTokenFromTokenFile(raw: string): Result<string, TaskFailure> {
  const lines = raw.replaceAll('\r\n', '\n').split('\n')
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#'))
      continue
    const envMatch = /^(?:export\s+)?(?:PULLD_DAEMON_TOKEN|PULLD_BRIDGE_SECRET)[ \t]*=/.exec(trimmed)
    if (envMatch) {
      const rawVal = trimmed.slice(envMatch[0].length).trim()
      const unquoted = rawVal.replace(/^(['"])(.*)\1$/, '$2')
      // eslint-disable-next-line no-control-regex
      if (unquoted.length > 0 && !/[\u0000-\u001F\u007F]/.test(unquoted))
        return ok(unquoted)
      return err({ _tag: 'Configuration', message: 'Token file contains an invalid PULLD_DAEMON_TOKEN value.' })
    }
  }
  const single = raw.trim()
  // eslint-disable-next-line no-control-regex
  if (single.length === 0 || /[\u0000-\u001F\u007F]/.test(single))
    return err({ _tag: 'Configuration', message: 'Token file must contain a single-line token or PULLD_DAEMON_TOKEN=<token>.' })
  return ok(single)
}

export interface RenderLaunchdLauncherOptions {
  nodeBin: string
  pulldBin: string
  profilePath: string
  envFilePath: string
  relayUrl?: string
  fromSource?: boolean
}

/**
 * Renders the tiny `0o700` POSIX launcher script run by macOS launchd.
 * Parses `KEY=VALUE` lines literally from `0o600` `daemon.env` (never executing it as shell code)
 * and `exec`s `pulld start --sandbox seatbelt`.
 */
export function renderLaunchdLauncherScript(options: RenderLaunchdLauncherOptions): Result<string, TaskFailure> {
  const nodeRes = validateSafeServicePath(options.nodeBin, 'node binary path')
  if (nodeRes._tag === 'Err')
    return nodeRes
  const pulldRes = validateSafeServicePath(options.pulldBin, 'pulld binary path')
  if (pulldRes._tag === 'Err')
    return pulldRes
  const profileRes = validateSafeServicePath(options.profilePath, 'profile path')
  if (profileRes._tag === 'Err')
    return profileRes
  const envFileRes = validateSafeServicePath(options.envFilePath, 'daemon.env path')
  if (envFileRes._tag === 'Err')
    return envFileRes

  let relayArg = ''
  if (options.relayUrl !== undefined) {
    const relayRes = validateServiceRelayUrl(options.relayUrl)
    if (relayRes._tag === 'Err')
      return relayRes
    relayArg = ` --relay ${quoteShellSingle(relayRes.value)}`
  }

  return ok([
    '#!/bin/sh',
    'set -eu',
    `ENV_FILE=${quoteShellSingle(envFileRes.value)}`,
    'if [ -f "$ENV_FILE" ]; then',
    '  while IFS= read -r line || [ -n "$line" ]; do',
    '    case "$line" in',
    '      \'\'|\'#\'*) continue ;;',
    '    esac',
    `    key=\${line%%=*}`,
    '    if [ "$key" = "$line" ]; then',
    '      continue',
    '    fi',
    `    value=\${line#*=}`,
    '    case "$key" in',
    '      \'\'|[!A-Z_]*|*[!A-Z0-9_]*) continue ;;',
    '    esac',
    '    export "$key=$value"',
    '  done < "$ENV_FILE"',
    'fi',
    ...(options.fromSource ? [`export ${FROM_SOURCE}=1`] : []),
    `exec ${quoteShellSingle(nodeRes.value)} ${quoteShellSingle(pulldRes.value)} start --sandbox seatbelt --profile ${quoteShellSingle(profileRes.value)}${relayArg}`,
    '',
  ].join('\n'))
}

export interface RenderLaunchdPlistOptions {
  label?: string
  launcherScriptPath: string
  homeDir: string
  logDir?: string
  pathEnv?: string
}

/**
 * Renders a valid macOS launchd plist XML for `dev.pulld.daemon`.
 * Runs the `0o700` launcher script so no secrets ever appear in plist XML.
 */
export function renderLaunchdPlist(options: RenderLaunchdPlistOptions): Result<string, TaskFailure> {
  const label = (options.label ?? SERVICE_LAUNCHD_LABEL).trim()
  if (!/^[a-z0-9][a-z0-9.-]{0,127}$/i.test(label))
    return err({ _tag: 'Configuration', message: `Invalid launchd label "${label}".` })

  const launcherRes = validateSafeServicePath(options.launcherScriptPath, 'launcher script path')
  if (launcherRes._tag === 'Err')
    return launcherRes
  const homeRes = validateSafeServicePath(options.homeDir, 'HOME path')
  if (homeRes._tag === 'Err')
    return homeRes
  const logDirRes = validateSafeServicePath(options.logDir ?? `${homeRes.value}/Library/Logs/pulld`, 'log directory')
  if (logDirRes._tag === 'Err')
    return logDirRes
  const pathEnvRes = validateSafeEnvPathVar(options.pathEnv ?? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin')
  if (pathEnvRes._tag === 'Err')
    return pathEnvRes

  const stdoutPath = `${logDirRes.value}/daemon.out.log`
  const stderrPath = `${logDirRes.value}/daemon.err.log`

  return ok(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>${escapeXml(launcherRes.value)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ExitTimeOut</key>
  <integer>${SERVICE_STOP_TIMEOUT_SEC}</integer>
  <key>StandardOutPath</key>
  <string>${escapeXml(stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(stderrPath)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${escapeXml(homeRes.value)}</string>
    <key>PATH</key>
    <string>${escapeXml(pathEnvRes.value)}</string>
  </dict>
</dict>
</plist>
`)
}

export interface RenderLaunchdCatchupPlistOptions {
  label?: string
  nodeBin: string
  pulldBin: string
  homeDir: string
  logDir?: string
  pathEnv?: string
  hour?: number
  minute?: number
  fromSource?: boolean
}

/**
 * Renders a macOS launchd StartCalendarInterval plist for safe laptop wake catch-up (`pulld monitors run`).
 */
export function renderLaunchdCatchupPlist(options: RenderLaunchdCatchupPlistOptions): Result<string, TaskFailure> {
  const label = (options.label ?? SERVICE_LAUNCHD_CATCHUP_LABEL).trim()
  if (!/^[a-z0-9][a-z0-9.-]{0,127}$/i.test(label))
    return err({ _tag: 'Configuration', message: `Invalid launchd catch-up label "${label}".` })

  const nodeRes = validateSafeServicePath(options.nodeBin, 'node binary path')
  if (nodeRes._tag === 'Err')
    return nodeRes
  const pulldRes = validateSafeServicePath(options.pulldBin, 'pulld binary path')
  if (pulldRes._tag === 'Err')
    return pulldRes
  const homeRes = validateSafeServicePath(options.homeDir, 'HOME path')
  if (homeRes._tag === 'Err')
    return homeRes
  const logDirRes = validateSafeServicePath(options.logDir ?? `${homeRes.value}/Library/Logs/pulld`, 'log directory')
  if (logDirRes._tag === 'Err')
    return logDirRes
  const pathEnvRes = validateSafeEnvPathVar(options.pathEnv ?? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin')
  if (pathEnvRes._tag === 'Err')
    return pathEnvRes

  const hour = options.hour ?? 9
  const minute = options.minute ?? 15
  if (!Number.isInteger(hour) || hour < 0 || hour > 23)
    return err({ _tag: 'Configuration', message: 'Catch-up hour must be an integer between 0 and 23.' })
  if (!Number.isInteger(minute) || minute < 0 || minute > 59)
    return err({ _tag: 'Configuration', message: 'Catch-up minute must be an integer between 0 and 59.' })

  const stdoutPath = `${logDirRes.value}/monitors-catchup.out.log`
  const stderrPath = `${logDirRes.value}/monitors-catchup.err.log`

  return ok(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(nodeRes.value)}</string>
    <string>${escapeXml(pulldRes.value)}</string>
    <string>monitors</string>
    <string>run</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>${hour}</integer>
    <key>Minute</key>
    <integer>${minute}</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(stderrPath)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${escapeXml(homeRes.value)}</string>
    <key>PATH</key>
    <string>${escapeXml(pathEnvRes.value)}</string>${options.fromSource ? `\n    <key>${FROM_SOURCE}</key>\n    <string>1</string>` : ''}
  </dict>
</dict>
</plist>
`)
}

export interface RenderSystemdServiceOptions {
  homeDir: string
  nodeBin: string
  pulldBin: string
  profilePath: string
  envFilePath?: string
  stateDir?: string
  relayUrl?: string
  useBwrap?: boolean
  bwrapBin?: string
  cliDirs?: readonly string[]
  pathEnv?: string
  mode?: ServiceMode
  fromSource?: boolean
}

/**
 * Renders a Linux systemd `--user` unit for `pulld-daemon.service`.
 * Uses `EnvironmentFile=%h/.config/pulld/daemon.env` and runs `pulld start --sandbox bwrap`
 * directly under `systemd --user` (without an outer `bwrap`, `PULLD_OUTER_SANDBOX=1`, or
 * `NoNewPrivileges=yes`) so Pulld creates a fresh isolated per-job `bwrap` namespace per job.
 */
export function renderSystemdService(options: RenderSystemdServiceOptions): Result<string, TaskFailure> {
  const homeRes = validateSafeServicePath(options.homeDir, 'HOME path')
  if (homeRes._tag === 'Err')
    return homeRes
  const nodeRes = validateSafeServicePath(options.nodeBin, 'node binary path')
  if (nodeRes._tag === 'Err')
    return nodeRes
  const pulldRes = validateSafeServicePath(options.pulldBin, 'pulld binary path')
  if (pulldRes._tag === 'Err')
    return pulldRes
  const profileRes = validateSafeServicePath(options.profilePath, 'profile path')
  if (profileRes._tag === 'Err')
    return profileRes

  const defaultEnvPath = `${homeRes.value}/.config/pulld/daemon.env`
  const envFileRes = validateSafeServicePath(options.envFilePath ?? defaultEnvPath, 'daemon.env path')
  if (envFileRes._tag === 'Err')
    return envFileRes
  const envFileDirective = envFileRes.value === defaultEnvPath
    ? '%h/.config/pulld/daemon.env'
    : envFileRes.value

  const stateDirRes = validateSafeServicePath(options.stateDir ?? `${homeRes.value}/.local/state/pulld`, 'state directory')
  if (stateDirRes._tag === 'Err')
    return stateDirRes
  if (isForbiddenServiceMount(stateDirRes.value, homeRes.value))
    return err({ _tag: 'Authorization', message: `Refusing to bind forbidden state directory "${stateDirRes.value}".` })

  for (const rawCliDir of options.cliDirs ?? []) {
    const cliDirRes = validateSafeServicePath(rawCliDir, 'CLI directory')
    if (cliDirRes._tag === 'Err')
      return cliDirRes
    if (isForbiddenServiceMount(cliDirRes.value, homeRes.value)) {
      return err({
        _tag: 'Authorization',
        message: `Refusing forbidden host credential path "${cliDirRes.value}" in daemon service configuration.`,
      })
    }
  }

  const pathEnvRes = validateSafeEnvPathVar(options.pathEnv ?? '/usr/local/bin:/usr/bin:/bin')
  if (pathEnvRes._tag === 'Err')
    return pathEnvRes

  let validatedRelayUrl: string | undefined
  if (options.relayUrl !== undefined) {
    const relayRes = validateServiceRelayUrl(options.relayUrl)
    if (relayRes._tag === 'Err')
      return relayRes
    validatedRelayUrl = relayRes.value
  }

  const useBwrap = options.useBwrap !== false
  const daemonArgs: string[] = [
    nodeRes.value,
    pulldRes.value,
    'start',
    '--sandbox',
    useBwrap ? 'bwrap' : 'auto',
    '--profile',
    profileRes.value,
    ...(validatedRelayUrl ? ['--relay', validatedRelayUrl] : []),
  ]

  const execStartLine = daemonArgs.map(quoteSystemdArg).join(' ')
  const modeLabel = options.mode === 'server' ? 'server' : 'laptop'

  const serviceLines = [
    '[Unit]',
    `${SYSTEMD_DESCRIPTION}${modeLabel})`,
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `EnvironmentFile=${envFileDirective}`,
    `Environment=${quoteSystemdEnvAssignment('PATH', pathEnvRes.value)}`,
    ...(options.fromSource ? [`Environment=${quoteSystemdEnvAssignment(FROM_SOURCE, '1')}`] : []),
    `ExecStart=${execStartLine}`,
    'KillSignal=SIGTERM',
    // Only the daemon gets the signal. Otherwise systemd also stops the agent program, and the job that runs fails.
    'KillMode=mixed',
    `TimeoutStopSec=${SERVICE_STOP_TIMEOUT_SEC}`,
    'Restart=always',
    'RestartSec=5',
    // No PrivateTmp: in a user unit it makes a user namespace, and Ubuntu 24.04 and later then block each sandbox that
    // we start. It gave no private /tmp there. Our folders in /tmp are closed, and each job has its own /tmp.
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ]

  return ok(serviceLines.join('\n'))
}

export interface RenderSystemdCatchupOptions {
  fromSource?: boolean
  nodeBin: string
  pulldBin: string
  onCalendar?: string
}

export function renderSystemdCatchupService(options: RenderSystemdCatchupOptions): Result<string, TaskFailure> {
  const nodeRes = validateSafeServicePath(options.nodeBin, 'node binary path')
  if (nodeRes._tag === 'Err')
    return nodeRes
  const pulldRes = validateSafeServicePath(options.pulldBin, 'pulld binary path')
  if (pulldRes._tag === 'Err')
    return pulldRes

  const execStart = [nodeRes.value, pulldRes.value, 'monitors', 'run'].map(quoteSystemdArg).join(' ')
  return ok([
    '[Unit]',
    SYSTEMD_CATCHUP_DESCRIPTION,
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=oneshot',
    ...(options.fromSource ? [`Environment=${quoteSystemdEnvAssignment(FROM_SOURCE, '1')}`] : []),
    `ExecStart=${execStart}`,
    'NoNewPrivileges=yes',
    'PrivateTmp=yes',
    '',
  ].join('\n'))
}

export function renderSystemdCatchupTimer(options: { onCalendar?: string } = {}): Result<string, TaskFailure> {
  const calendar = (options.onCalendar ?? 'daily').trim()
  // eslint-disable-next-line no-control-regex
  if (calendar.length === 0 || /[\u0000-\u001F\u007F"'`$\\;<>&|%]/.test(calendar))
    return err({ _tag: 'Configuration', message: 'Invalid systemd OnCalendar schedule.' })

  return ok([
    '[Unit]',
    'Description=Pulld scheduled monitors wake catch-up timer',
    '',
    '[Timer]',
    `OnCalendar=${calendar}`,
    'Persistent=true',
    'RandomizedDelaySec=5m',
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n'))
}

export interface ServiceCommonOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  homeDir?: string
  fs?: ServiceFs
  exec?: ServiceExecFn
  uid?: number
  wait?: (ms: number) => Promise<unknown>
}

export interface InstallDaemonServiceOptions extends ServiceCommonOptions {
  relayUrl?: string
  tokenFile?: string
  mode?: ServiceMode
  withCatchup?: boolean
  dryRun?: boolean
  force?: boolean
  nodeBin?: string
  pulldBin?: string
  profilePath?: string
  /** The person runs the service from their own clone of Pulldemon. */
  fromSource?: boolean
  /** Where the person stands. */
  cwd?: string
  /** The path that the person started. */
  startedFrom?: string
  bwrapBin?: string
  useBwrap?: boolean
  cliDirs?: readonly string[]
}

export interface PlannedServiceFile {
  path: string
  mode: number
  content: string
}

export interface ServiceInstallResult {
  action: 'installed' | 'dry_run'
  outcome?: ServiceOutcome
  platform: NodeJS.Platform
  manager: ServiceManagerKind
  mode: ServiceMode
  unitPath: string
  daemonEnvPath: string
  sandbox: 'seatbelt' | 'bwrap' | 'systemd'
  withCatchup: boolean
  fromSource: boolean
  plannedFiles: PlannedServiceFile[]
  writtenFiles: string[]
  commands: string[]
}

export interface ServiceUninstallResult {
  action: 'uninstalled' | 'dry_run'
  outcome?: ServiceOutcome
  platform: NodeJS.Platform
  manager: ServiceManagerKind
  removedFiles: string[]
  commands: string[]
}

export interface ServiceStatusResult {
  platform: NodeJS.Platform
  manager: ServiceManagerKind
  installed: boolean
  active: boolean
  unitPath: string
  catchupInstalled: boolean
  detail: string
  /** Why the service cannot stay as it is, and what to do. */
  problem?: string
}

export interface ServiceRestartResult {
  action: 'restarted' | 'dry_run'
  outcome?: ServiceOutcome
  platform: NodeJS.Platform
  manager: ServiceManagerKind
  commands: string[]
  problem?: string
}

export interface ServiceLogsResult {
  platform: NodeJS.Platform
  manager: ServiceManagerKind
  lines: number
  output: string
}

function resolveServiceManager(platform: NodeJS.Platform): Result<ServiceManagerKind, TaskFailure> {
  if (platform === 'darwin')
    return ok('launchd')
  if (platform === 'linux')
    return ok('systemd')
  return err({
    _tag: 'Configuration',
    message: `Unsupported platform "${platform}" for pulld service. Supported platforms are macOS (launchd) and Linux (systemd --user).`,
  })
}

export function resolveUserUid(uidOverride?: number): number {
  if (uidOverride !== undefined)
    return uidOverride
  if (typeof process.getuid === 'function')
    return process.getuid()
  return 1000
}

async function detectBwrapPath(exec: ServiceExecFn, fs: ServiceFs): Promise<string | undefined> {
  for (const candidate of ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap']) {
    if (fs.exists(candidate))
      return candidate
  }
  const probe = await Promise.resolve().then(() => exec('which', ['bwrap'])).then(ok, () => err<TaskFailure>({ _tag: 'Transient', message: 'which failed' }))
  if (probe._tag === 'Ok' && probe.value.exitCode === 0) {
    const resolved = probe.value.stdout.trim().split('\n')[0]?.trim()
    if (resolved && isAbsolute(resolved))
      return resolved
  }
  return undefined
}

/** The services that `service install` writes. A person can use our name for their own file, so `mark` is in ours alone. */
function describeOwnServices(platform: NodeJS.Platform, paths: ReturnType<typeof resolveDefaultPaths>): { name: string, file: string, mark: string }[] {
  return platform === 'darwin'
    ? [
        { name: SERVICE_LAUNCHD_LABEL, file: paths.launchdLauncherPath, mark: ' start --sandbox seatbelt ' },
        { name: SERVICE_LAUNCHD_CATCHUP_LABEL, file: paths.launchdCatchupPlistPath, mark: '<string>monitors</string>' },
      ]
    : [
        { name: SERVICE_SYSTEMD_UNIT, file: paths.systemdServicePath, mark: SYSTEMD_DESCRIPTION },
        { name: SERVICE_SYSTEMD_CATCHUP_SERVICE, file: paths.systemdCatchupServicePath, mark: SYSTEMD_CATCHUP_DESCRIPTION },
      ]
}

/** Reads the file of a service. Empty when it does not exist, or when a person wrote it. */
async function readOwnService({ file, mark }: { file: string, mark: string }, fs: ServiceFs): Promise<string> {
  const text = fs.exists(file) ? await fs.readFile(file).catch(() => '') : ''
  return text.includes(mark) ? text : ''
}

/**
 * True when our background service started this process, and not a person. On Linux, systemd names the
 * group of the process after the unit. On a Mac, launchd puts the label in the environment.
 */
async function isServiceProcess(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, paths: ReturnType<typeof resolveDefaultPaths>, fs: ServiceFs): Promise<boolean> {
  const names = platform === 'darwin'
    ? [env.XPC_SERVICE_NAME]
    : (await fs.readFile('/proc/self/cgroup').catch(() => '')).split(/[/\n]/)
  const service = describeOwnServices(platform, paths).find(({ name }) => names.includes(name))
  return service !== undefined && await readOwnService(service, fs) !== ''
}

interface InstallChoices {
  force?: boolean
  relayUrl?: string
  tokenFile?: string
  mode?: ServiceMode
  withCatchup?: boolean
}

/** The options that give this service again. Every option stays, so nothing gets lost on the way. */
function installOptions({ force, relayUrl, tokenFile, mode, withCatchup }: InstallChoices): string {
  const quote = (value: string): string => /^[\w./:@=+-]+$/.test(value) ? value : quoteShellSingle(value)
  return [
    '',
    force && '--force',
    relayUrl && `--relay ${quote(relayUrl)}`,
    tokenFile && `--token-file ${quote(tokenFile)}`,
    mode === 'server' && '--mode server',
    withCatchup && '--with-catchup',
  ].filter(option => option !== undefined && option !== false && option !== null).join(' ')
}

const installCommand = (choices: InstallChoices): string => `pulldemon service install${installOptions(choices)}`

/** The options of the service that is installed now. Empty without a service of ours, because `--force` would replace a person's own file. */
async function readInstalledChoices(platform: NodeJS.Platform, paths: ReturnType<typeof resolveDefaultPaths>, fs: ServiceFs): Promise<InstallChoices> {
  const [service = '', catchup = ''] = await Promise.all(describeOwnServices(platform, paths).map(own => readOwnService(own, fs)))
  const relayUrl = /^(?:ExecStart=|exec ).* --relay ["']?([^\s"']+)/m.exec(service)?.[1]
  return {
    ...(service || catchup ? { force: true } : {}),
    ...(relayUrl ? { relayUrl } : {}),
    ...(service.includes(`${SYSTEMD_DESCRIPTION}server)`) ? { mode: 'server' } : {}),
    ...(catchup ? { withCatchup: true } : {}),
  }
}

/**
 * An older version could install the service from a project. Such a service stops here, and says what to do.
 * A temporary copy still works, and our own guide led people there, so it only gets a warning. The same goes
 * for the tools of a project.
 */
export async function checkServiceCopy(options: ServiceCommonOptions & { pulldBin?: string, nodeBin?: string }): Promise<Result<{ warning?: string }, TaskFailure>> {
  const { platform = process.platform, env = process.env, fs = createDefaultServiceFs() } = options
  const paths = resolveDefaultPaths(env, options.homeDir)
  if (!await isServiceProcess(platform, env, paths, fs))
    return ok({})
  const found = findCopyProblem({
    program: options.pulldBin ?? resolveDefaultPulldBin(),
    node: options.nodeBin ?? process.execPath,
    env,
    command: installCommand(await readInstalledChoices(platform, paths, fs)),
    fromSource: env[FROM_SOURCE] === '1',
  })
  if (found?.kind === 'project')
    return err({ _tag: 'Configuration', message: explainCopyProblem(found) })
  return ok(found ? { warning: explainCopyProblem(found) } : {})
}

/** The two files that a service file starts: Node.js and Pulldemon. */
function readStartedFiles(text: string): (string | undefined)[] {
  const plist = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>\s*<string>([^<]*)<\/string>/.exec(text)
  if (plist)
    return plist.slice(1)
  const line = /^(?:ExecStart=|exec )(.*? (?:start|monitors)) /m.exec(text)?.[1] ?? ''
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(([, ...quoted]) => quoted.find(part => part !== undefined))
}

/** Looks at the services that are installed now, for a person who asks about them. The worst problem comes first. */
export async function findServiceProblem(options: ServiceCommonOptions & { cwd?: string, pulldBin?: string } = {}): Promise<ServiceFileProblem | undefined> {
  const { platform = process.platform, env = process.env, fs = createDefaultServiceFs() } = options
  const paths = resolveDefaultPaths(env, options.homeDir)
  const choices = await readInstalledChoices(platform, paths, fs)
  const texts = await Promise.all(describeOwnServices(platform, paths).map(own => readOwnService(own, fs)))
  const problems = texts.flatMap((text) => {
    const [node, program] = readStartedFiles(text)
    if (node === undefined || program === undefined)
      return []
    return findServiceFileProblem({
      program,
      node,
      env,
      command: installCommand(choices),
      repair: describeOwnCommands(options.pulldBin ?? resolveDefaultPulldBin(), env).installService(installOptions(choices)),
      exists: fs.exists,
      fromSource: text.includes(`${FROM_SOURCE}=1`) || text.includes(`<key>${FROM_SOURCE}</key>`),
      ...(options.cwd ? { cwd: options.cwd } : {}),
    }) ?? []
  })
  return problems.find(({ kind }) => kind === 'project' || kind === 'gone') ?? problems[0]
}

/** The command that installs this service again. Nothing when our service did not start this process. */
export async function findReinstallCommand(options: ServiceCommonOptions = {}): Promise<string | undefined> {
  const { platform = process.platform, env = process.env, fs = createDefaultServiceFs() } = options
  const paths = resolveDefaultPaths(env, options.homeDir)
  return await isServiceProcess(platform, env, paths, fs) ? installCommand(await readInstalledChoices(platform, paths, fs)) : undefined
}

/**
 * Says what to do when an older version wrote our service file with PrivateTmp=yes. No sandbox can start in such a
 * service. The next step replaces the file, so this looks only at a file that we wrote.
 */
export async function explainOldServiceFile(options: ServiceCommonOptions = {}): Promise<string | undefined> {
  const { platform = process.platform, env = process.env, fs = createDefaultServiceFs() } = options
  const paths = resolveDefaultPaths(env, options.homeDir)
  if (platform !== 'linux' || !await isServiceProcess(platform, env, paths, fs))
    return undefined
  const [daemon] = describeOwnServices(platform, paths)
  return /^PrivateTmp=yes$/m.test(await readOwnService(daemon!, fs))
    ? `An older Pulldemon wrote PrivateTmp=yes into the service file, and then no sandbox can start in this service.\n\nRun this:\n  ${installCommand(await readInstalledChoices(platform, paths, fs))}`
    : undefined
}

/** "Installed" alone would be wrong for a service that ended a moment later. */
async function explainDown(exec: ServiceExecFn): Promise<Result<never, TaskFailure>> {
  const words = await readLastWords(exec, SERVICE_SYSTEMD_UNIT)
  const said = words.length > 0 ? ` Its last words were:\n\n${words.map(line => `  ${line}`).join('\n')}` : ''
  return err({ _tag: 'Permanent', message: `The service did not stay up.${said}\n\nSee the whole log:\n  pulldemon service logs` })
}

export function describeOutcome(outcome: ServiceOutcome | undefined): string[] {
  return outcome === 'running' ? ['The service is running.'] : outcome === 'finishes_job' ? [FINISHES_JOB] : []
}

export async function installDaemonService(options: InstallDaemonServiceOptions = {}): Promise<Result<ServiceInstallResult, TaskFailure>> {
  const platform = options.platform ?? process.platform
  const managerRes = resolveServiceManager(platform)
  if (managerRes._tag === 'Err')
    return managerRes
  const manager = managerRes.value

  const env = options.env ?? process.env
  const fs = options.fs ?? createDefaultServiceFs()
  const exec = options.exec ?? defaultServiceExec
  const mode: ServiceMode = options.mode ?? 'laptop'
  const withCatchup = options.withCatchup === true
  const dryRun = options.dryRun === true
  const force = options.force === true

  let validatedRelayUrl: string | undefined
  if (options.relayUrl !== undefined) {
    const relayRes = validateServiceRelayUrl(options.relayUrl)
    if (relayRes._tag === 'Err')
      return relayRes
    validatedRelayUrl = relayRes.value
  }

  let tokenFilePath: string | undefined
  if (options.tokenFile !== undefined) {
    const tokenPathRes = validateSafeServicePath(resolve(options.tokenFile), '--token-file')
    if (tokenPathRes._tag === 'Err')
      return tokenPathRes
    tokenFilePath = tokenPathRes.value
  }

  const paths = resolveDefaultPaths(env, options.homeDir)
  const profilePath = options.profilePath ? resolve(options.profilePath) : paths.profilePath
  const ownFiles = { program: options.pulldBin ?? resolveDefaultPulldBin(), node: options.nodeBin ?? process.execPath }
  const installedChoices = await readInstalledChoices(platform, paths, fs)
  const copy = {
    ...ownFiles,
    ...(options.startedFrom ? { startedFrom: options.startedFrom } : {}),
    env,
    command: installCommand({
      ...installedChoices,
      ...(force ? { force } : {}),
      ...(validatedRelayUrl ? { relayUrl: validatedRelayUrl } : {}),
      ...(tokenFilePath ? { tokenFile: tokenFilePath } : {}),
      ...(options.mode === 'server' ? { mode } : {}),
      ...(withCatchup ? { withCatchup } : {}),
    }),
    ...(options.cwd ? { cwd: options.cwd } : {}),
  }
  const fromSource = options.fromSource === true
  const copyRes = checkInstalledCopy({ ...copy, fromSource })
  if (copyRes._tag === 'Err')
    return copyRes
  // An installed copy would install itself, and not the clone that the person means.
  if (fromSource && findCopyProblem(copy) === undefined)
    return err({ _tag: 'Configuration', message: explainFromSource(copy.command) })
  const { program: pulldBin, node: nodeBin } = chooseServiceFiles(copy)
  const uid = resolveUserUid(options.uid)

  const plannedFiles: PlannedServiceFile[] = []
  const commandsToRun: Array<{ command: string, args: string[], ignoreFailure?: boolean }> = []
  let sandboxKind: 'seatbelt' | 'bwrap' | 'systemd'
  let unitPath: string

  if (manager === 'launchd') {
    sandboxKind = 'seatbelt'
    unitPath = paths.launchdPlistPath
    const launcherRes = renderLaunchdLauncherScript({
      nodeBin,
      pulldBin,
      fromSource,
      profilePath,
      envFilePath: paths.daemonEnvPath,
      ...(validatedRelayUrl ? { relayUrl: validatedRelayUrl } : {}),
    })
    if (launcherRes._tag === 'Err')
      return launcherRes

    const plistRes = renderLaunchdPlist({
      launcherScriptPath: paths.launchdLauncherPath,
      homeDir: paths.homeDir,
      logDir: paths.launchdLogsDir,
      ...(env.PATH ? { pathEnv: env.PATH } : {}),
    })
    if (plistRes._tag === 'Err')
      return plistRes

    plannedFiles.push(
      { path: paths.launchdLauncherPath, mode: 0o700, content: launcherRes.value },
      { path: paths.launchdPlistPath, mode: 0o644, content: plistRes.value },
    )
    commandsToRun.push(
      { command: 'launchctl', args: ['bootout', `gui/${uid}`, paths.launchdPlistPath], ignoreFailure: true },
      { command: 'launchctl', args: ['bootstrap', `gui/${uid}`, paths.launchdPlistPath] },
    )

    if (withCatchup) {
      const catchupRes = renderLaunchdCatchupPlist({
        nodeBin,
        pulldBin,
        fromSource,
        homeDir: paths.homeDir,
        logDir: paths.launchdLogsDir,
        ...(env.PATH ? { pathEnv: env.PATH } : {}),
      })
      if (catchupRes._tag === 'Err')
        return catchupRes
      plannedFiles.push({ path: paths.launchdCatchupPlistPath, mode: 0o644, content: catchupRes.value })
      commandsToRun.push(
        { command: 'launchctl', args: ['bootout', `gui/${uid}`, paths.launchdCatchupPlistPath], ignoreFailure: true },
        { command: 'launchctl', args: ['bootstrap', `gui/${uid}`, paths.launchdCatchupPlistPath] },
      )
    }
  }
  else {
    unitPath = paths.systemdServicePath
    const detectedBwrap = options.bwrapBin ?? (options.useBwrap === false ? undefined : await detectBwrapPath(exec, fs))
    const useBwrap = options.useBwrap !== undefined ? options.useBwrap : Boolean(detectedBwrap)
    sandboxKind = useBwrap ? 'bwrap' : 'systemd'
    const cliDirs = options.cliDirs ?? detectHostCliDirs(paths.homeDir, fs)

    const unitRes = renderSystemdService({
      homeDir: paths.homeDir,
      nodeBin,
      pulldBin,
      fromSource,
      profilePath,
      envFilePath: paths.daemonEnvPath,
      stateDir: paths.stateDir,
      ...(validatedRelayUrl ? { relayUrl: validatedRelayUrl } : {}),
      useBwrap,
      ...(detectedBwrap ? { bwrapBin: detectedBwrap } : {}),
      cliDirs,
      ...(env.PATH ? { pathEnv: env.PATH } : {}),
      mode,
    })
    if (unitRes._tag === 'Err')
      return unitRes

    plannedFiles.push({ path: paths.systemdServicePath, mode: 0o644, content: unitRes.value })
    commandsToRun.push(
      { command: 'systemctl', args: ['--user', 'daemon-reload'] },
      // systemd refuses more than five starts in ten seconds. Without this, it can refuse a service that is right now.
      ...(force ? [{ command: 'systemctl', args: ['--user', 'reset-failed', SERVICE_SYSTEMD_UNIT], ignoreFailure: true }] : []),
      // Do not block: systemctl waits for a job that runs, for longer than we wait for a command.
      { command: 'systemctl', args: ['--user', 'enable', '--now', '--no-block', SERVICE_SYSTEMD_UNIT] },
    )
    if (force) {
      commandsToRun.push(
        { command: 'systemctl', args: ['--user', 'restart', '--no-block', SERVICE_SYSTEMD_UNIT] },
      )
    }

    if (withCatchup) {
      const catchupServiceRes = renderSystemdCatchupService({ nodeBin, pulldBin, fromSource })
      if (catchupServiceRes._tag === 'Err')
        return catchupServiceRes
      const catchupTimerRes = renderSystemdCatchupTimer()
      if (catchupTimerRes._tag === 'Err')
        return catchupTimerRes
      plannedFiles.push(
        { path: paths.systemdCatchupServicePath, mode: 0o644, content: catchupServiceRes.value },
        { path: paths.systemdCatchupTimerPath, mode: 0o644, content: catchupTimerRes.value },
      )
      commandsToRun.push(
        { command: 'systemctl', args: ['--user', 'enable', '--now', SERVICE_SYSTEMD_CATCHUP_TIMER] },
      )
    }
  }

  const formattedCommands = commandsToRun.map(entry => `${entry.command} ${entry.args.join(' ')}`)

  if (dryRun) {
    return ok({
      action: 'dry_run',
      platform,
      manager,
      mode,
      unitPath,
      daemonEnvPath: paths.daemonEnvPath,
      sandbox: sandboxKind,
      withCatchup,
      fromSource,
      plannedFiles,
      writtenFiles: [],
      commands: formattedCommands,
    })
  }

  if (!force && fs.exists(unitPath)) {
    return err({
      _tag: 'Configuration',
      message: `Service unit already exists at ${unitPath}. Pass --force to overwrite.`,
    })
  }

  const envEntries: Record<string, string> = {}
  if (validatedRelayUrl)
    envEntries.PULLD_RELAY_URL = validatedRelayUrl

  let tokenSecretForScrub = ''
  if (tokenFilePath) {
    const rawTokenRes = await fs.readFile(tokenFilePath).then(ok, () => err<TaskFailure>({
      _tag: 'Configuration',
      message: `Cannot read --token-file: ${tokenFilePath}.`,
    }))
    if (rawTokenRes._tag === 'Err')
      return rawTokenRes
    const parsedToken = parseTokenFromTokenFile(rawTokenRes.value)
    if (parsedToken._tag === 'Err')
      return parsedToken
    envEntries.PULLD_DAEMON_TOKEN = parsedToken.value
    tokenSecretForScrub = parsedToken.value
  }

  if (Object.keys(envEntries).length > 0 || !fs.exists(paths.daemonEnvPath)) {
    const envWriteRes = await upsertDaemonEnvFile({
      envFilePath: paths.daemonEnvPath,
      entries: envEntries,
      fs,
      overwriteKeys: true,
    })
    if (envWriteRes._tag === 'Err')
      return envWriteRes
  }

  await fs.mkdir(paths.stateDir, { recursive: true, mode: 0o700 })
  if (manager === 'launchd')
    await fs.mkdir(paths.launchdLogsDir, { recursive: true, mode: 0o700 })

  const writtenFiles: string[] = []
  for (const file of plannedFiles) {
    await fs.mkdir(dirname(file.path), { recursive: true })
    await fs.writeFile(file.path, file.content, { mode: file.mode })
    await fs.chmod(file.path, file.mode)
    writtenFiles.push(file.path)
  }

  const before = manager === 'systemd' ? (await readUnit(exec, SERVICE_SYSTEMD_UNIT))?.pid ?? 0 : 0
  for (const cmd of commandsToRun) {
    const res = await Promise.resolve().then(() => exec(cmd.command, cmd.args)).then(ok, (error: unknown) => err<TaskFailure>({
      _tag: 'Transient',
      message: `Failed to execute ${cmd.command}: ${error instanceof Error ? error.message : String(error)}`,
    }))
    if (res._tag === 'Err')
      return res
    if (res.value.exitCode !== 0 && !cmd.ignoreFailure) {
      const rawDetail = (res.value.stderr || res.value.stdout).trim() || `exit code ${res.value.exitCode}`
      const safeDetail = tokenSecretForScrub ? rawDetail.replaceAll(tokenSecretForScrub, '[REDACTED]') : rawDetail
      return err({
        _tag: 'Permanent',
        message: `${cmd.command} ${cmd.args.join(' ')} failed: ${safeDetail}`,
      })
    }
  }

  const outcome = manager === 'systemd' ? await watchUnit(exec, SERVICE_SYSTEMD_UNIT, force ? before : 0, options.wait) : 'unknown'
  if (outcome === 'down')
    return explainDown(exec)

  return ok({
    action: 'installed',
    outcome,
    platform,
    manager,
    mode,
    unitPath,
    daemonEnvPath: paths.daemonEnvPath,
    sandbox: sandboxKind,
    withCatchup,
    fromSource,
    plannedFiles,
    writtenFiles,
    commands: formattedCommands,
  })
}

export async function uninstallDaemonService(
  options: ServiceCommonOptions & { dryRun?: boolean } = {},
): Promise<Result<ServiceUninstallResult, TaskFailure>> {
  const platform = options.platform ?? process.platform
  const managerRes = resolveServiceManager(platform)
  if (managerRes._tag === 'Err')
    return managerRes
  const manager = managerRes.value

  const env = options.env ?? process.env
  const fs = options.fs ?? createDefaultServiceFs()
  const exec = options.exec ?? defaultServiceExec
  const paths = resolveDefaultPaths(env, options.homeDir)
  const uid = resolveUserUid(options.uid)
  const dryRun = options.dryRun === true

  const candidateFiles = manager === 'launchd'
    ? [paths.launchdPlistPath, paths.launchdLauncherPath, paths.launchdCatchupPlistPath]
    : [paths.systemdServicePath, paths.systemdCatchupServicePath, paths.systemdCatchupTimerPath]

  const preRemoveCommands: Array<{ command: string, args: string[], ignoreFailure?: boolean }> = manager === 'launchd'
    ? [
        { command: 'launchctl', args: ['bootout', `gui/${uid}`, paths.launchdPlistPath], ignoreFailure: true },
        { command: 'launchctl', args: ['bootout', `gui/${uid}`, paths.launchdCatchupPlistPath], ignoreFailure: true },
      ]
    : [
        { command: 'systemctl', args: ['--user', 'disable', '--now', '--no-block', SERVICE_SYSTEMD_UNIT], ignoreFailure: true },
        { command: 'systemctl', args: ['--user', 'disable', '--now', SERVICE_SYSTEMD_CATCHUP_TIMER], ignoreFailure: true },
      ]

  const postRemoveCommands: Array<{ command: string, args: string[], ignoreFailure?: boolean }> = manager === 'systemd'
    ? [{ command: 'systemctl', args: ['--user', 'daemon-reload'], ignoreFailure: true }]
    : []

  const format = (commands: typeof preRemoveCommands) => commands.map(c => `${c.command} ${c.args.join(' ')}`)
  const existingFiles = candidateFiles.filter(f => fs.exists(f))

  if (dryRun) {
    return ok({
      action: 'dry_run',
      platform,
      manager,
      removedFiles: existingFiles,
      commands: format([...preRemoveCommands, ...postRemoveCommands]),
    })
  }

  for (const cmd of preRemoveCommands)
    await Promise.resolve().then(() => exec(cmd.command, cmd.args)).catch(() => null)

  const removedFiles: string[] = []
  for (const filePath of existingFiles) {
    await fs.rm(filePath, { force: true })
    removedFiles.push(filePath)
  }

  const outcome = manager === 'systemd' ? await watchUnit(exec, SERVICE_SYSTEMD_UNIT, 0, options.wait) : 'unknown'
  // Reload systemd only after the removed unit/timer files are deleted from disk. During a job, leave it out: without
  // the file, systemd forgets how long the job may take. It drops the unit by itself when the job is done.
  const lastCommands = outcome === 'finishes_job' ? [] : postRemoveCommands
  for (const cmd of lastCommands)
    await Promise.resolve().then(() => exec(cmd.command, cmd.args)).catch(() => null)

  return ok({
    action: 'uninstalled',
    ...(outcome === 'finishes_job' ? { outcome } : {}),
    platform,
    manager,
    removedFiles,
    commands: format([...preRemoveCommands, ...lastCommands]),
  })
}

export async function getDaemonServiceStatus(options: ServiceCommonOptions & { cwd?: string, pulldBin?: string } = {}): Promise<Result<ServiceStatusResult, TaskFailure>> {
  const platform = options.platform ?? process.platform
  const managerRes = resolveServiceManager(platform)
  if (managerRes._tag === 'Err')
    return managerRes
  const manager = managerRes.value

  const env = options.env ?? process.env
  const fs = options.fs ?? createDefaultServiceFs()
  const exec = options.exec ?? defaultServiceExec
  const paths = resolveDefaultPaths(env, options.homeDir)
  const uid = resolveUserUid(options.uid)

  const unitPath = manager === 'launchd' ? paths.launchdPlistPath : paths.systemdServicePath
  const catchupPath = manager === 'launchd' ? paths.launchdCatchupPlistPath : paths.systemdCatchupTimerPath
  const installed = fs.exists(unitPath)
  const catchupInstalled = fs.exists(catchupPath)
  const found = await findServiceProblem(options)
  const problem = found ? { problem: `${found.detail}\n\n${found.remedy}` } : {}

  if (manager === 'launchd') {
    const res = await Promise.resolve().then(() => exec('launchctl', ['print', `gui/${uid}/${SERVICE_LAUNCHD_LABEL}`])).then(ok, (error: unknown) => err<TaskFailure>({
      _tag: 'Transient',
      message: `Failed to check launchctl status: ${error instanceof Error ? error.message : String(error)}`,
    }))
    if (res._tag === 'Err')
      return res
    const active = res.value.exitCode === 0
    const detail = (res.value.stdout || res.value.stderr).trim() || (active ? 'running' : 'not loaded')
    return ok({
      platform,
      manager,
      installed,
      active,
      unitPath,
      catchupInstalled,
      detail: redactSecrets(detail),
      ...problem,
    })
  }

  const activeRes = await Promise.resolve().then(() => exec('systemctl', ['--user', 'is-active', SERVICE_SYSTEMD_UNIT])).then(ok, (error: unknown) => err<TaskFailure>({
    _tag: 'Transient',
    message: `Failed to check systemctl status: ${error instanceof Error ? error.message : String(error)}`,
  }))
  if (activeRes._tag === 'Err')
    return activeRes
  const active = activeRes.value.exitCode === 0 && activeRes.value.stdout.trim() === 'active'
  const detail = (activeRes.value.stdout || activeRes.value.stderr).trim() || (active ? 'active' : 'inactive')
  return ok({
    platform,
    manager,
    installed,
    active,
    unitPath,
    catchupInstalled,
    detail: redactSecrets(detail),
    ...problem,
  })
}

/** Before 0.29.1, our service file let systemd stop the agent program too. Only a new file changes that. */
async function explainOldKillMode({ platform = process.platform, env = process.env, fs = createDefaultServiceFs(), homeDir }: ServiceCommonOptions): Promise<string | undefined> {
  const paths = resolveDefaultPaths(env, homeDir)
  const [daemon] = describeOwnServices(platform, paths)
  const text = await readOwnService(daemon!, fs)
  return platform !== 'linux' || text === '' || /^KillMode=mixed$/m.test(text)
    ? undefined
    : `An older Pulldemon wrote the service file, so a restart ends a job that is running. Run this once: ${installCommand(await readInstalledChoices(platform, paths, fs))}`
}

export async function restartDaemonService(
  options: ServiceCommonOptions & { dryRun?: boolean, cwd?: string, pulldBin?: string } = {},
): Promise<Result<ServiceRestartResult, TaskFailure>> {
  const platform = options.platform ?? process.platform
  const managerRes = resolveServiceManager(platform)
  if (managerRes._tag === 'Err')
    return managerRes
  const manager = managerRes.value

  // Such a service does not start again, so a restart would only end the one that runs.
  const found = await findServiceProblem(options)
  const problem = found ? `${found.detail}\n\n${found.remedy}` : await explainOldKillMode(options)
  if (found?.kind === 'project' || found?.kind === 'gone')
    return err({ _tag: 'Configuration', message: `Not restarted. ${problem}` })

  const exec = options.exec ?? defaultServiceExec
  const uid = resolveUserUid(options.uid)
  const dryRun = options.dryRun === true

  const cmd = manager === 'launchd'
    ? { command: 'launchctl', args: ['kickstart', '-k', `gui/${uid}/${SERVICE_LAUNCHD_LABEL}`] }
    : { command: 'systemctl', args: ['--user', 'restart', '--no-block', SERVICE_SYSTEMD_UNIT] }
  const formatted = [`${cmd.command} ${cmd.args.join(' ')}`]

  if (dryRun) {
    return ok({
      action: 'dry_run',
      platform,
      manager,
      commands: formatted,
      ...(problem ? { problem } : {}),
    })
  }

  const before = manager === 'systemd' ? (await readUnit(exec, SERVICE_SYSTEMD_UNIT))?.pid ?? 0 : 0
  const res = await Promise.resolve().then(() => exec(cmd.command, cmd.args)).then(ok, (error: unknown) => err<TaskFailure>({
    _tag: 'Transient',
    message: `Failed to restart service: ${error instanceof Error ? error.message : String(error)}`,
  }))
  if (res._tag === 'Err')
    return res
  if (res.value.exitCode !== 0) {
    const detail = (res.value.stderr || res.value.stdout).trim() || `exit code ${res.value.exitCode}`
    return err({ _tag: 'Permanent', message: `Failed to restart daemon service: ${redactSecrets(detail)}` })
  }

  const outcome = manager === 'systemd' ? await watchUnit(exec, SERVICE_SYSTEMD_UNIT, before, options.wait) : 'unknown'
  if (outcome === 'down')
    return explainDown(exec)

  return ok({
    action: 'restarted',
    outcome,
    platform,
    manager,
    commands: formatted,
    ...(problem ? { problem } : {}),
  })
}

export async function readDaemonServiceLogs(
  options: ServiceCommonOptions & { lines?: number } = {},
): Promise<Result<ServiceLogsResult, TaskFailure>> {
  const platform = options.platform ?? process.platform
  const managerRes = resolveServiceManager(platform)
  if (managerRes._tag === 'Err')
    return managerRes
  const manager = managerRes.value

  const lines = options.lines ?? 100
  if (!Number.isSafeInteger(lines) || lines < 1 || lines > 5000)
    return err({ _tag: 'Configuration', message: '--lines must be an integer between 1 and 5000.' })

  const env = options.env ?? process.env
  const fs = options.fs ?? createDefaultServiceFs()
  const exec = options.exec ?? defaultServiceExec
  const paths = resolveDefaultPaths(env, options.homeDir)

  if (manager === 'launchd') {
    const outPath = `${paths.launchdLogsDir}/daemon.out.log`
    const errPath = `${paths.launchdLogsDir}/daemon.err.log`
    const sections: string[] = []
    for (const [label, filePath] of [['stdout', outPath], ['stderr', errPath]] as const) {
      if (!fs.exists(filePath))
        continue
      const text = await fs.readFile(filePath).catch(() => '')
      const tail = text.replaceAll('\r\n', '\n').split('\n').filter(Boolean).slice(-lines).join('\n')
      if (tail)
        sections.push(`--- ${label} (${filePath}) ---\n${tail}`)
    }
    return ok({
      platform,
      manager,
      lines,
      output: redactSecrets(sections.join('\n\n') || '(no daemon log output yet)'),
    })
  }

  const res = await Promise.resolve().then(() => exec(
    'journalctl',
    ['--user', '-u', SERVICE_SYSTEMD_UNIT, '-n', String(lines), '--no-pager'],
  )).then(ok, (error: unknown) => err<TaskFailure>({
    _tag: 'Transient',
    message: `Failed to read journalctl logs: ${error instanceof Error ? error.message : String(error)}`,
  }))
  if (res._tag === 'Err')
    return res
  if (res.value.exitCode !== 0) {
    const detail = (res.value.stderr || res.value.stdout).trim() || `exit code ${res.value.exitCode}`
    return err({ _tag: 'Permanent', message: `Failed to read daemon logs: ${redactSecrets(detail)}` })
  }

  return ok({
    platform,
    manager,
    lines,
    output: redactSecrets(res.value.stdout.trim() || '(no daemon log output yet)'),
  })
}

export function formatServiceInstallText(result: ServiceInstallResult): string {
  const lines: string[] = [
    result.action === 'dry_run'
      ? `Dry run for pulld service install (${result.manager}, mode=${result.mode}, sandbox=${result.sandbox})`
      : `Installed pulld daemon service (${result.manager}, mode=${result.mode}, sandbox=${result.sandbox})`,
    `Unit: ${result.unitPath}`,
    ...(result.fromSource ? ['Every branch that you check out in this clone becomes the service.'] : []),
    `Credentials file (chmod 600): ${result.daemonEnvPath}`,
    ...describeOutcome(result.outcome),
    '',
    result.action === 'dry_run' ? 'Planned files:' : 'Written files:',
    ...result.plannedFiles.map(file => `  - ${file.path} (0${file.mode.toString(8)})`),
    '',
    result.action === 'dry_run' ? 'Commands to run:' : 'Commands executed:',
    ...result.commands.map(cmd => `  ${cmd}`),
  ]
  if (result.action === 'dry_run') {
    lines.push('')
    lines.push('Preview of unit file:')
    const unitFile = result.plannedFiles.find(file => file.path === result.unitPath)
    if (unitFile)
      lines.push(unitFile.content.trimEnd())
  }
  return `${lines.join('\n')}\n`
}
