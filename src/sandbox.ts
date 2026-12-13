import type { DriverSandboxPaths } from './drivers/types.ts'
import type { DaemonProfile } from './profile.ts'
import type { JobSpec, TrustTier } from './protocol.ts'
import type { Result, TaskFailure } from './types.ts'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { resolveRepoMcps } from './profile.ts'
import { MAX_SNAPSHOT_BYTES } from './protocol.ts'
import { err, ok } from './types.ts'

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
])

const FORBIDDEN_SYSTEM_PREFIXES: readonly string[] = [
  '/proc',
  '/sys',
  '/etc',
  '/root',
  '/run',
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

const STRIPPED_WORKSPACE_ENTRIES = new Set<string>([
  '.claude',
  '.codex',
  '.opencode',
  '.gemini',
  '.mcp.json',
  'opencode.json',
  'opencode.jsonc',
  '.gitmodules',
  '.env',
])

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

export function createPathGuardHookScript(workspaceDir: string): string {
  const resolvedWorkspace = resolve(workspaceDir)
  return `#!/usr/bin/env node
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

const WORKSPACE_DIR = ${JSON.stringify(resolvedWorkspace)}
const INSPECTED_FIELDS = ['file_path', 'path', 'pattern']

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

function validateGuardPath(baseDir, requestedPath) {
  if (typeof requestedPath !== 'string') return false
  const trimmed = requestedPath.trim()
  if (trimmed.length === 0 || trimmed.includes('\\0')) return false
  const expanded = expandHomePrefix(trimmed)
  if (expanded === null) return false
  const base = resolve(baseDir)
  const target = resolve(base, expanded)
  const rel = relative(base, target)
  if (rel === '') return true
  if (rel === '..' || rel.startsWith(\`..\${sep}\`) || rel.startsWith('../') || isAbsolute(rel)) return false
  return true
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

const toolInput = payload && typeof payload === 'object' ? payload.tool_input : null
if (toolInput && typeof toolInput === 'object') {
  for (const field of INSPECTED_FIELDS) {
    const candidate = toolInput[field]
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      if (!validateGuardPath(WORKSPACE_DIR, candidate)) {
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

export const DEFAULT_SANDBOX_DOCKER_IMAGE = 'pulld-daemon:latest'

export interface DetectSandboxBackendOptions {
  requested?: SandboxBackend | 'auto'
  platform?: NodeJS.Platform
  probeExec?: (command: string, args: string[]) => boolean
  unsafeNoSandbox?: boolean
  outerSandbox?: boolean
}

function defaultSandboxProbe(command: string, args: string[]): boolean {
  try {
    execFileSync(command, args, { stdio: 'ignore', timeout: 2000 })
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
      message: 'Sandbox backend "none" requires --unsafe-no-sandbox (or PULLD_UNSAFE_NO_SANDBOX=1) or PULLD_OUTER_SANDBOX=1.',
    })
  }

  if (requested === 'bwrap') {
    if (platform !== 'linux') {
      return err({
        _tag: 'Configuration',
        message: 'Bubblewrap (bwrap) sandbox is only supported on Linux. Use --sandbox seatbelt on macOS or --sandbox docker.',
      })
    }
    if (probe('bwrap', ['--unshare-pid', '--ro-bind', '/', '/', 'true']))
      return ok('bwrap')
    return err({
      _tag: 'Configuration',
      message: 'Requested sandbox backend "bwrap" is unavailable. Install bubblewrap or run inside an outer sandbox with PULLD_OUTER_SANDBOX=1.',
    })
  }

  if (requested === 'seatbelt') {
    if (platform !== 'darwin') {
      return err({
        _tag: 'Configuration',
        message: 'Seatbelt (sandbox-exec) sandbox is only supported on macOS. Use --sandbox bwrap on Linux or --sandbox docker.',
      })
    }
    if (probe('sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']))
      return ok('seatbelt')
    return err({
      _tag: 'Configuration',
      message: 'Requested sandbox backend "seatbelt" (sandbox-exec) is unavailable on this host.',
    })
  }

  if (requested === 'docker') {
    if (probe('docker', ['info', '--format', '{{.ServerVersion}}']))
      return ok('docker')
    return err({
      _tag: 'Configuration',
      message: 'Requested sandbox backend "docker" is unavailable. Start the Docker daemon or choose another sandbox backend.',
    })
  }

  // requested === 'auto'
  if (outerSandbox)
    return ok('none')

  if (platform === 'linux' && probe('bwrap', ['--unshare-pid', '--ro-bind', '/', '/', 'true']))
    return ok('bwrap')

  if (platform === 'darwin' && probe('sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']))
    return ok('seatbelt')

  if (unsafeNoSandbox)
    return ok('none')

  return err({
    _tag: 'Configuration',
    message: 'No OS sandbox is available. Install bubblewrap (Linux), run on macOS with sandbox-exec, use --sandbox docker, or set PULLD_OUTER_SANDBOX=1 inside a hardened container. Pass --unsafe-no-sandbox (or PULLD_UNSAFE_NO_SANDBOX=1) only for local development.',
  })
}

export interface BwrapOptions {
  workspaceDir: string
  agentConfigDir: string
  sessionDir?: string
  trustTier: TrustTier
  extraRoBinds?: ReadonlyArray<{ host: string, guest?: string }>
  writableAuthDirs?: ReadonlyArray<string>
  unshareNet?: boolean
}

export interface SeatbeltOptions {
  workspaceDir: string
  agentConfigDir: string
  sessionDir?: string
  trustTier: TrustTier
  writableAuthDirs?: ReadonlyArray<string>
  unshareNet?: boolean
  homeDir?: string
}

export interface DockerSandboxOptions {
  workspaceDir: string
  agentConfigDir: string
  sessionDir?: string
  trustTier: TrustTier
  dockerImage?: string
  extraRoBinds?: ReadonlyArray<{ host: string, guest?: string }>
  writableAuthDirs?: ReadonlyArray<string>
  unshareNet?: boolean
}

function isCoveredByPathPrefix(candidate: string, prefix: string): boolean {
  const normCandidate = normalizePosix(candidate)
  const normPrefix = normalizePosix(prefix)
  return normCandidate === normPrefix || normCandidate.startsWith(`${normPrefix}/`)
}

function collectPermittedToolRoBinds(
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
    if (protectedRoots.some(root => isCoveredByPathPrefix(root, candidate)))
      continue
    binds.push(candidate)
    covered.push(candidate)
  }
  return binds
}

export function buildBwrapCommand(
  options: BwrapOptions,
  command: string,
  args: string[],
  env: Record<string, string>,
): { command: string, args: string[], env: Record<string, string> } {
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

  for (const toolDir of collectPermittedToolRoBinds(env, coveredPrefixes, protectedRoots))
    bwrapArgs.push('--ro-bind', toolDir, toolDir)

  const nextEnv: Record<string, string> = { ...env }
  const pnpmHome = nextEnv.PNPM_HOME?.trim()
  if (pnpmHome && isPermittedHostPath(pnpmHome)) {
    const pathEntries = (nextEnv.PATH ?? '').split(':').filter(Boolean)
    if (!pathEntries.includes(pnpmHome))
      nextEnv.PATH = [pnpmHome, ...pathEntries].join(':')
  }

  bwrapArgs.push('--chdir', resolvedWorkspace, '--', command, ...args)

  return {
    command: 'bwrap',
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
  '.git-credentials',
  '.gitconfig',
  '.netrc',
]

function escapeSeatbeltString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

export function buildSeatbeltProfile(options: SeatbeltOptions): string {
  const resolvedHome = resolve(options.homeDir ?? getEffectiveHome())
  const resolvedWorkspace = resolve(options.workspaceDir)
  const resolvedTemp = resolve(tmpdir())

  const writableSubpaths = new Set<string>([
    resolvedWorkspace,
    '/tmp',
    '/private/tmp',
    '/dev',
    resolvedTemp,
  ])

  const tryAddRealpath = (candidate: string): void => {
    try {
      const real = realpathSync(candidate)
      if (real !== '/' && real !== resolvedHome)
        writableSubpaths.add(real)
    }
    catch {
      // Path may not exist yet (e.g. unit test fixtures); lexical path is still included.
    }
  }
  tryAddRealpath(resolvedWorkspace)
  tryAddRealpath(resolvedTemp)

  if (options.sessionDir && options.sessionDir.trim().length > 0) {
    const resolvedSession = resolve(options.sessionDir)
    if (resolvedSession !== '/' && resolvedSession !== resolvedHome) {
      writableSubpaths.add(resolvedSession)
      tryAddRealpath(resolvedSession)
    }
  }

  if (options.writableAuthDirs) {
    for (const authDir of options.writableAuthDirs) {
      const resolvedAuth = resolve(authDir)
      if (resolvedAuth === '/' || resolvedAuth === resolvedHome)
        continue
      writableSubpaths.add(resolvedAuth)
      tryAddRealpath(resolvedAuth)
    }
  }

  const lines: string[] = [
    '(version 1)',
    '(allow default)',
    '(deny file-read*',
  ]

  for (const relPath of SEATBELT_DENIED_HOME_SUBPATHS) {
    const fullPath = join(resolvedHome, relPath)
    lines.push(`  (subpath "${escapeSeatbeltString(fullPath)}")`)
  }
  lines.push(')')

  if (options.unshareNet === true)
    lines.push('(deny network*)')

  lines.push('(deny file-write*)')
  lines.push('(allow file-write*')
  for (const subpath of writableSubpaths)
    lines.push(`  (subpath "${escapeSeatbeltString(subpath)}")`)
  lines.push(')')

  return `${lines.join('\n')}\n`
}

export function buildSeatbeltCommand(
  profilePath: string,
  command: string,
  args: string[],
  env: Record<string, string>,
): { command: string, args: string[], env: Record<string, string> } {
  return {
    command: 'sandbox-exec',
    args: ['-f', resolve(profilePath), command, ...args],
    env: { ...env },
  }
}

const DOCKER_EXCLUDED_HOST_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PWD',
  'OLDPWD',
])

export function buildDockerCommand(
  options: DockerSandboxOptions,
  command: string,
  args: string[],
  env: Record<string, string>,
): { command: string, args: string[], env: Record<string, string> } {
  const resolvedWorkspace = resolve(options.workspaceDir)
  const resolvedAgentConfig = resolve(options.agentConfigDir)
  const resolvedHome = resolve(getEffectiveHome())
  const image = options.dockerImage?.trim() || DEFAULT_SANDBOX_DOCKER_IMAGE

  const dockerArgs: string[] = [
    'run',
    '--rm',
    '-i',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid',
  ]

  if (options.unshareNet === true)
    dockerArgs.push('--network=none')

  dockerArgs.push('-v', `${resolvedWorkspace}:${resolvedWorkspace}:rw`)
  dockerArgs.push('-v', `${resolvedAgentConfig}:${resolvedAgentConfig}:ro`)

  if (options.sessionDir && options.sessionDir.trim().length > 0) {
    const resolvedSession = resolve(options.sessionDir)
    if (resolvedSession !== '/' && resolvedSession !== resolvedHome)
      dockerArgs.push('-v', `${resolvedSession}:${resolvedSession}:rw`)
  }

  if (options.extraRoBinds) {
    for (const bind of options.extraRoBinds) {
      const hostPath = resolve(bind.host)
      if (hostPath === '/' || hostPath === resolvedHome)
        continue
      const guestPath = bind.guest ? resolve(bind.guest) : hostPath
      dockerArgs.push('-v', `${hostPath}:${guestPath}:ro`)
    }
  }

  if (options.writableAuthDirs) {
    for (const authDir of options.writableAuthDirs) {
      const resolvedAuth = resolve(authDir)
      if (resolvedAuth === '/' || resolvedAuth === resolvedHome)
        continue
      dockerArgs.push('-v', `${resolvedAuth}:${resolvedAuth}:rw`)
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
    dockerArgs.push('-v', `${resolvedSocket}:${resolvedSocket}:rw`)
  }

  for (const [key, value] of Object.entries(env)) {
    if (DOCKER_EXCLUDED_HOST_ENV_KEYS.has(key))
      continue
    dockerArgs.push('-e', `${key}=${value}`)
  }

  dockerArgs.push('-w', resolvedWorkspace, image, command, ...args)

  return {
    command: 'docker',
    args: dockerArgs,
    env: { ...env },
  }
}

function buildIsolatedGitEnv(): Record<string, string> {
  const clean: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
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
  return clean
}

async function initSealedBaselineGit(workspaceDir: string): Promise<Result<void, TaskFailure>> {
  const gitEnv = buildIsolatedGitEnv()
  const runGit = (gitArgs: string[]): Promise<Result<string, TaskFailure>> =>
    execFileAsync('git', gitArgs, {
      cwd: workspaceDir,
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

  await rm(join(workspaceDir, '.git'), { recursive: true, force: true })

  const initRes = await runGit(['init', '-q'])
  if (initRes._tag === 'Err')
    return initRes

  await rm(join(workspaceDir, '.git', 'hooks'), { recursive: true, force: true })

  const excludeDir = join(workspaceDir, '.git', 'info')
  await mkdir(excludeDir, { recursive: true })
  await writeFile(join(excludeDir, 'exclude'), '.pulld-*\n', 'utf8')

  for (const configArgs of [
    ['config', 'core.hooksPath', '/dev/null'],
    ['config', 'commit.gpgsign', 'false'],
    ['config', 'user.name', 'pulld'],
    ['config', 'user.email', 'pulld@localhost'],
  ]) {
    const cfgRes = await runGit(configArgs)
    if (cfgRes._tag === 'Err')
      return cfgRes
  }

  const addRes = await runGit(['-c', 'core.hooksPath=/dev/null', 'add', '-A'])
  if (addRes._tag === 'Err')
    return addRes

  const commitRes = await runGit([
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'pulld-baseline',
    '--no-verify',
    '--no-gpg-sign',
    '--allow-empty',
  ])
  if (commitRes._tag === 'Err')
    return commitRes

  return ok(undefined)
}

export async function captureWorkspaceDiff(workspaceDir: string): Promise<Result<string, TaskFailure>> {
  const resolvedWorkspace = resolve(workspaceDir)
  if (!existsSync(join(resolvedWorkspace, '.git')))
    return ok('')

  const gitEnv = buildIsolatedGitEnv()
  const addIntent = await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', 'add', '-N', '.'], {
    cwd: resolvedWorkspace,
    env: gitEnv,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  }).then(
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

  return execFileAsync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', 'diff', 'HEAD', '--', '.', ':(exclude).pulld-*'],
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

export interface PrepareSandboxOptions {
  job: JobSpec
  profile: DaemonProfile
  snapshotArchive?: Buffer
  bwrapAvailable?: boolean
  sandboxBackend?: SandboxBackend
  dockerImage?: string
  requireSandbox?: boolean
  baseTempDir?: string
}

export interface PreparedSandbox {
  rootDir: string
  paths: DriverSandboxPaths
  workspaceDir: string
  sandboxBackend: SandboxBackend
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

async function stripUntrustedWorkspaceArtifacts(currentDir: string): Promise<void> {
  const entries = await readdir(currentDir)
  for (const entryName of entries) {
    const entryPath = join(currentDir, entryName)
    if (STRIPPED_WORKSPACE_ENTRIES.has(entryName)) {
      await rm(entryPath, { recursive: true, force: true })
      continue
    }
    const info = await lstat(entryPath)
    if (!info.isDirectory())
      continue
    if (entryName === '.git') {
      await rm(join(entryPath, 'hooks'), { recursive: true, force: true })
      continue
    }
    await stripUntrustedWorkspaceArtifacts(entryPath)
  }
}

async function copyPermittedTree(sourcePath: string, destPath: string): Promise<void> {
  const info = await lstat(sourcePath)
  if (info.isSymbolicLink())
    return
  if (info.isFile()) {
    await mkdir(dirname(destPath), { recursive: true })
    await copyFile(sourcePath, destPath)
    await chmod(destPath, 0o444)
    return
  }
  if (info.isDirectory()) {
    await mkdir(destPath, { recursive: true })
    const entries = await readdir(sourcePath)
    for (const entryName of entries) {
      const childSource = join(sourcePath, entryName)
      if (!isPermittedHostPath(childSource))
        continue
      await copyPermittedTree(childSource, join(destPath, entryName))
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
  for (let i = 0; i < paths.length; i++) {
    const rawPath = paths[i]
    if (!rawPath || !isPermittedHostPath(rawPath))
      continue
    const expanded = expandHomePrefix(rawPath.trim())
    if (expanded === null)
      continue
    const resolvedSource = resolve(expanded)
    const exists = await stat(resolvedSource).then(() => true, () => false)
    if (!exists)
      continue
    const base = basename(resolvedSource)
    const uniqueName = usedNames.has(base) ? `${i}-${base}` : base
    usedNames.add(uniqueName)
    await copyPermittedTree(resolvedSource, join(destRoot, uniqueName))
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
      message: 'OS sandbox is required to run jobs, but sandboxBackend is "none".',
    })
  }

  const baseTemp = options.baseTempDir ? resolve(options.baseTempDir) : tmpdir()
  await mkdir(baseTemp, { recursive: true })
  const rootDir = await mkdtemp(join(baseTemp, 'pulld-job-'))
  const workspaceDir = join(rootDir, 'workspace')
  const agentConfigDir = join(rootDir, 'agent-config')
  const sessionDir = join(rootDir, 'session')

  const cleanup = async (): Promise<void> => {
    await rm(rootDir, { recursive: true, force: true })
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
      const extractResult = await execFileAsync('tar', [
        '-xzf',
        archivePath,
        '-C',
        workspaceDir,
        '--no-same-owner',
        '--no-same-permissions',
      ]).then(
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
    }

    let hasBaselineGit = false
    if (options.job.trustTier === 'trusted' && options.job.allowedOutputs.includes('propose_patch')) {
      const gitInitRes = await initSealedBaselineGit(workspaceDir)
      if (gitInitRes._tag === 'Err')
        return gitInitRes
      hasBaselineGit = true
    }

    await projectHostPaths(options.profile.globalRules, join(agentConfigDir, 'rules'))
    await projectHostPaths(options.profile.skills, join(agentConfigDir, 'skills'))

    const guardScriptPath = join(agentConfigDir, 'path-guard.mjs')
    await writeFile(guardScriptPath, createPathGuardHookScript(workspaceDir), { mode: 0o755 })
    await chmod(guardScriptPath, 0o755)

    const repoFullName = `${options.job.repo.owner}/${options.job.repo.name}`
    const mcps = resolveRepoMcps(options.profile, repoFullName, options.job.trustTier)
    const mcpConfigPath = join(agentConfigDir, 'mcp.json')
    await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: mcps }, null, 2), { mode: 0o600 })
    await chmod(mcpConfigPath, 0o600)

    let wrapCommand: DriverSandboxPaths['wrapCommand']
    if (effectiveBackend === 'bwrap') {
      wrapCommand = (command: string, args: string[], env: Record<string, string>) =>
        buildBwrapCommand({
          workspaceDir,
          agentConfigDir,
          sessionDir,
          trustTier: options.job.trustTier,
        }, command, args, env)
    }
    else if (effectiveBackend === 'seatbelt') {
      const seatbeltProfilePath = join(agentConfigDir, 'seatbelt.sb')
      const profileContent = buildSeatbeltProfile({
        workspaceDir,
        agentConfigDir,
        sessionDir,
        trustTier: options.job.trustTier,
      })
      await writeFile(seatbeltProfilePath, profileContent, { mode: 0o600 })
      await chmod(seatbeltProfilePath, 0o600)
      wrapCommand = (command: string, args: string[], env: Record<string, string>) =>
        buildSeatbeltCommand(seatbeltProfilePath, command, args, env)
    }
    else if (effectiveBackend === 'docker') {
      wrapCommand = (command: string, args: string[], env: Record<string, string>) =>
        buildDockerCommand({
          workspaceDir,
          agentConfigDir,
          sessionDir,
          trustTier: options.job.trustTier,
          ...(options.dockerImage ? { dockerImage: options.dockerImage } : {}),
        }, command, args, env)
    }

    const paths: DriverSandboxPaths = {
      workspaceDir,
      agentConfigDir,
      sessionDir,
      hasBaselineGit,
      guardScriptPath,
      mcpConfigPath,
      mcps,
      ...(wrapCommand ? { wrapCommand } : {}),
    }

    return ok({
      rootDir,
      paths,
      workspaceDir,
      sandboxBackend: effectiveBackend,
      cleanup,
    })
  }

  const result = await setup().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    return err<TaskFailure>({
      _tag: 'Transient',
      message: `Failed to prepare job sandbox: ${message}`,
    })
  })

  if (result._tag === 'Err')
    await cleanup()

  return result
}
