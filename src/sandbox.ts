import type { DriverSandboxPaths } from './drivers/types.ts'
import type { DaemonProfile } from './profile.ts'
import type { JobSpec, TrustTier } from './protocol.ts'
import type { Result, TaskFailure } from './types.ts'
import { execFile } from 'node:child_process'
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
import { TRUSTED_RULE_FILES } from './advisory/index.ts'
import { resolveRepoMcps } from './profile.ts'
import { MAX_SNAPSHOT_BYTES } from './protocol.ts'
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
  for (const field of INSPECTED_FIELDS) {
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

export interface BwrapOptions {
  workspaceDir: string
  agentConfigDir: string
  trustTier: TrustTier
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

export interface PrepareSandboxOptions {
  job: JobSpec
  profile: DaemonProfile
  snapshotArchive?: Buffer
  bwrapAvailable?: boolean
  baseTempDir?: string
}

export interface PreparedSandbox {
  paths: DriverSandboxPaths
  workspaceDir: string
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

  // Wipe untrusted root rule files from the extracted PR head before writing base-pinned overlays.
  for (const ruleFile of TRUSTED_OVERLAY_RULE_FILES)
    await rm(join(workspaceDir, ruleFile), { recursive: true, force: true })

  // Prevent PR head tarballs from planting forged review context artifacts.
  await rm(join(workspaceDir, '.pulld-diff.patch'), { recursive: true, force: true })
  await rm(join(workspaceDir, '.pulld-context.json'), { recursive: true, force: true })

  if (rawOverlay) {
    for (const [name, content] of Object.entries(rawOverlay)) {
      if (!TRUSTED_OVERLAY_RULE_FILES.has(name) || typeof content !== 'string')
        continue
      const targetPath = join(workspaceDir, name)
      await writeFile(targetPath, content.slice(0, MAX_TRUSTED_OVERLAY_FILE_CHARS), { mode: 0o444 })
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

export async function prepareJobSandbox(
  options: PrepareSandboxOptions,
): Promise<Result<PreparedSandbox, TaskFailure>> {
  const baseTemp = options.baseTempDir ? resolve(options.baseTempDir) : tmpdir()
  await mkdir(baseTemp, { recursive: true })
  const rootDir = await mkdtemp(join(baseTemp, 'pulld-job-'))
  const workspaceDir = join(rootDir, 'workspace')
  const agentConfigDir = join(rootDir, 'agent-config')

  const cleanup = async (): Promise<void> => {
    await rm(rootDir, { recursive: true, force: true })
  }

  const setup = async (): Promise<Result<PreparedSandbox, TaskFailure>> => {
    await mkdir(workspaceDir, { recursive: true, mode: 0o700 })
    await mkdir(agentConfigDir, { recursive: true, mode: 0o700 })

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
    }

    await applyTrustedWebhookOverlays(workspaceDir, options.job.metadata)

    if (options.job.trustTier === 'trusted') {
      await projectHostPaths(options.profile.globalRules, join(agentConfigDir, 'rules'))
      await projectHostPaths(options.profile.skills, join(agentConfigDir, 'skills'))
    }

    const guardScriptPath = join(agentConfigDir, 'path-guard.mjs')
    const guardReadOnlyDirs = options.job.trustTier === 'trusted'
      ? [join(agentConfigDir, 'skills'), join(agentConfigDir, 'rules')]
      : []
    await writeFile(guardScriptPath, createPathGuardHookScript(workspaceDir, guardReadOnlyDirs), { mode: 0o755 })
    await chmod(guardScriptPath, 0o755)

    const repoFullName = `${options.job.repo.owner}/${options.job.repo.name}`
    const mcps = resolveRepoMcps(options.profile, repoFullName, options.job.trustTier)
    const mcpConfigPath = join(agentConfigDir, 'mcp.json')
    await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: mcps }, null, 2), { mode: 0o644 })

    const wrapCommand = options.bwrapAvailable === true
      ? (command: string, args: string[], env: Record<string, string>) =>
          buildBwrapCommand({
            workspaceDir,
            agentConfigDir,
            trustTier: options.job.trustTier,
          }, command, args, env)
      : undefined

    const paths: DriverSandboxPaths = {
      workspaceDir,
      agentConfigDir,
      guardScriptPath,
      mcpConfigPath,
      mcps,
      ...(wrapCommand ? { wrapCommand } : {}),
    }

    return ok({
      paths,
      workspaceDir,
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
