import type { DriverSandboxPaths, MacLogin, WorkspaceGitBaseline } from './drivers/types.ts'
import type { DaemonProfile } from './profile.ts'
import type { AgentBackend, JobSpec, TrustTier } from './protocol.ts'
import type { Result, TaskFailure } from './types.ts'
import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fchmodSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { TRUSTED_RULE_FILES } from './advisory/index.ts'
import { isAgentProgram, isAgentSettingsName, withoutInstructionImports } from './agent-files.ts'
import { claudeReviewFolders } from './claude-environment.ts'
import { hideHomeFolder } from './drivers/errors.ts'
import { isGitFolder, isGitHeadFile, removeNestedRepositories, withExplicitGitFolders } from './git-folders.ts'
import { SEATBELT_SHELL_REASON } from './job-refusal.ts'
import { machineEnv, machineProgram } from './machine-program.ts'
import { resolveJobLane, resolveLaneProfile, resolveRepoMcps } from './profile.ts'
import { MAX_SNAPSHOT_BYTES } from './protocol.ts'
import { isReviewInstructionPath } from './snapshot.ts'
import { err, isPlainObject, ok } from './types.ts'

const TRUSTED_OVERLAY_RULE_FILES = new Set<string>(TRUSTED_RULE_FILES)
const MAX_TRUSTED_OVERLAY_FILE_CHARS = 64 * 1024
const MAX_PR_DIFF_OVERLAY_CHARS = 256 * 1024

const execFileAsync = promisify(execFile)

export const MAX_SNAPSHOT_ENTRIES = 25_000
export const MAX_SNAPSHOT_UNCOMPRESSED_BYTES = 256 * 1024 * 1024

export interface TarSafetyLimits {
  maxEntries?: number
  maxUncompressedBytes?: number
}

const DISALLOWED_TAR_ENTRY_TYPES: Readonly<Record<string, string>> = {
  l: 'symlink',
  h: 'hardlink',
  c: 'character device',
  b: 'block device',
  p: 'FIFO',
}

// GNU tar: "-rw-r--r-- user/group      123 2026-01-01 00:00 ./path"
const GNU_TAR_LINE_PATTERN = /^([a-zA-Z-][rwxstST-]{9}[+@.]?)\s+\S+\s+(\d+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})? (.+)$/
// BSD tar: "-rw-r--r--  0 user group     123 Jan  1 00:00 ./path"
const BSD_TAR_LINE_PATTERN = /^([a-zA-Z-][rwxstST-]{9}[+@.]?)\s+\d+\s+\S+\s+\S+\s+(\d+)\s+[A-Z][a-z]{2}\s+\d{1,2}\s+(?:\d{2}:\d{2}|\d{4}) (.+)$/

function parseTarListingLine(line: string): { typeChar: string, size: number, entryPath: string } | null {
  const match = GNU_TAR_LINE_PATTERN.exec(line) ?? BSD_TAR_LINE_PATTERN.exec(line)
  if (!match)
    return null
  const mode = match[1]!
  const size = Number(match[2]!)
  const entryPath = match[3]!
  if (!Number.isSafeInteger(size) || size < 0)
    return null
  return {
    typeChar: mode[0]!,
    size,
    entryPath,
  }
}

export async function inspectTarArchiveSafety(
  tarPath: string,
  limits?: TarSafetyLimits,
): Promise<Result<{ entryCount: number, totalBytes: number }, TaskFailure>> {
  const maxEntries = limits?.maxEntries ?? MAX_SNAPSHOT_ENTRIES
  const maxUncompressedBytes = limits?.maxUncompressedBytes ?? MAX_SNAPSHOT_UNCOMPRESSED_BYTES

  const listed = await execFileAsync('tar', ['-tvzf', tarPath], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  }).then(
    result => ok(result.stdout),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      return err<TaskFailure>({
        _tag: 'Permanent',
        message: `Failed to inspect snapshot archive: ${message}`,
      })
    },
  )
  if (listed._tag === 'Err')
    return listed

  let entryCount = 0
  let totalBytes = 0

  for (const rawLine of listed.value.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (line.length === 0)
      continue

    const typeChar = line[0]!
    const disallowedLabel = DISALLOWED_TAR_ENTRY_TYPES[typeChar]
    if (disallowedLabel) {
      return err({
        _tag: 'Authorization',
        message: `Snapshot archive contains disallowed ${disallowedLabel} entry: ${line.slice(0, 200)}`,
      })
    }

    if (typeChar !== '-' && typeChar !== 'd') {
      return err({
        _tag: 'Authorization',
        message: `Snapshot archive contains unsupported entry type "${typeChar}": ${line.slice(0, 200)}`,
      })
    }

    const parsed = parseTarListingLine(line)
    if (!parsed) {
      return err({
        _tag: 'Permanent',
        message: `Snapshot archive contains unrecognized tar listing entry: ${line.slice(0, 200)}`,
      })
    }

    const { entryPath, size } = parsed
    if (entryPath.includes('\0') || entryPath.startsWith('/') || entryPath.startsWith('\\')) {
      return err({
        _tag: 'Authorization',
        message: `Snapshot archive contains absolute or invalid path entry: ${entryPath}`,
      })
    }

    const segments = entryPath.split(/[\\/]/)
    if (segments.includes('..')) {
      return err({
        _tag: 'Authorization',
        message: `Snapshot archive contains path traversal entry: ${entryPath}`,
      })
    }

    entryCount++
    if (entryCount > maxEntries) {
      return err({
        _tag: 'Capacity',
        message: `Snapshot archive exceeds maximum entry count (${maxEntries}).`,
      })
    }

    totalBytes += size
    if (totalBytes > maxUncompressedBytes) {
      return err({
        _tag: 'Capacity',
        message: `Snapshot archive exceeds maximum uncompressed size (${maxUncompressedBytes} bytes).`,
      })
    }
  }

  return ok({ entryCount, totalBytes })
}

export const FORBIDDEN_HOST_SUFFIXES: readonly string[] = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.config/gh',
  '.git-credentials',
  '.gitconfig',
  '.netrc',
  '.claude/.credentials.json',
  '.codex/auth.json',
  '.local/share/opencode/auth.json',
  '.gemini/antigravity-cli/antigravity-oauth-token',
  '.config/antigravity/plugin-secrets.json',
  '.config/pulld/e2ee.key',
]

const FORBIDDEN_EXACT_DIRS = new Set<string>([
  '/',
  '/home',
  '/root',
  '/tmp',
  '/run',
  '/proc',
  '/sys',
  '/etc',
  '/var',
  '/Users',
  '/private',
  '/private/tmp',
  '/private/var',
])

const FORBIDDEN_SYSTEM_PREFIXES: readonly string[] = [
  '/proc',
  '/sys',
  '/etc',
  '/root',
  '/run',
  // On macOS, /etc and /var are links into /private.
  '/private/etc',
  '/private/var/db',
  '/private/var/root',
  '/var/db',
  '/var/root',
]

const BWRAP_SYSTEM_RO_BINDS: readonly string[] = [
  '/usr',
  '/lib',
  '/lib64',
  '/bin',
  '/sbin',
  '/etc/resolv.conf',
  '/etc/hosts',
  '/etc/nsswitch.conf',
  '/etc/ssl/certs',
  '/etc/ca-certificates',
  '/etc/ld.so.cache',
]

const STRIPPED_WORKSPACE_ENTRIES = new Set<string>(['.gitmodules', '.env'])

function normalizePosix(value: string): string {
  const replaced = value.replace(/\\/g, '/')
  if (replaced === '/')
    return '/'
  return replaced.replace(/\/+$/, '')
}

function getEffectiveHome(): string {
  return process.env.HOME && process.env.HOME.trim().length > 0
    ? process.env.HOME
    : homedir()
}

const HOME_BRACE_VAR = `${'$'}{HOME}`

function expandHomePrefix(rawPath: string): string | null {
  if (rawPath === '~')
    return getEffectiveHome()
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\'))
    return join(getEffectiveHome(), rawPath.slice(2))
  if (rawPath.startsWith('~'))
    return null
  if (rawPath === '$HOME' || rawPath === HOME_BRACE_VAR)
    return getEffectiveHome()
  if (rawPath.startsWith('$HOME/') || rawPath.startsWith('$HOME\\'))
    return join(getEffectiveHome(), rawPath.slice(6))
  if (rawPath.startsWith(`${HOME_BRACE_VAR}/`) || rawPath.startsWith(`${HOME_BRACE_VAR}\\`))
    return join(getEffectiveHome(), rawPath.slice(8))
  return rawPath
}

function matchesForbiddenSuffix(normalizedPath: string, suffix: string): boolean {
  const cleanSuffix = normalizePosix(suffix.trim()).replace(/^\.\//, '')
  if (cleanSuffix.length === 0)
    return false
  if (cleanSuffix.startsWith('/'))
    return normalizedPath === cleanSuffix || normalizedPath.startsWith(`${cleanSuffix}/`)
  return (
    normalizedPath === cleanSuffix
    || normalizedPath.endsWith(`/${cleanSuffix}`)
    || normalizedPath.includes(`/${cleanSuffix}/`)
    || normalizedPath.startsWith(`${cleanSuffix}/`)
  )
}

export function isPermittedHostPath(candidatePath: string, extraForbidden?: readonly string[]): boolean {
  if (typeof candidatePath !== 'string')
    return false
  const trimmed = candidatePath.trim()
  if (trimmed.length === 0 || trimmed.includes('\0'))
    return false

  const rawSegments = trimmed.split(/[\\/]/)
  if (rawSegments.includes('..'))
    return false

  const expanded = expandHomePrefix(trimmed)
  if (expanded === null)
    return false

  const resolved = resolve(expanded)
  const normalizedResolved = normalizePosix(resolved)
  const normalizedRaw = normalizePosix(trimmed)
  const normalizedHome = normalizePosix(resolve(getEffectiveHome()))

  if (FORBIDDEN_EXACT_DIRS.has(normalizedResolved) || normalizedResolved === normalizedHome)
    return false

  for (const prefix of FORBIDDEN_SYSTEM_PREFIXES) {
    if (normalizedResolved === prefix || normalizedResolved.startsWith(`${prefix}/`))
      return false
  }

  const allForbidden = extraForbidden
    ? [...FORBIDDEN_HOST_SUFFIXES, ...extraForbidden]
    : FORBIDDEN_HOST_SUFFIXES

  for (const suffix of allForbidden) {
    if (matchesForbiddenSuffix(normalizedResolved, suffix) || matchesForbiddenSuffix(normalizedRaw, suffix))
      return false
  }

  return true
}

export function validateGuardPath(workspaceDir: string, requestedPath: string): boolean {
  if (typeof workspaceDir !== 'string' || typeof requestedPath !== 'string')
    return false
  const trimmedWorkspace = workspaceDir.trim()
  const trimmedRequest = requestedPath.trim()
  if (
    trimmedWorkspace.length === 0
    || trimmedRequest.length === 0
    || trimmedWorkspace.includes('\0')
    || trimmedRequest.includes('\0')
  ) {
    return false
  }

  const expanded = expandHomePrefix(trimmedRequest)
  if (expanded === null)
    return false

  const base = resolve(trimmedWorkspace)
  const target = resolve(base, expanded)
  const rel = relative(base, target)

  if (rel === '')
    return true
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel))
    return false
  return true
}

export function createPathGuardHookScript(
  workspaceDir: string,
  readOnlyAllowedDirs: readonly string[] = [],
): string {
  const resolvedWorkspace = resolve(workspaceDir)
  const resolvedReadOnlyDirs = readOnlyAllowedDirs
    .map(dir => dir.trim())
    .filter(dir => dir.length > 0)
    .map(dir => resolve(dir))
  return `#!/usr/bin/env node
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

const WORKSPACE_DIR = ${JSON.stringify(resolvedWorkspace)}
const READ_ONLY_DIRS = ${JSON.stringify(resolvedReadOnlyDirs)}
const READ_ONLY_TOOLS = new Set(['Read', 'Grep', 'Glob'])
// A Grep pattern is text to look for, and its glob only filters files under its path.
const INSPECTED_FIELDS = ['file_path', 'path', 'pattern']
const GREP_INSPECTED_FIELDS = ['path']

// Claude runs the tool when this hook crashes, so a crash must block too.
process.on('uncaughtException', (error) => {
  process.stderr.write(\`The path guard failed: \${error && error.message}\\n\`)
  process.exit(2)
})

function getEffectiveHome() {
  return process.env.HOME && process.env.HOME.trim().length > 0 ? process.env.HOME : homedir()
}

function expandHomePrefix(rawPath) {
  if (rawPath === '~') return getEffectiveHome()
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\\\')) return join(getEffectiveHome(), rawPath.slice(2))
  if (rawPath.startsWith('~')) return null
  if (rawPath === '$HOME' || rawPath === '\${HOME}') return getEffectiveHome()
  if (rawPath.startsWith('$HOME/') || rawPath.startsWith('$HOME\\\\')) return join(getEffectiveHome(), rawPath.slice(6))
  if (rawPath.startsWith('\${HOME}/') || rawPath.startsWith('\${HOME}\\\\')) return join(getEffectiveHome(), rawPath.slice(8))
  return rawPath
}

function isInsideDir(baseDir, resolvedTarget) {
  const base = resolve(baseDir)
  const rel = relative(base, resolvedTarget)
  if (rel === '') return true
  if (rel === '..' || rel.startsWith(\`..\${sep}\`) || rel.startsWith('../') || isAbsolute(rel)) return false
  return true
}

function isAllowedPath(toolName, candidate) {
  if (typeof candidate !== 'string') return false
  const trimmed = candidate.trim()
  if (trimmed.length === 0 || trimmed.includes('\\0')) return false
  const expanded = expandHomePrefix(trimmed)
  if (expanded === null) return false
  const resolvedTarget = resolve(WORKSPACE_DIR, expanded)
  if (isInsideDir(WORKSPACE_DIR, resolvedTarget)) return true
  if (READ_ONLY_TOOLS.has(toolName)) {
    for (const roDir of READ_ONLY_DIRS) {
      if (isInsideDir(roDir, resolvedTarget)) return true
    }
  }
  return false
}

const chunks = []
for await (const chunk of process.stdin) {
  chunks.push(chunk)
}
const raw = Buffer.concat(chunks).toString('utf8').trim()
if (raw.length === 0) {
  process.exit(0)
}

let payload
try {
  payload = JSON.parse(raw)
}
catch {
  process.stderr.write('Blocked path outside workspace: malformed hook input\\n')
  process.exit(2)
}

const toolName = payload && typeof payload === 'object' && typeof payload.tool_name === 'string' ? payload.tool_name : ''
const toolInput = payload && typeof payload === 'object' ? payload.tool_input : null
if (toolInput && typeof toolInput === 'object') {
  for (const field of toolName === 'Grep' ? GREP_INSPECTED_FIELDS : INSPECTED_FIELDS) {
    const candidate = toolInput[field]
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      if (!isAllowedPath(toolName, candidate)) {
        process.stderr.write(\`Blocked path outside workspace: \${candidate}\\n\`)
        process.exit(2)
      }
    }
  }
}

process.exit(0)
`
}

export type SandboxBackend = 'bwrap' | 'seatbelt' | 'docker' | 'none'

export const VALID_SANDBOX_BACKENDS = new Set<SandboxBackend>(['bwrap', 'seatbelt', 'docker', 'none'])

export interface DetectSandboxBackendOptions {
  requested?: SandboxBackend | 'auto'
  platform?: NodeJS.Platform
  probeExec?: (command: string, args: string[]) => boolean
  unsafeNoSandbox?: boolean
  outerSandbox?: boolean
  dockerImage?: string
  requiredBinaries?: readonly string[]
}

/** macOS keeps this program in one place. */
const SEATBELT_PROGRAM = '/usr/bin/sandbox-exec'

/** The smallest sandbox. A machine that starts it can start the real one. */
export const BWRAP_PROBE_ARGS = ['--unshare-pid', '--ro-bind', '/', '/', 'true']

function defaultSandboxProbe(command: string, args: string[]): boolean {
  try {
    // Other programs can call this without the command line, so leave out relative folders here too.
    const PATH = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).join(delimiter) || '/usr/bin:/bin'
    execFileSync(command, args, { stdio: 'ignore', timeout: 2000, env: { ...process.env, PATH } })
    return true
  }
  catch {
    return false
  }
}

export function detectSandboxBackend(options: DetectSandboxBackendOptions = {}): Result<SandboxBackend, TaskFailure> {
  const requested = options.requested ?? 'auto'
  const platform = options.platform ?? process.platform
  const probe = options.probeExec ?? defaultSandboxProbe
  const unsafeNoSandbox = options.unsafeNoSandbox === true
  const outerSandbox = options.outerSandbox === true

  if (requested === 'none') {
    if (unsafeNoSandbox || outerSandbox)
      return ok('none')
    return err({
      _tag: 'Configuration',
      message: 'Sandbox mode "none" is blocked by default. Pass --unsafe-no-sandbox or set PULLD_OUTER_SANDBOX=1.',
    })
  }

  if (requested === 'bwrap') {
    if (platform !== 'linux') {
      return err({
        _tag: 'Configuration',
        message: 'Bubblewrap runs only on Linux. On macOS, pass --sandbox seatbelt or --sandbox docker.',
      })
    }
    if (probe('bwrap', BWRAP_PROBE_ARGS))
      return ok('bwrap')
    return err({
      _tag: 'Configuration',
      message: 'Bubblewrap (bwrap) is not available on this host. Install bubblewrap, or set PULLD_OUTER_SANDBOX=1 inside a container.',
    })
  }

  if (requested === 'seatbelt') {
    if (platform !== 'darwin') {
      return err({
        _tag: 'Configuration',
        message: 'Seatbelt runs only on macOS. On Linux, pass --sandbox bwrap or --sandbox docker.',
      })
    }
    if (probe(SEATBELT_PROGRAM, seatbeltProbeArgs()))
      return ok('seatbelt')
    return err({
      _tag: 'Configuration',
      message: 'Seatbelt (sandbox-exec) is not available on this host. Pass --sandbox docker instead.',
    })
  }

  if (requested === 'docker') {
    const dockerImage = options.dockerImage?.trim()
    if (!dockerImage) {
      return err({
        _tag: 'Configuration',
        message: 'Docker sandbox needs an image with your agent provider CLI. Pass --docker-image <image> or set PULLD_SANDBOX_DOCKER_IMAGE.',
      })
    }
    if (!probe('docker', ['info', '--format', '{{.ServerVersion}}'])) {
      return err({
        _tag: 'Configuration',
        message: 'Docker is not reachable on this host. Start Docker, or pass --sandbox auto.',
      })
    }
    if (!probe('docker', ['image', 'inspect', dockerImage])) {
      return err({
        _tag: 'Configuration',
        message: `Docker image "${dockerImage}" is not found locally. Build or pull the image, then run pulld start again.`,
      })
    }
    const binaries = (options.requiredBinaries ?? []).filter(b => /^[\w.-]+$/.test(b))
    if (binaries.length > 0) {
      const checkCmd = binaries.map(b => `command -v ${b} >/dev/null 2>&1`).join(' || ')
      if (!probe('docker', ['run', '--rm', '--entrypoint', '/bin/sh', dockerImage, '-c', checkCmd])) {
        return err({
          _tag: 'Configuration',
          message: `Docker image "${dockerImage}" lacks your configured agent provider CLI (${binaries.join(', ')}). Install a CLI in the image, then retry.`,
        })
      }
    }
    return ok('docker')
  }

  // requested === 'auto': prefer a working per-job OS sandbox before outer-sandbox fallback.
  if (platform === 'linux' && probe('bwrap', BWRAP_PROBE_ARGS))
    return ok('bwrap')

  if (platform === 'darwin' && probe(SEATBELT_PROGRAM, seatbeltProbeArgs()))
    return ok('seatbelt')

  if (outerSandbox || unsafeNoSandbox)
    return ok('none')

  return err({
    _tag: 'Configuration',
    message: 'No OS sandbox is available. Run "pulldemon doctor" to see why, and how to fix it. You can also pass --sandbox docker.',
  })
}

export interface BwrapOptions {
  workspaceDir: string
  agentConfigDir: string
  sessionDir?: string
  trustTier: TrustTier
  extraRoBinds?: ReadonlyArray<{ host: string, guest?: string }>
  writableAuthDirs?: ReadonlyArray<string>
  /** The person's own login file. Only this file is mounted, never the folder around it. */
  loginFile?: string
  /** Mounts the login to read only, and opens the folders of `claudeReviewFolders` to write. */
  loginIsReadOnly?: boolean
  unshareNet?: boolean
}

export interface SeatbeltOptions {
  workspaceDir: string
  agentConfigDir: string
  sessionDir?: string
  tmpDir?: string
  socketPath?: string
  trustTier: TrustTier
  extraRoPaths?: ReadonlyArray<string>
  writableAuthDirs?: ReadonlyArray<string>
  env?: Record<string, string>
  unshareNet?: boolean
  homeDir?: string
  /** Lets Apple's own `security` program, and nothing else, read the login Keychain. */
  keychainLogin?: boolean
}

export const DOCKER_GUEST_WORKSPACE_DIR = '/pulld/workspace'
export const DOCKER_GUEST_AGENT_CONFIG_DIR = '/pulld/agent-config'
export const DOCKER_GUEST_SESSION_DIR = '/pulld/session'
export const DOCKER_GUEST_TMP_DIR = '/pulld/tmp'
export const DOCKER_GUEST_TOOL_SOCKET_PATH = '/pulld/run/tool-broker.sock'

export interface DockerSandboxOptions {
  workspaceDir: string
  agentConfigDir: string
  sessionDir?: string
  tmpDir?: string
  trustTier: TrustTier
  dockerImage: string
  containerName?: string
  user?: string
  /** Host environment used to inherit Docker daemon connection variables for the host docker CLI only. */
  hostEnv?: NodeJS.ProcessEnv
  extraRoBinds?: ReadonlyArray<{ host: string, guest?: string }>
  writableAuthDirs?: ReadonlyArray<string>
  unshareNet?: boolean
}

/**
 * Installs a read-only config file once using O_CREAT | O_EXCL | O_NOFOLLOW.
 * On subsequent turns (EEXIST), verifies the existing entry is a regular non-symlink
 * file with identical content without overwriting or chmodding it.
 */
export function installReadOnlyConfigOnceSync(
  targetPath: string,
  content: string,
  mode = 0o400,
): Result<void, TaskFailure> {
  const noFollow = fsConstants.O_NOFOLLOW ?? 0
  try {
    const fd = openSync(
      targetPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow,
      mode,
    )
    try {
      writeFileSync(fd, content, 'utf8')
      fchmodSync(fd, mode)
    }
    finally {
      closeSync(fd)
    }
    return ok(undefined)
  }
  catch (error: unknown) {
    const code = (error as { code?: unknown } | null)?.code
    if (code !== 'EEXIST') {
      const message = error instanceof Error ? error.message : String(error)
      return err({ _tag: 'Transient', message: `Failed to install read-only config "${basename(targetPath)}": ${message}` })
    }
  }

  let fd: number
  try {
    fd = openSync(targetPath, fsConstants.O_RDONLY | noFollow)
  }
  catch (error: unknown) {
    const code = (error as { code?: unknown } | null)?.code
    if (code === 'ELOOP') {
      return err({
        _tag: 'Authorization',
        message: `Refusing to use symlinked config file "${basename(targetPath)}" inside job directory.`,
      })
    }
    const message = error instanceof Error ? error.message : String(error)
    return err({ _tag: 'Transient', message: `Failed to verify existing config "${basename(targetPath)}": ${message}` })
  }

  try {
    const st = fstatSync(fd)
    if (!st.isFile()) {
      return err({
        _tag: 'Authorization',
        message: `Refusing to use non-regular config file "${basename(targetPath)}" inside job directory.`,
      })
    }
    const existing = readFileSync(fd, 'utf8')
    if (existing !== content) {
      return err({
        _tag: 'Authorization',
        message: `Existing config file "${basename(targetPath)}" does not match daemon-owned configuration.`,
      })
    }
    return ok(undefined)
  }
  finally {
    closeSync(fd)
  }
}

function assertNotSymlinkIfPresent(targetPath: string): void {
  try {
    const st = lstatSync(targetPath)
    if (st.isSymbolicLink())
      throw new Error(`Refusing to mount over symlinked path "${basename(targetPath)}" inside session directory.`)
  }
  catch (error: unknown) {
    const code = (error as { code?: unknown } | null)?.code
    if (code === 'ENOENT')
      return
    throw error
  }
}

function isCoveredByPathPrefix(candidate: string, prefix: string): boolean {
  const normCandidate = normalizePosix(candidate)
  const normPrefix = normalizePosix(prefix)
  return normCandidate === normPrefix || normCandidate.startsWith(`${normPrefix}/`)
}

export function collectPermittedToolRoBinds(
  env: Record<string, string>,
  coveredPrefixes: readonly string[],
  protectedRoots: readonly string[],
): string[] {
  const rawDirs: string[] = []
  const rawPnpmHome = env.PNPM_HOME?.trim()
  if (rawPnpmHome)
    rawDirs.push(resolve(rawPnpmHome))
  if (env.PATH) {
    for (const entry of env.PATH.split(':')) {
      const trimmed = entry.trim()
      if (trimmed.length > 0)
        rawDirs.push(resolve(trimmed))
    }
  }

  const hasToolBroker = Boolean(env.PULLD_TOOL_SOCKET?.trim() || env.PULLD_TOOL_BROKER_URL?.trim())
  const candidates: string[] = []
  for (const dir of rawDirs) {
    candidates.push(dir)
    if (!hasToolBroker)
      continue
    const pulldBin = join(dir, 'pulld')
    if (existsSync(pulldBin)) {
      try {
        const realPulld = realpathSync(pulldBin)
        const realDir = dirname(realPulld)
        const parentDir = dirname(realDir)
        candidates.push(realDir)
        if (
          (basename(realDir) === 'dist' || basename(realDir) === 'bin')
          && existsSync(join(parentDir, 'package.json'))
          && isPermittedHostPath(parentDir)
        ) {
          candidates.push(join(parentDir, 'package.json'))
          const runtimeDist = join(parentDir, 'dist')
          if (basename(realDir) === 'bin' && existsSync(runtimeDist))
            candidates.push(runtimeDist)
          const runtimeNodeModules = join(parentDir, 'node_modules')
          if (existsSync(runtimeNodeModules))
            candidates.push(runtimeNodeModules)
        }
      }
      catch {
        // Broken pulld symlink is safe to ignore; PATH resolution will skip it.
      }
    }
  }

  const covered = [...coveredPrefixes]
  const binds: string[] = []
  for (const candidate of candidates) {
    if (!isPermittedHostPath(candidate) || !existsSync(candidate))
      continue
    if (covered.some(prefix => isCoveredByPathPrefix(candidate, prefix)))
      continue
    const realCandidate = realpathSync(candidate)
    if (protectedRoots.some(root => isCoveredByPathPrefix(root, candidate) || isCoveredByPathPrefix(root, realCandidate)))
      continue
    binds.push(candidate)
    covered.push(candidate)
  }
  return binds
}

/** Finds a program on PATH, the way a shell does. */
export function findProgram(command: string, pathVar: string | undefined): string | undefined {
  const candidates = isAbsolute(command)
    ? [command]
    : (pathVar ?? '').split(':').filter(isAbsolute).map(dir => join(dir, command))
  return candidates.find(candidate => existsSync(candidate))
}

/** The whole folder of the npm package that a program belongs to. */
export function packageFolder(program: string): string | undefined {
  return /^.*\/node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/.exec(program)?.[0]
}

/**
 * The real file behind a program link, and the files that it needs: its whole npm package folder, or
 * the one file that a native installer links to. Undefined when the program is not a link.
 */
export function resolveLinkedProgram(program: string): { target: string, files: string } | undefined {
  const target = realpathSync(program)
  if (target === program || !isPermittedHostPath(target))
    return undefined
  return { target, files: packageFolder(target) ?? target }
}

export function buildBwrapCommand(
  options: BwrapOptions,
  command: string,
  args: string[],
  hostEnv: Record<string, string>,
): { command: string, args: string[], env: Record<string, string> } {
  // A relative PATH entry would point into the workspace, where the reviewed change can plant a program.
  const env = hostEnv.PATH === undefined ? hostEnv : { ...hostEnv, PATH: hostEnv.PATH.split(':').filter(isAbsolute).join(':') }
  const resolvedWorkspace = resolve(options.workspaceDir)
  const resolvedAgentConfig = resolve(options.agentConfigDir)
  const resolvedHome = resolve(getEffectiveHome())

  const bwrapArgs: string[] = [
    '--die-with-parent',
    '--new-session',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--cap-drop',
    'ALL',
  ]

  if (options.unshareNet === true)
    bwrapArgs.push('--unshare-net')

  bwrapArgs.push(
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/run',
  )

  const boundRoPrefixes: string[] = []
  for (const sysPath of BWRAP_SYSTEM_RO_BINDS) {
    if (existsSync(sysPath)) {
      bwrapArgs.push('--ro-bind', sysPath, sysPath)
      boundRoPrefixes.push(sysPath)
    }
  }

  bwrapArgs.push('--bind', resolvedWorkspace, resolvedWorkspace)
  bwrapArgs.push('--ro-bind', resolvedAgentConfig, resolvedAgentConfig)

  const coveredPrefixes = [...boundRoPrefixes, resolvedWorkspace, resolvedAgentConfig]
  const protectedRoots = [resolvedWorkspace, resolvedAgentConfig]

  if (options.sessionDir && options.sessionDir.trim().length > 0) {
    const resolvedSession = resolve(options.sessionDir)
    if (resolvedSession !== '/' && resolvedSession !== resolvedHome) {
      bwrapArgs.push('--bind', resolvedSession, resolvedSession)
      coveredPrefixes.push(resolvedSession)
      protectedRoots.push(resolvedSession)
      const codexConfigHost = join(resolvedAgentConfig, 'codex-config.toml')
      if (existsSync(codexConfigHost)) {
        const targetSessionConfig = join(resolvedSession, 'config.toml')
        assertNotSymlinkIfPresent(targetSessionConfig)
        bwrapArgs.push('--ro-bind', codexConfigHost, targetSessionConfig)
      }
    }
  }

  if (options.extraRoBinds) {
    for (const bind of options.extraRoBinds) {
      const hostPath = resolve(bind.host)
      if (hostPath === '/' || hostPath === resolvedHome)
        continue
      const guestPath = bind.guest ? resolve(bind.guest) : hostPath
      bwrapArgs.push('--ro-bind', hostPath, guestPath)
      if (hostPath === guestPath)
        coveredPrefixes.push(hostPath)
    }
  }

  if (options.writableAuthDirs) {
    for (const authDir of options.writableAuthDirs) {
      const resolvedAuth = resolve(authDir)
      if (resolvedAuth === '/' || resolvedAuth === resolvedHome)
        continue
      bwrapArgs.push('--bind', resolvedAuth, resolvedAuth)
      coveredPrefixes.push(resolvedAuth)
      protectedRoots.push(resolvedAuth)
    }
  }

  const toolSocketPath = env.PULLD_TOOL_SOCKET?.trim()
  if (
    toolSocketPath
    && !toolSocketPath.includes('\0')
    && isAbsolute(toolSocketPath)
    && isPermittedHostPath(toolSocketPath)
    && existsSync(toolSocketPath)
  ) {
    const resolvedSocket = resolve(toolSocketPath)
    bwrapArgs.push('--bind', resolvedSocket, resolvedSocket)
    coveredPrefixes.push(resolvedSocket)
    protectedRoots.push(resolvedSocket)
  }

  const loginFile = options.loginFile ? resolve(options.loginFile) : undefined
  // Keeps a PATH folder that surrounds the login out of the sandbox, also when a link leads there.
  if (loginFile)
    protectedRoots.push(loginFile, existsSync(loginFile) ? realpathSync(loginFile) : loginFile)

  for (const toolDir of collectPermittedToolRoBinds(env, coveredPrefixes, protectedRoots)) {
    bwrapArgs.push('--ro-bind', toolDir, toolDir)
    coveredPrefixes.push(toolDir)
  }

  // The links on the way to a program can stay outside the sandbox, so start the real file.
  const isCovered = (path: string): boolean => coveredPrefixes.some(prefix => isCoveredByPathPrefix(path, prefix))
  const program = findProgram(command, env.PATH)
  const isSystemProgram = program !== undefined && boundRoPrefixes.some(prefix => isCoveredByPathPrefix(program, prefix))
  const linked = program && !isSystemProgram ? resolveLinkedProgram(program) : undefined
  if (linked && !isCovered(linked.files) && !protectedRoots.some(root => isCoveredByPathPrefix(root, linked.files)))
    bwrapArgs.push('--ro-bind', linked.files, linked.files)

  // Writable, because a CLI that cannot save a refreshed login sends the old refresh token again.
  if (loginFile && !options.loginIsReadOnly)
    bwrapArgs.push('--bind', loginFile, loginFile)
  if (loginFile && options.loginIsReadOnly) {
    bwrapArgs.push('--ro-bind', loginFile, loginFile)
    for (const folder of claudeReviewFolders(resolvedAgentConfig).write.filter(folder => existsSync(folder)))
      bwrapArgs.push('--bind', folder, folder)
  }

  const nextEnv: Record<string, string> = { ...env }
  const pnpmHome = nextEnv.PNPM_HOME?.trim()
  if (pnpmHome && isPermittedHostPath(pnpmHome)) {
    const pathEntries = (nextEnv.PATH ?? '').split(':').filter(Boolean)
    if (!pathEntries.includes(pnpmHome))
      nextEnv.PATH = [pnpmHome, ...pathEntries].join(':')
  }

  bwrapArgs.push('--chdir', resolvedWorkspace, '--', linked?.target ?? command, ...args)

  return {
    command: machineProgram('bwrap', hostEnv.PATH),
    args: bwrapArgs,
    env: nextEnv,
  }
}

const SEATBELT_DENIED_HOME_SUBPATHS: readonly string[] = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.config/gh',
  '.config/pulld/daemon.env',
  '.config/pulld/e2ee.key',
  '.git-credentials',
  '.gitconfig',
  '.netrc',
]

const SEATBELT_SYSTEM_READ_SUBPATHS: readonly string[] = [
  '/usr',
  '/System',
  '/Library',
  '/opt/homebrew',
  '/bin',
  '/sbin',
  '/etc',
  '/private/etc',
  '/var/run',
  '/private/var/run',
  // The system shell reads which shell to be, and every program reads the time zone.
  '/private/var/select',
  '/private/var/db/timezone',
]

/**
 * System services that a program needs to find its user, resolve names and check certificates.
 * Every other service is closed, because many of them act outside the sandbox for the program that asks.
 */
const SEATBELT_SERVICES: readonly string[] = [
  'com.apple.SystemConfiguration.DNSConfiguration',
  'com.apple.SystemConfiguration.configd',
  'com.apple.bsd.dirhelper',
  'com.apple.system.notification_center',
  'com.apple.system.opendirectoryd.libinfo',
  'com.apple.trustd',
  'com.apple.trustd.agent',
]

/**
 * The jobs that an agent may run under Seatbelt: only those that give it no shell.
 * Seatbelt has no rule for `kern.procargs2`, so any shell could read the environment of your other programs.
 */
export function seatbeltTrustTiers(agent: AgentBackend): TrustTier[] {
  switch (agent) {
    // Pulldemon talks to the model itself, so there is no program with a shell.
    case 'http':
      return ['trusted', 'untrusted']
    // Their shell is closed in an untrusted job, and open in a trusted one.
    case 'claude':
    case 'opencode':
      return ['untrusted']
    // Codex always has a shell, and the Antigravity driver never closes it. `auto` names no agent.
    case 'codex':
    case 'agy':
    case 'auto':
      return []
  }
}

/**
 * Facts about the machine that programs read when they start. A trailing dot means every name below it.
 * `kern.proc` stays out, so no single call lists your other programs. A program can still try each process number.
 */
const SEATBELT_SYSCTLS: readonly string[] = [
  'hw.',
  'kern.argmax',
  'kern.hostname',
  'kern.maxfilesperproc',
  'kern.maxproc',
  'kern.ngroups',
  'kern.osproductversion',
  'kern.osrelease',
  'kern.ostype',
  'kern.osvariant_status',
  'kern.osversion',
  'kern.secure_kernel',
  'kern.usrstack64',
  'kern.version',
  'machdep.cpu.',
  'net.routetable.',
  'sysctl.proc_cputype',
  'vm.loadavg',
]

/**
 * Homebrew keeps the data and the settings of local databases beside its programs, so those folders are closed.
 * Its Node.js does not start without the settings and certificates of OpenSSL.
 */
function createHomebrewRules(): string[] {
  return ['/opt/homebrew', '/usr/local'].flatMap(root => [
    `(deny file-read* (subpath "${root}/var") (subpath "${root}/etc"))`,
    `(allow file-read* (subpath "${root}/etc/ca-certificates")`,
    // The folder name holds the version, such as `openssl@4`. Its `private` folder stays closed.
    `  (regex #"^${root}/etc/openssl@[0-9.]+/(openssl[.]cnf|cert[.]pem|certs(/.*)?)$"))`,
  ])
}

/** Not `/dev/tty` or `/dev/ttys*`: those are your own terminals, with everything that you type. */
const SEATBELT_DEVICE_RULES: readonly string[] = [
  '(allow file-read* (literal "/dev") (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom")',
  '  (literal "/dev/stdin") (literal "/dev/stdout") (literal "/dev/stderr") (subpath "/dev/fd") (literal "/dev/dtracehelper") (literal "/dev/ptmx"))',
  '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/stdout") (literal "/dev/stderr") (subpath "/dev/fd")',
  '  (literal "/dev/dtracehelper") (literal "/dev/ptmx"))',
  '(allow file-ioctl (literal "/dev/dtracehelper") (literal "/dev/ptmx"))',
  // A terminal that the job opened itself. macOS adds the extension when the job asks for a new one.
  '(allow file-read* file-write* file-ioctl (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))',
]

function escapeSeatbeltString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function collectAncestorLiterals(targetPath: string, out: Set<string>): void {
  let current = dirname(resolve(targetPath))
  while (current.length > 1) {
    out.add(current)
    const parent = dirname(current)
    if (parent === current)
      break
    current = parent
  }
  out.add('/')
}

export function buildSeatbeltProfile(options: SeatbeltOptions): string {
  const resolvedHome = resolve(options.homeDir ?? getEffectiveHome())
  const resolvedWorkspace = resolve(options.workspaceDir)
  const resolvedAgentConfig = resolve(options.agentConfigDir)

  const allowedReadSubpaths = new Set<string>(SEATBELT_SYSTEM_READ_SUBPATHS)
  // macOS reads the root folder before any program starts. This shows its names, not what is in them.
  const allowedReadLiterals = new Set<string>(['/'])
  const allowedWriteSubpaths = new Set<string>()
  const allowedWriteLiterals = new Set<string>()
  const deniedWriteLiterals = new Set<string>()
  const socketLiterals = new Set<string>()
  const metadataLiterals = new Set<string>([
    '/',
    resolvedHome,
    '/tmp',
    '/private',
    '/private/tmp',
    '/var',
    '/private/var',
    '/var/folders',
    '/private/var/folders',
  ])

  const addWithRealpath = (candidate: string, target: Set<string>): void => {
    const resolved = resolve(candidate)
    if (resolved === '/' || resolved === resolvedHome)
      return
    target.add(resolved)
    collectAncestorLiterals(resolved, metadataLiterals)
    try {
      const real = realpathSync(resolved)
      if (real !== '/' && real !== resolvedHome) {
        target.add(real)
        collectAncestorLiterals(real, metadataLiterals)
      }
    }
    catch {
      // Path may not exist yet (e.g. unit test fixtures); lexical path is still included.
    }
  }

  try {
    const realHome = realpathSync(resolvedHome)
    if (realHome !== '/')
      metadataLiterals.add(realHome)
  }
  catch {
    // Home dir may be a synthetic path in unit tests.
  }

  // Job-scoped read/write paths
  addWithRealpath(resolvedWorkspace, allowedReadSubpaths)
  addWithRealpath(resolvedWorkspace, allowedWriteSubpaths)
  addWithRealpath(resolvedAgentConfig, allowedReadSubpaths)

  if (options.sessionDir && options.sessionDir.trim().length > 0) {
    const resolvedSession = resolve(options.sessionDir)
    addWithRealpath(resolvedSession, allowedReadSubpaths)
    addWithRealpath(resolvedSession, allowedWriteSubpaths)
    if (resolvedSession !== '/' && resolvedSession !== resolvedHome) {
      // Keep Codex config.toml read-only inside writable sessionDir.
      deniedWriteLiterals.add(join(resolvedSession, 'config.toml'))
      try {
        const realSession = realpathSync(resolvedSession)
        if (realSession !== resolvedSession)
          deniedWriteLiterals.add(join(realSession, 'config.toml'))
      }
      catch {
        // Ignore realpath failures for synthetic test paths.
      }
    }
  }

  if (options.tmpDir && options.tmpDir.trim().length > 0) {
    addWithRealpath(options.tmpDir, allowedReadSubpaths)
    addWithRealpath(options.tmpDir, allowedWriteSubpaths)
  }

  if (options.socketPath && options.socketPath.trim().length > 0) {
    const resolvedSock = resolve(options.socketPath)
    if (isPermittedHostPath(resolvedSock) && resolvedSock !== '/' && resolvedSock !== resolvedHome) {
      // The socket does not exist yet, so follow links in its folder only.
      const folder = dirname(resolvedSock)
      const realSock = join(existsSync(folder) ? realpathSync(folder) : folder, basename(resolvedSock))
      for (const sock of [resolvedSock, realSock]) {
        allowedReadLiterals.add(sock)
        allowedWriteLiterals.add(sock)
        collectAncestorLiterals(sock, metadataLiterals)
        socketLiterals.add(sock)
      }
    }
  }

  const protectedRoots = [resolvedWorkspace, resolvedAgentConfig]
  if (options.writableAuthDirs) {
    for (const authDir of options.writableAuthDirs) {
      const resolvedAuth = resolve(authDir)
      if (resolvedAuth === '/' || resolvedAuth === resolvedHome)
        continue
      addWithRealpath(resolvedAuth, allowedReadSubpaths)
      addWithRealpath(resolvedAuth, allowedWriteSubpaths)
      protectedRoots.push(resolvedAuth)
    }
  }

  if (options.extraRoPaths) {
    for (const roPath of options.extraRoPaths) {
      if (!isPermittedHostPath(roPath))
        continue
      addWithRealpath(roPath, allowedReadSubpaths)
    }
  }

  if (options.env) {
    const toolDirs = collectPermittedToolRoBinds(
      options.env,
      [...SEATBELT_SYSTEM_READ_SUBPATHS, resolvedWorkspace, resolvedAgentConfig],
      protectedRoots,
    )
    for (const toolDir of toolDirs)
      addWithRealpath(toolDir, allowedReadSubpaths)
  }

  const lines: string[] = [
    '(version 1)',
    // Anything that this profile does not name stays closed: opening apps, mounting disks, changing settings.
    '(deny default)',
    '(allow process-exec*)',
    '(allow process-fork)',
    '(allow process-info* (target same-sandbox))',
    '(allow signal (target same-sandbox))',
    '(allow sysctl-read',
    ...SEATBELT_SYSCTLS.map(name => `  (${name.endsWith('.') ? 'sysctl-name-prefix' : 'sysctl-name'} "${name}")`),
    ')',
    '(allow system-socket)',
    '(allow ipc-posix-sem)',
    '(allow ipc-posix-shm-read* (ipc-posix-name "apple.shm.notification_center"))',
    '(allow pseudo-tty)',
    '(allow file-map-executable)',
    '(allow mach-lookup',
    ...SEATBELT_SERVICES.map(service => `  (global-name "${service}")`),
    ')',
    '(deny file-read*)',
    // The internet and this machine's ports. Local sockets lead to Docker or an SSH agent, so only DNS is open.
    '(allow network-outbound (remote ip))',
    '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
    '(allow network-bind (local ip "localhost:*"))',
    '(allow network-inbound (local ip "localhost:*"))',
  ]

  for (const socket of socketLiterals)
    lines.push(`(allow network-outbound (literal "${escapeSeatbeltString(socket)}"))`)

  lines.push('(allow file-read-metadata')
  for (const literal of metadataLiterals)
    lines.push(`  (literal "${escapeSeatbeltString(literal)}")`)
  lines.push(')')

  lines.push('(allow file-read*')
  for (const subpath of allowedReadSubpaths)
    lines.push(`  (subpath "${escapeSeatbeltString(subpath)}")`)
  for (const literal of allowedReadLiterals)
    lines.push(`  (literal "${escapeSeatbeltString(literal)}")`)
  lines.push(')')

  lines.push(...createHomebrewRules())

  // Defense-in-depth: keep high-value credential paths explicitly denied after allow rules.
  lines.push('(deny file-read*')
  for (const relPath of SEATBELT_DENIED_HOME_SUBPATHS) {
    const fullPath = join(resolvedHome, relPath)
    lines.push(`  (subpath "${escapeSeatbeltString(fullPath)}")`)
  }
  lines.push(')')

  // Read only, so a job can never change or remove a login. The agent's file tools stay outside.
  if (options.keychainLogin === true) {
    lines.push(
      '(allow file-read* (require-all',
      '  (process-path "/usr/bin/security")',
      `  (require-any (subpath "${escapeSeatbeltString(join(resolvedHome, 'Library/Keychains'))}") (subpath "/private/var/db/mds")`,
      // This file names the Keychain to use, for a person who does not use the usual one.
      `    (literal "${escapeSeatbeltString(join(resolvedHome, 'Library/Preferences/com.apple.security.plist'))}"))`,
      '))',
      // Keychain files are encrypted. This service opens an item, for the same program only.
      '(allow mach-lookup (require-all (process-path "/usr/bin/security") (global-name "com.apple.SecurityServer")))',
    )
  }

  // The program that a PATH link leads to. `buildSeatbeltCommand` names it for each command.
  lines.push('(allow file-read* (subpath (param "PROGRAM")))')

  if (options.unshareNet === true)
    lines.push('(deny network*)')

  lines.push('(deny file-write*)')
  lines.push('(allow file-write*')
  for (const subpath of allowedWriteSubpaths)
    lines.push(`  (subpath "${escapeSeatbeltString(subpath)}")`)
  for (const literal of allowedWriteLiterals)
    lines.push(`  (literal "${escapeSeatbeltString(literal)}")`)
  lines.push(')')

  lines.push(...SEATBELT_DEVICE_RULES)

  if (deniedWriteLiterals.size > 0) {
    lines.push('(deny file-write*')
    for (const literal of deniedWriteLiterals)
      lines.push(`  (literal "${escapeSeatbeltString(literal)}")`)
    lines.push(')')
  }

  return `${lines.join('\n')}\n`
}

/** Starts one program under the rules of a real job, so a passing check means that a review can start. */
function seatbeltProbeArgs(): string[] {
  const nowhere = '/private/var/empty'
  return ['-D', 'PROGRAM=/usr/bin/true', '-p', buildSeatbeltProfile({ workspaceDir: nowhere, agentConfigDir: nowhere, trustTier: 'untrusted' }), '/usr/bin/true']
}

export function buildSeatbeltCommand(
  profilePath: string,
  command: string,
  args: string[],
  env: Record<string, string>,
  jobTmpDir?: string,
): { command: string, args: string[], env: Record<string, string> } {
  const program = findProgram(command, env.PATH)
  const linked = program ? resolveLinkedProgram(program) : undefined
  const nextEnv: Record<string, string> = {
    ...env,
    // A PATH entry such as `node_modules/.bin` would start programs from the change under review.
    ...(env.PATH !== undefined ? { PATH: env.PATH.split(':').filter(isAbsolute).join(':') } : {}),
    // Claude Code ignores TMPDIR on macOS and writes to /tmp, which the job cannot reach.
    ...(jobTmpDir ? { TMPDIR: resolve(jobTmpDir), CLAUDE_CODE_TMPDIR: resolve(jobTmpDir) } : {}),
  }
  return {
    command: SEATBELT_PROGRAM,
    args: ['-D', `PROGRAM=${linked?.files ?? '/usr/bin/true'}`, '-f', resolve(profilePath), linked?.target ?? command, ...args],
    env: nextEnv,
  }
}

const DOCKER_HOST_CLIENT_ENV_KEYS = [
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_TLS_VERIFY',
  'DOCKER_CERT_PATH',
  'DOCKER_CONFIG',
] as const

const DOCKER_EXCLUDED_HOST_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PWD',
  'OLDPWD',
  ...DOCKER_HOST_CLIENT_ENV_KEYS,
])

function isPathStartBoundary(ch: string | undefined): boolean {
  return (
    ch === undefined
    || ch === '"'
    || ch === '\''
    || ch === ' '
    || ch === '\t'
    || ch === '\n'
    || ch === '\r'
    || ch === '='
    || ch === ','
    || ch === '['
    || ch === '{'
    || ch === ':'
    || ch === ';'
    || ch === '('
  )
}

function isPathEndBoundary(ch: string | undefined): boolean {
  return (
    ch === undefined
    || ch === '/'
    || ch === '\\'
    || ch === '"'
    || ch === '\''
    || ch === ' '
    || ch === '\t'
    || ch === '\n'
    || ch === '\r'
    || ch === ','
    || ch === '}'
    || ch === ']'
    || ch === ':'
    || ch === ';'
    || ch === ')'
  )
}

function replacePathPrefix(value: string, pattern: string, guest: string, normalizeBackslashes: boolean): string {
  if (!pattern || !value.includes(pattern))
    return value
  let out = ''
  let cursor = 0
  while (cursor < value.length) {
    const idx = value.indexOf(pattern, cursor)
    if (idx === -1) {
      out += value.slice(cursor)
      break
    }
    const before = idx > 0 ? value[idx - 1] : undefined
    const after = value[idx + pattern.length]
    if (!isPathStartBoundary(before) || !isPathEndBoundary(after)) {
      out += value.slice(cursor, idx + 1)
      cursor = idx + 1
      continue
    }
    out += value.slice(cursor, idx) + guest
    cursor = idx + pattern.length
    if (normalizeBackslashes && (value[cursor] === '\\' || value[cursor] === '/')) {
      // Convert trailing Windows separators inside the same path token to POSIX `/`.
      while (cursor < value.length) {
        const ch = value[cursor]!
        if (ch === '"' || ch === '\'' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === ',' || ch === '}' || ch === ']' || ch === ';' || ch === ')')
          break
        if (ch === '\\') {
          if (value[cursor + 1] === '\\')
            cursor += 2
          else
            cursor += 1
          out += '/'
        }
        else {
          out += ch
          cursor += 1
        }
      }
    }
  }
  return out
}

function translateHostPathsToGuest(
  value: string,
  mappings: ReadonlyArray<{ host: string, guest: string }>,
): string {
  let translated = value
  for (const { host, guest } of mappings) {
    const trimmedHost = host.length > 1 ? host.replace(/[\\/]+$/, '') : host
    const isWindowsStyle = trimmedHost.includes('\\')
    if (isWindowsStyle) {
      const jsonEscaped = trimmedHost.replace(/\\/g, '\\\\')
      translated = replacePathPrefix(translated, jsonEscaped, guest, true)
    }
    translated = replacePathPrefix(translated, trimmedHost, guest, isWindowsStyle)
  }
  return translated
}

function addHostGuestMapping(
  mappings: Array<{ host: string, guest: string }>,
  hostPath: string,
  guestPath: string,
): void {
  const seen = new Set(mappings.map(entry => entry.host))
  if (!seen.has(hostPath)) {
    mappings.push({ host: hostPath, guest: guestPath })
    seen.add(hostPath)
  }
  if (existsSync(hostPath)) {
    try {
      const realHost = realpathSync(hostPath)
      if (!seen.has(realHost))
        mappings.push({ host: realHost, guest: guestPath })
    }
    catch {
      // Ignore realpath failures for ephemeral or synthetic test paths.
    }
  }
}

export function buildDockerCommand(
  options: DockerSandboxOptions,
  command: string,
  args: string[],
  env: Record<string, string>,
): { command: string, args: string[], env: Record<string, string> } {
  const resolvedWorkspace = resolve(options.workspaceDir)
  const resolvedAgentConfig = resolve(options.agentConfigDir)
  const resolvedHome = resolve(getEffectiveHome())
  const image = options.dockerImage.trim()
  if (!image)
    throw new Error('Docker sandbox needs an image with your agent provider CLI.')

  const pathMappings: Array<{ host: string, guest: string }> = []
  addHostGuestMapping(pathMappings, resolvedWorkspace, DOCKER_GUEST_WORKSPACE_DIR)
  addHostGuestMapping(pathMappings, resolvedAgentConfig, DOCKER_GUEST_AGENT_CONFIG_DIR)

  const dockerArgs: string[] = [
    'run',
    '--rm',
    '-i',
    ...(options.containerName?.trim() ? ['--name', options.containerName.trim()] : []),
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,mode=1777',
  ]

  const containerUser = options.user?.trim()
    || (typeof process.getuid === 'function' && typeof process.getgid === 'function'
      ? `${process.getuid()}:${process.getgid()}`
      : undefined)
  if (containerUser)
    dockerArgs.push('--user', containerUser)

  if (options.unshareNet === true)
    dockerArgs.push('--network=none')

  dockerArgs.push('-v', `${resolvedWorkspace}:${DOCKER_GUEST_WORKSPACE_DIR}:rw`)
  dockerArgs.push('-v', `${resolvedAgentConfig}:${DOCKER_GUEST_AGENT_CONFIG_DIR}:ro`)

  if (options.sessionDir && options.sessionDir.trim().length > 0) {
    const resolvedSession = resolve(options.sessionDir)
    if (resolvedSession !== '/' && resolvedSession !== resolvedHome) {
      dockerArgs.push('-v', `${resolvedSession}:${DOCKER_GUEST_SESSION_DIR}:rw`)
      addHostGuestMapping(pathMappings, resolvedSession, DOCKER_GUEST_SESSION_DIR)
      const codexConfigHost = join(resolvedAgentConfig, 'codex-config.toml')
      if (existsSync(codexConfigHost)) {
        assertNotSymlinkIfPresent(join(resolvedSession, 'config.toml'))
        dockerArgs.push('-v', `${codexConfigHost}:${DOCKER_GUEST_SESSION_DIR}/config.toml:ro`)
      }
    }
  }

  if (options.tmpDir && options.tmpDir.trim().length > 0) {
    const resolvedTmp = resolve(options.tmpDir)
    if (resolvedTmp !== '/' && resolvedTmp !== resolvedHome) {
      dockerArgs.push('-v', `${resolvedTmp}:${DOCKER_GUEST_TMP_DIR}:rw`)
      addHostGuestMapping(pathMappings, resolvedTmp, DOCKER_GUEST_TMP_DIR)
    }
  }
  else {
    dockerArgs.push('--tmpfs', `${DOCKER_GUEST_TMP_DIR}:rw,noexec,nosuid,mode=1777`)
  }

  if (options.extraRoBinds) {
    let extraIndex = 0
    for (const bind of options.extraRoBinds) {
      const hostPath = resolve(bind.host)
      if (hostPath === '/' || hostPath === resolvedHome)
        continue
      const guestPath = bind.guest?.trim()
        || (hostPath.startsWith('/') ? hostPath : `/pulld/ro/${extraIndex++}`)
      dockerArgs.push('-v', `${hostPath}:${guestPath}:ro`)
      if (guestPath !== hostPath)
        addHostGuestMapping(pathMappings, hostPath, guestPath)
    }
  }

  if (options.writableAuthDirs) {
    let authIndex = 0
    for (const authDir of options.writableAuthDirs) {
      const resolvedAuth = resolve(authDir)
      if (resolvedAuth === '/' || resolvedAuth === resolvedHome)
        continue
      const guestAuth = resolvedAuth.startsWith('/') ? resolvedAuth : `/pulld/auth/${authIndex++}`
      dockerArgs.push('-v', `${resolvedAuth}:${guestAuth}:rw`)
      if (guestAuth !== resolvedAuth)
        addHostGuestMapping(pathMappings, resolvedAuth, guestAuth)
    }
  }

  const toolSocketPath = env.PULLD_TOOL_SOCKET?.trim()
  if (
    toolSocketPath
    && !toolSocketPath.includes('\0')
    && isAbsolute(toolSocketPath)
    && isPermittedHostPath(toolSocketPath)
    && existsSync(toolSocketPath)
  ) {
    const resolvedSocket = resolve(toolSocketPath)
    dockerArgs.push('-v', `${resolvedSocket}:${DOCKER_GUEST_TOOL_SOCKET_PATH}:rw`)
    addHostGuestMapping(pathMappings, resolvedSocket, DOCKER_GUEST_TOOL_SOCKET_PATH)
  }

  pathMappings.sort((a, b) => b.host.length - a.host.length)

  const translatedEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(env))
    translatedEnv[key] = translateHostPathsToGuest(value, pathMappings)
  translatedEnv.TMPDIR = DOCKER_GUEST_TMP_DIR

  const forwardedEnvKeys = new Set<string>()
  for (const key of Object.keys(translatedEnv)) {
    if (DOCKER_EXCLUDED_HOST_ENV_KEYS.has(key))
      continue
    forwardedEnvKeys.add(key)
  }
  for (const key of forwardedEnvKeys) {
    // Pass variable name only so Docker inherits the value from the child process env
    // without exposing provider keys or broker tokens on argv / ps.
    dockerArgs.push('-e', key)
  }

  const translatedCommand = translateHostPathsToGuest(command, pathMappings)
  const translatedArgs = args.map(arg => translateHostPathsToGuest(arg, pathMappings))

  // Forward host Docker connection settings to the host `docker` CLI process ONLY (never via `-e`
  // into the container) so job runs always target the same Docker daemon as startup probes and cleanup.
  const hostClientEnv = options.hostEnv ?? process.env
  for (const key of DOCKER_HOST_CLIENT_ENV_KEYS) {
    const val = hostClientEnv[key]
    if (val !== undefined && val.length > 0)
      translatedEnv[key] = val
    else
      delete translatedEnv[key]
  }

  dockerArgs.push('-w', DOCKER_GUEST_WORKSPACE_DIR, '--entrypoint', translatedCommand, image, ...translatedArgs)

  return {
    command: machineProgram('docker', env.PATH),
    args: dockerArgs,
    env: translatedEnv,
  }
}

function buildIsolatedGitEnv(): Record<string, string> {
  const clean: Record<string, string> = {}
  for (const [key, value] of Object.entries(machineEnv(process.env))) {
    if (value === undefined)
      continue
    if (
      key === 'GIT_DIR'
      || key === 'GIT_WORK_TREE'
      || key === 'GIT_INDEX_FILE'
      || key === 'GIT_OBJECT_DIRECTORY'
      || key === 'GIT_ALTERNATE_OBJECT_DIRECTORIES'
      || key === 'GIT_COMMON_DIR'
      || key === 'GIT_CONFIG_PARAMETERS'
      || key === 'GIT_CONFIG_COUNT'
    ) {
      continue
    }
    clean[key] = value
  }
  clean.GIT_CONFIG_NOSYSTEM = '1'
  clean.GIT_CONFIG_GLOBAL = '/dev/null'
  clean.GIT_TERMINAL_PROMPT = '0'
  return withExplicitGitFolders(clean)
}

const GIT_SHA40_RE = /^[0-9a-f]{40}$/i

async function hasStageableWorkspaceEntries(workspaceDir: string): Promise<boolean> {
  const entries = await readdir(workspaceDir)
  return entries.some(entry => !entry.startsWith('.pulld-') && entry !== '.git')
}

async function initSealedBaselineGit(
  workspaceDir: string,
  baselineGitDir: string,
): Promise<Result<WorkspaceGitBaseline, TaskFailure>> {
  const resolvedWorkspace = resolve(workspaceDir)
  const resolvedGitDir = resolve(baselineGitDir)
  const indexPath = join(resolvedGitDir, 'index')
  const gitEnv: Record<string, string> = {
    ...buildIsolatedGitEnv(),
    GIT_INDEX_FILE: indexPath,
  }

  const runGit = (gitArgs: string[]): Promise<Result<string, TaskFailure>> =>
    execFileAsync('git', gitArgs, {
      cwd: resolvedWorkspace,
      env: gitEnv,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    }).then(
      res => ok(res.stdout),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        return err<TaskFailure>({
          _tag: 'Transient',
          message: `Failed to initialize sealed baseline git repository: ${message}`,
        })
      },
    )

  // Keep workspaceDir completely free of .git so agents can never tamper with repository config.
  await rm(join(resolvedWorkspace, '.git'), { recursive: true, force: true })
  await removeNestedRepositories(resolvedWorkspace)
  await rm(resolvedGitDir, { recursive: true, force: true })
  await mkdir(resolvedGitDir, { recursive: true, mode: 0o700 })

  const initRes = await runGit(['init', '--bare', '-q', resolvedGitDir])
  if (initRes._tag === 'Err')
    return initRes

  await rm(join(resolvedGitDir, 'hooks'), { recursive: true, force: true })

  const excludeDir = join(resolvedGitDir, 'info')
  await mkdir(excludeDir, { recursive: true })
  await writeFile(join(excludeDir, 'exclude'), '.pulld-*\n.git\n', 'utf8')

  const baseGitFlags = [
    `--git-dir=${resolvedGitDir}`,
    `--work-tree=${resolvedWorkspace}`,
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.attributesfile=/dev/null',
    '-c',
    'commit.gpgsign=false',
  ]

  for (const configArgs of [
    ['config', 'core.hooksPath', '/dev/null'],
    ['config', 'core.fsmonitor', 'false'],
    ['config', 'core.attributesfile', '/dev/null'],
    ['config', 'commit.gpgsign', 'false'],
    ['config', 'user.name', 'pulld'],
    ['config', 'user.email', 'pulld@localhost'],
  ]) {
    const cfgRes = await runGit([`--git-dir=${resolvedGitDir}`, ...configArgs])
    if (cfgRes._tag === 'Err')
      return cfgRes
  }

  if (await hasStageableWorkspaceEntries(resolvedWorkspace)) {
    // Stage all unpacked snapshot files (including any matching .gitignore) while excluding .pulld-* metadata.
    const addRes = await runGit([...baseGitFlags, 'add', '-f', '--', '.', ':(exclude).pulld-*', ':(exclude).git'])
    if (addRes._tag === 'Err')
      return addRes
  }

  const commitRes = await runGit([
    ...baseGitFlags,
    'commit',
    '-qm',
    'pulld-baseline',
    '--no-verify',
    '--no-gpg-sign',
    '--allow-empty',
  ])
  if (commitRes._tag === 'Err')
    return commitRes

  const shaRes = await runGit([`--git-dir=${resolvedGitDir}`, 'rev-parse', 'HEAD'])
  if (shaRes._tag === 'Err')
    return shaRes
  const baseSha = shaRes.value.trim()
  if (!GIT_SHA40_RE.test(baseSha)) {
    return err({
      _tag: 'Transient',
      message: `Failed to resolve sealed baseline commit SHA: "${baseSha}".`,
    })
  }

  return ok({
    gitDir: resolvedGitDir,
    baseSha,
  })
}

export async function captureWorkspaceDiff(
  workspaceDir: string,
  baseline: WorkspaceGitBaseline,
): Promise<Result<string, TaskFailure>> {
  const resolvedWorkspace = resolve(workspaceDir)
  const resolvedGitDir = resolve(baseline.gitDir)
  if (!existsSync(resolvedGitDir) || !GIT_SHA40_RE.test(baseline.baseSha))
    return ok('')

  // A repository inside the project is part of the project, so its files belong in the diff.
  const plain = await removeNestedRepositories(resolvedWorkspace).then(
    () => ok(undefined),
    (error: unknown) => err<TaskFailure>({
      _tag: 'Transient',
      message: `Failed to read the workspace for diff capture: ${error instanceof Error ? error.message : String(error)}`,
    }),
  )
  if (plain._tag === 'Err')
    return plain

  // Copy the sealed baseline index to a fresh temporary index so diff capture is read-only
  // against the sealed gitDir and never reads agent-writable workspaceDir/.git/config.
  const baselineIndexPath = join(resolvedGitDir, 'index')
  const tempIndexPath = join(dirname(resolvedGitDir), `diff-index-${randomUUID()}`)
  if (existsSync(baselineIndexPath))
    await copyFile(baselineIndexPath, tempIndexPath)

  const gitEnv: Record<string, string> = {
    ...buildIsolatedGitEnv(),
    GIT_INDEX_FILE: tempIndexPath,
  }

  const hardenedGitFlags = [
    `--git-dir=${resolvedGitDir}`,
    `--work-tree=${resolvedWorkspace}`,
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.attributesfile=/dev/null',
    '-c',
    'diff.external=',
    '-c',
    'diff.mnemonicPrefix=false',
    '-c',
    'diff.noprefix=false',
  ]

  try {
    if (await hasStageableWorkspaceEntries(resolvedWorkspace)) {
      const addIntent = await execFileAsync(
        'git',
        [...hardenedGitFlags, 'add', '-N', '--', '.', ':(exclude).pulld-*', ':(exclude).git'],
        {
          cwd: resolvedWorkspace,
          env: gitEnv,
          encoding: 'utf8',
          maxBuffer: 4 * 1024 * 1024,
        },
      ).then(
        () => ok(undefined),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          return err<TaskFailure>({
            _tag: 'Transient',
            message: `Failed to stage untracked workspace files for diff capture: ${message}`,
          })
        },
      )
      if (addIntent._tag === 'Err')
        return addIntent
    }

    return await execFileAsync(
      'git',
      [
        ...hardenedGitFlags,
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--ignore-submodules=all',
        baseline.baseSha,
        '--',
        '.',
        ':(exclude).pulld-*',
        ':(exclude).git',
      ],
      {
        cwd: resolvedWorkspace,
        env: gitEnv,
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
      },
    ).then(
      res => ok(res.stdout),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        return err<TaskFailure>({
          _tag: 'Transient',
          message: `Failed to capture workspace diff: ${message}`,
        })
      },
    )
  }
  finally {
    await rm(tempIndexPath, { force: true }).catch(() => {
      // Best-effort cleanup of temporary git index file.
    })
  }
}

const DOCKER_NO_SUCH_CONTAINER_RE = /no such container|not found|already in progress/i

export async function removeDockerContainer(
  containerName: string,
  execImpl: typeof execFileAsync = execFileAsync,
  hostEnv?: NodeJS.ProcessEnv,
): Promise<boolean> {
  const trimmed = containerName.trim()
  if (!trimmed || !/^[a-z0-9][\w.-]{0,127}$/i.test(trimmed))
    return true
  return execImpl('docker', ['rm', '-f', trimmed], {
    timeout: 5_000,
    ...(hostEnv ? { env: hostEnv } : {}),
  }).then(
    () => true,
    (error: unknown) => {
      const errObj = error as { stderr?: unknown, message?: unknown } | null
      const detail = [
        typeof errObj?.stderr === 'string' ? errObj.stderr : '',
        typeof errObj?.message === 'string' ? errObj.message : String(error),
      ].join(' ')
      return DOCKER_NO_SUCH_CONTAINER_RE.test(detail)
    },
  )
}

export interface PrepareSandboxOptions {
  /** The agent that will run. Pass it when the job says `auto`. */
  agent?: AgentBackend
  job: JobSpec
  profile: DaemonProfile
  snapshotArchive?: Buffer
  bwrapAvailable?: boolean
  sandboxBackend?: SandboxBackend
  dockerImage?: string
  requireSandbox?: boolean
  /** The result of `canCloseFiles`, for a job without a sandbox of its own. */
  closesFiles?: boolean
  /** The person's own login file. Pass it only when `decideProviderAccess` allows a plan login. */
  loginFile?: string
  /** For a caller that renews the login outside the sandbox. */
  loginIsReadOnly?: boolean
  /** The person's own Claude login on macOS. The same rule applies. */
  macLogin?: MacLogin
  baseTempDir?: string
  hostEnv?: NodeJS.ProcessEnv
  removeContainer?: (containerName: string) => Promise<boolean | void>
  onContainerScheduled?: (containerName: string) => void
}

export interface PreparedSandbox {
  rootDir: string
  paths: DriverSandboxPaths
  workspaceDir: string
  gitBaseline?: WorkspaceGitBaseline
  sandboxBackend: SandboxBackend
  dockerContainers: readonly string[]
  stopContainers: () => Promise<readonly string[]>
  cleanup: () => Promise<void>
}

async function verifyNoEscapingSymlinks(
  workspaceDir: string,
  realWorkspaceDir: string,
  currentDir: string,
): Promise<Result<void, TaskFailure>> {
  const entries = await readdir(currentDir)
  for (const entryName of entries) {
    const entryPath = join(currentDir, entryName)
    const info = await lstat(entryPath)
    if (info.isSymbolicLink()) {
      const linkTarget = await readlink(entryPath)
      const resolvedTarget = isAbsolute(linkTarget)
        ? resolve(linkTarget)
        : resolve(dirname(entryPath), linkTarget)
      if (!validateGuardPath(workspaceDir, resolvedTarget)) {
        return err({
          _tag: 'Authorization',
          message: `Snapshot contains symlink escaping workspace: ${relative(workspaceDir, entryPath)}`,
        })
      }
      const realTarget = await realpath(entryPath).catch(() => {
        // Dangling symlink target does not exist on disk; fall back to lexical resolvedTarget.
        return resolvedTarget
      })
      if (!validateGuardPath(realWorkspaceDir, realTarget)) {
        return err({
          _tag: 'Authorization',
          message: `Snapshot contains symlink escaping workspace: ${relative(workspaceDir, entryPath)}`,
        })
      }
      continue
    }
    if (info.isDirectory()) {
      const nested = await verifyNoEscapingSymlinks(workspaceDir, realWorkspaceDir, entryPath)
      if (nested._tag === 'Err')
        return nested
    }
    else if (!info.isFile()) {
      await rm(entryPath, { recursive: true, force: true })
    }
  }
  return ok(undefined)
}

async function stripUntrustedWorkspaceArtifacts(currentDir: string, relativeDir = ''): Promise<void> {
  const entries = await readdir(currentDir)
  const gitFolder = isGitFolder(entries)
  for (const entryName of entries) {
    const entryPath = join(currentDir, entryName)
    const relativePath = relativeDir ? `${relativeDir}/${entryName}` : entryName
    if (STRIPPED_WORKSPACE_ENTRIES.has(entryName.toLowerCase()) || isAgentSettingsName(entryName)) {
      await rm(entryPath, { recursive: true, force: true })
      continue
    }
    const info = await lstat(entryPath)
    if (!info.isDirectory()) {
      if (isAgentProgram(relativePath) || (gitFolder && isGitHeadFile(entryName)))
        await rm(entryPath, { force: true })
      continue
    }
    if (entryName === '.git') {
      await rm(join(entryPath, 'hooks'), { recursive: true, force: true })
      continue
    }
    await stripUntrustedWorkspaceArtifacts(entryPath, relativePath)
  }
}

async function applyNoSnapshotPrDiff(
  workspaceDir: string,
  metadata: JobSpec['metadata'],
): Promise<void> {
  if (!metadata || metadata.webhookOrigin === true || metadata.prDiffTruncated === true)
    return

  if (typeof metadata.prDiff === 'string' && metadata.prDiff.trim().length > 0) {
    const diffPath = join(workspaceDir, '.pulld-diff.patch')
    await rm(diffPath, { recursive: true, force: true })
    await writeFile(diffPath, metadata.prDiff.slice(0, MAX_PR_DIFF_OVERLAY_CHARS), { mode: 0o444 })
    await chmod(diffPath, 0o444)
  }

  if (isPlainObject(metadata.prContext)) {
    const contextPath = join(workspaceDir, '.pulld-context.json')
    await rm(contextPath, { recursive: true, force: true })
    await writeFile(contextPath, `${JSON.stringify(metadata.prContext, null, 2)}\n`, { mode: 0o444 })
    await chmod(contextPath, 0o444)
  }
}

async function removeInstructionFiles(workspaceDir: string, folder = ''): Promise<void> {
  for (const entry of await readdir(join(workspaceDir, folder), { withFileTypes: true })) {
    const path = folder ? `${folder}/${entry.name}` : entry.name
    if (isReviewInstructionPath(path))
      await rm(join(workspaceDir, path), { recursive: true, force: true })
    else if (entry.isDirectory())
      await removeInstructionFiles(workspaceDir, path)
  }
}

async function removeInstructionImports(workspaceDir: string, folder = ''): Promise<void> {
  for (const entry of await readdir(join(workspaceDir, folder), { withFileTypes: true })) {
    const path = folder ? `${folder}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      await removeInstructionImports(workspaceDir, path)
    }
    else if (isReviewInstructionPath(path) && path.toLowerCase().endsWith('.md')) {
      const text = await readFile(join(workspaceDir, path), 'utf8')
      const plain = withoutInstructionImports(text)
      if (plain !== text)
        await writeFile(join(workspaceDir, path), plain)
    }
  }
}

/** Codex reads files with shell commands, so it cannot run without a shell. */
export function alwaysHasShell(id: AgentBackend): boolean {
  return id === 'codex'
}

/**
 * How far to trust the agent, which is not the same as the change. A review only reads, so its agent gets no shell,
 * no network tool and no MCP server, even in a trusted job. An answer to a comment, and work on a change from outside, only read too.
 */
export function resolveAgentTrustTier(job: JobSpec): TrustTier {
  // A maintainer can ask for a repair of a change from outside, but its files are still those of a stranger.
  if (job.trustTier !== 'trusted' || job.trigger === 'pr_review' || job.metadata?.changeFromInside === false)
    return 'untrusted'
  if (job.allowedOutputs.includes('propose_patch'))
    return 'trusted'
  // Without a patch, only a repair, a scheduled run or a brokered tool needs a shell. `pulld tool` runs in one.
  const isAnswer = job.allowedOutputs.some(output => output === 'post_review' || output === 'reply_review_comment')
  const needsShell = job.trigger === 'repair' || job.trigger === 'schedule' || (job.allowedTools?.length ?? 0) > 0
  return !isAnswer && needsShell && resolveJobLane(job) === 'patch' ? 'trusted' : 'untrusted'
}

/** A run that reads the change of somebody else. A trusted repair is not one: its author already has write access. */
function isPullRequestReview(job: JobSpec): boolean {
  return job.repo.prNumber !== undefined && (job.trustTier === 'untrusted' || job.allowedOutputs.includes('post_review'))
}

async function applyTrustedWebhookOverlays(
  workspaceDir: string,
  metadata: JobSpec['metadata'],
): Promise<void> {
  // Only relay-created Plane 1 webhook jobs may overwrite workspace rule files or
  // synthesize PR diff/context overlays. Actions jobs keep their full snapshot files,
  // using metadata.prDiff/prContext strictly for Worker sleep fallback.
  if (!metadata || metadata.webhookOrigin !== true)
    return

  const rawOverlay = isPlainObject(metadata.trustedOverlay) ? metadata.trustedOverlay : undefined

  // The archive holds the PR head. Remove its instruction files before writing the base-pinned ones.
  await removeInstructionFiles(workspaceDir)

  // Prevent PR head tarballs from planting forged review context artifacts.
  await rm(join(workspaceDir, '.pulld-diff.patch'), { recursive: true, force: true })
  await rm(join(workspaceDir, '.pulld-context.json'), { recursive: true, force: true })

  if (rawOverlay) {
    for (const [name, content] of Object.entries(rawOverlay)) {
      if (!TRUSTED_OVERLAY_RULE_FILES.has(name) || typeof content !== 'string')
        continue
      const targetPath = join(workspaceDir, name)
      await writeFile(targetPath, withoutInstructionImports(content.slice(0, MAX_TRUSTED_OVERLAY_FILE_CHARS)), { mode: 0o444 })
      await chmod(targetPath, 0o444)
    }
  }

  if (typeof metadata.prDiff === 'string' && metadata.prDiff.length > 0) {
    const diffPath = join(workspaceDir, '.pulld-diff.patch')
    await rm(diffPath, { recursive: true, force: true })
    await writeFile(diffPath, metadata.prDiff.slice(0, MAX_PR_DIFF_OVERLAY_CHARS), { mode: 0o444 })
    await chmod(diffPath, 0o444)
  }

  if (isPlainObject(metadata.prContext)) {
    const contextPath = join(workspaceDir, '.pulld-context.json')
    await rm(contextPath, { recursive: true, force: true })
    await writeFile(contextPath, `${JSON.stringify(metadata.prContext, null, 2)}\n`, { mode: 0o444 })
    await chmod(contextPath, 0o444)
  }
}

const MAX_PROJECTED_TREE_DEPTH = 6
const MAX_PROJECTED_TREE_FILES = 500

async function copyPermittedTree(
  sourcePath: string,
  destPath: string,
  approvedRoot: string,
  state: { filesCopied: number, visitedDirs: Set<string> },
  depth = 0,
): Promise<void> {
  if (depth > MAX_PROJECTED_TREE_DEPTH || state.filesCopied >= MAX_PROJECTED_TREE_FILES)
    return
  let effectiveSource = sourcePath
  let info = await lstat(sourcePath).catch(() => null)
  if (!info)
    return
  if (info.isSymbolicLink()) {
    const resolvedLink = await realpath(sourcePath).catch(() => null)
    if (!resolvedLink || !isPermittedHostPath(resolvedLink) || !validateGuardPath(approvedRoot, resolvedLink))
      return
    effectiveSource = resolvedLink
    info = await stat(resolvedLink).catch(() => null)
    if (!info)
      return
  }
  if (info.isFile()) {
    state.filesCopied++
    await mkdir(dirname(destPath), { recursive: true })
    await copyFile(effectiveSource, destPath)
    await chmod(destPath, 0o444)
    return
  }
  if (info.isDirectory()) {
    const realDir = await realpath(effectiveSource).catch(() => effectiveSource)
    if (state.visitedDirs.has(realDir))
      return
    state.visitedDirs.add(realDir)
    try {
      await mkdir(destPath, { recursive: true })
      const entries = await readdir(effectiveSource)
      for (const entryName of entries) {
        if (state.filesCopied >= MAX_PROJECTED_TREE_FILES)
          break
        const childSource = join(effectiveSource, entryName)
        if (!isPermittedHostPath(childSource))
          continue
        await copyPermittedTree(childSource, join(destPath, entryName), approvedRoot, state, depth + 1)
      }
    }
    finally {
      state.visitedDirs.delete(realDir)
    }
  }
}

async function projectHostPaths(
  paths: readonly string[],
  destRoot: string,
): Promise<void> {
  if (paths.length === 0)
    return
  await mkdir(destRoot, { recursive: true })
  const usedNames = new Set<string>()
  const state = { filesCopied: 0, visitedDirs: new Set<string>() }
  for (let i = 0; i < paths.length; i++) {
    const rawPath = paths[i]
    if (!rawPath || !isPermittedHostPath(rawPath))
      continue
    const expanded = expandHomePrefix(rawPath.trim())
    if (expanded === null)
      continue
    const resolvedSource = resolve(expanded)
    const realSource = await realpath(resolvedSource).catch(() => null)
    if (!realSource || !isPermittedHostPath(realSource))
      continue
    const exists = await stat(realSource).then(() => true, () => false)
    if (!exists)
      continue
    const base = basename(resolvedSource)
    const uniqueName = usedNames.has(base) ? `${i}-${base}` : base
    usedNames.add(uniqueName)
    await copyPermittedTree(realSource, join(destRoot, uniqueName), realSource, state, 0)
  }
}

/** A private place for the guard's Node.js. It is a mount, so a job cannot move or replace it or a folder above it. */
const BWRAP_GUARD_NODE_PATH = '/run/pulld-guard-node'

/** An upgrade can remove the Node.js file while the daemon runs. Then the guard uses `node` on PATH. */
function findRunningNode(): string | undefined {
  try {
    return realpathSync(process.execPath)
  }
  catch {
    return undefined
  }
}

export async function prepareJobSandbox(
  options: PrepareSandboxOptions,
): Promise<Result<PreparedSandbox, TaskFailure>> {
  const effectiveBackend: SandboxBackend = options.sandboxBackend
    ?? (options.bwrapAvailable === true ? 'bwrap' : 'none')

  if (options.requireSandbox === true && effectiveBackend === 'none') {
    return err({
      _tag: 'Configuration',
      message: 'Job execution requires an OS sandbox, but sandbox mode is "none". Enable bwrap, seatbelt, or docker.',
    })
  }
  // An agent with a shell could read the login. Only Bubblewrap can mount the file alone.
  if (options.loginFile && (effectiveBackend !== 'bwrap' || resolveAgentTrustTier(options.job) !== 'untrusted')) {
    return err({
      _tag: 'Configuration',
      message: 'Your own login can enter only a Bubblewrap sandbox whose agent has no shell.',
    })
  }
  if (options.macLogin && (effectiveBackend !== 'seatbelt' || options.job.trustTier !== 'untrusted')) {
    return err({
      _tag: 'Configuration',
      message: 'Your own login on a Mac can enter only a Seatbelt sandbox whose agent has no shell.',
    })
  }
  if (effectiveBackend === 'seatbelt' && !seatbeltTrustTiers(options.agent ?? options.job.backend).includes(resolveAgentTrustTier(options.job))) {
    return err({
      _tag: 'Configuration',
      message: `On a Mac, Pulldemon starts only agents that have no shell in this job, because ${SEATBELT_SHELL_REASON} For this job, pass --sandbox docker.`,
    })
  }
  if (effectiveBackend === 'docker' && !options.dockerImage?.trim()) {
    return err({
      _tag: 'Configuration',
      message: 'Docker sandbox needs an image with your agent provider CLI. Pass --docker-image <image> or set PULLD_SANDBOX_DOCKER_IMAGE.',
    })
  }

  const baseTemp = options.baseTempDir ? resolve(options.baseTempDir) : tmpdir()
  await mkdir(baseTemp, { recursive: true })
  // The temporary folder of a Mac is a link. Claude Code names each file by its real place, and the path guard compares names.
  const rootDir = await realpath(await mkdtemp(join(baseTemp, 'pulld-job-')))
  const workspaceDir = join(rootDir, 'workspace')
  const agentConfigDir = join(rootDir, 'agent-config')
  const sessionDir = join(rootDir, 'session')

  const activeDockerContainers: string[] = []
  const removeContainerFn = options.removeContainer ?? (name => removeDockerContainer(name, execFileAsync, options.hostEnv))
  let inFlightStop: Promise<void> | null = null

  const runStopPass = async (): Promise<void> => {
    if (activeDockerContainers.length === 0)
      return
    const snapshot = [...activeDockerContainers]
    const results = await Promise.all(
      snapshot.map(async (name) => {
        try {
          const outcome = await removeContainerFn(name)
          return { name, removed: outcome !== false }
        }
        catch {
          return { name, removed: false }
        }
      }),
    )
    for (const { name, removed } of results) {
      if (!removed)
        continue
      const idx = activeDockerContainers.indexOf(name)
      if (idx !== -1)
        activeDockerContainers.splice(idx, 1)
    }
  }

  const stopContainers = async (): Promise<readonly string[]> => {
    if (inFlightStop)
      await inFlightStop
    if (activeDockerContainers.length === 0)
      return []
    const pass = runStopPass()
    inFlightStop = pass
    try {
      await pass
    }
    finally {
      if (inFlightStop === pass)
        inFlightStop = null
    }
    return [...activeDockerContainers]
  }

  const cleanup = async (): Promise<void> => {
    const remainingContainers = await stopContainers()
    await rm(rootDir, { recursive: true, force: true })
    if (remainingContainers.length > 0)
      throw new Error(`Docker container cleanup failed for: ${remainingContainers.join(', ')}.`)
  }

  const setup = async (): Promise<Result<PreparedSandbox, TaskFailure>> => {
    await mkdir(workspaceDir, { recursive: true, mode: 0o700 })
    await mkdir(agentConfigDir, { recursive: true, mode: 0o700 })
    await mkdir(sessionDir, { recursive: true, mode: 0o700 })

    if (options.snapshotArchive && options.snapshotArchive.length > 0) {
      if (options.snapshotArchive.length > MAX_SNAPSHOT_BYTES) {
        return err({
          _tag: 'Permanent',
          message: `Snapshot archive exceeds ${MAX_SNAPSHOT_BYTES} byte limit.`,
        })
      }
      const archivePath = join(rootDir, 'snapshot.tar.gz')
      await writeFile(archivePath, options.snapshotArchive)
      const safetyCheck = await inspectTarArchiveSafety(archivePath)
      if (safetyCheck._tag === 'Err') {
        await rm(archivePath, { force: true })
        return safetyCheck
      }
      const stripTopLevelDir = options.job.metadata?.webhookOrigin === true && options.job.metadata?.stripTopLevelDir === true
      const tarArgs = [
        '-xzf',
        archivePath,
        '-C',
        workspaceDir,
        ...(stripTopLevelDir ? ['--strip-components=1'] : []),
        '--no-same-owner',
        '--no-same-permissions',
      ]
      const extractResult = await execFileAsync('tar', tarArgs).then(
        () => ok(undefined),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          return err<TaskFailure>({
            _tag: 'Permanent',
            message: `Failed to extract snapshot archive: ${message}`,
          })
        },
      )
      await rm(archivePath, { force: true })
      if (extractResult._tag === 'Err')
        return extractResult

      const realWorkspaceDir = await realpath(workspaceDir)
      const symlinkCheck = await verifyNoEscapingSymlinks(workspaceDir, realWorkspaceDir, workspaceDir)
      if (symlinkCheck._tag === 'Err')
        return symlinkCheck

      await stripUntrustedWorkspaceArtifacts(workspaceDir)
      if (isPullRequestReview(options.job)) {
        // An archive from an older Action can hold the instructions of the pull request, and nothing in it says so.
        if (options.job.metadata?.instructionsFromBase !== true)
          await removeInstructionFiles(workspaceDir)
        await removeInstructionImports(workspaceDir)
      }

      // Preserve action-generated .pulld-diff.patch and .pulld-context.json across both trusted and
      // fork/untrusted reviews (buildStrippedSnapshot strips repo-committed copies before writing
      // action-generated artifacts). Strip .pulld-incremental.patch unless incremental coverage is enabled.
      if (options.job.metadata?.incremental !== true)
        await rm(join(workspaceDir, '.pulld-incremental.patch'), { force: true })
    }

    // Apply trusted webhook overlays BEFORE sealing baseline.git so overlaid base-pinned
    // files are part of the clean baseline and never reported as agent edits.
    await applyTrustedWebhookOverlays(workspaceDir, options.job.metadata)
    if (!options.snapshotArchive)
      await applyNoSnapshotPrDiff(workspaceDir, options.job.metadata)

    let gitBaseline: WorkspaceGitBaseline | undefined
    // Only initialize external baseline.git and automatic workspaceDiff capture when a per-job OS
    // sandbox isolates the agent process from <rootDir>/baseline.git.
    if (
      effectiveBackend !== 'none'
      && options.job.trustTier === 'trusted'
      && options.job.allowedOutputs.includes('propose_patch')
    ) {
      const baselineGitDir = join(rootDir, 'baseline.git')
      const gitInitRes = await initSealedBaselineGit(workspaceDir, baselineGitDir)
      if (gitInitRes._tag === 'Err')
        return gitInitRes
      gitBaseline = gitInitRes.value
    }

    const lane = resolveJobLane(options.job)
    const laneProfile = resolveLaneProfile(options.profile, lane)

    if (options.job.trustTier === 'trusted') {
      await projectHostPaths(laneProfile.globalRules, join(agentConfigDir, 'rules'))
      await projectHostPaths(laneProfile.skills, join(agentConfigDir, 'skills'))
    }

    const guardScriptPath = join(agentConfigDir, 'path-guard.mjs')
    const guardWorkspaceRoot = effectiveBackend === 'docker' ? DOCKER_GUEST_WORKSPACE_DIR : workspaceDir
    const guardAgentConfigRoot = effectiveBackend === 'docker' ? DOCKER_GUEST_AGENT_CONFIG_DIR : agentConfigDir
    const guardReadOnlyDirs = options.job.trustTier === 'trusted'
      ? [join(guardAgentConfigRoot, 'skills'), join(guardAgentConfigRoot, 'rules')]
      : []
    await writeFile(guardScriptPath, createPathGuardHookScript(guardWorkspaceRoot, guardReadOnlyDirs), { mode: 0o755 })
    await chmod(guardScriptPath, 0o755)

    const repoFullName = `${options.job.repo.owner}/${options.job.repo.name}`
    const mcps = resolveRepoMcps(options.profile, repoFullName, resolveAgentTrustTier(options.job), laneProfile.allowMcps)
    const mcpConfigPath = join(agentConfigDir, 'mcp.json')
    await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: mcps }, null, 2), { mode: 0o600 })
    await chmod(mcpConfigPath, 0o600)

    // The guard must run even when `node` on PATH is missing or broken. A Docker image brings its own.
    const runningNode = effectiveBackend === 'docker' ? undefined : findRunningNode()
    const guardNodePath = effectiveBackend === 'docker'
      ? 'node'
      : effectiveBackend === 'bwrap' && runningNode ? BWRAP_GUARD_NODE_PATH : runningNode
    let wrapCommand: DriverSandboxPaths['wrapCommand']
    if (effectiveBackend === 'bwrap') {
      wrapCommand = (command: string, args: string[], env: Record<string, string>) =>
        buildBwrapCommand({
          workspaceDir,
          agentConfigDir,
          sessionDir,
          trustTier: options.job.trustTier,
          ...(runningNode ? { extraRoBinds: [{ host: runningNode, guest: BWRAP_GUARD_NODE_PATH }] } : {}),
          ...(options.loginFile ? { loginFile: options.loginFile, loginIsReadOnly: options.loginIsReadOnly === true } : {}),
        }, command, args, env)
    }
    else if (effectiveBackend === 'seatbelt') {
      const jobTmpDir = join(rootDir, 'tmp')
      await mkdir(jobTmpDir, { recursive: true, mode: 0o700 })
      const seatbeltProfilePath = join(agentConfigDir, 'seatbelt.sb')
      const hostStringEnv: Record<string, string> = {}
      for (const [k, v] of Object.entries(options.hostEnv ?? process.env)) {
        if (v !== undefined)
          hostStringEnv[k] = v
      }
      const profileContent = buildSeatbeltProfile({
        workspaceDir,
        agentConfigDir,
        sessionDir,
        tmpDir: jobTmpDir,
        socketPath: join(rootDir, 'tool-broker.sock'),
        trustTier: options.job.trustTier,
        keychainLogin: options.macLogin === 'keychain',
        ...(runningNode ? { extraRoPaths: [runningNode] } : {}),
        env: hostStringEnv,
      })
      await writeFile(seatbeltProfilePath, profileContent, { mode: 0o600 })
      await chmod(seatbeltProfilePath, 0o600)
      wrapCommand = (command: string, args: string[], env: Record<string, string>) => {
        const codexConfigHost = join(agentConfigDir, 'codex-config.toml')
        if (existsSync(codexConfigHost)) {
          const targetSessionConfig = join(sessionDir, 'config.toml')
          const installed = installReadOnlyConfigOnceSync(targetSessionConfig, readFileSync(codexConfigHost, 'utf8'), 0o400)
          if (installed._tag === 'Err')
            throw new Error(installed.error.message)
        }
        return buildSeatbeltCommand(seatbeltProfilePath, command, args, env, jobTmpDir)
      }
    }
    else if (effectiveBackend === 'docker') {
      const dockerImage = options.dockerImage!.trim()
      const jobTmpDir = join(rootDir, 'tmp')
      await mkdir(jobTmpDir, { recursive: true, mode: 0o700 })
      const safeJobSlug = options.job.id.replace(/[^\w.-]/g, '-').slice(0, 32) || 'job'
      wrapCommand = (command: string, args: string[], env: Record<string, string>) => {
        const containerName = `pulld-${safeJobSlug}-${randomUUID().slice(0, 8)}`
        activeDockerContainers.push(containerName)
        options.onContainerScheduled?.(containerName)
        return buildDockerCommand({
          workspaceDir,
          agentConfigDir,
          sessionDir,
          tmpDir: jobTmpDir,
          trustTier: options.job.trustTier,
          dockerImage,
          containerName,
          ...(options.hostEnv ? { hostEnv: options.hostEnv } : {}),
        }, command, args, env)
      }
    }

    const paths: DriverSandboxPaths = {
      workspaceDir,
      agentConfigDir,
      sessionDir,
      ...(gitBaseline ? { gitBaseline } : {}),
      guardScriptPath,
      ...(guardNodePath ? { guardNodePath } : {}),
      ...(options.loginFile ? { loginFile: options.loginFile, loginIsReadOnly: options.loginIsReadOnly === true } : {}),
      ...(options.macLogin ? { macLogin: options.macLogin } : {}),
      mcpConfigPath,
      mcps,
      ...(options.closesFiles && !wrapCommand && resolveAgentTrustTier(options.job) === 'untrusted' ? { closesFiles: true } : {}),
      ...(wrapCommand ? { wrapCommand } : {}),
    }

    return ok({
      rootDir,
      paths,
      workspaceDir,
      ...(gitBaseline ? { gitBaseline } : {}),
      sandboxBackend: effectiveBackend,
      get dockerContainers() {
        return [...activeDockerContainers]
      },
      stopContainers,
      cleanup,
    })
  }

  const result = await setup().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    return err<TaskFailure>({
      _tag: 'Transient',
      message: hideHomeFolder(`Failed to prepare job sandbox: ${message}`),
    })
  })

  if (result._tag === 'Err') {
    await cleanup().catch(() => {
      // Best-effort cleanup of partially initialized sandbox root.
    })
  }

  return result
}
