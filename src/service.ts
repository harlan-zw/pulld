import type { OnboardExecFn, OnboardExecOptions, OnboardExecResult } from './onboard.ts'
import type { Result, TaskFailure } from './types.ts'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { redactSecrets } from './scrubber.ts'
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

const BWRAP_SYSTEM_RO_BINDS: ReadonlyArray<{ path: string, optional?: boolean }> = [
  { path: '/usr' },
  { path: '/bin' },
  { path: '/lib' },
  { path: '/lib64', optional: true },
  { path: '/sbin', optional: true },
  { path: '/etc/resolv.conf' },
  { path: '/etc/hosts' },
  { path: '/etc/nsswitch.conf', optional: true },
  { path: '/etc/ssl' },
  { path: '/etc/ca-certificates', optional: true },
  { path: '/etc/ld.so.cache', optional: true },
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

function validateSafeEnvPathVar(rawPath: string): Result<string, TaskFailure> {
  const trimmed = rawPath.trim()
  // eslint-disable-next-line no-control-regex
  if (trimmed.length === 0 || /[\u0000-\u001F\u007F"'`$\\;<>&|%]/.test(trimmed))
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

function escapeXml(value: string): string {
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

function quoteSystemdArg(value: string): string {
  if (/^[\w./:@+=-]+$/.test(value))
    return value
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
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
    <string>${escapeXml(pathEnvRes.value)}</string>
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
}

function isUnderSystemRoBind(targetPath: string): boolean {
  const normalized = normalizePosixPath(targetPath)
  return normalized === '/usr'
    || normalized.startsWith('/usr/')
    || normalized === '/bin'
    || normalized.startsWith('/bin/')
    || normalized === '/lib'
    || normalized.startsWith('/lib/')
    || normalized === '/lib64'
    || normalized.startsWith('/lib64/')
    || normalized === '/sbin'
    || normalized.startsWith('/sbin/')
}

function isAncestorOrEqual(candidate: string, target: string): boolean {
  const normCandidate = normalizePosixPath(candidate)
  const normTarget = normalizePosixPath(target)
  return normTarget === normCandidate || normTarget.startsWith(`${normCandidate}/`)
}

function resolveBinaryBindRoot(binaryPath: string, homeDir: string, stateDir: string): string {
  const binDir = dirname(binaryPath)
  const parentDir = dirname(binDir)
  const normalizedHome = normalizePosixPath(homeDir)
  const homeLocalDir = `${normalizedHome}/.local`
  const homeConfigDir = `${normalizedHome}/.config`
  // For package layouts like <pkg>/bin/pulld.mjs or <node-prefix>/bin/node, bind the package/prefix dir
  // unless that would expose HOME, ~/.local, ~/.config, an ancestor of stateDir, or a forbidden directory.
  if (
    parentDir !== '/'
    && parentDir !== homeLocalDir
    && parentDir !== homeConfigDir
    && !isAncestorOrEqual(parentDir, stateDir)
    && !isForbiddenServiceMount(parentDir, homeDir)
    && (binDir.endsWith('/bin') || binaryPath.endsWith('/bin/pulld.mjs'))
  ) {
    return parentDir
  }
  if (!isAncestorOrEqual(binDir, stateDir) && !isForbiddenServiceMount(binDir, homeDir))
    return binDir
  return binaryPath
}

/**
 * Renders a least-privilege Linux systemd `--user` unit for `pulld-daemon.service`.
 * Uses `EnvironmentFile=%h/.config/pulld/daemon.env`, wraps inside `bwrap` with PID/IPC/UTS
 * namespace isolation and `--tmpfs /home/<user>` mounting ONLY detected CLI dirs, node/pulld bins,
 * and `profile.yaml` (`--ro-bind-try`), and strictly forbids `.ssh`, `.aws`, `.config/gh`,
 * `.git-credentials`, and `.gnupg`.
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
    '--profile',
    profileRes.value,
    ...(validatedRelayUrl ? ['--relay', validatedRelayUrl] : []),
  ]

  let execStartArgs: string[]
  if (useBwrap) {
    const bwrapBinRes = validateSafeServicePath(options.bwrapBin ?? '/usr/bin/bwrap', 'bwrap binary path')
    if (bwrapBinRes._tag === 'Err')
      return bwrapBinRes

    const validatedCliDirs: string[] = []
    for (const rawCliDir of options.cliDirs ?? []) {
      const cliDirRes = validateSafeServicePath(rawCliDir, 'CLI directory')
      if (cliDirRes._tag === 'Err')
        return cliDirRes
      if (isForbiddenServiceMount(cliDirRes.value, homeRes.value)) {
        return err({
          _tag: 'Authorization',
          message: `Refusing to mount forbidden host credential path "${cliDirRes.value}" in daemon bwrap sandbox.`,
        })
      }
      if (!validatedCliDirs.includes(cliDirRes.value))
        validatedCliDirs.push(cliDirRes.value)
    }

    const roBindTargets: string[] = []
    const addRoBind = (target: string) => {
      if (isUnderSystemRoBind(target))
        return
      if (isForbiddenServiceMount(target, homeRes.value))
        return
      if (isAncestorOrEqual(target, stateDirRes.value))
        return
      if (!roBindTargets.includes(target))
        roBindTargets.push(target)
    }

    addRoBind(resolveBinaryBindRoot(nodeRes.value, homeRes.value, stateDirRes.value))
    addRoBind(resolveBinaryBindRoot(pulldRes.value, homeRes.value, stateDirRes.value))
    for (const cliDir of validatedCliDirs)
      addRoBind(cliDir)

    const bwrapArgs: string[] = [
      bwrapBinRes.value,
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--unshare-uts',
      '--new-session',
      '--cap-drop',
      'ALL',
    ]
    for (const sysBind of BWRAP_SYSTEM_RO_BINDS)
      bwrapArgs.push(sysBind.optional ? '--ro-bind-try' : '--ro-bind', sysBind.path, sysBind.path)

    bwrapArgs.push(
      '--proc',
      '/proc',
      '--dev',
      '/dev',
      '--tmpfs',
      '/tmp',
      '--tmpfs',
      homeRes.value,
      '--ro-bind-try',
      profileRes.value,
      profileRes.value,
    )

    for (const bindPath of roBindTargets) {
      if (bindPath === profileRes.value || bindPath === stateDirRes.value)
        continue
      bwrapArgs.push('--ro-bind', bindPath, bindPath)
    }

    // Emit writable stateDir mount AFTER all read-only binds so ro-binds can never shadow it.
    bwrapArgs.push('--bind', stateDirRes.value, stateDirRes.value)

    bwrapArgs.push('--', ...daemonArgs)
    execStartArgs = bwrapArgs
  }
  else {
    execStartArgs = daemonArgs
  }

  const execStartLine = execStartArgs.map(quoteSystemdArg).join(' ')
  const modeLabel = options.mode === 'server' ? 'server' : 'laptop'

  const serviceLines = [
    '[Unit]',
    `Description=Pulld local agent daemon (${modeLabel})`,
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `EnvironmentFile=${envFileDirective}`,
    `Environment=PATH=${quoteSystemdArg(pathEnvRes.value)}`,
    ...(useBwrap ? ['Environment=PULLD_OUTER_SANDBOX=1'] : []),
    `ExecStart=${execStartLine}`,
    'KillSignal=SIGTERM',
    `TimeoutStopSec=${SERVICE_STOP_TIMEOUT_SEC}`,
    'Restart=always',
    'RestartSec=5',
    ...(useBwrap ? [] : ['NoNewPrivileges=yes', 'PrivateTmp=yes']),
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ]

  return ok(serviceLines.join('\n'))
}

export interface RenderSystemdCatchupOptions {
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
    'Description=Pulld scheduled monitors wake catch-up',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=oneshot',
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
  platform: NodeJS.Platform
  manager: ServiceManagerKind
  mode: ServiceMode
  unitPath: string
  daemonEnvPath: string
  sandbox: 'seatbelt' | 'bwrap' | 'systemd'
  withCatchup: boolean
  plannedFiles: PlannedServiceFile[]
  writtenFiles: string[]
  commands: string[]
}

export interface ServiceUninstallResult {
  action: 'uninstalled' | 'dry_run'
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
}

export interface ServiceRestartResult {
  action: 'restarted' | 'dry_run'
  platform: NodeJS.Platform
  manager: ServiceManagerKind
  commands: string[]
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

function resolveUserUid(uidOverride?: number): number {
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
  const nodeBin = options.nodeBin ?? process.execPath
  const pulldBin = options.pulldBin ?? resolveDefaultPulldBin()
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
      { command: 'systemctl', args: ['--user', 'enable', '--now', SERVICE_SYSTEMD_UNIT] },
    )

    if (withCatchup) {
      const catchupServiceRes = renderSystemdCatchupService({ nodeBin, pulldBin })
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

  return ok({
    action: 'installed',
    platform,
    manager,
    mode,
    unitPath,
    daemonEnvPath: paths.daemonEnvPath,
    sandbox: sandboxKind,
    withCatchup,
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
        { command: 'systemctl', args: ['--user', 'disable', '--now', SERVICE_SYSTEMD_UNIT], ignoreFailure: true },
        { command: 'systemctl', args: ['--user', 'disable', '--now', SERVICE_SYSTEMD_CATCHUP_TIMER], ignoreFailure: true },
      ]

  const postRemoveCommands: Array<{ command: string, args: string[], ignoreFailure?: boolean }> = manager === 'systemd'
    ? [{ command: 'systemctl', args: ['--user', 'daemon-reload'], ignoreFailure: true }]
    : []

  const allCommands = [...preRemoveCommands, ...postRemoveCommands]
  const formattedCommands = allCommands.map(c => `${c.command} ${c.args.join(' ')}`)
  const existingFiles = candidateFiles.filter(f => fs.exists(f))

  if (dryRun) {
    return ok({
      action: 'dry_run',
      platform,
      manager,
      removedFiles: existingFiles,
      commands: formattedCommands,
    })
  }

  for (const cmd of preRemoveCommands)
    await Promise.resolve().then(() => exec(cmd.command, cmd.args)).catch(() => null)

  const removedFiles: string[] = []
  for (const filePath of existingFiles) {
    await fs.rm(filePath, { force: true })
    removedFiles.push(filePath)
  }

  // Reload systemd only after the removed unit/timer files are deleted from disk.
  for (const cmd of postRemoveCommands)
    await Promise.resolve().then(() => exec(cmd.command, cmd.args)).catch(() => null)

  return ok({
    action: 'uninstalled',
    platform,
    manager,
    removedFiles,
    commands: formattedCommands,
  })
}

export async function getDaemonServiceStatus(options: ServiceCommonOptions = {}): Promise<Result<ServiceStatusResult, TaskFailure>> {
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
  })
}

export async function restartDaemonService(
  options: ServiceCommonOptions & { dryRun?: boolean } = {},
): Promise<Result<ServiceRestartResult, TaskFailure>> {
  const platform = options.platform ?? process.platform
  const managerRes = resolveServiceManager(platform)
  if (managerRes._tag === 'Err')
    return managerRes
  const manager = managerRes.value

  const exec = options.exec ?? defaultServiceExec
  const uid = resolveUserUid(options.uid)
  const dryRun = options.dryRun === true

  const cmd = manager === 'launchd'
    ? { command: 'launchctl', args: ['kickstart', '-k', `gui/${uid}/${SERVICE_LAUNCHD_LABEL}`] }
    : { command: 'systemctl', args: ['--user', 'restart', SERVICE_SYSTEMD_UNIT] }
  const formatted = [`${cmd.command} ${cmd.args.join(' ')}`]

  if (dryRun) {
    return ok({
      action: 'dry_run',
      platform,
      manager,
      commands: formatted,
    })
  }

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

  return ok({
    action: 'restarted',
    platform,
    manager,
    commands: formatted,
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
    `Credentials file (chmod 600): ${result.daemonEnvPath}`,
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
