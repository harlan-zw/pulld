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
const NPM_PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/
const SEMVER_INPUT_PATTERN = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Z.-]+)?(?:\+[0-9A-Z.-]+)?$/i
const ALLOWED_RELEASE_NOTES_HOSTS: ReadonlySet<string> = new Set(['registry.npmjs.org', 'api.github.com'])
const MAX_NPM_METADATA_BYTES = 4 * 1024 * 1024
const MAX_GITHUB_RELEASES_BYTES = 2 * 1024 * 1024
const MAX_RELEASE_NOTES_REDIRECTS = 2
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

interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly string[]
}

function isValidNpmPackageName(value: string): boolean {
  if (value.length === 0 || value.length > 214)
    return false
  if (!NPM_PACKAGE_NAME_PATTERN.test(value))
    return false
  const parts = value.split('/')
  return parts.every(part => part !== '.' && part !== '..')
}

function parseSemverString(raw: string): ParsedSemver | null {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 64)
    return null
  const match = SEMVER_INPUT_PATTERN.exec(trimmed)
  if (!match)
    return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch))
    return null
  const withoutBuild = trimmed.split('+')[0] ?? trimmed
  const dashIdx = withoutBuild.indexOf('-')
  const prerelease = dashIdx === -1
    ? []
    : withoutBuild.slice(dashIdx + 1).split('.').filter(Boolean)
  return { major, minor, patch, prerelease }
}

function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major)
    return a.major - b.major
  if (a.minor !== b.minor)
    return a.minor - b.minor
  if (a.patch !== b.patch)
    return a.patch - b.patch
  const aPre = a.prerelease
  const bPre = b.prerelease
  if (aPre.length === 0 && bPre.length === 0)
    return 0
  if (aPre.length === 0)
    return 1
  if (bPre.length === 0)
    return -1
  const len = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < len; i++) {
    const ai = aPre[i]
    const bi = bPre[i]
    if (ai === undefined)
      return -1
    if (bi === undefined)
      return 1
    const aNum = /^\d+$/.test(ai) ? Number(ai) : null
    const bNum = /^\d+$/.test(bi) ? Number(bi) : null
    if (aNum !== null && bNum !== null) {
      if (aNum !== bNum)
        return aNum - bNum
    }
    else if (aNum !== null) {
      return -1
    }
    else if (bNum !== null) {
      return 1
    }
    else if (ai !== bi) {
      return ai < bi ? -1 : 1
    }
  }
  return 0
}

function parseGitHubRepoSlugFromUrl(raw: unknown): string | null {
  let rawUrl = ''
  if (typeof raw === 'string')
    rawUrl = raw.trim()
  else if (isPlainObject(raw) && typeof raw.url === 'string')
    rawUrl = raw.url.trim()
  if (!rawUrl || rawUrl.length > 512)
    return null

  const shorthandMatch = /^github:([^/\s#]+)\/([^/\s#]+?)(?:\.git)?(?:#.*)?$/i.exec(rawUrl)
  if (shorthandMatch?.[1] && shorthandMatch[2]) {
    const slug = `${shorthandMatch[1]}/${shorthandMatch[2]}`
    return isValidRepoSlug(slug) ? slug : null
  }

  const scpMatch = /^(?:git\+)?(?:ssh:\/\/)?git@github\.com:([^/\s#?]+)\/([^/\s#?]+?)(?:\.git)?\/?$/i.exec(rawUrl)
  if (scpMatch?.[1] && scpMatch[2]) {
    const slug = `${scpMatch[1]}/${scpMatch[2]}`
    return isValidRepoSlug(slug) ? slug : null
  }

  const normalizedUrl = rawUrl.replace(/^git\+/, '')
  let parsed: URL
  try {
    parsed = new URL(normalizedUrl)
  }
  catch {
    return null
  }
  if (!['https:', 'http:', 'git:', 'ssh:'].includes(parsed.protocol))
    return null
  if (parsed.hostname.toLowerCase() !== 'github.com')
    return null
  const segments = parsed.pathname.split('/').filter(Boolean)
  if (segments.length < 2)
    return null
  if (segments.length > 2 && segments[2] !== 'tree' && segments[2] !== 'blob')
    return null
  const owner = segments[0]!
  const repo = segments[1]!.replace(/\.git$/i, '')
  const slug = `${owner}/${repo}`
  return isValidRepoSlug(slug) ? slug : null
}

function extractReleaseSemver(
  tagName: string,
  releaseName: string,
  packageName: string,
): { semver: ParsedSemver, matchesPackagePrefix: boolean } | null {
  const unscopedName = packageName.includes('/') ? packageName.slice(packageName.indexOf('/') + 1) : packageName
  const candidates = [tagName.trim(), releaseName.trim()].filter(Boolean)

  for (const candidate of candidates) {
    for (const prefix of [`${packageName}@`, `${unscopedName}@`]) {
      if (candidate.startsWith(prefix)) {
        const parsed = parseSemverString(candidate.slice(prefix.length))
        if (parsed)
          return { semver: parsed, matchesPackagePrefix: true }
      }
    }
    const direct = parseSemverString(candidate)
    if (direct)
      return { semver: direct, matchesPackagePrefix: false }

    const suffixed = /(?:^|[@/-])(v?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Z.-]+)?(?:\+[0-9A-Z.-]+)?)$/i.exec(candidate)
    if (suffixed?.[1]) {
      const parsed = parseSemverString(suffixed[1])
      if (parsed)
        return { semver: parsed, matchesPackagePrefix: false }
    }
  }

  return null
}

function validateAllowlistedReleaseNotesUrl(rawUrl: string): URL | null {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  }
  catch {
    return null
  }
  if (parsed.protocol !== 'https:')
    return null
  if (parsed.port !== '' || parsed.username !== '' || parsed.password !== '')
    return null
  if (!ALLOWED_RELEASE_NOTES_HOSTS.has(parsed.hostname.toLowerCase()))
    return null
  return parsed
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<Result<string, TaskFailure & { tooLarge?: boolean }>> {
  const rawLength = response.headers?.get?.('content-length')
  if (rawLength !== null && rawLength !== undefined) {
    const declared = Number(rawLength)
    if (Number.isFinite(declared) && declared > maxBytes)
      return err({ _tag: 'Transient', message: `Response exceeded ${maxBytes} byte cap.`, tooLarge: true })
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done)
          break
        if (value) {
          totalBytes += value.byteLength
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {})
            return err({ _tag: 'Transient', message: `Response exceeded ${maxBytes} byte cap.`, tooLarge: true })
          }
          chunks.push(value)
        }
      }
    }
    finally {
      reader.releaseLock()
    }
    const combined = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of chunks) {
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }
    return ok(new TextDecoder('utf-8').decode(combined))
  }

  const text = await response.text()
  const byteLength = new TextEncoder().encode(text).byteLength
  if (byteLength > maxBytes)
    return err({ _tag: 'Transient', message: `Response exceeded ${maxBytes} byte cap.`, tooLarge: true })
  return ok(text)
}

async function fetchAllowlistedJson(options: {
  url: string
  fetchFn: typeof globalThis.fetch
  maxBytes: number
  accept: string
  githubToken?: string
  signal: AbortSignal
}): Promise<Result<{ status: number, json: unknown }, TaskFailure & { tooLarge?: boolean }>> {
  let currentUrl = options.url
  for (let hop = 0; hop <= MAX_RELEASE_NOTES_REDIRECTS; hop++) {
    const parsed = validateAllowlistedReleaseNotesUrl(currentUrl)
    if (!parsed)
      return err({ _tag: 'Authorization', message: 'Refused request to disallowed host.' })

    const headers: Record<string, string> = {
      'accept': options.accept,
      'user-agent': 'pulldemon',
    }
    if (parsed.hostname.toLowerCase() === 'api.github.com' && options.githubToken)
      headers.authorization = `Bearer ${options.githubToken}`

    let response: Response
    try {
      response = await options.fetchFn(parsed.toString(), {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: options.signal,
      })
    }
    catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      return err({ _tag: 'Transient', message: `Failed to fetch ${parsed.hostname}: ${msg}` })
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers?.get?.('location')
      if (!location)
        return err({ _tag: 'Transient', message: `Redirect from ${parsed.hostname} missing Location header.` })
      if (hop === MAX_RELEASE_NOTES_REDIRECTS)
        return err({ _tag: 'Transient', message: `Too many redirects from ${parsed.hostname}.` })
      let nextUrl: string
      try {
        nextUrl = new URL(location, parsed.toString()).toString()
      }
      catch {
        return err({ _tag: 'Authorization', message: 'Refused invalid redirect target.' })
      }
      if (!validateAllowlistedReleaseNotesUrl(nextUrl))
        return err({ _tag: 'Authorization', message: 'Refused redirect to disallowed host.' })
      currentUrl = nextUrl
      continue
    }

    if (response.status === 404)
      return ok({ status: 404, json: null })

    if (!response.ok)
      return err({ _tag: 'Transient', message: `${parsed.hostname} returned HTTP ${response.status}.` })

    const textRes = await readBoundedResponseText(response, options.maxBytes)
    if (textRes._tag === 'Err')
      return textRes

    try {
      return ok({ status: response.status, json: JSON.parse(textRes.value) })
    }
    catch {
      return err({ _tag: 'Transient', message: `${parsed.hostname} returned invalid JSON.` })
    }
  }

  return err({ _tag: 'Transient', message: 'Too many redirects.' })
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

  const packageReleaseNotes = definePulldTool<{
    package: string
    fromVersion?: string
    toVersion?: string
    limit: number
  }>({
    name: 'package-release-notes',
    description: 'Fetch bounded npm metadata and GitHub release notes for an npm package.',
    access: 'read',
    requiresWorkspaceLock: false,
    args: {
      package: {
        type: 'string',
        required: true,
        description: 'Valid npm package name (e.g. vitest or @nuxt/ui).',
      },
      fromVersion: {
        type: 'string',
        description: 'Optional current semver version (exclusive lower bound).',
      },
      toVersion: {
        type: 'string',
        description: 'Optional target semver version (inclusive upper bound).',
      },
      limit: {
        type: 'int',
        min: 1,
        max: 5,
        default: 3,
        description: 'Maximum number of releases to return (1 to 5).',
      },
    },
    parseInput: (raw) => {
      const pkg = typeof raw.package === 'string' ? raw.package.trim() : ''
      if (!isValidNpmPackageName(pkg))
        return err({ _tag: 'Configuration', message: 'package must be a valid npm package name.' })

      let fromVersion: string | undefined
      if (raw.fromVersion !== undefined) {
        if (typeof raw.fromVersion !== 'string' || !parseSemverString(raw.fromVersion))
          return err({ _tag: 'Configuration', message: 'fromVersion must be a valid semver string.' })
        fromVersion = raw.fromVersion.trim().replace(/^v/i, '')
      }

      let toVersion: string | undefined
      if (raw.toVersion !== undefined) {
        if (typeof raw.toVersion !== 'string' || !parseSemverString(raw.toVersion))
          return err({ _tag: 'Configuration', message: 'toVersion must be a valid semver string.' })
        toVersion = raw.toVersion.trim().replace(/^v/i, '')
      }

      const limit = raw.limit as number
      return ok({
        package: pkg,
        ...(fromVersion !== undefined ? { fromVersion } : {}),
        ...(toVersion !== undefined ? { toVersion } : {}),
        limit,
      })
    },
    run: async (input, ctx) => {
      const fetchFn = ctx.fetch ?? globalThis.fetch
      const scrubOpts: ScrubberOptions = ctx.privateDetails ? { privateDetails: ctx.privateDetails } : {}
      const encodedPackage = encodeURIComponent(input.package)
      const npmBaseUrl = `https://registry.npmjs.org/${encodedPackage}`

      let npmRes = await fetchAllowlistedJson({
        url: npmBaseUrl,
        fetchFn,
        maxBytes: MAX_NPM_METADATA_BYTES,
        accept: 'application/json',
        signal: ctx.signal,
      })
      if (npmRes._tag === 'Err' && npmRes.error.tooLarge === true) {
        npmRes = await fetchAllowlistedJson({
          url: `${npmBaseUrl}/latest`,
          fetchFn,
          maxBytes: MAX_NPM_METADATA_BYTES,
          accept: 'application/json',
          signal: ctx.signal,
        })
      }
      if (npmRes._tag === 'Err')
        return err({ _tag: npmRes.error._tag, message: npmRes.error.message })
      if (npmRes.value.status === 404)
        return err({ _tag: 'Permanent', message: `Package "${input.package}" was not found on registry.npmjs.org.` })
      if (!isPlainObject(npmRes.value.json))
        return err({ _tag: 'Transient', message: 'registry.npmjs.org returned invalid package metadata.' })

      const npmMeta = npmRes.value.json
      const distTags = isPlainObject(npmMeta['dist-tags']) ? npmMeta['dist-tags'] : null
      const latestVersion = typeof distTags?.latest === 'string' && distTags.latest.trim().length > 0
        ? distTags.latest.trim()
        : typeof npmMeta.version === 'string' && npmMeta.version.trim().length > 0
          ? npmMeta.version.trim()
          : undefined
      const versionsMap = isPlainObject(npmMeta.versions) ? npmMeta.versions : null
      const targetVersionKey = input.toVersion ?? latestVersion
      const targetVersionMeta = targetVersionKey && versionsMap && isPlainObject(versionsMap[targetVersionKey])
        ? versionsMap[targetVersionKey]
        : latestVersion && versionsMap && isPlainObject(versionsMap[latestVersion])
          ? versionsMap[latestVersion]
          : null

      const repoSource = npmMeta.repository ?? targetVersionMeta?.repository
      const githubRepo = parseGitHubRepoSlugFromUrl(repoSource)
      const rawHomepage = typeof npmMeta.homepage === 'string'
        ? npmMeta.homepage.trim()
        : typeof targetVersionMeta?.homepage === 'string'
          ? targetVersionMeta.homepage.trim()
          : undefined
      const rawDeprecated = typeof targetVersionMeta?.deprecated === 'string'
        ? targetVersionMeta.deprecated.trim()
        : typeof npmMeta.deprecated === 'string'
          ? npmMeta.deprecated.trim()
          : undefined

      const notes: string[] = []
      const releases: Array<{
        tagName: string
        name: string
        publishedAt: string
        url: string
        prerelease: boolean
        body: string
      }> = []

      if (githubRepo) {
        const [owner, repo] = githubRepo.split('/')
        const ghUrl = `https://api.github.com/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(repo!)}/releases?per_page=30`
        const isSameRepo = githubRepo.toLowerCase() === ctx.repository.trim().toLowerCase()
        const ghRes = await fetchAllowlistedJson({
          url: ghUrl,
          fetchFn,
          maxBytes: MAX_GITHUB_RELEASES_BYTES,
          accept: 'application/vnd.github+json',
          ...(isSameRepo && ctx.githubToken ? { githubToken: ctx.githubToken } : {}),
          signal: ctx.signal,
        })
        if (ghRes._tag === 'Err') {
          notes.push(`GitHub releases unavailable: ${scrubToolText(ghRes.error.message, scrubOpts)}`)
        }
        else if (ghRes.value.status === 404) {
          notes.push(`No GitHub releases found for ${githubRepo}.`)
        }
        else if (Array.isArray(ghRes.value.json)) {
          const fromSemver = input.fromVersion ? parseSemverString(input.fromVersion) : null
          const toSemver = input.toVersion ? parseSemverString(input.toVersion) : null
          const rawReleases = ghRes.value.json
            .filter(isPlainObject)
            .filter(item => item.draft !== true)
            .map((item) => {
              const tagName = typeof item.tag_name === 'string' ? item.tag_name.trim() : ''
              const name = typeof item.name === 'string' && item.name.trim().length > 0 ? item.name.trim() : tagName
              const publishedAt = typeof item.published_at === 'string' ? item.published_at : ''
              const url = typeof item.html_url === 'string' ? item.html_url : ''
              const prerelease = item.prerelease === true
              const body = typeof item.body === 'string' ? item.body.trim() : ''
              const parsedVersion = extractReleaseSemver(tagName, name, input.package)
              return { tagName, name, publishedAt, url, prerelease, body, parsedVersion }
            })

          const hasPackagePrefixed = rawReleases.some(item => item.parsedVersion?.matchesPackagePrefix === true)
          const scopedReleases = hasPackagePrefixed
            ? rawReleases.filter(item => item.parsedVersion?.matchesPackagePrefix === true)
            : rawReleases

          let selected: typeof rawReleases
          if (fromSemver || toSemver) {
            selected = scopedReleases
              .filter((item) => {
                if (!item.parsedVersion)
                  return false
                if (fromSemver && compareSemver(item.parsedVersion.semver, fromSemver) <= 0)
                  return false
                if (toSemver && compareSemver(item.parsedVersion.semver, toSemver) > 0)
                  return false
                return true
              })
              .sort((a, b) => compareSemver(b.parsedVersion!.semver, a.parsedVersion!.semver))
              .slice(0, input.limit)
            if (selected.length === 0)
              notes.push('No GitHub releases matched the requested version range.')
          }
          else {
            selected = scopedReleases.slice(0, input.limit)
          }

          const perReleaseBodyLimit = Math.min(3_000, Math.floor(10_000 / Math.max(1, selected.length)))
          for (const rel of selected) {
            releases.push({
              tagName: scrubToolText(rel.tagName, scrubOpts),
              name: truncateOutput(scrubToolText(rel.name, scrubOpts), 200),
              publishedAt: rel.publishedAt,
              url: scrubToolText(rel.url, scrubOpts),
              prerelease: rel.prerelease,
              body: truncateOutput(scrubToolText(rel.body, scrubOpts), perReleaseBodyLimit),
            })
          }
        }
      }
      else {
        notes.push('Package metadata does not reference a GitHub repository.')
      }

      return ok(JSON.stringify({
        package: input.package,
        ...(latestVersion ? { latestVersion } : {}),
        ...(rawHomepage ? { homepage: truncateOutput(scrubToolText(rawHomepage, scrubOpts), 300) } : {}),
        ...(githubRepo ? { repository: githubRepo } : {}),
        ...(rawDeprecated ? { deprecated: truncateOutput(scrubToolText(rawDeprecated, scrubOpts), 400) } : {}),
        ...(input.fromVersion ? { fromVersion: input.fromVersion } : {}),
        ...(input.toVersion ? { toVersion: input.toVersion } : {}),
        releases,
        ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
      }))
    },
  })

  return [ciRunLog, prList, issueGet, depsOutdated, packageReleaseNotes]
}
