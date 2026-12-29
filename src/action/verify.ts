import type { NestedRepository } from '../git-folders.ts'
import type { ManifestDependencySpecs, WorkspaceLockfileConfig } from '../manifest-guard.ts'
import type { SafeOutputProposal } from '../protocol.ts'
import type { Result } from '../types.ts'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, posix as posixPath, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { isCleanupProblem, withSubmodules } from '../git-folders.ts'
import { parseRepositoryName } from '../github-auth.ts'
import { checkCommandPath, machineEnv, machineProgram } from '../machine-program.ts'
import {
  checkManifestChange,
  discoverWorkspaceImporters,
  extractLockfileBaselineImporters,
  extractManifestDependencySpecs,
  extractNpmLockfileBaselineImporters,
  extractNpmWorkspacePatterns,
  extractPnpmWorkspacePatterns,
  extractWorkspaceLockfileConfig,
  hasPackageDependencyChanges,
  hasWorkspaceConfigChanges,
  isGuardedManifestPath,
  matchWorkspaceMember,
  resolvePathThroughSymlinks,
  resolveSymlinkAliasedPaths,
} from '../manifest-guard.ts'
import { probeBwrapAvailable } from '../process-runner.ts'
import { isProtectedPath } from '../profile.ts'
import { gitHubLogin, projectGitArgs, projectGitEnv } from '../project-git.ts'
import { isValidGitBranchRef } from '../protocol.ts'
import { resolvePatchBranchName } from '../publisher.ts'
import { FORBIDDEN_HOST_SUFFIXES } from '../sandbox.ts'
import { err, ok } from '../types.ts'

const execFileAsync = promisify(execFile)

export interface PatchVerifyFreezeKeyInput {
  verifyCommand: string
  headSha: string
  destinationBranch: string
  targetPrNumber?: number
  branchName?: string
  baseBranch?: string
  title: string
  body: string
  draft?: boolean
  remoteBaseRef?: string
  pinnedBaseSha?: string
  ancestorDiffs: readonly string[]
  patchDiff: string
  protectedPaths?: readonly string[]
  requireBwrap?: boolean
  allowPushToPrBranch?: boolean
}

/**
 * Computes a deterministic cache key for a verified patch so an unchanged patch
 * that already passed verification in an earlier round can stay frozen across retries.
 *
 * Scopes the key to the full proposal identity and resolved destination so two patches
 * targeting different destinations or fields never collide, and returns `null` for
 * unpinned remote base branches because their remote tip could move between rounds.
 */
export function computePatchVerifyFreezeKey(input: PatchVerifyFreezeKeyInput): string | null {
  if (input.remoteBaseRef !== undefined && !input.pinnedBaseSha)
    return null
  const baseKey = input.remoteBaseRef !== undefined
    ? `remote:${input.remoteBaseRef}@${input.pinnedBaseSha}`
    : `local:${input.headSha}`
  const hash = createHash('sha256')
  hash.update(JSON.stringify([
    input.verifyCommand,
    baseKey,
    input.destinationBranch,
    input.targetPrNumber ?? null,
    input.branchName ?? null,
    input.baseBranch ?? null,
    input.title,
    input.body,
    input.draft ?? null,
    input.ancestorDiffs,
    input.patchDiff,
    [...(input.protectedPaths ?? [])].sort(),
    input.requireBwrap === true,
    input.allowPushToPrBranch === true,
  ]))
  return hash.digest('hex')
}

export interface VerifyRoundSummary {
  round: number
  passed: boolean
  outputTail: string
}

export interface VerifyExecutionInput {
  round: number
  proposal: Extract<SafeOutputProposal, { type: 'propose_patch' }>
  /** Earlier patches in the same round forming the ancestor chain when `proposal.baseBranch` stacks on them. */
  ancestorProposals?: readonly Extract<SafeOutputProposal, { type: 'propose_patch' }>[]
  /** Remote base branch to fetch and check out before applying patches when stacking on an existing remote branch. */
  baseRef?: string
  /** Exact commit SHA already resolved for `baseRef` earlier in this verification batch (prevents re-fetching). */
  pinnedBaseSha?: string
  /** Repository slug (`owner/name`) used to construct the canonical HTTPS GitHub fetch URL when `gitAuthToken` is set. */
  repository?: string
  /** GitHub server origin (defaults to `https://github.com`) used to scope authenticated fetches. */
  githubServerUrl?: string
  /** Optional read-only GitHub auth token used only for authenticated `git fetch` of private remote base branches. */
  gitAuthToken?: string
  /** Extra repository-configured protected path globs (in addition to built-in protected paths). */
  protectedPaths?: readonly string[]
  verifyCommand: string
  workspaceDir: string
  bwrapAvailable?: boolean
  /** Fail closed when Bubblewrap PID namespace isolation is unavailable (enabled by GitHub Actions workflows). */
  requireBwrap?: boolean
  /** Install JS workspace dependencies lazily on the clean base commit when `node_modules` is missing. Defaults to false. */
  ensureDeps?: boolean
  /** Allow outbound network access inside Bubblewrap during patched verify runs. Defaults to false (--unshare-net). */
  allowNetwork?: boolean
  onLog?: (line: string) => void
  signal?: AbortSignal
}

export interface EnsureVerifyDependenciesOptions {
  env?: NodeJS.ProcessEnv
  bwrapAvailable?: boolean
  signal?: AbortSignal
  log?: (line: string) => void
  exec?: (
    file: string,
    args: readonly string[],
    options: { cwd: string, env: Record<string, string>, maxBuffer: number, signal?: AbortSignal },
  ) => Promise<{ stdout: string, stderr: string }>
}

export interface VerifyExecutionResult {
  passed: boolean
  output: string
  /** Resolved commit SHA of `baseRef` when verifying against a remote stack base. */
  resolvedBaseSha?: string
}

export interface BuildVerifyEnvOptions {
  /** When true (bwrap read-only rootfs), redirect cache/store/state dirs to writable /tmp. */
  isolated?: boolean
}

export interface BuildVerifyInvocationOptions {
  /** Host environment used to locate HOME, RUNNER_TEMP, and safe toolchain/cache directories inside bwrap. */
  env?: NodeJS.ProcessEnv
  /** Unshare the network namespace inside Bubblewrap (loopback stays available; defaults to true). */
  unshareNet?: boolean
  /** Repositories inside the project, such as submodules. The command can read them, like the project's own one. */
  nestedRepositories?: readonly NestedRepository[]
}

const SAFE_VERIFY_ENV_EXACT = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'LANG',
  'TMPDIR',
  'TMP',
  'TEMP',
  'CI',
  'NODE_ENV',
  'NODE_OPTIONS',
  'PNPM_HOME',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'GOPATH',
  'GOROOT',
  'VIRTUAL_ENV',
  'TZ',
])

const SAFE_VERIFY_ENV_PREFIXES = ['LC_', 'XDG_', 'COREPACK_']

interface ProjectGitOptions {
  cwd: string
  env?: NodeJS.ProcessEnv
  maxBuffer?: number
}

function runProjectGit(args: readonly string[], options: ProjectGitOptions & { encoding: 'buffer' }): Promise<{ stdout: Buffer }>
function runProjectGit(args: readonly string[], options: ProjectGitOptions): Promise<{ stdout: string }>
function runProjectGit(args: readonly string[], options: ProjectGitOptions): Promise<{ stdout: string | Buffer }> {
  return execFileAsync('git', projectGitArgs(args), { ...options, env: machineEnv(projectGitEnv(options.env ?? process.env), options.cwd) })
}

/** The folders where Git keeps another repository of the project. A name on disk is bytes, not always text. */
async function findSubmodules(workspaceDir: string, refs: readonly string[] = ['HEAD']): Promise<Buffer[]> {
  const listed = await Promise.all(refs.map(ref => runProjectGit(['ls-tree', '-r', '-z', ref], { cwd: workspaceDir, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' }).then(
    ({ stdout }) => stdout.toString('latin1').split('\0').filter(entry => entry.startsWith('160000 ')).map(entry => entry.slice(entry.indexOf('\t') + 1)),
    (error: { code?: unknown }) => {
      // Git ends with a number when this is no repository, or when the commit is missing.
      if (typeof error.code === 'number')
        return []
      throw error
    },
  )))
  return [...new Set(listed.flat())].map(path => Buffer.from(path, 'latin1'))
}

export async function runGitResetClean(workspaceDir: string): Promise<void> {
  await runProjectGit(['reset', '--hard', 'HEAD'], { cwd: workspaceDir, maxBuffer: 1024 * 1024 }).catch(() => {
    // Best-effort reset before/after verify round.
  })
  await runProjectGit(['clean', '-fd'], { cwd: workspaceDir, maxBuffer: 1024 * 1024 }).catch(() => {
    // Best-effort clean before/after verify round.
  })
}

function formatExecFailure(error: unknown): string {
  const stdout = typeof error === 'object' && error !== null && 'stdout' in error ? String(error.stdout) : ''
  const stderr = typeof error === 'object' && error !== null && 'stderr' in error ? String(error.stderr) : ''
  const combined = `${stdout}${stderr}`.trim()
  if (combined.length > 0)
    return combined
  return error instanceof Error ? error.message : String(error)
}

const installedLockHashByWorkspace = new Map<string, string>()

function hashLockfile(lockfilePath: string): string {
  return createHash('sha256').update(readFileSync(lockfilePath)).digest('hex')
}

/**
 * Lazily installs workspace dependencies on the clean base checkout before any
 * agent patch is applied. Requires Bubblewrap so repository hooks and
 * `.pnpmfile.cjs` cannot read parent `/proc` credentials or mutate `.git`.
 */
export async function ensureVerifyDependencies(
  workspaceDir: string,
  options: EnsureVerifyDependenciesOptions = {},
): Promise<Result<boolean, string>> {
  const resolvedWorkspace = resolve(workspaceDir)
  const pnpmLockPath = join(resolvedWorkspace, 'pnpm-lock.yaml')
  const npmLockPath = join(resolvedWorkspace, 'package-lock.json')
  const hasPnpmLock = existsSync(pnpmLockPath)
  const hasNpmLock = !hasPnpmLock && existsSync(npmLockPath)
  if (!hasPnpmLock && !hasNpmLock)
    return ok(false)

  const lockHash = hashLockfile(hasPnpmLock ? pnpmLockPath : npmLockPath)
  const priorHash = installedLockHashByWorkspace.get(resolvedWorkspace)
  const markerReady = hasPnpmLock
    ? existsSync(join(resolvedWorkspace, 'node_modules', '.modules.yaml'))
    : existsSync(join(resolvedWorkspace, 'node_modules', '.package-lock.json'))
  if (markerReady && (priorHash === undefined || priorHash === lockHash))
    return ok(false)

  const useBwrap = options.bwrapAvailable ?? await probeBwrapAvailable()
  if (!useBwrap) {
    return err('Lazy verify dependency installation requires Bubblewrap so repository hooks cannot access parent process credentials.')
  }

  const runExec = options.exec ?? ((file, args, execOpts) => execFileAsync(file, [...args], execOpts))
  const sourceEnv = options.env ?? { ...process.env, PATH: checkCommandPath() }
  const env = buildVerifyEnv(sourceEnv, { isolated: true })
  const execOpts = {
    cwd: resolvedWorkspace,
    env,
    maxBuffer: 8 * 1024 * 1024,
    ...(options.signal ? { signal: options.signal } : {}),
  }

  const submodules = await findSubmodules(resolvedWorkspace)
  const runSandboxed = (shellCmd: string) => withSubmodules(resolvedWorkspace, submodules, async (nestedRepositories) => {
    // Clean-base dependency installation runs before any agent patch is applied and requires registry network access.
    const invocation = buildVerifyInvocation(shellCmd, resolvedWorkspace, true, { env: sourceEnv, unshareNet: false, nestedRepositories })
    return runExec(invocation.command, invocation.args, execOpts)
  })

  if (hasPnpmLock) {
    options.log?.('[pulld] system: Installing verify dependencies lazily inside Bubblewrap with pnpm install --frozen-lockfile...')
    const first = await runSandboxed('pnpm install --frozen-lockfile').then(
      () => ok(true),
      (error: unknown) => err(formatExecFailure(error)),
    )
    if (first._tag === 'Ok') {
      installedLockHashByWorkspace.set(resolvedWorkspace, lockHash)
      return first
    }
    options.log?.('[pulld] system: pnpm install --frozen-lockfile failed; retrying with --ignore-scripts...')
    const second = await runSandboxed('pnpm install --frozen-lockfile --ignore-scripts').then(
      () => ok(true),
      (error: unknown) => err(`pnpm install failed:\n${formatExecFailure(error)}`),
    )
    if (second._tag === 'Ok')
      installedLockHashByWorkspace.set(resolvedWorkspace, lockHash)
    return second
  }

  options.log?.('[pulld] system: Installing verify dependencies lazily inside Bubblewrap with npm ci...')
  const npmResult = await runSandboxed('npm ci').then(
    () => ok(true),
    (error: unknown) => err(`npm ci failed:\n${formatExecFailure(error)}`),
  )
  if (npmResult._tag === 'Ok')
    installedLockHashByWorkspace.set(resolvedWorkspace, lockHash)
  return npmResult
}

/**
 * Returns a minimal sanitized environment for in-runner `verify` commands so
 * agent-edited test scripts cannot exfiltrate GITHUB_TOKEN, OIDC tokens, or app keys.
 */
export function buildVerifyEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  options: BuildVerifyEnvOptions = {},
): Record<string, string> {
  const safe: Record<string, string> = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined)
      continue
    if (/TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|AUTH/i.test(key))
      continue
    if (SAFE_VERIFY_ENV_EXACT.has(key) || SAFE_VERIFY_ENV_PREFIXES.some(prefix => key.startsWith(prefix)))
      safe[key] = value
  }
  const pnpmHome = safe.PNPM_HOME?.trim()
  if (pnpmHome) {
    const pathEntries = (safe.PATH ?? '').split(':').filter(Boolean)
    if (!pathEntries.includes(pnpmHome))
      safe.PATH = [pnpmHome, ...pathEntries].join(':')
  }
  if (options.isolated) {
    safe.TMPDIR = '/tmp'
    safe.TMP = '/tmp'
    safe.TEMP = '/tmp'
    safe.XDG_CACHE_HOME = '/tmp/pulld-verify-cache'
    safe.XDG_CONFIG_HOME = '/tmp/pulld-verify-config'
    safe.XDG_STATE_HOME = '/tmp/pulld-verify-state'
    safe.XDG_DATA_HOME = '/tmp/pulld-verify-data'
    safe.XDG_RUNTIME_DIR = '/tmp/pulld-verify-runtime'
    safe.COREPACK_HOME = '/tmp/pulld-verify-corepack'
    safe.npm_config_cache = '/tmp/pulld-verify-npm-cache'
    safe.pnpm_config_store_dir = '/tmp/pulld-verify-pnpm-store'
    safe.pnpm_config_manage_package_manager_versions = 'false'
    safe.pnpm_config_verify_deps_before_run = 'false'
  }
  return safe
}

const BROAD_FORBIDDEN_DIRS = new Set<string>([
  '/',
  '/home',
  '/root',
  '/tmp',
  '/var',
  '/etc',
  '/opt',
  '/run',
  '/proc',
  '/dev',
  '/sys',
])

const FORBIDDEN_VERIFY_HOME_SEGMENTS = new Set<string>([
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.gcloud',
  '.config',
  '.claude',
  '.codex',
  '.gemini',
  '.opencode',
  '.antigravity',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.netrc',
  '.gitconfig',
  '.git-credentials',
  '.env',
  '.pki',
  '.password-store',
  '.secrets',
  '.1password',
])

const SAFE_VERIFY_CACHE_SUBDIRS = [
  'pnpm',
  'npm',
  'yarn',
  'bun',
  'node',
  'corepack',
  'node-gyp',
  'ms-playwright',
  'esbuild',
  'typescript',
  'vitest',
  'nuxt',
  'turbo',
] as const

const VERIFY_TOOLCHAIN_BIN_FILES = new Set<string>([
  'node',
  'npm',
  'npx',
  'pnpm',
  'pnpx',
  'pn',
  'pnx',
  'yarn',
  'yarnpkg',
  'bun',
  'bunx',
  'corepack',
  'cargo',
  'rustc',
  'rustup',
  'rustfmt',
  'cargo-clippy',
  'clippy-driver',
  'go',
  'gofmt',
  'python',
  'python3',
  'pip',
  'pip3',
  'uv',
  'uvx',
  'tsc',
  'tsx',
  'vitest',
  'eslint',
  'oxlint',
])

const VERIFY_TOOLCHAIN_BINARIES = [
  'node',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'bun',
  'corepack',
  'cargo',
  'rustc',
  'go',
  'python',
  'python3',
  'uv',
] as const

const SAFE_TOOLCHAIN_ROOT_SUBDIRS = [
  'lib',
  'lib64',
  'include',
  'node_modules',
  'nodejs_current',
  'package-manager-store',
  'toolchains',
  'pkg',
  'releases',
  'v1',
  'cache',
  'install/cache',
] as const

const MAX_VERIFY_SCAN_ENTRIES = 50_000
const MAX_VERIFY_SHIM_BYTES = 16 * 1024

const SAFE_TOOLCHAIN_ROOT_FILES = [
  'package.json',
  'pyvenv.cfg',
  'settings.toml',
  'lastKnownGood.json',
] as const

const CREDENTIAL_ENTRY_NAMES = new Set<string>([
  'credentials',
  'credentials.toml',
  'credentials.json',
  '.credentials.json',
  'auth.json',
  'hosts.yml',
  'plugin-secrets.json',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
])

const VERIFY_TOOLCHAIN_ENV_KEYS = [
  'RUSTUP_HOME',
  'GOROOT',
  'COREPACK_HOME',
] as const

function tryRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath)
  }
  catch {
    return resolve(targetPath)
  }
}

function isWithinOrEqual(candidate: string, root: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel))
}

function isCredentialEntryName(name: string): boolean {
  const lower = name.toLowerCase()
  if (FORBIDDEN_VERIFY_HOME_SEGMENTS.has(lower) || CREDENTIAL_ENTRY_NAMES.has(lower))
    return true
  if (/^\.env(?:\.|$)/i.test(name))
    return true
  if (/\.(?:pem|key|p12|pfx)$/i.test(name))
    return true
  return false
}

function isAllowedToolchainBinEntry(name: string): boolean {
  if (isCredentialEntryName(name))
    return false
  return VERIFY_TOOLCHAIN_BIN_FILES.has(name) || name.startsWith('.pnpm-shim-')
}

function matchesForbiddenHostSuffix(normalizedPath: string): boolean {
  for (const suffix of FORBIDDEN_HOST_SUFFIXES) {
    const clean = suffix.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (
      normalizedPath === clean
      || normalizedPath.endsWith(`/${clean}`)
      || normalizedPath.includes(`/${clean}/`)
    ) {
      return true
    }
  }
  return false
}

function collectMaskedVerifyDirs(
  sourceEnv: NodeJS.ProcessEnv,
  resolvedWorkspace: string,
): { maskedHomeDirs: string[], maskedTempDirs: string[], excludedRunnerTempDirs: string[] } {
  const homeSeen = new Set<string>()
  const maskedHomeDirs: string[] = []
  const addHomeMask = (rawDir: string | undefined): void => {
    const trimmed = rawDir?.trim()
    if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed))
      return
    const resolved = resolve(trimmed)
    if (resolved !== '/root' && BROAD_FORBIDDEN_DIRS.has(resolved))
      return
    const exists = existsSync(resolved)
    if (!exists && !isWithinOrEqual(resolved, '/tmp'))
      return
    if (!homeSeen.has(resolved)) {
      homeSeen.add(resolved)
      maskedHomeDirs.push(resolved)
    }
    if (exists) {
      const real = tryRealpath(resolved)
      if (real !== resolved && (real === '/root' || !BROAD_FORBIDDEN_DIRS.has(real)) && existsSync(real) && !homeSeen.has(real)) {
        homeSeen.add(real)
        maskedHomeDirs.push(real)
      }
    }
  }

  addHomeMask(sourceEnv.HOME)
  addHomeMask(homedir())
  addHomeMask('/root')
  maskedHomeDirs.sort((a, b) => a.length - b.length)

  const maskedTempDirs: string[] = []
  const excludedRunnerTempDirs: string[] = []
  const tempSeen = new Set<string>()
  const excludedTempSeen = new Set<string>()
  const recordRunnerTemp = (candidate: string): void => {
    if (!BROAD_FORBIDDEN_DIRS.has(candidate) && !excludedTempSeen.has(candidate)) {
      excludedTempSeen.add(candidate)
      excludedRunnerTempDirs.push(candidate)
    }
    if (
      existsSync(candidate)
      && !BROAD_FORBIDDEN_DIRS.has(candidate)
      && !isWithinOrEqual(candidate, '/tmp')
      && !maskedHomeDirs.some(homeDir => isWithinOrEqual(candidate, homeDir))
      && candidate !== resolvedWorkspace
      && !isWithinOrEqual(candidate, resolvedWorkspace)
      && !tempSeen.has(candidate)
    ) {
      tempSeen.add(candidate)
      maskedTempDirs.push(candidate)
    }
  }
  const rawRunnerTemp = sourceEnv.RUNNER_TEMP?.trim()
  if (rawRunnerTemp && !rawRunnerTemp.includes('\0') && isAbsolute(rawRunnerTemp)) {
    const resolvedTemp = resolve(rawRunnerTemp)
    // Mask RUNNER_TEMP (and its symlink realpath, if distinct) even when workspaceDir is nested inside it
    // because --bind workspaceDir runs after --tmpfs RUNNER_TEMP, and always exclude it from toolchain/cache binds.
    recordRunnerTemp(resolvedTemp)
    if (existsSync(resolvedTemp)) {
      const realTemp = tryRealpath(resolvedTemp)
      if (realTemp !== resolvedTemp)
        recordRunnerTemp(realTemp)
    }
  }
  maskedTempDirs.sort((a, b) => a.length - b.length)

  return { maskedHomeDirs, maskedTempDirs, excludedRunnerTempDirs }
}

function hasForbiddenVerifySegment(targetPath: string): boolean {
  const segments = targetPath.split('/').filter(Boolean)
  for (const segment of segments) {
    if (isCredentialEntryName(segment))
      return true
  }
  return false
}

function isSafeVerifyHomeRoBind(
  candidatePath: string,
  maskedHomeDirs: readonly string[],
  excludedRunnerTempDirs: readonly string[],
  resolvedWorkspace: string,
): boolean {
  if (!existsSync(candidatePath))
    return false
  const resolved = resolve(candidatePath)
  const real = tryRealpath(resolved)
  for (const checkPath of [resolved, real]) {
    if (BROAD_FORBIDDEN_DIRS.has(checkPath))
      return false
    if (isWithinOrEqual(resolvedWorkspace, checkPath) || isWithinOrEqual(checkPath, resolvedWorkspace))
      return false
    if (excludedRunnerTempDirs.some(tempDir => isWithinOrEqual(checkPath, tempDir) || isWithinOrEqual(tempDir, checkPath)))
      return false
    if (hasForbiddenVerifySegment(checkPath))
      return false
    if (matchesForbiddenHostSuffix(checkPath.replace(/\\/g, '/')))
      return false
    for (const sysPrefix of ['/proc', '/sys', '/etc', '/run']) {
      if (checkPath === sysPrefix || checkPath.startsWith(`${sysPrefix}/`))
        return false
    }
    for (const homeDir of maskedHomeDirs) {
      if (
        checkPath === homeDir
        || checkPath === join(homeDir, '.local')
        || checkPath === join(homeDir, '.local', 'share')
        || checkPath === join(homeDir, '.cache')
      ) {
        return false
      }
    }
  }
  return true
}

type VerifyHomeMount
  = | { kind: 'ro-bind', host: string, guest: string }
    | { kind: 'symlink', target: string, guest: string }

function collectSafeVerifyHomeRoBinds(
  sourceEnv: NodeJS.ProcessEnv,
  maskedHomeDirs: readonly string[],
  excludedRunnerTempDirs: readonly string[],
  resolvedWorkspace: string,
): VerifyHomeMount[] {
  if (maskedHomeDirs.length === 0)
    return []

  const isInsideMaskedHome = (targetPath: string): boolean =>
    maskedHomeDirs.some(homeDir => isWithinOrEqual(targetPath, homeDir))

  const roBinds: Array<{ host: string, guest: string }> = []
  const symlinks: Array<{ target: string, guest: string }> = []
  const seenRoKeys = new Set<string>()
  const seenSymlinkGuests = new Set<string>()
  const visitedRoots = new Set<string>()
  const visitedBinDirs = new Set<string>()
  const visitedSubdirs = new Set<string>()

  const pushRoBind = (host: string, guest: string): void => {
    const key = `${host}\0${guest}`
    if (!seenRoKeys.has(key)) {
      seenRoKeys.add(key)
      roBinds.push({ host, guest })
    }
  }

  const pushSymlink = (target: string, guest: string): void => {
    if (!seenSymlinkGuests.has(guest)) {
      seenSymlinkGuests.add(guest)
      symlinks.push({ target, guest })
    }
  }

  const addSafeFileOrSymlink = (rawPath: string): void => {
    const resolved = resolve(rawPath)
    if (!isInsideMaskedHome(resolved))
      return
    if (!isSafeVerifyHomeRoBind(resolved, maskedHomeDirs, excludedRunnerTempDirs, resolvedWorkspace))
      return
    let info
    try {
      info = lstatSync(resolved)
    }
    catch {
      return
    }
    if (info.isSymbolicLink()) {
      let linkTarget: string
      try {
        linkTarget = readlinkSync(resolved)
      }
      catch {
        return
      }
      const real = tryRealpath(resolved)
      if (!existsSync(real))
        return
      if (isInsideMaskedHome(real) && !isSafeVerifyHomeRoBind(real, maskedHomeDirs, excludedRunnerTempDirs, resolvedWorkspace))
        return
      pushSymlink(linkTarget, resolved)
      if (isInsideMaskedHome(real)) {
        try {
          const targetInfo = lstatSync(real)
          if (targetInfo.isFile())
            pushRoBind(real, real)
        }
        catch {
          // Ignore unreadable target stat.
        }
      }
      return
    }
    if (info.isFile())
      pushRoBind(resolved, resolved)
  }

  const isSafeSymlinkTarget = (symlinkPath: string): boolean => {
    const real = tryRealpath(symlinkPath)
    if (!existsSync(real))
      return true
    if (hasForbiddenVerifySegment(real) || matchesForbiddenHostSuffix(real.replace(/\\/g, '/')))
      return false
    if (isInsideMaskedHome(real) && !isSafeVerifyHomeRoBind(real, maskedHomeDirs, excludedRunnerTempDirs, resolvedWorkspace))
      return false
    return true
  }

  /**
   * Recursively scans a directory tree for any credential entry or unsafe symlink at any depth.
   * Returns the set of ancestor directories that must be split-mounted (excluding unsafe entries),
   * or `truncated: true` if unreadable or exceeding the entry budget (caller fails closed).
   */
  const scanDirForUnsafeEntries = (
    rootDir: string,
  ): { unsafeDirs: Set<string>, unsafePaths: Set<string>, truncated: boolean } => {
    const unsafeDirs = new Set<string>()
    const unsafePaths = new Set<string>()
    const markUnsafe = (entryPath: string): void => {
      unsafePaths.add(entryPath)
      let cur = dirname(entryPath)
      while (true) {
        unsafeDirs.add(cur)
        if (cur === rootDir)
          break
        const parent = dirname(cur)
        if (parent === cur || !isWithinOrEqual(parent, rootDir))
          break
        cur = parent
      }
    }

    let scanned = 0
    const stack: string[] = [rootDir]
    while (stack.length > 0) {
      const curDir = stack.pop()!
      let entries
      try {
        entries = readdirSync(curDir, { withFileTypes: true })
      }
      catch {
        return { unsafeDirs, unsafePaths, truncated: true }
      }
      for (const entry of entries) {
        scanned++
        if (scanned > MAX_VERIFY_SCAN_ENTRIES)
          return { unsafeDirs, unsafePaths, truncated: true }
        const childPath = join(curDir, entry.name)
        if (isCredentialEntryName(entry.name)) {
          markUnsafe(childPath)
          continue
        }
        if (entry.isSymbolicLink()) {
          if (!isSafeSymlinkTarget(childPath))
            markUnsafe(childPath)
          continue
        }
        if (entry.isDirectory())
          stack.push(childPath)
      }
    }
    return { unsafeDirs, unsafePaths, truncated: false }
  }

  const mountFilteredTree = (
    dirPath: string,
    unsafeDirs: ReadonlySet<string>,
    unsafePaths: ReadonlySet<string>,
  ): void => {
    if (!unsafeDirs.has(dirPath)) {
      pushRoBind(dirPath, dirPath)
      return
    }
    let entries
    try {
      entries = readdirSync(dirPath, { withFileTypes: true })
    }
    catch {
      return
    }
    for (const entry of entries) {
      const childPath = join(dirPath, entry.name)
      if (unsafePaths.has(childPath) || isCredentialEntryName(entry.name))
        continue
      if (entry.isDirectory())
        mountFilteredTree(childPath, unsafeDirs, unsafePaths)
      else
        addSafeFileOrSymlink(childPath)
    }
  }

  const addSafeSubdirBind = (rawPath: string): void => {
    const trimmed = rawPath.trim()
    if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed))
      return
    const resolved = resolve(trimmed)
    if (!isInsideMaskedHome(resolved) || visitedSubdirs.has(resolved))
      return
    if (!isSafeVerifyHomeRoBind(resolved, maskedHomeDirs, excludedRunnerTempDirs, resolvedWorkspace))
      return
    visitedSubdirs.add(resolved)
    let info
    try {
      info = lstatSync(resolved)
    }
    catch {
      return
    }
    if (info.isSymbolicLink()) {
      let linkTarget: string
      try {
        linkTarget = readlinkSync(resolved)
      }
      catch {
        return
      }
      const real = tryRealpath(resolved)
      if (!existsSync(real))
        return
      if (!isSafeSymlinkTarget(resolved))
        return
      pushSymlink(linkTarget, resolved)
      if (isInsideMaskedHome(real))
        addSafeSubdirBind(real)
      return
    }
    if (info.isFile()) {
      pushRoBind(resolved, resolved)
      return
    }
    if (!info.isDirectory())
      return

    const scan = scanDirForUnsafeEntries(resolved)
    if (scan.truncated)
      return
    mountFilteredTree(resolved, scan.unsafeDirs, scan.unsafePaths)
  }

  const extractPnpmShimTarget = (filePath: string, name: string): string | undefined => {
    try {
      const info = lstatSync(filePath)
      if (!info.isFile() || info.size === 0 || info.size > MAX_VERIFY_SHIM_BYTES)
        return undefined
      const content = readFileSync(filePath, 'utf8')
      if (name.startsWith('.pnpm-shim-')) {
        const target = content.trim()
        return target && isAbsolute(target) && !target.includes('\n') ? target : undefined
      }
      const cmdShimMatch = /^#\s*cmd-shim-target=(.+)$/m.exec(content)
      const cmdShimTarget = cmdShimMatch?.[1]?.trim()
      if (cmdShimTarget && isAbsolute(cmdShimTarget))
        return cmdShimTarget
      const basedirMatch = /(?:^|\n)(?:exec\s+)?"\$basedir\/([^"\n]+)"\s+"\$@"/.exec(content)
      const relTarget = basedirMatch?.[1]?.trim()
      return relTarget ? resolve(dirname(filePath), relTarget) : undefined
    }
    catch {
      return undefined
    }
  }

  const addSafeToolchainPackageForExecutable = (execFilePath: string): void => {
    const lexicalPath = resolve(execFilePath)
    const realTarget = tryRealpath(lexicalPath)
    // Always mount the real target executable itself so it stays runnable even if a large sibling
    // directory (such as a global lib/node_modules tree) exceeds the recursive scan budget.
    if (existsSync(realTarget) && isInsideMaskedHome(realTarget))
      addSafeFileOrSymlink(realTarget)
    for (const candidatePath of [lexicalPath, realTarget]) {
      if (!existsSync(candidatePath) || !isInsideMaskedHome(candidatePath))
        continue
      const targetDir = dirname(candidatePath)
      const targetParent = dirname(targetDir)
      // Package bin inside node_modules/<pkg>/bin/<exe> or node_modules/<pkg>/<exe>
      if (basename(targetParent) === 'node_modules') {
        addSafeSubdirBind(targetDir)
        continue
      }
      if (basename(dirname(targetParent)) === 'node_modules') {
        addSafeSubdirBind(targetParent)
        continue
      }
      addToolchainRootsForBinDir(targetDir)
    }
  }

  const addSafeToolchainRoot = (rawRoot: string): void => {
    const trimmed = rawRoot.trim()
    if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed))
      return
    const resolved = resolve(trimmed)
    if (!isInsideMaskedHome(resolved) || visitedRoots.has(resolved))
      return
    if (!isSafeVerifyHomeRoBind(resolved, maskedHomeDirs, excludedRunnerTempDirs, resolvedWorkspace))
      return
    visitedRoots.add(resolved)

    // Mount ONLY allowlisted toolchain files and safe subdirectories; never mount the root
    // directory itself so a `.npmrc` or credential file sitting in PNPM_HOME or a toolchain root
    // remains completely hidden.
    addToolchainBinDirFiles(resolved)
    if (existsSync(join(resolved, 'bin')))
      addToolchainBinDirFiles(join(resolved, 'bin'))
    if (existsSync(join(resolved, 'node_modules', '.bin')))
      addToolchainBinDirFiles(join(resolved, 'node_modules', '.bin'))
    for (const subdir of SAFE_TOOLCHAIN_ROOT_SUBDIRS) {
      const subPath = join(resolved, subdir)
      if (existsSync(subPath))
        addSafeSubdirBind(subPath)
    }
    for (const fileName of SAFE_TOOLCHAIN_ROOT_FILES) {
      const filePath = join(resolved, fileName)
      if (existsSync(filePath))
        addSafeFileOrSymlink(filePath)
    }
  }

  const addToolchainRootsForBinDir = (binDir: string): void => {
    const candidates = [resolve(binDir), tryRealpath(binDir)]
    for (const dir of candidates) {
      if (!existsSync(dir))
        continue
      const base = basename(dir)
      const parent = dirname(dir)
      if (base === '.bin' && basename(parent) === 'node_modules') {
        addSafeToolchainRoot(dirname(parent))
      }
      else if (base === 'bin') {
        if (
          existsSync(join(parent, 'lib'))
          || existsSync(join(parent, 'node_modules'))
          || existsSync(join(parent, 'nodejs'))
          || existsSync(join(parent, 'global'))
          || existsSync(join(parent, 'package.json'))
        ) {
          addSafeToolchainRoot(parent)
        }
      }
    }
  }

  const addToolchainBinDirFiles = (rawBinDir: string): void => {
    const resolved = resolve(rawBinDir)
    if (!isInsideMaskedHome(resolved) || visitedBinDirs.has(resolved))
      return
    if (!isSafeVerifyHomeRoBind(resolved, maskedHomeDirs, excludedRunnerTempDirs, resolvedWorkspace))
      return
    let entries
    try {
      entries = readdirSync(resolved, { withFileTypes: true })
    }
    catch {
      return
    }
    visitedBinDirs.add(resolved)
    for (const entry of entries) {
      if (!isAllowedToolchainBinEntry(entry.name))
        continue
      const entryPath = join(resolved, entry.name)
      addSafeFileOrSymlink(entryPath)
      const shimTarget = extractPnpmShimTarget(entryPath, entry.name)
      if (shimTarget)
        addSafeToolchainPackageForExecutable(shimTarget)
      const realPath = tryRealpath(entryPath)
      const realDir = dirname(realPath)
      if (realDir !== resolved && isInsideMaskedHome(realDir))
        addToolchainRootsForBinDir(realDir)
    }
  }

  // 1. Current Node runtime when installed under $HOME (e.g. nvm, mise, volta, pnpm).
  const execDir = dirname(resolve(process.execPath))
  const realExecDir = dirname(tryRealpath(process.execPath))
  addToolchainBinDirFiles(execDir)
  addToolchainRootsForBinDir(execDir)
  addToolchainBinDirFiles(realExecDir)
  addToolchainRootsForBinDir(realExecDir)

  // 2. PNPM_HOME (e.g. /home/runner/setup-pnpm/node_modules/.bin or ~/.local/share/pnpm).
  const pnpmHome = sourceEnv.PNPM_HOME?.trim()
  if (pnpmHome && isAbsolute(pnpmHome)) {
    addSafeToolchainRoot(pnpmHome)
    addToolchainRootsForBinDir(pnpmHome)
  }

  // 3. PATH directories inside $HOME that provide build/test toolchain binaries (individual files only).
  let foundRustToolchain = Boolean(sourceEnv.CARGO_HOME?.trim() || sourceEnv.RUSTUP_HOME?.trim())
  if (sourceEnv.PATH) {
    for (const rawEntry of sourceEnv.PATH.split(':')) {
      const entry = rawEntry.trim()
      if (!entry || !isAbsolute(entry))
        continue
      const resolvedEntry = resolve(entry)
      if (!isInsideMaskedHome(resolvedEntry) || !existsSync(resolvedEntry))
        continue
      if (!isSafeVerifyHomeRoBind(resolvedEntry, maskedHomeDirs, excludedRunnerTempDirs, resolvedWorkspace))
        continue
      let hasToolchainBinary = false
      for (const toolBin of VERIFY_TOOLCHAIN_BINARIES) {
        const binPath = join(resolvedEntry, toolBin)
        if (!existsSync(binPath))
          continue
        hasToolchainBinary = true
        if (toolBin === 'cargo' || toolBin === 'rustc')
          foundRustToolchain = true
        const realBinDir = dirname(tryRealpath(binPath))
        addToolchainRootsForBinDir(realBinDir)
      }
      if (hasToolchainBinary) {
        addToolchainBinDirFiles(resolvedEntry)
        addToolchainRootsForBinDir(resolvedEntry)
      }
    }
  }

  // 4. Explicit language toolchain environment roots under $HOME (allowlisted subdirs/files only).
  for (const key of VERIFY_TOOLCHAIN_ENV_KEYS) {
    const val = sourceEnv[key]?.trim()
    if (val && isAbsolute(val))
      addSafeToolchainRoot(val)
  }
  if (foundRustToolchain && !sourceEnv.RUSTUP_HOME?.trim()) {
    for (const homeDir of maskedHomeDirs) {
      const defaultRustup = join(homeDir, '.rustup')
      if (existsSync(defaultRustup))
        addSafeToolchainRoot(defaultRustup)
    }
  }
  const cargoHome = sourceEnv.CARGO_HOME?.trim()
  if (cargoHome && isAbsolute(cargoHome)) {
    addToolchainBinDirFiles(join(cargoHome, 'bin'))
    addSafeSubdirBind(join(cargoHome, 'registry', 'cache'))
  }
  const goPath = sourceEnv.GOPATH?.trim()
  if (goPath && isAbsolute(goPath)) {
    addToolchainBinDirFiles(join(goPath, 'bin'))
    addSafeSubdirBind(join(goPath, 'pkg'))
  }
  const virtualEnv = sourceEnv.VIRTUAL_ENV?.trim()
  if (virtualEnv && isAbsolute(virtualEnv)) {
    addSafeSubdirBind(join(virtualEnv, 'bin'))
    addSafeSubdirBind(join(virtualEnv, 'lib'))
    addSafeSubdirBind(join(virtualEnv, 'lib64'))
    addSafeFileOrSymlink(join(virtualEnv, 'pyvenv.cfg'))
  }

  // 5. Explicit safe JS/build cache subdirectories under masked $HOME roots.
  for (const homeDir of maskedHomeDirs) {
    addSafeSubdirBind(join(homeDir, '.local', 'share', 'pnpm', 'store'))
    addSafeSubdirBind(join(homeDir, '.local', 'share', 'corepack'))
    addSafeSubdirBind(join(homeDir, '.npm', '_cacache'))
    for (const cacheSubdir of SAFE_VERIFY_CACHE_SUBDIRS)
      addSafeSubdirBind(join(homeDir, '.cache', cacheSubdir))
  }
  const npmCache = sourceEnv.npm_config_cache?.trim()
  if (npmCache && isAbsolute(npmCache))
    addSafeSubdirBind(npmCache)
  const xdgCache = sourceEnv.XDG_CACHE_HOME?.trim()
  if (xdgCache && isAbsolute(xdgCache)) {
    for (const cacheSubdir of SAFE_VERIFY_CACHE_SUBDIRS)
      addSafeSubdirBind(join(xdgCache, cacheSubdir))
  }

  // Sort parents before children and skip identity binds or symlinks already covered by a mounted parent,
  // and never emit a --ro-bind underneath a --symlink guest path (which would pre-create a real dir).
  const symlinkGuestPaths = symlinks.map(link => link.guest)
  roBinds.sort((a, b) => a.guest.length - b.guest.length || a.guest.localeCompare(b.guest))
  const coveredIdentityPrefixes: string[] = []
  const result: VerifyHomeMount[] = []
  for (const bind of roBinds) {
    if (symlinkGuestPaths.some(linkGuest => isWithinOrEqual(bind.guest, linkGuest)))
      continue
    if (bind.host === bind.guest && coveredIdentityPrefixes.some(prefix => isWithinOrEqual(bind.guest, prefix)))
      continue
    result.push({ kind: 'ro-bind', host: bind.host, guest: bind.guest })
    if (bind.host === bind.guest)
      coveredIdentityPrefixes.push(bind.guest)
  }
  symlinks.sort((a, b) => a.guest.length - b.guest.length || a.guest.localeCompare(b.guest))
  for (const link of symlinks) {
    if (coveredIdentityPrefixes.some(prefix => isWithinOrEqual(link.guest, prefix)))
      continue
    result.push({ kind: 'symlink', target: link.target, guest: link.guest })
  }
  return result
}

export function buildVerifyInvocation(
  verifyCommand: string,
  workspaceDir: string,
  useBwrap: boolean,
  options: BuildVerifyInvocationOptions = {},
): { command: string, args: string[] } {
  if (!useBwrap) {
    return {
      command: 'bash',
      args: ['-lc', verifyCommand],
    }
  }
  const sourceEnv = options.env ?? process.env
  const resolvedWorkspace = resolve(workspaceDir)
  const { maskedHomeDirs, maskedTempDirs, excludedRunnerTempDirs } = collectMaskedVerifyDirs(sourceEnv, resolvedWorkspace)
  const safeHomeMounts = collectSafeVerifyHomeRoBinds(sourceEnv, maskedHomeDirs, excludedRunnerTempDirs, resolvedWorkspace)
  const maskedTmpfsArgs = [...maskedHomeDirs, ...maskedTempDirs].flatMap(dir => ['--tmpfs', dir])
  const safeHomeMountArgs = safeHomeMounts.flatMap(mount =>
    mount.kind === 'ro-bind'
      ? ['--ro-bind', mount.host, mount.guest]
      : ['--symlink', mount.target, mount.guest],
  )
  const gitMetadataPath = join(resolvedWorkspace, '.git')
  const gitRoBind = [
    ...(existsSync(gitMetadataPath) ? [gitMetadataPath] : []),
    ...(options.nestedRepositories ?? []).map(({ path }) => path),
  ].flatMap(path => ['--ro-bind', path, path])
  const unshareNetArgs = options.unshareNet !== false ? ['--unshare-net'] : []
  // Mount --ro-bind / / before --proc /proc and --dev /dev so the new PID
  // namespace's /proc hides the parent node process's /proc/$PPID/environ.
  // Overlay clean writable tmpfs over /tmp, host $HOME (and /root, RUNNER_TEMP) BEFORE
  // re-binding explicit safe toolchain files/cache subdirs and --bind workspaceDir so host
  // credentials (~/.netrc, ~/.ssh, ~/.npmrc, ~/.aws, ~/.config, etc.) are hidden while
  // workspaces nested under $HOME (such as /home/runner/work/<repo>/<repo>) stay mounted.
  // Re-bind .git read-only after --bind workspaceDir so sandboxed install/test scripts
  // cannot tamper with .git/hooks or .git/config executed by host git commands.
  return {
    command: machineProgram('bwrap', sourceEnv.PATH, resolvedWorkspace),
    args: [
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      ...unshareNetArgs,
      '--ro-bind',
      '/',
      '/',
      '--proc',
      '/proc',
      '--dev',
      '/dev',
      '--tmpfs',
      '/tmp',
      '--perms',
      '0700',
      '--dir',
      '/tmp/pulld-verify-runtime',
      ...maskedTmpfsArgs,
      ...safeHomeMountArgs,
      '--bind',
      resolvedWorkspace,
      resolvedWorkspace,
      ...gitRoBind,
      '--chdir',
      resolvedWorkspace,
      '--',
      'bash',
      '-lc',
      verifyCommand,
    ],
  }
}

export function resolveTrustedGitHubServerOrigin(githubServerUrl?: string, githubApiUrl?: string): string | undefined {
  const rawServer = githubServerUrl?.trim()
  if (rawServer) {
    try {
      const parsed = new URL(rawServer)
      if (parsed.protocol === 'https:' && parsed.hostname.length > 0 && !parsed.username && !parsed.password)
        return parsed.origin
      return undefined
    }
    catch {
      return undefined
    }
  }
  const rawApi = githubApiUrl?.trim()
  if (rawApi) {
    try {
      const parsed = new URL(rawApi)
      if (parsed.protocol !== 'https:' || parsed.hostname.length === 0 || parsed.username || parsed.password)
        return undefined
      if (parsed.hostname.toLowerCase() === 'api.github.com')
        return 'https://github.com'
      if (parsed.pathname.replace(/\/+$/, '').toLowerCase() === '/api/v3')
        return parsed.origin
      // Unknown custom API URL without explicit githubServerUrl: do not guess github.com and risk leaking Enterprise tokens.
      return undefined
    }
    catch {
      return undefined
    }
  }
  return 'https://github.com'
}

export function normalizeActionBaseBranch(baseRef?: string): string {
  const trimmed = baseRef?.trim()
  if (!trimmed)
    return 'main'
  return trimmed
    .replace(/^refs\/remotes\/origin\//, '')
    .replace(/^refs\/heads\//, '')
    .replace(/^origin\//, '')
}

type PatchProposal = Extract<SafeOutputProposal, { type: 'propose_patch' }>

export function resolvePatchVerifyChain(
  patches: readonly PatchProposal[],
  index: number,
  defaultBaseBranch: string,
  jobId: string,
  exactBaseRefIndices?: ReadonlySet<number>,
  destinationBranchByIndex?: ReadonlyMap<number, string>,
): { ancestorProposals: PatchProposal[], remoteBaseRef?: string } {
  const findPrecedingParent = (cursor: number, requestedBase: string): number | undefined => {
    const exactOnly = exactBaseRefIndices?.has(cursor) === true
    let aliasMatch: number | undefined
    for (let j = cursor - 1; j >= 0; j--) {
      const earlier = patches[j]!
      const explicitDest = destinationBranchByIndex?.get(j)
      const resolved = explicitDest ?? resolvePatchBranchName(earlier.branchName, earlier.title, jobId)
      if (resolved === requestedBase)
        return j
      if (!exactOnly && !explicitDest && aliasMatch === undefined && earlier.branchName?.trim() === requestedBase)
        aliasMatch = j
    }
    return aliasMatch
  }

  const ancestorsReversed: PatchProposal[] = []
  const visited = new Set<number>([index])
  let cursor = index
  while (true) {
    const requestedBase = patches[cursor]?.baseBranch?.trim()
    if (!requestedBase)
      break
    const parentIdx = findPrecedingParent(cursor, requestedBase)
    if (parentIdx === undefined || visited.has(parentIdx))
      break
    visited.add(parentIdx)
    ancestorsReversed.push(patches[parentIdx]!)
    cursor = parentIdx
  }

  const rootBase = patches[cursor]?.baseBranch?.trim()
  const matchedEarlier = rootBase ? findPrecedingParent(cursor, rootBase) !== undefined : false
  const remoteBaseRef = rootBase && rootBase !== defaultBaseBranch && !matchedEarlier
    ? rootBase
    : undefined

  return {
    ancestorProposals: ancestorsReversed.reverse(),
    ...(remoteBaseRef ? { remoteBaseRef } : {}),
  }
}

export async function defaultVerifyPatch(input: VerifyExecutionInput): Promise<VerifyExecutionResult> {
  const tempDir = await mkdtemp(join(tmpdir(), 'pulld-verify-'))
  const originalHeadBranch = await runProjectGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], {
    cwd: input.workspaceDir,
    maxBuffer: 1024 * 1024,
  }).then(({ stdout }) => stdout.trim(), () => '')
  const originalHeadRef = originalHeadBranch || await runProjectGit(['rev-parse', 'HEAD'], {
    cwd: input.workspaceDir,
    maxBuffer: 1024 * 1024,
  }).then(({ stdout }) => stdout.trim(), () => '')
  let switchedBaseRef = false
  let resolvedBaseSha: string | undefined
  let verifyIndexEnv: NodeJS.ProcessEnv | undefined
  await runGitResetClean(input.workspaceDir)
  try {
    if (input.baseRef) {
      if (!isValidGitBranchRef(input.baseRef)) {
        return {
          passed: false,
          output: `Invalid baseBranch "${input.baseRef}" in verify round ${input.round}.`,
        }
      }
      if (input.pinnedBaseSha) {
        const pinnedCheck = await runProjectGit(['rev-parse', '--verify', '--quiet', `${input.pinnedBaseSha}^{commit}`], {
          cwd: input.workspaceDir,
          maxBuffer: 1024 * 1024,
        }).then(({ stdout }) => ok(stdout.trim()), (error: unknown) => {
          const detail = error instanceof Error ? error.message : String(error)
          return err(detail)
        })
        if (pinnedCheck._tag === 'Err') {
          return {
            passed: false,
            output: `Pinned base commit "${input.pinnedBaseSha}" for baseBranch "${input.baseRef}" is unavailable:\n${pinnedCheck.error}`,
          }
        }
        resolvedBaseSha = pinnedCheck.value
      }
      else {
        const serverOrigin = input.githubServerUrl ? resolveTrustedGitHubServerOrigin(input.githubServerUrl) : undefined
        const parsedRepo = input.repository ? parseRepositoryName(input.repository) : null
        const canonicalRepoUrl = input.gitAuthToken && serverOrigin && parsedRepo && parsedRepo._tag === 'Ok'
          ? `${serverOrigin}/${parsedRepo.value.owner}/${parsedRepo.value.name}.git`
          : undefined
        const fetchEnv: NodeJS.ProcessEnv = {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
        }
        const fetchArgs = canonicalRepoUrl
          ? [
              '-c',
              'protocol.allow=never',
              '-c',
              'protocol.https.allow=always',
              '-c',
              'credential.helper=',
              'fetch',
              '--no-tags',
              '--',
              canonicalRepoUrl,
              `refs/heads/${input.baseRef}:refs/remotes/origin/${input.baseRef}`,
            ]
          : ['fetch', '--no-tags', 'origin', `refs/heads/${input.baseRef}:refs/remotes/origin/${input.baseRef}`]
        if (canonicalRepoUrl && serverOrigin && input.gitAuthToken)
          Object.assign(fetchEnv, await gitHubLogin({ server: serverOrigin, token: input.gitAuthToken, address: canonicalRepoUrl, cwd: input.workspaceDir, env: machineEnv(projectGitEnv(fetchEnv), input.workspaceDir) }))
        const fetched = await runProjectGit(
          fetchArgs,
          { cwd: input.workspaceDir, env: fetchEnv, maxBuffer: 2 * 1024 * 1024 },
        ).then(() => ok(`refs/remotes/origin/${input.baseRef}`), async (fetchError: unknown) => {
          const remoteTrackingExists = await runProjectGit(
            ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${input.baseRef}`],
            { cwd: input.workspaceDir, maxBuffer: 1024 * 1024 },
          ).then(() => true, () => false)
          if (remoteTrackingExists)
            return ok(`refs/remotes/origin/${input.baseRef}`)
          const localExists = await runProjectGit(
            ['rev-parse', '--verify', '--quiet', `refs/heads/${input.baseRef}`],
            { cwd: input.workspaceDir, maxBuffer: 1024 * 1024 },
          ).then(() => true, () => false)
          if (localExists)
            return ok(`refs/heads/${input.baseRef}`)
          const detail = typeof fetchError === 'object' && fetchError !== null && 'stderr' in fetchError
            ? String(fetchError.stderr)
            : fetchError instanceof Error
              ? fetchError.message
              : String(fetchError)
          return err(detail)
        })
        if (fetched._tag === 'Err') {
          return {
            passed: false,
            output: `Failed to fetch baseBranch "${input.baseRef}" in verify round ${input.round}:\n${fetched.error}`,
          }
        }
        resolvedBaseSha = await runProjectGit(['rev-parse', '--verify', `${fetched.value}^{commit}`], {
          cwd: input.workspaceDir,
          maxBuffer: 1024 * 1024,
        }).then(({ stdout }) => stdout.trim() || undefined, () => undefined)
      }
      const checkedOut = await runProjectGit(['checkout', '--detach', resolvedBaseSha ?? `refs/remotes/origin/${input.baseRef}`], {
        cwd: input.workspaceDir,
        maxBuffer: 2 * 1024 * 1024,
      }).then(() => ok(undefined), (error: unknown) => {
        const detail = typeof error === 'object' && error !== null && 'stderr' in error
          ? String(error.stderr)
          : error instanceof Error
            ? error.message
            : String(error)
        return err(detail)
      })
      if (checkedOut._tag === 'Err') {
        return {
          passed: false,
          output: `Failed to checkout baseBranch "${input.baseRef}" in verify round ${input.round}:\n${checkedOut.error}`,
        }
      }
      switchedBaseRef = true
    }

    const useBwrap = input.bwrapAvailable ?? await probeBwrapAvailable()
    if (!useBwrap && input.requireBwrap === true) {
      return {
        passed: false,
        output: `Bubblewrap PID namespace isolation is required for patch verification (round ${input.round}).`,
        ...(resolvedBaseSha ? { resolvedBaseSha } : {}),
      }
    }
    if (input.ensureDeps === true) {
      const depsOutcome = await ensureVerifyDependencies(input.workspaceDir, {
        bwrapAvailable: useBwrap,
        ...(input.onLog ? { log: input.onLog } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      })
      if (depsOutcome._tag === 'Err') {
        return {
          passed: false,
          output: `Failed to install verify dependencies in round ${input.round}:\n${depsOutcome.error}`,
          ...(resolvedBaseSha ? { resolvedBaseSha } : {}),
        }
      }
    }

    const verifyIndexFile = join(tempDir, 'verify.index')
    const candidateIndexEnv: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: verifyIndexFile }
    const seedIndex = await runProjectGit(['read-tree', 'HEAD'], {
      cwd: input.workspaceDir,
      env: candidateIndexEnv,
      maxBuffer: 2 * 1024 * 1024,
    }).then(() => ok(undefined), (error: unknown) => {
      const detail = typeof error === 'object' && error !== null && 'stderr' in error
        ? String(error.stderr)
        : error instanceof Error
          ? error.message
          : String(error)
      return err(detail)
    })
    if (seedIndex._tag === 'Err') {
      return {
        passed: false,
        output: `Failed to initialize verification index in verify round ${input.round}:\n${seedIndex.error}`,
        ...(resolvedBaseSha ? { resolvedBaseSha } : {}),
      }
    }
    verifyIndexEnv = candidateIndexEnv
    await runProjectGit(['update-index', '-q', '--refresh'], {
      cwd: input.workspaceDir,
      env: verifyIndexEnv,
      maxBuffer: 2 * 1024 * 1024,
    }).catch(() => {
      // Refresh returns exit 1 when untracked/dirty files exist; stat cache is still updated.
    })

    const patchChain = [...(input.ancestorProposals ?? []), input.proposal]
    for (let step = 0; step < patchChain.length; step++) {
      const currentPatch = patchChain[step]!
      const patchPath = join(tempDir, `round-${input.round}-step-${step}.patch`)
      await writeFile(patchPath, currentPatch.diff, 'utf8')
      const applied = await runProjectGit(['apply', '--index', patchPath], {
        cwd: input.workspaceDir,
        env: verifyIndexEnv,
        maxBuffer: 2 * 1024 * 1024,
      }).then(() => ok(undefined), (error: unknown) => {
        const detail = typeof error === 'object' && error !== null && 'stderr' in error
          ? String(error.stderr)
          : error instanceof Error
            ? error.message
            : String(error)
        return err(detail)
      })
      if (applied._tag === 'Err') {
        const isAncestor = step < patchChain.length - 1
        return {
          passed: false,
          output: isAncestor
            ? `Failed to apply ancestor patch "${currentPatch.title}" in verify round ${input.round}:\n${applied.error}`
            : `Failed to apply patch in verify round ${input.round}:\n${applied.error}`,
        }
      }
    }

    const rawDiffRes = await runProjectGit(['diff', '--cached', '--raw', '--no-renames', '-z'], {
      cwd: input.workspaceDir,
      env: verifyIndexEnv,
      maxBuffer: 4 * 1024 * 1024,
    }).then(({ stdout }) => ok(stdout), (error: unknown) => {
      const detail = typeof error === 'object' && error !== null && 'stderr' in error
        ? String(error.stderr)
        : error instanceof Error
          ? error.message
          : String(error)
      return err(detail)
    })
    if (rawDiffRes._tag === 'Err') {
      return {
        passed: false,
        output: `Failed to enumerate applied patch paths in verify round ${input.round}:\n${rawDiffRes.error}`,
        ...(resolvedBaseSha ? { resolvedBaseSha } : {}),
      }
    }

    interface AppliedIndexEntry {
      oldMode: string
      newMode: string
      path: string
    }
    const appliedEntries: AppliedIndexEntry[] = []
    const tokens = rawDiffRes.value.split('\0')
    for (let idx = 0; idx < tokens.length; idx++) {
      const header = tokens[idx]!
      if (!header.startsWith(':'))
        continue
      const parts = header.slice(1).split(' ')
      const oldMode = parts[0] ?? ''
      const newMode = parts[1] ?? ''
      const filePath = tokens[idx + 1] ?? ''
      idx += 1
      if (filePath)
        appliedEntries.push({ oldMode, newMode, path: filePath })
    }

    const REGULAR_FILE_MODES = new Set(['000000', '100644', '100755'])
    const nonRegularEntries = appliedEntries.filter(entry =>
      !REGULAR_FILE_MODES.has(entry.oldMode) || !REGULAR_FILE_MODES.has(entry.newMode),
    )
    if (nonRegularEntries.length > 0) {
      const details = nonRegularEntries.map((entry) => {
        const label = isGuardedManifestPath(entry.path) ? 'non-regular manifest file mode' : 'non-regular file mode'
        return `${entry.path}: ${label} (${entry.oldMode} -> ${entry.newMode})`
      })
      return {
        passed: false,
        output: `Blocked by protected path policy in verify round ${input.round}: ${details.join('; ')}.`,
        ...(resolvedBaseSha ? { resolvedBaseSha } : {}),
      }
    }

    const collectTreeSnapshot = async (
      listArgs: string[],
      kind: 'ls-tree' | 'ls-files',
      env?: NodeJS.ProcessEnv,
    ): Promise<Result<{ symlinks: Map<string, string>, treePaths: string[], blobOids: Map<string, string> }, string>> => {
      const listRes = await runProjectGit(listArgs, {
        cwd: input.workspaceDir,
        ...(env ? { env } : {}),
        maxBuffer: 16 * 1024 * 1024,
      }).then(({ stdout }) => ok(stdout), (error: unknown) => {
        const detail = typeof error === 'object' && error !== null && 'stderr' in error
          ? String(error.stderr).trim()
          : error instanceof Error
            ? error.message
            : String(error)
        return err(detail || 'unknown git symlink listing error')
      })
      if (listRes._tag === 'Err')
        return listRes
      const symlinks = new Map<string, string>()
      const treePaths: string[] = []
      const blobOids = new Map<string, string>()
      for (const record of listRes.value.split('\0')) {
        const tabIdx = record.indexOf('\t')
        if (tabIdx === -1)
          continue
        const entryPath = record.slice(tabIdx + 1)
        if (!entryPath)
          continue
        const meta = record.slice(0, tabIdx).split(/\s+/)
        const mode = meta[0] ?? ''
        const oid = kind === 'ls-tree' ? (meta[2] ?? '') : (meta[1] ?? '')
        const stage = kind === 'ls-files' ? (meta[2] ?? '0') : '0'
        if (kind === 'ls-files' && stage !== '0')
          continue
        treePaths.push(entryPath)
        if (oid)
          blobOids.set(entryPath, oid)
        if (mode !== '120000')
          continue
        if (!oid)
          return err(`missing object id for symlink ${entryPath}`)
        const targetRes = await runProjectGit(['cat-file', 'blob', oid], {
          cwd: input.workspaceDir,
          ...(env ? { env } : {}),
          encoding: 'buffer',
          maxBuffer: 64 * 1024,
        }).then(({ stdout }) => ok(stdout.toString('utf8')), (error: unknown) => {
          const detail = typeof error === 'object' && error !== null && 'stderr' in error
            ? String(error.stderr).trim()
            : error instanceof Error
              ? error.message
              : String(error)
          return err(detail || 'unknown git symlink read error')
        })
        if (targetRes._tag === 'Err')
          return targetRes
        symlinks.set(entryPath, targetRes.value)
      }
      return ok({ symlinks, treePaths, blobOids })
    }

    const changedPaths = appliedEntries.map(entry => entry.path)
    const [headSnapshotRes, stagedSnapshotRes] = await Promise.all([
      collectTreeSnapshot(['ls-tree', '-r', '-z', 'HEAD'], 'ls-tree'),
      collectTreeSnapshot(['ls-files', '--stage', '-z'], 'ls-files', verifyIndexEnv),
    ])
    if (headSnapshotRes._tag === 'Err' || stagedSnapshotRes._tag === 'Err') {
      const detail = headSnapshotRes._tag === 'Err' ? headSnapshotRes.error : (stagedSnapshotRes._tag === 'Err' ? stagedSnapshotRes.error : '')
      return {
        passed: false,
        output: `Failed to inspect tracked symlinks in verify round ${input.round}:\n${detail}`,
        ...(resolvedBaseSha ? { resolvedBaseSha } : {}),
      }
    }
    const headSymlinks = headSnapshotRes.value.symlinks
    const stagedSymlinks = stagedSnapshotRes.value.symlinks
    const headBlobOids = headSnapshotRes.value.blobOids
    const stagedBlobOids = stagedSnapshotRes.value.blobOids
    const symlinkAliases = resolveSymlinkAliasedPaths(
      changedPaths,
      headSymlinks,
      stagedSymlinks,
      headSnapshotRes.value.treePaths,
      stagedSnapshotRes.value.treePaths,
    )

    const truncatedSymlinkAliases = symlinkAliases.filter(alias => alias.truncated)
    if (truncatedSymlinkAliases.length > 0) {
      return {
        passed: false,
        output: `Blocked by protected path policy in verify round ${input.round}: symlink alias scan exceeded safety limits (${[...new Set(truncatedSymlinkAliases.map(a => a.effectivePath))].slice(0, 5).join(', ')}).`,
        ...(resolvedBaseSha ? { resolvedBaseSha } : {}),
      }
    }

    const escapedSymlinkAliases = symlinkAliases.filter(alias => alias.escaped)
    if (escapedSymlinkAliases.length > 0) {
      return {
        passed: false,
        output: `Blocked by protected path policy in verify round ${input.round}: symlink chain escapes repository root (${[...new Set(escapedSymlinkAliases.map(a => a.effectivePath))].slice(0, 5).join(', ')}).`,
        ...(resolvedBaseSha ? { resolvedBaseSha } : {}),
      }
    }

    const blockedVerifyPaths = [
      ...changedPaths.filter(filePath => isProtectedPath(filePath, input.protectedPaths)),
      ...symlinkAliases
        .filter(alias => isProtectedPath(alias.effectivePath, input.protectedPaths))
        .map(alias => `${alias.effectivePath} (via symlink target ${alias.targetPath})`),
    ]
    if (blockedVerifyPaths.length > 0) {
      return {
        passed: false,
        output: `Blocked by protected path policy in verify round ${input.round}: ${[...new Set(blockedVerifyPaths)].join(', ')}.`,
        ...(resolvedBaseSha ? { resolvedBaseSha } : {}),
      }
    }

    interface GuardedManifestEntry {
      oldMode: string
      newMode: string
      beforePath: string | null
      afterPath: string | null
      guardPath: string
      escapedSymlink?: boolean
    }
    const entryByPath = new Map(appliedEntries.map(entry => [entry.path, entry]))
    const guardedEntries: GuardedManifestEntry[] = appliedEntries
      .filter(entry => isGuardedManifestPath(entry.path))
      .map(entry => ({
        oldMode: entry.oldMode,
        newMode: entry.newMode,
        beforePath: entry.oldMode !== '000000' ? entry.path : null,
        afterPath: entry.newMode !== '000000' ? entry.path : null,
        guardPath: entry.path,
      }))
    const seenGuardedPairs = new Set(guardedEntries.map(e => `${e.guardPath}\0${e.beforePath ?? ''}\0${e.afterPath ?? ''}`))
    for (const alias of symlinkAliases) {
      if (!isGuardedManifestPath(alias.effectivePath))
        continue
      const targetEntry = entryByPath.get(alias.targetPath)
      const pairKey = `${alias.effectivePath}\0${alias.beforeTargetPath ?? ''}\0${alias.afterTargetPath ?? ''}`
      if (!seenGuardedPairs.has(pairKey)) {
        seenGuardedPairs.add(pairKey)
        guardedEntries.push({
          oldMode: targetEntry && alias.beforeTargetPath === alias.targetPath ? targetEntry.oldMode : (alias.beforeTargetPath ? '100644' : '000000'),
          newMode: targetEntry && alias.afterTargetPath === alias.targetPath ? targetEntry.newMode : (alias.afterTargetPath ? '100644' : '000000'),
          beforePath: alias.beforeTargetPath,
          afterPath: alias.afterTargetPath,
          guardPath: alias.effectivePath,
          ...(alias.escaped ? { escapedSymlink: true } : {}),
        })
      }
    }
    if (guardedEntries.length > 0) {
      const UTF8_DECODER_KEEP_BOM = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true })
      const readGitBlobOrMissing = async (
        objectSpec: string,
        opts: { env?: NodeJS.ProcessEnv | undefined, maxBuffer?: number, required?: boolean } = {},
      ): Promise<Result<string | null, string>> => {
        const isHead = objectSpec.startsWith('HEAD:')
        const rawRel = isHead ? objectSpec.slice('HEAD:'.length) : (objectSpec.startsWith(':') ? objectSpec.slice(1) : objectSpec)
        const symlinkMap = isHead ? headSymlinks : stagedSymlinks
        let resolvedRel = rawRel
        if (symlinkMap.size > 0 && (isHead || objectSpec.startsWith(':'))) {
          const resolved = resolvePathThroughSymlinks(rawRel, symlinkMap)
          if (resolved.escaped || resolved.resolved === null)
            return err(`symlink path ${rawRel} escapes repository root`)
          resolvedRel = resolved.resolved
        }
        const blobOids = isHead ? headBlobOids : stagedBlobOids
        const oid = blobOids.get(resolvedRel)
        if (!oid) {
          if (opts.required)
            return err(`missing git object id for ${resolvedRel}`)
          return ok<string | null>(null)
        }
        return runProjectGit(['cat-file', 'blob', oid], {
          cwd: input.workspaceDir,
          ...(opts.env ? { env: opts.env } : {}),
          encoding: 'buffer',
          maxBuffer: opts.maxBuffer ?? 2 * 1024 * 1024,
        }).then(({ stdout }) => ok<string | null>(UTF8_DECODER_KEEP_BOM.decode(stdout)), (error: unknown) => {
          const detail = typeof error === 'object' && error !== null && 'stderr' in error
            ? String(error.stderr).trim()
            : error instanceof Error
              ? error.message
              : String(error)
          return err(detail || `unknown git cat-file error for ${resolvedRel}`)
        })
      }
      const manifestProblems: string[] = []
      const validatedLockfiles = new Set<string>()
      const changedDepManifests: Array<{ path: string, after: string }> = []
      const changedWorkspaceConfigs: Array<{ path: string, after: string }> = []
      const readStagedWorkspaceConfig = async (dir: string): Promise<WorkspaceLockfileConfig | undefined> => {
        const wsPath = dir ? `${dir}/pnpm-workspace.yaml` : 'pnpm-workspace.yaml'
        const wsRes = await readGitBlobOrMissing(`:${wsPath}`, { env: verifyIndexEnv })
        if (wsRes._tag === 'Err') {
          manifestProblems.push(`${wsPath}: failed to read staged workspace config (${wsRes.error})`)
          return undefined
        }
        if (wsRes.value === null)
          return {}
        return extractWorkspaceLockfileConfig(wsRes.value) ?? {}
      }
      const readStagedWorkspacePatterns = async (dir: string, isPnpmLock: boolean): Promise<string[] | null> => {
        const cfgPath = isPnpmLock
          ? (dir ? `${dir}/pnpm-workspace.yaml` : 'pnpm-workspace.yaml')
          : (dir ? `${dir}/package.json` : 'package.json')
        const cfgRes = await readGitBlobOrMissing(`:${cfgPath}`, { env: verifyIndexEnv })
        if (cfgRes._tag === 'Err') {
          manifestProblems.push(`${cfgPath}: failed to read staged workspace patterns (${cfgRes.error})`)
          return null
        }
        if (cfgRes.value === null)
          return null
        return isPnpmLock
          ? extractPnpmWorkspacePatterns(cfgRes.value)
          : extractNpmWorkspacePatterns(cfgRes.value)
      }
      const stagedTreePaths = stagedSnapshotRes.value.treePaths
      const stagedTreeWithAliases = [
        ...stagedTreePaths,
        ...symlinkAliases.filter(a => a.afterTargetPath !== null).map(a => a.effectivePath),
      ]
      for (const entry of guardedEntries) {
        if (entry.escapedSymlink) {
          manifestProblems.push(`${entry.guardPath}: symlink chain escapes repository root`)
          continue
        }
        if (!REGULAR_FILE_MODES.has(entry.oldMode) || !REGULAR_FILE_MODES.has(entry.newMode)) {
          manifestProblems.push(`${entry.guardPath}: non-regular manifest file mode (${entry.oldMode} -> ${entry.newMode})`)
          continue
        }
        let before: string | null = null
        if (entry.beforePath !== null) {
          const directChanged = entryByPath.get(entry.beforePath)
          const beforeRequired = directChanged !== undefined && directChanged.oldMode !== '000000'
          const beforeRes = await readGitBlobOrMissing(`HEAD:${entry.beforePath}`, { maxBuffer: 16 * 1024 * 1024, required: beforeRequired })
          if (beforeRes._tag === 'Err') {
            return {
              passed: false,
              output: `Failed to read base manifest ${entry.beforePath} in verify round ${input.round}:\n${beforeRes.error}`,
              ...(resolvedBaseSha ? { resolvedBaseSha } : {}),
            }
          }
          before = beforeRes.value
        }
        let after: string | null = null
        if (entry.afterPath !== null) {
          const directChanged = entryByPath.get(entry.afterPath)
          const afterRequired = directChanged !== undefined && directChanged.newMode !== '000000'
          const afterRes = await readGitBlobOrMissing(`:${entry.afterPath}`, { env: verifyIndexEnv, maxBuffer: 16 * 1024 * 1024, required: afterRequired })
          if (afterRes._tag === 'Err') {
            return {
              passed: false,
              output: `Failed to read patched manifest ${entry.afterPath} in verify round ${input.round}:\n${afterRes.error}`,
              ...(resolvedBaseSha ? { resolvedBaseSha } : {}),
            }
          }
          after = afterRes.value
        }
        let workspacePackageNames: Map<string, string> | undefined
        let importerManifestDeps: Map<string, ManifestDependencySpecs> | undefined
        let workspaceConfig: WorkspaceLockfileConfig | undefined
        const effectivePath = entry.guardPath
        const lowerPath = effectivePath.toLowerCase()
        const isPnpmLock = lowerPath === 'pnpm-lock.yaml' || lowerPath.endsWith('/pnpm-lock.yaml')
        const isNpmLock = lowerPath === 'package-lock.json'
          || lowerPath.endsWith('/package-lock.json')
          || lowerPath === 'npm-shrinkwrap.json'
          || lowerPath.endsWith('/npm-shrinkwrap.json')
        const isPackageJson = lowerPath === 'package.json' || lowerPath.endsWith('/package.json')
        const isWorkspaceYaml = lowerPath === 'pnpm-workspace.yaml' || lowerPath.endsWith('/pnpm-workspace.yaml')
        if (isPackageJson && after !== null && (before === null || hasPackageDependencyChanges(before, after)))
          changedDepManifests.push({ path: effectivePath, after })
        if (isWorkspaceYaml && after !== null && hasWorkspaceConfigChanges(before, after))
          changedWorkspaceConfigs.push({ path: effectivePath, after })
        if (isPnpmLock || isNpmLock) {
          validatedLockfiles.add(effectivePath)
          const lockDir = effectivePath.includes('/') ? effectivePath.slice(0, effectivePath.lastIndexOf('/')) : ''
          if (isPnpmLock)
            workspaceConfig = await readStagedWorkspaceConfig(lockDir)
          const importers = isPnpmLock
            ? new Set([...extractLockfileBaselineImporters(before), ...extractLockfileBaselineImporters(after)])
            : new Set([...extractNpmLockfileBaselineImporters(before), ...extractNpmLockfileBaselineImporters(after)])
          const wsPatterns = await readStagedWorkspacePatterns(lockDir, isPnpmLock)
          if (wsPatterns !== null) {
            for (const wsImporter of discoverWorkspaceImporters(lockDir, wsPatterns, stagedTreeWithAliases, stagedSymlinks))
              importers.add(wsImporter)
          }
          if (isPnpmLock && before !== null)
            workspacePackageNames = new Map<string, string>()
          const loadedManifestDeps = new Map<string, ManifestDependencySpecs>()
          for (const importer of importers) {
            const pkgRel = importer === '.'
              ? (lockDir ? `${lockDir}/package.json` : 'package.json')
              : posixPath.normalize(lockDir ? `${lockDir}/${importer}/package.json` : `${importer}/package.json`)
            if (pkgRel.startsWith('../') || pkgRel.startsWith('/'))
              continue
            if (workspacePackageNames) {
              const basePkgRes = await readGitBlobOrMissing(`HEAD:${pkgRel}`)
              if (basePkgRes._tag === 'Err') {
                manifestProblems.push(`${pkgRel}: failed to read baseline package.json (${basePkgRes.error})`)
              }
              else if (basePkgRes.value !== null) {
                try {
                  const parsed = JSON.parse(basePkgRes.value) as { name?: unknown }
                  if (typeof parsed.name === 'string' && parsed.name.trim().length > 0)
                    workspacePackageNames.set(importer, parsed.name.trim().toLowerCase())
                }
                catch {
                  // Ignore unparseable baseline importer package.json.
                }
              }
            }
            const stagedPkgRes = await readGitBlobOrMissing(`:${pkgRel}`, { env: verifyIndexEnv })
            if (stagedPkgRes._tag === 'Err') {
              manifestProblems.push(`${pkgRel}: failed to read staged package.json (${stagedPkgRes.error})`)
            }
            else if (stagedPkgRes.value !== null) {
              const depSpecs = extractManifestDependencySpecs(stagedPkgRes.value)
              if (depSpecs === null)
                manifestProblems.push(`${pkgRel}: is not a valid JSON object`)
              else
                loadedManifestDeps.set(importer, depSpecs)
            }
          }
          if (loadedManifestDeps.size > 0)
            importerManifestDeps = loadedManifestDeps
        }
        manifestProblems.push(
          ...checkManifestChange(
            effectivePath,
            before,
            after,
            {
              ...(workspacePackageNames ? { workspacePackageNames } : {}),
              ...(importerManifestDeps ? { importerManifestDeps } : {}),
              ...(workspaceConfig ? { workspaceConfig } : {}),
            },
          ),
        )
      }
      // When a patch changes dependencies/overrides in package.json without updating its governing lockfile,
      // validate that lockfile against the staged package.json specifiers, overrides, and workspace config.
      for (const changed of changedDepManifests) {
        const depSpecs = extractManifestDependencySpecs(changed.after)
        if (!depSpecs)
          continue
        const pkgDir = changed.path.includes('/') ? changed.path.slice(0, changed.path.lastIndexOf('/')) : ''
        const ancestorDirs: string[] = []
        let cur = pkgDir
        while (true) {
          ancestorDirs.push(cur)
          if (cur === '')
            break
          const slash = cur.lastIndexOf('/')
          cur = slash === -1 ? '' : cur.slice(0, slash)
        }
        for (const lockDir of ancestorDirs) {
          const importerKey = lockDir === ''
            ? (pkgDir || '.')
            : (pkgDir === lockDir ? '.' : pkgDir.slice(lockDir.length + 1))
          let npmShrinkwrapActive = false
          for (const lockName of ['pnpm-lock.yaml', 'npm-shrinkwrap.json', 'package-lock.json'] as const) {
            if (lockName === 'package-lock.json' && npmShrinkwrapActive)
              continue
            const lockPath = lockDir ? `${lockDir}/${lockName}` : lockName
            if (validatedLockfiles.has(lockPath)) {
              if (lockName === 'npm-shrinkwrap.json')
                npmShrinkwrapActive = true
              continue
            }
            const lockRes = await readGitBlobOrMissing(`:${lockPath}`, { env: verifyIndexEnv, maxBuffer: 16 * 1024 * 1024 })
            if (lockRes._tag === 'Err') {
              manifestProblems.push(`${lockPath}: failed to read staged lockfile (${lockRes.error})`)
              continue
            }
            const lockText = lockRes.value
            if (lockText === null)
              continue
            if (lockName === 'npm-shrinkwrap.json')
              npmShrinkwrapActive = true
            const isPnpmLock = lockName === 'pnpm-lock.yaml'
            const lockImporters = isPnpmLock
              ? extractLockfileBaselineImporters(lockText)
              : extractNpmLockfileBaselineImporters(lockText)
            const inLockfile = lockImporters.includes(importerKey)
            let inWorkspace = importerKey === '.'
            if (!inLockfile && !inWorkspace) {
              const wsPatterns = await readStagedWorkspacePatterns(lockDir, isPnpmLock)
              if (wsPatterns !== null && matchWorkspaceMember(importerKey, wsPatterns))
                inWorkspace = true
            }
            if (!inLockfile && !inWorkspace)
              continue
            const depsMap = new Map<string, ManifestDependencySpecs>([[importerKey, depSpecs]])
            if (importerKey !== '.') {
              const rootPkgPath = lockDir ? `${lockDir}/package.json` : 'package.json'
              const rootPkgRes = await readGitBlobOrMissing(`:${rootPkgPath}`, { env: verifyIndexEnv })
              if (rootPkgRes._tag === 'Err') {
                manifestProblems.push(`${rootPkgPath}: failed to read staged root manifest (${rootPkgRes.error})`)
              }
              else if (rootPkgRes.value !== null) {
                const rootSpecs = extractManifestDependencySpecs(rootPkgRes.value)
                if (rootSpecs)
                  depsMap.set('.', rootSpecs)
              }
            }
            const wsConfig = isPnpmLock ? await readStagedWorkspaceConfig(lockDir) : undefined
            manifestProblems.push(...checkManifestChange(lockPath, lockText, lockText, {
              importerManifestDeps: depsMap,
              ...(wsConfig ? { workspaceConfig: wsConfig } : {}),
            }))
          }
        }
      }
      // When a patch changes packages, overrides, or catalogs in pnpm-workspace.yaml without updating
      // pnpm-lock.yaml, validate the governing pnpm-lock.yaml against the staged workspace config and members.
      for (const changedWs of changedWorkspaceConfigs) {
        const wsConfig = extractWorkspaceLockfileConfig(changedWs.after)
        if (!wsConfig)
          continue
        const wsDir = changedWs.path.includes('/') ? changedWs.path.slice(0, changedWs.path.lastIndexOf('/')) : ''
        const lockPath = wsDir ? `${wsDir}/pnpm-lock.yaml` : 'pnpm-lock.yaml'
        if (validatedLockfiles.has(lockPath))
          continue
        const lockRes = await readGitBlobOrMissing(`:${lockPath}`, { env: verifyIndexEnv, maxBuffer: 16 * 1024 * 1024 })
        if (lockRes._tag === 'Err') {
          manifestProblems.push(`${lockPath}: failed to read staged lockfile (${lockRes.error})`)
          continue
        }
        if (lockRes.value === null)
          continue
        const wsDepsMap = new Map<string, ManifestDependencySpecs>()
        const wsPatterns = extractPnpmWorkspacePatterns(changedWs.after)
        const wsImporters = new Set<string>(['.'])
        if (wsPatterns !== null) {
          for (const imp of discoverWorkspaceImporters(wsDir, wsPatterns, stagedTreeWithAliases, stagedSymlinks))
            wsImporters.add(imp)
        }
        for (const imp of wsImporters) {
          const pkgPath = imp === '.'
            ? (wsDir ? `${wsDir}/package.json` : 'package.json')
            : posixPath.normalize(wsDir ? `${wsDir}/${imp}/package.json` : `${imp}/package.json`)
          const pkgRes = await readGitBlobOrMissing(`:${pkgPath}`, { env: verifyIndexEnv })
          if (pkgRes._tag === 'Err') {
            manifestProblems.push(`${pkgPath}: failed to read staged workspace manifest (${pkgRes.error})`)
          }
          else if (pkgRes.value !== null) {
            const specs = extractManifestDependencySpecs(pkgRes.value)
            if (specs)
              wsDepsMap.set(imp, specs)
          }
        }
        manifestProblems.push(...checkManifestChange(lockPath, lockRes.value, lockRes.value, {
          workspaceConfig: wsConfig,
          ...(wsDepsMap.size > 0 ? { importerManifestDeps: wsDepsMap } : {}),
        }))
      }
      if (manifestProblems.length > 0) {
        return {
          passed: false,
          output: `Blocked by manifest guard in verify round ${input.round}: ${manifestProblems.join('; ')}.`,
          ...(resolvedBaseSha ? { resolvedBaseSha } : {}),
        }
      }
    }

    const checkEnv = { ...process.env, PATH: checkCommandPath() }
    const submodules = await findSubmodules(input.workspaceDir, ['HEAD', ...(originalHeadRef ? [originalHeadRef] : [])])
    const verifyOutcome = await withSubmodules(resolve(input.workspaceDir), submodules, async (nestedRepositories) => {
      const invocation = buildVerifyInvocation(input.verifyCommand, input.workspaceDir, useBwrap, {
        env: checkEnv,
        unshareNet: input.allowNetwork !== true,
        nestedRepositories,
      })
      return execFileAsync(invocation.command, invocation.args, {
        cwd: input.workspaceDir,
        env: buildVerifyEnv(checkEnv, { isolated: useBwrap }),
        maxBuffer: 4 * 1024 * 1024,
        ...(input.signal ? { signal: input.signal } : {}),
      })
    }).then(
      ({ stdout, stderr }) => ({
        passed: true,
        output: `${stdout}${stderr}`.trim(),
        ...(resolvedBaseSha ? { resolvedBaseSha } : {}),
      }),
      (error: unknown) => {
        const stdout = typeof error === 'object' && error !== null && 'stdout' in error ? String(error.stdout) : ''
        const stderr = typeof error === 'object' && error !== null && 'stderr' in error ? String(error.stderr) : ''
        const fallback = error instanceof Error ? error.message : String(error)
        const combined = isCleanupProblem(error)
          ? `Pulldemon could not clean up after the check command, so it does not publish this patch. Problem: ${error.message}`
          : `${stdout}${stderr}`.trim()
        return {
          passed: false,
          output: combined.length > 0 ? combined : fallback,
          ...(resolvedBaseSha ? { resolvedBaseSha } : {}),
        }
      },
    )
    return verifyOutcome
  }
  finally {
    if (verifyIndexEnv) {
      await runProjectGit(['reset', '--hard', 'HEAD'], {
        cwd: input.workspaceDir,
        env: verifyIndexEnv,
        maxBuffer: 2 * 1024 * 1024,
      }).catch(() => {
        // Best-effort cleanup of all applied files (including gitignored paths) via temporary index.
      })
    }
    await runGitResetClean(input.workspaceDir)
    if (switchedBaseRef && originalHeadRef) {
      await runProjectGit(['checkout', '--force', originalHeadRef], {
        cwd: input.workspaceDir,
        maxBuffer: 1024 * 1024,
      }).catch(() => {
        // Best-effort restore of original HEAD after checking out remote baseBranch.
      })
      await runGitResetClean(input.workspaceDir)
    }
    await rm(tempDir, { recursive: true, force: true }).catch(() => {
      // Best-effort cleanup of temp verify patch directory.
    })
  }
}
