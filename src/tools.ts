import type { BoundedProcessOutput, BoundedProcessRequest, BoundedProcessRunner } from './process-runner.ts'
import type { ToolArgSpec, ToolDescriptor } from './protocol.ts'
import type { ScrubberOptions } from './scrubber.ts'
import type { JsonObject, JsonValue, Result, TaskFailure } from './types.ts'
import {
  buildReadOnlyBwrapCommand,
  buildSanitizedSubprocessEnv,
  DEFAULT_MAX_PROCESS_OUTPUT_BYTES,
  extractAuthorLogin,
  probeBwrapAvailable,
  runBoundedProcess,
  runOutdatedDepsCheck,
} from './process-runner.ts'
import {
  isValidToolName,
  MAX_TOOL_ERROR_CHARS,
  MAX_TOOL_OUTPUT_CHARS,
  MAX_TOOL_TIMEOUT_MS,
  parseToolDescriptor,
} from './protocol.ts'
import { redactSecrets, truncateOutput } from './scrubber.ts'
import { err, isJsonValue, isPlainObject, ok } from './types.ts'

export const DEFAULT_TOOL_TIMEOUT_MS = 30_000
export { MAX_TOOL_TIMEOUT_MS }
export const DEFAULT_TOOL_MAX_PROCESS_OUTPUT_BYTES = DEFAULT_MAX_PROCESS_OUTPUT_BYTES

const REPO_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,38}\/[\w.-]{1,100}$/i
const SAFE_GIT_REF_PATTERN = /^[a-z0-9][\w./-]{0,255}$/i
const PARTIAL_PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g
const SECRET_KEY_NAME_PATTERN = /^[A-Z_]\w{0,127}$/i

export const RESERVED_PLATFORM_SECRET_KEYS: ReadonlySet<string> = new Set([
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'INPUT_GITHUB_TOKEN',
  'INPUT_APP_PRIVATE_KEY',
  'PULLD_APP_PRIVATE_KEY',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_URL',
  'ACTIONS_RUNTIME_TOKEN',
  'PULLD_TOOL_TOKEN',
  'PULLD_CLIENT_TOKEN',
  'INPUT_TOOL_SECRETS',
])

export function isValidToolSecretKey(key: string): boolean {
  return SECRET_KEY_NAME_PATTERN.test(key) && key !== '__proto__' && key !== 'constructor' && key !== 'prototype'
}

export function isReservedPlatformSecretKey(key: string): boolean {
  return RESERVED_PLATFORM_SECRET_KEYS.has(key.toUpperCase())
}

export function camelToKebab(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()
}

export function kebabToCamel(key: string): string {
  return key.replace(/-([a-z0-9])/gi, (_, ch: string) => ch.toUpperCase())
}

export type PulldToolAccess = 'read'

export type PulldToolExecRequest = BoundedProcessRequest
export type PulldToolExecOutput = BoundedProcessOutput
export type PulldToolProcessRunner = BoundedProcessRunner

export type PulldToolRunReturn = Result<string, TaskFailure> | JsonValue | string

export interface PulldToolContext {
  repository: string
  workspaceDir: string
  githubToken?: string
  privateDetails?: readonly string[]
  env?: NodeJS.ProcessEnv
  scriptEnv?: Readonly<Record<string, string>>
  secrets?: Readonly<Record<string, string>>
  fetch?: typeof globalThis.fetch
  signal: AbortSignal
  exec: PulldToolProcessRunner
  fileExists?: (path: string) => boolean
  bwrapAvailable?: boolean
}

export interface PulldToolDefinition<Input = JsonObject> {
  readonly name: string
  readonly description: string
  readonly access?: PulldToolAccess
  readonly args?: Readonly<Record<string, ToolArgSpec>>
  readonly secrets?: readonly string[]
  readonly timeoutMs?: number
  readonly requiresWorkspaceLock?: boolean
  readonly parseInput?: (raw: JsonObject) => Result<Input, TaskFailure>
  readonly run: (input: Input, ctx: PulldToolContext) => PulldToolRunReturn | Promise<PulldToolRunReturn>
}

export interface AnyPulldTool {
  readonly name: string
  readonly description: string
  readonly access: PulldToolAccess
  readonly args?: Readonly<Record<string, ToolArgSpec>>
  readonly secrets?: readonly string[]
  readonly timeoutMs?: number
  readonly requiresWorkspaceLock?: boolean
  readonly validateInput: (raw: JsonObject) => Result<unknown, TaskFailure>
  readonly invoke: (raw: JsonObject, ctx: PulldToolContext) => Promise<Result<string, TaskFailure>>
}

export interface PulldTool<Input = JsonObject> extends Omit<PulldToolDefinition<Input>, 'access' | 'parseInput'>, AnyPulldTool {
  readonly access: PulldToolAccess
  readonly parseInput: (raw: JsonObject) => Result<Input, TaskFailure>
  readonly validateInput: (raw: JsonObject) => Result<Input, TaskFailure>
}

export interface PulldToolSummary {
  name: string
  description: string
  access: PulldToolAccess
  args?: Readonly<Record<string, ToolArgSpec>>
  timeoutMs?: number
}

export type PulldToolExecutionResult
  = | { ok: true, output: string }
    | { ok: false, error: string, validationError?: boolean }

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
  env?: NodeJS.ProcessEnv
  scriptEnv?: Readonly<Record<string, string>>
  toolSecrets?: Readonly<Record<string, string>>
  /** When true (Action mode), declared secrets resolve ONLY from `toolSecrets` and never fall back to `env`/`process.env`. */
  strictToolSecrets?: boolean
  fetch?: typeof globalThis.fetch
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
  return buildSanitizedSubprocessEnv(source, extra)
}

export const probeToolBwrapAvailable = probeBwrapAvailable

export const buildReadOnlyToolSandboxCommand = buildReadOnlyBwrapCommand

export const defaultToolProcessRunner: PulldToolProcessRunner = runBoundedProcess

export function parseToolArgsWithSchema(
  raw: JsonObject,
  schema: Readonly<Record<string, ToolArgSpec>>,
): Result<JsonObject, TaskFailure> {
  if (!isPlainObject(raw))
    return err({ _tag: 'Configuration', message: 'Tool arguments must be a JSON object.' })

  const schemaEntries = Object.entries(schema)
  const matchedRawKeys = new Set<string>()
  const output: JsonObject = {}

  for (const [schemaKey, spec] of schemaEntries) {
    const camelKey = kebabToCamel(schemaKey)
    const kebabKey = camelToKebab(schemaKey)
    const candidateKeys = [...new Set([schemaKey, camelKey, kebabKey])]
    const presentKeys = candidateKeys.filter(key => Object.hasOwn(raw, key) && raw[key] !== undefined)

    if (presentKeys.length > 1) {
      return err({
        _tag: 'Configuration',
        message: `Duplicate argument aliases provided for "${schemaKey}": ${presentKeys.join(', ')}.`,
      })
    }

    const matchedKey = presentKeys[0]
    if (matchedKey !== undefined)
      matchedRawKeys.add(matchedKey)

    const rawValue = matchedKey !== undefined ? raw[matchedKey] : undefined
    if (rawValue === undefined) {
      if (spec.default !== undefined) {
        output[schemaKey] = spec.default
        continue
      }
      if (spec.required === true) {
        return err({
          _tag: 'Configuration',
          message: `Missing required argument "${schemaKey}" (--${kebabKey}).`,
        })
      }
      continue
    }

    if (spec.type === 'string') {
      let strVal: string
      if (typeof rawValue === 'string') {
        strVal = rawValue
      }
      else if ((typeof rawValue === 'number' && Number.isFinite(rawValue)) || typeof rawValue === 'boolean') {
        strVal = String(rawValue)
      }
      else {
        return err({ _tag: 'Configuration', message: `${schemaKey} must be a string.` })
      }
      if (spec.required === true && strVal.trim().length === 0)
        return err({ _tag: 'Configuration', message: `${schemaKey} must be a non-empty string.` })
      output[schemaKey] = strVal
      continue
    }

    if (spec.type === 'int') {
      let numVal: number
      if (typeof rawValue === 'number') {
        if (!Number.isSafeInteger(rawValue))
          return err({ _tag: 'Configuration', message: `${schemaKey} must be a safe integer.` })
        numVal = rawValue
      }
      else if (typeof rawValue === 'string' && /^-?\d+$/.test(rawValue.trim())) {
        numVal = Number(rawValue.trim())
        if (!Number.isSafeInteger(numVal))
          return err({ _tag: 'Configuration', message: `${schemaKey} must be a safe integer.` })
      }
      else {
        return err({ _tag: 'Configuration', message: `${schemaKey} must be an integer.` })
      }

      if (spec.min !== undefined && numVal < spec.min) {
        const rangeMsg = spec.max !== undefined
          ? `${schemaKey} must be an integer between ${spec.min} and ${spec.max}.`
          : `${schemaKey} must be an integer >= ${spec.min}.`
        return err({ _tag: 'Configuration', message: rangeMsg })
      }
      if (spec.max !== undefined && numVal > spec.max) {
        const rangeMsg = spec.min !== undefined
          ? `${schemaKey} must be an integer between ${spec.min} and ${spec.max}.`
          : `${schemaKey} must be an integer <= ${spec.max}.`
        return err({ _tag: 'Configuration', message: rangeMsg })
      }
      output[schemaKey] = numVal
      continue
    }

    if (spec.type === 'boolean') {
      if (typeof rawValue === 'boolean') {
        output[schemaKey] = rawValue
      }
      else if (rawValue === 'true') {
        output[schemaKey] = true
      }
      else if (rawValue === 'false') {
        output[schemaKey] = false
      }
      else {
        return err({ _tag: 'Configuration', message: `${schemaKey} must be a boolean.` })
      }
      continue
    }

    if (spec.type === 'enum') {
      let strVal: string
      if (typeof rawValue === 'string') {
        strVal = rawValue
      }
      else if ((typeof rawValue === 'number' && Number.isFinite(rawValue)) || typeof rawValue === 'boolean') {
        strVal = String(rawValue)
      }
      else {
        return err({ _tag: 'Configuration', message: `${schemaKey} must be one of: ${(spec.values ?? []).join(', ')}.` })
      }
      if (!spec.values?.includes(strVal))
        return err({ _tag: 'Configuration', message: `${schemaKey} must be one of: ${(spec.values ?? []).join(', ')}.` })
      output[schemaKey] = strVal
    }
  }

  const unknownKeys = Object.keys(raw).filter(key => raw[key] !== undefined && !matchedRawKeys.has(key))
  if (unknownKeys.length > 0) {
    const allowedFlags = schemaEntries.map(([key]) => `--${camelToKebab(key)}`)
    const hint = allowedFlags.length > 0
      ? ` Allowed flags: ${allowedFlags.join(', ')}.`
      : ' This tool takes no arguments.'
    return err({
      _tag: 'Configuration',
      message: `Unknown argument(s): ${unknownKeys.join(', ')}.${hint}`,
    })
  }

  return ok(output)
}

const VALID_FAILURE_TAGS = new Set<TaskFailure['_tag']>([
  'Configuration',
  'Authorization',
  'Transient',
  'Capacity',
  'Permanent',
])

function scrubJsonValue(value: JsonValue, scrubOpts: ScrubberOptions): JsonValue {
  if (typeof value === 'string')
    return scrubToolText(value, scrubOpts)
  if (Array.isArray(value))
    return value.map(item => scrubJsonValue(item, scrubOpts))
  if (value !== null && typeof value === 'object') {
    const out: JsonObject = {}
    for (const [key, item] of Object.entries(value))
      out[key] = scrubJsonValue(item, scrubOpts)
    return out
  }
  return value
}

export function normalizePulldToolRunReturn(value: unknown, scrubOpts: ScrubberOptions = {}): Result<string, TaskFailure> {
  if (typeof value === 'string')
    return ok(scrubToolText(value, scrubOpts))

  if (isPlainObject(value)) {
    if (value._tag === 'Ok' && typeof value.value === 'string' && Object.keys(value).length === 2)
      return ok(scrubToolText(value.value, scrubOpts))
    if (
      value._tag === 'Err'
      && isPlainObject(value.error)
      && typeof value.error._tag === 'string'
      && VALID_FAILURE_TAGS.has(value.error._tag as TaskFailure['_tag'])
      && typeof value.error.message === 'string'
    ) {
      return err({
        ...(value.error as unknown as TaskFailure),
        message: scrubToolText(value.error.message, scrubOpts),
      })
    }
  }

  if (isJsonValue(value))
    return ok(JSON.stringify(scrubJsonValue(value, scrubOpts)))

  return err({ _tag: 'Permanent', message: 'Tool returned a non-JSON-serializable value.' })
}

export function definePulldTool<Input = JsonObject>(spec: PulldToolDefinition<Input>): PulldTool<Input> {
  if (!isValidToolName(spec.name))
    throw new Error(`Invalid Pulld tool name "${spec.name}". Use lowercase slug characters [a-z0-9_-] up to 64 chars.`)

  const access: PulldToolAccess = spec.access ?? 'read'
  if (access !== 'read')
    throw new Error(`Unsupported Pulld tool access "${String(access)}". Only read-only tools are supported.`)

  let validatedArgs: Readonly<Record<string, ToolArgSpec>> | undefined
  if (spec.args !== undefined) {
    const parsedDescriptor = parseToolDescriptor({
      name: spec.name,
      description: spec.description,
      args: spec.args,
    })
    if (parsedDescriptor._tag === 'Err')
      throw new Error(parsedDescriptor.error.message)
    validatedArgs = parsedDescriptor.value.args
  }

  let validatedSecrets: readonly string[] | undefined
  if (spec.secrets !== undefined) {
    const uniqueSecrets: string[] = []
    for (const secretKey of spec.secrets) {
      if (typeof secretKey !== 'string' || !isValidToolSecretKey(secretKey))
        throw new Error(`Invalid secret name "${String(secretKey)}" in tool "${spec.name}".`)
      if (isReservedPlatformSecretKey(secretKey))
        throw new Error(`Secret "${secretKey}" is reserved and cannot be requested by tool "${spec.name}".`)
      if (!uniqueSecrets.includes(secretKey))
        uniqueSecrets.push(secretKey)
    }
    validatedSecrets = uniqueSecrets
  }

  if (spec.timeoutMs !== undefined && (!Number.isSafeInteger(spec.timeoutMs) || spec.timeoutMs < 1 || spec.timeoutMs > MAX_TOOL_TIMEOUT_MS))
    throw new Error(`Tool "${spec.name}" timeoutMs must be an integer between 1 and ${MAX_TOOL_TIMEOUT_MS}.`)

  const parseInput: (raw: JsonObject) => Result<Input, TaskFailure> = (raw: JsonObject): Result<Input, TaskFailure> => {
    if (validatedArgs !== undefined && spec.parseInput !== undefined) {
      const schemaParsed = parseToolArgsWithSchema(raw, validatedArgs)
      if (schemaParsed._tag === 'Err')
        return schemaParsed
      return spec.parseInput(schemaParsed.value)
    }
    if (validatedArgs !== undefined)
      return parseToolArgsWithSchema(raw, validatedArgs) as Result<Input, TaskFailure>
    if (spec.parseInput !== undefined)
      return spec.parseInput(raw)
    if (!isPlainObject(raw))
      return err({ _tag: 'Configuration', message: 'Tool arguments must be a JSON object.' })
    return ok(raw as Input)
  }

  return {
    name: spec.name,
    description: spec.description,
    access,
    ...(validatedArgs !== undefined ? { args: validatedArgs } : {}),
    ...(validatedSecrets !== undefined ? { secrets: validatedSecrets } : {}),
    ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
    ...(spec.requiresWorkspaceLock !== undefined ? { requiresWorkspaceLock: spec.requiresWorkspaceLock } : {}),
    parseInput,
    validateInput: parseInput,
    run: spec.run,
    invoke: async (raw: JsonObject, ctx: PulldToolContext): Promise<Result<string, TaskFailure>> => {
      const parsed = parseInput(raw)
      if (parsed._tag === 'Err')
        return parsed
      const scrubOpts: ScrubberOptions = ctx.privateDetails && ctx.privateDetails.length > 0
        ? { privateDetails: ctx.privateDetails }
        : {}
      try {
        const result = await spec.run(parsed.value, ctx)
        return normalizePulldToolRunReturn(result, scrubOpts)
      }
      catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error)
        return err({ _tag: 'Permanent', message: `Tool "${spec.name}" failed: ${scrubToolText(msg, scrubOpts)}` })
      }
    },
  }
}

function bindFetchWithSignal(
  baseFetch: typeof globalThis.fetch,
  signal: AbortSignal,
): typeof globalThis.fetch {
  return (input, init) => {
    const mergedSignal = init?.signal
      ? AbortSignal.any([signal, init.signal])
      : signal
    return baseFetch(input, { ...init, signal: mergedSignal })
  }
}

export function createPulldToolRegistry(
  tools: readonly AnyPulldTool[],
  options: PulldToolRegistryOptions = {},
): PulldToolRegistry {
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS
  const hasExplicitRegistryTimeout = options.timeoutMs !== undefined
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
      ...(tool.args !== undefined ? { args: tool.args } : {}),
      ...(tool.timeoutMs !== undefined ? { timeoutMs: tool.timeoutMs } : {}),
    })),

    get: (name: string): AnyPulldTool | undefined => byName.get(name),

    execute: async (
      name: string,
      rawArgs: JsonObject,
      ctx: PulldToolExecuteContext,
    ): Promise<PulldToolExecutionResult> => {
      const privateDetails: string[] = []
      const addPrivateDetail = (value: string | undefined): void => {
        const trimmed = value?.trim()
        if (trimmed && trimmed.length >= 4 && !privateDetails.includes(trimmed))
          privateDetails.push(trimmed)
      }
      for (const detail of ctx.privateDetails ?? [])
        addPrivateDetail(detail)
      addPrivateDetail(ctx.githubToken)
      if (ctx.toolSecrets) {
        for (const secretVal of Object.values(ctx.toolSecrets))
          addPrivateDetail(secretVal)
      }

      const scrubOpts = (): ScrubberOptions => (privateDetails.length > 0 ? { privateDetails } : {})
      const cleanError = (msg: string): string => truncateOutput(scrubToolText(msg, scrubOpts()), maxErrorChars)
      const cleanOutput = (out: string): string => truncateOutput(scrubToolText(out, scrubOpts()), maxOutputChars)

      if (!isValidToolName(name))
        return { ok: false, error: cleanError(`Invalid tool name: "${name}".`), validationError: true }

      const tool = byName.get(name)
      if (!tool)
        return { ok: false, error: cleanError(`Unknown tool: "${name}".`) }

      if (!isPlainObject(rawArgs))
        return { ok: false, error: cleanError('Tool arguments must be a JSON object.'), validationError: true }

      const validation = tool.validateInput(rawArgs)
      if (validation._tag === 'Err')
        return { ok: false, error: cleanError(validation.error.message), validationError: true }

      const declaredSecrets = tool.secrets ?? []
      let resolvedSecrets: Readonly<Record<string, string>> | undefined
      if (declaredSecrets.length > 0) {
        const scopedSecrets: Record<string, string> = {}
        const sourceEnv = ctx.env ?? process.env
        for (const key of declaredSecrets) {
          if (isReservedPlatformSecretKey(key)) {
            return {
              ok: false,
              error: cleanError(`Tool "${name}" cannot request reserved secret "${key}".`),
            }
          }
          const fromToolSecrets = ctx.toolSecrets?.[key]?.trim()
          const fromEnv = ctx.strictToolSecrets === true
            ? undefined
            : fromToolSecrets === undefined
              ? sourceEnv[key]?.trim()
              : undefined
          const resolvedValue = fromToolSecrets && fromToolSecrets.length > 0
            ? fromToolSecrets
            : fromEnv && fromEnv.length > 0
              ? fromEnv
              : undefined
          if (!resolvedValue) {
            return {
              ok: false,
              error: cleanError(`Tool "${name}" requires secret "${key}" which is not configured.`),
            }
          }
          scopedSecrets[key] = resolvedValue
          addPrivateDetail(resolvedValue)
        }
        resolvedSecrets = Object.freeze(scopedSecrets)
      }

      const effectiveTimeoutMs = tool.timeoutMs !== undefined
        ? (hasExplicitRegistryTimeout ? Math.min(tool.timeoutMs, defaultTimeoutMs) : tool.timeoutMs)
        : defaultTimeoutMs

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
        controller.abort(new Error(`Tool "${name}" timed out after ${effectiveTimeoutMs}ms.`))
      }, effectiveTimeoutMs)

      const abortPromise = new Promise<Result<string, TaskFailure>>((resolveAbort) => {
        controller.signal.addEventListener('abort', () => {
          resolveAbort(err({
            _tag: 'Transient',
            message: timedOut
              ? `Tool "${name}" timed out after ${effectiveTimeoutMs}ms.`
              : `Tool "${name}" was aborted.`,
          }))
        }, { once: true })
      })

      const execCtx: PulldToolContext = {
        repository: ctx.repository,
        workspaceDir: ctx.workspaceDir,
        ...(ctx.githubToken !== undefined ? { githubToken: ctx.githubToken } : {}),
        ...(privateDetails.length > 0 ? { privateDetails: [...privateDetails] } : {}),
        env: ctx.env ?? process.env,
        ...(ctx.scriptEnv !== undefined ? { scriptEnv: ctx.scriptEnv } : {}),
        ...(resolvedSecrets !== undefined ? { secrets: resolvedSecrets } : {}),
        fetch: bindFetchWithSignal(ctx.fetch ?? globalThis.fetch, controller.signal),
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
          return { ok: false, error: cleanError(`Tool "${name}" timed out after ${effectiveTimeoutMs}ms.`) }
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
  return buildSanitizedToolEnv(ctx.env ?? {}, {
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

export function toToolDescriptor(summary: PulldToolSummary): ToolDescriptor {
  return {
    name: summary.name,
    description: summary.description,
    ...(summary.args !== undefined ? { args: summary.args } : {}),
    ...(summary.timeoutMs !== undefined ? { timeoutMs: summary.timeoutMs } : {}),
  }
}

export function createBuiltinReadTools(): AnyPulldTool[] {
  const ciRunLog = definePulldTool<{ runId: number }>({
    name: 'ci-run-log',
    description: 'Fetch the scrubbed failed job log tail for a GitHub Actions workflow run.',
    access: 'read',
    requiresWorkspaceLock: false,
    args: {
      runId: {
        type: 'int',
        required: true,
        min: 1,
        description: 'GitHub Actions workflow run ID.',
      },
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
    requiresWorkspaceLock: false,
    args: {
      state: {
        type: 'enum',
        values: ['open', 'closed', 'all'],
        default: 'open',
        description: 'Pull request state filter.',
      },
      base: {
        type: 'string',
        description: 'Optional base branch name filter.',
      },
      limit: {
        type: 'int',
        min: 1,
        max: 100,
        default: 20,
        description: 'Maximum pull requests to return (1 to 100).',
      },
    },
    parseInput: (raw) => {
      const state = raw.state as 'open' | 'closed' | 'all'
      const limit = raw.limit as number
      let base: string | undefined
      if (raw.base !== undefined) {
        if (typeof raw.base !== 'string' || !SAFE_GIT_REF_PATTERN.test(raw.base.trim()))
          return err({ _tag: 'Configuration', message: 'base must be a valid branch ref name.' })
        base = raw.base.trim()
      }
      return ok({
        state,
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
    requiresWorkspaceLock: false,
    args: {
      number: {
        type: 'int',
        required: true,
        min: 1,
        description: 'GitHub issue number.',
      },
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
    requiresWorkspaceLock: true,
    args: {},
    run: async (_input, ctx) => {
      const outdatedRes = await runOutdatedDepsCheck({
        workspaceDir: ctx.workspaceDir,
        exec: ctx.exec,
        ...(ctx.fileExists !== undefined ? { fileExists: ctx.fileExists } : {}),
        ...(ctx.env !== undefined ? { env: ctx.env } : {}),
        ...(ctx.bwrapAvailable !== undefined ? { bwrapAvailable: ctx.bwrapAvailable } : {}),
        signal: ctx.signal,
      })
      if (outdatedRes._tag === 'Err')
        return outdatedRes
      return ok(JSON.stringify(outdatedRes.value))
    },
  })

  return [ciRunLog, prList, issueGet, depsOutdated]
}
