import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AgentDriver, DriverRunContext, DriverToolBrokerConfig, DriverTurnResult, PriorVerifyFailure, VerifyFeedback } from './drivers/types.ts'
import type { DaemonMachineMode, DaemonProfile, ExecutionLane, PulldPlugin } from './profile.ts'
import type {
  ConcreteAgentBackend,
  DaemonDriverStatus,
  DaemonToRelayFrame,
  JobEventPayload,
  JobSpec,
  RelayToDaemonFrame,
  SafeOutputProposal,
  SafeOutputType,
  ToolDescriptor,
} from './protocol.ts'
import type { ReviewBudgetPreview } from './review-budget.ts'
import type { PreparedSandbox, SandboxBackend } from './sandbox.ts'
import type { ScrubberOptions } from './scrubber.ts'
import type { DaemonLoginSettings } from './trust.ts'
import type { JsonObject, JsonValue, Result, TaskFailure, Usage } from './types.ts'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir, hostname as osHostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { formatOperatorContextPrompt, loadOperatorSandboxContext } from './agent-skills.ts'
import { readBaseRules } from './base-rules.ts'
import { startControlServer } from './control.ts'
import {
  decodeSealedSnapshot,
  formatSnapshotAad,
  isSealedSnapshotBuffer,
  loadE2eeKeyPair,
  openBytes,
  resolveDefaultE2eeKeyPath,
} from './crypto.ts'
import { escapeFileMentions } from './drivers/plain-prompt.ts'
import {
  buildDriverSystemPrompt,
  containsRawProposalsPayload,
  normalizeVerifyFailureSignature,
  parseProposalsFromText,
  summarizeVerifyFailure,
} from './drivers/proposals.ts'
import { keepLostText, mergeUsage, reviewConflict, runReviewTurn } from './drivers/review.ts'
import { chooseAnotherProgram, createRefusals } from './job-refusal.ts'
import { findClaudeLogin, providerCredential } from './local-readiness.ts'
import { openCodeModelRemedy, PROVIDER_MODEL_ENV_KEYS, resolveProviderModel } from './model-tier.ts'
import { isPartialReview, takePartialMark, withoutActions } from './partial-review.ts'
import { mergeDaemonProfile, resolveJobLane, resolveLaneProfile } from './profile.ts'
import {
  clampAllowedOutputsForTrustTier,
  clampAllowedToolsForTrustTier,
  clampToolDescriptorsForTrustTier,
  DAEMON_SUPERSEDED_CLOSE_CODE,
  inferBackendFromModel,
  isValidToolName,
  MAX_SNAPSHOT_BYTES,
  MAX_TOOL_ARGS_BYTES,
  MAX_TOOL_TIMEOUT_MS,
  MAX_VERIFY_OUTPUT_CHARS,
  parseJobSpec,
  parseToolResultFrame,
  PROTOCOL_VERSION,
  RELAY_CAPABILITY_ROUND_READY,
  requiresReviewVerdict,
} from './protocol.ts'
import { createReviewBudget } from './review-budget.ts'
import { alwaysHasShell, captureWorkspaceDiff, DOCKER_GUEST_AGENT_CONFIG_DIR, prepareJobSandbox, removeDockerContainer, resolveAgentTrustTier, seatbeltTrustTiers } from './sandbox.ts'
import { redactSecrets, scrubProposal, truncateOutput } from './scrubber.ts'
import { decideDaemonAccess, UNKNOWN_ORIGIN } from './trust.ts'
import { err, isJsonValue, isPlainObject, ok } from './types.ts'

const RECONNECT_MIN_MS = 1000
const RECONNECT_MAX_MS = 30_000
export const DEFAULT_DRAIN_TIMEOUT_MS = 600_000
const LAST_RESULTS_WAIT_MS = 30_000
const FORCE_CLEANUP_GRACE_MS = 5_000
const MAX_AGENT_LOG_CHARS = 8192
const MAX_JOB_COMPLETED_MESSAGE_CHARS = 4096
const DEFAULT_TOOL_CALL_TIMEOUT_MS = 35_000
const DEFAULT_RECONNECT_GRACE_MS = 30_000
const MAX_PENDING_OUTBOUND_FRAMES = 256
const MAX_LOCAL_BROKER_BODY_BYTES = MAX_TOOL_ARGS_BYTES + 2048

export const RATE_LIMIT_COOLDOWN_MS = 15 * 60 * 1000
const AUTO_PAUSE_ALL_PROVIDERS_REASON = 'All ready providers reached their usage limit.'

export interface PulldDaemonOptions {
  relayUrl: string
  token: string
  daemonId?: string
  hostname?: string
  pool?: string
  profile: DaemonProfile
  drivers: AgentDriver[]
  plugin?: PulldPlugin
  bwrapAvailable?: boolean
  sandboxBackend?: SandboxBackend
  dockerImage?: string
  requireSandbox?: boolean
  /** The result of `canCloseFiles`. It counts only for jobs without a sandbox of their own. */
  closesFiles?: boolean
  removeContainer?: (containerName: string) => Promise<boolean | void>
  containerCleanupRetryDelayMs?: number
  stateDir?: string
  /** Optional explicit Unix control socket path for local UI and control commands. */
  controlSocketPath?: string
  /** Optional inline daemon E2EE private key (`pulld_sk_v1.<base64url>`) for decrypting sealed snapshots. */
  e2eePrivateKey?: string
  /** Optional path to daemon E2EE key file (defaults to `~/.config/pulld/e2ee.key`). */
  e2eeKeyPath?: string
  isPidAlive?: (pid: number) => boolean
  env?: NodeJS.ProcessEnv
  now?: () => number
  rateLimitCooldownMs?: number
  toolCallTimeoutMs?: number
  reconnectGraceMs?: number
  drainTimeoutMs?: number
  /** How often the daemon looks for a new Claude login while there is none. */
  recheckIntervalMs?: number
  fetch?: typeof globalThis.fetch
  createWebSocket?: (url: string) => WebSocket
  onLog?: (line: string) => void
}

export interface PulldDaemonStopOptions {
  force?: boolean
  timeoutMs?: number
}

export interface DaemonControlLaneStatus {
  active: number
  maxConcurrency: number
  todayCount: number
  maxJobsPerDay: number | null
  minPriorityWhenDegraded: number | null
  paused: boolean
}

export interface DaemonControlDriverStatus {
  id: ConcreteAgentBackend
  ready: boolean
  detail?: string
  cooldownRemainingSec: number
  /** False when this daemon uses the program only for trusted jobs that change files. */
  reviews: boolean
  /** False when the program can only use the plan login of the owner, which is not for changes from outside the repository. */
  outsideChanges: boolean | 'labeled'
  /** False when a sandbox for each job hides the login from a program with a shell. */
  repairs: boolean
}

export interface DaemonControlRecentJob {
  id: string
  repo: string
  lane: ExecutionLane
  trigger: JobSpec['trigger']
  status: 'succeeded' | 'failed' | 'cancelled'
  finishedAt: number
  backend?: ConcreteAgentBackend
  message?: string
}

export interface DaemonControlStatus {
  reviewBudget?: ReviewBudgetPreview
  daemonId: string
  pool: string
  mode: DaemonMachineMode | null
  uptimeSec: number
  connected: boolean
  draining: boolean
  sandboxBackend: SandboxBackend
  /** For jobs without a sandbox of their own: whether a review starts with all other files closed. */
  closesFiles?: boolean
  activeJobs: number
  maxConcurrency: number
  allowedLanes: ExecutionLane[]
  lanes: {
    review: DaemonControlLaneStatus
    patch: DaemonControlLaneStatus
  }
  drivers: DaemonControlDriverStatus[]
  /** Accounts that the owner took off. Their changes never use the plan login. */
  planLoginNotFor: string[]
  recentJobs: DaemonControlRecentJob[]
}

export interface PulldDaemonHandle {
  stop: (reason?: string, options?: PulldDaemonStopOptions) => Promise<void>
  activeJobIds: () => string[]
  isDraining: () => boolean
  controlReady: Promise<void>
}

type ToolBrokerCallResponse
  = | { ok: true, output: string }
    | { ok: false, error: string, timedOut?: boolean }

interface PendingToolCall {
  resolve: (res: ToolBrokerCallResponse) => void
  timer: ReturnType<typeof setTimeout>
}

interface LocalToolBrokerHandle {
  config: DriverToolBrokerConfig
  close: () => Promise<void>
}

interface ActiveJobEntry {
  jobId: string
  assignmentToken?: string
  abortController: AbortController
  pids: Set<number>
  workspaceDir?: string
  stopContainers?: () => Promise<readonly string[]>
  toolBrokerToken?: string
  cancelled: boolean
  cancelReason?: string
  timedOut: boolean
  feedbackQueue: VerifyFeedback[]
  feedbackWaiter: ((feedback: VerifyFeedback | null) => void) | null
  pendingToolCalls: Map<string, PendingToolCall>
  donePromise: Promise<void>
  doneResolve: () => void
}

function extractTenantRoutingFromToken(token: string): { ownerId: string, pool?: string } | null {
  if (!token.startsWith('pt1.'))
    return null
  const parts = token.split('.')
  if (parts.length !== 3 || !parts[1])
    return null
  try {
    const padded = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padLen = (4 - (padded.length % 4)) % 4
    const decoded = JSON.parse(Buffer.from(`${padded}${'='.repeat(padLen)}`, 'base64').toString('utf8')) as unknown
    if (!isPlainObject(decoded) || typeof decoded.ownerId !== 'string' || !/^\d{1,20}$/.test(decoded.ownerId.trim()))
      return null
    const pool = typeof decoded.pool === 'string' && /^[\w.-]{1,64}$/.test(decoded.pool.trim())
      ? decoded.pool.trim()
      : undefined
    return { ownerId: decoded.ownerId.trim(), ...(pool !== undefined ? { pool } : {}) }
  }
  catch {
    return null
  }
}

export function buildDaemonWsUrl(relayUrl: string, pool?: string, token?: string): string {
  const trimmed = relayUrl.trim().replace(/\/+$/, '')
  const wsBase = trimmed
    .replace(/^https:\/\//i, 'wss://')
    .replace(/^http:\/\//i, 'ws://')
  const basePath = wsBase.endsWith('/ws/daemon') ? wsBase : `${wsBase}/ws/daemon`
  const tenantRouting = token ? extractTenantRoutingFromToken(token) : null
  const params = new URLSearchParams()
  const effectivePool = tenantRouting?.pool || pool
  if (effectivePool)
    params.set('pool', effectivePool)
  if (tenantRouting)
    params.set('ownerId', tenantRouting.ownerId)
  const qs = params.toString()
  if (!qs)
    return basePath
  const sep = basePath.includes('?') ? '&' : '?'
  return `${basePath}${sep}${qs}`
}

function decodeMessageData(data: unknown): string | null {
  if (typeof data === 'string')
    return data
  if (Buffer.isBuffer(data))
    return data.toString('utf8')
  if (data instanceof ArrayBuffer)
    return Buffer.from(data).toString('utf8')
  if (ArrayBuffer.isView(data))
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
  return null
}

function parseRelayToDaemonFrame(raw: unknown): Result<RelayToDaemonFrame, TaskFailure> {
  if (!isPlainObject(raw))
    return err({ _tag: 'Configuration', message: 'Relay frame must be an object with _tag.' })
  if (raw._tag === 'ToolResult' || (raw._tag === undefined && raw.type === 'tool.result'))
    return parseToolResultFrame(raw)
  if (typeof raw._tag !== 'string')
    return err({ _tag: 'Configuration', message: 'Relay frame must be an object with _tag.' })

  switch (raw._tag) {
    case 'RelayWelcome': {
      if (raw.version !== 1 || typeof raw.daemonId !== 'string' || typeof raw.pool !== 'string')
        return err({ _tag: 'Configuration', message: 'Invalid RelayWelcome frame.' })
      let capabilities: string[] | undefined
      if (raw.capabilities !== undefined) {
        if (!Array.isArray(raw.capabilities) || raw.capabilities.some(cap => typeof cap !== 'string' || cap.trim().length === 0))
          return err({ _tag: 'Configuration', message: 'Invalid RelayWelcome capabilities.' })
        capabilities = raw.capabilities.map(cap => cap.trim())
      }
      return ok({
        _tag: 'RelayWelcome',
        version: 1,
        daemonId: raw.daemonId,
        pool: raw.pool,
        ...(capabilities !== undefined ? { capabilities } : {}),
      })
    }
    case 'JobAssign': {
      const parsedJob = parseJobSpec(raw.job)
      if (parsedJob._tag === 'Err')
        return parsedJob
      const snapshotToken = typeof raw.snapshotToken === 'string' && raw.snapshotToken.trim().length > 0
        ? raw.snapshotToken.trim()
        : undefined
      return ok({
        _tag: 'JobAssign',
        job: parsedJob.value,
        ...(snapshotToken !== undefined ? { snapshotToken } : {}),
      })
    }
    case 'JobVerifyFeedback': {
      if (
        typeof raw.jobId !== 'string'
        || raw.jobId.length === 0
        || typeof raw.round !== 'number'
        || !Number.isSafeInteger(raw.round)
        || raw.round < 1
        || typeof raw.passed !== 'boolean'
        || typeof raw.outputTail !== 'string'
        || (raw.retryable !== undefined && typeof raw.retryable !== 'boolean')
        || (raw.passed && raw.retryable === false)
      ) {
        return err({ _tag: 'Configuration', message: 'Invalid JobVerifyFeedback frame.' })
      }
      return ok({
        _tag: 'JobVerifyFeedback',
        jobId: raw.jobId,
        round: raw.round,
        passed: raw.passed,
        outputTail: truncateOutput(raw.outputTail, MAX_VERIFY_OUTPUT_CHARS),
        ...(raw.retryable !== undefined ? { retryable: raw.retryable } : {}),
      })
    }
    case 'JobCancel': {
      if (typeof raw.jobId !== 'string' || raw.jobId.length === 0 || typeof raw.reason !== 'string')
        return err({ _tag: 'Configuration', message: 'Invalid JobCancel frame.' })
      return ok({ _tag: 'JobCancel', jobId: raw.jobId, reason: raw.reason })
    }
    case 'RelayPing': {
      if (typeof raw.ts !== 'number' || !Number.isFinite(raw.ts))
        return err({ _tag: 'Configuration', message: 'Invalid RelayPing frame.' })
      return ok({ _tag: 'RelayPing', ts: raw.ts })
    }
    case 'RelayError': {
      if (typeof raw.message !== 'string')
        return err({ _tag: 'Configuration', message: 'Invalid RelayError frame.' })
      if (raw.jobId !== undefined && typeof raw.jobId !== 'string')
        return err({ _tag: 'Configuration', message: 'Invalid RelayError jobId.' })
      return ok({
        _tag: 'RelayError',
        message: raw.message,
        ...(raw.jobId !== undefined ? { jobId: raw.jobId } : {}),
      })
    }
    default:
      return err({ _tag: 'Configuration', message: `Unsupported relay frame: ${raw._tag}.` })
  }
}

function killTrackedProcesses(pids: ReadonlySet<number>): void {
  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 0)
      continue
    try {
      process.kill(-pid, 'SIGTERM')
    }
    catch {
      // Process group may not exist or already exited; try direct PID fallback.
      try {
        process.kill(pid, 'SIGTERM')
      }
      catch {
        // Process already exited.
      }
    }
  }
}

function computeReconnectDelayMs(attempt: number): number {
  const exponential = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * (2 ** attempt))
  const jittered = Math.floor(exponential * (0.75 + Math.random() * 0.5))
  return Math.max(RECONNECT_MIN_MS, Math.min(RECONNECT_MAX_MS, jittered))
}

function validateSameOriginSnapshotUrl(relayUrl: string, snapshotUrl: string): Result<string, TaskFailure> {
  try {
    const relayOrigin = new URL(relayUrl).origin
    const parsed = new URL(snapshotUrl)
    if (parsed.origin !== relayOrigin || !/^\/v1\/snapshots\/[\w-]{4,128}$/.test(parsed.pathname)) {
      return err({ _tag: 'Authorization', message: 'Refusing snapshot download from untrusted origin or path.' })
    }
    return ok(parsed.toString())
  }
  catch {
    return err({ _tag: 'Configuration', message: 'Invalid snapshotUrl or relayUrl.' })
  }
}

async function downloadSnapshot(
  fetchImpl: typeof globalThis.fetch,
  relayUrl: string,
  snapshotUrl: string,
  token: string,
  signal: AbortSignal,
  ownership?: { daemonId?: string, jobId?: string, snapshotToken?: string },
): Promise<Result<Buffer, TaskFailure>> {
  const validated = validateSameOriginSnapshotUrl(relayUrl, snapshotUrl)
  if (validated._tag === 'Err')
    return validated

  const responseResult = await fetchImpl(validated.value, {
    headers: {
      Authorization: `Bearer ${token}`,
      ...(ownership?.daemonId ? { 'x-pulld-daemon-id': ownership.daemonId } : {}),
      ...(ownership?.jobId ? { 'x-pulld-job-id': ownership.jobId } : {}),
      ...(ownership?.snapshotToken ? { 'x-pulld-snapshot-token': ownership.snapshotToken } : {}),
    },
    redirect: 'error',
    signal,
  }).then(ok, (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    return err<TaskFailure>({ _tag: 'Transient', message: `Snapshot download failed: ${message}` })
  })
  if (responseResult._tag === 'Err')
    return responseResult

  const response = responseResult.value
  if (!response.ok) {
    return err({
      _tag: 'Transient',
      message: `Snapshot download failed with HTTP ${response.status}.`,
    })
  }

  const contentLengthHeader = response.headers?.get('content-length')
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader)
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_SNAPSHOT_BYTES) {
      return err({
        _tag: 'Permanent',
        message: `Snapshot size (${declaredBytes} bytes) exceeds ${MAX_SNAPSHOT_BYTES} byte limit.`,
      })
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    while (true) {
      const step = await reader.read().then(ok, (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        return err<TaskFailure>({ _tag: 'Transient', message: `Snapshot stream error: ${message}` })
      })
      if (step._tag === 'Err')
        return step
      if (step.value.done)
        break
      const chunk = step.value.value
      totalBytes += chunk.byteLength
      if (totalBytes > MAX_SNAPSHOT_BYTES) {
        await reader.cancel().catch(() => {
          // Stream cancellation failure is safe to ignore after size limit rejection.
        })
        return err({
          _tag: 'Permanent',
          message: `Snapshot exceeds ${MAX_SNAPSHOT_BYTES} byte limit.`,
        })
      }
      chunks.push(chunk)
    }
    return ok(Buffer.concat(chunks, totalBytes))
  }

  const bufResult = await response.arrayBuffer().then(
    ab => ok(Buffer.from(ab)),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      return err<TaskFailure>({ _tag: 'Transient', message: `Snapshot read error: ${message}` })
    },
  )
  if (bufResult._tag === 'Err')
    return bufResult
  if (bufResult.value.byteLength > MAX_SNAPSHOT_BYTES) {
    return err({
      _tag: 'Permanent',
      message: `Snapshot exceeds ${MAX_SNAPSHOT_BYTES} byte limit.`,
    })
  }
  return bufResult
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Strips job sandbox workspace and root temp directory prefixes from log summaries. */
export function stripSandboxPathsFromSummary(summary: string, workspaceDir: string): string {
  const cleanWorkspace = workspaceDir.replace(/[\\/]+$/, '')
  if (!cleanWorkspace)
    return summary

  let out = summary
    .replaceAll(`${cleanWorkspace}/`, '')
    .replaceAll(`${cleanWorkspace}\\`, '')
    .replace(new RegExp(`${escapeRegexLiteral(cleanWorkspace)}(?![\\w.-])`, 'g'), '.')

  const rootDir = dirname(cleanWorkspace).replace(/[\\/]+$/, '')
  if (rootDir.length > 1 && rootDir !== cleanWorkspace) {
    out = out
      .replaceAll(`${rootDir}/`, '')
      .replaceAll(`${rootDir}\\`, '')
      .replace(new RegExp(`${escapeRegexLiteral(rootDir)}(?![\\w.-])`, 'g'), '.')
  }

  return out
}

function buildSystemPrompt(
  job: JobSpec,
  allowedOutputs: readonly SafeOutputType[],
  allowedTools: readonly string[],
  toolDescriptors: readonly ToolDescriptor[],
  maxToolCalls?: number,
  extraRules?: string,
): string {
  return buildDriverSystemPrompt(
    {
      ...job,
      allowedOutputs: [...allowedOutputs],
      ...(allowedTools.length > 0 ? { allowedTools: [...allowedTools] } : {}),
      ...(toolDescriptors.length > 0 ? { toolDescriptors: [...toolDescriptors] } : {}),
    },
    extraRules,
    maxToolCalls !== undefined ? { maxToolCalls } : undefined,
  )
}

function timingSafeSecretEqual(provided: string, expected: string): boolean {
  const hashA = createHash('sha256').update(provided).digest()
  const hashB = createHash('sha256').update(expected).digest()
  return timingSafeEqual(hashA, hashB)
}

function writeJsonResponse(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(payload)
}

function readHttpJsonBody(req: IncomingMessage, maxBytes: number): Promise<Result<JsonObject, { status: number, message: string }>> {
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let done = false

    const finish = (res: Result<JsonObject, { status: number, message: string }>): void => {
      if (done)
        return
      done = true
      resolvePromise(res)
    }

    req.on('data', (chunk: Buffer) => {
      if (done)
        return
      totalBytes += chunk.byteLength
      if (totalBytes > maxBytes) {
        finish(err({ status: 413, message: 'Request body too large.' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })

    req.on('error', () => {
      finish(err({ status: 400, message: 'Failed to read request body.' }))
    })

    req.on('end', () => {
      const raw = Buffer.concat(chunks, totalBytes).toString('utf8')
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      }
      catch {
        finish(err({ status: 400, message: 'Request body must be valid JSON.' }))
        return
      }
      if (!isPlainObject(parsed) || !isJsonValue(parsed)) {
        finish(err({ status: 400, message: 'Request body must be a JSON object.' }))
        return
      }
      finish(ok(parsed as JsonObject))
    })
  })
}

export function startPulldDaemon(options: PulldDaemonOptions): PulldDaemonHandle {
  const effectiveProfile = mergeDaemonProfile(options.profile, options.plugin?.profileOverride)
  const daemonId = options.daemonId ?? `pulld-${osHostname()}-${randomUUID().slice(0, 8)}`
  const instanceId = randomUUID()
  const host = options.hostname ?? osHostname()
  const fetchImpl = options.fetch ?? globalThis.fetch
  const env = options.env ?? process.env
  const now = options.now ?? Date.now
  const rateLimitCooldownMs = options.rateLimitCooldownMs ?? RATE_LIMIT_COOLDOWN_MS
  const toolCallTimeoutMs = options.toolCallTimeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS
  const wsFactory = options.createWebSocket ?? ((url: string) => new WebSocket(url))
  const effectivePool = options.pool ?? effectiveProfile.pool
  const wsUrl = buildDaemonWsUrl(options.relayUrl, effectivePool, options.token)
  const daemonPrivateDetails: string[] = [...effectiveProfile.privateDetails]
  const registerDaemonPrivateDetail = (value: string | undefined): void => {
    const trimmed = value?.trim()
    if (trimmed && !daemonPrivateDetails.includes(trimmed))
      daemonPrivateDetails.push(trimmed)
  }
  registerDaemonPrivateDetail(options.e2eePrivateKey)
  registerDaemonPrivateDetail(env.PULLD_E2EE_PRIVATE_KEY)
  const scrubberOpts: ScrubberOptions = { privateDetails: daemonPrivateDetails }

  const activeJobs = new Map<string, ActiveJobEntry>()
  const driverStatuses = new Map<ConcreteAgentBackend, DaemonDriverStatus>()
  const driverCooldownUntil = new Map<ConcreteAgentBackend, number>()
  /** What each provider said about its last limit. */
  const driverLimits = new Map<ConcreteAgentBackend, Pick<TaskFailure, 'limitConfirmed' | 'retryAt'>>()
  const startedAtMs = now()
  const activeByLane: Record<ExecutionLane, number> = { review: 0, patch: 0 }
  const unclaimedActiveByLane: Record<ExecutionLane, number> = { review: 0, patch: 0 }
  const pausedLanes = new Set<ExecutionLane>()
  if (resolveLaneProfile(effectiveProfile, 'review').paused)
    pausedLanes.add('review')
  if (resolveLaneProfile(effectiveProfile, 'patch').paused)
    pausedLanes.add('patch')
  let lanePauseReason: string | undefined
  const recentJobs: DaemonControlRecentJob[] = []

  const resolveDaemonE2eePrivateKey = async (): Promise<Result<string, TaskFailure>> => {
    const inlineKey = options.e2eePrivateKey?.trim() || env.PULLD_E2EE_PRIVATE_KEY?.trim()
    if (inlineKey) {
      registerDaemonPrivateDetail(inlineKey)
      return ok(inlineKey)
    }
    const keyPath = options.e2eeKeyPath?.trim() || env.PULLD_E2EE_KEY_PATH?.trim() || resolveDefaultE2eeKeyPath(env)
    const loaded = await loadE2eeKeyPair(keyPath)
    if (loaded._tag === 'Err')
      return loaded
    if (!loaded.value) {
      return err({
        _tag: 'Authorization',
        message: `Snapshot is end-to-end encrypted, but no daemon E2EE key was found at "${keyPath}". Run "pulld login" or configure e2eeKeyPath.`,
      })
    }
    registerDaemonPrivateDetail(loaded.value.privateKey)
    return ok(loaded.value.privateKey)
  }

  let currentWs: WebSocket | null = null
  let connectedPool: string | undefined
  let helloSent = false
  let toldNoReviews = false
  let relaySupportsRoundReady = false
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let disconnectGraceTimer: ReturnType<typeof setTimeout> | null = null
  let reconnectAttempt = 0
  let draining = false
  let stopped = false
  let stopPromise: Promise<void> | null = null
  let forceAbortReason: string | undefined
  let forceAbortTrigger: ((reason: string) => void) | null = null
  let pendingFlushWaiter: (() => void) | null = null
  const reconnectGraceMs = Math.max(0, options.reconnectGraceMs ?? DEFAULT_RECONNECT_GRACE_MS)
  const drainTimeoutMs = Math.max(0, options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS)
  const pendingOutboundFrames: DaemonToRelayFrame[] = []

  const log = (message: string): void => {
    options.onLog?.(redactSecrets(message, scrubberOpts))
  }

  const clearDisconnectGraceTimer = (): void => {
    if (disconnectGraceTimer !== null) {
      clearTimeout(disconnectGraceTimer)
      disconnectGraceTimer = null
    }
  }

  const MAX_CONTAINER_CLEANUP_RETRIES = 5
  const DOCKER_CONTAINER_ID_RE = /^[a-z0-9][\w.-]{0,127}$/i
  const containerCleanupRetryDelayMs = Math.max(10, options.containerCleanupRetryDelayMs ?? 2_000)
  interface PersistedPendingContainer {
    containerId: string
    ownerPid: number
    daemonId: string
  }
  const checkPidAlive = options.isPidAlive ?? ((pid: number): boolean => {
    if (!Number.isSafeInteger(pid) || pid <= 0)
      return false
    try {
      process.kill(pid, 0)
      return true
    }
    catch (error: unknown) {
      return (error as { code?: unknown } | null)?.code === 'EPERM'
    }
  })
  const parsePersistedPendingContainers = (raw: string): PersistedPendingContainer[] => {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    }
    catch {
      return []
    }
    if (!Array.isArray(parsed))
      return []
    const entries: PersistedPendingContainer[] = []
    for (const item of parsed) {
      if (typeof item === 'string' && DOCKER_CONTAINER_ID_RE.test(item.trim())) {
        entries.push({ containerId: item.trim(), ownerPid: 0, daemonId: '' })
      }
      else if (
        isPlainObject(item)
        && typeof item.containerId === 'string'
        && DOCKER_CONTAINER_ID_RE.test(item.containerId.trim())
        && typeof item.ownerPid === 'number'
        && Number.isSafeInteger(item.ownerPid)
        && item.ownerPid >= 0
      ) {
        entries.push({
          containerId: item.containerId.trim(),
          ownerPid: item.ownerPid,
          daemonId: typeof item.daemonId === 'string' ? item.daemonId : '',
        })
      }
    }
    return entries
  }
  const pendingContainerCleanups = new Map<string, { stopContainers: () => Promise<readonly string[]>, attempts: number }>()
  const persistedPendingContainers = new Map<string, PersistedPendingContainer>()
  const removeContainerFn = options.removeContainer ?? (name => removeDockerContainer(name, undefined, options.env))
  const effectiveStateDir = options.stateDir?.trim()
    || (options.sandboxBackend === 'docker'
      ? join(options.env?.XDG_STATE_HOME?.trim() || join(options.env?.HOME?.trim() || homedir(), '.local', 'state'), 'pulld')
      : undefined)
  const pendingContainersFilePath = effectiveStateDir
    ? join(effectiveStateDir, 'pending-containers.json')
    : undefined
  const laneUsageFilePath = effectiveStateDir
    ? join(effectiveStateDir, 'lane-usage.json')
    : undefined
  const lanePauseStateFilePath = effectiveStateDir
    ? join(effectiveStateDir, 'paused-lanes.json')
    : undefined
  let containerCleanupRetryTimer: ReturnType<typeof setTimeout> | null = null
  let loggedStateDirReadOnly = false
  let loggedLaneUsageReadOnly = false
  let loggedLanePauseStateReadOnly = false

  interface PersistedLanePauseState {
    paused: ExecutionLane[]
    reason?: string
  }
  const parseLanePauseStateFile = (raw: string): PersistedLanePauseState => {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    }
    catch {
      return { paused: [] }
    }
    if (!isPlainObject(parsed) || !Array.isArray(parsed.paused))
      return { paused: [] }
    const paused: ExecutionLane[] = []
    for (const item of parsed.paused) {
      if (typeof item !== 'string' || (item !== 'review' && item !== 'patch') || paused.includes(item))
        continue
      paused.push(item)
    }
    const reason = typeof parsed.reason === 'string' && parsed.reason.trim() && parsed.reason.trim().length <= 256
      ? parsed.reason.trim()
      : undefined
    return {
      paused,
      ...(reason !== undefined ? { reason } : {}),
    }
  }
  if (lanePauseStateFilePath) {
    try {
      const existingRaw = readFileSync(lanePauseStateFilePath, 'utf8')
      const persisted = parseLanePauseStateFile(existingRaw)
      for (const lane of persisted.paused)
        pausedLanes.add(lane)
      if (persisted.paused.length > 0 && persisted.reason !== undefined)
        lanePauseReason = persisted.reason
    }
    catch {
      // File does not exist yet or cannot be read; keep profile and in-memory lane pause state.
    }
  }
  const pausedLaneList = (): ExecutionLane[] => (['review', 'patch'] as const).filter(lane => pausedLanes.has(lane))
  const persistLanePauseStateAtomic = (): void => {
    if (!lanePauseStateFilePath || !effectiveStateDir)
      return
    const paused = pausedLaneList()
    let tmpPath: string | null = null
    try {
      if (paused.length === 0) {
        rmSync(lanePauseStateFilePath, { force: true })
        return
      }
      mkdirSync(effectiveStateDir, { recursive: true, mode: 0o700 })
      try {
        chmodSync(effectiveStateDir, 0o700)
      }
      catch {
        // Best-effort directory permissions enforcement.
      }
      const payload: PersistedLanePauseState = {
        paused,
        ...(lanePauseReason !== undefined ? { reason: lanePauseReason } : {}),
      }
      tmpPath = `${lanePauseStateFilePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
      chmodSync(tmpPath, 0o600)
      renameSync(tmpPath, lanePauseStateFilePath)
      tmpPath = null
    }
    catch (error: unknown) {
      if (tmpPath) {
        try {
          rmSync(tmpPath, { force: true })
        }
        catch {
          // Best-effort cleanup of temp file after failed atomic rename.
        }
      }
      if (!loggedLanePauseStateReadOnly) {
        loggedLanePauseStateReadOnly = true
        const message = error instanceof Error ? error.message : String(error)
        log(`Unable to persist lane pause state in "${effectiveStateDir}" (${message}); continuing in memory.`)
      }
    }
  }

  const utcDateKey = (timestampMs: number): string => new Date(timestampMs).toISOString().slice(0, 10)
  const laneUsageByDate = new Map<string, { review: number, patch: number }>()
  const parseLaneUsageFile = (raw: string): Record<string, { review: number, patch: number }> => {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    }
    catch {
      return {}
    }
    if (!isPlainObject(parsed))
      return {}
    const out: Record<string, { review: number, patch: number }> = {}
    for (const [dateKey, value] of Object.entries(parsed)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || !isPlainObject(value))
        continue
      const review = typeof value.review === 'number' && Number.isSafeInteger(value.review) && value.review >= 0 ? value.review : 0
      const patch = typeof value.patch === 'number' && Number.isSafeInteger(value.patch) && value.patch >= 0 ? value.patch : 0
      out[dateKey] = { review, patch }
    }
    return out
  }
  if (laneUsageFilePath) {
    try {
      const existingRaw = readFileSync(laneUsageFilePath, 'utf8')
      for (const [dateKey, counts] of Object.entries(parseLaneUsageFile(existingRaw)))
        laneUsageByDate.set(dateKey, counts)
    }
    catch {
      // File does not exist yet or cannot be read; start with empty daily counters.
    }
  }
  const getTodayLaneCount = (lane: ExecutionLane): number => {
    const key = utcDateKey(now())
    return laneUsageByDate.get(key)?.[lane] ?? 0
  }
  const persistLaneUsageAtomic = (): void => {
    if (!laneUsageFilePath || !effectiveStateDir)
      return
    const sortedKeys = [...laneUsageByDate.keys()].sort()
    while (sortedKeys.length > 14) {
      const oldest = sortedKeys.shift()
      if (oldest)
        laneUsageByDate.delete(oldest)
    }
    const payload: Record<string, { review: number, patch: number }> = {}
    for (const key of sortedKeys) {
      const entry = laneUsageByDate.get(key)
      if (entry)
        payload[key] = entry
    }
    let tmpPath: string | null = null
    try {
      mkdirSync(effectiveStateDir, { recursive: true, mode: 0o700 })
      try {
        chmodSync(effectiveStateDir, 0o700)
      }
      catch {
        // Best-effort directory permissions enforcement.
      }
      tmpPath = `${laneUsageFilePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
      chmodSync(tmpPath, 0o600)
      renameSync(tmpPath, laneUsageFilePath)
      tmpPath = null
    }
    catch (error: unknown) {
      if (tmpPath) {
        try {
          rmSync(tmpPath, { force: true })
        }
        catch {
          // Best-effort cleanup of temp file after failed atomic rename.
        }
      }
      if (!loggedLaneUsageReadOnly) {
        loggedLaneUsageReadOnly = true
        const message = error instanceof Error ? error.message : String(error)
        log(`Unable to persist daily lane usage in "${effectiveStateDir}" (${message}); continuing in memory.`)
      }
    }
  }
  const incrementTodayLaneCount = (lane: ExecutionLane): number => {
    const key = utcDateKey(now())
    const current = laneUsageByDate.get(key) ?? { review: 0, patch: 0 }
    const updated = {
      review: current.review + (lane === 'review' ? 1 : 0),
      patch: current.patch + (lane === 'patch' ? 1 : 0),
    }
    laneUsageByDate.set(key, updated)
    persistLaneUsageAtomic()
    return updated[lane]
  }
  const recordRecentJob = (item: DaemonControlRecentJob): void => {
    recentJobs.push(item)
    if (recentJobs.length > 5)
      recentJobs.splice(0, recentJobs.length - 5)
  }

  const clearContainerCleanupRetryTimer = (): void => {
    if (containerCleanupRetryTimer !== null) {
      clearTimeout(containerCleanupRetryTimer)
      containerCleanupRetryTimer = null
    }
  }

  const persistPendingContainersAtomic = (): void => {
    if (!pendingContainersFilePath || !effectiveStateDir)
      return
    const merged = new Map<string, PersistedPendingContainer>()
    try {
      const existingRaw = readFileSync(pendingContainersFilePath, 'utf8')
      for (const entry of parsePersistedPendingContainers(existingRaw)) {
        if (entry.ownerPid !== process.pid && entry.ownerPid > 0 && checkPidAlive(entry.ownerPid))
          merged.set(entry.containerId, entry)
      }
    }
    catch {
      // File does not exist yet or cannot be read; start from in-memory map.
    }
    for (const [id, entry] of persistedPendingContainers.entries())
      merged.set(id, entry)
    const records = [...merged.values()]
    let tmpPath: string | null = null
    try {
      if (records.length === 0) {
        rmSync(pendingContainersFilePath, { force: true })
        return
      }
      mkdirSync(effectiveStateDir, { recursive: true, mode: 0o700 })
      tmpPath = `${pendingContainersFilePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
      writeFileSync(tmpPath, `${JSON.stringify(records, null, 2)}\n`, { mode: 0o600 })
      chmodSync(tmpPath, 0o600)
      renameSync(tmpPath, pendingContainersFilePath)
      tmpPath = null
    }
    catch (error: unknown) {
      if (tmpPath) {
        try {
          rmSync(tmpPath, { force: true })
        }
        catch {
          // Best-effort cleanup of temp file after failed atomic rename.
        }
      }
      if (!loggedStateDirReadOnly) {
        loggedStateDirReadOnly = true
        const message = error instanceof Error ? error.message : String(error)
        log(`Unable to persist pending Docker container list in "${effectiveStateDir}" (${message}); continuing in memory.`)
      }
    }
  }

  const recordScheduledContainer = (containerId: string): void => {
    persistedPendingContainers.set(containerId, {
      containerId,
      ownerPid: process.pid,
      daemonId,
    })
    persistPendingContainersAtomic()
  }

  const retryPendingContainerCleanups = async (): Promise<void> => {
    if (pendingContainerCleanups.size === 0)
      return
    const snapshot = [...pendingContainerCleanups.entries()]
    const stoppers = new Set<() => Promise<readonly string[]>>()
    for (const [, item] of snapshot)
      stoppers.add(item.stopContainers)
    const stillRemaining = new Set<string>()
    for (const stopper of stoppers) {
      const remaining = await stopper().catch(() => snapshot
        .filter(([, item]) => item.stopContainers === stopper)
        .map(([id]) => id))
      for (const id of remaining)
        stillRemaining.add(id)
    }
    const exhausted: string[] = []
    let persistedChanged = false
    for (const [id, item] of snapshot) {
      if (pendingContainerCleanups.get(id) !== item)
        continue
      if (!stillRemaining.has(id)) {
        pendingContainerCleanups.delete(id)
        if (persistedPendingContainers.delete(id))
          persistedChanged = true
        continue
      }
      item.attempts += 1
      if (item.attempts >= MAX_CONTAINER_CLEANUP_RETRIES) {
        pendingContainerCleanups.delete(id)
        exhausted.push(id)
        if (!persistedPendingContainers.has(id)) {
          persistedPendingContainers.set(id, { containerId: id, ownerPid: process.pid, daemonId })
          persistedChanged = true
        }
      }
    }
    if (exhausted.length > 0) {
      persistedChanged = true
      log(`Docker container removal failed after ${MAX_CONTAINER_CLEANUP_RETRIES} retries (${exhausted.join(', ')}). Persisted for next restart; run "docker rm -f ${exhausted.join(' ')}" to remove now.`)
    }
    if (persistedChanged)
      persistPendingContainersAtomic()
    if (pendingContainerCleanups.size > 0 && !stopped)
      scheduleContainerCleanupRetry()
  }

  function scheduleContainerCleanupRetry(): void {
    if (stopped || containerCleanupRetryTimer !== null || pendingContainerCleanups.size === 0)
      return
    containerCleanupRetryTimer = setTimeout(() => {
      containerCleanupRetryTimer = null
      void retryPendingContainerCleanups()
    }, containerCleanupRetryDelayMs)
    containerCleanupRetryTimer.unref()
  }

  const loadAndSweepPersistedContainers = async (): Promise<void> => {
    if (!pendingContainersFilePath)
      return
    const raw = await readFile(pendingContainersFilePath, 'utf8').catch(() => null)
    if (!raw)
      return
    const entries = parsePersistedPendingContainers(raw)
    if (entries.length === 0)
      return
    const orphanedIds: string[] = []
    for (const entry of entries) {
      // Never sweep containers owned by a still-running sibling daemon process.
      if (entry.ownerPid > 0 && checkPidAlive(entry.ownerPid))
        continue
      const id = entry.containerId
      orphanedIds.push(id)
      persistedPendingContainers.set(id, entry)
      if (!pendingContainerCleanups.has(id)) {
        pendingContainerCleanups.set(id, {
          stopContainers: async () => {
            try {
              const removed = await removeContainerFn(id)
              return removed === false ? [id] : []
            }
            catch {
              return [id]
            }
          },
          attempts: 0,
        })
      }
    }
    if (orphanedIds.length === 0)
      return
    log(`Sweeping ${orphanedIds.length} orphaned Docker container(s) from dead daemon run: ${orphanedIds.join(', ')}.`)
    await retryPendingContainerCleanups()
  }

  const cleanupSandboxWithRetry = async (
    targetSandbox: PreparedSandbox,
    jobId: string,
    contextLabel: string,
  ): Promise<void> => {
    const trackedBeforeCleanup = [...targetSandbox.dockerContainers]
    await targetSandbox.cleanup().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      log(`Sandbox cleanup failed ${contextLabel} for job ${jobId}: ${message}`)
    })
    const remainingSet = new Set(targetSandbox.dockerContainers)
    let persistedChanged = false
    for (const id of trackedBeforeCleanup) {
      if (!remainingSet.has(id) && persistedPendingContainers.delete(id))
        persistedChanged = true
    }
    if (targetSandbox.dockerContainers.length > 0) {
      for (const id of targetSandbox.dockerContainers) {
        pendingContainerCleanups.set(id, {
          stopContainers: targetSandbox.stopContainers,
          attempts: 0,
        })
        if (!persistedPendingContainers.has(id)) {
          persistedPendingContainers.set(id, { containerId: id, ownerPid: process.pid, daemonId })
          persistedChanged = true
        }
      }
      if (persistedChanged)
        persistPendingContainersAtomic()
      log(`Scheduling retry to remove Docker container(s) for job ${jobId}: ${targetSandbox.dockerContainers.join(', ')}.`)
      scheduleContainerCleanupRetry()
      return
    }
    if (persistedChanged)
      persistPendingContainersAtomic()
  }

  const bufferOutboundFrame = (frame: DaemonToRelayFrame): void => {
    if (stopped)
      return
    if (frame._tag !== 'DaemonEvent' && frame._tag !== 'ToolRequest')
      return
    if (pendingOutboundFrames.length >= MAX_PENDING_OUTBOUND_FRAMES) {
      const droppableIdx = pendingOutboundFrames.findIndex(
        item => item._tag === 'DaemonEvent' && item.event.type === 'agent.log',
      )
      if (droppableIdx >= 0)
        pendingOutboundFrames.splice(droppableIdx, 1)
      else if (frame._tag === 'DaemonEvent' && frame.event.type === 'agent.log')
        return
    }
    pendingOutboundFrames.push(frame)
  }

  const flushPendingOutboundFrames = (): void => {
    const ws = currentWs
    if (!ws || ws.readyState !== 1 || !helloSent)
      return
    while (pendingOutboundFrames.length > 0 && ws.readyState === 1) {
      const next = pendingOutboundFrames[0]!
      try {
        ws.send(JSON.stringify(next))
        pendingOutboundFrames.shift()
      }
      catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error)
        log(`Failed to flush buffered frame ${next._tag}: ${msg}`)
        break
      }
    }
    if (pendingOutboundFrames.length === 0 && pendingFlushWaiter) {
      const wake = pendingFlushWaiter
      pendingFlushWaiter = null
      wake()
    }
  }

  const sendFrame = (frame: DaemonToRelayFrame): void => {
    const isHandshake = frame._tag === 'DaemonHello' || frame._tag === 'DaemonPong'
    if (!currentWs || currentWs.readyState !== 1 || (!isHandshake && !helloSent)) {
      bufferOutboundFrame(frame)
      return
    }
    try {
      currentWs.send(JSON.stringify(frame))
    }
    catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      log(`Failed to send frame ${frame._tag}: ${msg}`)
      bufferOutboundFrame(frame)
    }
  }

  const publishLanePauseState = (): void => {
    persistLanePauseStateAtomic()
    if (!helloSent || !currentWs || currentWs.readyState !== 1)
      return
    sendFrame({
      _tag: 'DaemonLanes',
      pausedLanes: pausedLaneList(),
      ...(lanePauseReason !== undefined ? { pauseReason: lanePauseReason } : {}),
    })
  }

  const getJobScrubberOpts = (jobId: string): ScrubberOptions => {
    const token = activeJobs.get(jobId)?.toolBrokerToken
    if (!token)
      return scrubberOpts
    return {
      privateDetails: [...(scrubberOpts.privateDetails ?? []), token],
    }
  }

  const emitJobEvent = (
    jobId: string,
    event: JobEventPayload,
    scrubberOverride?: ScrubberOptions,
    assignmentTokenOverride?: string,
  ): void => {
    const jobScrubber = scrubberOverride ?? getJobScrubberOpts(jobId)
    const effectiveAssignmentToken = assignmentTokenOverride ?? activeJobs.get(jobId)?.assignmentToken
    let scrubbed: JobEventPayload = event
    if (event.type === 'agent.log') {
      const workspaceDir = activeJobs.get(jobId)?.workspaceDir
      const relativeSummary = workspaceDir
        ? stripSandboxPathsFromSummary(event.summary, workspaceDir)
        : event.summary
      scrubbed = {
        ...event,
        summary: truncateOutput(redactSecrets(relativeSummary, jobScrubber), MAX_AGENT_LOG_CHARS),
      }
    }
    else if (event.type === 'job.proposal') {
      scrubbed = {
        ...event,
        proposal: scrubProposal(event.proposal, jobScrubber),
      }
    }
    else if (event.type === 'job.completed' && event.message !== undefined) {
      scrubbed = {
        ...event,
        message: truncateOutput(redactSecrets(event.message, jobScrubber), MAX_JOB_COMPLETED_MESSAGE_CHARS),
      }
    }
    sendFrame({
      _tag: 'DaemonEvent',
      jobId,
      ...(effectiveAssignmentToken !== undefined ? { assignmentToken: effectiveAssignmentToken } : {}),
      event: scrubbed,
    })
  }

  const resolveAllPendingToolCalls = (entry: ActiveJobEntry, error: string): void => {
    for (const [callId, pending] of entry.pendingToolCalls) {
      clearTimeout(pending.timer)
      entry.pendingToolCalls.delete(callId)
      pending.resolve({ ok: false, error })
    }
  }

  const startLocalToolBroker = async (
    entry: ActiveJobEntry,
    allowedTools: readonly string[],
    toolDescriptors: readonly ToolDescriptor[] = [],
    socketDir?: string,
  ): Promise<LocalToolBrokerHandle> => {
    const token = randomBytes(32).toString('hex')
    entry.toolBrokerToken = token
    const allowedSet = new Set(allowedTools)
    const descriptorByName = new Map<string, ToolDescriptor>(
      toolDescriptors.map(descriptor => [descriptor.name, descriptor]),
    )

    const handleRequest = (req: IncomingMessage, res: ServerResponse): void => {
      const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : ''
      const bearerMatch = /^Bearer\s+(\S+)$/i.exec(authHeader)
      if (!bearerMatch?.[1] || !timingSafeSecretEqual(bearerMatch[1], token)) {
        writeJsonResponse(res, 401, { ok: false, error: 'Unauthorized.' })
        return
      }

      const urlPath = (req.url ?? '/').split('?')[0] ?? '/'
      if (urlPath === '/tools') {
        if (req.method !== 'GET') {
          writeJsonResponse(res, 405, { ok: false, error: 'Method not allowed.' })
          return
        }
        writeJsonResponse(res, 200, { ok: true, tools: [...allowedTools], descriptors: [...toolDescriptors] })
        return
      }

      if (urlPath !== '/call') {
        writeJsonResponse(res, 404, { ok: false, error: 'Not found.' })
        return
      }

      if (req.method !== 'POST') {
        writeJsonResponse(res, 405, { ok: false, error: 'Method not allowed.' })
        return
      }

      void readHttpJsonBody(req, MAX_LOCAL_BROKER_BODY_BYTES).then((bodyRes) => {
        if (bodyRes._tag === 'Err') {
          writeJsonResponse(res, bodyRes.error.status, { ok: false, error: bodyRes.error.message })
          return
        }
        const body = bodyRes.value
        const toolName = typeof body.tool === 'string' ? body.tool.trim() : ''
        if (!isValidToolName(toolName)) {
          writeJsonResponse(res, 400, { ok: false, error: 'Invalid tool name.' })
          return
        }
        if (!allowedSet.has(toolName)) {
          writeJsonResponse(res, 403, { ok: false, error: `Tool "${toolName}" is not allowed for this job.` })
          return
        }

        const rawArgs = body.args === undefined ? {} : body.args
        if (!isPlainObject(rawArgs) || !isJsonValue(rawArgs)) {
          writeJsonResponse(res, 400, { ok: false, error: 'Tool args must be a JSON object.' })
          return
        }
        if (JSON.stringify(rawArgs).length > MAX_TOOL_ARGS_BYTES) {
          writeJsonResponse(res, 413, { ok: false, error: `Tool args exceed ${MAX_TOOL_ARGS_BYTES} char limit.` })
          return
        }

        if (entry.cancelled || entry.timedOut || entry.abortController.signal.aborted) {
          writeJsonResponse(res, 503, { ok: false, error: 'Job is no longer active.' })
          return
        }
        if (!currentWs || currentWs.readyState !== 1) {
          writeJsonResponse(res, 503, { ok: false, error: 'Relay connection is not available.' })
          return
        }

        const callId = randomUUID()
        const descriptorTimeoutMs = descriptorByName.get(toolName)?.timeoutMs
        const effectiveToolTimeoutMs = descriptorTimeoutMs !== undefined
          ? Math.min(MAX_TOOL_TIMEOUT_MS, Math.max(1, descriptorTimeoutMs))
          : Math.min(MAX_TOOL_TIMEOUT_MS, Math.max(1, toolCallTimeoutMs))
        const responsePromise = new Promise<ToolBrokerCallResponse>((resolveCall) => {
          const timer = setTimeout(() => {
            entry.pendingToolCalls.delete(callId)
            resolveCall({
              ok: false,
              error: `Tool "${toolName}" timed out after ${effectiveToolTimeoutMs}ms.`,
              timedOut: true,
            })
          }, effectiveToolTimeoutMs)
          entry.pendingToolCalls.set(callId, { resolve: resolveCall, timer })
        })

        sendFrame({
          _tag: 'ToolRequest',
          type: 'tool.request',
          jobId: entry.jobId,
          callId,
          tool: toolName,
          args: rawArgs as JsonObject,
        })

        void responsePromise.then((outcome) => {
          if (outcome.ok) {
            writeJsonResponse(res, 200, { ok: true, output: outcome.output })
          }
          else {
            const status = outcome.timedOut ? 504 : 200
            writeJsonResponse(res, status, { ok: false, error: outcome.error })
          }
        })
      })
    }

    let unixServer: Server | null = null
    let tcpServer: Server | null = null
    let socketPath: string | undefined
    let url: string | undefined
    let fallbackSocketDir: string | undefined

    if (process.platform !== 'win32') {
      const preferredSocketPath = socketDir ? join(socketDir, 'tool-broker.sock') : undefined
      if (preferredSocketPath && Buffer.byteLength(preferredSocketPath, 'utf8') <= 96) {
        socketPath = preferredSocketPath
      }
      else {
        fallbackSocketDir = await mkdtemp(join(tmpdir(), 'pulld-tb-'))
        await chmod(fallbackSocketDir, 0o700)
        socketPath = join(fallbackSocketDir, 'tool-broker.sock')
      }

      const candidateUnixServer = createServer(handleRequest)
      try {
        await new Promise<void>((resolveListen, rejectListen) => {
          candidateUnixServer.once('error', rejectListen)
          candidateUnixServer.listen(socketPath, () => {
            candidateUnixServer.off('error', rejectListen)
            resolveListen()
          })
        })
        await chmod(socketPath, 0o600)
        unixServer = candidateUnixServer
      }
      catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        log(`Failed to bind Unix domain socket tool broker at ${socketPath}; falling back to loopback HTTP: ${message}`)
        await rm(socketPath, { force: true }).catch(() => {
          // Best-effort cleanup of failed Unix socket path.
        })
        if (fallbackSocketDir) {
          await rm(fallbackSocketDir, { recursive: true, force: true }).catch(() => {
            // Best-effort cleanup of fallback Unix socket directory.
          })
          fallbackSocketDir = undefined
        }
        socketPath = undefined
      }
    }

    if (!unixServer) {
      const candidateTcpServer = createServer(handleRequest)
      await new Promise<void>((resolveListen, rejectListen) => {
        candidateTcpServer.once('error', rejectListen)
        candidateTcpServer.listen(0, '127.0.0.1', () => {
          candidateTcpServer.off('error', rejectListen)
          resolveListen()
        })
      })
      const addr = candidateTcpServer.address()
      if (!addr || typeof addr === 'string') {
        await new Promise<void>(resolveClose => candidateTcpServer.close(() => resolveClose()))
        throw new Error('Failed to bind local tool broker on loopback port.')
      }
      tcpServer = candidateTcpServer
      url = `http://127.0.0.1:${addr.port}`
    }

    const closeServer = (srv: Server): Promise<void> =>
      new Promise<void>((resolveClose) => {
        srv.closeAllConnections?.()
        srv.close(() => resolveClose())
      })

    return {
      config: {
        ...(url !== undefined ? { url } : {}),
        ...(socketPath !== undefined ? { socketPath } : {}),
        token,
        allowedTools: [...allowedTools],
      },
      close: async () => {
        const closing: Array<Promise<void>> = []
        if (tcpServer)
          closing.push(closeServer(tcpServer))
        if (unixServer)
          closing.push(closeServer(unixServer))
        await Promise.all(closing)
        if (socketPath) {
          await rm(socketPath, { force: true }).catch(() => {
            // Best-effort cleanup of Unix domain socket file.
          })
        }
        if (fallbackSocketDir) {
          await rm(fallbackSocketDir, { recursive: true, force: true }).catch(() => {
            // Best-effort cleanup of fallback Unix socket directory.
          })
        }
      },
    }
  }

  const outerSandboxRaw = env.PULLD_OUTER_SANDBOX?.trim().toLowerCase()
  const inOuterSandbox = outerSandboxRaw === '1' || outerSandboxRaw === 'true'
  // A job that only reads gets no shell. Antigravity needs a home folder for each of these jobs, which an outer
  // sandbox does not give. Also honor any trustTiers declared by drivers.
  const isForTrustedJobsOnly = (id: ConcreteAgentBackend): boolean => alwaysHasShell(id) || (id === 'agy' && inOuterSandbox)
  const hasOwnSandbox = (options.sandboxBackend ?? (options.bwrapAvailable === true ? 'bwrap' : 'none')) !== 'none'
  /** For a change from outside, only the one login in use may be open. That needs one of these two. */
  const showsOneLogin = options.sandboxBackend === 'bwrap' || options.closesFiles === true
  const loginSettings: DaemonLoginSettings = {
    ...(effectiveProfile.planLoginNotFor ? { planLoginNotFor: effectiveProfile.planLoginNotFor } : {}),
    planLoginForLabeledChanges: effectiveProfile.planLoginForLabeledChanges === true && showsOneLogin,
  }
  if (effectiveProfile.planLoginForLabeledChanges && !showsOneLogin)
    log('planLoginForLabeledChanges is off here. It needs a Bubblewrap sandbox for each job, or util-linux 2.40 or later.')
  /** A program with a shell finds every login in a shared home folder, so a key does not help there. */
  const hidesLogins = (job: JobSpec): boolean => hasOwnSandbox || resolveAgentTrustTier(job) === 'untrusted'
  /** True when the program could spend a login that this job may not use. */
  const lacksPermission = (id: ConcreteAgentBackend, job: JobSpec): boolean => {
    const access = decideDaemonAccess(job, loginSettings)
    return id !== 'http' && access.planLogin._tag === 'Refused' && (!hidesLogins(job) || access[providerCredential(id, env, true)]._tag === 'Refused')
  }
  /** In a sandbox for each job, only a program without a shell gets the Claude login. Claude Code takes no key here. */
  const lacksClaudeLogin = (id: ConcreteAgentBackend, job: JobSpec): boolean => id === 'claude' && hasOwnSandbox && resolveAgentTrustTier(job) === 'trusted'
  const isDriverBlockedForJob = (id: ConcreteAgentBackend, job: JobSpec): boolean => {
    const agentTier = resolveAgentTrustTier(job)
    if (agentTier === 'untrusted' && isForTrustedJobsOnly(id))
      return true
    const tiers = driverStatuses.get(id)?.trustTiers
    return (tiers !== undefined && !tiers.includes(agentTier)) || lacksPermission(id, job) || lacksClaudeLogin(id, job)
  }

  /** OpenCode refuses a job without a usable model, so another program should get it. */
  const lacksModel = (id: ConcreteAgentBackend, job: JobSpec): boolean => {
    if (id !== 'opencode')
      return false
    const model = env[PROVIDER_MODEL_ENV_KEYS.opencode]?.trim() || resolveLaneProfile(effectiveProfile, resolveJobLane(job)).models.opencode
    return openCodeModelRemedy(model, resolveAgentTrustTier(job) === 'trusted' && !hasOwnSandbox) !== undefined
  }

  const orderedCandidateIds = (
    driverOrderOverride?: readonly ConcreteAgentBackend[],
    ignoreDefaultAgent = false,
  ): ConcreteAgentBackend[] => {
    const ordered: ConcreteAgentBackend[] = []
    if (!ignoreDefaultAgent && effectiveProfile.defaultAgent !== 'auto')
      ordered.push(effectiveProfile.defaultAgent)
    const configuredOrder = driverOrderOverride ?? effectiveProfile.driverOrder
    for (const id of configuredOrder) {
      if (!ordered.includes(id))
        ordered.push(id)
    }
    for (const driver of options.drivers) {
      if (!ordered.includes(driver.id))
        ordered.push(driver.id)
    }
    return ordered
  }

  const probeAllDrivers = async (): Promise<DaemonDriverStatus[]> => {
    const statuses = await Promise.all(
      options.drivers.map(async (driver): Promise<DaemonDriverStatus> => {
        const probed = await driver.probe().catch((error: unknown): DaemonDriverStatus => {
          const detail = error instanceof Error ? error.message : String(error)
          return { kind: driver.id, id: driver.id, ready: false, detail }
        })
        // The relay then sends a job that needs a shell to another machine, not to this Mac.
        if (options.sandboxBackend === 'seatbelt') {
          // This service has no way to hand a Claude login to the sandbox, so Claude would take a job and fail.
          const allowed = probed.kind === 'claude' ? [] : seatbeltTrustTiers(probed.kind)
          return { ...probed, trustTiers: (probed.trustTiers ?? ['trusted', 'untrusted']).filter(tier => allowed.includes(tier)) }
        }
        if (isForTrustedJobsOnly(probed.kind)) {
          const filteredTiers = (probed.trustTiers ?? ['trusted', 'untrusted']).filter(tier => tier === 'trusted')
          return {
            ...probed,
            trustTiers: filteredTiers,
          }
        }
        return probed
      }),
    )
    driverStatuses.clear()
    for (const status of statuses)
      driverStatuses.set(status.kind, status)
    // Advertise drivers in daemon selection order so the relay evaluates pinned `auto` jobs consistently.
    const orderRank = new Map<ConcreteAgentBackend, number>(orderedCandidateIds().map((id, idx) => [id, idx]))
    return [...statuses].sort((left, right) => (orderRank.get(left.kind) ?? 999) - (orderRank.get(right.kind) ?? 999))
  }

  const getCooldownUntil = (id: ConcreteAgentBackend, currentTime: number): number | undefined => {
    const until = driverCooldownUntil.get(id)
    if (until === undefined)
      return undefined
    if (until <= currentTime) {
      driverCooldownUntil.delete(id)
      return undefined
    }
    return until
  }

  const autoPauseLanesWhenAllProvidersExhausted = (): void => {
    const readyDriverIds = options.drivers
      .map(driver => driver.id)
      .filter(id => driverStatuses.get(id)?.ready === true)
    if (readyDriverIds.length === 0)
      return
    const currentTime = now()
    if (!readyDriverIds.every(id => getCooldownUntil(id, currentTime) !== undefined))
      return
    const neededPause = pausedLaneList().length < 2
    for (const lane of ['review', 'patch'] as const)
      pausedLanes.add(lane)
    if (!neededPause && lanePauseReason === AUTO_PAUSE_ALL_PROVIDERS_REASON)
      return
    lanePauseReason = AUTO_PAUSE_ALL_PROVIDERS_REASON
    log('Auto-paused all lanes: all ready providers reached their usage limit. Run "pulld resume all" to retry.')
    publishLanePauseState()
  }

  const reviewBudget = createReviewBudget()
  const drivers = options.controlSocketPath ? options.drivers.map(reviewBudget.track) : options.drivers
  const selectDriver = async (
    job: JobSpec,
    selectOptions: {
      excludeIds?: ReadonlySet<ConcreteAgentBackend>
      allowCooledFallback?: boolean
      driverOrder?: readonly ConcreteAgentBackend[]
      ignoreDefaultAgent?: boolean
    } = {},
  ): Promise<AgentDriver | null> => {
    if (driverStatuses.size === 0 && options.drivers.length > 0)
      await probeAllDrivers()

    const byId = new Map<ConcreteAgentBackend, AgentDriver>()
    for (const driver of drivers)
      byId.set(driver.id, driver)

    const excludeIds = selectOptions.excludeIds
    const allowCooledFallback = selectOptions.allowCooledFallback ?? false
    const isReady = (id: ConcreteAgentBackend): boolean => driverStatuses.get(id)?.ready === true

    if (job.backend !== 'auto') {
      if (excludeIds?.has(job.backend) || isDriverBlockedForJob(job.backend, job))
        return null
      const exact = byId.get(job.backend)
      return exact && isReady(exact.id) ? exact : null
    }

    const candidates = orderedCandidateIds(selectOptions.driverOrder, selectOptions.ignoreDefaultAgent)

    // Preserve provider binding when an explicit model is set; never cross providers or
    // forward a pinned model to a different fallback provider when its target is sandbox-blocked.
    if (job.model?.trim()) {
      const inferred = inferBackendFromModel(job.model)
      if (inferred) {
        if (excludeIds?.has(inferred) || isDriverBlockedForJob(inferred, job))
          return null
        const target = byId.get(inferred)
        return target && isReady(target.id) ? target : null
      }
      const preferred = candidates.find(id => !excludeIds?.has(id) && byId.has(id) && isReady(id))
      if (!preferred || isDriverBlockedForJob(preferred, job))
        return null
      return byId.get(preferred)!
    }

    const ready = candidates.filter(
      id => !excludeIds?.has(id) && !isDriverBlockedForJob(id, job) && byId.has(id) && isReady(id),
    )
    const usable = ready.filter(id => !lacksModel(id, job))
    // When only an OpenCode without a model is left, start it for a new job, because its message says what to set.
    const readyCandidates = usable.length > 0 || excludeIds ? usable : ready
    if (readyCandidates.length === 0)
      return null

    const currentTime = now()
    let leastRecentlyCooled: { id: ConcreteAgentBackend, until: number } | null = null

    for (const candidateId of readyCandidates) {
      const cooldownUntil = getCooldownUntil(candidateId, currentTime)
      if (cooldownUntil === undefined)
        return byId.get(candidateId)!
      if (leastRecentlyCooled === null || cooldownUntil < leastRecentlyCooled.until)
        leastRecentlyCooled = { id: candidateId, until: cooldownUntil }
    }

    if (allowCooledFallback && leastRecentlyCooled !== null)
      return byId.get(leastRecentlyCooled.id)!
    return null
  }

  const wakeVerifyWaiter = (entry: ActiveJobEntry, feedback: VerifyFeedback | null): void => {
    if (entry.feedbackWaiter) {
      const resolve = entry.feedbackWaiter
      entry.feedbackWaiter = null
      resolve(feedback)
    }
  }

  const waitForVerifyFeedback = (entry: ActiveJobEntry): Promise<VerifyFeedback | null> => {
    if (entry.cancelled || entry.timedOut)
      return Promise.resolve(null)
    const queued = entry.feedbackQueue.shift()
    if (queued)
      return Promise.resolve(queued)
    return new Promise<VerifyFeedback | null>((resolve) => {
      entry.feedbackWaiter = resolve
    })
  }

  const cancelJob = (jobId: string, reason: string): void => {
    const entry = activeJobs.get(jobId)
    if (!entry || entry.cancelled)
      return
    entry.cancelled = true
    entry.cancelReason = reason
    entry.abortController.abort(new Error(reason))
    killTrackedProcesses(entry.pids)
    void entry.stopContainers?.()
    wakeVerifyWaiter(entry, null)
    resolveAllPendingToolCalls(entry, reason)
  }

  const raceWithAbort = <T>(
    promise: Promise<Result<T, TaskFailure>>,
    entry: ActiveJobEntry,
  ): Promise<Result<T, TaskFailure> | null> => {
    if (entry.abortController.signal.aborted) {
      promise.catch(() => {
        // Underlying driver rejection ignored after job abort.
      })
      return Promise.resolve(null)
    }
    return new Promise((resolve) => {
      const onAbort = (): void => {
        resolve(null)
      }
      entry.abortController.signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (result) => {
          entry.abortController.signal.removeEventListener('abort', onAbort)
          resolve(result)
        },
        (error: unknown) => {
          entry.abortController.signal.removeEventListener('abort', onAbort)
          const message = error instanceof Error ? error.message : String(error)
          resolve(err({ _tag: 'Transient', message: `Driver execution error: ${message}` }))
        },
      )
    })
  }

  const runAssignedJob = async (job: JobSpec, snapshotToken?: string): Promise<void> => {
    if (draining || stopped) {
      log(`Refusing job ${job.id} while daemon is draining.`)
      sendFrame({ _tag: 'DaemonJobRejected', jobId: job.id, reason: 'draining' })
      return
    }
    if (activeJobs.has(job.id)) {
      log(`Ignoring duplicate assignment for active job ${job.id}`)
      return
    }

    const lane = resolveJobLane(job)
    const laneProfile = resolveLaneProfile(effectiveProfile, lane)
    const hasExplicitLaneDriverOrder = effectiveProfile.lanes?.[lane]?.driverOrder !== undefined
    const repoFullName = `${job.repo.owner}/${job.repo.name}`

    if (effectiveProfile.allowedLanes !== undefined && !effectiveProfile.allowedLanes.includes(lane)) {
      const message = `Daemon does not allow "${lane}" lane jobs.`
      log(`Refusing job ${job.id}: ${message}`)
      recordRecentJob({ id: job.id, repo: repoFullName, lane, trigger: job.trigger, status: 'failed', finishedAt: now(), message })
      emitJobEvent(job.id, {
        type: 'job.completed',
        status: 'failed',
        message,
      }, undefined, snapshotToken)
      return
    }

    if (pausedLanes.has(lane)) {
      const message = `[pulld:deferred:paused] Lane "${lane}" is paused on this daemon.`
      log(`Deferring job ${job.id}: ${message}`)
      recordRecentJob({ id: job.id, repo: repoFullName, lane, trigger: job.trigger, status: 'cancelled', finishedAt: now(), message })
      emitJobEvent(job.id, {
        type: 'job.completed',
        status: 'cancelled',
        message,
      }, undefined, snapshotToken)
      return
    }

    if (laneProfile.maxJobsPerDay !== undefined) {
      const todayCount = getTodayLaneCount(lane)
      if (todayCount + unclaimedActiveByLane[lane] >= laneProfile.maxJobsPerDay) {
        const message = `[pulld:deferred:daily_budget] Daily ${lane} lane budget reached (${todayCount}/${laneProfile.maxJobsPerDay}).`
        log(`Deferring job ${job.id}: ${message}`)
        recordRecentJob({ id: job.id, repo: repoFullName, lane, trigger: job.trigger, status: 'cancelled', finishedAt: now(), message })
        emitJobEvent(job.id, {
          type: 'job.completed',
          status: 'cancelled',
          message,
        }, undefined, snapshotToken)
        return
      }
    }

    if (laneProfile.minPriorityWhenDegraded !== undefined) {
      const primaryDriver = job.backend !== 'auto'
        ? job.backend
        : orderedCandidateIds(laneProfile.driverOrder, hasExplicitLaneDriverOrder)[0]
      const jobPriority = job.priority ?? 0
      if (primaryDriver !== undefined && getCooldownUntil(primaryDriver, now()) !== undefined && jobPriority < laneProfile.minPriorityWhenDegraded) {
        const message = `[pulld:deferred:degraded_priority] Deferred while primary provider is rate-limited (priority ${jobPriority} < ${laneProfile.minPriorityWhenDegraded}).`
        log(`Deferring job ${job.id}: ${message}`)
        recordRecentJob({ id: job.id, repo: repoFullName, lane, trigger: job.trigger, status: 'cancelled', finishedAt: now(), message })
        emitJobEvent(job.id, {
          type: 'job.completed',
          status: 'cancelled',
          message,
        }, undefined, snapshotToken)
        return
      }
    }

    if (activeByLane[lane] >= laneProfile.maxConcurrency) {
      log(`Rejecting job ${job.id}: ${lane} lane is at capacity (${activeByLane[lane]}/${laneProfile.maxConcurrency}).`)
      sendFrame({ _tag: 'DaemonJobRejected', jobId: job.id, reason: 'at_capacity', lane })
      return
    }

    if (activeJobs.size >= effectiveProfile.concurrency) {
      log(`Rejecting job ${job.id}: daemon is at maximum concurrency (${activeJobs.size}/${effectiveProfile.concurrency}).`)
      sendFrame({ _tag: 'DaemonJobRejected', jobId: job.id, reason: 'at_capacity' })
      return
    }

    let doneResolve = (): void => {}
    const donePromise = new Promise<void>((resolve) => {
      doneResolve = resolve
    })

    const entry: ActiveJobEntry = {
      jobId: job.id,
      ...(snapshotToken !== undefined ? { assignmentToken: snapshotToken } : {}),
      abortController: new AbortController(),
      pids: new Set<number>(),
      cancelled: false,
      timedOut: false,
      feedbackQueue: [],
      feedbackWaiter: null,
      pendingToolCalls: new Map<string, PendingToolCall>(),
      donePromise,
      doneResolve,
    }
    activeJobs.set(job.id, entry)
    activeByLane[lane] += 1
    unclaimedActiveByLane[lane] += 1

    let sandbox: PreparedSandbox | null = null
    let localToolBroker: LocalToolBrokerHandle | null = null
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null
    let totalUsage: Usage | undefined
    const completionState: { event: Extract<JobEventPayload, { type: 'job.completed' }> | null } = { event: null }
    let jobClaimed = false
    let claimedBackend: ConcreteAgentBackend | undefined

    const finishWithStatus = (
      status: 'succeeded' | 'failed' | 'cancelled',
      message?: string,
      usage?: Usage,
    ): void => {
      completionState.event = {
        type: 'job.completed',
        status,
        ...(message !== undefined ? { message } : {}),
        ...(usage !== undefined ? { usage } : {}),
      }
    }

    try {
      if (options.plugin?.authorizeJob) {
        const authResult = await Promise.resolve()
          .then(() => options.plugin!.authorizeJob!(job))
          .catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error)
            return err<TaskFailure>({ _tag: 'Authorization', message: `Plugin authorizeJob failed: ${message}` })
          })
        if (authResult._tag === 'Err') {
          finishWithStatus('failed', authResult.error.message)
          return
        }
      }

      if (entry.cancelled) {
        finishWithStatus('cancelled', entry.cancelReason ?? 'Job cancelled.')
        return
      }

      await findNewClaudeLogin()
      let activeDriver = await selectDriver(job, {
        driverOrder: laneProfile.driverOrder,
        ignoreDefaultAgent: hasExplicitLaneDriverOrder,
      })
      // The change can be trusted while the agent only reads it.
      const agentTrustTier = resolveAgentTrustTier(job)
      const { planLogin } = decideDaemonAccess(job, loginSettings)
      if (!activeDriver) {
        const refusals = createRefusals(job, agentTrustTier)
        // A limit ends by itself, so it must not look like a daemon that lacks a program.
        const limited = job.backend === 'auto' && !job.model?.trim()
          ? orderedCandidateIds(laneProfile.driverOrder, hasExplicitLaneDriverOrder).find(id => driverStatuses.get(id)?.ready && !isDriverBlockedForJob(id, job) && getCooldownUntil(id, now()) !== undefined)
          : undefined
        const named = job.backend === 'auto' ? job.model?.trim() ? inferBackendFromModel(job.model) : undefined : job.backend
        const candidates = [...driverStatuses.values()].filter(({ kind, ready }) => ready && (named === undefined || kind === named))
        // A Mac has its own reasons, so they come before the others.
        if (options.sandboxBackend === 'seatbelt' && candidates.length > 0 && candidates.every(({ kind }) => isDriverBlockedForJob(kind, job))) {
          const onlyClaude = candidates.every(({ kind }) => kind === 'claude')
          finishWithStatus('failed', refusals.mac(onlyClaude))
        }
        else if (limited) {
          completionState.event = {
            type: 'job.completed',
            status: 'failed',
            message: `Provider ${limited} reached its usage limit, and no other ready provider can run this job.`,
            failureReason: 'provider_capacity',
            ...driverLimits.get(limited),
          }
        }
        else if (planLogin._tag === 'Refused' && candidates.some(({ kind }) => lacksPermission(kind, job))) {
          // A change from outside is not a failure and not a clean review, so the Action shows a grey check for it.
          if (Object.values<string>(UNKNOWN_ORIGIN).includes(planLogin.reason)) {
            finishWithStatus('failed', planLogin.reason)
          }
          else {
            const isReview = job.trigger === 'pr_review' || job.allowedOutputs.includes('post_review')
            const namesProgram = job.backend !== 'auto' || job.model?.trim()
            const otherIsReady = namesProgram && [...driverStatuses.values()].some(({ kind, ready }) => ready && !isDriverBlockedForJob(kind, job) && !lacksModel(kind, job))
            const steps = [
              hidesLogins(job) ? '' : 'A repair also needs a sandbox for each job, because its shell could open the login.',
              // This job names a program that needs the login, and another one could do the work.
              otherIsReady ? chooseAnotherProgram(job) : '',
            ].filter(Boolean)
            finishWithStatus('cancelled', `[pulld:deferred:outside_change] ${[isReview ? 'Not reviewed.' : 'Not started.', planLogin.reason, ...steps].join(' ')}`)
          }
        }
        else if (candidates.some(({ kind }) => lacksClaudeLogin(kind, job))) {
          finishWithStatus('failed', refusals.noLogin())
        }
        else if (job.backend === 'codex' && isDriverBlockedForJob('codex', job)) {
          finishWithStatus('failed', refusals.codex())
        }
        else if (job.backend !== 'auto' && isDriverBlockedForJob(job.backend, job)) {
          finishWithStatus('failed', refusals.program(job.backend, job.backend === 'agy' && inOuterSandbox))
        }
        else if (job.backend === 'auto' && job.model?.trim()) {
          const target = inferBackendFromModel(job.model) ?? orderedCandidateIds(laneProfile.driverOrder, hasExplicitLaneDriverOrder).find(id => driverStatuses.get(id)?.ready === true)
          if (target && isDriverBlockedForJob(target, job)) {
            finishWithStatus('failed', refusals.model(target))
          }
          else {
            finishWithStatus('failed', `No ready driver available for backend "${job.backend}".`)
          }
        }
        else if (job.backend === 'auto' && agentTrustTier === 'untrusted' && [...driverStatuses.values()].some(status => status.ready && isForTrustedJobsOnly(status.kind))) {
          finishWithStatus('failed', refusals.all())
        }
        else {
          finishWithStatus('failed', `No ready driver available for backend "${job.backend}".`)
        }
        return
      }

      const jobStartedAtMs = Date.now()
      const resolveDriverModel = (driverId: ConcreteAgentBackend): string | undefined => {
        const explicitModel = job.model?.trim()
        if (explicitModel)
          return explicitModel

        const providerEnvModel = env[PROVIDER_MODEL_ENV_KEYS[driverId]]?.trim()
        if (providerEnvModel)
          return providerEnvModel

        const allowGlobalModelEnv = job.backend !== 'auto'
        const profileModel = laneProfile.models[driverId]?.trim()

        if (job.modelTier !== undefined) {
          const resolved = resolveProviderModel(driverId, {
            tier: job.modelTier,
            env,
            allowGlobalModelEnv,
          })
          if (resolved._tag === 'Err')
            log(`Failed to resolve model for driver "${driverId}" with tier "${job.modelTier}": ${resolved.error.message}`)
          else if (resolved.value)
            return resolved.value
          return profileModel || undefined
        }

        if (profileModel)
          return profileModel

        const resolved = resolveProviderModel(driverId, {
          env,
          allowGlobalModelEnv,
        })
        if (resolved._tag === 'Ok')
          return resolved.value
        log(`Failed to resolve default model for driver "${driverId}": ${resolved.error.message}`)
        return undefined
      }

      // Acknowledge the assignment immediately BEFORE slow snapshot download and sandbox
      // preparation so the relay clears its short claim timer and never requeues a live job.
      let activeModel = resolveDriverModel(activeDriver.id)
      if (!jobClaimed) {
        jobClaimed = true
        unclaimedActiveByLane[lane] = Math.max(0, unclaimedActiveByLane[lane] - 1)
        incrementTodayLaneCount(lane)
      }
      claimedBackend = activeDriver.id
      emitJobEvent(job.id, {
        type: 'job.claimed',
        daemonId,
        backend: activeDriver.id,
        ...(activeModel ? { model: activeModel } : {}),
      })

      let snapshotArchive: Buffer | undefined
      if (job.snapshotUrl) {
        const downloadResult = await downloadSnapshot(
          fetchImpl,
          options.relayUrl,
          job.snapshotUrl,
          options.token,
          entry.abortController.signal,
          {
            daemonId,
            jobId: job.id,
            ...(snapshotToken !== undefined ? { snapshotToken } : {}),
          },
        )
        if (entry.cancelled) {
          finishWithStatus('cancelled', entry.cancelReason ?? 'Job cancelled.')
          return
        }
        if (downloadResult._tag === 'Err') {
          finishWithStatus('failed', downloadResult.error.message)
          return
        }
        if (isSealedSnapshotBuffer(downloadResult.value)) {
          const privateKeyRes = await resolveDaemonE2eePrivateKey()
          if (privateKeyRes._tag === 'Err') {
            finishWithStatus('failed', privateKeyRes.error.message)
            return
          }
          const decodedEnvelope = decodeSealedSnapshot(downloadResult.value)
          if (decodedEnvelope._tag === 'Err') {
            finishWithStatus('failed', decodedEnvelope.error.message)
            return
          }
          const expectedAad = formatSnapshotAad(job.id, `${job.repo.owner}/${job.repo.name}`)
          const opened = openBytes(decodedEnvelope.value, privateKeyRes.value, expectedAad)
          if (opened._tag === 'Err') {
            finishWithStatus('failed', opened.error.message)
            return
          }
          snapshotArchive = Buffer.from(opened.value)
        }
        else {
          snapshotArchive = downloadResult.value
        }
      }

      /** A sandbox of its own hides the home folder, so a review with Claude gets the one login file. A program with a shell gets none. */
      const findLoginFor = (agent: ConcreteAgentBackend): string | undefined => {
        if (agent !== 'claude' || options.sandboxBackend !== 'bwrap' || agentTrustTier !== 'untrusted' || planLogin._tag === 'Refused')
          return undefined
        const login = findClaudeLogin(env)
        if (login._tag === 'Err')
          log(`${login.error.detail} Run: ${login.error.command}`)
        return login._tag === 'Ok' ? login.value : undefined
      }
      const prepareSandbox = (agent: ConcreteAgentBackend, loginFile = findLoginFor(agent)) => prepareJobSandbox({
        job,
        agent,
        ...(loginFile ? { loginFile, loginIsReadOnly: true } : {}),
        profile: effectiveProfile,
        ...(snapshotArchive ? { snapshotArchive } : {}),
        ...(options.bwrapAvailable !== undefined ? { bwrapAvailable: options.bwrapAvailable } : {}),
        ...(options.sandboxBackend !== undefined ? { sandboxBackend: options.sandboxBackend } : {}),
        ...(options.dockerImage !== undefined ? { dockerImage: options.dockerImage } : {}),
        ...(options.requireSandbox !== undefined ? { requireSandbox: options.requireSandbox } : {}),
        ...(options.closesFiles ? { closesFiles: true } : {}),
        ...(options.env !== undefined ? { hostEnv: options.env } : {}),
        ...(options.removeContainer !== undefined ? { removeContainer: options.removeContainer } : {}),
        onContainerScheduled: recordScheduledContainer,
      })
      const sandboxResult = await prepareSandbox(activeDriver.id)
      if (entry.cancelled) {
        if (sandboxResult._tag === 'Ok')
          sandbox = sandboxResult.value
        finishWithStatus('cancelled', entry.cancelReason ?? 'Job cancelled.')
        return
      }
      if (sandboxResult._tag === 'Err') {
        finishWithStatus('failed', sandboxResult.error.message)
        return
      }
      sandbox = sandboxResult.value
      entry.workspaceDir = sandbox.paths.workspaceDir
      entry.stopContainers = sandbox.stopContainers

      const agentJob: JobSpec = { ...job, trustTier: agentTrustTier }
      const clampedOutputs = clampAllowedOutputsForTrustTier(job.allowedOutputs, job.trustTier)
      const clampedTools = clampAllowedToolsForTrustTier(job.allowedTools, agentTrustTier)
      const clampedDescriptors = clampToolDescriptorsForTrustTier(job.toolDescriptors, clampedTools, agentTrustTier)
      const buildJobSystemPrompt = async ({ paths, sandboxBackend }: PreparedSandbox): Promise<string> => {
        const displayRoot = sandboxBackend === 'docker' ? DOCKER_GUEST_AGENT_CONFIG_DIR : undefined
        const operatorRules = job.trustTier === 'trusted'
          ? formatOperatorContextPrompt(await loadOperatorSandboxContext(paths.agentConfigDir, displayRoot))
          : ''
        // A driver escapes the user prompt only, and an agent program can read an @ here as a file name too.
        const baseRules = escapeFileMentions(redactSecrets(await readBaseRules(job, paths.workspaceDir), scrubberOpts))
        return buildSystemPrompt(
          agentJob,
          clampedOutputs,
          clampedTools,
          clampedDescriptors,
          job.limits.maxToolCalls,
          [operatorRules, baseRules].filter(Boolean).join('\n\n') || undefined,
        )
      }
      let systemPrompt = await buildJobSystemPrompt(sandbox)
      const maxVerifyRounds = job.limits.maxVerifyRounds ?? 0

      if (clampedTools.length > 0)
        localToolBroker = await startLocalToolBroker(entry, clampedTools, clampedDescriptors, sandbox.rootDir)

      timeoutTimer = setTimeout(() => {
        entry.timedOut = true
        entry.abortController.abort(new Error(`Job timed out after ${job.limits.timeoutSec}s`))
        killTrackedProcesses(entry.pids)
        void entry.stopContainers?.()
        wakeVerifyWaiter(entry, null)
        resolveAllPendingToolCalls(entry, `Job timed out after ${job.limits.timeoutSec}s.`)
      }, job.limits.timeoutSec * 1000)

      const requiresReview = requiresReviewVerdict(job.trigger, clampedOutputs)
      // Another job, such as a repair, still publishes its patch when a review beside it is broken.
      const allowPartialReview = requiresReview && job.readsPartialReview === true
      const makeContext = (round: number, model: string | undefined): DriverRunContext => ({
        job,
        trustTier: agentTrustTier,
        round,
        ...(model ? { model } : {}),
        systemPrompt,
        userPrompt: job.prompt,
        sandbox: sandbox!.paths,
        allowPartialReview,
        ...(localToolBroker ? { toolBroker: localToolBroker.config } : {}),
        ...(planLogin._tag === 'Refused' ? { withoutLogin: true } : {}),
        signal: entry.abortController.signal,
        onEvent: (event: JobEventPayload) => {
          if (event.type === 'agent.log')
            emitJobEvent(job.id, event)
        },
        onProcess: (pid: number) => {
          if (Number.isInteger(pid) && pid > 0)
            entry.pids.add(pid)
        },
      })

      let publishedProposals = false

      const processAndEmitProposals = async (
        proposals: readonly SafeOutputProposal[],
        currentRound: number,
      ): Promise<Result<{ hasPatchProposal: boolean }, TaskFailure>> => {
        let hasPatchProposal = false
        for (const rawProposal of proposals) {
          if (rawProposal.type !== 'report_harness_issue' && !clampedOutputs.includes(rawProposal.type)) {
            emitJobEvent(job.id, {
              type: 'agent.log',
              stream: 'system',
              summary: `Dropped disallowed proposal type "${rawProposal.type}" for trust tier "${job.trustTier}".`,
            })
            continue
          }
          let candidate = scrubProposal(rawProposal, scrubberOpts)
          if (options.plugin?.filterProposal) {
            const filtered = await Promise.resolve()
              .then(() => options.plugin!.filterProposal!(candidate, job))
              .catch((error: unknown) => {
                const message = error instanceof Error ? error.message : String(error)
                return err<TaskFailure>({ _tag: 'Authorization', message: `Plugin filterProposal failed: ${message}` })
              })
            if (filtered._tag === 'Err')
              return filtered
            if (filtered.value === null)
              continue
            candidate = scrubProposal(filtered.value, scrubberOpts)
          }
          if (candidate.type === 'propose_patch')
            hasPatchProposal = true
          publishedProposals = true
          emitJobEvent(job.id, {
            type: 'job.proposal',
            round: currentRound,
            proposal: candidate,
          })
        }
        return ok({ hasPatchProposal })
      }

      let round = 1
      let activeSessionId: string | undefined
      const triedDrivers = new Set<ConcreteAgentBackend>([activeDriver.id])
      const seenVerifyFailureSignatures = new Map<string, number>()
      const priorVerifyFailures: PriorVerifyFailure[] = []
      let reviewRetried = false
      const runFirstTurn = (driver: AgentDriver) => {
        const context = makeContext(round, activeModel)
        if (requiresReview && job.repo.prNumber !== undefined) {
          return runReviewTurn(driver, context, job.repo.prNumber, {
            onRetry: () => { reviewRetried = true },
            freshContext: async () => {
              const fresh = await prepareSandbox(driver.id)
              if (fresh._tag === 'Err')
                return fresh
              // The job can finish while a replacement workspace is being extracted.
              if (context.signal.aborted) {
                await cleanupSandboxWithRetry(fresh.value, job.id, 'after cancelled retry')
                return err({ _tag: 'Permanent', message: 'Review cancelled before retry.' })
              }
              const previous = sandbox
              sandbox = fresh.value
              entry.workspaceDir = sandbox.paths.workspaceDir
              entry.stopContainers = sandbox.stopContainers
              if (previous)
                await cleanupSandboxWithRetry(previous, job.id, 'before review retry')
              systemPrompt = await buildJobSystemPrompt(fresh.value)
              return ok(makeContext(round, activeModel))
            },
            onDiscard: async (diagnostics) => {
              const emitted = await processAndEmitProposals(diagnostics, round)
              return emitted._tag === 'Err' ? emitted : ok(undefined)
            },
          })
        }
        return driver.run(context)
      }
      let turnOutcome = await raceWithAbort(runFirstTurn(activeDriver), entry)

      while (true) {
        if (entry.cancelled) {
          finishWithStatus('cancelled', entry.cancelReason ?? 'Job cancelled.', totalUsage)
          return
        }
        if (entry.timedOut || turnOutcome === null) {
          finishWithStatus('failed', `Job timed out after ${job.limits.timeoutSec}s.`, totalUsage)
          return
        }
        if (turnOutcome._tag === 'Err') {
          totalUsage = mergeUsage(totalUsage, turnOutcome.error.usage)
          const failureTag = turnOutcome.error._tag
          if (failureTag === 'Capacity') {
            driverCooldownUntil.set(activeDriver.id, now() + rateLimitCooldownMs)
            const { limitConfirmed, retryAt } = turnOutcome.error
            driverLimits.set(activeDriver.id, { ...(limitConfirmed ? { limitConfirmed } : {}), ...(retryAt ? { retryAt } : {}) })
            autoPauseLanesWhenAllProvidersExhausted()
          }
          if (failureTag === 'Capacity' || failureTag === 'ContentPolicy') {
            if (job.backend === 'auto' && !job.model?.trim() && round === 1 && !publishedProposals && !reviewRetried) {
              const nextDriver = await selectDriver(job, {
                excludeIds: triedDrivers,
                allowCooledFallback: false,
                driverOrder: laneProfile.driverOrder,
                ignoreDefaultAgent: hasExplicitLaneDriverOrder,
              })
              if (nextDriver) {
                const failedDriverId = activeDriver.id
                const previousSandbox = sandbox
                sandbox = null
                if (previousSandbox)
                  await cleanupSandboxWithRetry(previousSandbox, job.id, 'before failover')
                if (entry.cancelled) {
                  finishWithStatus('cancelled', entry.cancelReason ?? 'Job cancelled.', totalUsage)
                  return
                }
                if (entry.timedOut) {
                  finishWithStatus('failed', `Job timed out after ${job.limits.timeoutSec}s.`, totalUsage)
                  return
                }
                const freshSandboxResult = await prepareSandbox(nextDriver.id)
                if (entry.cancelled) {
                  if (freshSandboxResult._tag === 'Ok')
                    sandbox = freshSandboxResult.value
                  finishWithStatus('cancelled', entry.cancelReason ?? 'Job cancelled.', totalUsage)
                  return
                }
                if (entry.timedOut) {
                  if (freshSandboxResult._tag === 'Ok')
                    sandbox = freshSandboxResult.value
                  finishWithStatus('failed', `Job timed out after ${job.limits.timeoutSec}s.`, totalUsage)
                  return
                }
                if (freshSandboxResult._tag === 'Err') {
                  finishWithStatus('failed', freshSandboxResult.error.message, totalUsage)
                  return
                }
                sandbox = freshSandboxResult.value
                entry.workspaceDir = sandbox.paths.workspaceDir
                entry.stopContainers = sandbox.stopContainers
                systemPrompt = await buildJobSystemPrompt(sandbox)

                if (localToolBroker) {
                  const previousBroker = localToolBroker
                  localToolBroker = null
                  await previousBroker.close().catch((error: unknown) => {
                    const message = error instanceof Error ? error.message : String(error)
                    log(`Local tool broker close failed before failover for job ${job.id}: ${message}`)
                  })
                  if (clampedTools.length > 0)
                    localToolBroker = await startLocalToolBroker(entry, clampedTools, clampedDescriptors, sandbox.rootDir)
                }

                triedDrivers.add(nextDriver.id)
                activeDriver = nextDriver
                claimedBackend = activeDriver.id
                activeModel = resolveDriverModel(activeDriver.id)
                activeSessionId = undefined
                const failoverMessage = failureTag === 'ContentPolicy'
                  ? `Provider ${failedDriverId} refused request (content policy); failing over to ${activeDriver.id}.`
                  : `Provider ${failedDriverId} reached its usage limit; failing over to ${activeDriver.id}.`
                log(failoverMessage)
                emitJobEvent(job.id, {
                  type: 'agent.log',
                  stream: 'system',
                  summary: failoverMessage,
                })
                emitJobEvent(job.id, {
                  type: 'job.claimed',
                  daemonId,
                  backend: activeDriver.id,
                  ...(activeModel ? { model: activeModel } : {}),
                })
                turnOutcome = await raceWithAbort(runFirstTurn(activeDriver), entry)
                continue
              }
            }
          }
          completionState.event = {
            type: 'job.completed',
            status: 'failed',
            message: turnOutcome.error.message,
            ...(failureTag === 'Capacity' ? { failureReason: 'provider_capacity' } : {}),
            ...(failureTag === 'Capacity' && turnOutcome.error.limitConfirmed ? { limitConfirmed: true } : {}),
            ...(failureTag === 'Capacity' && turnOutcome.error.retryAt ? { retryAt: turnOutcome.error.retryAt } : {}),
            ...(totalUsage ? { usage: totalUsage } : {}),
          }
          return
        }

        const turnValue: DriverTurnResult = turnOutcome.value
        totalUsage = mergeUsage(totalUsage, turnValue.usage)
        if (turnValue.sessionId)
          activeSessionId = turnValue.sessionId

        let effectiveProposals = turnValue.proposals
        const trimmedFinalText = turnValue.finalText.trim()

        let capturedWorkspaceDiff: string | undefined
        const ensureWorkspaceDiff = async (): Promise<string | undefined> => {
          if (capturedWorkspaceDiff !== undefined)
            return capturedWorkspaceDiff || undefined
          const activeSandbox = sandbox
          const baseline = activeSandbox?.gitBaseline ?? activeSandbox?.paths.gitBaseline
          if (!activeSandbox || !baseline || job.trustTier !== 'trusted' || !clampedOutputs.includes('propose_patch')) {
            capturedWorkspaceDiff = ''
            return undefined
          }
          const diffRes = await captureWorkspaceDiff(activeSandbox.workspaceDir, baseline)
          if (diffRes._tag === 'Err') {
            log(`Failed to capture workspace diff for job ${job.id}: ${diffRes.error.message}`)
            emitJobEvent(job.id, {
              type: 'agent.log',
              stream: 'system',
              summary: `Failed to capture workspace diff: ${diffRes.error.message}`,
            })
            capturedWorkspaceDiff = ''
            return undefined
          }
          capturedWorkspaceDiff = diffRes.value
          return capturedWorkspaceDiff.trim().length > 0 ? capturedWorkspaceDiff : undefined
        }

        if (
          effectiveProposals.length > 0
          && !effectiveProposals.some(p => p.type === 'propose_patch')
          && trimmedFinalText.length > 0
          && containsRawProposalsPayload(trimmedFinalText)
          && (sandbox?.gitBaseline ?? sandbox?.paths.gitBaseline) !== undefined
          && job.trustTier === 'trusted'
          && clampedOutputs.includes('propose_patch')
        ) {
          const workspaceDiff = await ensureWorkspaceDiff()
          if (workspaceDiff) {
            const reparsed = parseProposalsFromText(trimmedFinalText, clampedOutputs, { workspaceDiff, repo: job.repo, allowPartialReview })
            // Only the patch was missing. The review was already checked, so never replace it with the raw one.
            const patches = reparsed._tag === 'Extracted' ? reparsed.proposals.filter(p => p.type === 'propose_patch') : []
            const isPartial = effectiveProposals.some(p => p.type === 'post_review' && isPartialReview(p.findings))
            if (reparsed._tag === 'Extracted' && patches.length > 0 && !isPartial) {
              effectiveProposals = [...effectiveProposals, ...patches]
              if (reparsed.rejectedReasons && reparsed.rejectedReasons.length > 0) {
                const warning = `Dropped ${reparsed.rejectedReasons.length} invalid proposal(s): ${reparsed.rejectedReasons.join('; ')}`
                log(warning)
                emitJobEvent(job.id, { type: 'agent.log', stream: 'system', summary: warning })
              }
            }
          }
        }

        if (effectiveProposals.length === 0 && trimmedFinalText.length > 0) {
          if (containsRawProposalsPayload(trimmedFinalText)) {
            const workspaceDiff = await ensureWorkspaceDiff()
            const extraction = parseProposalsFromText(
              trimmedFinalText,
              clampedOutputs,
              { repo: job.repo, allowPartialReview, ...(workspaceDiff ? { workspaceDiff } : {}) },
            )
            if (extraction._tag === 'Extracted') {
              effectiveProposals = extraction.proposals
              if (extraction.recovered) {
                emitJobEvent(job.id, {
                  type: 'agent.log',
                  stream: 'system',
                  summary: 'Recovered minor JSON syntax error in pulld-proposals block.',
                })
              }
              if (extraction.rejectedReasons && extraction.rejectedReasons.length > 0) {
                const warning = `Dropped ${extraction.rejectedReasons.length} invalid proposal(s): ${extraction.rejectedReasons.join('; ')}`
                log(warning)
                emitJobEvent(job.id, {
                  type: 'agent.log',
                  stream: 'system',
                  summary: warning,
                })
              }
            }
            else {
              const failureReason = extraction._tag === 'Malformed'
                ? extraction.reason
                : (extraction._tag === 'Empty' && extraction.rejectedReasons && extraction.rejectedReasons.length > 0
                    ? `Structured pulld-proposals block had no valid proposals: ${extraction.rejectedReasons.join('; ')}`
                    : undefined)
              emitJobEvent(job.id, {
                type: 'agent.log',
                stream: 'system',
                summary: failureReason
                  ?? 'Structured pulld-proposals block produced no publishable proposals; raw output suppressed from PR comments.',
              })
              if (failureReason) {
                finishWithStatus('failed', failureReason, totalUsage)
                return
              }
            }
          }
          else if (clampedOutputs.includes('comment')) {
            if (job.repo.prNumber !== undefined) {
              effectiveProposals = [{
                type: 'comment',
                target: 'pr',
                number: job.repo.prNumber,
                body: trimmedFinalText.slice(0, 65_000),
              }]
            }
            else if (job.repo.issueNumber !== undefined) {
              effectiveProposals = [{
                type: 'comment',
                target: 'issue',
                number: job.repo.issueNumber,
                body: trimmedFinalText.slice(0, 65_000),
              }]
            }
          }
        }

        if (requiresReview && round > 1 && job.repo.prNumber !== undefined) {
          const conflict = reviewConflict(trimmedFinalText, effectiveProposals, job.repo.prNumber, allowPartialReview)
          if (conflict) {
            finishWithStatus('failed', conflict, totalUsage)
            return
          }
          if (allowPartialReview)
            effectiveProposals = keepLostText(effectiveProposals, trimmedFinalText, clampedOutputs)
        }
        effectiveProposals = withoutActions(effectiveProposals)
        for (const proposal of effectiveProposals) {
          const reason = proposal.type === 'post_review' ? takePartialMark(proposal).reason : undefined
          if (reason) {
            log(`Partial review: ${reason}`)
            emitJobEvent(job.id, { type: 'agent.log', stream: 'system', summary: `Partial review: ${reason}` })
          }
        }
        const proposalResult = await processAndEmitProposals(effectiveProposals, round)
        if (proposalResult._tag === 'Err') {
          finishWithStatus('failed', proposalResult.error.message, totalUsage)
          return
        }

        if (proposalResult.value.hasPatchProposal && relaySupportsRoundReady) {
          emitJobEvent(job.id, {
            type: 'job.round_ready',
            round,
            proposalCount: effectiveProposals.length,
          })
        }

        if (!proposalResult.value.hasPatchProposal || maxVerifyRounds <= 0 || !activeSessionId) {
          finishWithStatus('succeeded', undefined, totalUsage)
          return
        }

        const feedback = await waitForVerifyFeedback(entry)
        if (entry.cancelled) {
          finishWithStatus('cancelled', entry.cancelReason ?? 'Job cancelled.', totalUsage)
          return
        }
        if (entry.timedOut || feedback === null) {
          finishWithStatus('failed', `Timed out waiting for verification feedback on round ${round}.`, totalUsage)
          return
        }

        if (feedback.passed) {
          finishWithStatus('succeeded', undefined, totalUsage)
          return
        }

        if (feedback.retryable === false) {
          emitJobEvent(job.id, {
            type: 'agent.log',
            stream: 'system',
            summary: `Verify round ${round} reported a non-retryable preflight blocker; stopping verify retries.`,
          })
          finishWithStatus('succeeded', undefined, totalUsage)
          return
        }

        const failureSignature = normalizeVerifyFailureSignature(feedback.outputTail)
        if (failureSignature.length > 0) {
          const firstSeenRound = seenVerifyFailureSignatures.get(failureSignature)
          if (firstSeenRound !== undefined) {
            emitJobEvent(job.id, {
              type: 'agent.log',
              stream: 'system',
              summary: `Verify round ${round} repeated the same failure as round ${firstSeenRound}; stopping verify retries.`,
            })
            finishWithStatus('succeeded', undefined, totalUsage)
            return
          }
          seenVerifyFailureSignatures.set(failureSignature, round)
        }

        if (round < maxVerifyRounds) {
          const priorFailuresSnapshot = priorVerifyFailures.length > 0 ? [...priorVerifyFailures] : undefined
          priorVerifyFailures.push({
            round,
            summary: summarizeVerifyFailure(feedback.outputTail),
          })
          round += 1
          const remainingSec = Math.max(0, Math.round((jobStartedAtMs + job.limits.timeoutSec * 1000 - Date.now()) / 1000))
          const enrichedFeedback: VerifyFeedback = {
            ...feedback,
            maxRounds: maxVerifyRounds,
            ...(job.limits.timeoutSec > 0 ? { remainingSec } : {}),
            ...(priorFailuresSnapshot ? { priorFailures: priorFailuresSnapshot } : {}),
          }
          turnOutcome = await raceWithAbort(
            activeDriver.resume(makeContext(round, activeModel), activeSessionId, enrichedFeedback),
            entry,
          )
          continue
        }

        finishWithStatus('succeeded', undefined, totalUsage)
        return
      }
    }
    catch (error: unknown) {
      if (entry.cancelled) {
        finishWithStatus('cancelled', entry.cancelReason ?? 'Job cancelled.', totalUsage)
      }
      else {
        const message = error instanceof Error ? error.message : String(error)
        finishWithStatus('failed', `Unexpected daemon error: ${message}`, totalUsage)
      }
    }
    finally {
      if (timeoutTimer)
        clearTimeout(timeoutTimer)
      resolveAllPendingToolCalls(entry, 'Job finished.')
      if (localToolBroker) {
        await localToolBroker.close().catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          log(`Local tool broker close failed for job ${job.id}: ${message}`)
        })
      }
      if (sandbox)
        await cleanupSandboxWithRetry(sandbox, job.id, 'after job')
      const finalJobScrubber = getJobScrubberOpts(job.id)
      // Release the concurrency slot before notifying the relay so an immediate follow-up
      // JobAssign never races with activeJobs cleanup.
      activeJobs.delete(job.id)
      activeByLane[lane] = Math.max(0, activeByLane[lane] - 1)
      if (!jobClaimed)
        unclaimedActiveByLane[lane] = Math.max(0, unclaimedActiveByLane[lane] - 1)
      const finalCompletion = completionState.event
      if (finalCompletion) {
        recordRecentJob({
          id: job.id,
          repo: repoFullName,
          lane,
          trigger: job.trigger,
          status: finalCompletion.status,
          finishedAt: now(),
          ...(claimedBackend !== undefined ? { backend: claimedBackend } : {}),
          ...(finalCompletion.message !== undefined ? { message: finalCompletion.message } : {}),
        })
        emitJobEvent(job.id, finalCompletion, finalJobScrubber, entry.assignmentToken)
      }
      entry.doneResolve()
    }
  }

  const handleRelayFrame = (frame: RelayToDaemonFrame): void => {
    if (frame._tag !== 'RelayError')
      clearDisconnectGraceTimer()
    switch (frame._tag) {
      case 'RelayWelcome': {
        connectedPool = frame.pool
        relaySupportsRoundReady = frame.capabilities?.includes(RELAY_CAPABILITY_ROUND_READY) === true
        log(`Connected to relay pool "${frame.pool}" as daemon "${frame.daemonId}".`)
        flushPendingOutboundFrames()
        return
      }
      case 'RelayPing': {
        sendFrame({ _tag: 'DaemonPong', ts: frame.ts })
        return
      }
      case 'RelayError': {
        log(`Relay error${frame.jobId ? ` (${frame.jobId})` : ''}: ${frame.message}`)
        return
      }
      case 'JobAssign': {
        if (draining || stopped) {
          log(`Refusing job ${frame.job.id} while daemon is draining.`)
          sendFrame({ _tag: 'DaemonJobRejected', jobId: frame.job.id, reason: 'draining' })
          return
        }
        void runAssignedJob(frame.job, frame.snapshotToken)
        return
      }
      case 'JobVerifyFeedback': {
        const entry = activeJobs.get(frame.jobId)
        if (!entry)
          return
        const feedback: VerifyFeedback = {
          round: frame.round,
          passed: frame.passed,
          outputTail: frame.outputTail,
          ...(frame.retryable !== undefined ? { retryable: frame.retryable } : {}),
        }
        if (entry.feedbackWaiter)
          wakeVerifyWaiter(entry, feedback)
        else
          entry.feedbackQueue.push(feedback)
        return
      }
      case 'ToolResult': {
        const entry = activeJobs.get(frame.jobId)
        const pending = entry?.pendingToolCalls.get(frame.callId)
        if (!entry || !pending)
          return
        clearTimeout(pending.timer)
        entry.pendingToolCalls.delete(frame.callId)
        pending.resolve(
          frame.ok
            ? { ok: true, output: frame.output }
            : { ok: false, error: frame.error },
        )
        return
      }
      case 'JobCancel': {
        cancelJob(frame.jobId, frame.reason)
      }
    }
  }

  const scheduleReconnect = (): void => {
    if (stopped || reconnectTimer !== null)
      return
    const delayMs = computeReconnectDelayMs(reconnectAttempt)
    reconnectAttempt += 1
    log(`Relay connection closed; reconnecting in ${delayMs}ms.`)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (!stopped)
        connect()
    }, delayMs)
  }

  /** Tells the relay which programs are ready. The relay takes a second message on the same connection as news. */
  const announce = (statuses: DaemonDriverStatus[], isAgain = false): void => {
    const reportedActiveJobIds = [...new Set([
      ...activeJobs.keys(),
      ...pendingOutboundFrames
        .filter((frame): frame is Extract<DaemonToRelayFrame, { jobId: string }> => 'jobId' in frame)
        .map(frame => frame.jobId),
    ])]
    const reportedActiveJobTokens: Record<string, string> = {}
    for (const [activeId, activeEntry] of activeJobs) {
      if (activeEntry.assignmentToken)
        reportedActiveJobTokens[activeId] = activeEntry.assignmentToken
    }
    for (const pendingFrame of pendingOutboundFrames) {
      if (pendingFrame._tag === 'DaemonEvent' && pendingFrame.assignmentToken && !reportedActiveJobTokens[pendingFrame.jobId])
        reportedActiveJobTokens[pendingFrame.jobId] = pendingFrame.assignmentToken
    }
    const laneLimits = effectiveProfile.lanes !== undefined
      ? {
          review: resolveLaneProfile(effectiveProfile, 'review').maxConcurrency,
          patch: resolveLaneProfile(effectiveProfile, 'patch').maxConcurrency,
        }
      : undefined
    // Another daemon in the pool should get the reviews first. The relay does not know what a program may do.
    const canReview = statuses.some(status => status.ready && (status.trustTiers?.includes('untrusted') ?? true))
    if (!canReview && !toldNoReviews && statuses.some(status => status.ready)) {
      toldNoReviews = true
      log('Reviews need Claude Code, OpenCode or a local model. The programs that are ready can only do repairs.')
    }
    sendFrame({
      _tag: 'DaemonHello',
      version: PROTOCOL_VERSION,
      token: options.token,
      daemonId,
      instanceId,
      hostname: host,
      maxConcurrency: effectiveProfile.concurrency,
      drivers: statuses,
      // The relay keeps an earlier priority, and it fails each running job that a list leaves out.
      ...(isAgain ? { priority: canReview ? 0 : -1 } : canReview ? {} : { priority: -1 }),
      ...(isAgain ? {} : { activeJobIds: reportedActiveJobIds, ...(Object.keys(reportedActiveJobTokens).length > 0 ? { activeJobTokens: reportedActiveJobTokens } : {}) }),
      ...(draining ? { draining: true } : {}),
      ...(laneLimits !== undefined ? { laneLimits } : {}),
      pausedLanes: pausedLaneList(),
      ...(lanePauseReason !== undefined ? { pauseReason: lanePauseReason } : {}),
    })
  }

  /** Finds a login that a person made since the last look. It asks no model. */
  const findNewClaudeLogin = async (): Promise<void> => {
    const claude = options.drivers.find(({ id }) => id === 'claude')
    const isMissing = () => driverStatuses.get('claude')?.ready === false && !stopped
    if (!claude || !isMissing())
      return
    // A probe that fails means the same as before: no login yet. The next look asks again.
    const probed = await claude.probe().catch(() => undefined)
    if (!probed?.ready || !isMissing())
      return
    const statuses = await probeAllDrivers()
    log('Claude Code is signed in now.')
    if (helloSent)
      announce(statuses, true)
  }
  const recheckTimer = setInterval(() => void findNewClaudeLogin(), options.recheckIntervalMs ?? 30_000)
  recheckTimer.unref()

  const connect = (): void => {
    if (stopped)
      return
    const ws = wsFactory(wsUrl)
    currentWs = ws

    ws.addEventListener('open', () => {
      if (stopped || currentWs !== ws)
        return
      helloSent = false
      relaySupportsRoundReady = false
      reconnectAttempt = 0
      void probeAllDrivers().then((statuses) => {
        if (stopped || currentWs !== ws)
          return
        announce(statuses)
        helloSent = true
        flushPendingOutboundFrames()
      })
    })

    ws.addEventListener('message', (event: MessageEvent) => {
      if (stopped || currentWs !== ws)
        return
      const text = decodeMessageData(event.data)
      if (text === null) {
        log('Ignoring unsupported binary relay message.')
        return
      }
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(text)
      }
      catch {
        log('Ignoring malformed JSON frame from relay.')
        return
      }
      const frameResult = parseRelayToDaemonFrame(parsedJson)
      if (frameResult._tag === 'Err') {
        log(`Ignoring invalid relay frame: ${frameResult.error.message}`)
        return
      }
      handleRelayFrame(frameResult.value)
    })

    ws.addEventListener('error', () => {
      log('Relay WebSocket error encountered.')
    })

    ws.addEventListener('close', (event) => {
      const closeCode = typeof (event as { code?: unknown }).code === 'number'
        ? (event as { code: number }).code
        : undefined
      if (currentWs !== ws)
        return
      currentWs = null
      helloSent = false
      relaySupportsRoundReady = false
      if (closeCode === DAEMON_SUPERSEDED_CLOSE_CODE) {
        stopped = true
        clearDisconnectGraceTimer()
        if (reconnectTimer !== null) {
          clearTimeout(reconnectTimer)
          reconnectTimer = null
        }
        log(`Daemon "${daemonId}" was superseded by a newer connection (code ${DAEMON_SUPERSEDED_CLOSE_CODE}); stopping reconnect loop.`)
        void controlReady.then(() => closeControlServer())
        for (const jobId of [...activeJobs.keys()])
          cancelJob(jobId, 'Daemon connection superseded by a newer instance.')
        return
      }
      if (draining && activeJobs.size === 0 && pendingOutboundFrames.length === 0) {
        if (pendingFlushWaiter) {
          const wake = pendingFlushWaiter
          pendingFlushWaiter = null
          wake()
        }
        return
      }
      if (!stopped && activeJobs.size > 0 && disconnectGraceTimer === null) {
        disconnectGraceTimer = setTimeout(() => {
          disconnectGraceTimer = null
          if (!helloSent) {
            for (const jobId of [...activeJobs.keys()])
              cancelJob(jobId, 'Relay connection closed.')
          }
        }, reconnectGraceMs)
        disconnectGraceTimer.unref()
      }
      if (!stopped)
        scheduleReconnect()
    })
  }

  let controlServer: { close: () => Promise<void> } | null = null
  let controlServerOwnedPath: string | undefined
  const effectiveSandboxBackend: SandboxBackend = options.sandboxBackend ?? (options.bwrapAvailable === true ? 'bwrap' : 'none')

  const buildControlStatus = (limit?: number): JsonValue => {
    const currentTime = now()
    const reviewLane = resolveLaneProfile(effectiveProfile, 'review')
    const patchLane = resolveLaneProfile(effectiveProfile, 'patch')
    const orderedDriverIds = orderedCandidateIds()
    const driverList: JsonValue[] = orderedDriverIds
      .filter(id => options.drivers.some(d => d.id === id) || driverStatuses.has(id))
      .map((id) => {
        const st = driverStatuses.get(id)
        const cooldownUntil = getCooldownUntil(id, currentTime)
        const cooldownRemainingSec = cooldownUntil !== undefined
          ? Math.max(0, Math.ceil((cooldownUntil - currentTime) / 1000))
          : 0
        return {
          id,
          ready: st?.ready === true,
          ...(st?.detail !== undefined ? { detail: st.detail } : {}),
          cooldownRemainingSec,
          reviews: st?.trustTiers?.includes('untrusted') ?? true,
          outsideChanges: id === 'http' || providerCredential(id, env, true) !== 'planLogin' || (loginSettings.planLoginForLabeledChanges === true && 'labeled'),
          repairs: !(id === 'claude' && hasOwnSandbox),
        }
      })
    return {
      daemonId,
      pool: connectedPool ?? effectivePool ?? 'default',
      relayUrl: options.relayUrl,
      mode: effectiveProfile.mode ?? null,
      planLoginNotFor: effectiveProfile.planLoginNotFor ?? [],
      uptimeSec: Math.max(0, Math.floor((currentTime - startedAtMs) / 1000)),
      ...(limit !== undefined ? { reviewBudget: { ...reviewBudget.preview(limit) } } : {}),
      connected: helloSent && currentWs !== null && currentWs.readyState === 1,
      draining,
      sandboxBackend: effectiveSandboxBackend,
      ...(effectiveSandboxBackend === 'none' ? { closesFiles: options.closesFiles === true } : {}),
      activeJobs: activeJobs.size,
      maxConcurrency: effectiveProfile.concurrency,
      allowedLanes: effectiveProfile.allowedLanes ? [...effectiveProfile.allowedLanes] : ['review', 'patch'],
      lanes: {
        review: {
          active: activeByLane.review,
          maxConcurrency: reviewLane.maxConcurrency,
          todayCount: getTodayLaneCount('review'),
          maxJobsPerDay: reviewLane.maxJobsPerDay ?? null,
          minPriorityWhenDegraded: reviewLane.minPriorityWhenDegraded ?? null,
          paused: pausedLanes.has('review'),
        },
        patch: {
          active: activeByLane.patch,
          maxConcurrency: patchLane.maxConcurrency,
          todayCount: getTodayLaneCount('patch'),
          maxJobsPerDay: patchLane.maxJobsPerDay ?? null,
          minPriorityWhenDegraded: patchLane.minPriorityWhenDegraded ?? null,
          paused: pausedLanes.has('patch'),
        },
      },
      drivers: driverList,
      recentJobs: recentJobs.map(item => ({
        id: item.id,
        repo: item.repo,
        lane: item.lane,
        trigger: item.trigger,
        status: item.status,
        finishedAt: item.finishedAt,
        ...(item.backend !== undefined ? { backend: item.backend } : {}),
        ...(item.message !== undefined ? { message: item.message } : {}),
      })),
    }
  }

  const parseControlLaneArg = (raw: unknown): Result<ExecutionLane | 'all', TaskFailure> => {
    if (raw === 'review' || raw === 'patch' || raw === 'all')
      return ok(raw)
    return err({ _tag: 'Configuration', message: 'lane must be review, patch, or all.' })
  }

  const closeControlServer = async (): Promise<void> => {
    const srv = controlServer
    controlServer = null
    if (srv) {
      await srv.close().catch(() => {
        // Best-effort control server shutdown.
      })
    }
    if (controlServerOwnedPath) {
      const sockPath = controlServerOwnedPath
      controlServerOwnedPath = undefined
      await rm(sockPath, { force: true }).catch(() => {
        // Socket file may already be unlinked on close.
      })
    }
  }

  const controlSocketPath = options.controlSocketPath?.trim()
  const controlReady: Promise<void> = controlSocketPath
    ? startControlServer({
        path: controlSocketPath,
        handle: async (command, args) => {
          if (command === 'status') {
            const limit = args.reviewBudget
            if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0))
              return err({ _tag: 'Configuration', message: 'The review budget must be a nonnegative integer.' })
            return ok(buildControlStatus(limit))
          }
          if (command === 'pause') {
            const laneRes = parseControlLaneArg(args.lane ?? 'patch')
            if (laneRes._tag === 'Err')
              return laneRes
            const targets: ExecutionLane[] = laneRes.value === 'all' ? ['review', 'patch'] : [laneRes.value]
            for (const target of targets)
              pausedLanes.add(target)
            lanePauseReason = undefined
            publishLanePauseState()
            log(`Paused ${laneRes.value === 'all' ? 'all lanes' : `${laneRes.value} lane`} via local control socket.`)
            return ok({
              lane: laneRes.value,
              paused: pausedLaneList(),
              lanes: {
                review: pausedLanes.has('review'),
                patch: pausedLanes.has('patch'),
              },
            })
          }
          if (command === 'resume') {
            const laneRes = parseControlLaneArg(args.lane ?? 'all')
            if (laneRes._tag === 'Err')
              return laneRes
            const targets: ExecutionLane[] = laneRes.value === 'all' ? ['review', 'patch'] : [laneRes.value]
            for (const target of targets)
              pausedLanes.delete(target)
            lanePauseReason = undefined
            publishLanePauseState()
            log(`Resumed ${laneRes.value === 'all' ? 'all lanes' : `${laneRes.value} lane`} via local control socket.`)
            return ok({
              lane: laneRes.value,
              paused: pausedLaneList(),
              lanes: {
                review: pausedLanes.has('review'),
                patch: pausedLanes.has('patch'),
              },
            })
          }
          return err({ _tag: 'Configuration', message: `Unknown control command: ${command}.` })
        },
      }).then(
        (srv) => {
          if (stopped) {
            void srv.close().catch(() => {
              // Ignore close error during shutdown.
            })
            return
          }
          controlServer = srv
          controlServerOwnedPath = controlSocketPath
        },
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          log(`Unable to start local control socket at "${controlSocketPath}": ${message}; continuing without local control socket.`)
        },
      )
    : Promise.resolve()

  const startupContainerSweepPromise = loadAndSweepPersistedContainers()
  connect()

  const stop = (reason?: string, stopOpts?: PulldDaemonStopOptions): Promise<void> => {
    const trimmedReason = reason?.trim() || undefined
    if (stopPromise) {
      if (stopOpts?.force)
        forceAbortTrigger?.(trimmedReason ?? 'Force shutdown requested.')
      return stopPromise
    }

    draining = true
    const effectiveDrainTimeoutMs = stopOpts?.force
      ? 0
      : Math.max(0, stopOpts?.timeoutMs ?? drainTimeoutMs)

    if (currentWs && currentWs.readyState === 1 && helloSent) {
      sendFrame({
        _tag: 'DaemonDrain',
        ...(trimmedReason !== undefined ? { reason: trimmedReason.slice(0, 512) } : {}),
      })
    }

    stopPromise = (async () => {
      const drainStartedAt = Date.now()
      const forcePromise = new Promise<'force'>((resolveForce) => {
        forceAbortTrigger = (nextReason: string) => {
          forceAbortReason = nextReason
          forceAbortTrigger = null
          resolveForce('force')
        }
      })

      let forcedOrTimedOut = false

      const waitForForcedCleanup = async (): Promise<void> => {
        const pending = [...activeJobs.values()].map(entry => entry.donePromise)
        if (pending.length === 0)
          return
        let cleanupTimer: ReturnType<typeof setTimeout> | null = null
        await Promise.race([
          Promise.allSettled(pending),
          new Promise<void>((resolveCleanup) => {
            cleanupTimer = setTimeout(resolveCleanup, FORCE_CLEANUP_GRACE_MS)
          }),
        ])
        if (cleanupTimer !== null)
          clearTimeout(cleanupTimer)
      }

      if (activeJobs.size === 0) {
        log('Draining: no active jobs; closing relay connection.')
      }
      else if (effectiveDrainTimeoutMs === 0) {
        forcedOrTimedOut = true
        const cancelReason = trimmedReason ?? 'Daemon shutting down.'
        log(`Force-aborting ${activeJobs.size} active job(s): ${cancelReason}`)
        for (const jobId of [...activeJobs.keys()])
          cancelJob(jobId, cancelReason)
        await waitForForcedCleanup()
      }
      else {
        const timeoutSec = Math.ceil(effectiveDrainTimeoutMs / 1000)
        log(`Draining: waiting for ${activeJobs.size} active job(s) to finish (timeout ${timeoutSec}s)...`)
        const drainAll = Promise.all([...activeJobs.values()].map(entry => entry.donePromise))
        let drainTimer: ReturnType<typeof setTimeout> | null = null
        const timeoutPromise = new Promise<'timeout'>((resolve) => {
          drainTimer = setTimeout(resolve, effectiveDrainTimeoutMs, 'timeout')
        })
        const outcome = await Promise.race([
          drainAll.then(() => 'drained' as const),
          timeoutPromise,
          forcePromise,
        ])
        if (drainTimer !== null)
          clearTimeout(drainTimer)

        if (outcome !== 'drained' && activeJobs.size > 0) {
          forcedOrTimedOut = true
          const cancelReason = outcome === 'force'
            ? (forceAbortReason ?? trimmedReason ?? 'Daemon force shutdown.')
            : (trimmedReason ?? `Daemon drain timed out after ${timeoutSec}s.`)
          log(`Drain ${outcome === 'force' ? 'interrupted' : 'timed out'}; force-aborting ${activeJobs.size} remaining active job(s)...`)
          for (const jobId of [...activeJobs.keys()])
            cancelJob(jobId, cancelReason)
          await waitForForcedCleanup()
        }
      }

      // If jobs drained cleanly while the WebSocket was momentarily reconnecting, wait briefly to flush final events.
      if (!forcedOrTimedOut && pendingOutboundFrames.length > 0 && !stopped) {
        const remainingMs = Math.max(0, effectiveDrainTimeoutMs - (Date.now() - drainStartedAt))
        const flushWaitMs = Math.min(remainingMs, reconnectGraceMs)
        if (flushWaitMs > 0) {
          let flushTimer: ReturnType<typeof setTimeout> | null = null
          const flushDone = new Promise<'flushed'>((resolveFlushed) => {
            if (pendingOutboundFrames.length === 0) {
              resolveFlushed('flushed')
              return
            }
            pendingFlushWaiter = () => resolveFlushed('flushed')
          })
          const flushTimeout = new Promise<'timeout'>((resolve) => {
            flushTimer = setTimeout(resolve, flushWaitMs, 'timeout')
          })
          await Promise.race([flushDone, flushTimeout, forcePromise])
          if (flushTimer !== null)
            clearTimeout(flushTimer)
          pendingFlushWaiter = null
        }
      }

      // A half renewed login signs the owner out. Whatever runs us can kill all that is left when this ends.
      const slow = setTimeout(log, 1000, 'Waiting until an agent program saved its new login.')
      await Promise.all(options.drivers.map(driver => driver.finish?.()))
      clearTimeout(slow)

      forceAbortTrigger = null
      stopped = true
      clearInterval(recheckTimer)
      await controlReady
      await closeControlServer()
      clearContainerCleanupRetryTimer()
      await startupContainerSweepPromise
      await retryPendingContainerCleanups()
      persistPendingContainersAtomic()
      clearDisconnectGraceTimer()
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      helloSent = false
      pendingOutboundFrames.length = 0
      const closingWs = currentWs
      currentWs = null
      if (closingWs && (closingWs.readyState === 0 || closingWs.readyState === 1)) {
        try {
          closingWs.close(1000, (trimmedReason ?? 'Daemon stopped').slice(0, 120))
        }
        catch {
          // Socket may already be closing or closed.
        }
        // The process can end right after this stop, so first let the last results leave it.
        const giveUpAt = Date.now() + LAST_RESULTS_WAIT_MS
        while (closingWs.bufferedAmount > 0 && Date.now() < giveUpAt)
          await new Promise(resolve => setTimeout(resolve, 50))
      }
    })()

    return stopPromise
  }

  return {
    stop,
    activeJobIds: () => [...activeJobs.keys()],
    isDraining: () => draining,
    controlReady,
  }
}
