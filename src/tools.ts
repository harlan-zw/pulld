import type { ScrubberOptions } from './scrubber.ts'
import type { JsonObject, JsonValue, Result, TaskFailure } from './types.ts'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  isValidToolName,
  MAX_TOOL_ERROR_CHARS,
  MAX_TOOL_OUTPUT_CHARS,
} from './protocol.ts'
import { redactSecrets, truncateOutput } from './scrubber.ts'
import { err, isPlainObject, ok } from './types.ts'

export const DEFAULT_TOOL_TIMEOUT_MS = 30_000
export const DEFAULT_TOOL_MAX_PROCESS_OUTPUT_BYTES = 256 * 1024

const REPO_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,38}\/[\w.-]{1,100}$/i
const SAFE_GIT_REF_PATTERN = /^[a-z0-9][\w./-]{0,255}$/i
const PARTIAL_PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g

const SAFE_TOOL_ENV_KEYS = [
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

export type PulldToolAccess = 'read'

export interface PulldToolExecRequest {
  command: string
  args: readonly string[]
  cwd: string
  env?: Record<string, string>
  maxOutputBytes?: number
  captureTail?: boolean
  timeoutMs?: number
  signal?: AbortSignal
}

export interface PulldToolExecOutput {
  exitCode: number
  stdout: string
  stderr: string
  stdoutTruncated: boolean
  stderrTruncated: boolean
}

export type PulldToolProcessRunner = (request: PulldToolExecRequest) => Promise<PulldToolExecOutput>

export interface PulldToolContext {
  repository: string
  workspaceDir: string
  githubToken?: string
  privateDetails?: readonly string[]
  signal: AbortSignal
  exec: PulldToolProcessRunner
  fileExists?: (path: string) => boolean
  bwrapAvailable?: boolean
}

export interface PulldToolDefinition<Input = JsonObject> {
  readonly name: string
  readonly description: string
  readonly access: PulldToolAccess
  readonly parseInput: (raw: JsonObject) => Result<Input, TaskFailure>
  readonly run: (input: Input, ctx: PulldToolContext) => Promise<Result<string, TaskFailure>>
}

export interface AnyPulldTool {
  readonly name: string
  readonly description: string
  readonly access: PulldToolAccess
  readonly invoke: (raw: JsonObject, ctx: PulldToolContext) => Promise<Result<string, TaskFailure>>
}

export interface PulldTool<Input = JsonObject> extends PulldToolDefinition<Input>, AnyPulldTool {}

export interface PulldToolSummary {
  name: string
  description: string
  access: PulldToolAccess
}

export interface PulldToolExecutionResult {
  ok: boolean
  output?: string
  error?: string
}

export interface PulldToolRegistryOptions {
  timeoutMs?: number
  maxOutputChars?: number
  maxErrorChars?: number
}

export interface PulldToolExecuteContext {
  repository: string
  workspaceDir: string
  githubToken?: string
  privateDetails?: readonly string[]
  signal?: AbortSignal
  exec?: PulldToolProcessRunner
  fileExists?: (path: string) => boolean
  bwrapAvailable?: boolean
}

export interface PulldToolRegistry {
  list: () => PulldToolSummary[]
  get: (name: string) => AnyPulldTool | undefined
  execute: (
    name: string,
    rawArgs: JsonObject,
    ctx: PulldToolExecuteContext,
  ) => Promise<PulldToolExecutionResult>
}

export function isValidRepoSlug(value: string): boolean {
  if (!REPO_SLUG_PATTERN.test(value))
    return false
  const name = value.split('/')[1]
  return name !== undefined && name !== '.' && name !== '..'
}

export function scrubToolText(input: string, options: ScrubberOptions = {}): string {
  const withoutPartialKey = input.replace(PARTIAL_PRIVATE_KEY_PATTERN, '[REDACTED_PRIVATE_KEY]')
  return redactSecrets(withoutPartialKey, options)
}

export function buildSanitizedToolEnv(
  source: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of SAFE_TOOL_ENV_KEYS) {
    const val = source[key]
    if (val !== undefined)
      out[key] = val
  }
  for (const [key, value] of Object.entries(extra))
    out[key] = value
  return out
}

const execFileAsync = promisify(execFile)
let toolBwrapAvailableCache: boolean | undefined

export async function probeToolBwrapAvailable(): Promise<boolean> {
  if (toolBwrapAvailableCache !== undefined)
    return toolBwrapAvailableCache
  toolBwrapAvailableCache = await execFileAsync(
    'bwrap',
    ['--unshare-pid', '--ro-bind', '/', '/', 'true'],
    { timeout: 2000 },
  ).then(() => true, () => false)
  return toolBwrapAvailableCache
}

export function buildReadOnlyToolSandboxCommand(
  command: string,
  args: readonly string[],
  workspaceDir: string,
  bwrapAvailable: boolean,
): { command: string, args: string[] } {
  if (!bwrapAvailable)
    return { command, args: [...args] }
  const resolvedWorkspace = resolve(workspaceDir)
  return {
    command: 'bwrap',
    args: [
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--ro-bind',
      '/',
      '/',
      '--proc',
      '/proc',
      '--dev',
      '/dev',
      '--tmpfs',
      '/tmp',
      '--ro-bind',
      resolvedWorkspace,
      resolvedWorkspace,
      '--chdir',
      resolvedWorkspace,
      '--',
      command,
      ...args,
    ],
  }
}

export function defaultToolProcessRunner(request: PulldToolExecRequest): Promise<PulldToolExecOutput> {
  const maxBytes = request.maxOutputBytes ?? DEFAULT_TOOL_MAX_PROCESS_OUTPUT_BYTES
  const captureTail = request.captureTail === true
  return new Promise<PulldToolExecOutput>((resolvePromise, rejectPromise) => {
    if (request.signal?.aborted) {
      rejectPromise(new Error('Tool command aborted before starting.'))
      return
    }

    const child = spawn(request.command, [...request.args], {
      cwd: request.cwd,
      env: request.env ?? buildSanitizedToolEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let stdoutTruncated = false
    let stderrTruncated = false
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const finish = (outcome: { ok: true, value: PulldToolExecOutput } | { ok: false, error: Error }): void => {
      if (settled)
        return
      settled = true
      if (timer !== undefined)
        clearTimeout(timer)
      request.signal?.removeEventListener('abort', onAbort)
      if (outcome.ok)
        resolvePromise(outcome.value)
      else
        rejectPromise(outcome.error)
    }

    const killChild = (): void => {
      try {
        child.kill('SIGTERM')
      }
      catch {
        // Child may already have exited; kill error is ignorable.
      }
    }

    const onAbort = (): void => {
      killChild()
      finish({ ok: false, error: new Error('Tool command aborted.') })
    }

    request.signal?.addEventListener('abort', onAbort, { once: true })

    if (request.timeoutMs !== undefined && request.timeoutMs > 0) {
      timer = setTimeout(() => {
        killChild()
        finish({ ok: false, error: new Error(`Tool command timed out after ${request.timeoutMs}ms.`) })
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

    child.on('error', (error: Error) => {
      finish({ ok: false, error })
    })

    child.on('close', (code: number | null) => {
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

export function definePulldTool<Input = JsonObject>(spec: PulldToolDefinition<Input>): PulldTool<Input> {
  if (!isValidToolName(spec.name))
    throw new Error(`Invalid Pulld tool name "${spec.name}". Use lowercase slug characters [a-z0-9_-] up to 64 chars.`)
  if (spec.access !== 'read')
    throw new Error(`Unsupported Pulld tool access "${String(spec.access)}". Only read-only tools are supported.`)

  return {
    name: spec.name,
    description: spec.description,
    access: spec.access,
    parseInput: spec.parseInput,
    run: spec.run,
    invoke: async (raw: JsonObject, ctx: PulldToolContext): Promise<Result<string, TaskFailure>> => {
      const parsed = spec.parseInput(raw)
      if (parsed._tag === 'Err')
        return parsed
      return spec.run(parsed.value, ctx)
    },
  }
}

export function createPulldToolRegistry(
  tools: readonly AnyPulldTool[],
  options: PulldToolRegistryOptions = {},
): PulldToolRegistry {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS
  const maxOutputChars = options.maxOutputChars ?? MAX_TOOL_OUTPUT_CHARS
  const maxErrorChars = options.maxErrorChars ?? MAX_TOOL_ERROR_CHARS

  const byName = new Map<string, AnyPulldTool>()
  for (const tool of tools) {
    if (!isValidToolName(tool.name))
      throw new Error(`Invalid Pulld tool name "${tool.name}".`)
    if (tool.access !== 'read')
      throw new Error(`Tool "${tool.name}" must declare access: "read".`)
    if (byName.has(tool.name))
      throw new Error(`Duplicate Pulld tool registration: "${tool.name}".`)
    byName.set(tool.name, tool)
  }

  return {
    list: (): PulldToolSummary[] => [...byName.values()].map(tool => ({
      name: tool.name,
      description: tool.description,
      access: tool.access,
    })),

    get: (name: string): AnyPulldTool | undefined => byName.get(name),

    execute: async (
      name: string,
      rawArgs: JsonObject,
      ctx: PulldToolExecuteContext,
    ): Promise<PulldToolExecutionResult> => {
      const privateDetails: string[] = [
        ...(ctx.privateDetails ?? []),
        ...(ctx.githubToken && ctx.githubToken.trim().length >= 4 ? [ctx.githubToken.trim()] : []),
      ]
      const scrubOpts: ScrubberOptions = privateDetails.length > 0 ? { privateDetails } : {}
      const cleanError = (msg: string): string => truncateOutput(scrubToolText(msg, scrubOpts), maxErrorChars)
      const cleanOutput = (out: string): string => truncateOutput(scrubToolText(out, scrubOpts), maxOutputChars)

      if (!isValidToolName(name))
        return { ok: false, error: cleanError(`Invalid tool name: "${name}".`) }

      const tool = byName.get(name)
      if (!tool)
        return { ok: false, error: cleanError(`Unknown tool: "${name}".`) }

      if (!isPlainObject(rawArgs))
        return { ok: false, error: cleanError('Tool arguments must be a JSON object.') }

      const controller = new AbortController()
      let timedOut = false
      let externallyAborted = false

      const onExternalAbort = (): void => {
        externallyAborted = true
        controller.abort(ctx.signal?.reason)
      }
      if (ctx.signal) {
        if (ctx.signal.aborted) {
          return { ok: false, error: cleanError(`Tool "${name}" was aborted before starting.`) }
        }
        ctx.signal.addEventListener('abort', onExternalAbort, { once: true })
      }

      const timer = setTimeout(() => {
        timedOut = true
        controller.abort(new Error(`Tool "${name}" timed out after ${timeoutMs}ms.`))
      }, timeoutMs)

      const abortPromise = new Promise<Result<string, TaskFailure>>((resolveAbort) => {
        controller.signal.addEventListener('abort', () => {
          resolveAbort(err({
            _tag: 'Transient',
            message: timedOut
              ? `Tool "${name}" timed out after ${timeoutMs}ms.`
              : `Tool "${name}" was aborted.`,
          }))
        }, { once: true })
      })

      const execCtx: PulldToolContext = {
        repository: ctx.repository,
        workspaceDir: ctx.workspaceDir,
        ...(ctx.githubToken !== undefined ? { githubToken: ctx.githubToken } : {}),
        ...(privateDetails.length > 0 ? { privateDetails } : {}),
        signal: controller.signal,
        exec: ctx.exec ?? defaultToolProcessRunner,
        ...(ctx.fileExists !== undefined ? { fileExists: ctx.fileExists } : {}),
        ...(ctx.bwrapAvailable !== undefined ? { bwrapAvailable: ctx.bwrapAvailable } : {}),
      }

      try {
        const invokePromise = Promise.resolve()
          .then(() => tool.invoke(rawArgs, execCtx))
          .catch((error: unknown): Result<string, TaskFailure> => {
            const msg = error instanceof Error ? error.message : String(error)
            return err({ _tag: 'Permanent', message: `Tool "${name}" failed: ${msg}` })
          })

        const outcome = await Promise.race([invokePromise, abortPromise])

        if (timedOut)
          return { ok: false, error: cleanError(`Tool "${name}" timed out after ${timeoutMs}ms.`) }
        if (externallyAborted)
          return { ok: false, error: cleanError(`Tool "${name}" was aborted.`) }

        if (outcome._tag === 'Err')
          return { ok: false, error: cleanError(outcome.error.message) }

        return { ok: true, output: cleanOutput(outcome.value) }
      }
      finally {
        clearTimeout(timer)
        ctx.signal?.removeEventListener('abort', onExternalAbort)
      }
    },
  }
}

function buildGhToolEnv(ctx: PulldToolContext): Record<string, string> {
  return buildSanitizedToolEnv(process.env, {
    ...(ctx.githubToken ? { GH_TOKEN: ctx.githubToken } : {}),
  })
}

function formatTailWithBudget(raw: string, maxChars: number): string {
  if (raw.length <= maxChars)
    return raw
  const prefix = '...[truncated head]\n'
  const keep = Math.max(0, maxChars - prefix.length)
  return `${prefix}${raw.slice(-keep)}`
}

function extractAuthorLogin(raw: unknown): string {
  if (typeof raw === 'string')
    return raw
  if (isPlainObject(raw) && typeof raw.login === 'string')
    return raw.login
  return ''
}

function extractLabelNames(raw: unknown): string[] {
  if (!Array.isArray(raw))
    return []
  const labels: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim().length > 0)
      labels.push(item.trim())
    else if (isPlainObject(item) && typeof item.name === 'string' && item.name.trim().length > 0)
      labels.push(item.name.trim())
  }
  return labels
}

function assertPositiveSafeInt(value: unknown, fieldName: string): Result<number, TaskFailure> {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    return err({ _tag: 'Configuration', message: `${fieldName} must be a positive integer.` })
  return ok(value)
}

export function createBuiltinReadTools(): AnyPulldTool[] {
  const ciRunLog = definePulldTool<{ runId: number }>({
    name: 'ci-run-log',
    description: 'Fetch the scrubbed failed job log tail for a GitHub Actions workflow run.',
    access: 'read',
    parseInput: (raw) => {
      const runId = assertPositiveSafeInt(raw.runId, 'runId')
      if (runId._tag === 'Err')
        return runId
      return ok({ runId: runId.value })
    },
    run: async (input, ctx) => {
      if (!isValidRepoSlug(ctx.repository))
        return err({ _tag: 'Configuration', message: `Invalid repository slug: "${ctx.repository}".` })

      const res = await ctx.exec({
        command: 'gh',
        args: ['run', 'view', String(input.runId), '--repo', ctx.repository, '--log-failed'],
        cwd: ctx.workspaceDir,
        env: buildGhToolEnv(ctx),
        maxOutputBytes: 256 * 1024,
        captureTail: true,
        signal: ctx.signal,
      })

      if (res.exitCode !== 0) {
        const detail = res.stderr.trim() || res.stdout.trim() || `gh run view exited with status ${res.exitCode}.`
        return err({ _tag: 'Transient', message: detail })
      }

      const scrubbed = scrubToolText(res.stdout, ctx.privateDetails ? { privateDetails: ctx.privateDetails } : {})
      return ok(formatTailWithBudget(scrubbed, MAX_TOOL_OUTPUT_CHARS))
    },
  })

  const prList = definePulldTool<{ state: 'open' | 'closed' | 'all', base?: string, limit: number }>({
    name: 'pr-list',
    description: 'List pull requests in the current repository as compact JSON.',
    access: 'read',
    parseInput: (raw) => {
      const stateRaw = raw.state ?? 'open'
      if (stateRaw !== 'open' && stateRaw !== 'closed' && stateRaw !== 'all')
        return err({ _tag: 'Configuration', message: 'state must be "open", "closed", or "all".' })

      let base: string | undefined
      if (raw.base !== undefined) {
        if (typeof raw.base !== 'string' || !SAFE_GIT_REF_PATTERN.test(raw.base.trim()))
          return err({ _tag: 'Configuration', message: 'base must be a valid branch ref name.' })
        base = raw.base.trim()
      }

      let limit = 20
      if (raw.limit !== undefined) {
        if (typeof raw.limit !== 'number' || !Number.isSafeInteger(raw.limit) || raw.limit < 1 || raw.limit > 100)
          return err({ _tag: 'Configuration', message: 'limit must be an integer between 1 and 100.' })
        limit = raw.limit
      }

      return ok({
        state: stateRaw,
        ...(base !== undefined ? { base } : {}),
        limit,
      })
    },
    run: async (input, ctx) => {
      if (!isValidRepoSlug(ctx.repository))
        return err({ _tag: 'Configuration', message: `Invalid repository slug: "${ctx.repository}".` })

      const args = [
        'pr',
        'list',
        '--repo',
        ctx.repository,
        '--state',
        input.state,
        '--limit',
        String(input.limit),
        ...(input.base ? ['--base', input.base] : []),
        '--json',
        'number,title,headRefName,baseRefName,author,isDraft,url',
      ]

      const res = await ctx.exec({
        command: 'gh',
        args,
        cwd: ctx.workspaceDir,
        env: buildGhToolEnv(ctx),
        signal: ctx.signal,
      })

      if (res.exitCode !== 0) {
        const detail = res.stderr.trim() || `gh pr list exited with status ${res.exitCode}.`
        return err({ _tag: 'Transient', message: detail })
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(res.stdout || '[]')
      }
      catch {
        return err({ _tag: 'Transient', message: 'gh pr list returned invalid JSON.' })
      }
      if (!Array.isArray(parsed))
        return err({ _tag: 'Transient', message: 'gh pr list did not return a JSON array.' })

      const compact = parsed
        .filter(isPlainObject)
        .map(pr => ({
          number: typeof pr.number === 'number' ? pr.number : 0,
          title: typeof pr.title === 'string' ? pr.title : '',
          headRefName: typeof pr.headRefName === 'string' ? pr.headRefName : '',
          baseRefName: typeof pr.baseRefName === 'string' ? pr.baseRefName : '',
          author: extractAuthorLogin(pr.author),
          isDraft: pr.isDraft === true,
          url: typeof pr.url === 'string' ? pr.url : '',
        }))

      return ok(JSON.stringify(compact))
    },
  })

  const issueGet = definePulldTool<{ number: number }>({
    name: 'issue-get',
    description: 'Fetch a GitHub issue with metadata, body, and recent comments.',
    access: 'read',
    parseInput: (raw) => {
      const num = assertPositiveSafeInt(raw.number, 'number')
      if (num._tag === 'Err')
        return num
      return ok({ number: num.value })
    },
    run: async (input, ctx) => {
      if (!isValidRepoSlug(ctx.repository))
        return err({ _tag: 'Configuration', message: `Invalid repository slug: "${ctx.repository}".` })

      const res = await ctx.exec({
        command: 'gh',
        args: [
          'issue',
          'view',
          String(input.number),
          '--repo',
          ctx.repository,
          '--json',
          'number,title,state,labels,author,body,comments,url',
        ],
        cwd: ctx.workspaceDir,
        env: buildGhToolEnv(ctx),
        signal: ctx.signal,
      })

      if (res.exitCode !== 0) {
        const detail = res.stderr.trim() || `gh issue view exited with status ${res.exitCode}.`
        return err({ _tag: 'Transient', message: detail })
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(res.stdout)
      }
      catch {
        return err({ _tag: 'Transient', message: 'gh issue view returned invalid JSON.' })
      }
      if (!isPlainObject(parsed))
        return err({ _tag: 'Transient', message: 'gh issue view did not return a JSON object.' })

      const scrubOpts: ScrubberOptions = ctx.privateDetails ? { privateDetails: ctx.privateDetails } : {}
      const rawComments = Array.isArray(parsed.comments) ? parsed.comments.filter(isPlainObject) : []
      const recentComments = rawComments.slice(-10).map(comment => ({
        author: extractAuthorLogin(comment.author),
        createdAt: typeof comment.createdAt === 'string' ? comment.createdAt : '',
        body: truncateOutput(
          scrubToolText(typeof comment.body === 'string' ? comment.body : '', scrubOpts),
          1_500,
        ),
      }))

      const issuePayload = {
        number: typeof parsed.number === 'number' ? parsed.number : input.number,
        title: scrubToolText(typeof parsed.title === 'string' ? parsed.title : '', scrubOpts),
        state: typeof parsed.state === 'string' ? parsed.state : '',
        labels: extractLabelNames(parsed.labels),
        author: extractAuthorLogin(parsed.author),
        url: typeof parsed.url === 'string' ? parsed.url : '',
        body: truncateOutput(
          scrubToolText(typeof parsed.body === 'string' ? parsed.body : '', scrubOpts),
          6_000,
        ),
        comments: recentComments,
      }

      return ok(JSON.stringify(issuePayload))
    },
  })

  const depsOutdated = definePulldTool<Record<string, never>>({
    name: 'deps-outdated',
    description: 'Check outdated package dependencies using pnpm or npm and return parsed JSON.',
    access: 'read',
    parseInput: (raw) => {
      if (!isPlainObject(raw))
        return err({ _tag: 'Configuration', message: 'deps-outdated expects an empty JSON object.' })
      return ok({})
    },
    run: async (_input, ctx) => {
      const checkExists = ctx.fileExists ?? existsSync
      const usePnpm = checkExists(join(ctx.workspaceDir, 'pnpm-lock.yaml'))
      const baseCommand = usePnpm ? 'pnpm' : 'npm'
      const baseArgs = usePnpm
        ? ['outdated', '--recursive', '--format', 'json']
        : ['outdated', '--json', '--ignore-scripts']

      const bwrapAvailable = ctx.bwrapAvailable !== undefined
        ? ctx.bwrapAvailable
        : (ctx.exec === defaultToolProcessRunner ? await probeToolBwrapAvailable() : false)
      const wrapped = buildReadOnlyToolSandboxCommand(baseCommand, baseArgs, ctx.workspaceDir, bwrapAvailable)

      // Deliberately omit GH_TOKEN and disable lifecycle scripts / packageManager downloads.
      const res = await ctx.exec({
        command: wrapped.command,
        args: wrapped.args,
        cwd: ctx.workspaceDir,
        env: buildSanitizedToolEnv(process.env, {
          npm_config_ignore_scripts: 'true',
          PNPM_MANAGE_PACKAGE_MANAGER_VERSIONS: 'false',
          ...(bwrapAvailable
            ? {
                HOME: '/tmp/pulld-tool-home',
                XDG_CACHE_HOME: '/tmp/pulld-tool-cache',
                XDG_CONFIG_HOME: '/tmp/pulld-tool-config',
                npm_config_cache: '/tmp/pulld-tool-npm-cache',
              }
            : {}),
        }),
        signal: ctx.signal,
      })

      // Both pnpm outdated and npm outdated exit 1 when outdated dependencies exist.
      if (res.exitCode !== 0 && res.exitCode !== 1) {
        const detail = res.stderr.trim() || res.stdout.trim() || `${baseCommand} outdated exited with status ${res.exitCode}.`
        return err({ _tag: 'Transient', message: detail })
      }

      const trimmed = res.stdout.trim()
      if (trimmed.length === 0)
        return ok('{}')

      let parsed: JsonValue
      try {
        parsed = JSON.parse(trimmed) as JsonValue
      }
      catch {
        if (res.exitCode !== 0) {
          const detail = res.stderr.trim() || `${baseCommand} outdated returned non-JSON output.`
          return err({ _tag: 'Transient', message: detail })
        }
        return ok('{}')
      }

      return ok(JSON.stringify(parsed))
    },
  })

  return [ciRunLog, prList, issueGet, depsOutdated]
}
