import type { CollectorRoutine } from './collectors.ts'
import type { ProfileMode } from './init-wizard.ts'
import type { AgentBackend, JobTrigger, SafeOutputType, TrustTier } from './protocol.ts'
import type { SandboxBackend } from './sandbox.ts'
import type { ServiceAction, ServiceMode } from './service.ts'
import type { JsonObject, JsonValue, Result, TaskFailure } from './types.ts'
import { VALID_COLLECTOR_ROUTINES } from './collectors.ts'
import { parseRepositoryName } from './github-auth.ts'
import { BUILTIN_ONBOARD_MONITORS, normalizeOnboardMonitors } from './onboard.ts'
import { isValidToolName, VALID_BACKENDS, VALID_SAFE_OUTPUTS, VALID_TRIGGERS, VALID_TRUST_TIERS } from './protocol.ts'
import { VALID_SANDBOX_BACKENDS } from './sandbox.ts'
import { err, ok } from './types.ts'

export type CliCommand
  = | {
    _tag: 'Init'
    profilePath?: string
    workflowPath?: string
    relayUrl?: string
    mode: ProfileMode
    includeSkills: boolean
    withWorkflow: boolean
    force: boolean
    json: boolean
  }
  | {
    _tag: 'Start'
    relayUrl?: string
    token?: string
    profilePath?: string
    concurrency?: number
    daemonId?: string
    pool?: string
    socketPath?: string
    noControlSocket: boolean
    drainTimeoutSec?: number
    sandbox?: SandboxBackend | 'auto'
    dockerImage?: string
    unsafeNoSandbox: boolean
    json: boolean
  }
  | {
    _tag: 'Status'
    reviewBudget?: number
    socketPath?: string
    relayUrl?: string
    token?: string
    json: boolean
  }
  | {
    _tag: 'Pause'
    lane: 'review' | 'patch' | 'all'
    socketPath?: string
    json: boolean
  }
  | {
    _tag: 'Resume'
    lane: 'review' | 'patch' | 'all'
    socketPath?: string
    json: boolean
  }
  | {
    _tag: 'Ps'
    relayUrl?: string
    token?: string
    json: boolean
  }
  | {
    _tag: 'Action'
    relayUrl?: string
    token?: string
    prompt?: string
    promptFile?: string
    agent?: AgentBackend
    model?: string
    allowedOutputs?: SafeOutputType[]
    verifyCommand?: string
    maxVerifyRounds?: number
    trustTier?: TrustTier
    waitForDaemonSec?: number
    skipSnapshot: boolean
    dryRun: boolean
    json: boolean
  }
  | {
    _tag: 'Submit'
    repo: string
    prompt?: string
    promptFile?: string
    trigger: JobTrigger
    trustTier: TrustTier
    agent: AgentBackend
    model?: string
    allowedOutputs: SafeOutputType[]
    headSha?: string
    baseRef?: string
    prNumber?: number
    issueNumber?: number
    timeoutSec?: number
    watch: boolean
    relayUrl?: string
    token?: string
    json: boolean
  }
  | {
    _tag: 'Watch'
    jobId: string
    afterSeq: number
    relayUrl?: string
    token?: string
    json: boolean
  }
  | {
    _tag: 'Cancel'
    jobId: string
    reason: string
    relayUrl?: string
    token?: string
    json: boolean
  }
  | {
    _tag: 'Collect'
    routine: CollectorRoutine
    repo?: string
    defaultBranch?: string
    outFile?: string
    json: boolean
  }
  | {
    _tag: 'Tool'
    action: 'list'
    json: boolean
    local?: boolean
    toolsPaths?: string[]
    envFile?: string
  }
  | {
    _tag: 'Tool'
    action: 'help'
    tool: string
    json: boolean
    local?: boolean
    toolsPaths?: string[]
    envFile?: string
  }
  | {
    _tag: 'Tool'
    action: 'call'
    tool: string
    args: JsonObject
    json: boolean
    local?: boolean
    toolsPaths?: string[]
    envFile?: string
  }
  | {
    _tag: 'Auth'
    json: boolean
  }
  | {
    _tag: 'Doctor'
    relayUrl?: string
    json: boolean
  }
  | {
    _tag: 'Review'
    target?: string
    baseRef?: string
    prNumber?: number
    post: boolean
    follow?: boolean
    preset?: string
    driver?: AgentBackend
    model?: string
    unsafeNoSandbox: boolean
    json: boolean
  }
  | {
    _tag: 'AppCreate'
    relayUrl?: string
    org?: string
    name?: string
    allowPatches: boolean
    port?: number
    noOpen: boolean
    skipRelayCheck: boolean
    wranglerDir?: string
    json: boolean
  }
  | {
    _tag: 'Login'
    relayUrl?: string
    pool?: string
    noOpen: boolean
    timeoutSec?: number
    json: boolean
  }
  | {
    _tag: 'Ui'
    port?: number
    socketPath?: string
    allowedOrigins?: string[]
    /** The repository of the reports, when it is not the one of the current folder. */
    repository?: string
    /** An App whose review comments the reports may trust. */
    botName?: string
    noOpen: boolean
    json: boolean
  }
  | {
    _tag: 'Version'
    json: boolean
  }
  | {
    _tag: 'Help'
  }

interface TokenizedFlags {
  positionals: string[]
  values: Map<string, string>
  booleans: Set<string>
}

export function tokenizeArgs(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  booleanFlags: ReadonlySet<string>,
): Result<TokenizedFlags, TaskFailure> {
  const positionals: string[] = []
  const values = new Map<string, string>()
  const booleans = new Set<string>()

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') {
      positionals.push(...args.slice(i + 1))
      break
    }
    if (!arg.startsWith('-')) {
      positionals.push(arg)
      continue
    }
    if (arg === '-h' || arg === '--help') {
      booleans.add('--help')
      continue
    }
    const eqIndex = arg.indexOf('=')
    if (eqIndex !== -1) {
      const flag = arg.slice(0, eqIndex)
      const val = arg.slice(eqIndex + 1)
      if (!valueFlags.has(flag))
        return err({ _tag: 'Configuration', message: `Unknown option: ${flag}.` })
      values.set(flag, val)
      continue
    }
    if (booleanFlags.has(arg)) {
      booleans.add(arg)
      continue
    }
    if (valueFlags.has(arg)) {
      const next = args[i + 1]
      if (next === undefined)
        return err({ _tag: 'Configuration', message: `Option ${arg} requires a value.` })
      values.set(arg, next)
      i++
      continue
    }
    return err({ _tag: 'Configuration', message: `Unknown option: ${arg}.` })
  }

  return ok({ positionals, values, booleans })
}

export function parseIntFlag(raw: string | undefined, name: string, min: number, max: number): Result<number | undefined, TaskFailure> {
  if (raw === undefined)
    return ok(undefined)
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max)
    return err({ _tag: 'Configuration', message: `${name} must be an integer between ${min} and ${max}.` })
  return ok(parsed)
}

function parseOutputsCsv(raw: string): Result<SafeOutputType[], TaskFailure> {
  const outputs: SafeOutputType[] = []
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (!trimmed)
      continue
    if (!VALID_SAFE_OUTPUTS.has(trimmed as SafeOutputType))
      return err({ _tag: 'Configuration', message: `Unsupported output type: "${trimmed}".` })
    if (!outputs.includes(trimmed as SafeOutputType))
      outputs.push(trimmed as SafeOutputType)
  }
  if (outputs.length === 0)
    return err({ _tag: 'Configuration', message: '--outputs requires at least one output type.' })
  return ok(outputs)
}

function kebabToCamel(key: string): string {
  return key.replace(/-([a-z0-9])/gi, (_, ch: string) => ch.toUpperCase())
}

function coerceToolArgValue(raw: string): JsonValue {
  if (raw === 'true')
    return true
  if (raw === 'false')
    return false
  // Only coerce canonical integer literals so leading-zero IDs like "00123" remain exact strings.
  if (/^(?:0|-?[1-9]\d*)$/.test(raw)) {
    const num = Number(raw)
    if (Number.isSafeInteger(num))
      return num
  }
  return raw
}

interface ParsedToolCliOptions {
  toolArgs: JsonObject
  json: boolean
  help: boolean
  local: boolean
  toolsPaths: string[]
  envFile?: string
}

function appendToolPaths(target: string[], rawValue: string): void {
  for (const part of rawValue.split(',')) {
    const trimmed = part.trim()
    if (trimmed.length > 0 && !target.includes(trimmed))
      target.push(trimmed)
  }
}

function parseDynamicToolArgs(
  args: readonly string[],
  options: { allowDynamicFlags: boolean },
): Result<ParsedToolCliOptions, TaskFailure> {
  const toolArgs: JsonObject = {}
  const toolsPaths: string[] = []
  let json = false
  let help = false
  let local = false
  let envFile: string | undefined

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!
    if (token === '-h' || token === '--help') {
      help = true
      continue
    }
    if (token === '--json') {
      json = true
      continue
    }
    if (token === '--local') {
      local = true
      continue
    }
    if (token === '--tools') {
      const next = args[i + 1]
      if (next === undefined || next.startsWith('--'))
        return err({ _tag: 'Configuration', message: 'Option --tools requires a file path.' })
      appendToolPaths(toolsPaths, next)
      i += 1
      continue
    }
    if (token.startsWith('--tools=')) {
      const val = token.slice('--tools='.length)
      if (!val.trim())
        return err({ _tag: 'Configuration', message: 'Option --tools requires a file path.' })
      appendToolPaths(toolsPaths, val)
      continue
    }
    if (token === '--env-file') {
      const next = args[i + 1]
      if (next === undefined || next.startsWith('--'))
        return err({ _tag: 'Configuration', message: 'Option --env-file requires a file path.' })
      envFile = next
      i += 1
      continue
    }
    if (token.startsWith('--env-file=')) {
      const val = token.slice('--env-file='.length)
      if (!val.trim())
        return err({ _tag: 'Configuration', message: 'Option --env-file requires a file path.' })
      envFile = val
      continue
    }

    if (!options.allowDynamicFlags)
      return err({ _tag: 'Configuration', message: `Unknown option: ${token}.` })

    if (!token.startsWith('--') || token.length <= 2)
      return err({ _tag: 'Configuration', message: `Unexpected tool argument: "${token}". Use --key value flags.` })

    const rawBody = token.slice(2)
    const eqIdx = rawBody.indexOf('=')
    let rawKey: string
    let rawVal: string | undefined

    if (eqIdx !== -1) {
      rawKey = rawBody.slice(0, eqIdx)
      rawVal = rawBody.slice(eqIdx + 1)
    }
    else {
      rawKey = rawBody
      const next = args[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        rawVal = next
        i += 1
      }
    }

    if (!/^[a-z0-9][\w-]{0,63}$/i.test(rawKey))
      return err({ _tag: 'Configuration', message: `Invalid tool flag name: "--${rawKey}".` })
    const key = kebabToCamel(rawKey)
    if (key === '__proto__' || key === 'constructor' || key === 'prototype')
      return err({ _tag: 'Configuration', message: `Invalid tool flag name: "--${rawKey}".` })

    toolArgs[key] = rawVal === undefined ? true : coerceToolArgValue(rawVal)
  }

  return ok({
    toolArgs,
    json,
    help,
    local,
    toolsPaths,
    ...(envFile !== undefined ? { envFile } : {}),
  })
}

export function parseCliArguments(argv: readonly string[]): Result<CliCommand, TaskFailure> {
  const first = argv[0]
  if (!first || first === 'help' || first === '--help' || first === '-h')
    return ok({ _tag: 'Help' })
  if (first === '--version' || first === '-v' || first === 'version') {
    return ok({ _tag: 'Version', json: argv.includes('--json') })
  }

  const rest = argv.slice(1)

  switch (first) {
    case 'init': {
      const tokens = tokenizeArgs(
        rest,
        new Set(['--profile', '--workflow', '--relay', '--mode']),
        new Set(['--include-skills', '--with-workflow', '--profile-only', '--no-workflow', '--force', '--json']),
      )
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      if (tokens.value.positionals.length > 0)
        return err({ _tag: 'Configuration', message: `Unexpected argument for init: ${tokens.value.positionals[0]}.` })
      const rawMode = tokens.value.values.get('--mode')?.trim().toLowerCase() ?? 'laptop'
      if (rawMode !== 'review-only' && rawMode !== 'laptop' && rawMode !== 'server')
        return err({ _tag: 'Configuration', message: `Unsupported --mode "${rawMode}". Use review-only, laptop, or server.` })
      const profilePath = tokens.value.values.get('--profile')
      const workflowPath = tokens.value.values.get('--workflow')
      const relayUrl = tokens.value.values.get('--relay')
      const skipWorkflow = tokens.value.booleans.has('--profile-only') || tokens.value.booleans.has('--no-workflow')
      const explicitWorkflow = Boolean(workflowPath) || tokens.value.booleans.has('--with-workflow')
      if (skipWorkflow && explicitWorkflow)
        return err({ _tag: 'Configuration', message: 'Choose either profile-only setup or workflow generation.' })
      return ok({
        _tag: 'Init',
        ...(profilePath ? { profilePath } : {}),
        ...(workflowPath ? { workflowPath } : {}),
        ...(relayUrl ? { relayUrl } : {}),
        mode: rawMode,
        includeSkills: tokens.value.booleans.has('--include-skills'),
        withWorkflow: explicitWorkflow,
        force: tokens.value.booleans.has('--force'),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'start': {
      const tokens = tokenizeArgs(
        rest,
        new Set(['--relay', '--token', '--profile', '--concurrency', '--daemon-id', '--pool', '--socket', '--drain-timeout', '--sandbox', '--docker-image', '--sandbox-image']),
        new Set(['--no-control-socket', '--unsafe-no-sandbox', '--json']),
      )
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      const concurrency = parseIntFlag(tokens.value.values.get('--concurrency'), '--concurrency', 1, 32)
      if (concurrency._tag === 'Err')
        return concurrency
      const drainTimeoutSec = parseIntFlag(tokens.value.values.get('--drain-timeout'), '--drain-timeout', 0, 86_400)
      if (drainTimeoutSec._tag === 'Err')
        return drainTimeoutSec
      const rawSandbox = tokens.value.values.get('--sandbox')?.trim().toLowerCase()
      if (rawSandbox !== undefined && rawSandbox !== 'auto' && !VALID_SANDBOX_BACKENDS.has(rawSandbox as SandboxBackend)) {
        return err({
          _tag: 'Configuration',
          message: `Unknown --sandbox value "${rawSandbox}". Use auto, bwrap, seatbelt, docker, or none.`,
        })
      }
      const relayUrl = tokens.value.values.get('--relay')
      const token = tokens.value.values.get('--token')
      const profilePath = tokens.value.values.get('--profile')
      const daemonId = tokens.value.values.get('--daemon-id')
      const pool = tokens.value.values.get('--pool')
      const socketPath = tokens.value.values.get('--socket')
      const dockerImage = (tokens.value.values.get('--docker-image') ?? tokens.value.values.get('--sandbox-image'))?.trim()
      return ok({
        _tag: 'Start',
        ...(relayUrl ? { relayUrl } : {}),
        ...(token ? { token } : {}),
        ...(profilePath ? { profilePath } : {}),
        ...(concurrency.value !== undefined ? { concurrency: concurrency.value } : {}),
        ...(daemonId ? { daemonId } : {}),
        ...(pool ? { pool } : {}),
        ...(socketPath ? { socketPath } : {}),
        noControlSocket: tokens.value.booleans.has('--no-control-socket'),
        ...(drainTimeoutSec.value !== undefined ? { drainTimeoutSec: drainTimeoutSec.value } : {}),
        ...(rawSandbox ? { sandbox: rawSandbox as SandboxBackend | 'auto' } : {}),
        ...(dockerImage ? { dockerImage } : {}),
        unsafeNoSandbox: tokens.value.booleans.has('--unsafe-no-sandbox'),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'status': {
      const tokens = tokenizeArgs(rest, new Set(['--socket', '--relay', '--token', '--review-budget']), new Set(['--json']))
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      if (tokens.value.positionals.length > 0)
        return err({ _tag: 'Configuration', message: `Unexpected argument for status: ${tokens.value.positionals[0]}.` })
      const socketPath = tokens.value.values.get('--socket')
      const relayUrl = tokens.value.values.get('--relay')
      const token = tokens.value.values.get('--token')
      const budget = parseIntFlag(tokens.value.values.get('--review-budget'), '--review-budget', 0, Number.MAX_SAFE_INTEGER)
      if (budget._tag === 'Err')
        return budget
      return ok({
        _tag: 'Status',
        ...(budget.value !== undefined ? { reviewBudget: budget.value } : {}),
        ...(socketPath ? { socketPath } : {}),
        ...(relayUrl ? { relayUrl } : {}),
        ...(token ? { token } : {}),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'pause': {
      const tokens = tokenizeArgs(rest, new Set(['--socket']), new Set(['--json']))
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      if (tokens.value.positionals.length > 1)
        return err({ _tag: 'Configuration', message: `Unexpected argument for pause: ${tokens.value.positionals[1]}.` })
      const rawLane = (tokens.value.positionals[0] ?? 'patch').trim().toLowerCase()
      if (rawLane !== 'review' && rawLane !== 'patch' && rawLane !== 'all')
        return err({ _tag: 'Configuration', message: `Unsupported lane "${rawLane}". Expected patch, review, or all.` })
      const socketPath = tokens.value.values.get('--socket')
      return ok({
        _tag: 'Pause',
        lane: rawLane,
        ...(socketPath ? { socketPath } : {}),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'resume': {
      const tokens = tokenizeArgs(rest, new Set(['--socket']), new Set(['--json']))
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      if (tokens.value.positionals.length > 1)
        return err({ _tag: 'Configuration', message: `Unexpected argument for resume: ${tokens.value.positionals[1]}.` })
      const rawLane = (tokens.value.positionals[0] ?? 'all').trim().toLowerCase()
      if (rawLane !== 'review' && rawLane !== 'patch' && rawLane !== 'all')
        return err({ _tag: 'Configuration', message: `Unsupported lane "${rawLane}". Expected patch, review, or all.` })
      const socketPath = tokens.value.values.get('--socket')
      return ok({
        _tag: 'Resume',
        lane: rawLane,
        ...(socketPath ? { socketPath } : {}),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'ps': {
      const tokens = tokenizeArgs(rest, new Set(['--relay', '--token']), new Set(['--json']))
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      const relayUrl = tokens.value.values.get('--relay')
      const token = tokens.value.values.get('--token')
      return ok({
        _tag: 'Ps',
        ...(relayUrl ? { relayUrl } : {}),
        ...(token ? { token } : {}),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'action': {
      const tokens = tokenizeArgs(
        rest,
        new Set([
          '--relay',
          '--token',
          '--prompt',
          '--prompt-file',
          '--agent',
          '--model',
          '--outputs',
          '--verify',
          '--max-verify-rounds',
          '--trust-tier',
          '--wait-for-daemon',
        ]),
        new Set(['--skip-snapshot', '--dry-run', '--json']),
      )
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })

      const rawAgent = tokens.value.values.get('--agent')
      if (rawAgent !== undefined && !VALID_BACKENDS.has(rawAgent as AgentBackend))
        return err({ _tag: 'Configuration', message: `Unsupported agent: "${rawAgent}".` })

      const rawTier = tokens.value.values.get('--trust-tier')
      if (rawTier !== undefined && !VALID_TRUST_TIERS.has(rawTier as TrustTier))
        return err({ _tag: 'Configuration', message: `Unsupported trust-tier: "${rawTier}".` })

      const rawOutputs = tokens.value.values.get('--outputs')
      let allowedOutputs: SafeOutputType[] | undefined
      if (rawOutputs !== undefined) {
        const parsed = parseOutputsCsv(rawOutputs)
        if (parsed._tag === 'Err')
          return parsed
        allowedOutputs = parsed.value
      }

      const maxVerifyRounds = parseIntFlag(tokens.value.values.get('--max-verify-rounds'), '--max-verify-rounds', 0, 5)
      if (maxVerifyRounds._tag === 'Err')
        return maxVerifyRounds

      const waitForDaemonSec = parseIntFlag(tokens.value.values.get('--wait-for-daemon'), '--wait-for-daemon', 1, 600)
      if (waitForDaemonSec._tag === 'Err')
        return waitForDaemonSec

      const relayUrl = tokens.value.values.get('--relay')
      const token = tokens.value.values.get('--token')
      const prompt = tokens.value.values.get('--prompt')
      const promptFile = tokens.value.values.get('--prompt-file')
      const model = tokens.value.values.get('--model')
      const verifyCommand = tokens.value.values.get('--verify')

      return ok({
        _tag: 'Action',
        ...(relayUrl ? { relayUrl } : {}),
        ...(token ? { token } : {}),
        ...(prompt ? { prompt } : {}),
        ...(promptFile ? { promptFile } : {}),
        ...(rawAgent ? { agent: rawAgent as AgentBackend } : {}),
        ...(model ? { model } : {}),
        ...(allowedOutputs ? { allowedOutputs } : {}),
        ...(verifyCommand ? { verifyCommand } : {}),
        ...(maxVerifyRounds.value !== undefined ? { maxVerifyRounds: maxVerifyRounds.value } : {}),
        ...(rawTier ? { trustTier: rawTier as TrustTier } : {}),
        ...(waitForDaemonSec.value !== undefined ? { waitForDaemonSec: waitForDaemonSec.value } : {}),
        skipSnapshot: tokens.value.booleans.has('--skip-snapshot'),
        dryRun: tokens.value.booleans.has('--dry-run'),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'submit': {
      const tokens = tokenizeArgs(
        rest,
        new Set([
          '--repo',
          '--prompt',
          '--prompt-file',
          '--trigger',
          '--trust-tier',
          '--agent',
          '--model',
          '--outputs',
          '--head-sha',
          '--base-ref',
          '--pr',
          '--issue',
          '--timeout-sec',
          '--relay',
          '--token',
        ]),
        new Set(['--watch', '--json']),
      )
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })

      const repo = tokens.value.values.get('--repo')?.trim()
      if (!repo)
        return err({ _tag: 'Configuration', message: 'submit requires --repo owner/name.' })

      const prompt = tokens.value.values.get('--prompt')
      const promptFile = tokens.value.values.get('--prompt-file')
      if (!prompt && !promptFile)
        return err({ _tag: 'Configuration', message: 'submit requires --prompt or --prompt-file.' })

      const trigger = (tokens.value.values.get('--trigger') ?? 'manual') as JobTrigger
      if (!VALID_TRIGGERS.has(trigger))
        return err({ _tag: 'Configuration', message: `Unsupported trigger: "${trigger}".` })

      const trustTier = (tokens.value.values.get('--trust-tier') ?? 'trusted') as TrustTier
      if (!VALID_TRUST_TIERS.has(trustTier))
        return err({ _tag: 'Configuration', message: `Unsupported trust-tier: "${trustTier}".` })

      const agent = (tokens.value.values.get('--agent') ?? 'auto') as AgentBackend
      if (!VALID_BACKENDS.has(agent))
        return err({ _tag: 'Configuration', message: `Unsupported agent: "${agent}".` })

      const rawOutputs = tokens.value.values.get('--outputs') ?? 'comment'
      const parsedOutputs = parseOutputsCsv(rawOutputs)
      if (parsedOutputs._tag === 'Err')
        return parsedOutputs

      const prNumber = parseIntFlag(tokens.value.values.get('--pr'), '--pr', 1, 1_000_000_000)
      if (prNumber._tag === 'Err')
        return prNumber
      const issueNumber = parseIntFlag(tokens.value.values.get('--issue'), '--issue', 1, 1_000_000_000)
      if (issueNumber._tag === 'Err')
        return issueNumber
      const timeoutSec = parseIntFlag(tokens.value.values.get('--timeout-sec'), '--timeout-sec', 1, 7200)
      if (timeoutSec._tag === 'Err')
        return timeoutSec

      const model = tokens.value.values.get('--model')
      const headSha = tokens.value.values.get('--head-sha')
      const baseRef = tokens.value.values.get('--base-ref')
      const relayUrl = tokens.value.values.get('--relay')
      const token = tokens.value.values.get('--token')

      return ok({
        _tag: 'Submit',
        repo,
        ...(prompt ? { prompt } : {}),
        ...(promptFile ? { promptFile } : {}),
        trigger,
        trustTier,
        agent,
        ...(model ? { model } : {}),
        allowedOutputs: parsedOutputs.value,
        ...(headSha ? { headSha } : {}),
        ...(baseRef ? { baseRef } : {}),
        ...(prNumber.value !== undefined ? { prNumber: prNumber.value } : {}),
        ...(issueNumber.value !== undefined ? { issueNumber: issueNumber.value } : {}),
        ...(timeoutSec.value !== undefined ? { timeoutSec: timeoutSec.value } : {}),
        watch: tokens.value.booleans.has('--watch'),
        ...(relayUrl ? { relayUrl } : {}),
        ...(token ? { token } : {}),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'watch': {
      const tokens = tokenizeArgs(rest, new Set(['--after-seq', '--relay', '--token']), new Set(['--json']))
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      const jobId = tokens.value.positionals[0]?.trim()
      if (!jobId)
        return err({ _tag: 'Configuration', message: 'watch requires a <job-id> argument.' })
      const afterSeq = parseIntFlag(tokens.value.values.get('--after-seq'), '--after-seq', 0, 1_000_000_000)
      if (afterSeq._tag === 'Err')
        return afterSeq
      const relayUrl = tokens.value.values.get('--relay')
      const token = tokens.value.values.get('--token')
      return ok({
        _tag: 'Watch',
        jobId,
        afterSeq: afterSeq.value ?? 0,
        ...(relayUrl ? { relayUrl } : {}),
        ...(token ? { token } : {}),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'cancel': {
      const tokens = tokenizeArgs(rest, new Set(['--reason', '--relay', '--token']), new Set(['--json']))
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      const jobId = tokens.value.positionals[0]?.trim()
      if (!jobId)
        return err({ _tag: 'Configuration', message: 'cancel requires a <job-id> argument.' })
      const relayUrl = tokens.value.values.get('--relay')
      const token = tokens.value.values.get('--token')
      return ok({
        _tag: 'Cancel',
        jobId,
        reason: tokens.value.values.get('--reason')?.trim() || 'Cancelled by operator.',
        ...(relayUrl ? { relayUrl } : {}),
        ...(token ? { token } : {}),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'collect': {
      const tokens = tokenizeArgs(
        rest,
        new Set(['--repo', '--default-branch', '--out']),
        new Set(['--json']),
      )
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      const routineRaw = tokens.value.positionals[0]?.trim().toLowerCase()
      if (!routineRaw || !VALID_COLLECTOR_ROUTINES.has(routineRaw as CollectorRoutine))
        return err({ _tag: 'Configuration', message: 'collect requires a routine: ci-review, dependency-updates, or stale-prs.' })
      const repo = tokens.value.values.get('--repo')?.trim()
      const defaultBranch = tokens.value.values.get('--default-branch')?.trim()
      const outFile = tokens.value.values.get('--out')?.trim()
      return ok({
        _tag: 'Collect',
        routine: routineRaw as CollectorRoutine,
        ...(repo ? { repo } : {}),
        ...(defaultBranch ? { defaultBranch } : {}),
        ...(outFile ? { outFile } : {}),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'tool': {
      const sub = rest[0]
      if (!sub || sub === '-h' || sub === '--help')
        return ok({ _tag: 'Help' })
      if (sub === 'list') {
        const parsedList = parseDynamicToolArgs(rest.slice(1), { allowDynamicFlags: false })
        if (parsedList._tag === 'Err')
          return parsedList
        if (parsedList.value.help)
          return ok({ _tag: 'Help' })
        return ok({
          _tag: 'Tool',
          action: 'list',
          json: parsedList.value.json,
          ...(parsedList.value.local ? { local: true } : {}),
          ...(parsedList.value.toolsPaths.length > 0 ? { toolsPaths: parsedList.value.toolsPaths } : {}),
          ...(parsedList.value.envFile !== undefined ? { envFile: parsedList.value.envFile } : {}),
        })
      }
      if (!isValidToolName(sub))
        return err({ _tag: 'Configuration', message: `Invalid tool name: "${sub}".` })
      const parsedDynamic = parseDynamicToolArgs(rest.slice(1), { allowDynamicFlags: true })
      if (parsedDynamic._tag === 'Err')
        return parsedDynamic
      if (parsedDynamic.value.help) {
        return ok({
          _tag: 'Tool',
          action: 'help',
          tool: sub,
          json: parsedDynamic.value.json,
          ...(parsedDynamic.value.local ? { local: true } : {}),
          ...(parsedDynamic.value.toolsPaths.length > 0 ? { toolsPaths: parsedDynamic.value.toolsPaths } : {}),
          ...(parsedDynamic.value.envFile !== undefined ? { envFile: parsedDynamic.value.envFile } : {}),
        })
      }
      return ok({
        _tag: 'Tool',
        action: 'call',
        tool: sub,
        args: parsedDynamic.value.toolArgs,
        json: parsedDynamic.value.json,
        ...(parsedDynamic.value.local ? { local: true } : {}),
        ...(parsedDynamic.value.toolsPaths.length > 0 ? { toolsPaths: parsedDynamic.value.toolsPaths } : {}),
        ...(parsedDynamic.value.envFile !== undefined ? { envFile: parsedDynamic.value.envFile } : {}),
      })
    }

    case 'auth': {
      const tokens = tokenizeArgs(rest, new Set(), new Set(['--json']))
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      return ok({ _tag: 'Auth', json: tokens.value.booleans.has('--json') })
    }

    case 'doctor': {
      const tokens = tokenizeArgs(rest, new Set(['--relay']), new Set(['--json']))
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      if (tokens.value.positionals.length > 0)
        return err({ _tag: 'Configuration', message: `Unexpected argument for doctor: ${tokens.value.positionals[0]}.` })
      const relayUrl = tokens.value.values.get('--relay')
      return ok({
        _tag: 'Doctor',
        ...(relayUrl ? { relayUrl } : {}),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'review': {
      const tokens = tokenizeArgs(
        rest,
        new Set(['--base', '--pr', '--preset', '--driver', '--model']),
        new Set(['--post', '--follow', '--unsafe-no-sandbox', '--json']),
      )
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      if (tokens.value.positionals.length > 1)
        return err({ _tag: 'Configuration', message: `Unexpected argument for review: ${tokens.value.positionals[1]}.` })

      const prNumber = parseIntFlag(tokens.value.values.get('--pr'), '--pr', 1, 1_000_000_000)
      if (prNumber._tag === 'Err')
        return prNumber

      const rawDriver = tokens.value.values.get('--driver')
      if (rawDriver !== undefined && !VALID_BACKENDS.has(rawDriver as AgentBackend))
        return err({ _tag: 'Configuration', message: `Unsupported driver: "${rawDriver}".` })

      const target = tokens.value.positionals[0]
      const baseRef = tokens.value.values.get('--base')
      const preset = tokens.value.values.get('--preset')
      const model = tokens.value.values.get('--model')

      return ok({
        _tag: 'Review',
        ...(target ? { target } : {}),
        ...(baseRef ? { baseRef } : {}),
        ...(prNumber.value !== undefined ? { prNumber: prNumber.value } : {}),
        post: tokens.value.booleans.has('--post'),
        ...(tokens.value.booleans.has('--follow') ? { follow: true } : {}),
        ...(preset ? { preset } : {}),
        ...(rawDriver ? { driver: rawDriver as AgentBackend } : {}),
        ...(model ? { model } : {}),
        unsafeNoSandbox: tokens.value.booleans.has('--unsafe-no-sandbox'),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'app': {
      const sub = rest[0]
      if (!sub || sub === '-h' || sub === '--help')
        return ok({ _tag: 'Help' })
      if (sub !== 'create')
        return err({ _tag: 'Configuration', message: `Unknown app subcommand "${sub}". Expected "create".` })
      const tokens = tokenizeArgs(
        rest.slice(1),
        new Set(['--relay', '--org', '--name', '--port', '--wrangler-dir']),
        new Set(['--allow-patches', '--no-open', '--skip-relay-check', '--force', '--json']),
      )
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      if (tokens.value.positionals.length > 0)
        return err({ _tag: 'Configuration', message: `Unexpected argument for app create: ${tokens.value.positionals[0]}.` })

      const port = parseIntFlag(tokens.value.values.get('--port'), '--port', 0, 65_535)
      if (port._tag === 'Err')
        return port

      const relayUrl = tokens.value.values.get('--relay')
      const org = tokens.value.values.get('--org')
      const name = tokens.value.values.get('--name')
      const wranglerDir = tokens.value.values.get('--wrangler-dir')
      return ok({
        _tag: 'AppCreate',
        ...(relayUrl ? { relayUrl } : {}),
        ...(org ? { org } : {}),
        ...(name ? { name } : {}),
        allowPatches: tokens.value.booleans.has('--allow-patches'),
        ...(port.value !== undefined ? { port: port.value } : {}),
        noOpen: tokens.value.booleans.has('--no-open'),
        skipRelayCheck: tokens.value.booleans.has('--skip-relay-check') || tokens.value.booleans.has('--force'),
        ...(wranglerDir ? { wranglerDir } : {}),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'login': {
      const tokens = tokenizeArgs(
        rest,
        new Set(['--relay', '--pool', '--timeout']),
        new Set(['--no-open', '--json']),
      )
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      if (tokens.value.positionals.length > 0)
        return err({ _tag: 'Configuration', message: `Unexpected argument for login: ${tokens.value.positionals[0]}.` })

      const timeoutSec = parseIntFlag(tokens.value.values.get('--timeout'), '--timeout', 1, 900)
      if (timeoutSec._tag === 'Err')
        return timeoutSec

      const relayUrl = tokens.value.values.get('--relay')
      const pool = tokens.value.values.get('--pool')
      return ok({
        _tag: 'Login',
        ...(relayUrl ? { relayUrl } : {}),
        ...(pool ? { pool } : {}),
        noOpen: tokens.value.booleans.has('--no-open'),
        ...(timeoutSec.value !== undefined ? { timeoutSec: timeoutSec.value } : {}),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'ui': {
      const tokens = tokenizeArgs(
        rest,
        new Set(['--port', '--socket', '--allowed-origin', '--repo', '--bot-name']),
        new Set(['--no-open', '--json']),
      )
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      if (tokens.value.positionals.length > 0)
        return err({ _tag: 'Configuration', message: `Unexpected argument for ui: ${tokens.value.positionals[0]}.` })

      const port = parseIntFlag(tokens.value.values.get('--port'), '--port', 0, 65_535)
      if (port._tag === 'Err')
        return port

      const socketPath = tokens.value.values.get('--socket')
      const rawAllowedOrigin = tokens.value.values.get('--allowed-origin')
      const repository = tokens.value.values.get('--repo')?.trim()
      if (repository !== undefined && parseRepositoryName(repository)._tag === 'Err')
        return err({ _tag: 'Configuration', message: 'Option --repo needs a name such as owner/name.' })
      const botNameRes = readBotName(tokens.value.values)
      if (botNameRes._tag === 'Err')
        return botNameRes
      const botName = botNameRes.value
      return ok({
        _tag: 'Ui',
        ...(repository ? { repository } : {}),
        ...(botName ? { botName } : {}),
        ...(port.value !== undefined ? { port: port.value } : {}),
        ...(socketPath ? { socketPath } : {}),
        ...(rawAllowedOrigin ? { allowedOrigins: [rawAllowedOrigin] } : {}),
        noOpen: tokens.value.booleans.has('--no-open'),
        json: tokens.value.booleans.has('--json'),
      })
    }

    default:
      return err({ _tag: 'Configuration', message: `Unknown command: ${first}. Run "pulld help" for usage.` })
  }
}

export interface ParsedDigestArgs {
  repos?: string
  digestRepo?: string
  dryRun: boolean
  collectOutcomes: boolean
  outcomeWindowDays?: number
  outcomeMaxPages?: number
  inheritOrgPolicy: boolean
  includeCodeowners: boolean
  ownerFilter?: string
  json: boolean
  help: boolean
}

function readBotName(values: ReadonlyMap<string, string>): Result<string | undefined, TaskFailure> {
  const botName = values.get('--bot-name')?.trim()
  return botName === undefined || /^[a-z\d][\w-]*\[bot\]$/i.test(botName)
    ? ok(botName)
    : err({ _tag: 'Configuration', message: 'Option --bot-name needs the name of an App, such as "my-app[bot]".' })
}

export function parseDigestCliArgs(args: readonly string[]): Result<ParsedDigestArgs, TaskFailure> {
  const tokens = tokenizeArgs(
    args,
    new Set(['--repos', '--digest-repo', '--outcome-window-days', '--outcome-max-pages', '--owner']),
    new Set(['--dry-run', '--outcomes', '--inherit-org-policy', '--codeowners', '--json']),
  )
  if (tokens._tag === 'Err')
    return tokens
  if (tokens.value.positionals.length > 0)
    return err({ _tag: 'Configuration', message: `Unexpected argument for digest: ${tokens.value.positionals[0]}.` })

  const repos = tokens.value.values.get('--repos')
  const digestRepo = tokens.value.values.get('--digest-repo')
  const ownerFilter = tokens.value.values.get('--owner')?.trim()
  if (tokens.value.values.has('--owner') && !ownerFilter)
    return err({ _tag: 'Configuration', message: '--owner must be a non-empty CODEOWNERS handle.' })
  const rawWindowDays = tokens.value.values.get('--outcome-window-days')
  let outcomeWindowDays: number | undefined
  if (rawWindowDays !== undefined) {
    const parsed = Number(rawWindowDays)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 90)
      return err({ _tag: 'Configuration', message: '--outcome-window-days must be an integer between 1 and 90.' })
    outcomeWindowDays = parsed
  }
  const rawMaxPages = tokens.value.values.get('--outcome-max-pages')
  let outcomeMaxPages: number | undefined
  if (rawMaxPages !== undefined) {
    const parsed = Number(rawMaxPages)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10)
      return err({ _tag: 'Configuration', message: '--outcome-max-pages must be an integer between 1 and 10.' })
    outcomeMaxPages = parsed
  }
  return ok({
    ...(repos !== undefined ? { repos } : {}),
    ...(digestRepo !== undefined ? { digestRepo } : {}),
    dryRun: tokens.value.booleans.has('--dry-run'),
    collectOutcomes: tokens.value.booleans.has('--outcomes'),
    ...(outcomeWindowDays !== undefined ? { outcomeWindowDays } : {}),
    ...(outcomeMaxPages !== undefined ? { outcomeMaxPages } : {}),
    inheritOrgPolicy: tokens.value.booleans.has('--inherit-org-policy'),
    includeCodeowners: tokens.value.booleans.has('--codeowners'),
    ...(ownerFilter !== undefined ? { ownerFilter } : {}),
    json: tokens.value.booleans.has('--json'),
    help: tokens.value.booleans.has('--help'),
  })
}

export interface ParsedRetryArgs {
  repos?: string
  botName?: string
  socketPath?: string
  dryRun: boolean
  json: boolean
  help: boolean
}

export function parseRetryCliArgs(args: readonly string[]): Result<ParsedRetryArgs, TaskFailure> {
  const tokens = tokenizeArgs(args, new Set(['--repos', '--bot-name', '--socket']), new Set(['--dry-run', '--json']))
  if (tokens._tag === 'Err')
    return tokens
  const { positionals, values, booleans } = tokens.value
  if (positionals.length > 0)
    return err({ _tag: 'Configuration', message: `Unexpected argument for retry: ${positionals[0]}.` })
  const repos = values.get('--repos')
  const socketPath = values.get('--socket')
  const botName = readBotName(values)
  if (botName._tag === 'Err')
    return botName
  return ok({
    ...(repos !== undefined ? { repos } : {}),
    ...(botName.value ? { botName: botName.value } : {}),
    ...(socketPath !== undefined ? { socketPath } : {}),
    dryRun: booleans.has('--dry-run'),
    json: booleans.has('--json'),
    help: booleans.has('--help'),
  })
}

export interface ParsedOnboardArgs {
  repo?: string
  relayUrl?: string
  reviewOnly: boolean
  publicKey?: string
  appId?: string
  botHandle?: string
  appPrivateKeyFile?: string
  githubTokenFile?: string
  aiPolicyUrl?: string
  preset?: string
  monitors?: string[]
  prConformance: boolean
  forkCommands: boolean
  markSensitive: boolean
  varsOnly: boolean
  dir?: string
  force: boolean
  dryRun: boolean
  json: boolean
  help: boolean
}

export function parseOnboardCliArgs(args: readonly string[]): Result<ParsedOnboardArgs, TaskFailure> {
  const tokens = tokenizeArgs(
    args,
    new Set([
      '--relay-url',
      '--public-key',
      '--app-id',
      '--bot-handle',
      '--app-private-key-file',
      '--github-token-file',
      '--ai-policy-url',
      '--preset',
      '--monitors',
      '--dir',
    ]),
    new Set(['--review-only', '--pr-conformance', '--fork-commands', '--mark-sensitive', '--vars-only', '--force', '--dry-run', '--json']),
  )
  if (tokens._tag === 'Err')
    return tokens
  if (tokens.value.positionals.length > 1)
    return err({ _tag: 'Configuration', message: `Unexpected argument for onboard: ${tokens.value.positionals[1]}.` })

  const repo = tokens.value.positionals[0]
  const relayUrl = tokens.value.values.get('--relay-url')
  const publicKey = tokens.value.values.get('--public-key')
  const appId = tokens.value.values.get('--app-id')
  const botHandle = tokens.value.values.get('--bot-handle')
  const appPrivateKeyFile = tokens.value.values.get('--app-private-key-file')
  const githubTokenFile = tokens.value.values.get('--github-token-file')
  const aiPolicyUrl = tokens.value.values.get('--ai-policy-url')
  const preset = tokens.value.values.get('--preset')
  const rawMonitors = tokens.value.values.get('--monitors')
  let monitors: string[] | undefined
  if (rawMonitors !== undefined) {
    const parts = rawMonitors.split(',').map(part => part.trim()).filter(Boolean)
    if (parts.length === 0) {
      return err({
        _tag: 'Configuration',
        message: `--monitors requires at least one monitor: ${BUILTIN_ONBOARD_MONITORS.join(', ')}.`,
      })
    }
    const parsedMonitors = normalizeOnboardMonitors(parts)
    if (parsedMonitors._tag === 'Err')
      return parsedMonitors
    monitors = parsedMonitors.value
  }
  const dir = tokens.value.values.get('--dir')

  return ok({
    ...(repo !== undefined ? { repo } : {}),
    ...(relayUrl !== undefined ? { relayUrl } : {}),
    reviewOnly: tokens.value.booleans.has('--review-only'),
    ...(publicKey !== undefined ? { publicKey } : {}),
    ...(appId !== undefined ? { appId } : {}),
    ...(botHandle !== undefined ? { botHandle } : {}),
    ...(appPrivateKeyFile !== undefined ? { appPrivateKeyFile } : {}),
    ...(githubTokenFile !== undefined ? { githubTokenFile } : {}),
    ...(aiPolicyUrl !== undefined ? { aiPolicyUrl } : {}),
    ...(preset !== undefined ? { preset } : {}),
    ...(monitors !== undefined ? { monitors } : {}),
    prConformance: tokens.value.booleans.has('--pr-conformance'),
    forkCommands: tokens.value.booleans.has('--fork-commands'),
    markSensitive: tokens.value.booleans.has('--mark-sensitive'),
    varsOnly: tokens.value.booleans.has('--vars-only'),
    ...(dir !== undefined ? { dir } : {}),
    force: tokens.value.booleans.has('--force'),
    dryRun: tokens.value.booleans.has('--dry-run'),
    json: tokens.value.booleans.has('--json'),
    help: tokens.value.booleans.has('--help'),
  })
}

export interface ParsedEvalArgs {
  subcommand?: 'collect' | 'run'
  repo?: string
  file?: string
  outFile?: string
  preset?: string
  limit?: number
  cleanSample?: number
  baselineRecall?: number
  baselineNoise?: number
  baselinePrecision?: number
  json: boolean
  help: boolean
}

export function parseEvalCliArgs(args: readonly string[]): Result<ParsedEvalArgs, TaskFailure> {
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h')
    return ok({ json: false, help: true })

  const sub = args[0]
  if (sub !== 'collect' && sub !== 'run')
    return err({ _tag: 'Configuration', message: `Unknown eval subcommand "${sub}". Expected "collect" or "run".` })

  const tokens = tokenizeArgs(
    args.slice(1),
    new Set(['--repo', '--file', '--out', '--preset', '--limit', '--clean-sample', '--baseline-recall', '--baseline-noise', '--baseline-precision']),
    new Set(['--json']),
  )
  if (tokens._tag === 'Err')
    return tokens
  if (tokens.value.positionals.length > 0)
    return err({ _tag: 'Configuration', message: `Unexpected argument for eval ${sub}: ${tokens.value.positionals[0]}.` })

  const parseOptionalInt = (flag: string, min: number, max: number): Result<number | undefined, TaskFailure> => {
    const raw = tokens.value.values.get(flag)
    if (raw === undefined)
      return ok(undefined)
    const parsed = Number(raw)
    if (!Number.isInteger(parsed) || parsed < min || parsed > max)
      return err({ _tag: 'Configuration', message: `${flag} must be an integer between ${min} and ${max}.` })
    return ok(parsed)
  }

  const parseOptionalUnitFloat = (flag: string): Result<number | undefined, TaskFailure> => {
    const raw = tokens.value.values.get(flag)
    if (raw === undefined)
      return ok(undefined)
    const parsed = Number(raw)
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1)
      return err({ _tag: 'Configuration', message: `${flag} must be a number between 0 and 1.` })
    return ok(parsed)
  }

  const limitRes = parseOptionalInt('--limit', 10, 200)
  if (limitRes._tag === 'Err')
    return limitRes
  const cleanSampleRes = parseOptionalInt('--clean-sample', 0, 100)
  if (cleanSampleRes._tag === 'Err')
    return cleanSampleRes
  const baselineRecallRes = parseOptionalUnitFloat('--baseline-recall')
  if (baselineRecallRes._tag === 'Err')
    return baselineRecallRes
  const baselineNoiseRes = parseOptionalUnitFloat('--baseline-noise')
  if (baselineNoiseRes._tag === 'Err')
    return baselineNoiseRes
  const baselinePrecisionRes = parseOptionalUnitFloat('--baseline-precision')
  if (baselinePrecisionRes._tag === 'Err')
    return baselinePrecisionRes

  const repo = tokens.value.values.get('--repo')
  const file = tokens.value.values.get('--file')
  const outFile = tokens.value.values.get('--out')
  const preset = tokens.value.values.get('--preset')

  return ok({
    subcommand: sub,
    ...(repo !== undefined ? { repo } : {}),
    ...(file !== undefined ? { file } : {}),
    ...(outFile !== undefined ? { outFile } : {}),
    ...(preset !== undefined ? { preset } : {}),
    ...(limitRes.value !== undefined ? { limit: limitRes.value } : {}),
    ...(cleanSampleRes.value !== undefined ? { cleanSample: cleanSampleRes.value } : {}),
    ...(baselineRecallRes.value !== undefined ? { baselineRecall: baselineRecallRes.value } : {}),
    ...(baselineNoiseRes.value !== undefined ? { baselineNoise: baselineNoiseRes.value } : {}),
    ...(baselinePrecisionRes.value !== undefined ? { baselinePrecision: baselinePrecisionRes.value } : {}),
    json: tokens.value.booleans.has('--json'),
    help: tokens.value.booleans.has('--help'),
  })
}

export interface ParsedServiceArgs {
  action?: ServiceAction
  relayUrl?: string
  tokenFile?: string
  mode: ServiceMode
  withCatchup: boolean
  fromSource: boolean
  lines?: number
  dryRun: boolean
  force: boolean
  json: boolean
  help: boolean
}

const VALID_SERVICE_ACTIONS = new Set<ServiceAction>(['install', 'status', 'restart', 'logs', 'uninstall'])

export function parseServiceCliArgs(args: readonly string[]): Result<ParsedServiceArgs, TaskFailure> {
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h')
    return ok({ mode: 'laptop', withCatchup: false, fromSource: false, dryRun: false, force: false, json: false, help: true })

  const action = args[0] as ServiceAction
  if (!VALID_SERVICE_ACTIONS.has(action)) {
    return err({
      _tag: 'Configuration',
      message: `Unknown service action "${args[0]}". Expected install, status, restart, logs, or uninstall.`,
    })
  }

  const tokens = tokenizeArgs(
    args.slice(1),
    new Set(['--relay', '--token-file', '--mode', '--lines']),
    new Set(['--with-catchup', '--from-source', '--dry-run', '--force', '--json']),
  )
  if (tokens._tag === 'Err')
    return tokens
  if (tokens.value.positionals.length > 0)
    return err({ _tag: 'Configuration', message: `Unexpected argument for service ${action}: ${tokens.value.positionals[0]}.` })

  const rawMode = tokens.value.values.get('--mode')?.trim().toLowerCase() ?? 'laptop'
  if (rawMode !== 'laptop' && rawMode !== 'server')
    return err({ _tag: 'Configuration', message: `Unsupported --mode "${rawMode}". Use laptop or server.` })

  const linesRes = parseIntFlag(tokens.value.values.get('--lines'), '--lines', 1, 5000)
  if (linesRes._tag === 'Err')
    return linesRes

  const relayUrl = tokens.value.values.get('--relay')
  const tokenFile = tokens.value.values.get('--token-file')

  return ok({
    action,
    ...(relayUrl !== undefined ? { relayUrl } : {}),
    ...(tokenFile !== undefined ? { tokenFile } : {}),
    mode: rawMode,
    withCatchup: tokens.value.booleans.has('--with-catchup'),
    fromSource: tokens.value.booleans.has('--from-source'),
    ...(linesRes.value !== undefined ? { lines: linesRes.value } : {}),
    dryRun: tokens.value.booleans.has('--dry-run'),
    force: tokens.value.booleans.has('--force'),
    json: tokens.value.booleans.has('--json'),
    help: tokens.value.booleans.has('--help'),
  })
}

export interface ParsedRelayArgs {
  subcommand?: 'deploy'
  name?: string
  owners?: string
  repos?: string
  dir?: string
  dryRun: boolean
  json: boolean
  help: boolean
}

export function parseRelayCliArgs(args: readonly string[]): Result<ParsedRelayArgs, TaskFailure> {
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h')
    return ok({ dryRun: false, json: false, help: true })

  const sub = args[0]
  if (sub !== 'deploy')
    return err({ _tag: 'Configuration', message: `Unknown relay subcommand "${sub}". Expected "deploy".` })

  const tokens = tokenizeArgs(
    args.slice(1),
    new Set(['--name', '--owners', '--repos', '--dir']),
    new Set(['--dry-run', '--json']),
  )
  if (tokens._tag === 'Err')
    return tokens
  if (tokens.value.positionals.length > 0)
    return err({ _tag: 'Configuration', message: `Unexpected argument for relay deploy: ${tokens.value.positionals[0]}.` })

  const name = tokens.value.values.get('--name')
  const owners = tokens.value.values.get('--owners')
  const repos = tokens.value.values.get('--repos')
  const dir = tokens.value.values.get('--dir')

  return ok({
    subcommand: 'deploy',
    ...(name !== undefined ? { name } : {}),
    ...(owners !== undefined ? { owners } : {}),
    ...(repos !== undefined ? { repos } : {}),
    ...(dir !== undefined ? { dir } : {}),
    dryRun: tokens.value.booleans.has('--dry-run'),
    json: tokens.value.booleans.has('--json'),
    help: tokens.value.booleans.has('--help'),
  })
}

export interface ParsedMonitorsArgs {
  subcommand?: 'run'
  repos: string[]
  workflow?: string
  intervalHours?: number
  force: boolean
  dryRun: boolean
  json: boolean
  help: boolean
}

export function parseMonitorsCliArgs(args: readonly string[]): Result<ParsedMonitorsArgs, TaskFailure> {
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h')
    return ok({ repos: [], force: false, dryRun: false, json: false, help: true })

  const sub = args[0]
  if (sub !== 'run')
    return err({ _tag: 'Configuration', message: `Unknown monitors subcommand "${sub}". Expected "run".` })

  const repos: string[] = []
  let workflow: string | undefined
  let rawIntervalHours: string | undefined
  let force = false
  let dryRun = false
  let json = false
  let help = false

  const appendRepos = (raw: string): void => {
    for (const part of raw.split(',')) {
      const trimmed = part.trim()
      if (trimmed.length > 0 && !repos.includes(trimmed))
        repos.push(trimmed)
    }
  }

  const rest = args.slice(1)
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!
    if (token === '-h' || token === '--help') {
      help = true
      continue
    }
    if (token === '--force') {
      force = true
      continue
    }
    if (token === '--dry-run') {
      dryRun = true
      continue
    }
    if (token === '--json') {
      json = true
      continue
    }
    if (token === '--repo') {
      const next = rest[i + 1]
      if (next === undefined)
        return err({ _tag: 'Configuration', message: 'Option --repo requires a value.' })
      appendRepos(next)
      i++
      continue
    }
    if (token.startsWith('--repo=')) {
      appendRepos(token.slice('--repo='.length))
      continue
    }
    if (token === '--workflow') {
      const next = rest[i + 1]
      if (next === undefined)
        return err({ _tag: 'Configuration', message: 'Option --workflow requires a value.' })
      workflow = next
      i++
      continue
    }
    if (token.startsWith('--workflow=')) {
      workflow = token.slice('--workflow='.length)
      continue
    }
    if (token === '--interval-hours') {
      const next = rest[i + 1]
      if (next === undefined)
        return err({ _tag: 'Configuration', message: 'Option --interval-hours requires a value.' })
      rawIntervalHours = next
      i++
      continue
    }
    if (token.startsWith('--interval-hours=')) {
      rawIntervalHours = token.slice('--interval-hours='.length)
      continue
    }
    if (token.startsWith('-'))
      return err({ _tag: 'Configuration', message: `Unknown option: ${token}.` })
    return err({ _tag: 'Configuration', message: `Unexpected argument for monitors run: ${token}.` })
  }

  let intervalHours: number | undefined
  if (rawIntervalHours !== undefined) {
    const parsed = Number(rawIntervalHours)
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 8760)
      return err({ _tag: 'Configuration', message: '--interval-hours must be a number between 1 and 8760.' })
    intervalHours = parsed
  }

  return ok({
    subcommand: 'run',
    repos,
    ...(workflow !== undefined ? { workflow } : {}),
    ...(intervalHours !== undefined ? { intervalHours } : {}),
    force,
    dryRun,
    json,
    help,
  })
}

export const SERVICE_HELP_TEXT = `pulld service: Manage the local Pulld daemon OS service (launchd on macOS, systemd --user on Linux)

Usage:
  pulld service install [--relay URL] [--token-file PATH] [--mode laptop|server] [--with-catchup] [--from-source] [--dry-run] [--force] [--json]
  pulld service status [--json]
  pulld service restart [--dry-run] [--json]
  pulld service logs [--lines N] [--json]
  pulld service uninstall [--dry-run] [--json]

Options:
  --from-source                   Run the service from your own clone of Pulldemon. Every branch that you check out there becomes the service.
`

export const RELAY_HELP_TEXT = `pulld relay: Deploy a self-hosted Pulld relay Worker to your own Cloudflare account

Usage:
  pulld relay deploy [--name NAME] [--owners LOGIN,...] [--repos OWNER/REPO,...] [--dir PATH] [--dry-run] [--json]
`

export const MONITORS_HELP_TEXT = `pulld monitors: Trigger due scheduled GitHub Actions workflows after laptop wake

Usage:
  pulld monitors run [--repo owner/repo]... [--workflow FILE] [--interval-hours N] [--force] [--dry-run] [--json]
`

export const EVAL_HELP_TEXT = `pulld eval: Collect historic PR outcome fixtures and replay policies against them

Replay uses changed file metadata. It measures which changes the policy holds for review.
It does not run an agent provider or check whether a reviewer found a specific defect.
Only requested baselines apply. A regression or missing sample returns exit code 1.
Recall needs an incident, revert or follow-up fix. Noise needs a clean case.
Precision sets the minimum clean share of allowed cases. It needs at least one allowed case.

Usage:
  pulld eval collect --repo <owner/repo> [--limit N] [--clean-sample N] [--out FILE] [--json]
  pulld eval run --file <fixtures.jsonl> [--preset strict|balanced|frugal|rapid] [--baseline-recall 0.8] [--baseline-noise 0.2] [--baseline-precision 0.95] [--json]
`

export const DIGEST_HELP_TEXT = `pulld digest: Update the pinned cross-repo Needs You fleet digest issue

Usage:
  pulld digest [--repos owner/repo,...] [--digest-repo owner/repo] [--outcomes] [--outcome-window-days 1..90] [--outcome-max-pages 1..10] [--inherit-org-policy] [--codeowners] [--owner @team] [--dry-run] [--json]
`

export const RETRY_HELP_TEXT = `pulld retry: Start the reviews that no machine had room for

It reads the open pull requests, and starts only as many reviews as this machine can do now.
Run it on the machine that reviews, for example every ten minutes. GitHub Actions does the work.
It needs the GitHub CLI, signed in as a person who can run Actions there.

Usage:
  pulld retry --repos owner/repo,... [--bot-name NAME] [--socket PATH] [--dry-run] [--json]

Options:
  --repos <list>      Repositories to look at. Default: PULLD_FLEET_REPOS
  --bot-name <name>   The App that writes your reviews, such as "my-app[bot]"
  --dry-run           Say what would start, and start nothing
`

export const ONBOARD_HELP_TEXT = `pulld onboard: Configure GitHub Actions variables, secrets, and zero-touch workflows for a repository

Usage:
  pulld onboard <owner/repo> --review-only --dir . [--public-key KEY] [--dry-run]
  pulld onboard <owner/repo> --relay-url <url> [options]

Options:
  --review-only                   Review same-repository pull requests. Use --dir to apply.
  --public-key <key>              Override the local login public key for --review-only
  --relay-url <url>               HTTPS relay URL or PULLD_RELAY_URL. Review-only defaults to relay.pulld.dev.
  --app-id <id>                   Optional GitHub App ID (sets PULLD_APP_ID variable)
  --bot-handle <handle>           Optional custom bot handle without @ (sets PULLD_BOT_HANDLE variable)
  --app-private-key-file <path>   Optional PEM key file piped via stdin to PULLD_APP_PRIVATE_KEY
  --github-token-file <path>      Optional token file piped via stdin to PULLD_GITHUB_TOKEN
  --ai-policy-url <url>           Optional HTTPS URL (sets PULLD_AI_POLICY_URL variable)
  --preset <name>                 Starter preset for .pulld.yaml (strict|balanced|frugal|rapid)
  --monitors <csv>                Generate pulld-monitors.yml for built-in monitors (ci-review,dependency-updates,eval-review,security-audit)
  --pr-conformance                Enable prConformance: true in .pulld.yaml
  --fork-commands                 Also generate pulld-commands.yml (requires pull_request_target enabled)
  --mark-sensitive                Mark the costly files that setup finds as sensitive in a new .pulld.yaml, without a question
  --vars-only                     Only configure GitHub variables/secrets (skip workflow files)
  --dir <path>                    Local workspace directory to write workflows and .pulld.yaml
  --force                         Overwrite existing files when --dir is provided
  --dry-run                       Validate inputs and print the ready-to-apply plan without mutating
  --json                          Emit machine-readable JSON output
`

export const CLI_HELP_TEXT = `pulld: Self-hosted, zero-API-key pull request daemon for GitHub

Usage:
  pulld review [target] [--base REF] [--pr NUMBER] [--post] [--follow] [--preset NAME] [--driver NAME] [--model ID] [--unsafe-no-sandbox] [--json]
  pulld app create --relay URL [--org ORG] [--name NAME] [--allow-patches] [--port PORT] [--wrangler-dir DIR] [--skip-relay-check] [--no-open] [--json]
  pulld login [--relay URL] [--pool NAME] [--no-open] [--timeout SEC] [--json]
  pulld ui [--repo OWNER/NAME] [--bot-name NAME] [--port N] [--socket PATH] [--allowed-origin HTTPS_ORIGIN]... [--no-open] [--json]
  pulld relay deploy [--name NAME] [--owners LOGIN,...] [--repos OWNER/REPO,...] [--dir PATH] [--dry-run] [--json]
  pulld service <install|status|restart|logs|uninstall> [--relay URL] [--token-file PATH] [--mode laptop|server] [--with-catchup] [--from-source] [--dry-run] [--force] [--json]
  pulld monitors run [--repo owner/repo]... [--workflow FILE] [--interval-hours N] [--force] [--dry-run] [--json]
  pulld doctor [--relay URL] [--json]
  pulld init [--profile PATH] [--workflow PATH] [--relay URL] [--mode review-only|laptop|server] [--include-skills] [--with-workflow] [--profile-only] [--force] [--json]
  pulld onboard <owner/repo> --review-only --dir . [--public-key KEY] [--relay-url URL] [--dry-run] [--json]
  pulld onboard <owner/repo> --relay-url URL [--app-id ID] [--bot-handle HANDLE] [--app-private-key-file PATH] [--github-token-file PATH] [--ai-policy-url URL] [--preset NAME] [--monitors CSV] [--pr-conformance] [--fork-commands] [--mark-sensitive] [--vars-only] [--dir PATH] [--dry-run] [--json]
  pulld digest [--repos owner/repo,...] [--digest-repo owner/repo] [--dry-run] [--json]
  pulld retry --repos owner/repo,... [--bot-name NAME] [--socket PATH] [--dry-run] [--json]
  pulld start [--relay URL] [--token TOKEN] [--secrets-file PATH] [--profile PATH] [--pool NAME] [--concurrency N] [--daemon-id ID] [--socket PATH] [--no-control-socket] [--drain-timeout SEC] [--sandbox auto|bwrap|seatbelt|docker|none] [--docker-image IMAGE] [--unsafe-no-sandbox]
  pulld status [--review-budget STARTS] [--socket PATH] [--relay URL] [--token TOKEN] [--json]
  pulld pause [patch|review|all] [--socket PATH] [--json]
  pulld resume [patch|review|all] [--socket PATH] [--json]
  pulld ps [--relay URL] [--token TOKEN] [--json]
  pulld action [--relay URL] [--prompt TEXT] [--agent auto] [--outputs LIST] [--verify CMD]
  pulld submit --repo owner/name --prompt TEXT [--trigger manual] [--trust-tier trusted] [--agent auto] [--outputs LIST] [--watch]
  pulld watch [owner/repo ...] [--daily-limit N] [--until YYYY-MM-DD] [--install [--dry-run] | --uninstall] [--json]
  pulld watch <job-id> [--after-seq N] [--relay URL] [--token TOKEN]
  pulld cancel <job-id> [--reason TEXT] [--relay URL] [--token TOKEN]
  pulld collect <ci-review|dependency-updates|stale-prs> [--repo owner/name] [--default-branch main] [--out FILE] [--json]
  pulld eval <collect|run> [--repo owner/name] [--file FILE] [--preset NAME] [--json]
  pulld tool <list|name> [--key value ...] [--local] [--tools PATH] [--env-file PATH] [--json] [--help]
  pulld auth [--json]
  pulld version [--json]
`
