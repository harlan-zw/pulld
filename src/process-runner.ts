import type { JsonValue, Result, TaskFailure } from './types.ts'
import { Buffer } from 'node:buffer'
import { execFile, spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { checkCommandPath, machineProgram } from './machine-program.ts'
import { err, isPlainObject, ok } from './types.ts'

export const DEFAULT_MAX_PROCESS_OUTPUT_BYTES = 256 * 1024
export const DEFAULT_KILL_GRACE_MS = 2_000

const SAFE_SUBPROCESS_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'COREPACK_HOME',
  'PNPM_HOME',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
] as const

export interface BoundedProcessRequest {
  command: string
  args: readonly string[]
  cwd: string
  env?: Record<string, string>
  maxOutputBytes?: number
  captureTail?: boolean
  timeoutMs?: number
  signal?: AbortSignal
  killGraceMs?: number
}

export interface BoundedProcessOutput {
  exitCode: number
  stdout: string
  stderr: string
  stdoutTruncated: boolean
  stderrTruncated: boolean
}

export type BoundedProcessRunner = (request: BoundedProcessRequest) => Promise<BoundedProcessOutput>

export interface RunOutdatedDepsOptions {
  workspaceDir: string
  exec?: BoundedProcessRunner
  fileExists?: (path: string) => boolean
  env?: NodeJS.ProcessEnv
  bwrapAvailable?: boolean
  timeoutMs?: number
  signal?: AbortSignal
}

const execFileAsync = promisify(execFile)

function createAbortError(message: string): Error {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

export function buildSanitizedSubprocessEnv(
  source: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of SAFE_SUBPROCESS_ENV_KEYS) {
    const val = source[key]
    if (val !== undefined)
      out[key] = val
  }
  for (const [key, value] of Object.entries(extra))
    out[key] = value
  return out
}

/**
 * Pure probe checking whether bubblewrap (`bwrap`) can create an isolated PID namespace.
 * Deliberately stateless with no module-level cache singleton; callers may cache per-session.
 */
export async function probeBwrapAvailable(): Promise<boolean> {
  return execFileAsync(
    machineProgram('bwrap', process.env.PATH),
    ['--unshare-pid', '--ro-bind', '/', '/', 'true'],
    { timeout: 2_000 },
  ).then(() => true, () => false)
}

const MINIMAL_BWRAP_OS_RO_BINDS = [
  '/usr',
  '/etc',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/nix',
] as const

function tryRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath)
  }
  catch {
    return resolve(targetPath)
  }
}

function isWithinDirectory(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(`${root}/`)
}

export function buildReadOnlyBwrapCommand(
  command: string,
  args: readonly string[],
  workspaceDir: string,
  bwrapAvailable: boolean,
  extraReadOnlyBinds: readonly string[] = [],
): { command: string, args: string[] } {
  if (!bwrapAvailable)
    return { command, args: [...args] }

  const resolvedWorkspace = resolve(workspaceDir)
  const resolvedHome = resolve(homedir())
  const bwrapArgs: string[] = [
    '--die-with-parent',
    '--unshare-pid',
    '--unshare-ipc',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--perms',
    '0700',
    '--dir',
    '/tmp/pulld-runtime',
  ]

  const mountedPrefixes: string[] = []
  const seenBinds = new Set<string>()
  const addRoBind = (rawPath: string): void => {
    const resolvedPath = resolve(rawPath)
    if (resolvedPath === '/' || resolvedPath === resolvedHome)
      return
    if (seenBinds.has(resolvedPath))
      return
    seenBinds.add(resolvedPath)
    bwrapArgs.push('--ro-bind', resolvedPath, resolvedPath)
    mountedPrefixes.push(resolvedPath)
  }

  // Mount only minimal OS runtime directories (never `/` or host `$HOME`).
  for (const osDir of MINIMAL_BWRAP_OS_RO_BINDS) {
    if (existsSync(osDir))
      addRoBind(osDir)
  }

  // On systemd-resolved hosts (including Ubuntu 24.04 GitHub Actions runners),
  // `/etc/resolv.conf` is a symlink into `/run/systemd/resolve/stub-resolv.conf`.
  // Bind the resolved target file read-only so DNS resolution works inside `bwrap`.
  if (existsSync('/etc/resolv.conf')) {
    const resolvedResolv = tryRealpath('/etc/resolv.conf')
    if (
      resolvedResolv !== '/etc/resolv.conf'
      && !mountedPrefixes.some(prefix => isWithinDirectory(resolvedResolv, prefix))
      && existsSync(resolvedResolv)
    ) {
      addRoBind(resolvedResolv)
    }
  }

  // Ensure the Node runtime directory is readable when installed outside `/usr`
  // (e.g. nvm, mise, volta, toolcache), without mounting arbitrary caller command paths or `$HOME`.
  const runtimeDirs: string[] = [dirname(resolve(process.execPath)), dirname(tryRealpath(process.execPath))]
  for (const runtimeDir of runtimeDirs) {
    if (!mountedPrefixes.some(prefix => isWithinDirectory(runtimeDir, prefix)) && existsSync(runtimeDir))
      addRoBind(runtimeDir)
  }

  addRoBind(resolvedWorkspace)
  for (const bindPath of extraReadOnlyBinds)
    addRoBind(bindPath)

  bwrapArgs.push('--chdir', resolvedWorkspace, '--', command, ...args)

  return {
    // The command can get the PATH of the person, so look on that one.
    command: machineProgram('bwrap', checkCommandPath(), workspaceDir),
    args: bwrapArgs,
  }
}

export function runBoundedProcess(request: BoundedProcessRequest): Promise<BoundedProcessOutput> {
  const maxBytes = request.maxOutputBytes ?? DEFAULT_MAX_PROCESS_OUTPUT_BYTES
  const captureTail = request.captureTail === true
  const killGraceMs = request.killGraceMs ?? DEFAULT_KILL_GRACE_MS

  return new Promise<BoundedProcessOutput>((resolvePromise, rejectPromise) => {
    if (request.signal?.aborted) {
      rejectPromise(createAbortError('Process aborted before starting.'))
      return
    }

    const detached = process.platform !== 'win32'
    const child = spawn(request.command, [...request.args], {
      cwd: request.cwd,
      env: request.env ?? buildSanitizedSubprocessEnv(),
      shell: false,
      detached,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let stdoutTruncated = false
    let stderrTruncated = false
    let settled = false
    let exited = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const clearKillTimer = (): void => {
      if (killTimer !== undefined) {
        clearTimeout(killTimer)
        killTimer = undefined
      }
    }

    const sendSignalToTree = (sig: NodeJS.Signals): void => {
      if (detached && typeof child.pid === 'number' && child.pid > 0) {
        try {
          process.kill(-child.pid, sig)
          return
        }
        catch {
          // Process group may already have exited or be unsupported; fall back to direct child.kill.
        }
      }
      try {
        child.kill(sig)
      }
      catch {
        // Child may already have exited; kill error is ignorable.
      }
    }

    const terminateProcessTree = (): void => {
      if (exited && !detached)
        return
      sendSignalToTree('SIGTERM')
      clearKillTimer()
      killTimer = setTimeout(() => {
        killTimer = undefined
        if (!exited || detached)
          sendSignalToTree('SIGKILL')
      }, killGraceMs)
      killTimer.unref()
    }

    const finish = (outcome: { ok: true, value: BoundedProcessOutput } | { ok: false, error: Error }): void => {
      if (settled)
        return
      settled = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      request.signal?.removeEventListener('abort', onAbort)
      if (outcome.ok)
        resolvePromise(outcome.value)
      else
        rejectPromise(outcome.error)
    }

    const onAbort = (): void => {
      terminateProcessTree()
      finish({ ok: false, error: createAbortError('Process aborted.') })
    }

    request.signal?.addEventListener('abort', onAbort, { once: true })

    if (request.timeoutMs !== undefined && request.timeoutMs > 0) {
      timer = setTimeout(() => {
        terminateProcessTree()
        finish({ ok: false, error: new Error(`Process timed out after ${request.timeoutMs}ms.`) })
      }, request.timeoutMs)
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (captureTail) {
        stdoutChunks.push(chunk)
        stdoutBytes += chunk.byteLength
        if (stdoutBytes > maxBytes) {
          stdoutTruncated = true
          const combined = Buffer.concat(stdoutChunks, stdoutBytes)
          const tail = combined.subarray(combined.byteLength - maxBytes)
          stdoutChunks.length = 0
          stdoutChunks.push(Buffer.from(tail))
          stdoutBytes = tail.byteLength
        }
        return
      }
      if (stdoutBytes >= maxBytes) {
        stdoutTruncated = true
        return
      }
      const remaining = maxBytes - stdoutBytes
      if (chunk.byteLength > remaining) {
        stdoutChunks.push(chunk.subarray(0, remaining))
        stdoutBytes += remaining
        stdoutTruncated = true
      }
      else {
        stdoutChunks.push(chunk)
        stdoutBytes += chunk.byteLength
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= maxBytes) {
        stderrTruncated = true
        return
      }
      const remaining = maxBytes - stderrBytes
      if (chunk.byteLength > remaining) {
        stderrChunks.push(chunk.subarray(0, remaining))
        stderrBytes += remaining
        stderrTruncated = true
      }
      else {
        stderrChunks.push(chunk)
        stderrBytes += chunk.byteLength
      }
    })

    child.once('exit', () => {
      exited = true
      if (!detached)
        clearKillTimer()
    })

    child.on('error', (error: Error) => {
      exited = true
      clearKillTimer()
      finish({ ok: false, error })
    })

    child.on('close', (code: number | null) => {
      exited = true
      if (!detached)
        clearKillTimer()
      finish({
        ok: true,
        value: {
          exitCode: code ?? 1,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          stdoutTruncated,
          stderrTruncated,
        },
      })
    })
  })
}

export async function runOutdatedDepsCheck(
  options: RunOutdatedDepsOptions,
): Promise<Result<JsonValue, TaskFailure>> {
  const checkExists = options.fileExists ?? existsSync
  const exec = options.exec ?? runBoundedProcess
  const sourceEnv = options.env ?? process.env
  const usePnpm = checkExists(join(options.workspaceDir, 'pnpm-lock.yaml'))
  const baseCommand = usePnpm ? 'pnpm' : 'npm'
  const baseArgs = usePnpm
    ? ['outdated', '--recursive', '--format', 'json']
    : ['outdated', '--json', '--ignore-scripts']

  const bwrapAvailable = options.bwrapAvailable !== undefined
    ? options.bwrapAvailable
    : (exec === runBoundedProcess ? await probeBwrapAvailable() : false)
  const pkgManagerBinds: string[] = []
  if (bwrapAvailable) {
    const searchPaths = [
      ...(sourceEnv.PNPM_HOME ? [sourceEnv.PNPM_HOME] : []),
      ...(sourceEnv.PATH ? sourceEnv.PATH.split(':') : []),
    ]
    for (const rawDir of searchPaths) {
      const dir = rawDir.trim()
      if (!dir)
        continue
      const candidate = join(dir, baseCommand)
      if (existsSync(candidate)) {
        pkgManagerBinds.push(resolve(dir), dirname(tryRealpath(candidate)))
        break
      }
    }
  }
  const wrapped = buildReadOnlyBwrapCommand(baseCommand, baseArgs, options.workspaceDir, bwrapAvailable, pkgManagerBinds)

  // Deliberately omit GH_TOKEN and disable lifecycle scripts / packageManager downloads.
  const execRes = await exec({
    command: wrapped.command,
    args: wrapped.args,
    cwd: options.workspaceDir,
    env: buildSanitizedSubprocessEnv(sourceEnv, {
      npm_config_ignore_scripts: 'true',
      PNPM_MANAGE_PACKAGE_MANAGER_VERSIONS: 'false',
      ...(bwrapAvailable
        ? {
            HOME: '/tmp/pulld-tool-home',
            XDG_CACHE_HOME: '/tmp/pulld-tool-cache',
            XDG_CONFIG_HOME: '/tmp/pulld-tool-config',
            XDG_STATE_HOME: '/tmp/pulld-tool-state',
            XDG_DATA_HOME: '/tmp/pulld-tool-data',
            XDG_RUNTIME_DIR: '/tmp/pulld-runtime',
            npm_config_cache: '/tmp/pulld-tool-npm-cache',
            pnpm_config_manage_package_manager_versions: 'false',
          }
        : {}),
    }),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  }).then(ok, (error: unknown): Result<never, TaskFailure> => {
    const message = error instanceof Error ? error.message : String(error)
    return err({ _tag: 'Transient', message })
  })

  if (execRes._tag === 'Err')
    return execRes

  const res = execRes.value
  // Both pnpm outdated and npm outdated exit 1 when outdated dependencies exist.
  if (res.exitCode !== 0 && res.exitCode !== 1) {
    const detail = res.stderr.trim() || res.stdout.trim() || `${baseCommand} outdated exited with status ${res.exitCode}.`
    return err({ _tag: 'Transient', message: detail })
  }

  const trimmed = res.stdout.trim()
  if (trimmed.length === 0) {
    if (res.exitCode === 0)
      return ok({})
    const detail = res.stderr.trim() || `${baseCommand} outdated exited with status ${res.exitCode} without JSON output.`
    return err({ _tag: 'Transient', message: detail })
  }

  try {
    return ok(JSON.parse(trimmed) as JsonValue)
  }
  catch {
    const detail = res.stderr.trim() || `${baseCommand} outdated returned invalid JSON.`
    return err({ _tag: 'Transient', message: detail })
  }
}

export function extractAuthorLogin(raw: unknown): string {
  if (typeof raw === 'string')
    return raw
  if (isPlainObject(raw) && typeof raw.login === 'string')
    return raw.login
  return ''
}
