import type { ChildProcess } from 'node:child_process'
import type { StateIssueContext } from './action/state.ts'
import type { BuiltinAutomationModule, BuiltinAutomationToolDefinition } from './automations/index.ts'
import type { AgentBackend, SafeOutputType, StateBodyMarkerUpdate, ToolArgSpec } from './protocol.ts'
import type { TrustedStateAuthorOptions } from './publisher/types.ts'
import type { ScrubberOptions } from './scrubber.ts'
import type { AnyPulldTool, PulldToolContext } from './tools.ts'
import type { JsonObject, JsonValue, Result, TaskFailure } from './types.ts'
import { Buffer } from 'node:buffer'
import { execFile, spawn } from 'node:child_process'
import { chmod, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { resolveBuiltinAutomation } from './automations/index.ts'
import { checkCommandPath } from './machine-program.ts'
import { buildReadOnlyBwrapCommand, buildSanitizedSubprocessEnv, probeBwrapAvailable, runBoundedProcess } from './process-runner.ts'
import {
  applyStateBodyMarker,
  isValidToolName,
  MAX_ALLOWED_TOOLS,
  MAX_PROMPT_CHARS,
  parseToolDescriptor,
  VALID_BACKENDS,
  VALID_SAFE_OUTPUTS,
} from './protocol.ts'
import { redactSecrets, truncateOutput } from './scrubber.ts'
import {
  DEFAULT_TOOL_TIMEOUT_MS,
  definePulldTool,
  isReservedPlatformSecretKey,
  isValidToolSecretKey,
  MAX_TOOL_TIMEOUT_MS,
  normalizePulldToolRunReturn,
} from './tools.ts'
import { err, isJsonValue, isPlainObject, ok } from './types.ts'

const execFileAsync = promisify(execFile)

export const DEFAULT_AUTOMATION_TIMEOUT_MS = 60_000
export const MAX_AUTOMATION_EXEC_OUTPUT_BYTES = 64 * 1024
export const MAX_AUTOMATION_GH_OUTPUT_BYTES = 64 * 1024
export const MAX_AUTOMATION_GH_JSON_OUTPUT_BYTES = 1024 * 1024
export const MAX_AUTOMATION_MODEL_CHARS = 128
export const MAX_AUTOMATION_VERIFY_CHARS = 4_000
export const MAX_AUTOMATION_TEXT_FIELD_CHARS = 16_000
export const MAX_REPO_PINNED_FILE_BYTES = 1 * 1024 * 1024
const STATE_DATA_MARKER_KEY_PATTERN = /^[a-z0-9][\w.-]{0,63}$/i
const STATE_DATA_MARKER_VALUE_PATTERN = /^[^\r\n<>]+$/
const MAX_STATE_DATA_MARKER_VALUE_CHARS = 512
const CHILD_KILL_GRACE_MS = 500
const CHILD_STDERR_CAP_BYTES = 8 * 1024

const ALLOWED_SCRIPT_EXTENSIONS = new Set(['.ts', '.mts', '.js', '.mjs'])
const SECRET_ENV_KEY_PATTERN = /TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|AUTH/i
const ACTION_INTERNAL_ENV_PATTERN = /^(?:INPUT_|ACTIONS_ID_TOKEN|ACTIONS_RUNTIME)/i
const WINDOWS_DRIVE_PATTERN = /^[a-z]:/i

const ALLOWED_GH_RESOURCE_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  attestation: new Set(['verify']),
  cache: new Set(['list']),
  issue: new Set(['list', 'status', 'view']),
  label: new Set(['list']),
  pr: new Set(['checks', 'diff', 'list', 'status', 'view']),
  project: new Set(['field-list', 'item-list', 'list', 'view']),
  release: new Set(['list', 'view']),
  repo: new Set(['list', 'view']),
  ruleset: new Set(['check', 'list', 'view']),
  run: new Set(['list', 'view']),
  search: new Set(['code', 'commits', 'issues', 'prs', 'repos']),
  workflow: new Set(['list', 'view']),
}

const GH_API_BOOLEAN_LONG_FLAGS = new Set([
  '--include',
  '--silent',
  '--paginate',
  '--slurp',
])

const GH_API_VALUE_LONG_FLAGS = new Set([
  '--header',
  '--jq',
  '--template',
  '--cache',
  '--preview',
  '--hostname',
])

const GH_API_BOOLEAN_SHORT_FLAGS = new Set(['i', 's'])
const GH_API_VALUE_SHORT_FLAGS = new Set(['H', 'q', 't'])
const GH_API_GRAPHQL_ENDPOINT_PATTERN = /(?:^|\/)graphql(?:$|[?/#])/i

export interface AutomationExecResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface AutomationGhClient {
  text: (args: readonly string[]) => Promise<string>
  json: <T = unknown>(args: readonly string[]) => Promise<T>
}

export interface AutomationContext {
  repository: string
  headSha: string
  workspaceDir: string
  stateKey?: string
  stateIssue: StateIssueContext | null
  /** Optional workflow-configured tool allowlist ceiling, when explicitly restricted by the caller. */
  allowedTools?: readonly string[]
  /** Resolved GitHub bot identity (`actorLogin` / `appId`) used to validate trusted state comments. */
  trustOptions?: Readonly<TrustedStateAuthorOptions>
  /** Read-only map of secrets explicitly declared via `export const secrets = [...]`. */
  secrets?: Readonly<Record<string, string>>
  /** Read-only map of sanitized non-secret environment variables. */
  env?: Readonly<Record<string, string>>
  /** Signal-bound fetch helper for read-only HTTP queries. */
  fetch?: typeof globalThis.fetch
  /** Run a sanitized shell command (strips TOKEN/SECRET/KEY/AUTH env vars). */
  exec: (command: string, args?: readonly string[]) => Promise<AutomationExecResult>
  /** Run read-only `gh` CLI commands against the current repository (if GH_TOKEN is available). */
  gh: AutomationGhClient
  log: (message: string) => void
}

export { applyStateBodyMarker }
export type { StateBodyMarkerUpdate }

export type AutomationDecision
  = | { _tag: 'Skip', reason?: string }
    | { _tag: 'CloseStateIssue', reason?: string, title?: string, body?: string }
    | { _tag: 'UpsertStateIssue', reason?: string, title: string, body: string, preserveBodyWithMarker?: StateBodyMarkerUpdate }
    | {
      _tag: 'InvokeAgent'
      prompt: string
      context?: JsonObject
      allowedOutputs?: SafeOutputType[]
      allowedTools?: string[]
      priority?: number
      agent?: AgentBackend
      model?: string
      verify?: string
    }

export type AutomationScriptReturn
  = | null
    | undefined
    | false
    | string
    | { skip: true, reason?: string }
    | { closeStateIssue: true, reason?: string, title?: string, body?: string }
    | { upsertStateIssue: true, reason?: string, title: string, body: string, preserveBodyWithMarker?: StateBodyMarkerUpdate }
    | {
      prompt: string
      context?: JsonObject
      allowedOutputs?: SafeOutputType[]
      allowedTools?: string[]
      priority?: number
      agent?: AgentBackend
      model?: string
      verify?: string
    }

export type AutomationHandler = (ctx: AutomationContext) => AutomationScriptReturn | Promise<AutomationScriptReturn>

export interface AutomationProcessOutput {
  exitCode: number
  stdout: string
  stderr: string
  stdoutTruncated: boolean
  stderrTruncated: boolean
}

export interface AutomationProcessRequest {
  command: string
  args: readonly string[]
  cwd: string
  env: Record<string, string>
  maxOutputBytes: number
  signal: AbortSignal
}

export type AutomationProcessRunner = (request: AutomationProcessRequest) => Promise<AutomationProcessOutput>

export interface RunAutomationScriptOptions {
  scriptPath: string
  workspaceDir: string
  repository: string
  headSha: string
  baseRef?: string
  stateKey?: string
  stateIssue?: StateIssueContext | null
  allowedTools?: readonly string[]
  trustOptions?: TrustedStateAuthorOptions
  githubToken?: string
  env?: NodeJS.ProcessEnv
  /** Non-secret caller configuration variables exposed strictly on `ctx.env` (never forwarded to `gh` or `exec` subprocesses). */
  scriptEnv?: Readonly<Record<string, string>>
  toolSecrets?: Readonly<Record<string, string>>
  /** When true (Action mode), declared secrets resolve ONLY from `toolSecrets` and never fall back to `env`/`process.env`. */
  strictToolSecrets?: boolean
  /** Override bubblewrap availability detection for read-only child sandboxing. */
  bwrapAvailable?: boolean
  privateDetails?: readonly string[]
  timeoutMs?: number
  signal?: AbortSignal
  log?: (message: string) => void
  spawnProcess?: AutomationProcessRunner
  fetch?: typeof globalThis.fetch
}

export interface RunBuiltinAutomationOptions extends Omit<RunAutomationScriptOptions, 'scriptPath' | 'baseRef'> {
  routine: string
  module?: BuiltinAutomationModule
}

export interface AutomationModuleResult {
  decision: AutomationDecision
  tools: AnyPulldTool[]
  secrets: string[]
}

export interface LoadRepoToolModuleOptions {
  scriptPath: string
  workspaceDir: string
  baseRef?: string
  env?: NodeJS.ProcessEnv
  /** Override bubblewrap availability detection for read-only child sandboxing. */
  bwrapAvailable?: boolean
  timeoutMs?: number
  signal?: AbortSignal
}

export interface LoadedRepoToolModule {
  tools: AnyPulldTool[]
  secrets: string[]
}

export interface PinnedRepoFile {
  content: string
  normalizedPath: string
  extension: string
  resolvedPath?: string
  fromBaseRef: boolean
}

export interface BuiltInRoutineGateInput {
  routine: string
  hasOpenStateIssue: boolean
  failedRuns?: readonly unknown[]
  openPullRequests?: readonly unknown[]
  outdatedDependencies?: unknown
}

function redactJsonValue(value: JsonValue, scrubOpts: ScrubberOptions = {}): JsonValue {
  if (typeof value === 'string')
    return redactSecrets(value, scrubOpts)
  if (Array.isArray(value))
    return value.map(item => redactJsonValue(item, scrubOpts))
  if (value !== null && typeof value === 'object') {
    const out: JsonObject = {}
    for (const [key, item] of Object.entries(value))
      out[key] = redactJsonValue(item, scrubOpts)
    return out
  }
  return value
}

function redactUnknownJson(value: unknown, scrubOpts: ScrubberOptions = {}): unknown {
  if (typeof value === 'string')
    return redactSecrets(value, scrubOpts)
  if (Array.isArray(value))
    return value.map(item => redactUnknownJson(item, scrubOpts))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value))
      out[key] = redactUnknownJson(item, scrubOpts)
    return out
  }
  return value
}

function parseStateBodyMarkerUpdate(
  raw: unknown,
  scrubOpts: ScrubberOptions,
): Result<StateBodyMarkerUpdate | undefined, TaskFailure> {
  if (raw === undefined)
    return ok(undefined)
  if (!isPlainObject(raw))
    return err({ _tag: 'Configuration', message: 'Automation preserveBodyWithMarker must be an object.' })
  if (typeof raw.key !== 'string' || !STATE_DATA_MARKER_KEY_PATTERN.test(raw.key.trim()))
    return err({ _tag: 'Configuration', message: 'Automation preserveBodyWithMarker.key must be a valid identifier.' })
  const key = raw.key.trim()
  if (raw.value === null)
    return ok({ key, value: null })
  if (typeof raw.value !== 'string')
    return err({ _tag: 'Configuration', message: 'Automation preserveBodyWithMarker.value must be a string or null.' })
  const trimmed = raw.value.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_STATE_DATA_MARKER_VALUE_CHARS)
    return err({ _tag: 'Configuration', message: `Automation preserveBodyWithMarker.value must be 1..${MAX_STATE_DATA_MARKER_VALUE_CHARS} characters.` })
  if (!STATE_DATA_MARKER_VALUE_PATTERN.test(trimmed) || trimmed.includes('-->'))
    return err({ _tag: 'Configuration', message: 'Automation preserveBodyWithMarker.value cannot contain newlines, angle brackets, or HTML comment terminators.' })
  return ok({ key, value: redactSecrets(trimmed, scrubOpts) })
}

function parseOptionalStringField(
  raw: unknown,
  fieldName: string,
  maxChars: number,
  options: { allowEmpty?: boolean, redact?: boolean, scrubOpts?: ScrubberOptions } = {},
): Result<string | undefined, TaskFailure> {
  if (raw === undefined)
    return ok(undefined)
  if (typeof raw !== 'string')
    return err({ _tag: 'Configuration', message: `Automation ${fieldName} must be a string.` })
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    if (options.allowEmpty)
      return ok(undefined)
    return err({ _tag: 'Configuration', message: `Automation ${fieldName} must be a non-empty string.` })
  }
  if (trimmed.length > maxChars)
    return err({ _tag: 'Configuration', message: `Automation ${fieldName} exceeds ${maxChars} characters.` })
  return ok(options.redact === false ? trimmed : redactSecrets(trimmed, options.scrubOpts))
}

/**
 * Parses an untrusted return value from an automation script into a typed AutomationDecision.
 */
export function parseAutomationReturn(raw: unknown, scrubOpts: ScrubberOptions = {}): Result<AutomationDecision, TaskFailure> {
  if (raw === null || raw === undefined || raw === false)
    return ok({ _tag: 'Skip' })

  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.length === 0)
      return ok({ _tag: 'Skip' })
    if (trimmed.length > MAX_PROMPT_CHARS)
      return err({ _tag: 'Configuration', message: `Automation prompt exceeds ${MAX_PROMPT_CHARS} characters.` })
    return ok({
      _tag: 'InvokeAgent',
      prompt: redactSecrets(trimmed, scrubOpts),
    })
  }

  if (!isPlainObject(raw))
    return err({ _tag: 'Configuration', message: 'Automation script must return null, undefined, false, a string, or a plain decision object.' })

  if (raw.skip !== undefined && typeof raw.skip !== 'boolean')
    return err({ _tag: 'Configuration', message: 'Automation skip must be a boolean.' })

  if (raw.closeStateIssue !== undefined && typeof raw.closeStateIssue !== 'boolean')
    return err({ _tag: 'Configuration', message: 'Automation closeStateIssue must be a boolean.' })

  if (raw.upsertStateIssue !== undefined && typeof raw.upsertStateIssue !== 'boolean')
    return err({ _tag: 'Configuration', message: 'Automation upsertStateIssue must be a boolean.' })

  if (raw.skip === true) {
    if (raw.closeStateIssue === true || raw.upsertStateIssue === true || raw.prompt !== undefined)
      return err({ _tag: 'Configuration', message: 'Automation return cannot combine skip with closeStateIssue, upsertStateIssue, or prompt.' })
    const reason = parseOptionalStringField(raw.reason, 'reason', MAX_AUTOMATION_TEXT_FIELD_CHARS, { allowEmpty: true, scrubOpts })
    if (reason._tag === 'Err')
      return reason
    return ok({
      _tag: 'Skip',
      ...(reason.value !== undefined ? { reason: reason.value } : {}),
    })
  }

  if (raw.closeStateIssue === true) {
    if (raw.upsertStateIssue === true || raw.prompt !== undefined)
      return err({ _tag: 'Configuration', message: 'Automation return cannot combine closeStateIssue with upsertStateIssue or prompt.' })
    const reason = parseOptionalStringField(raw.reason, 'reason', MAX_AUTOMATION_TEXT_FIELD_CHARS, { allowEmpty: true, scrubOpts })
    if (reason._tag === 'Err')
      return reason
    const title = parseOptionalStringField(raw.title, 'title', 256, { allowEmpty: true, scrubOpts })
    if (title._tag === 'Err')
      return title
    const body = parseOptionalStringField(raw.body, 'body', MAX_AUTOMATION_TEXT_FIELD_CHARS, { allowEmpty: true, scrubOpts })
    if (body._tag === 'Err')
      return body
    return ok({
      _tag: 'CloseStateIssue',
      ...(reason.value !== undefined ? { reason: reason.value } : {}),
      ...(title.value !== undefined ? { title: title.value } : {}),
      ...(body.value !== undefined ? { body: body.value } : {}),
    })
  }

  if (raw.upsertStateIssue === true) {
    if (raw.prompt !== undefined)
      return err({ _tag: 'Configuration', message: 'Automation return cannot combine upsertStateIssue with prompt.' })
    const reason = parseOptionalStringField(raw.reason, 'reason', MAX_AUTOMATION_TEXT_FIELD_CHARS, { allowEmpty: true, scrubOpts })
    if (reason._tag === 'Err')
      return reason
    if (raw.title === undefined)
      return err({ _tag: 'Configuration', message: 'Automation upsertStateIssue requires a non-empty title.' })
    const title = parseOptionalStringField(raw.title, 'title', 256, { allowEmpty: false, scrubOpts })
    if (title._tag === 'Err')
      return title
    if (raw.body === undefined)
      return err({ _tag: 'Configuration', message: 'Automation upsertStateIssue requires a non-empty body.' })
    const body = parseOptionalStringField(raw.body, 'body', MAX_AUTOMATION_TEXT_FIELD_CHARS, { allowEmpty: false, scrubOpts })
    if (body._tag === 'Err')
      return body
    const preserveBodyWithMarker = parseStateBodyMarkerUpdate(raw.preserveBodyWithMarker, scrubOpts)
    if (preserveBodyWithMarker._tag === 'Err')
      return preserveBodyWithMarker
    return ok({
      _tag: 'UpsertStateIssue',
      ...(reason.value !== undefined ? { reason: reason.value } : {}),
      title: title.value!,
      body: body.value!,
      ...(preserveBodyWithMarker.value !== undefined ? { preserveBodyWithMarker: preserveBodyWithMarker.value } : {}),
    })
  }

  if (raw.prompt === undefined)
    return err({ _tag: 'Configuration', message: 'Automation decision object must specify skip: true, closeStateIssue: true, upsertStateIssue: true, or a prompt string.' })

  if (typeof raw.prompt !== 'string')
    return err({ _tag: 'Configuration', message: 'Automation prompt must be a string.' })
  const promptTrimmed = raw.prompt.trim()
  if (promptTrimmed.length === 0)
    return err({ _tag: 'Configuration', message: 'Automation prompt must be a non-empty string.' })
  if (promptTrimmed.length > MAX_PROMPT_CHARS)
    return err({ _tag: 'Configuration', message: `Automation prompt exceeds ${MAX_PROMPT_CHARS} characters.` })

  let context: JsonObject | undefined
  if (raw.context !== undefined) {
    if (!isPlainObject(raw.context) || !isJsonValue(raw.context))
      return err({ _tag: 'Configuration', message: 'Automation context must be a JSON object.' })
    context = redactJsonValue(raw.context as JsonObject, scrubOpts) as JsonObject
  }

  let allowedOutputs: SafeOutputType[] | undefined
  if (raw.allowedOutputs !== undefined) {
    if (!Array.isArray(raw.allowedOutputs) || raw.allowedOutputs.length === 0)
      return err({ _tag: 'Configuration', message: 'Automation allowedOutputs must be a non-empty array of SafeOutputType.' })
    const parsed: SafeOutputType[] = []
    for (const item of raw.allowedOutputs) {
      if (typeof item !== 'string' || !VALID_SAFE_OUTPUTS.has(item as SafeOutputType))
        return err({ _tag: 'Configuration', message: `Unsupported automation allowedOutput: ${String(item)}.` })
      if (!parsed.includes(item as SafeOutputType))
        parsed.push(item as SafeOutputType)
    }
    allowedOutputs = parsed
  }

  let allowedTools: string[] | undefined
  if (raw.allowedTools !== undefined) {
    if (!Array.isArray(raw.allowedTools) || raw.allowedTools.length > MAX_ALLOWED_TOOLS)
      return err({ _tag: 'Configuration', message: `Automation allowedTools must be an array of at most ${MAX_ALLOWED_TOOLS} tool names.` })
    const parsedTools: string[] = []
    for (const item of raw.allowedTools) {
      if (typeof item !== 'string' || !isValidToolName(item))
        return err({ _tag: 'Configuration', message: `Invalid automation allowedTool name: ${String(item)}.` })
      if (!parsedTools.includes(item))
        parsedTools.push(item)
    }
    allowedTools = parsedTools
  }

  let priority: number | undefined
  if (raw.priority !== undefined) {
    if (typeof raw.priority !== 'number' || !Number.isSafeInteger(raw.priority) || raw.priority < -1000 || raw.priority > 1000)
      return err({ _tag: 'Configuration', message: 'Automation priority must be a safe integer between -1000 and 1000.' })
    priority = raw.priority
  }

  let agent: AgentBackend | undefined
  if (raw.agent !== undefined) {
    if (typeof raw.agent !== 'string' || !VALID_BACKENDS.has(raw.agent as AgentBackend))
      return err({ _tag: 'Configuration', message: `Unsupported automation agent backend: ${String(raw.agent)}.` })
    agent = raw.agent as AgentBackend
  }

  const model = parseOptionalStringField(raw.model, 'model', MAX_AUTOMATION_MODEL_CHARS, { redact: false })
  if (model._tag === 'Err')
    return model

  const verify = parseOptionalStringField(raw.verify, 'verify', MAX_AUTOMATION_VERIFY_CHARS, { redact: false })
  if (verify._tag === 'Err')
    return verify

  return ok({
    _tag: 'InvokeAgent',
    prompt: redactSecrets(promptTrimmed, scrubOpts),
    ...(context !== undefined ? { context } : {}),
    ...(allowedOutputs !== undefined ? { allowedOutputs } : {}),
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(model.value !== undefined ? { model: model.value } : {}),
    ...(verify.value !== undefined ? { verify: verify.value } : {}),
  })
}

/**
 * Strips credential and secret environment variables before running automation subprocesses.
 */
export function sanitizeAutomationEnv(sourceEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const sanitized: Record<string, string> = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined)
      continue
    if (SECRET_ENV_KEY_PATTERN.test(key))
      continue
    sanitized[key] = value
  }
  return sanitized
}

/**
 * Validates that a `gh` argument list represents a read-only CLI invocation.
 */
export function validateReadOnlyGhArgs(args: readonly string[]): Result<readonly string[], TaskFailure> {
  if (args.length === 0)
    return err({ _tag: 'Configuration', message: 'gh command requires at least one argument.' })

  const command = args[0]?.trim() ?? ''
  if (command.length === 0 || command.startsWith('-'))
    return err({ _tag: 'Authorization', message: 'gh command must start with a read-only subcommand.' })

  if (command === 'status')
    return ok(args)

  if (command === 'api') {
    const endpoints: string[] = []
    let endOfFlags = false
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]!
      if (endOfFlags) {
        endpoints.push(arg)
        continue
      }
      if (arg === '--') {
        endOfFlags = true
        continue
      }
      if (!arg.startsWith('-')) {
        endpoints.push(arg)
        continue
      }
      if (arg === '-')
        return err({ _tag: 'Authorization', message: 'Invalid gh api argument "-".' })

      if (arg === '-X' || arg === '--method') {
        const method = args[i + 1]?.trim().toUpperCase()
        if (method !== 'GET')
          return err({ _tag: 'Authorization', message: `Only GET requests are allowed for gh api in automation scripts (got "${args[i + 1] ?? ''}").` })
        i++
        continue
      }

      if (arg.startsWith('--')) {
        const eqIdx = arg.indexOf('=')
        if (eqIdx !== -1) {
          const flagName = arg.slice(0, eqIdx)
          const value = arg.slice(eqIdx + 1)
          if (flagName === '--method') {
            if (value.trim().toUpperCase() !== 'GET')
              return err({ _tag: 'Authorization', message: `Only GET requests are allowed for gh api in automation scripts (got "${value}").` })
            continue
          }
          if (GH_API_VALUE_LONG_FLAGS.has(flagName))
            continue
          return err({ _tag: 'Authorization', message: `gh api flag "${flagName}" is not allowed in automation scripts.` })
        }

        if (GH_API_BOOLEAN_LONG_FLAGS.has(arg))
          continue
        if (GH_API_VALUE_LONG_FLAGS.has(arg)) {
          if (i + 1 >= args.length)
            return err({ _tag: 'Authorization', message: `gh api flag "${arg}" requires a value.` })
          i++
          continue
        }
        return err({ _tag: 'Authorization', message: `gh api flag "${arg}" is not allowed in automation scripts.` })
      }

      const shortBody = arg.slice(1)
      let consumesNext = false
      for (let j = 0; j < shortBody.length; j++) {
        const ch = shortBody[j]!
        if (GH_API_BOOLEAN_SHORT_FLAGS.has(ch))
          continue
        if (GH_API_VALUE_SHORT_FLAGS.has(ch) && j === shortBody.length - 1) {
          consumesNext = true
          continue
        }
        return err({ _tag: 'Authorization', message: `gh api flag "${arg}" is not allowed in automation scripts.` })
      }
      if (consumesNext) {
        if (i + 1 >= args.length)
          return err({ _tag: 'Authorization', message: `gh api flag "${arg}" requires a value.` })
        i++
      }
    }

    if (endpoints.length !== 1)
      return err({ _tag: 'Authorization', message: 'gh api requires exactly one read-only REST endpoint in automation scripts.' })

    const rawEndpoint = endpoints[0]!.trim()
    if (rawEndpoint.length === 0 || rawEndpoint.toLowerCase() === 'graphql' || GH_API_GRAPHQL_ENDPOINT_PATTERN.test(rawEndpoint))
      return err({ _tag: 'Authorization', message: `gh api endpoint "${rawEndpoint}" is not allowed in automation scripts.` })

    return ok(args)
  }

  const allowedActions = ALLOWED_GH_RESOURCE_ACTIONS[command]
  if (!allowedActions)
    return err({ _tag: 'Authorization', message: `gh subcommand "${command}" is not allowed in automation scripts.` })

  const action = args[1]?.trim() ?? ''
  if (!allowedActions.has(action))
    return err({ _tag: 'Authorization', message: `gh subcommand "${command} ${action}" is not allowed in automation scripts.` })

  return ok(args)
}

/**
 * Resolves and validates a repository-relative automation script path inside workspaceDir.
 * Rejects absolute paths, path traversal, symlinks escaping workspaceDir, and unsupported extensions.
 */
export async function resolveAutomationScriptPath(
  workspaceDir: string,
  scriptPath: string,
): Promise<Result<string, TaskFailure>> {
  const trimmed = scriptPath.trim()
  if (trimmed.length === 0)
    return err({ _tag: 'Configuration', message: 'Automation script path must be non-empty.' })

  if (trimmed.includes('\0'))
    return err({ _tag: 'Authorization', message: 'Automation script path contains NUL bytes.' })

  if (isAbsolute(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\') || WINDOWS_DRIVE_PATTERN.test(trimmed))
    return err({ _tag: 'Authorization', message: `Automation script path must be repository-relative: "${trimmed}".` })

  const segments = trimmed.split(/[\\/]/)
  if (segments.includes('..'))
    return err({ _tag: 'Authorization', message: `Automation script path cannot traverse parent directories: "${trimmed}".` })

  const requestedExt = extname(trimmed).toLowerCase()
  if (!ALLOWED_SCRIPT_EXTENSIONS.has(requestedExt))
    return err({ _tag: 'Configuration', message: `Automation script must end in .ts, .mts, .js, or .mjs (got "${trimmed}").` })

  const workspaceReal = await realpath(workspaceDir).then(
    value => ok(value),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      return err<TaskFailure>({ _tag: 'Configuration', message: `Failed to resolve workspace directory: ${message}` })
    },
  )
  if (workspaceReal._tag === 'Err')
    return workspaceReal

  const candidatePath = resolve(workspaceReal.value, trimmed)
  const lexicalRelative = relative(workspaceReal.value, candidatePath)
  if (lexicalRelative.length === 0 || lexicalRelative.startsWith('..') || isAbsolute(lexicalRelative))
    return err({ _tag: 'Authorization', message: `Automation script path escapes workspace directory: "${trimmed}".` })

  const resolvedReal = await realpath(candidatePath).then(
    value => ok(value),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      return err<TaskFailure>({ _tag: 'Configuration', message: `Automation script not found or unreadable "${trimmed}": ${message}` })
    },
  )
  if (resolvedReal._tag === 'Err')
    return resolvedReal

  const realRelative = relative(workspaceReal.value, resolvedReal.value)
  if (realRelative.length === 0 || realRelative.startsWith('..') || isAbsolute(realRelative))
    return err({ _tag: 'Authorization', message: `Automation script symlink escapes workspace directory: "${trimmed}".` })

  const resolvedExt = extname(resolvedReal.value).toLowerCase()
  if (!ALLOWED_SCRIPT_EXTENSIONS.has(resolvedExt))
    return err({ _tag: 'Authorization', message: `Resolved automation script extension "${resolvedExt}" is not allowed.` })

  const fileStat = await stat(resolvedReal.value).then(
    value => ok(value),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      return err<TaskFailure>({ _tag: 'Configuration', message: `Failed to stat automation script "${trimmed}": ${message}` })
    },
  )
  if (fileStat._tag === 'Err')
    return fileStat

  if (!fileStat.value.isFile())
    return err({ _tag: 'Configuration', message: `Automation script path is not a regular file: "${trimmed}".` })

  return ok(resolvedReal.value)
}

const FULL_COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i

function isValidGitBaseRef(ref: string): boolean {
  return ref.length > 0 && ref.length <= 256 && !ref.startsWith('-') && !/[\s\0~^:?*[\\]/.test(ref) && !ref.includes('..')
}

export async function resolveGitBaseRefCommit(workspaceRoot: string, baseRef: string): Promise<Result<string, TaskFailure>> {
  const trimmed = baseRef.trim()
  if (!isValidGitBaseRef(trimmed))
    return err({ _tag: 'Configuration', message: `Invalid baseRef: "${baseRef}".` })

  const candidates = trimmed.startsWith('refs/')
    ? [trimmed]
    : FULL_COMMIT_SHA_PATTERN.test(trimmed)
      ? [trimmed]
      : [`refs/remotes/origin/${trimmed}`, `refs/heads/${trimmed}`]

  for (const candidate of candidates) {
    const resolvedSha = await execFileAsync('git', ['rev-parse', '--verify', '--end-of-options', `${candidate}^{commit}`], {
      cwd: workspaceRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024,
    }).then(res => res.stdout.trim(), () => null)
    if (resolvedSha && FULL_COMMIT_SHA_PATTERN.test(resolvedSha))
      return ok(resolvedSha)
  }

  return err({ _tag: 'Configuration', message: `Cannot resolve baseRef "${baseRef}" in workspace.` })
}

function normalizeRepoRelativePath(
  rawPath: string,
  options: { allowedExtensions?: ReadonlySet<string>, label: string },
): Result<{ normalizedPath: string, extension: string }, TaskFailure> {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0)
    return err({ _tag: 'Configuration', message: `${options.label} path must be non-empty.` })

  if (trimmed.includes('\0'))
    return err({ _tag: 'Authorization', message: `${options.label} path contains NUL bytes.` })

  if (isAbsolute(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\') || WINDOWS_DRIVE_PATTERN.test(trimmed))
    return err({ _tag: 'Authorization', message: `${options.label} path must be repository-relative: "${trimmed}".` })

  const rawSegments = trimmed.split(/[\\/]/)
  if (rawSegments.includes('..'))
    return err({ _tag: 'Authorization', message: `${options.label} path cannot traverse parent directories: "${trimmed}".` })

  const normalizedSegments = rawSegments.filter(seg => seg.length > 0 && seg !== '.')
  if (normalizedSegments.length === 0)
    return err({ _tag: 'Configuration', message: `${options.label} path must point to a file: "${trimmed}".` })

  const normalizedPath = normalizedSegments.join('/')
  const extension = extname(normalizedPath).toLowerCase()
  if (options.allowedExtensions && !options.allowedExtensions.has(extension)) {
    return err({
      _tag: 'Configuration',
      message: `${options.label} must end in ${[...options.allowedExtensions].join(', ')} (got "${trimmed}").`,
    })
  }

  return ok({ normalizedPath, extension })
}

/**
 * Reads a repository-relative file strictly from `baseRef` via `git show` when `baseRef` is supplied,
 * or safely from `workspaceDir` (blocking traversal and symlink escapes) when `baseRef` is omitted.
 */
export async function readRepoFilePinnedToBaseRef(
  workspaceDir: string,
  repoRelativePath: string,
  baseRef?: string,
  options?: {
    maxBytes?: number
    allowedExtensions?: ReadonlySet<string>
    label?: string
  },
): Promise<Result<PinnedRepoFile, TaskFailure>> {
  const label = options?.label ?? 'Repository file'
  const maxBytes = options?.maxBytes ?? MAX_REPO_PINNED_FILE_BYTES
  const normalized = normalizeRepoRelativePath(repoRelativePath, {
    ...(options?.allowedExtensions ? { allowedExtensions: options.allowedExtensions } : {}),
    label,
  })
  if (normalized._tag === 'Err')
    return normalized

  const workspaceReal = await realpath(workspaceDir).then(
    value => ok(value),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      return err<TaskFailure>({ _tag: 'Configuration', message: `Failed to resolve workspace directory: ${message}` })
    },
  )
  if (workspaceReal._tag === 'Err')
    return workspaceReal

  const trimmedBaseRef = baseRef?.trim()
  if (trimmedBaseRef && trimmedBaseRef.length > 0) {
    const resolvedRef = await resolveGitBaseRefCommit(workspaceReal.value, trimmedBaseRef)
    if (resolvedRef._tag === 'Err')
      return resolvedRef

    const treeResult = await execFileAsync('git', ['ls-tree', '--', resolvedRef.value, normalized.value.normalizedPath], {
      cwd: workspaceReal.value,
      encoding: 'utf8',
      maxBuffer: 64 * 1024,
    }).then(result => ok(result.stdout.trim()), (error: unknown) => err<TaskFailure>({
      _tag: 'Configuration',
      message: `Cannot inspect ${label} "${normalized.value.normalizedPath}" in ${resolvedRef.value}: ${error instanceof Error ? error.message : String(error)}.`,
    }))
    if (treeResult._tag === 'Err')
      return treeResult

    if (treeResult.value.length === 0) {
      return err({
        _tag: 'Configuration',
        message: `${label} "${normalized.value.normalizedPath}" not found in baseRef "${trimmedBaseRef}".`,
      })
    }

    const firstLine = treeResult.value.split('\n')[0] ?? ''
    const match = /^(\d{6}) (\w+) [0-9a-f]+\t(.+)$/.exec(firstLine)
    if (!match || (match[1] !== '100644' && match[1] !== '100755') || match[2] !== 'blob' || match[3] !== normalized.value.normalizedPath) {
      return err({
        _tag: 'Authorization',
        message: `${label} "${normalized.value.normalizedPath}" in baseRef "${trimmedBaseRef}" must be a regular file (symlinks and directories are not allowed).`,
      })
    }

    const contentResult = await execFileAsync('git', ['show', `${resolvedRef.value}:${normalized.value.normalizedPath}`], {
      cwd: workspaceReal.value,
      encoding: 'utf8',
      maxBuffer: maxBytes,
    }).then(result => ok(result.stdout), (error: unknown) => err<TaskFailure>({
      _tag: 'Configuration',
      message: `Cannot read ${label} "${normalized.value.normalizedPath}" from baseRef "${trimmedBaseRef}": ${error instanceof Error ? error.message : String(error)}.`,
    }))
    if (contentResult._tag === 'Err')
      return contentResult

    return ok({
      content: contentResult.value,
      normalizedPath: normalized.value.normalizedPath,
      extension: normalized.value.extension,
      fromBaseRef: true,
    })
  }

  const candidatePath = resolve(workspaceReal.value, normalized.value.normalizedPath)
  const lexicalRelative = relative(workspaceReal.value, candidatePath)
  if (lexicalRelative.length === 0 || lexicalRelative.startsWith('..') || isAbsolute(lexicalRelative))
    return err({ _tag: 'Authorization', message: `${label} path escapes workspace directory: "${repoRelativePath.trim()}".` })

  const resolvedReal = await realpath(candidatePath).then(
    value => ok(value),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      return err<TaskFailure>({ _tag: 'Configuration', message: `${label} not found or unreadable "${repoRelativePath.trim()}": ${message}` })
    },
  )
  if (resolvedReal._tag === 'Err')
    return resolvedReal

  const realRelative = relative(workspaceReal.value, resolvedReal.value)
  if (realRelative.length === 0 || realRelative.startsWith('..') || isAbsolute(realRelative))
    return err({ _tag: 'Authorization', message: `${label} symlink escapes workspace directory: "${repoRelativePath.trim()}".` })

  if (options?.allowedExtensions) {
    const resolvedExt = extname(resolvedReal.value).toLowerCase()
    if (!options.allowedExtensions.has(resolvedExt))
      return err({ _tag: 'Authorization', message: `Resolved ${label} extension "${resolvedExt}" is not allowed.` })
  }

  const fileStat = await stat(resolvedReal.value).then(
    value => ok(value),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      return err<TaskFailure>({ _tag: 'Configuration', message: `Failed to stat ${label} "${repoRelativePath.trim()}": ${message}` })
    },
  )
  if (fileStat._tag === 'Err')
    return fileStat

  if (!fileStat.value.isFile())
    return err({ _tag: 'Configuration', message: `${label} path is not a regular file: "${repoRelativePath.trim()}".` })
  if (fileStat.value.size > maxBytes)
    return err({ _tag: 'Configuration', message: `${label} exceeds the ${maxBytes} byte limit.` })

  const content = await readFile(resolvedReal.value, 'utf8').then(
    value => ok(value),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      return err<TaskFailure>({ _tag: 'Configuration', message: `Cannot read ${label} "${repoRelativePath.trim()}": ${message}` })
    },
  )
  if (content._tag === 'Err')
    return content

  return ok({
    content: content.value,
    normalizedPath: normalized.value.normalizedPath,
    extension: extname(resolvedReal.value).toLowerCase(),
    resolvedPath: resolvedReal.value,
    fromBaseRef: false,
  })
}

function createAbortError(message: string): Error {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

function buildContextNonSecretEnv(
  sourceEnv: NodeJS.ProcessEnv,
  scriptEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {}
  const append = (entries: Readonly<Record<string, string | undefined>>): void => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined)
        continue
      if (SECRET_ENV_KEY_PATTERN.test(key) || ACTION_INTERNAL_ENV_PATTERN.test(key) || isReservedPlatformSecretKey(key))
        continue
      out[key] = value
    }
  }
  append(sourceEnv)
  if (scriptEnv)
    append(scriptEnv)
  return out
}

function killChildProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || child.killed || child.exitCode !== null)
    return
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal)
      return
    }
    catch {
      // Process group may already have exited; fall back to direct child kill.
    }
  }
  try {
    child.kill(signal)
  }
  catch {
    // Process already exited.
  }
}

interface DiscoveredToolMeta {
  name: string
  description: string
  access?: unknown
  args?: Readonly<Record<string, ToolArgSpec>>
  secrets?: readonly string[]
  timeoutMs?: number
  requiresWorkspaceLock?: boolean
  source: 'named' | 'default'
}

interface MaterializedScriptHandle {
  execPath: string
  cleanup: () => Promise<void>
}

async function materializeScriptForExecution(pinned: PinnedRepoFile): Promise<Result<MaterializedScriptHandle, TaskFailure>> {
  if (!pinned.fromBaseRef && pinned.resolvedPath) {
    return ok({
      execPath: pinned.resolvedPath,
      cleanup: async () => {},
    })
  }

  const tempDir = await mkdtemp(join(tmpdir(), 'pulld-pinned-script-')).then(
    value => ok(value),
    (error: unknown) => err<TaskFailure>({
      _tag: 'Transient',
      message: `Failed to create temporary directory for pinned script: ${error instanceof Error ? error.message : String(error)}`,
    }),
  )
  if (tempDir._tag === 'Err')
    return tempDir

  try {
    await chmod(tempDir.value, 0o700)
    const ext = ALLOWED_SCRIPT_EXTENSIONS.has(pinned.extension) ? pinned.extension : '.ts'
    const execPath = join(tempDir.value, `script${ext}`)
    await writeFile(execPath, pinned.content, { encoding: 'utf8', mode: 0o600 })
    return ok({
      execPath,
      cleanup: async () => {
        await rm(tempDir.value, { recursive: true, force: true }).catch(() => {
          // Best-effort temp cleanup after child process exit.
        })
      },
    })
  }
  catch (error: unknown) {
    await rm(tempDir.value, { recursive: true, force: true }).catch(() => {
      // Best-effort temp cleanup on setup error.
    })
    return err({
      _tag: 'Transient',
      message: `Failed to materialize pinned script: ${error instanceof Error ? error.message : String(error)}`,
    })
  }
}

const WORKER_RPC_PREFIX = '\x00__PULLD_RPC__:'
const NULL_BODY_FETCH_STATUSES = new Set([101, 204, 205, 304])

// Self-contained ESM bootstrap run in an isolated child Node process via --input-type=module -e.
// Communicates via newline-delimited JSON-RPC over stdin/stdout so it traverses read-only bwrap
// namespaces cleanly and works inside both Vitest and single-file dist/action.mjs bundles.
const ISOLATED_MODULE_WORKER_SOURCE = `
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

const RPC_PREFIX = '\\x00__PULLD_RPC__:'
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])
const rawStdoutWrite = process.stdout.write.bind(process.stdout)

// Redirect script console output away from stdout so user logging never corrupts JSON-RPC frames.
console.log = (...args) => { process.stderr.write(args.map(String).join(' ') + '\\n') }
console.info = console.log

const send = (msg) => {
  rawStdoutWrite(RPC_PREFIX + JSON.stringify(msg) + '\\n')
}

let loadedModule = null
let nextRpcId = 1
const pendingRpc = new Map()
const workerAbort = new AbortController()

const rpcCall = (kind, payload) => new Promise((resolve, reject) => {
  const id = nextRpcId++
  pendingRpc.set(id, { resolve, reject })
  send({ _ipc: kind, id, ...payload })
})

const createBoundFetch = (proxyFetch) => {
  if (!proxyFetch) {
    return (input, init) => {
      const merged = init?.signal ? AbortSignal.any([workerAbort.signal, init.signal]) : workerAbort.signal
      return globalThis.fetch(input, { ...init, signal: merged })
    }
  }
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = init?.method ?? (typeof input === 'object' && input !== null && 'method' in input ? input.method : 'GET')
    const headersObj = {}
    if (init?.headers) {
      const h = new Headers(init.headers)
      h.forEach((v, k) => { headersObj[k] = v })
    }
    const body = typeof init?.body === 'string' ? init.body : undefined
    const res = await rpcCall('fetch', { url, method, headers: headersObj, ...(body !== undefined ? { body } : {}) })
    const resBody = NULL_BODY_STATUSES.has(res.status) || res.bodyText === null ? null : res.bodyText
    return new Response(resBody, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    })
  }
}

const createIpcHelpers = (proxyFetch) => ({
  exec: async (commandOrReq, args = []) => {
    if (commandOrReq && typeof commandOrReq === 'object' && typeof commandOrReq.command === 'string') {
      return rpcCall('exec', {
        command: commandOrReq.command,
        args: Array.isArray(commandOrReq.args) ? commandOrReq.args : [],
      })
    }
    return rpcCall('exec', {
      command: String(commandOrReq ?? ''),
      args: Array.isArray(args) ? args : [],
    })
  },
  gh: {
    text: (args) => rpcCall('gh-text', { args: Array.isArray(args) ? args : [] }),
    json: (args) => rpcCall('gh-json', { args: Array.isArray(args) ? args : [] }),
  },
  log: (message) => {
    send({ _ipc: 'log', message: String(message) })
  },
  fetch: createBoundFetch(proxyFetch),
})

const extractToolMeta = (name, def, source) => ({
  name,
  description: def?.description,
  ...(def?.access !== undefined ? { access: def.access } : {}),
  ...(def?.args !== undefined ? { args: def.args } : {}),
  ...(def?.secrets !== undefined ? { secrets: def.secrets } : {}),
  ...(def?.timeoutMs !== undefined ? { timeoutMs: def.timeoutMs } : {}),
  ...(def?.requiresWorkspaceLock !== undefined ? { requiresWorkspaceLock: def.requiresWorkspaceLock } : {}),
  hasRun: typeof def?.run === 'function',
  source,
})

const sendSafeResult = (raw) => {
  try {
    if (raw === undefined) {
      send({ _ipc: 'result', ok: true, isUndefined: true, value: null })
      return
    }
    const cloned = JSON.parse(JSON.stringify(raw))
    send({ _ipc: 'result', ok: true, isUndefined: false, value: cloned })
  }
  catch {
    send({
      _ipc: 'result',
      ok: false,
      errorTag: 'Configuration',
      error: 'Script returned a non-JSON-serializable value.',
    })
  }
}

const handleMessage = async (msg) => {
  if (!msg || typeof msg !== 'object')
    return

  if (msg._ipc === 'rpc-res') {
    const pending = pendingRpc.get(msg.id)
    if (!pending)
      return
    pendingRpc.delete(msg.id)
    if (msg.ok)
      pending.resolve(msg.value)
    else
      pending.reject(new Error(msg.error || 'IPC call failed.'))
    return
  }

  if (msg._ipc === 'finish') {
    workerAbort.abort()
    process.exit(0)
  }

  if (msg._ipc === 'load') {
    try {
      const mod = await import(pathToFileURL(msg.scriptPath).href)
      loadedModule = mod

      if (mod.secrets !== undefined && !Array.isArray(mod.secrets)) {
        send({ _ipc: 'load-err', errorTag: 'Configuration', error: 'Module export "secrets" must be an array of strings.' })
        return
      }
      const declaredSecrets = Array.isArray(mod.secrets) ? [...mod.secrets] : []
      const hasHandler = typeof mod.default === 'function' || typeof mod.run === 'function'
      const tools = []

      if (mod.tools !== undefined) {
        if (typeof mod.tools !== 'object' || mod.tools === null || Array.isArray(mod.tools)) {
          send({ _ipc: 'load-err', errorTag: 'Configuration', error: 'Module export "tools" must be a plain object mapping tool names to definitions.' })
          return
        }
        for (const [name, def] of Object.entries(mod.tools)) {
          tools.push(extractToolMeta(name, def, 'named'))
        }
      }

      if (mod.default && typeof mod.default === 'object' && !Array.isArray(mod.default) && typeof mod.default.run === 'function') {
        tools.push(extractToolMeta(mod.default.name, mod.default, 'default'))
      }

      send({ _ipc: 'loaded', declaredSecrets, hasHandler, tools })
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      send({ _ipc: 'load-err', errorTag: 'Permanent', error: message })
    }
    return
  }

  if (msg._ipc === 'invoke-automation') {
    try {
      if (!loadedModule) {
        send({ _ipc: 'result', ok: false, errorTag: 'Permanent', error: 'Module not loaded.' })
        return
      }
      const handler = typeof loadedModule.default === 'function'
        ? loadedModule.default
        : typeof loadedModule.run === 'function'
          ? loadedModule.run
          : null
      if (!handler) {
        send({ _ipc: 'result', ok: false, errorTag: 'Configuration', error: 'Automation script must export a default function or named run() function.' })
        return
      }
      const secrets = msg.ctx.secrets ?? {}
      for (const [k, v] of Object.entries(secrets))
        process.env[k] = v

      const helpers = createIpcHelpers(Boolean(msg.ctx.proxyFetch))
      const ctx = Object.freeze({
        repository: msg.ctx.repository,
        headSha: msg.ctx.headSha,
        workspaceDir: msg.ctx.workspaceDir,
        ...(msg.ctx.stateKey !== undefined ? { stateKey: msg.ctx.stateKey } : {}),
        ...(Array.isArray(msg.ctx.allowedTools) ? { allowedTools: Object.freeze([...msg.ctx.allowedTools]) } : {}),
        ...(msg.ctx.trustOptions && typeof msg.ctx.trustOptions === 'object' ? { trustOptions: Object.freeze({ ...msg.ctx.trustOptions }) } : {}),
        stateIssue: msg.ctx.stateIssue ?? null,
        secrets: Object.freeze({ ...secrets }),
        env: Object.freeze({ ...(msg.ctx.env ?? {}) }),
        fetch: helpers.fetch,
        exec: helpers.exec,
        gh: helpers.gh,
        log: helpers.log,
      })

      const raw = await handler(ctx)
      sendSafeResult(raw)
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      send({ _ipc: 'result', ok: false, errorTag: 'Permanent', error: message })
    }
    return
  }

  if (msg._ipc === 'invoke-tool') {
    try {
      if (!loadedModule) {
        send({ _ipc: 'result', ok: false, errorTag: 'Permanent', error: 'Tool module not loaded.' })
        return
      }
      const toolDef = msg.source === 'default'
        ? loadedModule.default
        : loadedModule.tools?.[msg.toolName]
      if (!toolDef || typeof toolDef.run !== 'function') {
        send({ _ipc: 'result', ok: false, errorTag: 'Configuration', error: 'Tool handler not found in module.' })
        return
      }
      const secrets = msg.ctx.secrets ?? {}
      for (const [k, v] of Object.entries(secrets))
        process.env[k] = v

      const helpers = createIpcHelpers(Boolean(msg.ctx.proxyFetch))
      const toolCtx = Object.freeze({
        repository: msg.ctx.repository,
        workspaceDir: msg.ctx.workspaceDir,
        secrets: Object.freeze({ ...secrets }),
        env: Object.freeze({ ...(msg.ctx.env ?? {}) }),
        fetch: helpers.fetch,
        exec: helpers.exec,
        gh: helpers.gh,
        log: helpers.log,
        signal: workerAbort.signal,
      })

      const raw = await toolDef.run(msg.input, toolCtx)
      sendSafeResult(raw)
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      send({ _ipc: 'result', ok: false, errorTag: 'Permanent', error: message })
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  if (!line)
    return
  let parsed
  try {
    parsed = JSON.parse(line)
  }
  catch {
    return
  }
  void handleMessage(parsed)
})
rl.on('close', () => {
  workerAbort.abort()
  process.exit(0)
})

send({ _ipc: 'ready' })
`

function validateDeclaredSecretsList(raw: unknown, ownerLabel: string): Result<string[], TaskFailure> {
  if (raw === undefined)
    return ok([])
  if (!Array.isArray(raw))
    return err({ _tag: 'Configuration', message: `${ownerLabel} secrets must be an array of environment variable names.` })
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !isValidToolSecretKey(item))
      return err({ _tag: 'Configuration', message: `Invalid secret name "${String(item)}" declared by ${ownerLabel}.` })
    if (isReservedPlatformSecretKey(item))
      return err({ _tag: 'Authorization', message: `Secret "${item}" is reserved and cannot be declared by ${ownerLabel}.` })
    if (!out.includes(item))
      out.push(item)
  }
  return ok(out)
}

function validateDiscoveredToolMetas(
  rawTools: unknown,
  moduleSecrets: readonly string[],
  scriptPath: string,
): Result<DiscoveredToolMeta[], TaskFailure> {
  if (!Array.isArray(rawTools))
    return err({ _tag: 'Configuration', message: `Invalid tools metadata discovered in "${scriptPath}".` })

  const out: DiscoveredToolMeta[] = []
  const seen = new Set<string>()
  for (const raw of rawTools) {
    if (!isPlainObject(raw))
      return err({ _tag: 'Configuration', message: `Invalid tool definition in "${scriptPath}".` })
    if (raw.hasRun !== true)
      return err({ _tag: 'Configuration', message: `Tool "${String(raw.name)}" in "${scriptPath}" must define a run() function.` })
    if (raw.access !== undefined && raw.access !== 'read')
      return err({ _tag: 'Authorization', message: `Tool "${String(raw.name)}" in "${scriptPath}" must be read-only (access: "read").` })

    const parsedDescriptor = parseToolDescriptor({
      name: raw.name,
      description: raw.description,
      ...(raw.args !== undefined ? { args: raw.args } : {}),
    })
    if (parsedDescriptor._tag === 'Err')
      return parsedDescriptor

    if (seen.has(parsedDescriptor.value.name))
      return err({ _tag: 'Configuration', message: `Duplicate tool "${parsedDescriptor.value.name}" in "${scriptPath}".` })
    seen.add(parsedDescriptor.value.name)

    let toolSecrets: string[]
    if (raw.secrets !== undefined) {
      const validated = validateDeclaredSecretsList(raw.secrets, `tool "${parsedDescriptor.value.name}"`)
      if (validated._tag === 'Err')
        return validated
      toolSecrets = validated.value
    }
    else {
      toolSecrets = [...moduleSecrets]
    }

    let timeoutMs: number | undefined
    if (raw.timeoutMs !== undefined) {
      if (typeof raw.timeoutMs !== 'number' || !Number.isSafeInteger(raw.timeoutMs) || raw.timeoutMs < 1 || raw.timeoutMs > MAX_TOOL_TIMEOUT_MS)
        return err({ _tag: 'Configuration', message: `Tool "${parsedDescriptor.value.name}" timeoutMs must be between 1 and ${MAX_TOOL_TIMEOUT_MS}.` })
      timeoutMs = raw.timeoutMs
    }

    if (raw.requiresWorkspaceLock !== undefined && typeof raw.requiresWorkspaceLock !== 'boolean')
      return err({ _tag: 'Configuration', message: `Tool "${parsedDescriptor.value.name}" requiresWorkspaceLock must be a boolean.` })

    out.push({
      name: parsedDescriptor.value.name,
      description: parsedDescriptor.value.description,
      ...(parsedDescriptor.value.args !== undefined ? { args: parsedDescriptor.value.args } : {}),
      ...(toolSecrets.length > 0 ? { secrets: toolSecrets } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(raw.requiresWorkspaceLock !== undefined ? { requiresWorkspaceLock: raw.requiresWorkspaceLock } : {}),
      source: raw.source === 'default' ? 'default' : 'named',
    })
  }
  return ok(out)
}

function resolveScopedSecrets(
  declaredKeys: readonly string[],
  toolSecrets: Readonly<Record<string, string>> | undefined,
  sourceEnv: NodeJS.ProcessEnv,
  ownerLabel: string,
  strictToolSecrets = false,
): Result<Record<string, string>, TaskFailure> {
  const resolved: Record<string, string> = {}
  for (const key of declaredKeys) {
    if (isReservedPlatformSecretKey(key))
      return err({ _tag: 'Authorization', message: `Secret "${key}" is reserved and cannot be accessed by ${ownerLabel}.` })
    const fromScoped = toolSecrets?.[key]?.trim()
    const fromEnv = strictToolSecrets
      ? undefined
      : fromScoped === undefined
        ? sourceEnv[key]?.trim()
        : undefined
    const value = fromScoped && fromScoped.length > 0
      ? fromScoped
      : fromEnv && fromEnv.length > 0
        ? fromEnv
        : undefined
    if (!value)
      return err({ _tag: 'Configuration', message: `${ownerLabel} requires secret "${key}" which is not configured.` })
    resolved[key] = value
  }
  return ok(resolved)
}

interface IsolatedWorkerHandle {
  child: ChildProcess
  send: (payload: Record<string, unknown>) => void
  onMessage: (listener: (msg: unknown) => void) => void
  getStderr: () => string
}

function spawnIsolatedWorker(
  workspaceDir: string,
  childEnv: Record<string, string>,
  options: { bwrapAvailable: boolean, extraReadOnlyBinds?: readonly string[] },
): IsolatedWorkerHandle {
  const nodeArgs = ['--experimental-strip-types', '--input-type=module', '-e', ISOLATED_MODULE_WORKER_SOURCE]
  const launched = buildReadOnlyBwrapCommand(
    process.execPath,
    nodeArgs,
    workspaceDir,
    options.bwrapAvailable,
    options.extraReadOnlyBinds ?? [],
  )

  // A script of the person finds the same programs as their check command. Our own programs keep the PATH of the machine.
  const path = childEnv.PATH === process.env.PATH ? checkCommandPath() : childEnv.PATH
  const child = spawn(
    launched.command,
    launched.args,
    {
      cwd: workspaceDir,
      env: { ...childEnv, ...(path === undefined ? {} : { PATH: path }) },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    },
  )

  child.stdin?.on('error', () => {
    // Ignore EPIPE when child exits before receiving a late RPC/finish line.
  })

  let stderrChunks = ''
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => {
    if (stderrChunks.length < CHILD_STDERR_CAP_BYTES)
      stderrChunks += chunk.slice(0, CHILD_STDERR_CAP_BYTES - stderrChunks.length)
  })

  let messageListener: ((msg: unknown) => void) | null = null
  let stdoutBuffer = ''
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => {
    stdoutBuffer += chunk
    let newlineIdx = stdoutBuffer.indexOf('\n')
    while (newlineIdx !== -1) {
      const line = stdoutBuffer.slice(0, newlineIdx)
      stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1)
      if (line.startsWith(WORKER_RPC_PREFIX) && messageListener) {
        const rawJson = line.slice(WORKER_RPC_PREFIX.length)
        let parsed: unknown
        try {
          parsed = JSON.parse(rawJson)
        }
        catch {
          parsed = undefined
        }
        if (parsed !== undefined)
          messageListener(parsed)
      }
      newlineIdx = stdoutBuffer.indexOf('\n')
    }
  })

  return {
    child,
    send: (payload: Record<string, unknown>) => {
      if (child.stdin && !child.stdin.destroyed && child.stdin.writable)
        child.stdin.write(`${JSON.stringify(payload)}\n`)
    },
    onMessage: (listener: (msg: unknown) => void) => {
      messageListener = listener
    },
    getStderr: () => stderrChunks.trim(),
  }
}

async function spawnAutomationProcess(request: AutomationProcessRequest): Promise<AutomationProcessOutput> {
  const output = await runBoundedProcess({
    command: request.command,
    args: request.args,
    cwd: request.cwd,
    env: request.env,
    maxOutputBytes: request.maxOutputBytes,
    signal: request.signal,
  })
  return {
    exitCode: output.exitCode,
    stdout: output.stdoutTruncated ? truncateOutput(output.stdout, request.maxOutputBytes) : output.stdout,
    stderr: output.stderrTruncated ? truncateOutput(output.stderr, request.maxOutputBytes) : output.stderr,
    stdoutTruncated: output.stdoutTruncated,
    stderrTruncated: output.stderrTruncated,
  }
}

function createAutomationGhClient(options: {
  repository: string
  workspaceDir: string
  sanitizedEnv: Record<string, string>
  githubToken: string | undefined
  signal: AbortSignal
  spawnProcess: AutomationProcessRunner
  getScrubOpts: () => ScrubberOptions
}): AutomationGhClient {
  const runGh = async (args: readonly string[], maxOutputBytes: number): Promise<AutomationProcessOutput> => {
    const validated = validateReadOnlyGhArgs(args)
    if (validated._tag === 'Err')
      throw new Error(validated.error.message)

    const token = options.githubToken?.trim()
    if (!token)
      throw new Error('GH_TOKEN is not available for automation gh commands.')

    const output = await options.spawnProcess({
      command: 'gh',
      args: validated.value,
      cwd: options.workspaceDir,
      env: {
        ...options.sanitizedEnv,
        GH_TOKEN: token,
        GH_REPO: options.repository,
        GH_PROMPT_DISABLED: '1',
        NO_COLOR: '1',
      },
      maxOutputBytes,
      signal: options.signal,
    })

    if (output.exitCode !== 0) {
      const detail = redactSecrets(output.stderr.trim() || output.stdout.trim() || `exit code ${output.exitCode}`, options.getScrubOpts())
      throw new Error(`gh ${validated.value[0]} failed: ${detail}`)
    }
    return output
  }

  return {
    async text(args: readonly string[]): Promise<string> {
      const output = await runGh(args, MAX_AUTOMATION_GH_OUTPUT_BYTES)
      const capped = output.stdout.length > MAX_AUTOMATION_GH_OUTPUT_BYTES
        ? truncateOutput(output.stdout, MAX_AUTOMATION_GH_OUTPUT_BYTES)
        : output.stdout
      return redactSecrets(capped, options.getScrubOpts())
    },
    async json<T = unknown>(args: readonly string[]): Promise<T> {
      const output = await runGh(args, MAX_AUTOMATION_GH_JSON_OUTPUT_BYTES)
      if (output.stdoutTruncated || Buffer.byteLength(output.stdout, 'utf8') > MAX_AUTOMATION_GH_JSON_OUTPUT_BYTES)
        throw new Error(`gh json output exceeded ${MAX_AUTOMATION_GH_JSON_OUTPUT_BYTES} byte limit.`)
      let parsed: unknown
      try {
        parsed = JSON.parse(output.stdout)
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(`Failed to parse gh JSON output: ${redactSecrets(message, options.getScrubOpts())}`)
      }
      return redactUnknownJson(parsed, options.getScrubOpts()) as T
    },
  }
}

async function runIsolatedRepoTool(options: {
  pinnedFile: PinnedRepoFile
  toolMeta: DiscoveredToolMeta
  input: JsonObject
  ctx: PulldToolContext
  spawnProcess?: AutomationProcessRunner
}): Promise<Result<string, TaskFailure>> {
  const { pinnedFile, toolMeta, input, ctx } = options
  const materialized = await materializeScriptForExecution(pinnedFile)
  if (materialized._tag === 'Err')
    return materialized

  const sourceEnv = ctx.env ?? process.env
  const declaredSecrets = ctx.secrets ?? {}
  const childEnv = buildSanitizedSubprocessEnv(sourceEnv, { ...declaredSecrets })
  const sanitizedExecEnv = sanitizeAutomationEnv(sourceEnv)
  const nonSecretCtxEnv = buildContextNonSecretEnv(sourceEnv, ctx.scriptEnv)
  const spawnProcess = options.spawnProcess ?? spawnAutomationProcess
  const useProxyFetch = ctx.fetch !== undefined && ctx.fetch !== globalThis.fetch
  const getScrubOpts = (): ScrubberOptions => (ctx.privateDetails && ctx.privateDetails.length > 0 ? { privateDetails: ctx.privateDetails } : {})

  const ghClient = createAutomationGhClient({
    repository: ctx.repository,
    workspaceDir: ctx.workspaceDir,
    sanitizedEnv: sanitizedExecEnv,
    githubToken: ctx.githubToken,
    signal: ctx.signal,
    spawnProcess,
    getScrubOpts,
  })

  const bwrapAvailable = ctx.bwrapAvailable !== undefined ? ctx.bwrapAvailable : await probeBwrapAvailable()
  const worker = spawnIsolatedWorker(ctx.workspaceDir, childEnv, {
    bwrapAvailable,
    extraReadOnlyBinds: [dirname(materialized.value.execPath)],
  })
  const { child, getStderr } = worker
  let killGraceTimer: ReturnType<typeof setTimeout> | undefined
  let settled = false

  const terminateChild = (): void => {
    killChildProcessGroup(child, 'SIGTERM')
    if (killGraceTimer === undefined) {
      killGraceTimer = setTimeout(() => {
        killChildProcessGroup(child, 'SIGKILL')
      }, CHILD_KILL_GRACE_MS)
      killGraceTimer.unref()
    }
  }

  const onAbort = (): void => {
    terminateChild()
  }

  if (ctx.signal.aborted) {
    terminateChild()
    await materialized.value.cleanup()
    return err({ _tag: 'Transient', message: `Tool "${toolMeta.name}" was aborted.` })
  }
  ctx.signal.addEventListener('abort', onAbort, { once: true })

  try {
    return await new Promise<Result<string, TaskFailure>>((resolvePromise) => {
      const finish = (result: Result<string, TaskFailure>): void => {
        if (settled)
          return
        settled = true
        if (killGraceTimer !== undefined) {
          clearTimeout(killGraceTimer)
          killGraceTimer = undefined
        }
        worker.send({ _ipc: 'finish' })
        terminateChild()
        resolvePromise(result)
      }

      const sendIpc = (payload: Record<string, unknown>): void => {
        if (!settled)
          worker.send(payload)
      }

      child.on('error', (error: Error) => {
        finish(err({ _tag: 'Permanent', message: `Tool "${toolMeta.name}" worker failed: ${redactSecrets(error.message, getScrubOpts())}` }))
      })

      child.on('exit', (code, signal) => {
        if (settled)
          return
        if (ctx.signal.aborted) {
          finish(err({ _tag: 'Transient', message: `Tool "${toolMeta.name}" was aborted.` }))
          return
        }
        const detail = getStderr() || `exited with code ${code ?? 'null'} (signal ${signal ?? 'none'})`
        finish(err({ _tag: 'Permanent', message: `Tool "${toolMeta.name}" failed: ${redactSecrets(detail, getScrubOpts())}` }))
      })

      worker.onMessage((rawMsg: unknown) => {
        if (!isPlainObject(rawMsg) || typeof rawMsg._ipc !== 'string')
          return

        const kind = rawMsg._ipc
        if (kind === 'ready') {
          sendIpc({ _ipc: 'load', scriptPath: materialized.value.execPath })
          return
        }

        if (kind === 'load-err') {
          const msg = typeof rawMsg.error === 'string' ? rawMsg.error : 'Failed to load tool module.'
          const tag = rawMsg.errorTag === 'Configuration' ? 'Configuration' : 'Permanent'
          finish(err({ _tag: tag, message: redactSecrets(msg, getScrubOpts()) }))
          return
        }

        if (kind === 'loaded') {
          sendIpc({
            _ipc: 'invoke-tool',
            toolName: toolMeta.name,
            source: toolMeta.source,
            input,
            ctx: {
              repository: ctx.repository,
              workspaceDir: ctx.workspaceDir,
              secrets: declaredSecrets,
              env: nonSecretCtxEnv,
              proxyFetch: useProxyFetch,
            },
          })
          return
        }

        if (kind === 'result') {
          if (rawMsg.ok === true) {
            const rawVal = rawMsg.isUndefined === true ? '' : rawMsg.value
            finish(normalizePulldToolRunReturn(rawVal, getScrubOpts()))
            return
          }
          const msg = typeof rawMsg.error === 'string' ? rawMsg.error : `Tool "${toolMeta.name}" failed.`
          const tag = rawMsg.errorTag === 'Configuration' ? 'Configuration' : 'Permanent'
          finish(err({ _tag: tag, message: redactSecrets(msg, getScrubOpts()) }))
          return
        }

        if (kind === 'exec' && typeof rawMsg.id === 'number') {
          const id = rawMsg.id
          const command = typeof rawMsg.command === 'string' ? rawMsg.command.trim() : ''
          const args = Array.isArray(rawMsg.args) ? rawMsg.args.map(String) : []
          if (!command) {
            sendIpc({ _ipc: 'rpc-res', id, ok: false, error: 'Tool exec command must be non-empty.' })
            return
          }
          const execCmd = spawnProcess === spawnAutomationProcess && bwrapAvailable
            ? buildReadOnlyBwrapCommand(command, args, ctx.workspaceDir, true)
            : { command, args }
          void spawnProcess({
            command: execCmd.command,
            args: execCmd.args,
            cwd: ctx.workspaceDir,
            env: { ...sanitizedExecEnv },
            maxOutputBytes: MAX_AUTOMATION_EXEC_OUTPUT_BYTES,
            signal: ctx.signal,
          }).then(
            (out) => {
              sendIpc({
                _ipc: 'rpc-res',
                id,
                ok: true,
                value: {
                  exitCode: out.exitCode,
                  stdout: redactSecrets(out.stdout, getScrubOpts()),
                  stderr: redactSecrets(out.stderr, getScrubOpts()),
                },
              })
            },
            (error: unknown) => {
              const message = error instanceof Error ? error.message : String(error)
              sendIpc({ _ipc: 'rpc-res', id, ok: false, error: redactSecrets(message, getScrubOpts()) })
            },
          )
          return
        }

        if ((kind === 'gh-text' || kind === 'gh-json') && typeof rawMsg.id === 'number') {
          const id = rawMsg.id
          const args = Array.isArray(rawMsg.args) ? rawMsg.args.map(String) : []
          const promise = kind === 'gh-text' ? ghClient.text(args) : ghClient.json(args)
          void promise.then(
            value => sendIpc({ _ipc: 'rpc-res', id, ok: true, value }),
            (error: unknown) => {
              const message = error instanceof Error ? error.message : String(error)
              sendIpc({ _ipc: 'rpc-res', id, ok: false, error: redactSecrets(message, getScrubOpts()) })
            },
          )
          return
        }

        if (kind === 'fetch' && typeof rawMsg.id === 'number' && useProxyFetch && ctx.fetch) {
          const id = rawMsg.id
          const url = typeof rawMsg.url === 'string' ? rawMsg.url : ''
          const method = typeof rawMsg.method === 'string' ? rawMsg.method : 'GET'
          const headers = isPlainObject(rawMsg.headers)
            ? Object.fromEntries(Object.entries(rawMsg.headers).map(([k, v]) => [k, String(v)]))
            : undefined
          const body = typeof rawMsg.body === 'string' ? rawMsg.body : undefined
          void ctx.fetch(url, {
            method,
            ...(headers ? { headers } : {}),
            ...(body !== undefined ? { body } : {}),
            signal: ctx.signal,
          }).then(async (res) => {
            const bodyText = NULL_BODY_FETCH_STATUSES.has(res.status) ? null : await res.text()
            const resHeaders: Record<string, string> = {}
            res.headers.forEach((v, k) => {
              resHeaders[k] = v
            })
            sendIpc({
              _ipc: 'rpc-res',
              id,
              ok: true,
              value: {
                status: res.status,
                statusText: res.statusText,
                headers: resHeaders,
                bodyText,
              },
            })
          }).catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error)
            sendIpc({ _ipc: 'rpc-res', id, ok: false, error: redactSecrets(message, getScrubOpts()) })
          })
        }
      })
    })
  }
  finally {
    ctx.signal.removeEventListener('abort', onAbort)
    await materialized.value.cleanup()
  }
}

function buildIsolatedPulldTools(
  pinnedFile: PinnedRepoFile,
  toolMetas: readonly DiscoveredToolMeta[],
  spawnProcess?: AutomationProcessRunner,
): AnyPulldTool[] {
  return toolMetas.map(meta => definePulldTool<JsonObject>({
    name: meta.name,
    description: meta.description,
    access: 'read',
    ...(meta.args !== undefined ? { args: meta.args } : {}),
    ...(meta.secrets !== undefined ? { secrets: meta.secrets } : {}),
    ...(meta.timeoutMs !== undefined ? { timeoutMs: meta.timeoutMs } : {}),
    requiresWorkspaceLock: meta.requiresWorkspaceLock ?? false,
    run: async (input, ctx) => runIsolatedRepoTool({
      pinnedFile,
      toolMeta: meta,
      input,
      ctx,
      ...(spawnProcess ? { spawnProcess } : {}),
    }),
  }))
}

/**
 * Inspects a standalone repo tool module (`.pulld/tools/*.ts`) or automation script in an isolated
 * child process with zero secrets in `process.env`, returning isolated `AnyPulldTool` wrappers.
 */
export async function loadRepoToolModule(
  options: LoadRepoToolModuleOptions,
): Promise<Result<LoadedRepoToolModule, TaskFailure>> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000)
    return err({ _tag: 'Configuration', message: 'Tool module inspection timeoutMs must be between 1 and 600000.' })

  const pinnedFile = await readRepoFilePinnedToBaseRef(
    options.workspaceDir,
    options.scriptPath,
    options.baseRef,
    {
      allowedExtensions: ALLOWED_SCRIPT_EXTENSIONS,
      label: 'Tool module',
    },
  )
  if (pinnedFile._tag === 'Err')
    return pinnedFile

  const workspaceReal = await realpath(options.workspaceDir).then(
    value => ok(value),
    (error: unknown) => err<TaskFailure>({
      _tag: 'Configuration',
      message: `Failed to resolve workspace directory: ${error instanceof Error ? error.message : String(error)}`,
    }),
  )
  if (workspaceReal._tag === 'Err')
    return workspaceReal

  const materialized = await materializeScriptForExecution(pinnedFile.value)
  if (materialized._tag === 'Err')
    return materialized

  const controller = new AbortController()
  let timedOut = false
  let externallyAborted = false
  const onExternalAbort = (): void => {
    externallyAborted = true
    controller.abort(options.signal?.reason)
  }
  if (options.signal) {
    if (options.signal.aborted) {
      await materialized.value.cleanup()
      return err({ _tag: 'Transient', message: 'Tool module inspection was aborted.' })
    }
    options.signal.addEventListener('abort', onExternalAbort, { once: true })
  }

  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(createAbortError(`Tool module inspection timed out after ${timeoutMs}ms.`))
  }, timeoutMs)

  const childEnv = buildSanitizedSubprocessEnv(options.env ?? process.env)
  const bwrapAvailable = options.bwrapAvailable !== undefined ? options.bwrapAvailable : await probeBwrapAvailable()
  const worker = spawnIsolatedWorker(workspaceReal.value, childEnv, {
    bwrapAvailable,
    extraReadOnlyBinds: [dirname(materialized.value.execPath)],
  })
  const { child, getStderr } = worker
  let killGraceTimer: ReturnType<typeof setTimeout> | undefined
  let settled = false

  const terminateChild = (): void => {
    killChildProcessGroup(child, 'SIGTERM')
    if (killGraceTimer === undefined) {
      killGraceTimer = setTimeout(() => {
        killChildProcessGroup(child, 'SIGKILL')
      }, CHILD_KILL_GRACE_MS)
      killGraceTimer.unref()
    }
  }

  const onControllerAbort = (): void => {
    terminateChild()
  }
  controller.signal.addEventListener('abort', onControllerAbort, { once: true })

  try {
    return await new Promise<Result<LoadedRepoToolModule, TaskFailure>>((resolvePromise) => {
      const finish = (result: Result<LoadedRepoToolModule, TaskFailure>): void => {
        if (settled)
          return
        settled = true
        if (killGraceTimer !== undefined) {
          clearTimeout(killGraceTimer)
          killGraceTimer = undefined
        }
        worker.send({ _ipc: 'finish' })
        terminateChild()
        resolvePromise(result)
      }

      child.on('error', (error: Error) => {
        finish(err({ _tag: 'Permanent', message: `Failed to inspect tool module "${options.scriptPath}": ${redactSecrets(error.message)}` }))
      })

      child.on('exit', (code, signal) => {
        if (settled)
          return
        if (timedOut) {
          finish(err({ _tag: 'Transient', message: `Tool module "${options.scriptPath}" timed out after ${timeoutMs}ms.` }))
          return
        }
        if (externallyAborted || controller.signal.aborted) {
          finish(err({ _tag: 'Transient', message: 'Tool module inspection was aborted.' }))
          return
        }
        const detail = getStderr() || `exited with code ${code ?? 'null'} (signal ${signal ?? 'none'})`
        finish(err({ _tag: 'Permanent', message: `Failed to inspect tool module "${options.scriptPath}": ${redactSecrets(detail)}` }))
      })

      worker.onMessage((rawMsg: unknown) => {
        if (!isPlainObject(rawMsg) || typeof rawMsg._ipc !== 'string')
          return

        if (rawMsg._ipc === 'ready') {
          if (!settled)
            worker.send({ _ipc: 'load', scriptPath: materialized.value.execPath })
          return
        }

        if (rawMsg._ipc === 'load-err') {
          const msg = typeof rawMsg.error === 'string' ? rawMsg.error : 'Failed to load tool module.'
          const tag = rawMsg.errorTag === 'Configuration' ? 'Configuration' : 'Permanent'
          finish(err({ _tag: tag, message: redactSecrets(msg) }))
          return
        }

        if (rawMsg._ipc === 'loaded') {
          const secretsRes = validateDeclaredSecretsList(rawMsg.declaredSecrets, `tool module "${options.scriptPath}"`)
          if (secretsRes._tag === 'Err') {
            finish(secretsRes)
            return
          }
          const toolsRes = validateDiscoveredToolMetas(rawMsg.tools, secretsRes.value, options.scriptPath)
          if (toolsRes._tag === 'Err') {
            finish(toolsRes)
            return
          }
          if (toolsRes.value.length === 0) {
            finish(err({
              _tag: 'Configuration',
              message: `Tool module "${options.scriptPath}" must export a default tool object or a named "tools" map.`,
            }))
            return
          }
          const tools = buildIsolatedPulldTools(pinnedFile.value, toolsRes.value)
          finish(ok({ tools, secrets: secretsRes.value }))
        }
      })
    })
  }
  finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onExternalAbort)
    controller.signal.removeEventListener('abort', onControllerAbort)
    await materialized.value.cleanup()
  }
}

/**
 * Loads and runs a repository-local codemode automation module in an isolated Node child process
 * with strict env allowlisting, optional baseRef pinning, and co-located tool discovery.
 */
export async function runAutomationModule(
  options: RunAutomationScriptOptions,
): Promise<Result<AutomationModuleResult, TaskFailure>> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_AUTOMATION_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000)
    return err({ _tag: 'Configuration', message: 'Automation timeoutMs must be between 1 and 600000.' })

  const pinnedFile = await readRepoFilePinnedToBaseRef(
    options.workspaceDir,
    options.scriptPath,
    options.baseRef,
    {
      allowedExtensions: ALLOWED_SCRIPT_EXTENSIONS,
      label: 'Automation script',
    },
  )
  if (pinnedFile._tag === 'Err')
    return pinnedFile

  const workspaceReal = await realpath(options.workspaceDir).then(
    value => ok(value),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      return err<TaskFailure>({ _tag: 'Configuration', message: `Failed to resolve workspace directory: ${message}` })
    },
  )
  if (workspaceReal._tag === 'Err')
    return workspaceReal

  const materialized = await materializeScriptForExecution(pinnedFile.value)
  if (materialized._tag === 'Err')
    return materialized

  const controller = new AbortController()
  let timedOut = false
  let externallyAborted = false

  const onExternalAbort = (): void => {
    externallyAborted = true
    controller.abort(options.signal?.reason)
  }

  if (options.signal) {
    if (options.signal.aborted) {
      await materialized.value.cleanup()
      return err({ _tag: 'Transient', message: 'Automation script was aborted before execution.' })
    }
    options.signal.addEventListener('abort', onExternalAbort, { once: true })
  }

  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(createAbortError(`Automation script timed out after ${timeoutMs}ms.`))
  }, timeoutMs)

  const sourceEnv = options.env ?? process.env
  const sanitizedEnv = sanitizeAutomationEnv(sourceEnv)
  const nonSecretCtxEnv = buildContextNonSecretEnv(sourceEnv, options.scriptEnv)
  const githubToken = options.githubToken ?? sourceEnv.GH_TOKEN ?? sourceEnv.GITHUB_TOKEN
  const spawnProcess = options.spawnProcess ?? spawnAutomationProcess
  const log = options.log ?? (() => {})
  const useProxyFetch = options.fetch !== undefined && options.fetch !== globalThis.fetch

  const privateDetails: string[] = []
  const addPrivateDetail = (value: string | undefined): void => {
    const trimmed = value?.trim()
    if (trimmed && trimmed.length >= 4 && !privateDetails.includes(trimmed))
      privateDetails.push(trimmed)
  }
  for (const detail of options.privateDetails ?? [])
    addPrivateDetail(detail)
  addPrivateDetail(githubToken)
  if (options.toolSecrets) {
    for (const secretVal of Object.values(options.toolSecrets))
      addPrivateDetail(secretVal)
  }
  const getScrubOpts = (): ScrubberOptions => (privateDetails.length > 0 ? { privateDetails } : {})

  const ghClient = createAutomationGhClient({
    repository: options.repository,
    workspaceDir: workspaceReal.value,
    sanitizedEnv,
    githubToken,
    signal: controller.signal,
    spawnProcess,
    getScrubOpts,
  })

  // Phase 1 child process boots with strictly allowlisted baseline env and ZERO secrets,
  // wrapped in a read-only bubblewrap sandbox when available.
  const childEnv = buildSanitizedSubprocessEnv(sourceEnv)
  const bwrapAvailable = options.bwrapAvailable !== undefined ? options.bwrapAvailable : await probeBwrapAvailable()
  const worker = spawnIsolatedWorker(workspaceReal.value, childEnv, {
    bwrapAvailable,
    extraReadOnlyBinds: [dirname(materialized.value.execPath)],
  })
  const { child, getStderr } = worker
  let killGraceTimer: ReturnType<typeof setTimeout> | undefined
  let settled = false
  let discoveredTools: AnyPulldTool[] = []
  let declaredSecrets: string[] = []

  const terminateChild = (): void => {
    killChildProcessGroup(child, 'SIGTERM')
    if (killGraceTimer === undefined) {
      killGraceTimer = setTimeout(() => {
        killChildProcessGroup(child, 'SIGKILL')
      }, CHILD_KILL_GRACE_MS)
      killGraceTimer.unref()
    }
  }

  const onControllerAbort = (): void => {
    terminateChild()
  }
  controller.signal.addEventListener('abort', onControllerAbort, { once: true })

  try {
    return await new Promise<Result<AutomationModuleResult, TaskFailure>>((resolvePromise) => {
      const finish = (result: Result<AutomationModuleResult, TaskFailure>): void => {
        if (settled)
          return
        settled = true
        if (killGraceTimer !== undefined) {
          clearTimeout(killGraceTimer)
          killGraceTimer = undefined
        }
        worker.send({ _ipc: 'finish' })
        terminateChild()
        resolvePromise(result)
      }

      const sendIpc = (payload: Record<string, unknown>): void => {
        if (!settled)
          worker.send(payload)
      }

      child.on('error', (error: Error) => {
        finish(err({ _tag: 'Permanent', message: `Automation script failed: ${redactSecrets(error.message, getScrubOpts())}` }))
      })

      child.on('exit', (code, signal) => {
        if (settled)
          return
        if (timedOut) {
          finish(err({ _tag: 'Transient', message: `Automation script timed out after ${timeoutMs}ms.` }))
          return
        }
        if (externallyAborted || controller.signal.aborted) {
          finish(err({ _tag: 'Transient', message: 'Automation script was aborted.' }))
          return
        }
        const detail = getStderr() || `exited with code ${code ?? 'null'} (signal ${signal ?? 'none'})`
        finish(err({ _tag: 'Permanent', message: `Automation script failed: ${redactSecrets(detail, getScrubOpts())}` }))
      })

      worker.onMessage((rawMsg: unknown) => {
        if (!isPlainObject(rawMsg) || typeof rawMsg._ipc !== 'string')
          return

        const kind = rawMsg._ipc
        if (kind === 'ready') {
          sendIpc({ _ipc: 'load', scriptPath: materialized.value.execPath })
          return
        }

        if (kind === 'log') {
          if (typeof rawMsg.message === 'string')
            log(redactSecrets(rawMsg.message, getScrubOpts()))
          return
        }

        if (kind === 'load-err') {
          const msg = typeof rawMsg.error === 'string' ? rawMsg.error : 'Failed to load automation script.'
          const tag = rawMsg.errorTag === 'Configuration' ? 'Configuration' : 'Permanent'
          finish(err({ _tag: tag, message: `Automation script failed: ${redactSecrets(msg, getScrubOpts())}` }))
          return
        }

        if (kind === 'loaded') {
          if (rawMsg.hasHandler !== true) {
            finish(err({
              _tag: 'Configuration',
              message: `Automation script "${options.scriptPath}" must export a default function or named run() function.`,
            }))
            return
          }

          const secretsRes = validateDeclaredSecretsList(rawMsg.declaredSecrets, `automation script "${options.scriptPath}"`)
          if (secretsRes._tag === 'Err') {
            finish(secretsRes)
            return
          }
          declaredSecrets = secretsRes.value

          const toolsRes = validateDiscoveredToolMetas(rawMsg.tools, declaredSecrets, options.scriptPath)
          if (toolsRes._tag === 'Err') {
            finish(toolsRes)
            return
          }
          discoveredTools = buildIsolatedPulldTools(pinnedFile.value, toolsRes.value, options.spawnProcess)

          const resolvedSecretsRes = resolveScopedSecrets(
            declaredSecrets,
            options.toolSecrets,
            sourceEnv,
            `Automation script "${options.scriptPath}"`,
            options.strictToolSecrets === true,
          )
          if (resolvedSecretsRes._tag === 'Err') {
            finish(resolvedSecretsRes)
            return
          }
          for (const secretVal of Object.values(resolvedSecretsRes.value))
            addPrivateDetail(secretVal)

          sendIpc({
            _ipc: 'invoke-automation',
            ctx: {
              repository: options.repository,
              headSha: options.headSha,
              workspaceDir: workspaceReal.value,
              ...(options.stateKey !== undefined ? { stateKey: options.stateKey } : {}),
              ...(options.allowedTools !== undefined ? { allowedTools: [...options.allowedTools] } : {}),
              ...(options.trustOptions !== undefined ? { trustOptions: { ...options.trustOptions } } : {}),
              stateIssue: options.stateIssue ?? null,
              secrets: resolvedSecretsRes.value,
              env: nonSecretCtxEnv,
              proxyFetch: useProxyFetch,
            },
          })
          return
        }

        if (kind === 'result') {
          if (rawMsg.ok !== true) {
            const msg = typeof rawMsg.error === 'string' ? rawMsg.error : 'Automation script failed.'
            const tag = rawMsg.errorTag === 'Configuration' ? 'Configuration' : 'Permanent'
            finish(err({ _tag: tag, message: `Automation script failed: ${redactSecrets(msg, getScrubOpts())}` }))
            return
          }

          const rawDecision = rawMsg.isUndefined === true ? undefined : rawMsg.value
          const parsedDecision = parseAutomationReturn(rawDecision, getScrubOpts())
          if (parsedDecision._tag === 'Err') {
            finish(parsedDecision)
            return
          }
          finish(ok({
            decision: parsedDecision.value,
            tools: discoveredTools,
            secrets: declaredSecrets,
          }))
          return
        }

        if (kind === 'exec' && typeof rawMsg.id === 'number') {
          const id = rawMsg.id
          const trimmedCommand = typeof rawMsg.command === 'string' ? rawMsg.command.trim() : ''
          const args = Array.isArray(rawMsg.args) ? rawMsg.args.map(String) : []
          if (trimmedCommand.length === 0) {
            sendIpc({ _ipc: 'rpc-res', id, ok: false, error: 'Automation exec command must be non-empty.' })
            return
          }
          const execCmd = spawnProcess === spawnAutomationProcess && bwrapAvailable
            ? buildReadOnlyBwrapCommand(trimmedCommand, args, workspaceReal.value, true)
            : { command: trimmedCommand, args }
          void spawnProcess({
            command: execCmd.command,
            args: execCmd.args,
            cwd: workspaceReal.value,
            env: { ...sanitizedEnv },
            maxOutputBytes: MAX_AUTOMATION_EXEC_OUTPUT_BYTES,
            signal: controller.signal,
          }).then(
            (output) => {
              sendIpc({
                _ipc: 'rpc-res',
                id,
                ok: true,
                value: {
                  exitCode: output.exitCode,
                  stdout: redactSecrets(output.stdout, getScrubOpts()),
                  stderr: redactSecrets(output.stderr, getScrubOpts()),
                },
              })
            },
            (error: unknown) => {
              const message = error instanceof Error ? error.message : String(error)
              sendIpc({ _ipc: 'rpc-res', id, ok: false, error: redactSecrets(message, getScrubOpts()) })
            },
          )
          return
        }

        if ((kind === 'gh-text' || kind === 'gh-json') && typeof rawMsg.id === 'number') {
          const id = rawMsg.id
          const args = Array.isArray(rawMsg.args) ? rawMsg.args.map(String) : []
          const promise = kind === 'gh-text' ? ghClient.text(args) : ghClient.json(args)
          void promise.then(
            value => sendIpc({ _ipc: 'rpc-res', id, ok: true, value }),
            (error: unknown) => {
              const message = error instanceof Error ? error.message : String(error)
              sendIpc({ _ipc: 'rpc-res', id, ok: false, error: redactSecrets(message, getScrubOpts()) })
            },
          )
          return
        }

        if (kind === 'fetch' && typeof rawMsg.id === 'number' && useProxyFetch && options.fetch) {
          const id = rawMsg.id
          const url = typeof rawMsg.url === 'string' ? rawMsg.url : ''
          const method = typeof rawMsg.method === 'string' ? rawMsg.method : 'GET'
          const headers = isPlainObject(rawMsg.headers)
            ? Object.fromEntries(Object.entries(rawMsg.headers).map(([k, v]) => [k, String(v)]))
            : undefined
          const body = typeof rawMsg.body === 'string' ? rawMsg.body : undefined
          void options.fetch(url, {
            method,
            ...(headers ? { headers } : {}),
            ...(body !== undefined ? { body } : {}),
            signal: controller.signal,
          }).then(async (res) => {
            const bodyText = NULL_BODY_FETCH_STATUSES.has(res.status) ? null : await res.text()
            const resHeaders: Record<string, string> = {}
            res.headers.forEach((v, k) => {
              resHeaders[k] = v
            })
            sendIpc({
              _ipc: 'rpc-res',
              id,
              ok: true,
              value: {
                status: res.status,
                statusText: res.statusText,
                headers: resHeaders,
                bodyText,
              },
            })
          }).catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error)
            sendIpc({ _ipc: 'rpc-res', id, ok: false, error: redactSecrets(message, getScrubOpts()) })
          })
        }
      })
    })
  }
  finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onExternalAbort)
    controller.signal.removeEventListener('abort', onControllerAbort)
    await materialized.value.cleanup()
  }
}

function buildBuiltinPulldTools(
  routineName: string,
  toolsMap: Readonly<Record<string, BuiltinAutomationToolDefinition>> | undefined,
  moduleSecrets: readonly string[],
  spawnProcess?: AutomationProcessRunner,
): Result<AnyPulldTool[], TaskFailure> {
  if (!toolsMap)
    return ok([])

  const rawTools = Object.entries(toolsMap).map(([name, def]) => ({
    name,
    description: def.description,
    ...(def.access !== undefined ? { access: def.access } : {}),
    ...(def.args !== undefined ? { args: def.args } : {}),
    ...(def.secrets !== undefined ? { secrets: def.secrets } : {}),
    ...(def.timeoutMs !== undefined ? { timeoutMs: def.timeoutMs } : {}),
    ...(def.requiresWorkspaceLock !== undefined ? { requiresWorkspaceLock: def.requiresWorkspaceLock } : {}),
    hasRun: typeof def.run === 'function',
    source: 'named' as const,
  }))

  const validated = validateDiscoveredToolMetas(rawTools, moduleSecrets, `builtin:${routineName}`)
  if (validated._tag === 'Err')
    return validated

  const effectiveSpawn = spawnProcess ?? spawnAutomationProcess
  const out = validated.value.map((meta) => {
    const def = toolsMap[meta.name]!
    return definePulldTool<JsonObject>({
      name: meta.name,
      description: meta.description,
      access: 'read',
      ...(meta.args !== undefined ? { args: meta.args } : {}),
      ...(meta.secrets !== undefined ? { secrets: meta.secrets } : {}),
      ...(meta.timeoutMs !== undefined ? { timeoutMs: meta.timeoutMs } : {}),
      requiresWorkspaceLock: meta.requiresWorkspaceLock ?? false,
      run: async (input, ctx) => {
        const sourceEnv = ctx.env ?? process.env
        const sanitizedExecEnv = sanitizeAutomationEnv(sourceEnv)
        const nonSecretCtxEnv = buildContextNonSecretEnv(sourceEnv, ctx.scriptEnv)
        const getScrubOpts = (): ScrubberOptions => (ctx.privateDetails && ctx.privateDetails.length > 0 ? { privateDetails: ctx.privateDetails } : {})
        const bwrapAvailable = ctx.bwrapAvailable !== undefined ? ctx.bwrapAvailable : await probeBwrapAvailable()
        const ghClient = createAutomationGhClient({
          repository: ctx.repository,
          workspaceDir: ctx.workspaceDir,
          sanitizedEnv: sanitizedExecEnv,
          githubToken: ctx.githubToken,
          signal: ctx.signal,
          spawnProcess: effectiveSpawn,
          getScrubOpts,
        })
        const execFn = async (command: string, args: readonly string[] = []): Promise<AutomationExecResult> => {
          const trimmedCommand = command.trim()
          if (trimmedCommand.length === 0)
            throw new Error('Tool exec command must be non-empty.')
          const execCmd = effectiveSpawn === spawnAutomationProcess && bwrapAvailable
            ? buildReadOnlyBwrapCommand(trimmedCommand, args, ctx.workspaceDir, true)
            : { command: trimmedCommand, args }
          const outRes = await effectiveSpawn({
            command: execCmd.command,
            args: execCmd.args,
            cwd: ctx.workspaceDir,
            env: { ...sanitizedExecEnv },
            maxOutputBytes: MAX_AUTOMATION_EXEC_OUTPUT_BYTES,
            signal: ctx.signal,
          })
          return {
            exitCode: outRes.exitCode,
            stdout: redactSecrets(outRes.stdout, getScrubOpts()),
            stderr: redactSecrets(outRes.stderr, getScrubOpts()),
          }
        }
        const runtimeCtx = Object.freeze({
          repository: ctx.repository,
          workspaceDir: ctx.workspaceDir,
          secrets: Object.freeze({ ...(ctx.secrets ?? {}) }),
          env: Object.freeze({ ...nonSecretCtxEnv }),
          fetch: ctx.fetch ?? globalThis.fetch,
          exec: execFn,
          gh: ghClient,
          log: () => {},
          signal: ctx.signal,
        })
        try {
          const raw = await def.run(input, runtimeCtx)
          return normalizePulldToolRunReturn(raw === undefined ? '' : raw, getScrubOpts())
        }
        catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error)
          return err({ _tag: 'Permanent', message: redactSecrets(message, getScrubOpts()) })
        }
      },
    })
  })

  return ok(out)
}

/**
 * Executes a bundled built-in Pulld automation routine through the trusted automation contract:
 * scoped secrets, non-secret `ctx.env`, brokered read-only tools, read-only `gh`/`exec`,
 * secret scrubbing, and zero-token Skip / UpsertStateIssue / CloseStateIssue exits.
 */
export async function runBuiltinAutomationModule(
  options: RunBuiltinAutomationOptions,
): Promise<Result<AutomationModuleResult, TaskFailure>> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_AUTOMATION_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000)
    return err({ _tag: 'Configuration', message: 'Automation timeoutMs must be between 1 and 600000.' })

  const mod = options.module ?? resolveBuiltinAutomation(options.routine)
  if (!mod)
    return err({ _tag: 'Configuration', message: `Unknown built-in automation routine: "${options.routine}".` })

  const workspaceReal = await realpath(options.workspaceDir).then(
    value => ok(value),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      return err<TaskFailure>({ _tag: 'Configuration', message: `Failed to resolve workspace directory: ${message}` })
    },
  )
  if (workspaceReal._tag === 'Err')
    return workspaceReal

  const secretsRes = validateDeclaredSecretsList(mod.secrets, `built-in routine "${mod.name}"`)
  if (secretsRes._tag === 'Err')
    return secretsRes
  const declaredSecrets = secretsRes.value

  const toolsRes = buildBuiltinPulldTools(mod.name, mod.tools, declaredSecrets, options.spawnProcess)
  if (toolsRes._tag === 'Err')
    return toolsRes
  const discoveredTools = toolsRes.value

  const sourceEnv = options.env ?? process.env
  const resolvedSecretsRes = resolveScopedSecrets(
    declaredSecrets,
    options.toolSecrets,
    sourceEnv,
    `Built-in routine "${mod.name}"`,
    options.strictToolSecrets === true,
  )
  if (resolvedSecretsRes._tag === 'Err')
    return resolvedSecretsRes

  const controller = new AbortController()
  let timedOut = false
  let externallyAborted = false

  const onExternalAbort = (): void => {
    externallyAborted = true
    controller.abort(options.signal?.reason)
  }

  if (options.signal) {
    if (options.signal.aborted)
      return err({ _tag: 'Transient', message: `Built-in routine "${mod.name}" was aborted before execution.` })
    options.signal.addEventListener('abort', onExternalAbort, { once: true })
  }

  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(createAbortError(`Built-in routine "${mod.name}" timed out after ${timeoutMs}ms.`))
  }, timeoutMs)

  const sanitizedEnv = sanitizeAutomationEnv(sourceEnv)
  const nonSecretCtxEnv = buildContextNonSecretEnv(sourceEnv, options.scriptEnv)
  const githubToken = options.githubToken ?? sourceEnv.GH_TOKEN ?? sourceEnv.GITHUB_TOKEN
  const spawnProcess = options.spawnProcess ?? spawnAutomationProcess
  const log = options.log ?? (() => {})
  const bwrapAvailable = options.bwrapAvailable !== undefined ? options.bwrapAvailable : await probeBwrapAvailable()

  const privateDetails: string[] = []
  const addPrivateDetail = (value: string | undefined): void => {
    const trimmed = value?.trim()
    if (trimmed && trimmed.length >= 4 && !privateDetails.includes(trimmed))
      privateDetails.push(trimmed)
  }
  for (const detail of options.privateDetails ?? [])
    addPrivateDetail(detail)
  addPrivateDetail(githubToken)
  if (options.toolSecrets) {
    for (const secretVal of Object.values(options.toolSecrets))
      addPrivateDetail(secretVal)
  }
  for (const secretVal of Object.values(resolvedSecretsRes.value))
    addPrivateDetail(secretVal)
  const getScrubOpts = (): ScrubberOptions => (privateDetails.length > 0 ? { privateDetails } : {})

  const ghClient = createAutomationGhClient({
    repository: options.repository,
    workspaceDir: workspaceReal.value,
    sanitizedEnv,
    githubToken,
    signal: controller.signal,
    spawnProcess,
    getScrubOpts,
  })

  const baseFetch = options.fetch ?? globalThis.fetch
  const boundFetch: typeof globalThis.fetch = (input, init) => {
    const mergedSignal = init?.signal
      ? AbortSignal.any([controller.signal, init.signal])
      : controller.signal
    return baseFetch(input, { ...init, signal: mergedSignal })
  }

  const execFn = async (command: string, args: readonly string[] = []): Promise<AutomationExecResult> => {
    const trimmedCommand = command.trim()
    if (trimmedCommand.length === 0)
      throw new Error('Automation exec command must be non-empty.')
    const execCmd = spawnProcess === spawnAutomationProcess && bwrapAvailable
      ? buildReadOnlyBwrapCommand(trimmedCommand, args, workspaceReal.value, true)
      : { command: trimmedCommand, args }
    const output = await spawnProcess({
      command: execCmd.command,
      args: execCmd.args,
      cwd: workspaceReal.value,
      env: { ...sanitizedEnv },
      maxOutputBytes: MAX_AUTOMATION_EXEC_OUTPUT_BYTES,
      signal: controller.signal,
    })
    return {
      exitCode: output.exitCode,
      stdout: redactSecrets(output.stdout, getScrubOpts()),
      stderr: redactSecrets(output.stderr, getScrubOpts()),
    }
  }

  const ctx: AutomationContext = Object.freeze({
    repository: options.repository,
    headSha: options.headSha,
    workspaceDir: workspaceReal.value,
    ...(options.stateKey !== undefined ? { stateKey: options.stateKey } : {}),
    ...(options.allowedTools !== undefined ? { allowedTools: Object.freeze([...options.allowedTools]) } : {}),
    ...(options.trustOptions !== undefined ? { trustOptions: Object.freeze({ ...options.trustOptions }) } : {}),
    stateIssue: options.stateIssue ?? null,
    secrets: Object.freeze({ ...resolvedSecretsRes.value }),
    env: Object.freeze({ ...nonSecretCtxEnv }),
    fetch: boundFetch,
    exec: execFn,
    gh: ghClient,
    log: (message: string) => {
      log(redactSecrets(String(message), getScrubOpts()))
    },
  })

  const abortPromise = new Promise<Result<AutomationScriptReturn, TaskFailure>>((resolveAbort) => {
    controller.signal.addEventListener('abort', () => {
      resolveAbort(err({
        _tag: 'Transient',
        message: timedOut
          ? `Built-in routine "${mod.name}" timed out after ${timeoutMs}ms.`
          : `Built-in routine "${mod.name}" was aborted.`,
      }))
    }, { once: true })
  })

  try {
    const runPromise = Promise.resolve()
      .then(() => mod.default(ctx))
      .then(raw => ok(raw), (error: unknown): Result<AutomationScriptReturn, TaskFailure> => {
        const message = error instanceof Error ? error.message : String(error)
        return err({ _tag: 'Permanent', message: `Built-in routine "${mod.name}" failed: ${redactSecrets(message, getScrubOpts())}` })
      })

    const outcome = await Promise.race([runPromise, abortPromise])
    if (timedOut)
      return err({ _tag: 'Transient', message: `Built-in routine "${mod.name}" timed out after ${timeoutMs}ms.` })
    if (externallyAborted)
      return err({ _tag: 'Transient', message: `Built-in routine "${mod.name}" was aborted.` })
    if (outcome._tag === 'Err')
      return outcome

    const parsedDecision = parseAutomationReturn(outcome.value, getScrubOpts())
    if (parsedDecision._tag === 'Err')
      return parsedDecision

    return ok({
      decision: parsedDecision.value,
      tools: discoveredTools,
      secrets: declaredSecrets,
    })
  }
  finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onExternalAbort)
  }
}

/**
 * Loads and runs a repository-local codemode automation script in an isolated child process
 * with sanitized subprocess helpers and a timeout guard, returning a typed AutomationDecision.
 */
export async function runAutomationScript(
  options: RunAutomationScriptOptions,
): Promise<Result<AutomationDecision, TaskFailure>> {
  const res = await runAutomationModule(options)
  if (res._tag === 'Err')
    return res
  return ok(res.value.decision)
}

function isActionableCiFailedRun(run: unknown): boolean {
  if (!isPlainObject(run))
    return false
  if (run.conclusion === 'startup_failure')
    return false
  if (typeof run.jobsCount === 'number' && run.jobsCount <= 0)
    return false
  if (run.actionable === false || run.superseded === true || run.stale === true)
    return false
  return true
}

/**
 * Pure zero-token gate for built-in scheduled routines.
 * Returns a Skip or CloseStateIssue decision when no agent turn is needed, or null to proceed.
 */
export function evaluateBuiltInRoutineGate(input: BuiltInRoutineGateInput): AutomationDecision | null {
  const routine = input.routine.trim().toLowerCase()

  if (routine === 'ci-review') {
    if (input.failedRuns === undefined)
      return null
    if (input.failedRuns.length === 0) {
      if (input.hasOpenStateIssue) {
        return {
          _tag: 'CloseStateIssue',
          title: 'CI review: all checks green',
          body: 'No recent failed workflow runs remain.',
        }
      }
      return {
        _tag: 'Skip',
        reason: 'No failed workflow runs.',
      }
    }
    const actionableRuns = input.failedRuns.filter(isActionableCiFailedRun)
    if (actionableRuns.length === 0) {
      if (input.hasOpenStateIssue) {
        return {
          _tag: 'CloseStateIssue',
          title: 'CI review: all checks green',
          body: 'No recent failed workflow runs remain.',
        }
      }
      return {
        _tag: 'Skip',
        reason: 'No actionable failed workflow runs.',
      }
    }
    return null
  }

  if (routine === 'stale-prs') {
    if (input.openPullRequests === undefined)
      return null
    if (input.openPullRequests.length === 0) {
      if (input.hasOpenStateIssue) {
        return {
          _tag: 'CloseStateIssue',
          title: 'Stale PRs: queue clear',
          body: 'No open pull requests remain.',
        }
      }
      return {
        _tag: 'Skip',
        reason: 'No open pull requests.',
      }
    }
    return null
  }

  if (routine === 'dependency-updates') {
    if (input.outdatedDependencies === undefined)
      return null
    const isEmpty = Array.isArray(input.outdatedDependencies)
      ? input.outdatedDependencies.length === 0
      : isPlainObject(input.outdatedDependencies)
        ? Object.keys(input.outdatedDependencies).length === 0
        : false
    if (isEmpty) {
      if (input.hasOpenStateIssue) {
        return {
          _tag: 'CloseStateIssue',
          title: 'Dependency updates: all dependencies current',
          body: 'No outdated dependencies remain.',
        }
      }
      return {
        _tag: 'Skip',
        reason: 'No outdated dependencies.',
      }
    }
    return null
  }

  return null
}

export const DEFAULT_MONITOR_ALLOWED_TOOLS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'ci-review': Object.freeze(['ci-run-log', 'issue-get', 'pr-list']),
  'dependency-updates': Object.freeze(['pr-list', 'deps-outdated', 'package-release-notes']),
  'eval-review': Object.freeze(['pr-list', 'issue-get']),
  'security-audit': Object.freeze(['gh-security-alert', 'pr-list', 'issue-get', 'deps-outdated', 'package-release-notes']),
  'stale-prs': Object.freeze(['pr-list', 'issue-get']),
})

export function getDefaultMonitorAllowedTools(routine: string): readonly string[] | undefined {
  const normalized = routine.trim().toLowerCase()
  return Object.hasOwn(DEFAULT_MONITOR_ALLOWED_TOOLS, normalized)
    ? DEFAULT_MONITOR_ALLOWED_TOOLS[normalized]
    : undefined
}
