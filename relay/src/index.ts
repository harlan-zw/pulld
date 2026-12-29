import type { OutcomeRecord } from '../../src/advisory/index.ts'
import type { PullRequestFile } from '../../src/presets/merge-risk.ts'
import type {
  AgentBackend,
  ClientToRelayFrame,
  DaemonDriverStatus,
  DaemonLaneLimits,
  DaemonStatus,
  DaemonToRelayFrame,
  ExecutionLane,
  JobEvent,
  JobEventPayload,
  JobSpec,
  JobState,
  JobSummary,
  JobTrigger,
  RelayToClientFrame,
  RelayToDaemonFrame,
  SafeOutputProposal,
  SafeOutputType,
  ToolRequestFrame,
  TrustTier,
} from '../../src/protocol.ts'
import type { JsonObject, JsonValue, Result, TaskFailure } from '../../src/types.ts'
import type { FallbackConfig } from './fallback.ts'
import type { LicenseDeliveryRecord, LicenseWebhookEnvLike } from './license-webhook.ts'
import type { OidcPolicy, TenantDaemonTokenClaims, VerifiedOidcIdentity } from './oidc.ts'
import type { GitHubVerifier } from './public.ts'
import type { PublicRevisionProof, WebhookJobRecord } from './webhook.ts'
import { DurableObject } from 'cloudflare:workers'
import {
  applyMergedPrOutcome,
  classifyWebhookEvent,
  evaluateOutcomeCircuitBreaker,
  verifyGitHubWebhookSignature,
} from '../../src/advisory/index.ts'
import { parseRepositoryName } from '../../src/github-auth.ts'
import {
  clampAllowedOutputsForTrustTier,
  clampAllowedToolsForTrustTier,
  clampToolDescriptorsForTrustTier,
  DAEMON_SUPERSEDED_CLOSE_CODE,
  inferBackendFromModel,
  LONG_WAIT_MS,
  MAX_SNAPSHOT_BYTES,
  parseClientFrame,
  parseDaemonFrame,
  parseDriverStatuses,
  parseJobEventPayload,
  parseJobSpec,
  PROTOCOL_VERSION,
  RELAY_CAPABILITY_ROUND_READY,
  resolveJobLane,
  SNAPSHOT_TTL_MS,
} from '../../src/protocol.ts'
import { LARGE_DIFF_CHARS } from '../../src/review-diff.ts'
import { err, isPlainObject, ok } from '../../src/types.ts'
import { executeFallbackJob, isFallbackEligibleJob, resolveFallbackConfig } from './fallback.ts'
import { checkoutResponse, createLicenseCheckout } from './license-checkout.ts'
import { handleLicenseWebhook, isLicenseWebhookEnabled } from './license-webhook.ts'
import { DEFAULT_GITHUB_API_URL, handleGitHubOAuthCallback, handleGitHubOAuthStart, publicGitHubReads } from './oauth.ts'
import {
  buildOidcPolicy,
  deriveMaxTrustTier,
  deriveTenantDoName,
  looksLikeJwt,
  looksLikeTenantDaemonToken,
  verifyGitHubOidcJwt,
  verifyTenantDaemonToken,
} from './oidc.ts'
import { requestQuota } from './quota.ts'
import {
  answerBoxWebhook,
  completeReviewCheckRun,
  dispatchPlane2Workflow,
  handleCheckSuiteCompletedWebhook,
  preparePlane1WebhookJob,
  proxyCodeloadSnapshot,
  publishWebhookJobOutputs,
  resolveGitHubAppAuth,
  verifyLivePullRequestHead,
  verifyLivePullRequestHeadPublic,
  verifyMergeCommitSecondParentPublic,
} from './webhook.ts'

export type {
  AgentBackend,
  ClientToRelayFrame,
  DaemonDriverStatus,
  DaemonStatus,
  DaemonToRelayFrame,
  JobEvent,
  JobEventPayload,
  JobSpec,
  JobState,
  JobSummary,
  RelayToClientFrame,
  RelayToDaemonFrame,
  TrustTier,
} from '../../src/protocol.ts'
export type { JsonObject, JsonValue, Result } from '../../src/types.ts'

export interface Env extends LicenseWebhookEnvLike {
  PULLD_LICENSE_EMAIL?: SendEmail
  BRIDGE_RELAY: DurableObjectNamespace<BridgeRelay>
  GITHUB_VERIFIER?: Service<GitHubVerifier>
  SNAPSHOTS?: R2Bucket
  PULLD_DAEMON_TOKEN?: string
  PULLD_BRIDGE_SECRET?: string
  PULLD_OPERATOR_TOKEN?: string
  PULLD_OIDC_ALLOWED_OWNERS?: string
  PULLD_OIDC_ALLOWED_REPOS?: string
  PULLD_OIDC_ALLOWED_WORKFLOW_REFS?: string
  PULLD_OIDC_REVIEW_WORKFLOW_REF?: string
  PULLD_OIDC_ALLOWED_TRUSTED_ACTORS?: string
  PULLD_OIDC_AUDIENCE?: string
  PULLD_OIDC_ISSUER?: string
  PULLD_OIDC_JWKS_URL?: string
  PULLD_RELAY_MODE?: string
  PULLD_TENANT_SIGNING_SECRET?: string
  PULLD_GITHUB_OAUTH_CLIENT_ID?: string
  PULLD_GITHUB_OAUTH_CLIENT_SECRET?: string
  PULLD_GITHUB_OAUTH_AUTHORIZE_URL?: string
  PULLD_GITHUB_OAUTH_TOKEN_URL?: string
  PULLD_TENANT_RATE_LIMIT_PER_MIN?: string
  PULLD_TRUSTED_ONLY_POOLS?: string
  PULLD_FALLBACK_API_KEY?: string
  PULLD_FALLBACK_PROVIDER?: string
  PULLD_FALLBACK_BASE_URL?: string
  PULLD_FALLBACK_MODEL?: string
  PULLD_FALLBACK_ALLOWED_OWNERS?: string
  PULLD_FALLBACK_BUDGET_PER_HOUR?: string
  PULLD_WEBHOOK_SECRET?: string
  PULLD_APP_ID?: string
  PULLD_APP_PRIVATE_KEY?: string
  PULLD_BOT_HANDLE?: string
  PULLD_GITHUB_API_URL?: string
  PULLD_CODELOAD_BASE_URL?: string
  PULLD_EXEC_WORKFLOW_FILE?: string
  PULLD_LICENSE_KEY?: string
  PULLD_PUBLIC_LICENSE_CHECKOUT?: string
}

type DaemonSocketAttachment
  = | {
    role: 'daemon'
    authenticated: false
    pool: string
    tenantOwnerId?: string
  }
  | {
    role: 'daemon'
    authenticated: true
    connectionId: string
    pool: string
    tenantOwnerId?: string
    daemonId: string
    instanceId?: string
    hostname?: string
    maxConcurrency: number
    drivers: DaemonDriverStatus[]
    connectedAt: number
    draining: boolean
    priority?: number
    tags?: string[]
    repos?: string[]
    laneLimits?: DaemonLaneLimits
    pausedLanes?: ExecutionLane[]
    pauseReason?: string
  }

type AuthenticatedDaemonAttachment = Extract<DaemonSocketAttachment, { authenticated: true }>

interface ClientSocketAttachment {
  role: 'client'
  authenticated: true
  authKind: 'secret' | 'oidc' | 'tenant'
  socketId: string
  repo?: string
  ownerRun?: string
  maxTrustTier?: TrustTier
  jobId?: string
  cancelOnDisconnect: boolean
  supportsTools?: boolean
}

type SocketAttachment = DaemonSocketAttachment | ClientSocketAttachment

type CallerIdentity
  = | { _tag: 'BridgeSecret' }
    | { _tag: 'TenantToken', claims: TenantDaemonTokenClaims }
    | { _tag: 'Oidc', identity: VerifiedOidcIdentity, policy: OidcPolicy }

type ReadBodyError
  = | { _tag: 'PayloadTooLarge' }
    | { _tag: 'InvalidJson', message: string }
    | { _tag: 'ReadFailed', message: string }

interface DaemonCandidate {
  readonly socket: WebSocket
  readonly attachment: AuthenticatedDaemonAttachment
}

interface JobRow extends Record<string, SqlStorageValue> {
  id: string
  repo: string
  trigger: string
  trust_tier: string
  backend: string
  state: string
  daemon_id: string | null
  owner_run: string | null
  spec_json: string
  created_at: number
  updated_at: number
  last_seq: number
  claim_deadline_at: number | null
  job_deadline_at: number | null
  assignment_token: string | null
  assigned_connection_id: string | null
}

interface EventRow extends Record<string, SqlStorageValue> {
  job_id: string
  seq: number
  ts: number
  payload_json: string
}

interface SnapshotChunkRow extends Record<string, SqlStorageValue> {
  chunk_index: number
  data: ArrayBuffer
  content_type: string
  repo: string | null
  expires_at: number
}

interface CountRow extends Record<string, SqlStorageValue> {
  count: number
}

interface DaemonActiveRow extends Record<string, SqlStorageValue> {
  daemon_id: string
  count: number
}

interface MinTsRow extends Record<string, SqlStorageValue> {
  min_ts: number | null
}

interface ToolChannelRow extends Record<string, SqlStorageValue> {
  job_id: string
  client_token: string
}

interface ToolPendingCallRow extends Record<string, SqlStorageValue> {
  job_id: string
  call_id: string
  socket_id: string
  created_at: number
}

interface DaemonDisconnectRow extends Record<string, SqlStorageValue> {
  daemon_id: string
  expires_at: number
}

interface DaemonOwnerRow extends Record<string, SqlStorageValue> {
  daemon_id: string
  instance_id: string | null
  draining: number
  updated_at: number
}

interface ClientDisconnectRow extends Record<string, SqlStorageValue> {
  job_id: string
  expires_at: number
}

interface DaemonPendingFrameRow extends Record<string, SqlStorageValue> {
  id: number
  daemon_id: string
  job_id: string
  frame_json: string
  created_at: number
}

interface DaemonBackoffRow extends Record<string, SqlStorageValue> {
  daemon_id: string
  until_at: number
}

interface DaemonLaneBackoffRow extends Record<string, SqlStorageValue> {
  daemon_id: string
  lane: string
  until_at: number
}

interface DaemonRunningJobRow extends Record<string, SqlStorageValue> {
  daemon_id: string
  spec_json: string
}

interface LazySnapshotRow extends Record<string, SqlStorageValue> {
  snapshot_id: string
  job_id: string
  repo: string
  ref_sha: string
  installation_id: number | null
  expires_at: number
}

interface WebhookDeliveryRow extends Record<string, SqlStorageValue> {
  delivery_id: string
  event_name: string
  repo: string | null
  state: string
  payload_json: string | null
  origin: string | null
  pool: string | null
  attempts: number
  next_retry_at: number | null
  delivery_seq: number
  received_at: number
  expires_at: number
}

interface WebhookJobRow extends Record<string, SqlStorageValue> {
  job_id: string
  repo: string
  job_trigger: string
  delivery_seq: number
  pr_number: number | null
  issue_number: number | null
  head_sha: string | null
  base_ref: string | null
  base_sha: string | null
  trusted_policy_yaml: string | null
  nested_policies_json: string | null
  changed_files_json: string | null
  compare_complete: number
  policy_coverage_complete: number
  check_run_id: number | null
  is_fork: number
  allowed_outputs_json: string
  published: number
  publish_state: string
  publish_attempts: number
  next_publish_at: number | null
  job_status: string | null
  job_message: string | null
  created_at: number
}

interface DoIdentityRow extends Record<string, SqlStorageValue> {
  tenant_owner_id: string | null
  pool: string
}

interface CircuitBreakerRow extends Record<string, SqlStorageValue> {
  repo: string
  status_tag: string
  recommended_action: string
  reasons_json: string
  updated_at: number
}

interface TenantRateLimitRow extends Record<string, SqlStorageValue> {
  bucket: string
  count: number
  reset_at: number
}

export const RELAY_WS_AUTO_PING = '{"_tag":"ClientPing","ts":0}'
export const RELAY_WS_AUTO_PONG = '{"_tag":"RelayPong","ts":0}'
export const JOB_CLAIM_DEADLINE_MS = 30_000
export const JOB_DEADLINE_GRACE_MS = 60_000
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024
const SNAPSHOT_CHUNK_BYTES = 512 * 1024
const COMPLETED_JOB_TTL_MS = 24 * 60 * 60 * 1000
const WEBHOOK_DELIVERY_TTL_MS = 24 * 60 * 60 * 1000
/** The name of a computer and the number of a GitHub account go this long after their last use. */
const IDLE_RECORD_TTL_MS = 30 * 24 * 60 * 60 * 1000
/** An order number stops a second key when the payment provider sends the same order again. It does that for weeks, not months. */
const ORDER_TTL_MS = 90 * 24 * 60 * 60 * 1000
/** A request counter names an account. One clean-up a day is enough for it. */
const COUNTER_TTL_MS = 24 * 60 * 60 * 1000
const CONCURRENCY_RETRY_DELAY_MS = 1_000
const DEFAULT_TENANT_RATE_LIMIT_PER_MIN = 60
const TENANT_RATE_WINDOW_MS = 60_000
// Any rolling hour overlaps at most 61 minute buckets. Leave headroom below 5,000 app reads.
const GITHUB_APP_READS_PER_MINUTE = 72
const GITHUB_OWNER_READS_PER_MINUTE = 12
const DEFAULT_FALLBACK_BUDGET_PER_HOUR = 20
const FALLBACK_BUDGET_WINDOW_MS = 60 * 60 * 1000
const INTERNAL_TENANT_OWNER_HEADER = 'x-pulld-internal-tenant-owner-id'
const INTERNAL_TENANT_POOL_HEADER = 'x-pulld-internal-tenant-pool'
export const DAEMON_DISCONNECT_GRACE_MS = 30_000
const RESERVED_FALLBACK_DAEMON_ID = 'relay-fallback'
const RELAY_ONLY_METADATA_KEYS = new Set(['webhookOrigin', 'trustedOverlay', 'stripTopLevelDir'])
export const CLIENT_DISCONNECT_GRACE_MS = 30_000
const DEFAULT_POOL_NAME = 'default'
const POOL_NAME_PATTERN = /^[\w.-]{1,64}$/
const ID_PATTERN = /^[\w-]{4,128}$/
const SNAPSHOT_ROUTE_PATTERN = /^\/v1\/snapshots\/([^/]+)$/
const JOB_CANCEL_ROUTE_PATTERN = /^\/v1\/jobs\/([^/]+)\/cancel$/
const UNAUTHORIZED_CLOSE_CODE = 4001
const MAX_PS_JOBS = 200

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function isTerminalState(state: string): state is 'succeeded' | 'failed' | 'cancelled' {
  return state === 'succeeded' || state === 'failed' || state === 'cancelled'
}

function isConcurrencyRejectionMessage(message: string | undefined): boolean {
  return typeof message === 'string' && /^daemon is at maximum concurrency\.?$/i.test(message.trim())
}

function isKnownRoute(pathname: string): boolean {
  if (
    pathname === '/health'
    || pathname === '/v1/ps'
    || pathname === '/v1/jobs'
    || pathname === '/v1/circuit-breaker/reset'
    || pathname === '/ws/daemon'
    || pathname === '/ws/client'
    || pathname === '/webhooks/github'
    || pathname === '/license/checkout'
    || pathname === '/webhooks/license'
    || pathname === '/auth/github/start'
    || pathname === '/auth/github/callback'
  ) {
    return true
  }
  return SNAPSHOT_ROUTE_PATTERN.test(pathname) || JOB_CANCEL_ROUTE_PATTERN.test(pathname)
}

function isMultiTenantMode(env: Env): boolean {
  return env.PULLD_RELAY_MODE?.trim().toLowerCase() === 'multi_tenant'
}

function tenantRateLimitPerMin(env: Env): number {
  const parsed = Number(env.PULLD_TENANT_RATE_LIMIT_PER_MIN?.trim() ?? '')
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 10_000
    ? parsed
    : DEFAULT_TENANT_RATE_LIMIT_PER_MIN
}

function parsePoolName(raw: string | null): Result<string, string> {
  if (raw === null)
    return ok(DEFAULT_POOL_NAME)
  const trimmed = raw.trim()
  if (trimmed.length === 0)
    return ok(DEFAULT_POOL_NAME)
  if (!POOL_NAME_PATTERN.test(trimmed))
    return err('Invalid pool name. Use 1 to 64 letters, digits, dots, underscores, or hyphens.')
  return ok(trimmed)
}

function parseTrustedOnlyPools(raw: string | undefined): Set<string> {
  const pools = new Set<string>()
  if (!raw)
    return pools
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (trimmed.length > 0 && POOL_NAME_PATTERN.test(trimmed))
      pools.add(trimmed.toLowerCase())
  }
  return pools
}

function parseBearerToken(header: string | null): string | null {
  if (!header)
    return null
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match?.[1] ?? null
}

function daemonSecret(env: Env): string {
  return env.PULLD_DAEMON_TOKEN?.trim() || env.PULLD_BRIDGE_SECRET?.trim() || ''
}

async function timingSafeTokenEqual(provided: string, expected: string): Promise<boolean> {
  if (expected.length === 0)
    return false
  const [aBuf, bBuf] = await Promise.all([
    crypto.subtle.digest('SHA-256', textEncoder.encode(provided)),
    crypto.subtle.digest('SHA-256', textEncoder.encode(expected)),
  ])
  const a = new Uint8Array(aBuf)
  const b = new Uint8Array(bBuf)
  let diff = a.length ^ b.length
  for (let i = 0; i < a.length; i++)
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  return diff === 0
}

function toUint8Array(blob: unknown): Uint8Array {
  if (blob instanceof Uint8Array)
    return blob
  if (blob instanceof ArrayBuffer)
    return new Uint8Array(blob)
  if (ArrayBuffer.isView(blob))
    return new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength)
  return new Uint8Array(0)
}

function mergeDriverTrustTiers(
  left: readonly TrustTier[] | undefined,
  right: readonly TrustTier[] | undefined,
): TrustTier[] | undefined {
  if (left === undefined || right === undefined)
    return undefined
  const merged = [...new Set<TrustTier>([...left, ...right])]
  return merged.length >= 2 ? undefined : merged
}

function aggregateDrivers(lists: Iterable<readonly DaemonDriverStatus[]>): DaemonDriverStatus[] {
  const byKey = new Map<string, DaemonDriverStatus>()
  for (const list of lists) {
    for (const driver of list) {
      const key = `${driver.kind}:${driver.id}`
      const existing = byKey.get(key)
      if (!existing) {
        byKey.set(key, driver)
      }
      else if (!existing.ready && driver.ready) {
        byKey.set(key, driver)
      }
      else if (existing.ready && driver.ready) {
        const mergedTiers = mergeDriverTrustTiers(existing.trustTiers, driver.trustTiers)
        byKey.set(key, {
          kind: existing.kind,
          id: existing.id,
          ready: true,
          ...(existing.detail !== undefined ? { detail: existing.detail } : {}),
          ...(mergedTiers !== undefined ? { trustTiers: mergedTiers } : {}),
        })
      }
    }
  }
  return [...byKey.values()]
}

function driverStatusToJson(driver: DaemonDriverStatus): JsonObject {
  return {
    kind: driver.kind,
    id: driver.id,
    ready: driver.ready,
    ...(driver.detail !== undefined ? { detail: driver.detail } : {}),
    ...(driver.trustTiers !== undefined ? { trustTiers: driver.trustTiers } : {}),
  }
}

const SAFE_REPO_SLUG_PATTERN = /^[\w.-]+\/[\w.-]+$/
const SAFE_OWNER_RUN_PATTERN = /^run:(\d{1,20})$/
const SAFE_GITHUB_RUN_PATH_PATTERN = /^\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d{1,20})$/i

function isSafeRepoSlug(repo: string): boolean {
  if (!SAFE_REPO_SLUG_PATTERN.test(repo))
    return false
  const [owner, name] = repo.split('/')
  return Boolean(owner && name && owner !== '.' && owner !== '..' && name !== '.' && name !== '..')
}

function extractSafeRunUrlFromMetadata(rawUrl: unknown, repo: string): string | undefined {
  if (typeof rawUrl !== 'string' || !isSafeRepoSlug(repo))
    return undefined
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  }
  catch {
    return undefined
  }
  if (
    parsed.protocol !== 'https:'
    || parsed.hostname !== 'github.com'
    || parsed.port !== ''
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.search !== ''
    || parsed.hash !== ''
  ) {
    return undefined
  }
  const match = SAFE_GITHUB_RUN_PATH_PATTERN.exec(parsed.pathname)
  if (!match?.[1] || !match[2] || match[1].toLowerCase() !== repo.toLowerCase())
    return undefined
  return `https://github.com/${repo}/actions/runs/${match[2]}`
}

function jobRowToSummary(row: JobRow): JobSummary {
  let prNumber: number | undefined
  let issueNumber: number | undefined
  let runUrl: string | undefined

  if (row.owner_run !== null && isSafeRepoSlug(row.repo)) {
    const runMatch = SAFE_OWNER_RUN_PATTERN.exec(row.owner_run)
    if (runMatch?.[1])
      runUrl = `https://github.com/${row.repo}/actions/runs/${runMatch[1]}`
  }

  try {
    const parsed: unknown = JSON.parse(row.spec_json)
    if (isPlainObject(parsed)) {
      if (isPlainObject(parsed.repo)) {
        if (isPositiveInt(parsed.repo.prNumber))
          prNumber = parsed.repo.prNumber
        if (isPositiveInt(parsed.repo.issueNumber))
          issueNumber = parsed.repo.issueNumber
      }
      if (runUrl === undefined && isPlainObject(parsed.metadata))
        runUrl = extractSafeRunUrlFromMetadata(parsed.metadata.runUrl, row.repo)
    }
  }
  catch {
    // Malformed spec_json must never break /v1/ps listing.
  }

  return {
    id: row.id,
    repo: row.repo,
    trigger: row.trigger as JobTrigger,
    trustTier: row.trust_tier as TrustTier,
    backend: row.backend as AgentBackend,
    state: row.state as JobState,
    ...(row.daemon_id !== null ? { daemonId: row.daemon_id } : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(issueNumber !== undefined ? { issueNumber } : {}),
    ...(runUrl !== undefined ? { runUrl } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastSeq: row.last_seq,
  }
}

function parseSocketAttachment(raw: unknown): SocketAttachment | null {
  if (!isPlainObject(raw))
    return null
  if (raw.role === 'daemon') {
    const pool = isNonEmptyString(raw.pool) ? raw.pool : DEFAULT_POOL_NAME
    const tenantOwnerId = isNonEmptyString(raw.tenantOwnerId) ? raw.tenantOwnerId : undefined
    if (raw.authenticated !== true)
      return { role: 'daemon', authenticated: false, pool, ...(tenantOwnerId !== undefined ? { tenantOwnerId } : {}) }
    if (
      !isNonEmptyString(raw.daemonId)
      || !isPositiveInt(raw.maxConcurrency)
      || typeof raw.connectedAt !== 'number'
      || !Number.isFinite(raw.connectedAt)
    ) {
      return { role: 'daemon', authenticated: false, pool, ...(tenantOwnerId !== undefined ? { tenantOwnerId } : {}) }
    }
    const parsedDrivers = raw.drivers !== undefined ? parseDriverStatuses(raw.drivers) : null
    const drivers: DaemonDriverStatus[] = parsedDrivers && parsedDrivers._tag === 'Ok' ? parsedDrivers.value : []
    const priority = typeof raw.priority === 'number' && Number.isSafeInteger(raw.priority) && raw.priority >= -1000 && raw.priority <= 1000
      ? raw.priority
      : undefined
    const tags = Array.isArray(raw.tags)
      ? raw.tags.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : undefined
    const repos = Array.isArray(raw.repos)
      ? raw.repos.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : undefined
    let laneLimits: DaemonLaneLimits | undefined
    if (isPlainObject(raw.laneLimits)) {
      const parsedLimits: DaemonLaneLimits = {}
      if (isPositiveInt(raw.laneLimits.review) && raw.laneLimits.review <= 64)
        parsedLimits.review = raw.laneLimits.review
      if (isPositiveInt(raw.laneLimits.patch) && raw.laneLimits.patch <= 64)
        parsedLimits.patch = raw.laneLimits.patch
      if (parsedLimits.review !== undefined || parsedLimits.patch !== undefined)
        laneLimits = parsedLimits
    }
    const pausedLanes = Array.isArray(raw.pausedLanes)
      ? raw.pausedLanes.filter((item): item is ExecutionLane => item === 'review' || item === 'patch')
      : undefined
    const uniquePausedLanes = pausedLanes
      ? [...new Set(pausedLanes)]
      : undefined
    const pauseReason = typeof raw.pauseReason === 'string' && raw.pauseReason.trim() && raw.pauseReason.trim().length <= 256
      ? raw.pauseReason.trim()
      : undefined
    return {
      role: 'daemon',
      authenticated: true,
      connectionId: isNonEmptyString(raw.connectionId) ? raw.connectionId : '',
      pool,
      ...(tenantOwnerId !== undefined ? { tenantOwnerId } : {}),
      daemonId: raw.daemonId,
      ...(isNonEmptyString(raw.instanceId) ? { instanceId: raw.instanceId } : {}),
      ...(isNonEmptyString(raw.hostname) ? { hostname: raw.hostname } : {}),
      maxConcurrency: raw.maxConcurrency,
      drivers,
      connectedAt: raw.connectedAt,
      draining: raw.draining === true,
      ...(priority !== undefined ? { priority } : {}),
      ...(tags !== undefined && tags.length > 0 ? { tags } : {}),
      ...(repos !== undefined && repos.length > 0 ? { repos } : {}),
      ...(laneLimits !== undefined ? { laneLimits } : {}),
      ...(uniquePausedLanes !== undefined ? { pausedLanes: uniquePausedLanes } : {}),
      ...(pauseReason !== undefined ? { pauseReason } : {}),
    }
  }
  if (raw.role === 'client' && raw.authenticated === true) {
    const authKind = raw.authKind === 'oidc' ? 'oidc' : raw.authKind === 'tenant' ? 'tenant' : 'secret'
    return {
      role: 'client',
      authenticated: true,
      authKind,
      socketId: isNonEmptyString(raw.socketId) ? raw.socketId : '',
      ...(isNonEmptyString(raw.repo) ? { repo: raw.repo } : {}),
      ...(isNonEmptyString(raw.ownerRun) ? { ownerRun: raw.ownerRun } : {}),
      ...(raw.maxTrustTier === 'trusted' || raw.maxTrustTier === 'untrusted' ? { maxTrustTier: raw.maxTrustTier } : {}),
      ...(isNonEmptyString(raw.jobId) ? { jobId: raw.jobId } : {}),
      cancelOnDisconnect: raw.cancelOnDisconnect === true,
      ...(raw.supportsTools === true ? { supportsTools: true } : {}),
    }
  }
  return null
}

async function readBoundedBytes(request: Request, maxBytes: number): Promise<Result<Uint8Array<ArrayBuffer>, ReadBodyError>> {
  const contentLengthHeader = request.headers.get('content-length')
  if (contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader)
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes)
      return err({ _tag: 'PayloadTooLarge' })
  }

  if (!request.body)
    return ok(new Uint8Array(new ArrayBuffer(0)))

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        // Cancel remaining body stream when payload exceeds limit; cancel errors are ignorable.
        await reader.cancel().catch(() => {})
        return err({ _tag: 'PayloadTooLarge' })
      }
      chunks.push(value)
    }
  }
  catch (cause) {
    return err({
      _tag: 'ReadFailed',
      message: cause instanceof Error ? cause.message : 'Failed to read request body.',
    })
  }
  finally {
    reader.releaseLock()
  }

  const combined = new Uint8Array(new ArrayBuffer(totalBytes))
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return ok(combined)
}

async function readBoundedJsonObject(request: Request, maxBytes: number): Promise<Result<JsonObject, ReadBodyError>> {
  if (!request.body)
    return err({ _tag: 'InvalidJson', message: 'Request body is required.' })

  const bytesResult = await readBoundedBytes(request, maxBytes)
  if (bytesResult._tag === 'Err')
    return bytesResult

  let parsed: unknown
  try {
    parsed = JSON.parse(textDecoder.decode(bytesResult.value))
  }
  catch {
    return err({ _tag: 'InvalidJson', message: 'Request body must be valid JSON.' })
  }

  if (!isPlainObject(parsed))
    return err({ _tag: 'InvalidJson', message: 'Request body must be a JSON object.' })

  return ok(parsed as JsonObject)
}

function jsonResponse(body: JsonValue, status: number, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers(extraHeaders)
  headers.set('content-type', 'application/json; charset=utf-8')
  return new Response(JSON.stringify(body), { status, headers })
}

function errorResponse(status: number, code: string, message: string, extraHeaders?: Record<string, string>): Response {
  return jsonResponse({ ok: false, error: { code, message } }, status, extraHeaders)
}

function githubVerificationUnavailable(retryAfterSec: number): Response {
  return errorResponse(
    502,
    'github_unavailable',
    `GitHub could not verify the pull request. Retry in ${retryAfterSec} seconds.`,
    { 'retry-after': String(retryAfterSec) },
  )
}

function normalizeCloseCode(code: number): number {
  if (code === 1000 || (code >= 3000 && code <= 4999))
    return code
  return 1000
}

function safeClose(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(normalizeCloseCode(code), reason.slice(0, 120))
  }
  catch {
    // Socket is already closing or closed; close cleanup error is ignorable.
  }
}

function sendDaemonFrame(ws: WebSocket, frame: RelayToDaemonFrame): boolean {
  try {
    ws.send(JSON.stringify(frame))
    return true
  }
  catch {
    return false
  }
}

function sendClientFrame(ws: WebSocket, frame: RelayToClientFrame): boolean {
  try {
    ws.send(JSON.stringify(frame))
    return true
  }
  catch {
    return false
  }
}

function driverSupportsTrustTier(driver: DaemonDriverStatus, trustTier?: TrustTier): boolean {
  if (!trustTier || driver.trustTiers === undefined)
    return true
  return driver.trustTiers.includes(trustTier)
}

function resolveTargetBackendForSpec(spec: Pick<JobSpec, 'backend' | 'model'>): AgentBackend {
  if (spec.backend !== 'auto')
    return spec.backend
  return inferBackendFromModel(spec.model) ?? 'auto'
}

function daemonHasAnyReadyDriver(drivers: readonly DaemonDriverStatus[]): boolean {
  return drivers.some(driver => driver.ready)
}

function daemonMatchesJob(
  drivers: readonly DaemonDriverStatus[],
  spec: Pick<JobSpec, 'backend' | 'trustTier' | 'model'>,
): boolean {
  const targetBackend = resolveTargetBackendForSpec(spec)
  if (targetBackend === 'auto') {
    if (spec.model?.trim()) {
      const primary = drivers.find(driver => driver.ready)
      return primary !== undefined && driverSupportsTrustTier(primary, spec.trustTier)
    }
    return drivers.some(driver => driver.ready && driverSupportsTrustTier(driver, spec.trustTier))
  }
  return drivers.some(driver => driver.kind === targetBackend && driver.ready && driverSupportsTrustTier(driver, spec.trustTier))
}

function daemonMatchesRepo(repos: readonly string[] | undefined, repoFull: string | undefined): boolean {
  if (!repos || repos.length === 0 || !repoFull)
    return true
  const normalizedRepo = repoFull.trim().toLowerCase()
  const [owner] = normalizedRepo.split('/')
  for (const pattern of repos) {
    const normalizedPattern = pattern.trim().toLowerCase()
    if (normalizedPattern === normalizedRepo)
      return true
    if (owner && normalizedPattern === `${owner}/*`)
      return true
  }
  return false
}

function extractRequiredTags(spec: Pick<JobSpec, 'metadata'>): string[] {
  const raw = spec.metadata?.requiredTags
  if (!Array.isArray(raw))
    return []
  const tags: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim().length > 0)
      tags.push(item.trim().toLowerCase())
  }
  return tags
}

function daemonMatchesTags(daemonTags: readonly string[] | undefined, requiredTags: readonly string[]): boolean {
  if (requiredTags.length === 0)
    return true
  if (!daemonTags || daemonTags.length === 0)
    return false
  const tagSet = new Set(daemonTags.map(tag => tag.trim().toLowerCase()))
  return requiredTags.every(required => tagSet.has(required))
}

function daemonMatchesSpecRouting(
  attachment: Pick<AuthenticatedDaemonAttachment, 'drivers' | 'tags' | 'repos'>,
  spec: Pick<JobSpec, 'backend' | 'trustTier' | 'model' | 'metadata'> & { repo?: Pick<JobSpec['repo'], 'owner' | 'name'> },
): boolean {
  if (!daemonMatchesJob(attachment.drivers, spec))
    return false
  const repoFull = spec.repo ? `${spec.repo.owner}/${spec.repo.name}` : undefined
  if (!daemonMatchesRepo(attachment.repos, repoFull))
    return false
  if (!daemonMatchesTags(attachment.tags, extractRequiredTags(spec)))
    return false
  return true
}

interface SelectBestDaemonLaneContext {
  activeLaneCounts: ReadonlyMap<string, Record<ExecutionLane, number>>
  activeLaneBackoffs: ReadonlyMap<string, number>
  now: number
}

function selectBestDaemon(
  candidates: readonly DaemonCandidate[],
  activeCounts: ReadonlyMap<string, number>,
  spec: JobSpec,
  laneContext?: SelectBestDaemonLaneContext,
): DaemonCandidate | null {
  let selected: DaemonCandidate | null = null
  let selectedPriority = Number.NEGATIVE_INFINITY
  let selectedLoad = Number.POSITIVE_INFINITY
  let selectedConnectedAt = Number.POSITIVE_INFINITY
  const jobLane = resolveJobLane(spec)

  for (const candidate of candidates) {
    const { daemonId, maxConcurrency, connectedAt, draining, laneLimits } = candidate.attachment
    if (draining || candidate.attachment.pausedLanes?.includes(jobLane))
      continue
    if (!daemonMatchesSpecRouting(candidate.attachment, spec))
      continue
    const active = activeCounts.get(daemonId) ?? 0
    if (active >= maxConcurrency)
      continue
    if (laneContext) {
      const laneBackoffUntil = laneContext.activeLaneBackoffs.get(`${daemonId}\0${jobLane}`) ?? 0
      const jobBackoffUntil = laneContext.activeLaneBackoffs.get(`${daemonId}\0job:${spec.id}`) ?? 0
      if (Math.max(laneBackoffUntil, jobBackoffUntil) > laneContext.now)
        continue
      const laneLimit = laneLimits?.[jobLane]
      if (laneLimit !== undefined) {
        const activeInLane = laneContext.activeLaneCounts.get(daemonId)?.[jobLane] ?? 0
        if (activeInLane >= laneLimit)
          continue
      }
    }
    const priority = candidate.attachment.priority ?? 0
    const load = active / maxConcurrency
    if (
      priority > selectedPriority
      || (priority === selectedPriority && load < selectedLoad)
      || (priority === selectedPriority && load === selectedLoad && connectedAt < selectedConnectedAt)
    ) {
      selected = candidate
      selectedPriority = priority
      selectedLoad = load
      selectedConnectedAt = connectedAt
    }
  }

  return selected
}

export class BridgeRelay extends DurableObject<Env> {
  private readonly licenseCheckout = createLicenseCheckout(this.env)
  private schemaReady = false
  private readonly prPublishChains = new Map<string, Promise<void>>()
  private readonly fallbackRequests = new Map<string, AbortController>()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    if (
      typeof ctx?.setWebSocketAutoResponse === 'function'
      && typeof WebSocketRequestResponsePair === 'function'
    ) {
      this.ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair(RELAY_WS_AUTO_PING, RELAY_WS_AUTO_PONG),
      )
    }
  }

  private ensureSchema(): void {
    if (this.schemaReady)
      return
    const sql = this.ctx.storage.sql
    sql.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        trigger TEXT NOT NULL,
        trust_tier TEXT NOT NULL,
        backend TEXT NOT NULL,
        state TEXT NOT NULL,
        daemon_id TEXT,
        owner_run TEXT,
        spec_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0,
        claim_deadline_at INTEGER,
        job_deadline_at INTEGER,
        assignment_token TEXT,
        assigned_connection_id TEXT
      )
    `)
    const jobColumns = sql.exec<{ name: string }>('PRAGMA table_info(jobs)').toArray()
    if (!jobColumns.some(col => col.name === 'owner_run'))
      sql.exec('ALTER TABLE jobs ADD COLUMN owner_run TEXT')
    if (!jobColumns.some(col => col.name === 'claim_deadline_at'))
      sql.exec('ALTER TABLE jobs ADD COLUMN claim_deadline_at INTEGER')
    if (!jobColumns.some(col => col.name === 'job_deadline_at'))
      sql.exec('ALTER TABLE jobs ADD COLUMN job_deadline_at INTEGER')
    if (!jobColumns.some(col => col.name === 'assignment_token'))
      sql.exec('ALTER TABLE jobs ADD COLUMN assignment_token TEXT')
    if (!jobColumns.some(col => col.name === 'assigned_connection_id'))
      sql.exec('ALTER TABLE jobs ADD COLUMN assigned_connection_id TEXT')
    sql.exec(`
      CREATE TABLE IF NOT EXISTS events (
        job_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (job_id, seq)
      )
    `)
    sql.exec(`
      CREATE TABLE IF NOT EXISTS snapshots (
        id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        data BLOB NOT NULL,
        content_type TEXT NOT NULL,
        repo TEXT,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (id, chunk_index)
      )
    `)
    sql.exec(`
      CREATE TABLE IF NOT EXISTS snapshot_bindings (
        snapshot_id TEXT PRIMARY KEY,
        job_id TEXT,
        repo TEXT,
        owner_run TEXT,
        sealed INTEGER NOT NULL DEFAULT 0,
        shared INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL
      )
    `)
    const bindingColumns = sql.exec<{ name: string }>('PRAGMA table_info(snapshot_bindings)').toArray()
    if (!bindingColumns.some(col => col.name === 'shared'))
      sql.exec('ALTER TABLE snapshot_bindings ADD COLUMN shared INTEGER NOT NULL DEFAULT 0')
    sql.exec(`
      CREATE TABLE IF NOT EXISTS snapshot_job_grants (
        snapshot_id TEXT NOT NULL,
        job_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (snapshot_id, job_id)
      )
    `)
    sql.exec(`
      CREATE TABLE IF NOT EXISTS lazy_snapshots (
        snapshot_id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        ref_sha TEXT NOT NULL,
        installation_id INTEGER,
        expires_at INTEGER NOT NULL
      )
    `)
    sql.exec('CREATE INDEX IF NOT EXISTS idx_jobs_state_created ON jobs (state, created_at)')
    sql.exec('CREATE INDEX IF NOT EXISTS idx_snapshots_expires ON snapshots (expires_at)')
    sql.exec('CREATE INDEX IF NOT EXISTS idx_snapshot_bindings_expires ON snapshot_bindings (expires_at)')
    sql.exec('CREATE INDEX IF NOT EXISTS idx_snapshot_job_grants_expires ON snapshot_job_grants (expires_at)')
    sql.exec('CREATE INDEX IF NOT EXISTS idx_lazy_snapshots_expires ON lazy_snapshots (expires_at)')
    sql.exec(`
      CREATE TABLE IF NOT EXISTS tool_channels (
        job_id TEXT PRIMARY KEY,
        client_token TEXT NOT NULL
      )
    `)
    sql.exec(`
      CREATE TABLE IF NOT EXISTS tool_pending_calls (
        job_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        socket_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (job_id, call_id)
      )
    `)
    sql.exec(`
      CREATE TABLE IF NOT EXISTS tool_completed_calls (
        job_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        completed_at INTEGER NOT NULL,
        PRIMARY KEY (job_id, call_id)
      )
    `)
    sql.exec(`
      CREATE TABLE IF NOT EXISTS daemon_disconnects (
        daemon_id TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      )
    `)
    sql.exec(`
      CREATE TABLE IF NOT EXISTS daemon_backoffs (
        daemon_id TEXT PRIMARY KEY,
        until_at INTEGER NOT NULL
      )
    `)
    sql.exec(`
      CREATE TABLE IF NOT EXISTS daemon_lane_backoffs (
        daemon_id TEXT NOT NULL,
        lane TEXT NOT NULL,
        until_at INTEGER NOT NULL,
        PRIMARY KEY (daemon_id, lane)
      )
    `)
    sql.exec(`
      CREATE TABLE IF NOT EXISTS daemon_owners (
        daemon_id TEXT PRIMARY KEY,
        instance_id TEXT,
        draining INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      )
    `)
    sql.exec(`
      CREATE TABLE IF NOT EXISTS client_disconnects (
        job_id TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      )
    `)
    sql.exec(`
      CREATE TABLE IF NOT EXISTS daemon_pending_frames (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        daemon_id TEXT NOT NULL,
        job_id TEXT NOT NULL,
        frame_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `)
    sql.exec('CREATE INDEX IF NOT EXISTS idx_daemon_pending_frames_daemon ON daemon_pending_frames (daemon_id, id)')
    sql.exec(`
      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        delivery_id TEXT PRIMARY KEY,
        event_name TEXT NOT NULL,
        repo TEXT,
        state TEXT NOT NULL DEFAULT 'pending',
        payload_json TEXT,
        origin TEXT,
        pool TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at INTEGER,
        delivery_seq INTEGER NOT NULL DEFAULT 0,
        received_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        reason TEXT
      )
    `)
    const webhookDeliveryCols = sql.exec<{ name: string }>('PRAGMA table_info(webhook_deliveries)').toArray()
    if (!webhookDeliveryCols.some(col => col.name === 'state'))
      sql.exec('ALTER TABLE webhook_deliveries ADD COLUMN state TEXT NOT NULL DEFAULT \'processed\'')
    if (!webhookDeliveryCols.some(col => col.name === 'payload_json'))
      sql.exec('ALTER TABLE webhook_deliveries ADD COLUMN payload_json TEXT')
    if (!webhookDeliveryCols.some(col => col.name === 'origin'))
      sql.exec('ALTER TABLE webhook_deliveries ADD COLUMN origin TEXT')
    if (!webhookDeliveryCols.some(col => col.name === 'pool'))
      sql.exec('ALTER TABLE webhook_deliveries ADD COLUMN pool TEXT')
    if (!webhookDeliveryCols.some(col => col.name === 'attempts'))
      sql.exec('ALTER TABLE webhook_deliveries ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0')
    if (!webhookDeliveryCols.some(col => col.name === 'next_retry_at'))
      sql.exec('ALTER TABLE webhook_deliveries ADD COLUMN next_retry_at INTEGER')
    if (!webhookDeliveryCols.some(col => col.name === 'delivery_seq'))
      sql.exec('ALTER TABLE webhook_deliveries ADD COLUMN delivery_seq INTEGER NOT NULL DEFAULT 0')
    if (!webhookDeliveryCols.some(col => col.name === 'reason'))
      sql.exec('ALTER TABLE webhook_deliveries ADD COLUMN reason TEXT')
    sql.exec(`
      CREATE TABLE IF NOT EXISTS webhook_jobs (
        job_id TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        job_trigger TEXT NOT NULL DEFAULT 'pr_review',
        delivery_seq INTEGER NOT NULL DEFAULT 0,
        pr_number INTEGER,
        issue_number INTEGER,
        head_sha TEXT,
        base_ref TEXT,
        base_sha TEXT,
        trusted_policy_yaml TEXT,
        nested_policies_json TEXT,
        changed_files_json TEXT,
        compare_complete INTEGER NOT NULL DEFAULT 1,
        policy_coverage_complete INTEGER NOT NULL DEFAULT 1,
        check_run_id INTEGER,
        is_fork INTEGER NOT NULL DEFAULT 0,
        allowed_outputs_json TEXT NOT NULL,
        published INTEGER NOT NULL DEFAULT 0,
        publish_state TEXT NOT NULL DEFAULT 'pending',
        publish_attempts INTEGER NOT NULL DEFAULT 0,
        next_publish_at INTEGER,
        job_status TEXT,
        job_message TEXT,
        created_at INTEGER NOT NULL
      )
    `)
    const webhookJobCols = sql.exec<{ name: string }>('PRAGMA table_info(webhook_jobs)').toArray()
    if (!webhookJobCols.some(col => col.name === 'job_trigger'))
      sql.exec('ALTER TABLE webhook_jobs ADD COLUMN job_trigger TEXT NOT NULL DEFAULT \'pr_review\'')
    if (!webhookJobCols.some(col => col.name === 'delivery_seq'))
      sql.exec('ALTER TABLE webhook_jobs ADD COLUMN delivery_seq INTEGER NOT NULL DEFAULT 0')
    if (!webhookJobCols.some(col => col.name === 'base_sha'))
      sql.exec('ALTER TABLE webhook_jobs ADD COLUMN base_sha TEXT')
    if (!webhookJobCols.some(col => col.name === 'trusted_policy_yaml'))
      sql.exec('ALTER TABLE webhook_jobs ADD COLUMN trusted_policy_yaml TEXT')
    if (!webhookJobCols.some(col => col.name === 'nested_policies_json'))
      sql.exec('ALTER TABLE webhook_jobs ADD COLUMN nested_policies_json TEXT')
    if (!webhookJobCols.some(col => col.name === 'changed_files_json'))
      sql.exec('ALTER TABLE webhook_jobs ADD COLUMN changed_files_json TEXT')
    if (!webhookJobCols.some(col => col.name === 'compare_complete'))
      sql.exec('ALTER TABLE webhook_jobs ADD COLUMN compare_complete INTEGER NOT NULL DEFAULT 1')
    if (!webhookJobCols.some(col => col.name === 'policy_coverage_complete'))
      sql.exec('ALTER TABLE webhook_jobs ADD COLUMN policy_coverage_complete INTEGER NOT NULL DEFAULT 1')
    if (!webhookJobCols.some(col => col.name === 'publish_state'))
      sql.exec('ALTER TABLE webhook_jobs ADD COLUMN publish_state TEXT NOT NULL DEFAULT \'pending\'')
    if (!webhookJobCols.some(col => col.name === 'publish_attempts'))
      sql.exec('ALTER TABLE webhook_jobs ADD COLUMN publish_attempts INTEGER NOT NULL DEFAULT 0')
    if (!webhookJobCols.some(col => col.name === 'next_publish_at'))
      sql.exec('ALTER TABLE webhook_jobs ADD COLUMN next_publish_at INTEGER')
    if (!webhookJobCols.some(col => col.name === 'job_status'))
      sql.exec('ALTER TABLE webhook_jobs ADD COLUMN job_status TEXT')
    if (!webhookJobCols.some(col => col.name === 'job_message'))
      sql.exec('ALTER TABLE webhook_jobs ADD COLUMN job_message TEXT')
    sql.exec(`
      CREATE TABLE IF NOT EXISTS do_identity (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        tenant_owner_id TEXT,
        pool TEXT NOT NULL,
        updated_at INTEGER NOT NULL DEFAULT 0
      )
    `)
    if (!sql.exec<{ name: string }>('PRAGMA table_info(do_identity)').toArray().some(col => col.name === 'updated_at')) {
      sql.exec('ALTER TABLE do_identity ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0')
      // The last sign of its computers and jobs says when somebody used this account. Without one, its time starts now.
      sql.exec('UPDATE do_identity SET updated_at = COALESCE((SELECT MAX(updated_at) FROM (SELECT updated_at FROM daemon_owners UNION ALL SELECT updated_at FROM jobs)), ?)', Date.now())
    }
    sql.exec(`
      CREATE TABLE IF NOT EXISTS repo_outcomes (
        repo TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        record_json TEXT NOT NULL,
        merged_at TEXT NOT NULL,
        breaker_counted INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (repo, pr_number)
      )
    `)
    const outcomeCols = sql.exec<{ name: string }>('PRAGMA table_info(repo_outcomes)').toArray()
    if (!outcomeCols.some(col => col.name === 'breaker_counted'))
      sql.exec('ALTER TABLE repo_outcomes ADD COLUMN breaker_counted INTEGER NOT NULL DEFAULT 1')
    sql.exec(`
      CREATE TABLE IF NOT EXISTS repo_circuit_breaker (
        repo TEXT PRIMARY KEY,
        status_tag TEXT NOT NULL,
        recommended_action TEXT NOT NULL,
        reasons_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `)
    sql.exec(`
      CREATE TABLE IF NOT EXISTS tenant_rate_limits (
        bucket TEXT PRIMARY KEY,
        count INTEGER NOT NULL,
        reset_at INTEGER NOT NULL
      )
    `)
    sql.exec(`
      CREATE TABLE IF NOT EXISTS license_deliveries (
        dedup_key TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        order_id TEXT NOT NULL,
        tier TEXT NOT NULL,
        delivered_at INTEGER NOT NULL
      )
    `)
    sql.exec(`
      CREATE TABLE IF NOT EXISTS license_delivery_attempts (
        dedup_key TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        started_at INTEGER NOT NULL
      )
    `)
    this.schemaReady = true
  }

  /**
   * Every entry but `alarm` starts here. A part from before the clean-up has no alarm, so its first visit plans one.
   * `alarm` must not do this. It plans the next alarm at its end, and a second plan could move that one away.
   */
  private async wake(): Promise<void> {
    if (this.schemaReady)
      return
    this.ensureSchema()
    const forgetAt = this.nextForgetAt()
    if (forgetAt !== null)
      await this.scheduleCleanupAlarm(Math.max(forgetAt, Date.now() + 1_000))
  }

  /** When the next record of a computer, an account or an order is old enough to go. */
  private nextForgetAt(): number | null {
    return this.ctx.storage.sql.exec<MinTsRow>(
      `SELECT MIN(at) AS min_ts FROM (
         SELECT updated_at + ${IDLE_RECORD_TTL_MS} AS at FROM daemon_owners
         UNION ALL SELECT updated_at + ${IDLE_RECORD_TTL_MS} FROM do_identity
         UNION ALL SELECT delivered_at + ${ORDER_TTL_MS} FROM license_deliveries
         UNION ALL SELECT started_at * 1000 + ${ORDER_TTL_MS} FROM license_delivery_attempts
         UNION ALL SELECT reset_at + ${COUNTER_TTL_MS} FROM tenant_rate_limits
       )`,
    ).toArray()[0]?.min_ts ?? null
  }

  override async fetch(request: Request): Promise<Response> {
    await this.wake()
    const url = new URL(request.url)

    if (url.pathname === '/internal/quota') {
      if (request.method !== 'POST')
        return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' })
      return this.handleInternalQuota(request)
    }

    if (url.pathname === '/webhooks/github') {
      if (request.method !== 'POST')
        return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' })
      return this.handleWebhook(request)
    }

    if (url.pathname === '/license/checkout')
      return this.licenseCheckout(this.env.PULLD_PUBLIC_LICENSE_CHECKOUT === '1' || url.hostname === 'relay.pulld.dev')

    if (url.pathname === '/webhooks/license') {
      if (!isLicenseWebhookEnabled(this.env))
        return errorResponse(404, 'not_found', 'Not found.')
      if (request.method !== 'POST')
        return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' })
      return this.handleLicenseWebhook(request)
    }

    if (url.pathname === '/health') {
      if (request.method !== 'GET')
        return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' })
      return this.handleHealth()
    }

    if (url.pathname === '/v1/ps') {
      if (request.method !== 'GET')
        return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' })
      return this.handlePs(request)
    }

    if (url.pathname === '/v1/jobs') {
      if (request.method !== 'POST')
        return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' })
      return this.handleCreateJob(request)
    }

    if (url.pathname === '/v1/circuit-breaker/reset') {
      if (request.method !== 'POST')
        return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' })
      return this.handleResetCircuitBreaker(request)
    }

    const cancelMatch = JOB_CANCEL_ROUTE_PATTERN.exec(url.pathname)
    if (cancelMatch) {
      if (request.method !== 'POST')
        return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' })
      const jobId = decodeURIComponent(cancelMatch[1] ?? '')
      return this.handleCancelJob(request, jobId)
    }

    const snapshotMatch = SNAPSHOT_ROUTE_PATTERN.exec(url.pathname)
    if (snapshotMatch) {
      const snapshotId = decodeURIComponent(snapshotMatch[1] ?? '')
      if (request.method === 'PUT')
        return this.handlePutSnapshot(request, snapshotId)
      if (request.method === 'GET')
        return this.handleGetSnapshot(request, snapshotId)
      return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET, PUT' })
    }

    if (url.pathname === '/ws/daemon') {
      if (request.method !== 'GET')
        return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' })
      return this.handleDaemonConnect(request)
    }

    if (url.pathname === '/ws/client') {
      if (request.method !== 'GET')
        return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' })
      return this.handleClientConnect(request)
    }

    return errorResponse(404, 'not_found', 'Not found.')
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.wake()
    const rawText = typeof message === 'string' ? message : textDecoder.decode(message)
    const attachment = parseSocketAttachment(ws.deserializeAttachment())
    if (!attachment) {
      safeClose(ws, UNAUTHORIZED_CLOSE_CODE, 'Unknown socket attachment.')
      return
    }

    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(rawText)
    }
    catch {
      if (attachment.role === 'daemon') {
        sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Frame must be valid JSON.' })
        if (!attachment.authenticated)
          safeClose(ws, UNAUTHORIZED_CLOSE_CODE, 'Frame must be valid JSON.')
      }
      else {
        sendClientFrame(ws, { _tag: 'RelayError', message: 'Frame must be valid JSON.' })
      }
      return
    }

    if (attachment.role === 'daemon') {
      await this.handleDaemonMessage(ws, attachment, parsedJson)
      return
    }

    await this.handleClientMessage(ws, attachment, parsedJson)
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    await this.wake()
    const attachment = parseSocketAttachment(ws.deserializeAttachment())
    if (attachment?.role === 'daemon' && attachment.authenticated) {
      this.clearDaemonBackoff(attachment.daemonId)
      if (attachment.draining && !this.findDaemonSocket(attachment.daemonId, ws))
        await this.requeueUnclaimedJobsForDaemon(attachment.daemonId)
      await this.scheduleDaemonDisconnectGrace(attachment.daemonId, ws)
    }
    else if (attachment?.role === 'client' && attachment.cancelOnDisconnect && attachment.jobId) {
      await this.scheduleClientDisconnectGrace(attachment.jobId, ws)
    }
    safeClose(ws, code, reason)
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    await this.wake()
    const attachment = parseSocketAttachment(ws.deserializeAttachment())
    if (attachment?.role === 'daemon' && attachment.authenticated) {
      this.clearDaemonBackoff(attachment.daemonId)
      if (attachment.draining && !this.findDaemonSocket(attachment.daemonId, ws))
        await this.requeueUnclaimedJobsForDaemon(attachment.daemonId)
      await this.scheduleDaemonDisconnectGrace(attachment.daemonId, ws)
    }
    else if (attachment?.role === 'client' && attachment.cancelOnDisconnect && attachment.jobId) {
      await this.scheduleClientDisconnectGrace(attachment.jobId, ws)
    }
    safeClose(ws, 1011, 'WebSocket error.')
  }

  override async alarm(): Promise<void> {
    this.ensureSchema()
    const now = Date.now()

    // 0. Purge expired persisted daemon backoffs.
    this.ctx.storage.sql.exec('DELETE FROM daemon_backoffs WHERE until_at <= ?', now)
    this.ctx.storage.sql.exec('DELETE FROM daemon_lane_backoffs WHERE until_at <= ?', now)

    // 0a. Fail jobs for daemons whose reconnect grace window expired without reconnecting.
    const expiredDisconnects = this.ctx.storage.sql
      .exec<DaemonDisconnectRow>('SELECT daemon_id, expires_at FROM daemon_disconnects WHERE expires_at <= ?', now)
      .toArray()
    for (const row of expiredDisconnects) {
      this.ctx.storage.sql.exec('DELETE FROM daemon_disconnects WHERE daemon_id = ?', row.daemon_id)
      if (!this.findDaemonSocket(row.daemon_id))
        await this.failJobsForDaemon(row.daemon_id, 'Daemon disconnected.')
    }

    // 0b. Cancel jobs for cancelOnDisconnect clients whose reconnect grace window expired without reconnecting.
    const expiredClientDisconnects = this.ctx.storage.sql
      .exec<ClientDisconnectRow>('SELECT job_id, expires_at FROM client_disconnects WHERE expires_at <= ?', now)
      .toArray()
    for (const row of expiredClientDisconnects) {
      this.ctx.storage.sql.exec('DELETE FROM client_disconnects WHERE job_id = ?', row.job_id)
      if (!this.findJobClientSocket(row.job_id, undefined, true))
        await this.cancelJob(row.job_id, 'Client disconnected.')
    }

    // 0c. Re-queue running jobs whose daemon never sent `job.claimed` before `claim_deadline_at` (e.g. sleeping laptop socket).
    const expiredClaimJobs = this.ctx.storage.sql
      .exec<JobRow>(
        'SELECT * FROM jobs WHERE state = \'running\' AND claim_deadline_at IS NOT NULL AND claim_deadline_at <= ?',
        now,
      )
      .toArray()
    for (const job of expiredClaimJobs) {
      if (job.job_deadline_at !== null && job.job_deadline_at <= now)
        continue
      if (!this.isJobAssignmentUnclaimed(job.id)) {
        this.ctx.storage.sql.exec('UPDATE jobs SET claim_deadline_at = NULL WHERE id = ?', job.id)
        continue
      }
      if (job.daemon_id !== null) {
        this.setDaemonBackoff(job.daemon_id, now + CONCURRENCY_RETRY_DELAY_MS)
        const assignedDaemon = this.findDaemonSocket(job.daemon_id)
        if (assignedDaemon) {
          sendDaemonFrame(assignedDaemon.socket, {
            _tag: 'JobCancel',
            jobId: job.id,
            reason: 'Assignment claim deadline expired; job requeued.',
          })
        }
      }
      const event = this.appendJobEvent(
        job,
        {
          type: 'job.queued',
          repo: job.repo,
          trigger: job.trigger as JobTrigger,
          trustTier: job.trust_tier as TrustTier,
        },
        'queued',
        null,
      )
      this.broadcastToClients(job.id, { _tag: 'RelayEvent', event })
    }

    // 0d. Fail queued or running jobs whose overall `job_deadline_at` expired so zombie sockets or claim retry loops never strand jobs forever.
    const expiredDeadlineJobs = this.ctx.storage.sql
      .exec<JobRow>(
        'SELECT * FROM jobs WHERE state IN (\'queued\', \'running\') AND job_deadline_at IS NOT NULL AND job_deadline_at <= ?',
        now,
      )
      .toArray()
    for (const job of expiredDeadlineJobs) {
      this.stopJob(job, 'failed', 'Job deadline exceeded (daemon unresponsive).')
    }

    // 1. Purge expired SQLite snapshots, grants, lazy snapshots, webhook deliveries, and rate limits.
    this.ctx.storage.sql.exec('DELETE FROM snapshots WHERE expires_at <= ?', now)
    this.ctx.storage.sql.exec('DELETE FROM snapshot_bindings WHERE expires_at <= ?', now)
    this.ctx.storage.sql.exec('DELETE FROM snapshot_job_grants WHERE expires_at <= ?', now)
    this.ctx.storage.sql.exec('DELETE FROM lazy_snapshots WHERE expires_at <= ?', now)
    this.ctx.storage.sql.exec('DELETE FROM webhook_deliveries WHERE expires_at <= ?', now)
    this.ctx.storage.sql.exec('DELETE FROM tenant_rate_limits WHERE reset_at <= ?', now)

    // 2. Purge expired R2 snapshots if an R2 bucket is bound.
    let nextR2Snapshot: number | null = null
    if (this.env.SNAPSHOTS)
      nextR2Snapshot = await this.purgeExpiredR2Snapshots(this.env.SNAPSHOTS, now)

    // 2b. Forget who stopped using the relay. A daemon that comes back registers again, and a job records its account again.
    const idleCutoff = now - IDLE_RECORD_TTL_MS
    for (const { daemon_id } of this.ctx.storage.sql.exec<DaemonOwnerRow>('SELECT * FROM daemon_owners WHERE updated_at <= ?', idleCutoff).toArray()) {
      if (this.findDaemonSocket(daemon_id))
        this.ctx.storage.sql.exec('UPDATE daemon_owners SET updated_at = ? WHERE daemon_id = ?', now, daemon_id)
      else
        this.ctx.storage.sql.exec('DELETE FROM daemon_owners WHERE daemon_id = ?', daemon_id)
    }
    this.ctx.storage.sql.exec('DELETE FROM do_identity WHERE updated_at <= ?', idleCutoff)
    this.ctx.storage.sql.exec('DELETE FROM license_deliveries WHERE delivered_at <= ?', now - ORDER_TTL_MS)
    // This table counts in seconds.
    this.ctx.storage.sql.exec('DELETE FROM license_delivery_attempts WHERE started_at * 1000 <= ?', now - ORDER_TTL_MS)

    // 3. Purge terminal jobs older than 24h and their orphaned events.
    const jobCutoff = now - COMPLETED_JOB_TTL_MS
    this.ctx.storage.sql.exec(
      'DELETE FROM jobs WHERE state IN (\'succeeded\', \'failed\', \'cancelled\') AND updated_at <= ?',
      jobCutoff,
    )
    this.ctx.storage.sql.exec('DELETE FROM events WHERE job_id NOT IN (SELECT id FROM jobs)')
    this.ctx.storage.sql.exec('DELETE FROM tool_channels WHERE job_id NOT IN (SELECT id FROM jobs)')
    this.ctx.storage.sql.exec('DELETE FROM tool_pending_calls WHERE job_id NOT IN (SELECT id FROM jobs)')
    this.ctx.storage.sql.exec('DELETE FROM tool_completed_calls WHERE job_id NOT IN (SELECT id FROM jobs)')
    this.ctx.storage.sql.exec('DELETE FROM daemon_pending_frames WHERE job_id NOT IN (SELECT id FROM jobs)')
    this.ctx.storage.sql.exec('DELETE FROM client_disconnects WHERE job_id NOT IN (SELECT id FROM jobs)')
    this.ctx.storage.sql.exec('DELETE FROM webhook_jobs WHERE job_id NOT IN (SELECT id FROM jobs)')

    // 4. Retry due accepted webhook deliveries (transient GitHub API failures after 202 Accepted).
    const dueDeliveries = this.ctx.storage.sql
      .exec<WebhookDeliveryRow>(
        `SELECT * FROM webhook_deliveries
         WHERE state IN ('pending', 'processing')
           AND payload_json IS NOT NULL
           AND next_retry_at IS NOT NULL
           AND next_retry_at <= ?`,
        now,
      )
      .toArray()
    for (const delivRow of dueDeliveries) {
      let parsedPayload: unknown
      try {
        parsedPayload = JSON.parse(delivRow.payload_json!)
      }
      catch {
        this.ctx.storage.sql.exec(
          'UPDATE webhook_deliveries SET state = \'failed\', payload_json = NULL, next_retry_at = NULL WHERE delivery_id = ?',
          delivRow.delivery_id,
        )
        continue
      }
      const nextAttempt = delivRow.attempts + 1
      this.ctx.storage.sql.exec(
        'UPDATE webhook_deliveries SET state = \'processing\', attempts = ?, next_retry_at = ? WHERE delivery_id = ?',
        nextAttempt,
        now + 60_000,
        delivRow.delivery_id,
      )
      await this.processAcceptedWebhookDelivery({
        deliveryId: delivRow.delivery_id,
        eventName: delivRow.event_name,
        parsedPayload,
        origin: delivRow.origin ?? 'https://relay.invalid',
        pool: delivRow.pool ?? DEFAULT_POOL_NAME,
        deliverySeq: delivRow.delivery_seq,
        attempt: nextAttempt,
      })
    }

    // 5. Retry due webhook publications (failed transient GitHub writes or evicted publishing leases).
    const duePublications = this.ctx.storage.sql
      .exec<WebhookJobRow>(
        `SELECT * FROM webhook_jobs
         WHERE publish_state IN ('pending', 'publishing')
           AND published = 0
           AND next_publish_at IS NOT NULL
           AND next_publish_at <= ?
           AND job_status IS NOT NULL`,
        now,
      )
      .toArray()
    for (const pubRow of duePublications) {
      const status = (pubRow.job_status === 'succeeded' || pubRow.job_status === 'failed' || pubRow.job_status === 'cancelled')
        ? pubRow.job_status
        : 'failed'
      const nextAttempt = pubRow.publish_attempts + 1
      this.ctx.storage.sql.exec(
        'UPDATE webhook_jobs SET publish_state = \'publishing\', publish_attempts = ?, next_publish_at = ? WHERE job_id = ?',
        nextAttempt,
        now + 60_000,
        pubRow.job_id,
      )
      await this.executeWebhookPublication(pubRow, status, pubRow.job_message ?? undefined, nextAttempt)
    }

    // 6. Retry any queued jobs waiting on concurrency backoff or cleanup.
    this.dispatchQueuedJobs()

    // 7. Reschedule next cleanup/deadline alarm if snapshots, deadlines, disconnect graces, backoffs, webhook retries, or completed jobs remain.
    const nextDeliveryRetry = this.ctx.storage.sql
      .exec<MinTsRow>(
        'SELECT MIN(next_retry_at) AS min_ts FROM webhook_deliveries WHERE state IN (\'pending\', \'processing\') AND next_retry_at IS NOT NULL',
      )
      .toArray()[0]
      ?.min_ts ?? null
    const nextWebhookPublish = this.ctx.storage.sql
      .exec<MinTsRow>(
        'SELECT MIN(next_publish_at) AS min_ts FROM webhook_jobs WHERE publish_state IN (\'pending\', \'publishing\') AND published = 0 AND next_publish_at IS NOT NULL',
      )
      .toArray()[0]
      ?.min_ts ?? null
    const nextSnapshot = this.ctx.storage.sql
      .exec<MinTsRow>('SELECT MIN(expires_at) AS min_ts FROM snapshots')
      .toArray()[0]
      ?.min_ts ?? null
    const nextLazySnapshot = this.ctx.storage.sql
      .exec<MinTsRow>('SELECT MIN(expires_at) AS min_ts FROM lazy_snapshots')
      .toArray()[0]
      ?.min_ts ?? null
    const nextDisconnectGrace = this.ctx.storage.sql
      .exec<MinTsRow>('SELECT MIN(expires_at) AS min_ts FROM daemon_disconnects')
      .toArray()[0]
      ?.min_ts ?? null
    const nextClientDisconnectGrace = this.ctx.storage.sql
      .exec<MinTsRow>('SELECT MIN(expires_at) AS min_ts FROM client_disconnects')
      .toArray()[0]
      ?.min_ts ?? null
    const nextClaimDeadline = this.ctx.storage.sql
      .exec<MinTsRow>('SELECT MIN(claim_deadline_at) AS min_ts FROM jobs WHERE state = \'running\' AND claim_deadline_at IS NOT NULL')
      .toArray()[0]
      ?.min_ts ?? null
    const nextJobDeadline = this.ctx.storage.sql
      .exec<MinTsRow>('SELECT MIN(job_deadline_at) AS min_ts FROM jobs WHERE state IN (\'queued\', \'running\') AND job_deadline_at IS NOT NULL')
      .toArray()[0]
      ?.min_ts ?? null
    const nextCompletedJobUpdated = this.ctx.storage.sql
      .exec<MinTsRow>(
        'SELECT MIN(updated_at) AS min_ts FROM jobs WHERE state IN (\'succeeded\', \'failed\', \'cancelled\')',
      )
      .toArray()[0]
      ?.min_ts ?? null

    const candidates: number[] = []
    const nextForget = this.nextForgetAt()
    if (nextForget !== null)
      candidates.push(nextForget)
    if (nextSnapshot !== null)
      candidates.push(nextSnapshot)
    if (nextLazySnapshot !== null)
      candidates.push(nextLazySnapshot)
    if (nextDisconnectGrace !== null)
      candidates.push(nextDisconnectGrace)
    if (nextClientDisconnectGrace !== null)
      candidates.push(nextClientDisconnectGrace)
    if (nextClaimDeadline !== null)
      candidates.push(nextClaimDeadline)
    if (nextJobDeadline !== null)
      candidates.push(nextJobDeadline)
    if (nextR2Snapshot !== null)
      candidates.push(nextR2Snapshot)
    if (nextCompletedJobUpdated !== null)
      candidates.push(nextCompletedJobUpdated + COMPLETED_JOB_TTL_MS)
    if (nextWebhookPublish !== null)
      candidates.push(nextWebhookPublish)
    if (nextDeliveryRetry !== null)
      candidates.push(nextDeliveryRetry)

    if (this.hasQueuedJobs()) {
      const earliestBackoff = this.getEarliestDaemonBackoff(now)
      if (earliestBackoff !== null && Number.isFinite(earliestBackoff))
        candidates.push(earliestBackoff)
    }

    if (candidates.length > 0) {
      const nextAlarm = Math.max(now + 100, Math.min(...candidates))
      await this.ctx.storage.setAlarm(nextAlarm)
    }
  }

  private async recordDoIdentity(tenantOwnerId: string | null, pool: string): Promise<void> {
    const now = Date.now()
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO do_identity (id, tenant_owner_id, pool, updated_at) VALUES (1, ?, ?, ?)',
      tenantOwnerId,
      pool,
      now,
    )
    await this.scheduleCleanupAlarm(now + IDLE_RECORD_TTL_MS)
  }

  private getDoIdentity(): { tenantOwnerId: string | null, pool: string } {
    const row = this.ctx.storage.sql
      .exec<DoIdentityRow>('SELECT tenant_owner_id, pool FROM do_identity WHERE id = 1 LIMIT 1')
      .toArray()[0]
    return {
      tenantOwnerId: row?.tenant_owner_id ?? null,
      pool: row?.pool ?? DEFAULT_POOL_NAME,
    }
  }

  private r2SnapshotKey(tenantOwnerId: string | null, pool: string, snapshotId: string): string {
    if (isMultiTenantMode(this.env)) {
      const owner = tenantOwnerId?.trim() || 'unknown'
      return `tenant/${owner}/${pool}/${snapshotId}`
    }
    if (pool !== DEFAULT_POOL_NAME)
      return `pool/${pool}/${snapshotId}`
    return snapshotId
  }

  private resolveCallerTenantOwnerId(request: Request, auth: CallerIdentity): string | null {
    const internalOwner = request.headers.get(INTERNAL_TENANT_OWNER_HEADER)?.trim() || null
    if (auth._tag === 'TenantToken')
      return auth.claims.ownerId
    if (auth._tag === 'Oidc' && auth.identity.repositoryOwnerId)
      return auth.identity.repositoryOwnerId
    return internalOwner
  }

  private async purgeExpiredR2Snapshots(bucket: R2Bucket, now: number): Promise<number | null> {
    const identity = this.getDoIdentity()
    const prefix = isMultiTenantMode(this.env)
      ? (identity.tenantOwnerId ? `tenant/${identity.tenantOwnerId}/${identity.pool}/` : undefined)
      : (identity.pool !== DEFAULT_POOL_NAME ? `pool/${identity.pool}/` : undefined)
    if (isMultiTenantMode(this.env) && !prefix)
      return null

    let cursor: string | undefined
    let earliestLiveExpiry: number | null = null
    while (true) {
      const listOpts: R2ListOptions = {
        ...(prefix !== undefined ? { prefix } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
      }
      const listed = await bucket.list(Object.keys(listOpts).length > 0 ? listOpts : undefined)
      const expiredKeys: string[] = []
      for (const obj of listed.objects) {
        if (prefix === undefined && (obj.key.startsWith('tenant/') || obj.key.startsWith('pool/')))
          continue
        if (prefix === undefined && obj.customMetadata?.pool !== undefined && obj.customMetadata.pool !== DEFAULT_POOL_NAME)
          continue
        const rawExp = obj.customMetadata?.expiresAt
        const parsedExp = rawExp ? Number(rawExp) : Number.NaN
        const expiresAt = Number.isFinite(parsedExp) ? parsedExp : obj.uploaded.getTime() + SNAPSHOT_TTL_MS
        if (expiresAt <= now)
          expiredKeys.push(obj.key)
        else if (earliestLiveExpiry === null || expiresAt < earliestLiveExpiry)
          earliestLiveExpiry = expiresAt
      }
      if (expiredKeys.length > 0)
        await bucket.delete(expiredKeys)
      if (!listed.truncated)
        break
      cursor = listed.cursor
    }
    return earliestLiveExpiry
  }

  private async scheduleCleanupAlarm(targetMs: number): Promise<void> {
    const existing = await this.ctx.storage.getAlarm()
    if (existing === null || existing > targetMs)
      await this.ctx.storage.setAlarm(targetMs)
  }

  private buildOidcPolicyForOrigin(requestOrigin: string, allowAnyOwner = false): OidcPolicy | null {
    return buildOidcPolicy({
      ...(this.env.PULLD_OIDC_ALLOWED_OWNERS ? { allowedOwners: this.env.PULLD_OIDC_ALLOWED_OWNERS } : {}),
      ...(this.env.PULLD_OIDC_ALLOWED_REPOS ? { allowedRepos: this.env.PULLD_OIDC_ALLOWED_REPOS } : {}),
      ...(allowAnyOwner ? { allowAnyOwner: true } : {}),
      ...(this.env.PULLD_OIDC_ALLOWED_WORKFLOW_REFS ? { allowedWorkflowRefs: this.env.PULLD_OIDC_ALLOWED_WORKFLOW_REFS } : {}),
      ...(!allowAnyOwner && this.env.PULLD_OIDC_REVIEW_WORKFLOW_REF ? { reviewWorkflowRef: this.env.PULLD_OIDC_REVIEW_WORKFLOW_REF } : {}),
      ...(this.env.PULLD_OIDC_ALLOWED_TRUSTED_ACTORS ? { allowedTrustedActors: this.env.PULLD_OIDC_ALLOWED_TRUSTED_ACTORS } : {}),
      ...(this.env.PULLD_OIDC_AUDIENCE ? { audience: this.env.PULLD_OIDC_AUDIENCE } : {}),
      ...(this.env.PULLD_OIDC_ISSUER ? { issuer: this.env.PULLD_OIDC_ISSUER } : {}),
      ...(this.env.PULLD_OIDC_JWKS_URL ? { jwksUrl: this.env.PULLD_OIDC_JWKS_URL } : {}),
      requestOrigin,
    })
  }

  private consumeLocalQuota(
    bucket: string,
    limit: number,
    windowMs: number,
  ): { allowed: boolean, retryAfterSec?: number } {
    const now = Date.now()
    const existing = this.ctx.storage.sql
      .exec<TenantRateLimitRow>('SELECT bucket, count, reset_at FROM tenant_rate_limits WHERE bucket = ? LIMIT 1', bucket)
      .toArray()[0]
    if (!existing || existing.reset_at <= now) {
      const resetAt = now + windowMs
      this.ctx.storage.sql.exec(
        'INSERT OR REPLACE INTO tenant_rate_limits (bucket, count, reset_at) VALUES (?, 1, ?)',
        bucket,
        resetAt,
      )
      return { allowed: true }
    }
    if (existing.count >= limit) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.reset_at - now) / 1000))
      return { allowed: false, retryAfterSec }
    }
    this.ctx.storage.sql.exec(
      'UPDATE tenant_rate_limits SET count = count + 1 WHERE bucket = ?',
      bucket,
    )
    return { allowed: true }
  }

  // One Durable Object per OAuth app. No await between the checks and the write.
  private reserveGitHubRead(ownerId: string): { allowed: boolean, retryAfterSec?: number } {
    const now = Date.now()
    const remainingMs = TENANT_RATE_WINDOW_MS - now % TENANT_RATE_WINDOW_MS
    const sql = this.ctx.storage.sql
    sql.exec('DELETE FROM tenant_rate_limits WHERE reset_at <= ?', now)
    const counts = sql.exec<{ total: number, owner: number }>(
      `SELECT COALESCE(SUM(count), 0) AS total, COALESCE(MAX(CASE WHEN bucket = ? THEN count END), 0) AS owner
       FROM tenant_rate_limits`,
      ownerId,
    ).one()
    if (counts.total >= GITHUB_APP_READS_PER_MINUTE || counts.owner >= GITHUB_OWNER_READS_PER_MINUTE)
      return { allowed: false, retryAfterSec: Math.ceil(remainingMs / 1000) }
    sql.exec('INSERT OR REPLACE INTO tenant_rate_limits (bucket, count, reset_at) VALUES (?, ?, ?)', ownerId, counts.owner + 1, now + remainingMs)
    return { allowed: true }
  }

  private async handleInternalQuota(request: Request): Promise<Response> {
    const bodyRes = await readBoundedJsonObject(request, 8_192)
    if (bodyRes._tag === 'Err') {
      if (bodyRes.error._tag === 'PayloadTooLarge')
        return errorResponse(413, 'payload_too_large', 'Quota request body too large.')
      return errorResponse(400, 'invalid_request_error', bodyRes.error.message)
    }
    const { githubOwnerId, bucket, limit, windowMs } = bodyRes.value
    if (typeof githubOwnerId === 'string' && /^\d{1,20}$/.test(githubOwnerId))
      return this.answerQuota(this.reserveGitHubRead(githubOwnerId))
    if (
      !isNonEmptyString(bucket)
      || typeof limit !== 'number'
      || !Number.isSafeInteger(limit)
      || limit <= 0
      || typeof windowMs !== 'number'
      || !Number.isSafeInteger(windowMs)
      || windowMs <= 0
    ) {
      return errorResponse(400, 'invalid_request_error', 'Invalid quota request parameters.')
    }
    return this.answerQuota(this.consumeLocalQuota(bucket.trim(), limit, windowMs))
  }

  private async answerQuota(decision: { allowed: boolean, retryAfterSec?: number }): Promise<Response> {
    const forgetAt = this.nextForgetAt()
    if (forgetAt !== null)
      await this.scheduleCleanupAlarm(forgetAt)
    return jsonResponse(decision, 200)
  }

  private async consumeOwnerQuota(
    ownerKey: string,
    bucket: string,
    limit: number,
    windowMs: number,
  ): Promise<{ allowed: boolean, retryAfterSec?: number }> {
    const normalizedOwner = ownerKey.trim().toLowerCase()
    if (!normalizedOwner)
      return { allowed: false, retryAfterSec: 60 }

    // Route all rate-limit and fallback-budget counters for an owner through a single
    // owner-scoped DO (`quota:<ownerId>`) so rotating X-Pulld-Pool cannot bypass quotas.
    const namespace = this.env.BRIDGE_RELAY
    if (!namespace || typeof namespace.getByName !== 'function')
      return this.consumeLocalQuota(bucket, limit, windowMs)

    return requestQuota(this.env, `quota:${normalizedOwner}`, { bucket, limit, windowMs })
  }

  private async checkTenantRateLimit(ownerKey: string): Promise<Response | null> {
    if (!isMultiTenantMode(this.env))
      return null
    const limit = tenantRateLimitPerMin(this.env)
    const normalizedOwner = ownerKey.trim().toLowerCase()
    const decision = await this.consumeOwnerQuota(
      normalizedOwner,
      `tenant:${normalizedOwner}`,
      limit,
      TENANT_RATE_WINDOW_MS,
    )
    if (!decision.allowed) {
      return errorResponse(429, 'rate_limited', 'Tenant rate limit exceeded.', {
        'retry-after': String(decision.retryAfterSec ?? 60),
      })
    }
    return null
  }

  private async canUseOperatorFallback(
    verifiedOwner: { ownerId: string | null, ownerLogin: string | null },
  ): Promise<boolean> {
    if (!isMultiTenantMode(this.env))
      return true

    const rawAllowed = this.env.PULLD_FALLBACK_ALLOWED_OWNERS?.trim() ?? ''
    if (!rawAllowed)
      return false

    const allowedOwners = new Set(
      rawAllowed
        .split(',')
        .map(entry => entry.trim().toLowerCase())
        .filter(Boolean),
    )
    const normalizedOwnerId = verifiedOwner.ownerId?.trim().toLowerCase() || null
    const normalizedOwnerLogin = verifiedOwner.ownerLogin?.trim().toLowerCase() || null
    const isAllowed = (normalizedOwnerId !== null && allowedOwners.has(normalizedOwnerId))
      || (normalizedOwnerLogin !== null && allowedOwners.has(normalizedOwnerLogin))
    if (!isAllowed)
      return false

    const rawBudget = this.env.PULLD_FALLBACK_BUDGET_PER_HOUR?.trim()
    let limit = DEFAULT_FALLBACK_BUDGET_PER_HOUR
    if (rawBudget !== undefined && rawBudget.length > 0) {
      const parsed = Number.parseInt(rawBudget, 10)
      if (!Number.isFinite(parsed) || parsed <= 0)
        return false
      limit = parsed
    }

    const ownerKey = normalizedOwnerId ?? normalizedOwnerLogin
    if (!ownerKey)
      return false
    const decision = await this.consumeOwnerQuota(
      ownerKey,
      `fallback:${ownerKey}`,
      limit,
      FALLBACK_BUDGET_WINDOW_MS,
    )
    return decision.allowed
  }

  private async authenticateRequest(
    request: Request,
  ): Promise<Result<CallerIdentity, Response>> {
    const url = new URL(request.url)
    const token = parseBearerToken(request.headers.get('authorization'))

    if (!token)
      return err(errorResponse(401, 'authentication_error', 'Invalid or missing bearer token.'))

    if (isMultiTenantMode(this.env)) {
      const signingSecret = this.env.PULLD_TENANT_SIGNING_SECRET?.trim() ?? ''
      if (!signingSecret)
        return err(errorResponse(503, 'configuration_error', 'Multi-tenant signing secret is not configured.'))

      const expectedOwnerId = request.headers.get(INTERNAL_TENANT_OWNER_HEADER)?.trim() || undefined
      const expectedPool = request.headers.get(INTERNAL_TENANT_POOL_HEADER)?.trim() || undefined

      if (looksLikeTenantDaemonToken(token)) {
        const verified = await verifyTenantDaemonToken(token, signingSecret)
        if (verified._tag === 'Err')
          return err(errorResponse(401, 'authentication_error', verified.error.message))
        if (expectedOwnerId && verified.value.ownerId !== expectedOwnerId)
          return err(errorResponse(403, 'authorization_error', 'Tenant token does not match target tenant pool.'))
        if (expectedPool && verified.value.pool !== expectedPool)
          return err(errorResponse(403, 'authorization_error', 'Tenant token pool does not match target pool.'))
        const limited = await this.checkTenantRateLimit(verified.value.ownerId)
        if (limited)
          return err(limited)
        return ok({ _tag: 'TenantToken', claims: verified.value })
      }

      const oidcPolicy = this.buildOidcPolicyForOrigin(url.origin, true)
      if (oidcPolicy && looksLikeJwt(token)) {
        const verified = await verifyGitHubOidcJwt({
          token,
          policy: oidcPolicy,
        })
        if (verified._tag === 'Err') {
          if (verified.error._tag === 'Forbidden')
            return err(errorResponse(403, 'authorization_error', verified.error.message))
          if (verified.error._tag === 'JwksUnavailable')
            return err(errorResponse(503, 'service_unavailable', verified.error.message))
          return err(errorResponse(401, 'authentication_error', verified.error.message))
        }
        if (expectedOwnerId && verified.value.repositoryOwnerId !== expectedOwnerId)
          return err(errorResponse(403, 'authorization_error', 'OIDC token owner does not match target tenant pool.'))
        const limited = await this.checkTenantRateLimit(verified.value.repositoryOwnerId ?? verified.value.owner.toLowerCase())
        if (limited)
          return err(limited)
        return ok({ _tag: 'Oidc', identity: verified.value, policy: oidcPolicy })
      }

      return err(errorResponse(401, 'authentication_error', 'Invalid or missing bearer token.'))
    }

    const secret = daemonSecret(this.env)
    if (secret && await timingSafeTokenEqual(token, secret))
      return ok({ _tag: 'BridgeSecret' })

    const oidcPolicy = this.buildOidcPolicyForOrigin(url.origin)
    if (oidcPolicy && looksLikeJwt(token)) {
      const verified = await verifyGitHubOidcJwt({
        token,
        policy: oidcPolicy,
      })
      if (verified._tag === 'Ok')
        return ok({ _tag: 'Oidc', identity: verified.value, policy: oidcPolicy })
      if (verified.error._tag === 'Forbidden')
        return err(errorResponse(403, 'authorization_error', verified.error.message))
      if (verified.error._tag === 'JwksUnavailable')
        return err(errorResponse(503, 'service_unavailable', verified.error.message))
      return err(errorResponse(401, 'authentication_error', verified.error.message))
    }

    return err(errorResponse(401, 'authentication_error', 'Invalid or missing bearer token.'))
  }

  private handleHealth(): Response {
    const daemons = this.listAuthenticatedDaemons()
    const activeJobs = this.ctx.storage.sql
      .exec<CountRow>('SELECT COUNT(*) AS count FROM jobs WHERE state = \'running\'')
      .toArray()[0]
      ?.count ?? 0
    const providers = aggregateDrivers(daemons.map(d => d.attachment.drivers)).map(driverStatusToJson)
    return jsonResponse({
      ok: true,
      connectedWorkers: daemons.length,
      activeJobs,
      providers,
    }, 200)
  }

  private async handlePs(request: Request): Promise<Response> {
    const auth = await this.authenticateRequest(request)
    if (auth._tag === 'Err')
      return auth.error

    const activeCounts = this.getActiveJobCountsByDaemon()
    const daemons: DaemonStatus[] = this.listAuthenticatedDaemons().map(({ attachment }) => ({
      daemonId: attachment.daemonId,
      ...(attachment.hostname !== undefined ? { hostname: attachment.hostname } : {}),
      maxConcurrency: attachment.maxConcurrency,
      activeJobs: activeCounts.get(attachment.daemonId) ?? 0,
      drivers: attachment.drivers,
      connectedAt: attachment.connectedAt,
      draining: attachment.draining,
      ...(attachment.priority !== undefined ? { priority: attachment.priority } : {}),
      ...(attachment.tags !== undefined ? { tags: attachment.tags } : {}),
      ...(attachment.repos !== undefined ? { repos: attachment.repos } : {}),
      ...(attachment.pausedLanes !== undefined ? { pausedLanes: attachment.pausedLanes } : {}),
      ...(attachment.pauseReason !== undefined ? { pauseReason: attachment.pauseReason } : {}),
    }))

    const jobRows = auth.value._tag === 'Oidc'
      ? (deriveMaxTrustTier(auth.value.identity, auth.value.policy) === 'untrusted'
          ? this.ctx.storage.sql
              .exec<JobRow>(
                'SELECT * FROM jobs WHERE LOWER(repo) = ? AND owner_run = ? AND trust_tier = \'untrusted\' ORDER BY created_at DESC LIMIT ?',
                auth.value.identity.repository.toLowerCase(),
                this.oidcOwnerRun(auth.value.identity),
                MAX_PS_JOBS,
              )
              .toArray()
          : this.ctx.storage.sql
              .exec<JobRow>(
                'SELECT * FROM jobs WHERE LOWER(repo) = ? AND owner_run = ? ORDER BY created_at DESC LIMIT ?',
                auth.value.identity.repository.toLowerCase(),
                this.oidcOwnerRun(auth.value.identity),
                MAX_PS_JOBS,
              )
              .toArray())
      : this.ctx.storage.sql
          .exec<JobRow>('SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?', MAX_PS_JOBS)
          .toArray()

    const jobs: JobSummary[] = jobRows.map(jobRowToSummary)
    const breakerRows = auth.value._tag === 'Oidc'
      ? this.ctx.storage.sql
          .exec<CircuitBreakerRow>(
            'SELECT repo, status_tag, recommended_action, reasons_json, updated_at FROM repo_circuit_breaker WHERE status_tag != \'Ok\' AND LOWER(repo) = ? ORDER BY updated_at DESC',
            auth.value.identity.repository.toLowerCase(),
          )
          .toArray()
      : this.ctx.storage.sql
          .exec<CircuitBreakerRow>(
            'SELECT repo, status_tag, recommended_action, reasons_json, updated_at FROM repo_circuit_breaker WHERE status_tag != \'Ok\' ORDER BY updated_at DESC',
          )
          .toArray()
    const circuitBreakers = breakerRows.map((row) => {
      let reasons: string[] = []
      try {
        const parsed = JSON.parse(row.reasons_json) as unknown
        if (Array.isArray(parsed))
          reasons = parsed.filter((item): item is string => typeof item === 'string')
      }
      catch {
        // Malformed reasons JSON must not break /v1/ps listing.
      }
      return {
        repo: row.repo,
        status: row.status_tag,
        recommendedAction: row.recommended_action,
        reasons,
        updatedAt: row.updated_at,
      }
    })
    return jsonResponse({
      ok: true,
      daemons: daemons as unknown as JsonValue,
      jobs: jobs as unknown as JsonValue,
      circuitBreakers: circuitBreakers as unknown as JsonValue,
    }, 200)
  }

  private async handleResetCircuitBreaker(request: Request): Promise<Response> {
    const bearer = parseBearerToken(request.headers.get('authorization'))
    if (!bearer)
      return errorResponse(401, 'authentication_error', 'Invalid or missing bearer token.')

    const operatorSecret = this.env.PULLD_OPERATOR_TOKEN?.trim() ?? ''
    if (!operatorSecret)
      return errorResponse(403, 'authorization_error', 'Circuit breaker reset requires PULLD_OPERATOR_TOKEN to be configured on the relay.')
    if (!(await timingSafeTokenEqual(bearer, operatorSecret))) {
      return errorResponse(
        403,
        'authorization_error',
        'Circuit breaker reset requires the dedicated PULLD_OPERATOR_TOKEN, not a daemon token, tenant token, or OIDC JWT.',
      )
    }

    const bodyResult = await readBoundedBytes(request, 16_384)
    if (bodyResult._tag === 'Err') {
      if (bodyResult.error._tag === 'PayloadTooLarge')
        return errorResponse(413, 'payload_too_large', 'Request body exceeds 16 KiB limit.')
      return errorResponse(400, 'invalid_request_error', bodyResult.error.message)
    }

    let parsedBody: unknown
    try {
      parsedBody = JSON.parse(textDecoder.decode(bodyResult.value))
    }
    catch {
      return errorResponse(400, 'invalid_request_error', 'Request body must be valid JSON.')
    }

    const rawRepo = isPlainObject(parsedBody) && typeof parsedBody.repo === 'string'
      ? parsedBody.repo.trim()
      : ''
    const parsedRepo = parseRepositoryName(rawRepo)
    if (parsedRepo._tag === 'Err')
      return errorResponse(400, 'invalid_request_error', 'Field "repo" must be a valid owner/name repository slug.')

    const repoLower = `${parsedRepo.value.owner}/${parsedRepo.value.name}`.toLowerCase()

    const existing = this.ctx.storage.sql
      .exec<CircuitBreakerRow>(
        'SELECT repo, status_tag, recommended_action, reasons_json, updated_at FROM repo_circuit_breaker WHERE LOWER(repo) = ? LIMIT 1',
        repoLower,
      )
      .toArray()[0]

    if (!existing || existing.status_tag !== 'Tripped') {
      const currentStatus = existing?.status_tag ?? 'Ok'
      return jsonResponse({
        ok: true,
        reset: false,
        repo: repoLower,
        previousStatus: currentStatus,
        status: currentStatus,
        recommendedAction: existing?.recommended_action ?? 'keep',
      }, 200)
    }

    const previousStatus = existing.status_tag

    // Exclude prior outcomes from the active circuit-breaker window while retaining merge provenance
    // (`autoMerged`, `headSha`) so a later revert of a pre-reset auto-merged PR still counts as an escape.
    this.ctx.storage.sql.exec('UPDATE repo_outcomes SET breaker_counted = 0 WHERE LOWER(repo) = ?', repoLower)
    this.ctx.storage.sql.exec(
      'UPDATE repo_circuit_breaker SET status_tag = ?, recommended_action = ?, reasons_json = ?, updated_at = ? WHERE LOWER(repo) = ?',
      'Ok',
      'keep',
      '[]',
      Date.now(),
      repoLower,
    )

    return jsonResponse({
      ok: true,
      reset: true,
      repo: repoLower,
      previousStatus,
      status: 'Ok',
      recommendedAction: 'keep',
    }, 200)
  }

  private async handlePutSnapshot(request: Request, snapshotId: string): Promise<Response> {
    const auth = await this.authenticateRequest(request)
    if (auth._tag === 'Err')
      return auth.error

    if (!ID_PATTERN.test(snapshotId))
      return errorResponse(400, 'invalid_request_error', 'Snapshot id must be 4 to 128 alphanumeric, underscore, or hyphen characters.')

    const bodyResult = await readBoundedBytes(request, MAX_SNAPSHOT_BYTES)
    if (bodyResult._tag === 'Err') {
      if (bodyResult.error._tag === 'PayloadTooLarge')
        return errorResponse(413, 'payload_too_large', `Snapshot exceeds ${MAX_SNAPSHOT_BYTES} byte limit.`)
      return errorResponse(400, 'invalid_request_error', bodyResult.error.message)
    }

    const bytes = bodyResult.value
    const contentType = request.headers.get('content-type')?.trim() || 'application/octet-stream'
    const now = Date.now()
    const expiresAt = now + SNAPSHOT_TTL_MS
    const requestUrl = new URL(request.url)
    const internalPool = request.headers.get(INTERNAL_TENANT_POOL_HEADER)?.trim() || null
    const poolResult = parsePoolName(internalPool ?? request.headers.get('x-pulld-pool') ?? requestUrl.searchParams.get('pool'))
    if (poolResult._tag === 'Err')
      return errorResponse(400, 'invalid_request_error', poolResult.error)
    const requestPool = poolResult.value
    const tenantOwnerId = this.resolveCallerTenantOwnerId(request, auth.value)
    if (isMultiTenantMode(this.env) && !tenantOwnerId)
      return errorResponse(403, 'authorization_error', 'Tenant identity is required to upload snapshots.')
    await this.recordDoIdentity(tenantOwnerId, requestPool)
    const r2Key = this.r2SnapshotKey(tenantOwnerId, requestPool, snapshotId)

    const scopeParam = (request.headers.get('x-pulld-snapshot-scope') ?? requestUrl.searchParams.get('scope') ?? '').trim().toLowerCase()
    const shared = scopeParam === 'run'
      || request.headers.get('x-pulld-shared') === '1'
      || requestUrl.searchParams.get('shared') === '1'
    const explicitOwnerRun = request.headers.get('x-pulld-owner-run')?.trim() || null
    const explicitRepo = request.headers.get('x-pulld-repo')?.trim().toLowerCase() || null
    const ownerRepo = auth.value._tag === 'Oidc' ? auth.value.identity.repository.toLowerCase() : explicitRepo
    const ownerRun = auth.value._tag === 'Oidc' ? this.oidcOwnerRun(auth.value.identity) : explicitOwnerRun

    this.ctx.storage.sql.exec('DELETE FROM snapshot_bindings WHERE snapshot_id = ? AND expires_at <= ?', snapshotId, now)
    this.ctx.storage.sql.exec('DELETE FROM snapshot_job_grants WHERE snapshot_id = ? AND expires_at <= ?', snapshotId, now)
    const existingBinding = this.ctx.storage.sql
      .exec<{ job_id: string | null, repo: string | null, owner_run: string | null, sealed: number, shared: number, expires_at: number }>(
        'SELECT job_id, repo, owner_run, sealed, shared, expires_at FROM snapshot_bindings WHERE snapshot_id = ? LIMIT 1',
        snapshotId,
      )
      .toArray()[0]

    let existingRepo: string | null = existingBinding?.repo?.toLowerCase() ?? null
    let existingOwnerRun: string | null = existingBinding?.owner_run ?? null
    let existingExpiresAt = existingBinding?.expires_at ?? 0
    if (existingExpiresAt <= now) {
      if (this.env.SNAPSHOTS) {
        const existingHead = await this.readR2SnapshotMeta(this.env.SNAPSHOTS, r2Key)
        if (existingHead) {
          existingRepo = existingHead.repo
          existingOwnerRun = existingHead.ownerRun
          existingExpiresAt = existingHead.expiresAt
        }
      }
      else {
        const existingRow = this.ctx.storage.sql
          .exec<{ repo: string | null, expires_at: number }>('SELECT repo, expires_at FROM snapshots WHERE id = ? LIMIT 1', snapshotId)
          .toArray()[0]
        if (existingRow) {
          existingRepo = existingRow.repo?.toLowerCase() ?? null
          existingExpiresAt = existingRow.expires_at
        }
      }
    }

    if (existingExpiresAt > now) {
      if (ownerRepo !== null && existingRepo !== null && existingRepo !== ownerRepo)
        return errorResponse(403, 'authorization_error', 'Snapshot id already belongs to another repository.')
      if (ownerRun !== null && existingOwnerRun !== null && existingOwnerRun !== ownerRun)
        return errorResponse(403, 'authorization_error', 'Snapshot id already belongs to another workflow run.')
      return errorResponse(409, 'conflict', 'Snapshot already exists and is immutable.')
    }

    // Reserve snapshot ownership synchronously before any async R2 I/O so concurrent uploads cannot race.
    try {
      this.ctx.storage.sql.exec(
        'INSERT INTO snapshot_bindings (snapshot_id, job_id, repo, owner_run, sealed, shared, expires_at) VALUES (?, NULL, ?, ?, 0, ?, ?)',
        snapshotId,
        ownerRepo,
        ownerRun,
        shared ? 1 : 0,
        expiresAt,
      )
    }
    catch {
      return errorResponse(409, 'conflict', 'Snapshot already exists and is immutable.')
    }

    if (this.env.SNAPSHOTS) {
      try {
        await this.env.SNAPSHOTS.put(r2Key, bytes, {
          httpMetadata: { contentType },
          customMetadata: {
            expiresAt: String(expiresAt),
            pool: requestPool,
            ...(tenantOwnerId !== null ? { tenantOwnerId } : {}),
            ...(shared ? { shared: '1' } : {}),
            ...(ownerRepo !== null ? { repo: ownerRepo } : {}),
            ...(ownerRun !== null ? { ownerRun } : {}),
          },
        })
      }
      catch (putError) {
        this.ctx.storage.sql.exec('DELETE FROM snapshot_bindings WHERE snapshot_id = ? AND sealed = 0', snapshotId)
        throw putError
      }
    }
    else {
      this.ctx.storage.sql.exec('DELETE FROM snapshots WHERE id = ?', snapshotId)
      if (bytes.byteLength === 0) {
        this.ctx.storage.sql.exec(
          'INSERT INTO snapshots (id, chunk_index, data, content_type, repo, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
          snapshotId,
          0,
          new Uint8Array(0),
          contentType,
          ownerRepo,
          expiresAt,
        )
      }
      else {
        let chunkIndex = 0
        for (let offset = 0; offset < bytes.byteLength; offset += SNAPSHOT_CHUNK_BYTES) {
          const chunk = bytes.subarray(offset, Math.min(offset + SNAPSHOT_CHUNK_BYTES, bytes.byteLength))
          this.ctx.storage.sql.exec(
            'INSERT INTO snapshots (id, chunk_index, data, content_type, repo, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
            snapshotId,
            chunkIndex,
            chunk,
            contentType,
            ownerRepo,
            expiresAt,
          )
          chunkIndex++
        }
      }
    }

    await this.scheduleCleanupAlarm(expiresAt)

    return jsonResponse({
      ok: true,
      id: snapshotId,
      bytes: bytes.byteLength,
      expiresAt,
    }, 201)
  }

  private async handleGetSnapshot(request: Request, snapshotId: string): Promise<Response> {
    const auth = await this.authenticateRequest(request)
    if (auth._tag === 'Err')
      return auth.error

    if (!ID_PATTERN.test(snapshotId))
      return errorResponse(400, 'invalid_request_error', 'Invalid snapshot id.')

    const requestUrl = new URL(request.url)
    const internalPool = request.headers.get(INTERNAL_TENANT_POOL_HEADER)?.trim() || null
    const poolResult = parsePoolName(internalPool ?? request.headers.get('x-pulld-pool') ?? requestUrl.searchParams.get('pool'))
    if (poolResult._tag === 'Err')
      return errorResponse(400, 'invalid_request_error', poolResult.error)
    const requestPool = poolResult.value
    const tenantOwnerId = this.resolveCallerTenantOwnerId(request, auth.value)
    if (isMultiTenantMode(this.env) && !tenantOwnerId)
      return errorResponse(403, 'authorization_error', 'Tenant identity is required to read snapshots.')
    const requestedJobId = requestUrl.searchParams.get('jobId')?.trim()
      || request.headers.get('x-pulld-job-id')?.trim()
      || undefined
    const callerDaemonId = request.headers.get('x-pulld-daemon-id')?.trim() || undefined
    const callerSnapshotToken = request.headers.get('x-pulld-snapshot-token')?.trim() || undefined

    const verifyAssignedDaemonAccess = async (
      boundJob: JobRow | null,
      allowLegacyBridgeWithoutToken = false,
    ): Promise<Response | null> => {
      if (!boundJob || boundJob.state !== 'running' || boundJob.daemon_id === null)
        return errorResponse(403, 'authorization_error', 'Snapshot is only readable while the bound job is running on an assigned daemon.')
      if (callerSnapshotToken !== undefined) {
        if (!boundJob.assignment_token || !await timingSafeTokenEqual(callerSnapshotToken, boundJob.assignment_token))
          return errorResponse(403, 'authorization_error', 'Invalid job assignment snapshot token.')
      }
      else if (!allowLegacyBridgeWithoutToken) {
        return errorResponse(403, 'authorization_error', 'Valid job assignment snapshot token is required.')
      }
      if (callerDaemonId !== undefined && callerDaemonId !== boundJob.daemon_id)
        return errorResponse(403, 'authorization_error', 'Caller daemon does not own this job.')
      if (!this.findDaemonSocket(boundJob.daemon_id))
        return errorResponse(403, 'authorization_error', 'Assigned daemon is not connected.')
      return null
    }
    const allowLegacySingleTenantBridge = auth.value._tag === 'BridgeSecret' && !isMultiTenantMode(this.env)

    const now = Date.now()

    // Lazy codeload proxy snapshot for Plane 1 webhook-originated jobs (zero gunzip, streaming 25 MiB cap).
    const lazySnap = this.ctx.storage.sql
      .exec<LazySnapshotRow>(
        'SELECT snapshot_id, job_id, repo, ref_sha, installation_id, expires_at FROM lazy_snapshots WHERE snapshot_id = ? LIMIT 1',
        snapshotId,
      )
      .toArray()[0]
    if (lazySnap) {
      if (lazySnap.expires_at <= now) {
        this.ctx.storage.sql.exec('DELETE FROM lazy_snapshots WHERE snapshot_id = ?', snapshotId)
        return errorResponse(404, 'not_found', 'Snapshot has expired.')
      }
      if (!requestedJobId || lazySnap.job_id !== requestedJobId)
        return errorResponse(403, 'authorization_error', 'Snapshot request must match the bound job ID.')
      const boundJob = this.getJob(lazySnap.job_id)
      if (!boundJob || boundJob.state !== 'running' || boundJob.daemon_id === null)
        return errorResponse(403, 'authorization_error', 'Snapshot is only readable while the bound job is running on an assigned daemon.')
      if (auth.value._tag === 'Oidc') {
        const oidcRun = this.oidcOwnerRun(auth.value.identity)
        if (
          auth.value.identity.repository.toLowerCase() !== lazySnap.repo.toLowerCase()
          || boundJob.owner_run !== oidcRun
        ) {
          return errorResponse(403, 'authorization_error', 'OIDC caller is not authorized to read this job snapshot.')
        }
      }
      else {
        const accessErr = await verifyAssignedDaemonAccess(boundJob)
        if (accessErr)
          return accessErr
      }
      const appAuth = resolveGitHubAppAuth(this.env)
      return proxyCodeloadSnapshot({
        repo: lazySnap.repo,
        refSha: lazySnap.ref_sha,
        ...(appAuth ? { appAuth } : {}),
        ...(this.env.PULLD_CODELOAD_BASE_URL ? { codeloadBaseUrl: this.env.PULLD_CODELOAD_BASE_URL } : {}),
        maxBytes: MAX_SNAPSHOT_BYTES,
      })
    }

    const binding = this.ctx.storage.sql
      .exec<{ job_id: string | null, repo: string | null, owner_run: string | null, sealed: number, shared: number, expires_at: number }>(
        'SELECT job_id, repo, owner_run, sealed, shared, expires_at FROM snapshot_bindings WHERE snapshot_id = ? LIMIT 1',
        snapshotId,
      )
      .toArray()[0]

    if (auth.value._tag === 'TenantToken' && requestedJobId === undefined)
      return errorResponse(403, 'authorization_error', 'Daemon snapshot reads require a bound job ID and assignment token.')

    if (auth.value._tag === 'BridgeSecret' && requestedJobId === undefined && binding?.sealed === 1 && binding.job_id) {
      const boundJob = this.getJob(binding.job_id)
      if (boundJob && boundJob.state === 'running' && boundJob.assignment_token !== null) {
        const accessErr = await verifyAssignedDaemonAccess(boundJob, allowLegacySingleTenantBridge)
        if (accessErr)
          return accessErr
      }
    }

    if (requestedJobId !== undefined) {
      if (!binding || binding.sealed !== 1)
        return errorResponse(403, 'authorization_error', 'Snapshot is not bound to the requested job.')
      if (binding.shared === 1) {
        const grant = this.ctx.storage.sql
          .exec<{ job_id: string }>(
            'SELECT job_id FROM snapshot_job_grants WHERE snapshot_id = ? AND job_id = ? AND expires_at > ? LIMIT 1',
            snapshotId,
            requestedJobId,
            now,
          )
          .toArray()[0]
        if (!grant && binding.job_id !== requestedJobId)
          return errorResponse(403, 'authorization_error', 'Snapshot is not bound to the requested job.')
      }
      else if (binding.job_id !== requestedJobId) {
        return errorResponse(403, 'authorization_error', 'Snapshot is not bound to the requested job.')
      }

      if (auth.value._tag === 'TenantToken') {
        const accessErr = await verifyAssignedDaemonAccess(this.getJob(requestedJobId))
        if (accessErr)
          return accessErr
      }
      else if (auth.value._tag === 'BridgeSecret') {
        const boundJob = this.getJob(requestedJobId)
        if (boundJob && (callerSnapshotToken !== undefined || (boundJob.state === 'running' && boundJob.assignment_token !== null))) {
          const accessErr = await verifyAssignedDaemonAccess(boundJob, allowLegacySingleTenantBridge)
          if (accessErr)
            return accessErr
        }
      }
    }

    if (this.env.SNAPSHOTS) {
      const r2Key = this.r2SnapshotKey(tenantOwnerId, requestPool, snapshotId)
      const obj = await this.env.SNAPSHOTS.get(r2Key)
      if (!obj)
        return errorResponse(404, 'not_found', 'Snapshot not found.')

      const storedPool = obj.customMetadata?.pool
      if (storedPool !== undefined && storedPool !== requestPool)
        return errorResponse(404, 'not_found', 'Snapshot not found.')
      if (!binding && requestPool !== DEFAULT_POOL_NAME && storedPool === undefined)
        return errorResponse(404, 'not_found', 'Snapshot not found.')
      const storedTenantOwnerId = obj.customMetadata?.tenantOwnerId ?? null
      if (isMultiTenantMode(this.env) && storedTenantOwnerId !== tenantOwnerId)
        return errorResponse(404, 'not_found', 'Snapshot not found.')

      const expiresAt = Number(obj.customMetadata?.expiresAt ?? '0')
      if (!Number.isFinite(expiresAt) || expiresAt <= now) {
        await this.env.SNAPSHOTS.delete(r2Key)
        this.ctx.storage.sql.exec('DELETE FROM snapshot_bindings WHERE snapshot_id = ?', snapshotId)
        this.ctx.storage.sql.exec('DELETE FROM snapshot_job_grants WHERE snapshot_id = ?', snapshotId)
        return errorResponse(404, 'not_found', 'Snapshot has expired.')
      }

      const storedRepo = obj.customMetadata?.repo?.toLowerCase() ?? binding?.repo?.toLowerCase() ?? null
      const storedOwnerRun = obj.customMetadata?.ownerRun ?? binding?.owner_run ?? null
      if (auth.value._tag === 'Oidc' && !this.oidcCanAccessSnapshot(auth.value.identity, storedRepo, storedOwnerRun))
        return errorResponse(403, 'authorization_error', 'OIDC token is not authorized to read this snapshot.')

      // Stream R2 body directly to avoid buffering up to 25 MiB inside Worker memory (128 MiB cap).
      const streamBody: BodyInit = obj.body !== undefined ? obj.body : await obj.arrayBuffer()
      return new Response(streamBody, {
        status: 200,
        headers: {
          'content-type': obj.httpMetadata?.contentType || 'application/octet-stream',
          'cache-control': 'no-store',
          ...(typeof obj.size === 'number' ? { 'content-length': String(obj.size) } : {}),
        },
      })
    }

    const rows = this.ctx.storage.sql
      .exec<SnapshotChunkRow>(
        'SELECT chunk_index, data, content_type, repo, expires_at FROM snapshots WHERE id = ? ORDER BY chunk_index ASC',
        snapshotId,
      )
      .toArray()

    const first = rows[0]
    if (!first)
      return errorResponse(404, 'not_found', 'Snapshot not found.')

    if (first.expires_at <= now) {
      this.ctx.storage.sql.exec('DELETE FROM snapshots WHERE id = ?', snapshotId)
      this.ctx.storage.sql.exec('DELETE FROM snapshot_bindings WHERE snapshot_id = ?', snapshotId)
      return errorResponse(404, 'not_found', 'Snapshot has expired.')
    }

    const storedRepo = first.repo?.toLowerCase() ?? binding?.repo?.toLowerCase() ?? null
    const storedOwnerRun = binding?.owner_run ?? null
    if (auth.value._tag === 'Oidc' && !this.oidcCanAccessSnapshot(auth.value.identity, storedRepo, storedOwnerRun))
      return errorResponse(403, 'authorization_error', 'OIDC token is not authorized to read this snapshot.')

    const chunks = rows.map(row => toUint8Array(row.data))
    let totalBytes = 0
    for (const chunk of chunks)
      totalBytes += chunk.byteLength

    const combined = new Uint8Array(new ArrayBuffer(totalBytes))
    let offset = 0
    for (const chunk of chunks) {
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }

    return new Response(combined, {
      status: 200,
      headers: {
        'content-type': first.content_type || 'application/octet-stream',
        'cache-control': 'no-store',
      },
    })
  }

  private async readR2SnapshotMeta(
    bucket: R2Bucket,
    r2Key: string,
  ): Promise<{ repo: string | null, ownerRun: string | null, pool: string | null, tenantOwnerId: string | null, shared: boolean, expiresAt: number } | null> {
    const obj = typeof bucket.head === 'function'
      ? await bucket.head(r2Key)
      : await bucket.get(r2Key)
    if (!obj)
      return null
    return {
      repo: obj.customMetadata?.repo?.toLowerCase() ?? null,
      ownerRun: obj.customMetadata?.ownerRun ?? null,
      pool: obj.customMetadata?.pool ?? null,
      tenantOwnerId: obj.customMetadata?.tenantOwnerId ?? null,
      shared: obj.customMetadata?.shared === '1',
      expiresAt: Number(obj.customMetadata?.expiresAt ?? '0'),
    }
  }

  private oidcOwnerRun(identity: VerifiedOidcIdentity): string {
    return identity.runId ? `run:${identity.runId}` : `sub:${identity.subject}`
  }

  private oidcCanAccessSnapshot(identity: VerifiedOidcIdentity, storedRepo: string | null, storedOwnerRun: string | null): boolean {
    if (storedRepo === null || storedOwnerRun === null)
      return false
    return storedRepo.toLowerCase() === identity.repository.toLowerCase()
      && storedOwnerRun === this.oidcOwnerRun(identity)
  }

  private oidcCanAccessJob(
    caller: { repo: string, ownerRun: string, maxTrustTier: TrustTier },
    job: JobRow,
  ): boolean {
    if (job.repo.toLowerCase() !== caller.repo.toLowerCase())
      return false
    if (job.trust_tier === 'trusted' && caller.maxTrustTier !== 'trusted')
      return false
    if (job.owner_run === null || job.owner_run !== caller.ownerRun)
      return false
    return true
  }

  private attachmentCanAccessJob(attachment: ClientSocketAttachment, job: JobRow): boolean {
    if (attachment.authKind !== 'oidc')
      return true
    if (!attachment.repo || !attachment.ownerRun || !attachment.maxTrustTier)
      return false
    return this.oidcCanAccessJob({
      repo: attachment.repo,
      ownerRun: attachment.ownerRun,
      maxTrustTier: attachment.maxTrustTier,
    }, job)
  }

  private async handleCreateJob(request: Request): Promise<Response> {
    const auth = await this.authenticateRequest(request)
    if (auth._tag === 'Err')
      return auth.error

    if (isMultiTenantMode(this.env) && auth.value._tag !== 'Oidc') {
      return errorResponse(
        403,
        'authorization_error',
        'Multi-tenant job submissions require a verified GitHub Actions OIDC token.',
      )
    }

    const bodyResult = await readBoundedJsonObject(request, MAX_JSON_BODY_BYTES)
    if (bodyResult._tag === 'Err') {
      if (bodyResult.error._tag === 'PayloadTooLarge')
        return errorResponse(413, 'payload_too_large', 'Request body exceeds 2 MiB limit.')
      return errorResponse(400, 'invalid_request_error', bodyResult.error.message)
    }

    const parsedSpec = parseJobSpec(bodyResult.value)
    if (parsedSpec._tag === 'Err')
      return errorResponse(400, 'invalid_request_error', parsedSpec.error.message)

    let spec: JobSpec = parsedSpec.value
    // Reserve trusted webhook policy overlay fields strictly for relay-created Plane 1 jobs;
    // strip them from all client-submitted POST /v1/jobs payloads.
    if (spec.metadata) {
      let stripped = false
      const sanitizedMetadata: Record<string, typeof spec.metadata[string]> = {}
      for (const [key, value] of Object.entries(spec.metadata)) {
        if (RELAY_ONLY_METADATA_KEYS.has(key)) {
          stripped = true
          continue
        }
        sanitizedMetadata[key] = value
      }
      if (stripped) {
        const { metadata: _ignored, ...rest } = spec
        spec = Object.keys(sanitizedMetadata).length > 0
          ? { ...rest, metadata: sanitizedMetadata }
          : rest
      }
    }
    const repoFull = `${spec.repo.owner}/${spec.repo.name}`

    if (auth.value._tag === 'TenantToken') {
      if (auth.value.claims.ownerLogin.toLowerCase() !== spec.repo.owner.trim().toLowerCase()) {
        return errorResponse(
          403,
          'authorization_error',
          `Tenant token owner ${auth.value.claims.ownerLogin} does not match job repository owner ${spec.repo.owner}.`,
        )
      }
    }

    if (auth.value._tag === 'Oidc') {
      if (auth.value.identity.repository.toLowerCase() !== repoFull.toLowerCase()) {
        return errorResponse(
          403,
          'authorization_error',
          `OIDC token repository ${auth.value.identity.repository} does not match job repository ${repoFull}.`,
        )
      }

      if (isMultiTenantMode(this.env) && auth.value.identity.sha === undefined) {
        return errorResponse(
          403,
          'authorization_error',
          'OIDC token must include a 40-character sha claim in multi-tenant mode.',
        )
      }

      const eventName = auth.value.identity.eventName?.trim().toLowerCase()
      const isPullRequestEvent = eventName === 'pull_request'
      const isPrWorkflowEvent = (
        eventName === 'issue_comment'
        || eventName === 'workflow_dispatch'
        || eventName === 'pull_request_target'
        || eventName === 'pull_request_review_comment'
      ) && spec.repo.prNumber !== undefined

      const appAuth = resolveGitHubAppAuth(this.env)
      const githubOwnerId = auth.value.identity.repositoryOwnerId ?? ''
      // Reject repeat submissions from the same workflow before spending a read.
      // Keep the final check below for concurrent requests and other callers.
      const prior = this.getJob(spec.id)
      if (prior && prior.repo.toLowerCase() === repoFull.toLowerCase() && prior.owner_run === this.oidcOwnerRun(auth.value.identity))
        return errorResponse(409, 'conflict', `Job ${spec.id} already exists.`)

      // A workflow identity proves repository ownership, not enrollment in this pool.
      // Only a connected daemon can use the shared OAuth app allocation.
      const connected = githubOwnerId && !appAuth && this.listAuthenticatedDaemons().some(({ attachment }) =>
        attachment.tenantOwnerId === githubOwnerId && !attachment.draining && daemonMatchesRepo(attachment.repos, repoFull),
      )
      const publicReads = publicGitHubReads(this.env, connected
        ? client => requestQuota(this.env, `github-quota:${client}`, { githubOwnerId })
        : undefined)

      // Single-tenant OIDC requires an allowed owner or repository. Only the managed
      // deployment binds this service. Keep custom GitHub hosts and App reads local.
      const verifier = !isMultiTenantMode(this.env) && publicReads.apiUrl === DEFAULT_GITHUB_API_URL
        ? this.env.GITHUB_VERIFIER
        : undefined
      const revision = { githubOwnerId, repo: repoFull, expectedHeadSha: spec.repo.headSha }

      const verifyPullRequestMergeCommitSecondParent = async (
        prNumber: number,
        mergeCommitSha: string,
      ): Promise<PublicRevisionProof> => {
        if (appAuth) {
          const mergeCheck = await verifyLivePullRequestHead({
            repo: repoFull,
            prNumber,
            expectedHeadSha: spec.repo.headSha,
            appAuth,
            mergeCommitSha,
            requireMergeCommitParent: true,
            ...(this.env.PULLD_GITHUB_API_URL ? { apiUrl: this.env.PULLD_GITHUB_API_URL } : {}),
          })
          if (mergeCheck._tag === 'Err')
            return { _tag: 'Unaccessible' }
          return { _tag: 'Verified', matches: mergeCheck.value.matches }
        }

        if (verifier)
          return verifier.verify({ ...revision, mergeCommitSha }).catch(() => ({ _tag: 'Retry' as const, retryAfterSec: 5 }))
        return verifyMergeCommitSecondParentPublic({
          repo: repoFull,
          mergeCommitSha,
          expectedHeadSha: spec.repo.headSha,
          ...publicReads,
        })
      }

      const verifySubmittedPrHead = async (
        prNumber: number,
        requireOpen: boolean,
      ): Promise<PublicRevisionProof> => {
        if (appAuth) {
          const prCheck = await verifyLivePullRequestHead({
            repo: repoFull,
            prNumber,
            expectedHeadSha: spec.repo.headSha,
            appAuth,
            requireOpen,
            ...(this.env.PULLD_GITHUB_API_URL ? { apiUrl: this.env.PULLD_GITHUB_API_URL } : {}),
          })
          if (prCheck._tag === 'Err')
            return { _tag: 'Unaccessible' }
          return { _tag: 'Verified', matches: prCheck.value.matches }
        }
        const verifiedRow = this.ctx.storage.sql
          .exec<{ job_id: string }>(
            `SELECT job_id FROM webhook_jobs
             WHERE LOWER(repo) = ? AND pr_number = ? AND LOWER(head_sha) = ? AND created_at >= ?
             LIMIT 1`,
            repoFull.toLowerCase(),
            prNumber,
            spec.repo.headSha.trim().toLowerCase(),
            Date.now() - 15 * 60 * 1000,
          )
          .toArray()[0]
        if (verifiedRow)
          return { _tag: 'Verified', matches: true }

        if (verifier)
          return verifier.verify({ ...revision, prNumber, requireOpen }).catch(() => ({ _tag: 'Retry' as const, retryAfterSec: 5 }))
        return verifyLivePullRequestHeadPublic({
          repo: repoFull,
          prNumber,
          expectedHeadSha: spec.repo.headSha,
          requireOpen,
          ...publicReads,
        })
      }
      const visibility = auth.value.identity.repositoryVisibility
      const allowUnaccessibleStandaloneOidc = !appAuth && !isMultiTenantMode(this.env)
        && (!verifier || visibility === 'private' || visibility === 'internal')

      if (isPullRequestEvent && spec.repo.prNumber !== undefined) {
        // On GitHub Actions `pull_request` events, `oidc.ref` is `refs/pull/<N>/merge` and `oidc.sha`
        // is the synthetic test merge commit whose second parent is `pull_request.head.sha`.
        const expectedMergeRef = `refs/pull/${spec.repo.prNumber}/merge`
        const actualRef = auth.value.identity.ref?.trim().toLowerCase()
        if (actualRef !== expectedMergeRef) {
          return errorResponse(
            403,
            'authorization_error',
            actualRef
              ? `OIDC ref "${auth.value.identity.ref}" does not match pull request #${spec.repo.prNumber}.`
              : `OIDC token for pull_request event must include ref "${expectedMergeRef}".`,
          )
        }
        if (auth.value.identity.sha === undefined) {
          return errorResponse(
            403,
            'authorization_error',
            'OIDC token for pull_request event must include a 40-character sha claim.',
          )
        }
        const mergeParentCheck = await verifyPullRequestMergeCommitSecondParent(
          spec.repo.prNumber,
          auth.value.identity.sha,
        )
        if (mergeParentCheck._tag === 'Retry')
          return githubVerificationUnavailable(mergeParentCheck.retryAfterSec)
        if (mergeParentCheck._tag === 'Verified' ? !mergeParentCheck.matches : !allowUnaccessibleStandaloneOidc) {
          return errorResponse(
            403,
            'authorization_error',
            `Could not prove pull request #${spec.repo.prNumber} head commit ${spec.repo.headSha} is the second parent of signed merge commit ${auth.value.identity.sha}.`,
          )
        }
      }
      else if (isPrWorkflowEvent && (auth.value.identity.sha !== undefined || isMultiTenantMode(this.env))) {
        // For PR-targeted workflow events, `oidc.sha` identifies the workflow branch, not the PR head.
        // Require event-specific ref binding (when present) and independent PR head proof before dispatch.
        if (
          eventName === 'pull_request_target'
          && auth.value.identity.ref !== undefined
          && auth.value.identity.baseRef !== undefined
        ) {
          const expectedBaseRef = `refs/heads/${auth.value.identity.baseRef.trim().toLowerCase()}`
          if (auth.value.identity.ref.trim().toLowerCase() !== expectedBaseRef) {
            return errorResponse(
              403,
              'authorization_error',
              `OIDC ref "${auth.value.identity.ref}" does not match pull_request_target base branch "${auth.value.identity.baseRef}".`,
            )
          }
        }
        const prHeadCheck = await verifySubmittedPrHead(
          spec.repo.prNumber!,
          eventName === 'workflow_dispatch' || eventName === 'pull_request_target',
        )
        if (prHeadCheck._tag === 'Retry')
          return githubVerificationUnavailable(prHeadCheck.retryAfterSec)
        if (prHeadCheck._tag === 'Verified' ? !prHeadCheck.matches : !allowUnaccessibleStandaloneOidc) {
          return errorResponse(
            403,
            'authorization_error',
            `Could not verify pull request #${spec.repo.prNumber} head commit ${spec.repo.headSha}.`,
          )
        }
      }
      else if (
        !isPrWorkflowEvent
        && auth.value.identity.sha !== undefined
        && spec.repo.headSha.trim().toLowerCase() !== auth.value.identity.sha.toLowerCase()
      ) {
        return errorResponse(
          403,
          'authorization_error',
          `OIDC revision ${auth.value.identity.sha} does not match submitted commit ${spec.repo.headSha}.`,
        )
      }

      const maxTier = deriveMaxTrustTier(auth.value.identity, auth.value.policy)
      if (spec.trustTier === 'trusted' && maxTier === 'untrusted') {
        spec = {
          ...spec,
          trustTier: 'untrusted',
          allowedOutputs: clampAllowedOutputsForTrustTier(spec.allowedOutputs, 'untrusted'),
          ...(spec.allowedTools !== undefined ? { allowedTools: [] } : {}),
          ...(spec.toolDescriptors !== undefined ? { toolDescriptors: [] } : {}),
        }
      }
    }

    const effectiveAllowedOutputs = clampAllowedOutputsForTrustTier(spec.allowedOutputs, spec.trustTier)
    if (effectiveAllowedOutputs.length === 0) {
      return errorResponse(
        403,
        'authorization_error',
        `No requested allowedOutputs are permitted for trust tier "${spec.trustTier}".`,
      )
    }

    const effectiveAllowedTools = clampAllowedToolsForTrustTier(spec.allowedTools, spec.trustTier)
    const effectiveToolDescriptors = clampToolDescriptorsForTrustTier(spec.toolDescriptors, effectiveAllowedTools, spec.trustTier)
    spec = {
      ...spec,
      allowedOutputs: effectiveAllowedOutputs,
      ...(spec.allowedTools !== undefined || effectiveAllowedTools.length > 0
        ? { allowedTools: effectiveAllowedTools }
        : {}),
      ...(spec.toolDescriptors !== undefined
        ? { toolDescriptors: effectiveToolDescriptors }
        : {}),
    }

    let boundSnapshotId: string | undefined
    let boundSnapshotRepo: string | null = null
    let boundSnapshotOwnerRun: string | null = null
    let boundSnapshotShared = false
    let boundSnapshotExpiresAt = Date.now() + SNAPSHOT_TTL_MS
    const requestUrl = new URL(request.url)
    const internalPool = request.headers.get(INTERNAL_TENANT_POOL_HEADER)?.trim() || null
    const requestPoolResult = parsePoolName(internalPool ?? request.headers.get('x-pulld-pool') ?? requestUrl.searchParams.get('pool'))
    if (requestPoolResult._tag === 'Err')
      return errorResponse(400, 'invalid_request_error', requestPoolResult.error)
    const requestPool = requestPoolResult.value
    const trustedOnlyPools = parseTrustedOnlyPools(this.env.PULLD_TRUSTED_ONLY_POOLS)
    if (trustedOnlyPools.has(requestPool.toLowerCase()) && spec.trustTier !== 'trusted') {
      return errorResponse(
        403,
        'authorization_error',
        `Pool "${requestPool}" only accepts trusted jobs.`,
      )
    }
    const tenantOwnerId = this.resolveCallerTenantOwnerId(request, auth.value)
    await this.recordDoIdentity(tenantOwnerId, requestPool)
    const callerOwnerRun = auth.value._tag === 'Oidc'
      ? this.oidcOwnerRun(auth.value.identity)
      : (request.headers.get('x-pulld-owner-run')?.trim()
        || (typeof spec.metadata?.ownerRun === 'string' && spec.metadata.ownerRun.trim() ? spec.metadata.ownerRun.trim() : null))

    if (spec.snapshotUrl !== undefined) {
      let parsedSnapUrl: URL
      const requestOrigin = requestUrl.origin
      try {
        parsedSnapUrl = new URL(spec.snapshotUrl)
      }
      catch {
        return errorResponse(400, 'invalid_request_error', 'snapshotUrl must be a valid URL.')
      }
      const snapMatch = /^\/v1\/snapshots\/([\w-]{4,128})$/.exec(parsedSnapUrl.pathname)
      if (parsedSnapUrl.origin !== requestOrigin || !snapMatch || parsedSnapUrl.hash !== '') {
        return errorResponse(400, 'invalid_request_error', 'snapshotUrl must point to /v1/snapshots/<id> on this relay.')
      }
      const requestedSnapPool = parsedSnapUrl.searchParams.get('pool')
      if (requestedSnapPool !== null) {
        const parsedSnapPool = parsePoolName(requestedSnapPool)
        if (parsedSnapPool._tag === 'Err' || parsedSnapPool.value !== requestPool)
          return errorResponse(400, 'invalid_request_error', 'snapshotUrl pool must match the authorized relay pool.')
      }
      const snapshotId = snapMatch[1]!
      const nowSnap = Date.now()
      const binding = this.ctx.storage.sql
        .exec<{ job_id: string | null, repo: string | null, owner_run: string | null, sealed: number, shared: number, expires_at: number }>(
          'SELECT job_id, repo, owner_run, sealed, shared, expires_at FROM snapshot_bindings WHERE snapshot_id = ? LIMIT 1',
          snapshotId,
        )
        .toArray()[0]

      let storedShared = binding?.shared === 1
      if (binding && binding.expires_at > nowSnap && binding.sealed === 1 && !storedShared && binding.job_id !== spec.id) {
        return errorResponse(409, 'conflict', 'Referenced snapshot is already sealed to another job.')
      }

      let storedRepo: string | null = binding?.repo ?? null
      let storedOwnerRun: string | null = binding?.owner_run ?? null
      let storedExpiresAt = binding?.expires_at ?? 0
      if (this.env.SNAPSHOTS) {
        const r2Key = this.r2SnapshotKey(tenantOwnerId, requestPool, snapshotId)
        const head = await this.readR2SnapshotMeta(this.env.SNAPSHOTS, r2Key)
        if (!head)
          return errorResponse(404, 'not_found', 'Referenced snapshot was not found.')
        if (head.pool !== null && head.pool !== requestPool)
          return errorResponse(404, 'not_found', 'Referenced snapshot was not found.')
        if (isMultiTenantMode(this.env) && head.tenantOwnerId !== tenantOwnerId)
          return errorResponse(404, 'not_found', 'Referenced snapshot was not found.')
        storedRepo = head.repo ?? storedRepo
        storedOwnerRun = head.ownerRun ?? storedOwnerRun
        storedShared = storedShared || head.shared
        storedExpiresAt = Number.isFinite(head.expiresAt) ? head.expiresAt : storedExpiresAt
      }
      else {
        const row = this.ctx.storage.sql
          .exec<{ repo: string | null, expires_at: number }>('SELECT repo, expires_at FROM snapshots WHERE id = ? LIMIT 1', snapshotId)
          .toArray()[0]
        if (!row)
          return errorResponse(404, 'not_found', 'Referenced snapshot was not found.')
        storedRepo = row.repo ?? storedRepo
        storedExpiresAt = row.expires_at
      }

      if (auth.value._tag === 'Oidc') {
        if (!this.oidcCanAccessSnapshot(auth.value.identity, storedRepo, storedOwnerRun)) {
          return errorResponse(403, 'authorization_error', 'Referenced snapshot does not belong to this workflow run.')
        }
      }
      else if (storedShared) {
        if (storedRepo !== null && storedRepo.toLowerCase() !== repoFull.toLowerCase())
          return errorResponse(403, 'authorization_error', 'Referenced shared snapshot belongs to another repository.')
        if (storedOwnerRun !== null && callerOwnerRun !== storedOwnerRun)
          return errorResponse(403, 'authorization_error', 'Referenced shared snapshot belongs to another ownerRun.')
      }
      boundSnapshotId = snapshotId
      boundSnapshotRepo = storedRepo?.toLowerCase() ?? (auth.value._tag === 'Oidc' ? repoFull.toLowerCase() : repoFull.toLowerCase())
      boundSnapshotOwnerRun = storedOwnerRun ?? callerOwnerRun
      boundSnapshotShared = storedShared
      boundSnapshotExpiresAt = storedExpiresAt > nowSnap ? storedExpiresAt : nowSnap + SNAPSHOT_TTL_MS

      // Construct canonical download URL server-side from the authorized pool, snapshot ID, and job ID.
      const canonicalSnapParams = new URLSearchParams({ jobId: spec.id })
      if (requestPool !== DEFAULT_POOL_NAME)
        canonicalSnapParams.set('pool', requestPool)
      spec = {
        ...spec,
        snapshotUrl: `${requestOrigin}/v1/snapshots/${encodeURIComponent(snapshotId)}?${canonicalSnapParams.toString()}`,
      }
    }

    const existing = this.getJob(spec.id)
    if (existing)
      return errorResponse(409, 'conflict', `Job ${spec.id} already exists.`)

    const now = Date.now()
    if (boundSnapshotId !== undefined) {
      if (boundSnapshotExpiresAt <= now)
        return errorResponse(404, 'not_found', 'Referenced snapshot has expired.')
      // Re-verify and claim the snapshot seal synchronously after any async R2 lookup so concurrent requests cannot double-seal.
      const liveBinding = this.ctx.storage.sql
        .exec<{ job_id: string | null, sealed: number, shared: number, owner_run: string | null, repo: string | null, expires_at: number }>(
          'SELECT job_id, sealed, shared, owner_run, repo, expires_at FROM snapshot_bindings WHERE snapshot_id = ? LIMIT 1',
          boundSnapshotId,
        )
        .toArray()[0]
      if (liveBinding && liveBinding.expires_at <= now)
        return errorResponse(404, 'not_found', 'Referenced snapshot has expired.')
      const isShared = liveBinding ? liveBinding.shared === 1 : boundSnapshotShared
      if (liveBinding && liveBinding.sealed === 1 && !isShared && liveBinding.job_id !== spec.id) {
        return errorResponse(409, 'conflict', 'Referenced snapshot is already sealed to another job.')
      }
      if (liveBinding) {
        if (isShared) {
          this.ctx.storage.sql.exec(
            `UPDATE snapshot_bindings
             SET sealed = 1, job_id = COALESCE(job_id, ?), repo = COALESCE(repo, ?), owner_run = COALESCE(owner_run, ?)
             WHERE snapshot_id = ? AND expires_at > ?`,
            spec.id,
            boundSnapshotRepo,
            boundSnapshotOwnerRun,
            boundSnapshotId,
            now,
          )
          this.ctx.storage.sql.exec(
            'INSERT OR REPLACE INTO snapshot_job_grants (snapshot_id, job_id, expires_at) VALUES (?, ?, ?)',
            boundSnapshotId,
            spec.id,
            liveBinding.expires_at,
          )
        }
        else {
          const claimed = this.ctx.storage.sql
            .exec<{ job_id: string }>(
              `UPDATE snapshot_bindings
               SET job_id = ?, sealed = 1, repo = COALESCE(repo, ?), owner_run = COALESCE(owner_run, ?)
               WHERE snapshot_id = ? AND sealed = 0 AND expires_at > ?
               RETURNING job_id`,
              spec.id,
              boundSnapshotRepo,
              boundSnapshotOwnerRun,
              boundSnapshotId,
              now,
            )
            .toArray()
          if (claimed.length !== 1 || claimed[0]?.job_id !== spec.id)
            return errorResponse(409, 'conflict', 'Referenced snapshot is already sealed to another job.')
        }
      }
      else {
        this.ctx.storage.sql.exec(
          `INSERT INTO snapshot_bindings (snapshot_id, job_id, repo, owner_run, sealed, shared, expires_at)
           VALUES (?, ?, ?, ?, 1, ?, ?)`,
          boundSnapshotId,
          spec.id,
          boundSnapshotRepo,
          boundSnapshotOwnerRun,
          isShared ? 1 : 0,
          boundSnapshotExpiresAt,
        )
        if (isShared) {
          this.ctx.storage.sql.exec(
            'INSERT OR REPLACE INTO snapshot_job_grants (snapshot_id, job_id, expires_at) VALUES (?, ?, ?)',
            boundSnapshotId,
            spec.id,
            boundSnapshotExpiresAt,
          )
        }
      }
    }
    const queuedEvent: JobEventPayload = {
      type: 'job.queued',
      repo: repoFull,
      trigger: spec.trigger,
      trustTier: spec.trustTier,
    }

    const jobOwnerRun = callerOwnerRun
    const initialJobDeadlineAt = now + (spec.limits.timeoutSec * 1000) + JOB_DEADLINE_GRACE_MS

    this.ctx.storage.sql.exec(
      `INSERT INTO jobs (id, repo, trigger, trust_tier, backend, state, daemon_id, owner_run, spec_json, created_at, updated_at, last_seq, job_deadline_at)
       VALUES (?, ?, ?, ?, ?, 'queued', NULL, ?, ?, ?, ?, 1, ?)`,
      spec.id,
      repoFull,
      spec.trigger,
      spec.trustTier,
      spec.backend,
      jobOwnerRun,
      JSON.stringify(spec),
      now,
      now,
      initialJobDeadlineAt,
    )
    this.ctx.storage.sql.exec(
      'INSERT INTO events (job_id, seq, ts, payload_json) VALUES (?, 1, ?, ?)',
      spec.id,
      now,
      JSON.stringify(queuedEvent),
    )

    let toolClientToken: string | undefined
    if (spec.trustTier === 'trusted' && effectiveAllowedTools.length > 0) {
      const bytes = new Uint8Array(32)
      crypto.getRandomValues(bytes)
      toolClientToken = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
      this.ctx.storage.sql.exec(
        'INSERT OR REPLACE INTO tool_channels (job_id, client_token) VALUES (?, ?)',
        spec.id,
        toolClientToken,
      )
    }

    const dispatchDeadline = this.dispatchQueuedJobs()
    await this.scheduleCleanupAlarm(
      dispatchDeadline !== null ? Math.min(dispatchDeadline, initialJobDeadlineAt) : initialJobDeadlineAt,
    )

    let current = this.getJob(spec.id)
    let state = (current?.state ?? 'queued') as JobState

    const dispatchableDaemons = this.listAuthenticatedDaemons().filter(daemon => !daemon.attachment.draining)
    const matchingDaemons = dispatchableDaemons.filter(daemon => daemonMatchesSpecRouting(daemon.attachment, spec))
    const connectedWorkers = matchingDaemons.length
    const jobLane = resolveJobLane(spec)
    const pausedDaemons = matchingDaemons.filter(daemon => daemon.attachment.pausedLanes?.includes(jobLane))
    // A machine that waits for its plan names the limit. It starts again by itself, so its reason wins over the pause of a person.
    const pauseReason = pausedDaemons.find(daemon => daemon.attachment.pauseReason)?.attachment.pauseReason
    const incompatibleWorkers = connectedWorkers === 0
      ? dispatchableDaemons.filter(daemon =>
        daemonHasAnyReadyDriver(daemon.attachment.drivers),
      ).length
      : 0

    let fallbackUsed = false
    if (state === 'queued' && connectedWorkers === 0) {
      const fallbackConfig = resolveFallbackConfig(this.env)
      const verifiedFallbackOwner = auth.value._tag === 'Oidc'
        ? {
            ownerId: auth.value.identity.repositoryOwnerId ?? tenantOwnerId,
            ownerLogin: auth.value.identity.owner,
          }
        : auth.value._tag === 'TenantToken'
          ? {
              ownerId: auth.value.claims.ownerId,
              ownerLogin: auth.value.claims.ownerLogin,
            }
          : {
              ownerId: tenantOwnerId,
              ownerLogin: null,
            }
      if (fallbackConfig && isFallbackEligibleJob(spec) && await this.canUseOperatorFallback(verifiedFallbackOwner)) {
        if (this.startFallbackExecution(spec, fallbackConfig))
          fallbackUsed = true
        current = this.getJob(spec.id)
        state = (current?.state ?? state) as JobState
      }
    }

    if (state === 'queued') {
      const earliestBackoff = this.getEarliestDaemonBackoff(Date.now())
      if (earliestBackoff !== null && Number.isFinite(earliestBackoff))
        await this.scheduleCleanupAlarm(earliestBackoff)
    }

    return jsonResponse({
      ok: true,
      jobId: spec.id,
      state,
      connectedWorkers,
      ...(pausedDaemons.length > 0 ? { pausedWorkers: pausedDaemons.length } : {}),
      ...(pauseReason ? { pauseReason } : {}),
      ...(incompatibleWorkers > 0 ? { incompatibleWorkers } : {}),
      ...(fallbackUsed ? { fallback: true } : {}),
      trustTier: spec.trustTier,
      allowedOutputs: spec.allowedOutputs,
      allowedTools: effectiveAllowedTools,
      ...(toolClientToken !== undefined ? { toolClientToken } : {}),
      wsPath: `/ws/client?jobId=${encodeURIComponent(spec.id)}`,
    }, 201)
  }

  private async handleCancelJob(request: Request, jobId: string): Promise<Response> {
    const auth = await this.authenticateRequest(request)
    if (auth._tag === 'Err')
      return auth.error

    if (!ID_PATTERN.test(jobId))
      return errorResponse(400, 'invalid_request_error', 'Invalid job id.')

    const job = this.getJob(jobId)
    if (!job)
      return errorResponse(404, 'not_found', 'Job not found.')

    if (auth.value._tag === 'Oidc') {
      const allowed = this.oidcCanAccessJob({
        repo: auth.value.identity.repository.toLowerCase(),
        ownerRun: this.oidcOwnerRun(auth.value.identity),
        maxTrustTier: deriveMaxTrustTier(auth.value.identity, auth.value.policy),
      }, job)
      if (!allowed)
        return errorResponse(403, 'authorization_error', 'OIDC token is not authorized to cancel this job.')
    }

    let reason = 'Cancelled by client.'
    if (request.body) {
      const bodyResult = await readBoundedBytes(request, 16_384)
      if (bodyResult._tag === 'Ok' && bodyResult.value.byteLength > 0) {
        try {
          const parsed: unknown = JSON.parse(textDecoder.decode(bodyResult.value))
          if (isPlainObject(parsed) && isNonEmptyString(parsed.reason))
            reason = parsed.reason.trim().slice(0, 512)
        }
        catch {
          // Non-JSON cancel body is ignorable; default cancel reason applies.
        }
      }
    }

    const finalState = await this.cancelJob(jobId, reason)
    return jsonResponse({
      ok: true,
      jobId,
      state: finalState ?? (job.state as JobState),
    }, 200)
  }

  private handleDaemonConnect(request: Request): Response {
    const upgrade = request.headers.get('upgrade')
    if (upgrade?.toLowerCase() !== 'websocket')
      return errorResponse(426, 'upgrade_required', 'Expected WebSocket upgrade.')

    const url = new URL(request.url)
    const internalPool = request.headers.get(INTERNAL_TENANT_POOL_HEADER)?.trim() || null
    const poolResult = parsePoolName(internalPool ?? request.headers.get('x-pulld-pool') ?? url.searchParams.get('pool'))
    if (poolResult._tag === 'Err')
      return errorResponse(400, 'invalid_request_error', poolResult.error)
    const tenantOwnerId = request.headers.get(INTERNAL_TENANT_OWNER_HEADER)?.trim() || undefined

    const pair = new WebSocketPair()
    const client = pair[0]
    const server = pair[1]

    this.ctx.acceptWebSocket(server, ['daemon'])
    server.serializeAttachment({
      role: 'daemon',
      authenticated: false,
      pool: poolResult.value,
      ...(tenantOwnerId !== undefined ? { tenantOwnerId } : {}),
    } satisfies DaemonSocketAttachment)

    return new Response(null, { status: 101, webSocket: client })
  }

  private async handleClientConnect(request: Request): Promise<Response> {
    const upgrade = request.headers.get('upgrade')
    if (upgrade?.toLowerCase() !== 'websocket')
      return errorResponse(426, 'upgrade_required', 'Expected WebSocket upgrade.')

    const auth = await this.authenticateRequest(request)
    if (auth._tag === 'Err')
      return auth.error

    const url = new URL(request.url)
    const rawJobId = url.searchParams.get('jobId')?.trim()
    const jobId = rawJobId || undefined
    const rawAfterSeq = url.searchParams.get('afterSeq')
    let afterSeq = 0

    if (rawAfterSeq !== null && rawAfterSeq.trim() !== '') {
      const parsedSeq = Number(rawAfterSeq)
      if (!Number.isSafeInteger(parsedSeq) || parsedSeq < 0)
        return errorResponse(400, 'invalid_request_error', 'afterSeq must be a non-negative integer.')
      afterSeq = parsedSeq
    }

    const cancelOnDisconnect = url.searchParams.get('cancelOnDisconnect') === 'true'
      || url.searchParams.get('cancelOnDisconnect') === '1'

    const oidcCaller = auth.value._tag === 'Oidc'
      ? {
          repo: auth.value.identity.repository.toLowerCase(),
          ownerRun: this.oidcOwnerRun(auth.value.identity),
          maxTrustTier: deriveMaxTrustTier(auth.value.identity, auth.value.policy),
        }
      : undefined

    let initialJob: JobRow | null = null
    if (jobId !== undefined) {
      if (!ID_PATTERN.test(jobId))
        return errorResponse(400, 'invalid_request_error', 'Invalid jobId.')
      initialJob = this.getJob(jobId)
      if (!initialJob)
        return errorResponse(404, 'not_found', 'Job not found.')
      if (oidcCaller && !this.oidcCanAccessJob(oidcCaller, initialJob))
        return errorResponse(403, 'authorization_error', 'OIDC token is not authorized to subscribe to this job.')
    }

    const pair = new WebSocketPair()
    const client = pair[0]
    const server = pair[1]

    this.ctx.acceptWebSocket(server, ['client'])
    const attachment: ClientSocketAttachment = {
      role: 'client',
      authenticated: true,
      authKind: auth.value._tag === 'Oidc' ? 'oidc' : auth.value._tag === 'TenantToken' ? 'tenant' : 'secret',
      socketId: crypto.randomUUID(),
      ...(oidcCaller !== undefined ? { repo: oidcCaller.repo, ownerRun: oidcCaller.ownerRun, maxTrustTier: oidcCaller.maxTrustTier } : {}),
      ...(jobId !== undefined ? { jobId } : {}),
      cancelOnDisconnect,
    }
    server.serializeAttachment(attachment)

    if (initialJob) {
      if (cancelOnDisconnect)
        this.ctx.storage.sql.exec('DELETE FROM client_disconnects WHERE job_id = ?', initialJob.id)
      this.replayJobEventsToClient(server, initialJob, afterSeq)
    }

    return new Response(null, { status: 101, webSocket: client })
  }

  private async verifyDaemonHelloToken(
    token: string,
    attachment: Pick<DaemonSocketAttachment, 'pool' | 'tenantOwnerId'>,
  ): Promise<Result<{ tenantOwnerId?: string }, string>> {
    if (isMultiTenantMode(this.env)) {
      const signingSecret = this.env.PULLD_TENANT_SIGNING_SECRET?.trim() ?? ''
      const verified = await verifyTenantDaemonToken(token, signingSecret)
      if (verified._tag === 'Err')
        return err(verified.error.message)
      if (attachment.tenantOwnerId && verified.value.ownerId !== attachment.tenantOwnerId)
        return err('Tenant token does not match target tenant owner.')
      if (verified.value.pool !== attachment.pool)
        return err('Tenant token does not match target pool.')
      return ok({ tenantOwnerId: verified.value.ownerId })
    }
    const secret = daemonSecret(this.env)
    const valid = await timingSafeTokenEqual(token, secret)
    return valid ? ok({}) : err('Invalid bridge secret.')
  }

  private async handleDaemonMessage(
    ws: WebSocket,
    attachment: DaemonSocketAttachment,
    parsedJson: unknown,
  ): Promise<void> {
    const frameResult = parseDaemonFrame(parsedJson)

    if (!attachment.authenticated) {
      if (frameResult._tag === 'Err' || frameResult.value._tag !== 'DaemonHello') {
        const reason = frameResult._tag === 'Err' ? frameResult.error.message : 'Expected DaemonHello handshake.'
        sendDaemonFrame(ws, { _tag: 'RelayError', message: reason })
        safeClose(ws, UNAUTHORIZED_CLOSE_CODE, reason)
        return
      }

      const hello = frameResult.value
      if (hello.daemonId.trim().toLowerCase() === RESERVED_FALLBACK_DAEMON_ID) {
        sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Daemon ID is reserved for internal relay execution.' })
        safeClose(ws, UNAUTHORIZED_CLOSE_CODE, 'Reserved daemon ID.')
        return
      }
      const tokenCheck = await this.verifyDaemonHelloToken(hello.token, attachment)
      if (tokenCheck._tag === 'Err') {
        sendDaemonFrame(ws, { _tag: 'RelayError', message: tokenCheck.error })
        safeClose(ws, UNAUTHORIZED_CLOSE_CODE, tokenCheck.error)
        return
      }

      if (hello.draining === true && this.isDrainingReconnectSuperseded(hello.daemonId, ws, hello.instanceId)) {
        sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Daemon connection superseded by a newer instance.' })
        safeClose(ws, DAEMON_SUPERSEDED_CLOSE_CODE, 'Superseded by newer daemon connection.')
        return
      }

      // If another live daemon socket currently owns running jobs for this daemonId and the
      // incoming connection claims to resume any of them without proving the per-assignment token,
      // reject the hijack attempt BEFORE evicting the active socket.
      const existingLive = this.findDaemonSocket(hello.daemonId, ws)
      if (existingLive && hello.activeJobIds && hello.activeJobIds.length > 0) {
        const runningForDaemon = this.ctx.storage.sql
          .exec<JobRow>('SELECT * FROM jobs WHERE daemon_id = ? AND state = \'running\'', hello.daemonId)
          .toArray()
        for (const runningJob of runningForDaemon) {
          if (!hello.activeJobIds.includes(runningJob.id) || runningJob.assignment_token === null)
            continue
          const provided = hello.activeJobTokens?.[runningJob.id]
          const validProof = typeof provided === 'string' && await timingSafeTokenEqual(provided, runningJob.assignment_token)
          if (!validProof) {
            sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Missing or invalid assignment proof for active job resume.', jobId: runningJob.id })
            safeClose(ws, UNAUTHORIZED_CLOSE_CODE, 'Invalid assignment proof.')
            return
          }
        }
      }

      const connectionId = crypto.randomUUID()
      const nextTenantOwnerId = tokenCheck.value.tenantOwnerId ?? attachment.tenantOwnerId
      const nextAttachment: AuthenticatedDaemonAttachment = {
        role: 'daemon',
        authenticated: true,
        connectionId,
        pool: attachment.pool,
        ...(nextTenantOwnerId !== undefined ? { tenantOwnerId: nextTenantOwnerId } : {}),
        daemonId: hello.daemonId,
        ...(hello.instanceId !== undefined ? { instanceId: hello.instanceId } : {}),
        ...(hello.hostname !== undefined ? { hostname: hello.hostname } : {}),
        maxConcurrency: hello.maxConcurrency,
        drivers: hello.drivers,
        connectedAt: Date.now(),
        draining: hello.draining === true,
        ...(hello.priority !== undefined ? { priority: hello.priority } : {}),
        ...(hello.tags !== undefined ? { tags: hello.tags } : {}),
        ...(hello.repos !== undefined ? { repos: hello.repos } : {}),
        ...(hello.laneLimits !== undefined ? { laneLimits: hello.laneLimits } : {}),
        ...(hello.pausedLanes !== undefined ? { pausedLanes: hello.pausedLanes } : {}),
        ...(hello.pauseReason !== undefined ? { pauseReason: hello.pauseReason } : {}),
      }
      ws.serializeAttachment(nextAttachment)

      if (!sendDaemonFrame(ws, {
        _tag: 'RelayWelcome',
        version: PROTOCOL_VERSION,
        daemonId: hello.daemonId,
        pool: attachment.pool,
        capabilities: [RELAY_CAPABILITY_ROUND_READY],
      })) {
        ws.serializeAttachment({
          role: 'daemon',
          authenticated: false,
          pool: attachment.pool,
          ...(nextTenantOwnerId !== undefined ? { tenantOwnerId: nextTenantOwnerId } : {}),
        } satisfies DaemonSocketAttachment)
        safeClose(ws, 1011, 'Failed to send RelayWelcome.')
        return
      }

      this.upsertDaemonOwner(hello.daemonId, hello.instanceId, nextAttachment.draining)
      await this.scheduleCleanupAlarm(Date.now() + IDLE_RECORD_TTL_MS)

      const evictedDuplicate = this.evictDuplicateDaemonSockets(hello.daemonId, ws)
      await this.reconcileReconnectedDaemon(ws, nextAttachment, hello.activeJobIds, hello.activeJobTokens, evictedDuplicate)
      const deadline = this.dispatchQueuedJobs()
      if (deadline !== null)
        await this.scheduleCleanupAlarm(deadline)
      return
    }

    if (frameResult._tag === 'Err') {
      sendDaemonFrame(ws, { _tag: 'RelayError', message: frameResult.error.message })
      return
    }

    const frame: DaemonToRelayFrame = frameResult.value
    switch (frame._tag) {
      case 'DaemonPing':
        sendDaemonFrame(ws, { _tag: 'RelayPong', ts: frame.ts })
        return
      case 'DaemonPong':
        return
      case 'DaemonHello': {
        if (frame.daemonId.trim().toLowerCase() === RESERVED_FALLBACK_DAEMON_ID) {
          sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Daemon ID is reserved for internal relay execution.' })
          safeClose(ws, UNAUTHORIZED_CLOSE_CODE, 'Reserved daemon ID.')
          return
        }
        const tokenCheck = await this.verifyDaemonHelloToken(frame.token, attachment)
        if (tokenCheck._tag === 'Err') {
          sendDaemonFrame(ws, { _tag: 'RelayError', message: tokenCheck.error })
          return
        }
        const nextDraining = frame.draining ?? attachment.draining
        const nextInstanceId = frame.instanceId ?? attachment.instanceId
        const isSameConnectionOwner = attachment.daemonId === frame.daemonId
          && (attachment.instanceId === undefined || nextInstanceId === undefined || attachment.instanceId === nextInstanceId)
        if (nextDraining && !isSameConnectionOwner && this.isDrainingReconnectSuperseded(frame.daemonId, ws, nextInstanceId)) {
          sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Daemon connection superseded by a newer instance.' })
          safeClose(ws, DAEMON_SUPERSEDED_CLOSE_CODE, 'Superseded by newer daemon connection.')
          return
        }
        const existingLive = this.findDaemonSocket(frame.daemonId, ws)
        if (existingLive && frame.activeJobIds && frame.activeJobIds.length > 0) {
          const runningForDaemon = this.ctx.storage.sql
            .exec<JobRow>('SELECT * FROM jobs WHERE daemon_id = ? AND state = \'running\'', frame.daemonId)
            .toArray()
          for (const runningJob of runningForDaemon) {
            if (!frame.activeJobIds.includes(runningJob.id) || runningJob.assignment_token === null)
              continue
            const provided = frame.activeJobTokens?.[runningJob.id]
            const validProof = typeof provided === 'string' && await timingSafeTokenEqual(provided, runningJob.assignment_token)
            if (!validProof) {
              sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Missing or invalid assignment proof for active job resume.', jobId: runningJob.id })
              return
            }
          }
        }
        const nextTenantOwnerId = tokenCheck.value.tenantOwnerId ?? attachment.tenantOwnerId
        const nextLaneState = frame.pausedLanes !== undefined
          ? {
              pausedLanes: frame.pausedLanes,
              ...(frame.pauseReason !== undefined ? { pauseReason: frame.pauseReason } : {}),
            }
          : {
              ...(attachment.pausedLanes !== undefined ? { pausedLanes: attachment.pausedLanes } : {}),
              ...(attachment.pauseReason !== undefined ? { pauseReason: attachment.pauseReason } : {}),
            }
        const updatedAttachment: AuthenticatedDaemonAttachment = {
          role: 'daemon',
          authenticated: true,
          connectionId: attachment.connectionId,
          pool: attachment.pool,
          ...(nextTenantOwnerId !== undefined ? { tenantOwnerId: nextTenantOwnerId } : {}),
          daemonId: frame.daemonId,
          ...(nextInstanceId !== undefined ? { instanceId: nextInstanceId } : {}),
          ...(frame.hostname !== undefined ? { hostname: frame.hostname } : {}),
          maxConcurrency: frame.maxConcurrency,
          drivers: frame.drivers,
          connectedAt: attachment.connectedAt,
          draining: nextDraining,
          ...(frame.priority !== undefined ? { priority: frame.priority } : attachment.priority !== undefined ? { priority: attachment.priority } : {}),
          ...(frame.tags !== undefined ? { tags: frame.tags } : attachment.tags !== undefined ? { tags: attachment.tags } : {}),
          ...(frame.repos !== undefined ? { repos: frame.repos } : attachment.repos !== undefined ? { repos: attachment.repos } : {}),
          ...(frame.laneLimits !== undefined ? { laneLimits: frame.laneLimits } : attachment.laneLimits !== undefined ? { laneLimits: attachment.laneLimits } : {}),
          ...nextLaneState,
        }
        ws.serializeAttachment(updatedAttachment)
        this.upsertDaemonOwner(frame.daemonId, nextInstanceId, nextDraining)
        const evictedDuplicate = this.evictDuplicateDaemonSockets(frame.daemonId, ws)
        await this.reconcileReconnectedDaemon(ws, updatedAttachment, frame.activeJobIds, frame.activeJobTokens, evictedDuplicate)
        const deadline = this.dispatchQueuedJobs()
        if (deadline !== null)
          await this.scheduleCleanupAlarm(deadline)
        return
      }
      case 'DaemonDrain': {
        if (!attachment.draining) {
          ws.serializeAttachment({
            ...attachment,
            draining: true,
          } satisfies AuthenticatedDaemonAttachment)
        }
        this.markDaemonOwnerDraining(attachment.daemonId, attachment.instanceId)
        return
      }
      case 'DaemonLanes': {
        const updatedLaneAttachment: AuthenticatedDaemonAttachment = {
          ...attachment,
          pausedLanes: frame.pausedLanes,
        }
        if (frame.pauseReason === undefined)
          delete updatedLaneAttachment.pauseReason
        else
          updatedLaneAttachment.pauseReason = frame.pauseReason
        ws.serializeAttachment(updatedLaneAttachment)
        if (attachment.pausedLanes?.some(lane => !frame.pausedLanes.includes(lane))) {
          const deadline = this.dispatchQueuedJobs()
          if (deadline !== null)
            await this.scheduleCleanupAlarm(deadline)
        }
        return
      }
      case 'DaemonJobRejected': {
        await this.handleDaemonJobRejected(ws, attachment, frame)
        return
      }
      case 'DaemonEvent': {
        await this.handleDaemonEvent(ws, attachment, frame.jobId, frame.event, frame.assignmentToken)
        return
      }
      case 'ToolRequest': {
        this.handleDaemonToolRequest(ws, attachment, frame)
      }
    }
  }

  private handleDaemonToolRequest(
    ws: WebSocket,
    attachment: AuthenticatedDaemonAttachment,
    frame: ToolRequestFrame,
  ): void {
    const rejectTool = (error: string): void => {
      sendDaemonFrame(ws, {
        _tag: 'ToolResult',
        type: 'tool.result',
        jobId: frame.jobId,
        callId: frame.callId,
        ok: false,
        error,
      })
    }

    const job = this.getJob(frame.jobId)
    if (!job) {
      rejectTool('Unknown job.')
      return
    }
    if (job.daemon_id === null || job.daemon_id !== attachment.daemonId) {
      rejectTool('Job is not owned by this daemon.')
      return
    }
    if (isTerminalState(job.state)) {
      rejectTool('Job is already completed.')
      return
    }
    if (job.trust_tier !== 'trusted') {
      rejectTool('Brokered tools are disabled for untrusted jobs.')
      return
    }

    let parsedSpecRaw: unknown
    try {
      parsedSpecRaw = JSON.parse(job.spec_json)
    }
    catch {
      rejectTool('Stored job specification could not be parsed.')
      return
    }
    const parsedSpec = parseJobSpec(parsedSpecRaw)
    if (parsedSpec._tag === 'Err' || parsedSpec.value.trustTier !== 'trusted') {
      rejectTool('Brokered tools are disabled for this job.')
      return
    }

    const effectiveAllowedTools = clampAllowedToolsForTrustTier(parsedSpec.value.allowedTools, parsedSpec.value.trustTier)
    if (!effectiveAllowedTools.includes(frame.tool)) {
      rejectTool(`Tool "${frame.tool}" is not allowed for this job.`)
      return
    }

    const target = this.findToolClientSocket(frame.jobId)
    if (!target) {
      rejectTool('No connected dispatching action client is available to execute brokered tools.')
      return
    }

    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO tool_pending_calls (job_id, call_id, socket_id, created_at) VALUES (?, ?, ?, ?)',
      frame.jobId,
      frame.callId,
      target.socketId,
      Date.now(),
    )

    if (!sendClientFrame(target.socket, frame)) {
      this.ctx.storage.sql.exec(
        'DELETE FROM tool_pending_calls WHERE job_id = ? AND call_id = ?',
        frame.jobId,
        frame.callId,
      )
      rejectTool('Failed to forward tool request to action client.')
    }
  }

  private isJobAssignmentUnclaimed(jobId: string): boolean {
    const latestEventRow = this.ctx.storage.sql
      .exec<EventRow>('SELECT job_id, seq, ts, payload_json FROM events WHERE job_id = ? ORDER BY seq DESC LIMIT 1', jobId)
      .toArray()[0]
    if (!latestEventRow)
      return false
    try {
      const parsed = JSON.parse(latestEventRow.payload_json) as unknown
      return isPlainObject(parsed) && parsed.type === 'job.queued'
    }
    catch {
      return false
    }
  }

  private async requeueUnclaimedJobsForDaemon(daemonId: string): Promise<void> {
    const runningJobs = this.ctx.storage.sql
      .exec<JobRow>('SELECT * FROM jobs WHERE daemon_id = ? AND state = \'running\'', daemonId)
      .toArray()
    let requeued = false
    for (const job of runningJobs) {
      if (!this.isJobAssignmentUnclaimed(job.id))
        continue
      const event = this.appendJobEvent(
        job,
        {
          type: 'job.queued',
          repo: job.repo,
          trigger: job.trigger as JobTrigger,
          trustTier: job.trust_tier as TrustTier,
        },
        'queued',
        null,
      )
      this.broadcastToClients(job.id, { _tag: 'RelayEvent', event })
      requeued = true
    }
    if (requeued) {
      const deadline = this.dispatchQueuedJobs()
      if (deadline !== null)
        await this.scheduleCleanupAlarm(deadline)
    }
  }

  private upsertDaemonOwner(daemonId: string, instanceId: string | undefined, draining: boolean): void {
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO daemon_owners (daemon_id, instance_id, draining, updated_at) VALUES (?, ?, ?, ?)',
      daemonId,
      instanceId ?? null,
      draining ? 1 : 0,
      Date.now(),
    )
  }

  private markDaemonOwnerDraining(daemonId: string, instanceId: string | undefined): void {
    const owner = this.ctx.storage.sql
      .exec<DaemonOwnerRow>('SELECT daemon_id, instance_id, draining, updated_at FROM daemon_owners WHERE daemon_id = ? LIMIT 1', daemonId)
      .toArray()[0]
    if (owner && owner.instance_id !== null && instanceId !== undefined && owner.instance_id !== instanceId)
      return
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO daemon_owners (daemon_id, instance_id, draining, updated_at) VALUES (?, ?, 1, ?)',
      daemonId,
      instanceId ?? owner?.instance_id ?? null,
      Date.now(),
    )
  }

  private isDrainingReconnectSuperseded(daemonId: string, ws: WebSocket, instanceId: string | undefined): boolean {
    const activeOther = this.findDaemonSocket(daemonId, ws)
    if (activeOther) {
      if (!activeOther.attachment.draining)
        return true
      if (activeOther.attachment.instanceId !== undefined && instanceId !== undefined && activeOther.attachment.instanceId !== instanceId)
        return true
    }
    const owner = this.ctx.storage.sql
      .exec<DaemonOwnerRow>('SELECT daemon_id, instance_id, draining, updated_at FROM daemon_owners WHERE daemon_id = ? LIMIT 1', daemonId)
      .toArray()[0]
    if (!owner)
      return false
    if (owner.instance_id !== null && instanceId !== undefined)
      return owner.instance_id !== instanceId
    return owner.draining === 0
  }

  private async handleDaemonJobRejected(
    ws: WebSocket,
    attachment: AuthenticatedDaemonAttachment,
    { jobId, reason, lane, jobOnly }: Extract<DaemonToRelayFrame, { _tag: 'DaemonJobRejected' }>,
  ): Promise<void> {
    const job = this.getJob(jobId)
    if (!job) {
      sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Unknown job.', jobId })
      return
    }
    if (job.daemon_id === null || job.daemon_id !== attachment.daemonId) {
      sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Job is not assigned to this daemon.', jobId })
      return
    }
    if (isTerminalState(job.state) || job.state !== 'running')
      return

    // Only accept typed assignment rejections before the daemon has claimed the current assignment.
    if (!this.isJobAssignmentUnclaimed(jobId)) {
      sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Cannot reject a job after it has been claimed.', jobId })
      return
    }

    let retryAt: number | undefined
    if (reason === 'draining') {
      if (!attachment.draining) {
        ws.serializeAttachment({
          ...attachment,
          draining: true,
        } satisfies AuthenticatedDaemonAttachment)
      }
      this.markDaemonOwnerDraining(attachment.daemonId, attachment.instanceId)
    }
    else {
      retryAt = Date.now() + (jobOnly ? 10_000 : CONCURRENCY_RETRY_DELAY_MS)
      if (jobOnly)
        this.setDaemonLaneBackoff(attachment.daemonId, `job:${jobId}`, retryAt)
      else if (lane !== undefined)
        this.setDaemonLaneBackoff(attachment.daemonId, lane, retryAt)
      else
        this.setDaemonBackoff(attachment.daemonId, retryAt)
    }

    const event = this.appendJobEvent(
      job,
      {
        type: 'job.queued',
        repo: job.repo,
        trigger: job.trigger as JobTrigger,
        trustTier: job.trust_tier as TrustTier,
      },
      'queued',
      null,
    )
    this.broadcastToClients(jobId, { _tag: 'RelayEvent', event })
    const dispatchDeadline = this.dispatchQueuedJobs()
    if (dispatchDeadline !== null)
      await this.scheduleCleanupAlarm(dispatchDeadline)
    if (reason === 'at_capacity' && retryAt !== undefined && this.hasQueuedJobs())
      await this.scheduleCleanupAlarm(retryAt)
  }

  private currentAssignment(previous: JobRow): JobRow | null {
    const current = this.getJob(previous.id)
    if (current?.state !== 'running' || current.daemon_id !== previous.daemon_id
      || current.assignment_token !== previous.assignment_token || current.assigned_connection_id !== previous.assigned_connection_id) {
      return null
    }
    return current
  }

  private async handleDaemonEvent(
    ws: WebSocket,
    attachment: AuthenticatedDaemonAttachment,
    jobId: string,
    payload: JobEventPayload,
    assignmentToken?: string,
  ): Promise<void> {
    let job = this.getJob(jobId)
    if (!job) {
      sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Unknown job.', jobId })
      return
    }

    if (job.daemon_id === null || job.daemon_id !== attachment.daemonId) {
      sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Job is not assigned to this daemon.', jobId })
      return
    }

    if (isTerminalState(job.state)) {
      if (payload.type === 'job.completed' && !isConcurrencyRejectionMessage(payload.message)) {
        this.clearDaemonBackoff(attachment.daemonId)
        const deadline = this.dispatchQueuedJobs()
        if (deadline !== null)
          await this.scheduleCleanupAlarm(deadline)
      }
      return
    }

    if (job.state !== 'running') {
      sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Job is not actively assigned to this daemon.', jobId })
      return
    }

    // Separate Worker fallback ownership from real daemon identities and ALWAYS require
    // an active assignment capability token + socket ownership for every daemon event.
    if (
      job.daemon_id === RESERVED_FALLBACK_DAEMON_ID
      || job.assignment_token === null
      || job.assigned_connection_id === null
    ) {
      sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Job has no active daemon assignment.', jobId })
      return
    }
    if (assignmentToken !== undefined) {
      if (!await timingSafeTokenEqual(assignmentToken, job.assignment_token)) {
        sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Invalid assignment token for job event.', jobId })
        return
      }
      // Cancellation or another event can advance the sequence during verification.
      job = this.currentAssignment(job)
      if (!job)
        return
    }
    else if (job.assigned_connection_id !== attachment.connectionId) {
      sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Job event requires proof of the active assignment.', jobId })
      return
    }

    if (
      payload.type === 'job.completed'
      && payload.status === 'failed'
      && payload.failureReason === undefined
      && payload.usage === undefined
      && isConcurrencyRejectionMessage(payload.message)
    ) {
      const retryAt = Date.now() + CONCURRENCY_RETRY_DELAY_MS
      this.setDaemonBackoff(attachment.daemonId, retryAt)
      const event = this.appendJobEvent(
        job,
        {
          type: 'job.queued',
          repo: job.repo,
          trigger: job.trigger as JobTrigger,
          trustTier: job.trust_tier as TrustTier,
        },
        'queued',
        null,
      )
      this.broadcastToClients(jobId, { _tag: 'RelayEvent', event })
      const dispatchDeadline = this.dispatchQueuedJobs()
      if (dispatchDeadline !== null)
        await this.scheduleCleanupAlarm(dispatchDeadline)
      if (this.hasQueuedJobs())
        await this.scheduleCleanupAlarm(retryAt)
      return
    }

    let nextState = job.state as JobState
    let nextDaemonId = job.daemon_id ?? attachment.daemonId
    if (payload.type === 'job.claimed') {
      nextState = 'running'
      nextDaemonId = attachment.daemonId
    }
    else if (payload.type === 'job.completed') {
      nextState = payload.status
      const completedLane = this.resolveJobRowLane(job.spec_json)
      if (completedLane !== null)
        this.clearDaemonBackoffForLane(attachment.daemonId, completedLane)
      else
        this.clearDaemonBackoff(attachment.daemonId)
    }

    const event = this.appendJobEvent(job, payload, nextState, nextDaemonId)
    this.broadcastToClients(jobId, { _tag: 'RelayEvent', event })

    if (payload.type === 'job.claimed') {
      const fallbackDeadlineAt = event.ts + this.parseJobTimeoutMs(job.spec_json) + JOB_DEADLINE_GRACE_MS
      const jobDeadlineAt = job.job_deadline_at ?? fallbackDeadlineAt
      this.ctx.storage.sql.exec(
        'UPDATE jobs SET claim_deadline_at = NULL, job_deadline_at = COALESCE(job_deadline_at, ?) WHERE id = ?',
        fallbackDeadlineAt,
        jobId,
      )
      this.scheduleBackgroundWork(this.stopStaleReview(job))
      await this.scheduleCleanupAlarm(jobDeadlineAt)
    }
    else if (payload.type === 'job.completed') {
      this.cleanupJobAuxTables(jobId)
      this.maybePublishWebhookJobCompletion(jobId, payload.status, payload.message)
      await this.scheduleCleanupAlarm(event.ts + COMPLETED_JOB_TTL_MS)
      const dispatchDeadline = this.dispatchQueuedJobs()
      if (dispatchDeadline !== null)
        await this.scheduleCleanupAlarm(dispatchDeadline)
    }
  }

  private async handleClientMessage(
    ws: WebSocket,
    attachment: ClientSocketAttachment,
    parsedJson: unknown,
  ): Promise<void> {
    const frameResult = parseClientFrame(parsedJson)
    if (frameResult._tag === 'Err') {
      sendClientFrame(ws, { _tag: 'RelayError', message: frameResult.error.message })
      return
    }

    const frame: ClientToRelayFrame = frameResult.value
    switch (frame._tag) {
      case 'ClientPing':
        sendClientFrame(ws, { _tag: 'RelayPong', ts: frame.ts })
        return
      case 'ClientSubscribe': {
        const job = this.getJob(frame.jobId)
        if (!job) {
          sendClientFrame(ws, { _tag: 'RelayError', message: 'Job not found.', jobId: frame.jobId })
          return
        }
        if (!this.attachmentCanAccessJob(attachment, job)) {
          sendClientFrame(ws, { _tag: 'RelayError', message: 'Not authorized for this job.', jobId: frame.jobId })
          return
        }

        let supportsTools = attachment.supportsTools === true && attachment.jobId === frame.jobId
        if (frame.supportsTools === false) {
          supportsTools = false
        }
        else if (frame.supportsTools === true) {
          const channelRow = this.ctx.storage.sql
            .exec<ToolChannelRow>('SELECT job_id, client_token FROM tool_channels WHERE job_id = ? LIMIT 1', frame.jobId)
            .toArray()[0]
          if (
            !channelRow
            || !frame.toolClientToken
            || !(await timingSafeTokenEqual(frame.toolClientToken, channelRow.client_token))
          ) {
            sendClientFrame(ws, { _tag: 'RelayError', message: 'Not authorized to bind tool channel for this job.', jobId: frame.jobId })
            return
          }
          supportsTools = true
        }

        const nextSocketId = attachment.socketId || crypto.randomUUID()
        const effectiveCancelOnDisconnect = frame.cancelOnDisconnect ?? attachment.cancelOnDisconnect
        const nextAttachment: ClientSocketAttachment = {
          role: 'client',
          authenticated: true,
          authKind: attachment.authKind,
          socketId: nextSocketId,
          ...(attachment.repo !== undefined ? { repo: attachment.repo } : {}),
          ...(attachment.ownerRun !== undefined ? { ownerRun: attachment.ownerRun } : {}),
          ...(attachment.maxTrustTier !== undefined ? { maxTrustTier: attachment.maxTrustTier } : {}),
          jobId: frame.jobId,
          cancelOnDisconnect: effectiveCancelOnDisconnect,
          ...(supportsTools ? { supportsTools: true } : {}),
        }
        ws.serializeAttachment(nextAttachment)
        if (effectiveCancelOnDisconnect)
          this.ctx.storage.sql.exec('DELETE FROM client_disconnects WHERE job_id = ?', frame.jobId)
        if (supportsTools) {
          // Retire any previous tool-bound socket for this job and transfer in-flight calls to the replacement socket.
          for (const other of this.ctx.getWebSockets('client')) {
            if (other === ws)
              continue
            const otherAttachment = parseSocketAttachment(other.deserializeAttachment())
            if (otherAttachment?.role === 'client' && otherAttachment.jobId === frame.jobId && otherAttachment.supportsTools === true) {
              const { supportsTools: _retired, ...rest } = otherAttachment
              other.serializeAttachment(rest)
            }
          }
          this.ctx.storage.sql.exec(
            'UPDATE tool_pending_calls SET socket_id = ? WHERE job_id = ?',
            nextSocketId,
            frame.jobId,
          )
        }
        this.replayJobEventsToClient(ws, job, frame.afterSeq, supportsTools)
        return
      }
      case 'ToolResult': {
        const job = this.getJob(frame.jobId)
        if (!job) {
          sendClientFrame(ws, { _tag: 'RelayError', message: 'Job not found.', jobId: frame.jobId })
          return
        }
        if (!this.attachmentCanAccessJob(attachment, job)) {
          sendClientFrame(ws, { _tag: 'RelayError', message: 'Not authorized for this job.', jobId: frame.jobId })
          return
        }
        if (isTerminalState(job.state)) {
          sendClientFrame(ws, { _tag: 'RelayError', message: 'Job is already completed.', jobId: frame.jobId })
          return
        }
        if (job.trust_tier !== 'trusted') {
          sendClientFrame(ws, { _tag: 'RelayError', message: 'Brokered tools are disabled for untrusted jobs.', jobId: frame.jobId })
          return
        }
        if (attachment.supportsTools !== true || !attachment.socketId || attachment.jobId !== frame.jobId) {
          sendClientFrame(ws, { _tag: 'RelayError', message: 'Client is not bound to the tool channel for this job.', jobId: frame.jobId })
          return
        }
        const alreadyCompleted = this.ctx.storage.sql
          .exec<{ call_id: string }>(
            'SELECT call_id FROM tool_completed_calls WHERE job_id = ? AND call_id = ? LIMIT 1',
            frame.jobId,
            frame.callId,
          )
          .toArray()[0]
        if (alreadyCompleted) {
          sendClientFrame(ws, { _tag: 'RelayAck', jobId: frame.jobId, kind: 'tool_result', callId: frame.callId })
          return
        }
        const pending = this.ctx.storage.sql
          .exec<ToolPendingCallRow>(
            'SELECT job_id, call_id, socket_id, created_at FROM tool_pending_calls WHERE job_id = ? AND call_id = ? LIMIT 1',
            frame.jobId,
            frame.callId,
          )
          .toArray()[0]
        if (!pending || pending.socket_id !== attachment.socketId) {
          sendClientFrame(ws, { _tag: 'RelayError', message: 'No matching pending tool request for this client.', jobId: frame.jobId })
          return
        }
        this.ctx.storage.sql.exec(
          'DELETE FROM tool_pending_calls WHERE job_id = ? AND call_id = ?',
          frame.jobId,
          frame.callId,
        )
        this.ctx.storage.sql.exec(
          'INSERT OR IGNORE INTO tool_completed_calls (job_id, call_id, completed_at) VALUES (?, ?, ?)',
          frame.jobId,
          frame.callId,
          Date.now(),
        )
        if (job.daemon_id !== null)
          this.sendOrBufferDaemonFrame(job.daemon_id, frame.jobId, frame)
        sendClientFrame(ws, { _tag: 'RelayAck', jobId: frame.jobId, kind: 'tool_result', callId: frame.callId })
        return
      }
      case 'ClientVerifyResult': {
        const job = this.getJob(frame.jobId)
        if (!job) {
          sendClientFrame(ws, { _tag: 'RelayError', message: 'Job not found.', jobId: frame.jobId })
          return
        }
        if (!this.attachmentCanAccessJob(attachment, job)) {
          sendClientFrame(ws, { _tag: 'RelayError', message: 'Not authorized for this job.', jobId: frame.jobId })
          return
        }
        if (isTerminalState(job.state)) {
          sendClientFrame(ws, { _tag: 'RelayError', message: 'Job is already completed.', jobId: frame.jobId })
          return
        }

        const existingVerify = this.ctx.storage.sql
          .exec<{ seq: number }>(
            'SELECT seq FROM events WHERE job_id = ? AND json_extract(payload_json, \'$.type\') = \'job.verify_result\' AND json_extract(payload_json, \'$.round\') = ? LIMIT 1',
            frame.jobId,
            frame.round,
          )
          .toArray()[0]
        if (existingVerify) {
          sendClientFrame(ws, { _tag: 'RelayAck', jobId: frame.jobId, kind: 'verify_result', round: frame.round })
          return
        }

        const payload: JobEventPayload = {
          type: 'job.verify_result',
          round: frame.round,
          passed: frame.passed,
          outputTail: frame.outputTail,
          ...(frame.retryable !== undefined ? { retryable: frame.retryable } : {}),
        }
        const event = this.appendJobEvent(job, payload, job.state as JobState, job.daemon_id)
        this.broadcastToClients(frame.jobId, { _tag: 'RelayEvent', event })

        if (job.daemon_id !== null) {
          this.sendOrBufferDaemonFrame(job.daemon_id, frame.jobId, {
            _tag: 'JobVerifyFeedback',
            jobId: frame.jobId,
            round: frame.round,
            passed: frame.passed,
            outputTail: frame.outputTail,
            ...(frame.retryable !== undefined ? { retryable: frame.retryable } : {}),
          })
        }
        sendClientFrame(ws, { _tag: 'RelayAck', jobId: frame.jobId, kind: 'verify_result', round: frame.round })
        return
      }
      case 'ClientCancel': {
        const job = this.getJob(frame.jobId)
        if (!job) {
          sendClientFrame(ws, { _tag: 'RelayError', message: 'Job not found.', jobId: frame.jobId })
          return
        }
        if (!this.attachmentCanAccessJob(attachment, job)) {
          sendClientFrame(ws, { _tag: 'RelayError', message: 'Not authorized for this job.', jobId: frame.jobId })
          return
        }
        await this.cancelJob(frame.jobId, frame.reason)
      }
    }
  }

  private replayJobEventsToClient(ws: WebSocket, job: JobRow, afterSeq: number, toolsBound = false): void {
    const rows = this.ctx.storage.sql
      .exec<EventRow>(
        'SELECT job_id, seq, ts, payload_json FROM events WHERE job_id = ? AND seq > ? ORDER BY seq ASC',
        job.id,
        afterSeq,
      )
      .toArray()

    for (const row of rows) {
      let parsedRaw: unknown
      try {
        parsedRaw = JSON.parse(row.payload_json)
      }
      catch {
        continue
      }
      const parsedPayload = parseJobEventPayload(parsedRaw)
      if (parsedPayload._tag === 'Err')
        continue
      const event: JobEvent = {
        ...parsedPayload.value,
        seq: row.seq,
        ts: row.ts,
        jobId: row.job_id,
      }
      if (!sendClientFrame(ws, { _tag: 'RelayEvent', event }))
        return
    }

    sendClientFrame(ws, {
      _tag: 'RelayReplayDone',
      jobId: job.id,
      lastSeq: job.last_seq,
      state: job.state as JobState,
      ...(toolsBound ? { toolsBound: true } : {}),
    })
  }

  private appendJobEvent(
    job: JobRow,
    payload: JobEventPayload,
    nextState: JobState,
    nextDaemonId: string | null,
  ): JobEvent {
    const seq = job.last_seq + 1
    const ts = Date.now()
    this.ctx.storage.sql.exec(
      'INSERT INTO events (job_id, seq, ts, payload_json) VALUES (?, ?, ?, ?)',
      job.id,
      seq,
      ts,
      JSON.stringify(payload),
    )
    if (isTerminalState(nextState)) {
      this.ctx.storage.sql.exec(
        'UPDATE jobs SET state = ?, daemon_id = ?, last_seq = ?, updated_at = ?, claim_deadline_at = NULL, job_deadline_at = NULL, assignment_token = NULL, assigned_connection_id = NULL WHERE id = ?',
        nextState,
        nextDaemonId,
        seq,
        ts,
        job.id,
      )
    }
    else if (nextState === 'queued') {
      // Preserve absolute `job_deadline_at` across claim retries so dead sockets cannot extend jobs indefinitely,
      // and revoke `assignment_token` immediately so the prior daemon loses snapshot access.
      this.ctx.storage.sql.exec(
        'UPDATE jobs SET state = ?, daemon_id = ?, last_seq = ?, updated_at = ?, claim_deadline_at = NULL, assignment_token = NULL, assigned_connection_id = NULL WHERE id = ?',
        nextState,
        nextDaemonId,
        seq,
        ts,
        job.id,
      )
    }
    else {
      this.ctx.storage.sql.exec(
        'UPDATE jobs SET state = ?, daemon_id = ?, last_seq = ?, updated_at = ? WHERE id = ?',
        nextState,
        nextDaemonId,
        seq,
        ts,
        job.id,
      )
    }
    return {
      ...payload,
      seq,
      ts,
      jobId: job.id,
    }
  }

  private cleanupJobAuxTables(jobId: string): void {
    this.ctx.storage.sql.exec('DELETE FROM tool_channels WHERE job_id = ?', jobId)
    this.ctx.storage.sql.exec('DELETE FROM tool_pending_calls WHERE job_id = ?', jobId)
    this.ctx.storage.sql.exec('DELETE FROM tool_completed_calls WHERE job_id = ?', jobId)
    this.ctx.storage.sql.exec('DELETE FROM daemon_pending_frames WHERE job_id = ?', jobId)
    this.ctx.storage.sql.exec('DELETE FROM client_disconnects WHERE job_id = ?', jobId)
  }

  private stopJob(job: JobRow, status: 'cancelled' | 'failed', reason: string): JobEvent {
    const jobId = job.id
    const event = this.appendJobEvent(
      job,
      { type: 'job.completed', status, message: reason },
      status,
      job.daemon_id,
    )
    this.broadcastToClients(jobId, { _tag: 'RelayEvent', event })

    const fallback = this.fallbackRequests.get(jobId)
    if (fallback) {
      fallback.abort()
    }
    else if (job.daemon_id !== null) {
      const daemon = this.findDaemonSocket(job.daemon_id)
      if (daemon)
        sendDaemonFrame(daemon.socket, { _tag: 'JobCancel', jobId, reason })
    }

    this.cleanupJobAuxTables(jobId)
    this.maybePublishWebhookJobCompletion(jobId, status, reason)
    return event
  }

  /** Asks GitHub again when a machine takes a GitHub App review that waited. An Action asks for its own review. */
  private async stopStaleReview(job: JobRow): Promise<void> {
    if (job.trigger !== 'pr_review' || Date.now() - job.created_at <= LONG_WAIT_MS)
      return
    const review = this.ctx.storage.sql
      .exec<Pick<WebhookJobRow, 'pr_number' | 'head_sha'>>('SELECT pr_number, head_sha FROM webhook_jobs WHERE job_id = ? LIMIT 1', job.id)
      .toArray()[0]
    const appAuth = resolveGitHubAppAuth(this.env)
    if (!appAuth || !review?.pr_number || !review.head_sha)
      return
    const live = await verifyLivePullRequestHead({
      repo: job.repo,
      prNumber: review.pr_number,
      expectedHeadSha: review.head_sha,
      requireOpen: true,
      appAuth,
      ...(this.env.PULLD_GITHUB_API_URL ? { apiUrl: this.env.PULLD_GITHUB_API_URL } : {}),
    })
    // No answer does not stop the review.
    if (live._tag === 'Err' || live.value.matches)
      return
    if (live.value.state === 'closed')
      await this.cancelJob(job.id, 'The pull request is closed.')
    else if (live.value.liveHeadSha)
      await this.cancelJob(job.id, 'The pull request has changed since. Its newest commit needs its own review.')
  }

  private async cancelJob(jobId: string, reason: string): Promise<JobState | null> {
    const job = this.getJob(jobId)
    if (!job)
      return null
    if (isTerminalState(job.state))
      return job.state

    const event = this.stopJob(job, 'cancelled', reason)
    await this.scheduleCleanupAlarm(event.ts + COMPLETED_JOB_TTL_MS)
    const dispatchDeadline = this.dispatchQueuedJobs()
    if (dispatchDeadline !== null)
      await this.scheduleCleanupAlarm(dispatchDeadline)
    return 'cancelled'
  }

  private sendOrBufferDaemonFrame(daemonId: string, jobId: string, frame: RelayToDaemonFrame): void {
    const daemon = this.findDaemonSocket(daemonId)
    if (daemon && sendDaemonFrame(daemon.socket, frame))
      return
    this.ctx.storage.sql.exec(
      'INSERT INTO daemon_pending_frames (daemon_id, job_id, frame_json, created_at) VALUES (?, ?, ?, ?)',
      daemonId,
      jobId,
      JSON.stringify(frame),
      Date.now(),
    )
  }

  private async scheduleClientDisconnectGrace(jobId: string, closingWs: WebSocket): Promise<void> {
    if (this.findJobClientSocket(jobId, closingWs, true))
      return
    const job = this.getJob(jobId)
    if (!job || isTerminalState(job.state))
      return
    const expiresAt = Date.now() + CLIENT_DISCONNECT_GRACE_MS
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO client_disconnects (job_id, expires_at) VALUES (?, ?)',
      jobId,
      expiresAt,
    )
    await this.scheduleCleanupAlarm(expiresAt)
  }

  private async scheduleDaemonDisconnectGrace(daemonId: string, closingWs: WebSocket): Promise<void> {
    if (this.findDaemonSocket(daemonId, closingWs))
      return
    this.ctx.storage.sql.exec('UPDATE daemon_owners SET updated_at = ? WHERE daemon_id = ?', Date.now(), daemonId)
    const runningCount = this.ctx.storage.sql
      .exec<CountRow>('SELECT COUNT(*) AS count FROM jobs WHERE daemon_id = ? AND state = \'running\'', daemonId)
      .toArray()[0]
      ?.count ?? 0
    if (runningCount === 0)
      return
    const expiresAt = Date.now() + DAEMON_DISCONNECT_GRACE_MS
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO daemon_disconnects (daemon_id, expires_at) VALUES (?, ?)',
      daemonId,
      expiresAt,
    )
    await this.scheduleCleanupAlarm(expiresAt)
  }

  private async reconcileReconnectedDaemon(
    ws: WebSocket,
    attachment: AuthenticatedDaemonAttachment,
    activeJobIds?: readonly string[],
    activeJobTokens?: Readonly<Record<string, string>>,
    evictedDuplicate = false,
  ): Promise<void> {
    const daemonId = attachment.daemonId
    const hadDisconnectGrace = this.ctx.storage.sql
      .exec<DaemonDisconnectRow>('SELECT daemon_id, expires_at FROM daemon_disconnects WHERE daemon_id = ? LIMIT 1', daemonId)
      .toArray()
      .length > 0
    this.ctx.storage.sql.exec('DELETE FROM daemon_disconnects WHERE daemon_id = ?', daemonId)

    // When activeJobIds is provided (or a legacy daemon reconnects after a disconnect or duplicate
    // socket eviction without reporting an inventory), fail any running jobs no longer active on this daemon.
    if (activeJobIds !== undefined || hadDisconnectGrace || evictedDuplicate) {
      const liveSet = new Set(activeJobIds ?? [])
      const runningJobs = this.ctx.storage.sql
        .exec<JobRow>('SELECT * FROM jobs WHERE daemon_id = ? AND state = \'running\'', daemonId)
        .toArray()
      const missingReason = activeJobIds === undefined
        ? 'Daemon disconnected.'
        : 'Daemon restarted without active job.'
      let latestTs = 0
      const allowLegacySingleTenantResume = !isMultiTenantMode(this.env)
        && attachment.tenantOwnerId === undefined
        && !evictedDuplicate
        && activeJobTokens === undefined
      for (const previous of runningJobs) {
        const reported = liveSet.has(previous.id)
        if (reported && previous.assigned_connection_id === attachment.connectionId)
          continue
        const providedToken = activeJobTokens?.[previous.id]
        const provedResume = reported && previous.assignment_token !== null
          && typeof providedToken === 'string'
          && await timingSafeTokenEqual(providedToken, previous.assignment_token)
        const job = this.currentAssignment(previous)
        if (!job)
          continue
        if (reported && (provedResume || allowLegacySingleTenantResume)) {
          this.ctx.storage.sql.exec(
            'UPDATE jobs SET assigned_connection_id = ? WHERE id = ?',
            attachment.connectionId,
            job.id,
          )
          continue
        }
        const failReason = liveSet.has(job.id)
          ? 'Daemon failed assignment proof on reconnect.'
          : missingReason
        const event = this.appendJobEvent(
          job,
          { type: 'job.completed', status: 'failed', message: failReason },
          'failed',
          job.daemon_id,
        )
        latestTs = event.ts
        this.broadcastToClients(job.id, { _tag: 'RelayEvent', event })
        if (liveSet.has(job.id)) {
          sendDaemonFrame(ws, {
            _tag: 'JobCancel',
            jobId: job.id,
            reason: failReason,
          })
        }
        this.cleanupJobAuxTables(job.id)
        this.maybePublishWebhookJobCompletion(job.id, 'failed', failReason)
      }
      if (latestTs > 0)
        await this.scheduleCleanupAlarm(latestTs + COMPLETED_JOB_TTL_MS)

      // Notify the daemon to abort any reported active job that became terminal (e.g. cancelled) during disconnect.
      for (const reportedJobId of liveSet) {
        const job = this.getJob(reportedJobId)
        if (job && job.daemon_id === daemonId && isTerminalState(job.state)) {
          sendDaemonFrame(ws, {
            _tag: 'JobCancel',
            jobId: job.id,
            reason: job.state === 'cancelled'
              ? 'Job was cancelled while daemon was disconnected.'
              : 'Job already completed on relay.',
          })
        }
      }
    }

    const pendingRows = this.ctx.storage.sql
      .exec<DaemonPendingFrameRow>(
        'SELECT id, daemon_id, job_id, frame_json, created_at FROM daemon_pending_frames WHERE daemon_id = ? ORDER BY id ASC',
        daemonId,
      )
      .toArray()
    for (const row of pendingRows) {
      const job = this.getJob(row.job_id)
      if (!job || isTerminalState(job.state) || job.daemon_id !== daemonId) {
        this.ctx.storage.sql.exec('DELETE FROM daemon_pending_frames WHERE id = ?', row.id)
        continue
      }
      let parsed: RelayToDaemonFrame | null = null
      try {
        parsed = JSON.parse(row.frame_json) as RelayToDaemonFrame
      }
      catch {
        this.ctx.storage.sql.exec('DELETE FROM daemon_pending_frames WHERE id = ?', row.id)
        continue
      }
      if (!sendDaemonFrame(ws, parsed))
        break
      this.ctx.storage.sql.exec('DELETE FROM daemon_pending_frames WHERE id = ?', row.id)
    }
  }

  private async failJobsForDaemon(daemonId: string, message: string): Promise<void> {
    const runningJobs = this.ctx.storage.sql
      .exec<JobRow>('SELECT * FROM jobs WHERE daemon_id = ? AND state = \'running\'', daemonId)
      .toArray()

    if (runningJobs.length === 0)
      return

    let latestTs = Date.now()
    for (const job of runningJobs) {
      const event = this.appendJobEvent(
        job,
        { type: 'job.completed', status: 'failed', message },
        'failed',
        job.daemon_id,
      )
      latestTs = event.ts
      this.broadcastToClients(job.id, { _tag: 'RelayEvent', event })
      this.cleanupJobAuxTables(job.id)
      this.maybePublishWebhookJobCompletion(job.id, 'failed', message)
    }

    await this.scheduleCleanupAlarm(latestTs + COMPLETED_JOB_TTL_MS)
  }

  private setDaemonBackoff(daemonId: string, untilAt: number): void {
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO daemon_backoffs (daemon_id, until_at) VALUES (?, ?)',
      daemonId,
      untilAt,
    )
  }

  // Job keys share the expiry alarm and storage with lanes but never block another job.
  private setDaemonLaneBackoff(daemonId: string, lane: ExecutionLane | `job:${string}`, untilAt: number): void {
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO daemon_lane_backoffs (daemon_id, lane, until_at) VALUES (?, ?, ?)',
      daemonId,
      lane,
      untilAt,
    )
  }

  private clearDaemonBackoff(daemonId: string): void {
    this.ctx.storage.sql.exec('DELETE FROM daemon_backoffs WHERE daemon_id = ?', daemonId)
    this.ctx.storage.sql.exec('DELETE FROM daemon_lane_backoffs WHERE daemon_id = ?', daemonId)
  }

  private clearDaemonBackoffForLane(daemonId: string, lane: ExecutionLane): void {
    this.ctx.storage.sql.exec('DELETE FROM daemon_backoffs WHERE daemon_id = ?', daemonId)
    this.ctx.storage.sql.exec('DELETE FROM daemon_lane_backoffs WHERE daemon_id = ? AND lane = ?', daemonId, lane)
  }

  private getActiveDaemonBackoffs(now: number): Map<string, number> {
    this.ctx.storage.sql.exec('DELETE FROM daemon_backoffs WHERE until_at <= ?', now)
    const rows = this.ctx.storage.sql
      .exec<DaemonBackoffRow>('SELECT daemon_id, until_at FROM daemon_backoffs WHERE until_at > ?', now)
      .toArray()
    const map = new Map<string, number>()
    for (const row of rows)
      map.set(row.daemon_id, row.until_at)
    return map
  }

  private getActiveDaemonLaneBackoffs(now: number): Map<string, number> {
    this.ctx.storage.sql.exec('DELETE FROM daemon_lane_backoffs WHERE until_at <= ?', now)
    const rows = this.ctx.storage.sql
      .exec<DaemonLaneBackoffRow>('SELECT daemon_id, lane, until_at FROM daemon_lane_backoffs WHERE until_at > ?', now)
      .toArray()
    const map = new Map<string, number>()
    for (const row of rows)
      map.set(`${row.daemon_id}\0${row.lane}`, row.until_at)
    return map
  }

  private getEarliestDaemonBackoff(now: number): number | null {
    this.ctx.storage.sql.exec('DELETE FROM daemon_backoffs WHERE until_at <= ?', now)
    this.ctx.storage.sql.exec('DELETE FROM daemon_lane_backoffs WHERE until_at <= ?', now)
    const daemonMin = this.ctx.storage.sql
      .exec<MinTsRow>('SELECT MIN(until_at) AS min_ts FROM daemon_backoffs WHERE until_at > ?', now)
      .toArray()[0]
      ?.min_ts ?? null
    const laneMin = this.ctx.storage.sql
      .exec<MinTsRow>('SELECT MIN(until_at) AS min_ts FROM daemon_lane_backoffs WHERE until_at > ?', now)
      .toArray()[0]
      ?.min_ts ?? null
    if (daemonMin !== null && laneMin !== null)
      return Math.min(daemonMin, laneMin)
    return daemonMin ?? laneMin
  }

  private resolveJobRowLane(specJson: string): ExecutionLane | null {
    try {
      const parsed: unknown = JSON.parse(specJson)
      const specResult = parseJobSpec(parsed)
      if (specResult._tag === 'Ok')
        return resolveJobLane(specResult.value)
    }
    catch {
      // Unparseable spec falls back to null.
    }
    return null
  }

  private parseJobTimeoutMs(specJson: string): number {
    try {
      const parsed: unknown = JSON.parse(specJson)
      if (isPlainObject(parsed) && isPlainObject(parsed.limits) && isPositiveInt(parsed.limits.timeoutSec))
        return parsed.limits.timeoutSec * 1000
    }
    catch {
      // Fallback to default 5m timeout when stored spec cannot be parsed.
    }
    return 300_000
  }

  private scheduleBackgroundWork(work: Promise<unknown>): void {
    const safeWork = work.catch(() => {
      // Background work handles domain failures internally; prevent unhandled rejections.
    })
    if (typeof this.ctx?.waitUntil === 'function')
      this.ctx.waitUntil(safeWork)
  }

  private startFallbackExecution(spec: JobSpec, config: FallbackConfig): boolean {
    // Atomically claim the job ONLY if still queued and unassigned so a daemon claiming
    // during an async quota DO await is never replaced by fallback.
    const claimed = this.ctx.storage.sql
      .exec<{ id: string }>(
        `UPDATE jobs
         SET state = 'running', daemon_id = 'relay-fallback', claim_deadline_at = NULL
         WHERE id = ? AND state = 'queued' AND daemon_id IS NULL
         RETURNING id`,
        spec.id,
      )
      .toArray()
    if (claimed.length !== 1)
      return false

    const job = this.getJob(spec.id)
    if (!job)
      return false

    const claimEvent = this.appendJobEvent(
      job,
      {
        type: 'job.claimed',
        daemonId: 'relay-fallback',
        backend: config.provider === 'anthropic' ? 'claude' : 'codex',
        model: config.model,
        checksEarlier: true,
        asksEarlier: true,
      },
      'running',
      'relay-fallback',
    )
    this.broadcastToClients(spec.id, { _tag: 'RelayEvent', event: claimEvent })

    const run = async (): Promise<void> => {
      const controller = new AbortController()
      this.fallbackRequests.set(spec.id, controller)
      const result = await executeFallbackJob({ spec, config, signal: controller.signal })
        .finally(() => this.fallbackRequests.delete(spec.id))
      const liveJob = this.getJob(spec.id)
      if (!liveJob || isTerminalState(liveJob.state))
        return

      if (result._tag === 'Err') {
        const failEvent = this.appendJobEvent(
          liveJob,
          { type: 'job.completed', status: 'failed', message: result.error.message },
          'failed',
          'relay-fallback',
        )
        this.broadcastToClients(spec.id, { _tag: 'RelayEvent', event: failEvent })
        this.cleanupJobAuxTables(spec.id)
        this.maybePublishWebhookJobCompletion(spec.id, 'failed', result.error.message)
        await this.scheduleCleanupAlarm(failEvent.ts + COMPLETED_JOB_TTL_MS)
        return
      }

      let currentRow = liveJob
      for (const proposal of result.value.proposals) {
        const proposalEvent = this.appendJobEvent(
          currentRow,
          { type: 'job.proposal', round: 1, proposal },
          'running',
          'relay-fallback',
        )
        this.broadcastToClients(spec.id, { _tag: 'RelayEvent', event: proposalEvent })
        currentRow = this.getJob(spec.id) ?? { ...currentRow, last_seq: proposalEvent.seq }
      }

      const completedPayload: JobEventPayload = {
        type: 'job.completed',
        status: 'succeeded',
        message: `Completed via Worker sleep fallback (${result.value.provider}/${result.value.model}).`,
        ...(result.value.usage !== undefined ? { usage: result.value.usage } : {}),
        ruleFiles: result.value.ruleFiles,
      }
      const doneEvent = this.appendJobEvent(currentRow, completedPayload, 'succeeded', 'relay-fallback')
      this.broadcastToClients(spec.id, { _tag: 'RelayEvent', event: doneEvent })
      this.cleanupJobAuxTables(spec.id)
      this.maybePublishWebhookJobCompletion(spec.id, 'succeeded', completedPayload.message)
      await this.scheduleCleanupAlarm(doneEvent.ts + COMPLETED_JOB_TTL_MS)
    }

    this.scheduleBackgroundWork(run())
    return true
  }

  private isAutoMergePausedForRepo(repo: string): boolean {
    const row = this.ctx.storage.sql
      .exec<CircuitBreakerRow>(
        'SELECT repo, status_tag, recommended_action, reasons_json, updated_at FROM repo_circuit_breaker WHERE LOWER(repo) = ? LIMIT 1',
        repo.trim().toLowerCase(),
      )
      .toArray()[0]
    return row !== undefined && row.status_tag === 'Tripped' && row.recommended_action === 'pause_auto_merge'
  }

  private recordMergedPrWebhookOutcome(input: {
    repo: string
    prNumber: number
    title: string
    body: string
    headSha: string
    mergedAt: string
    autoMerged: boolean
  }): { statusTag: string, recommendedAction: string, isRevert: boolean, trippedOnRevert: boolean } {
    const repoLower = input.repo.trim().toLowerCase()
    const rows = this.ctx.storage.sql
      .exec<{ pr_number: number, record_json: string, breaker_counted: number }>(
        'SELECT pr_number, record_json, breaker_counted FROM repo_outcomes WHERE LOWER(repo) = ? ORDER BY merged_at ASC',
        repoLower,
      )
      .toArray()
    const existing: OutcomeRecord[] = []
    const priorByPr = new Map<number, { record: OutcomeRecord, counted: boolean }>()
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.record_json) as OutcomeRecord
        if (parsed && typeof parsed.prNumber === 'number') {
          existing.push(parsed)
          priorByPr.set(parsed.prNumber, {
            record: parsed,
            counted: row.breaker_counted !== 0,
          })
        }
      }
      catch {
        // Ignore malformed outcome row.
      }
    }

    const isRedelivery = priorByPr.has(input.prNumber)
    const applied = applyMergedPrOutcome(existing, input)
    const countedRecords: OutcomeRecord[] = []
    let anyNewlyLinkedRevert = false
    for (const record of applied.records) {
      const prior = priorByPr.get(record.prNumber)
      const newlyLinkedRevert = prior !== undefined
        && (prior.record.outcome !== record.outcome || prior.record.linkedIncidentRef !== record.linkedIncidentRef)
      if (newlyLinkedRevert)
        anyNewlyLinkedRevert = true
      const isNewPr = prior === undefined && record.prNumber === input.prNumber
      const counted = isNewPr || prior?.counted === true || newlyLinkedRevert
      if (counted)
        countedRecords.push(record)
      this.ctx.storage.sql.exec(
        'INSERT OR REPLACE INTO repo_outcomes (repo, pr_number, record_json, merged_at, breaker_counted) VALUES (?, ?, ?, ?, ?)',
        repoLower,
        record.prNumber,
        JSON.stringify(record),
        record.mergedAt,
        counted ? 1 : 0,
      )
    }

    // Redelivered webhooks for an already-recorded PR must remain idempotent and never undo a breaker reset.
    if (isRedelivery && !anyNewlyLinkedRevert) {
      const currentBreaker = this.ctx.storage.sql
        .exec<CircuitBreakerRow>(
          'SELECT repo, status_tag, recommended_action, reasons_json, updated_at FROM repo_circuit_breaker WHERE LOWER(repo) = ? LIMIT 1',
          repoLower,
        )
        .toArray()[0]
      return {
        statusTag: currentBreaker?.status_tag ?? 'Ok',
        recommendedAction: currentBreaker?.recommended_action ?? 'keep',
        isRevert: applied.isRevert,
        trippedOnRevert: false,
      }
    }

    let effectiveStatus = evaluateOutcomeCircuitBreaker(countedRecords)
    if (applied.trippedOnRevert) {
      const revertReason = applied.status.reasons[0]
      const reasons = revertReason && !effectiveStatus.reasons.includes(revertReason)
        ? [revertReason, ...effectiveStatus.reasons]
        : effectiveStatus.reasons
      effectiveStatus = {
        ...effectiveStatus,
        _tag: 'Tripped',
        recommendedAction: 'pause_auto_merge',
        reasons,
      }
    }

    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO repo_circuit_breaker (repo, status_tag, recommended_action, reasons_json, updated_at) VALUES (?, ?, ?, ?, ?)',
      repoLower,
      effectiveStatus._tag,
      effectiveStatus.recommendedAction,
      JSON.stringify(effectiveStatus.reasons),
      Date.now(),
    )
    return {
      statusTag: effectiveStatus._tag,
      recommendedAction: effectiveStatus.recommendedAction,
      isRevert: applied.isRevert,
      trippedOnRevert: applied.trippedOnRevert,
    }
  }

  private maybePublishWebhookJobCompletion(
    jobId: string,
    status: 'succeeded' | 'failed' | 'cancelled',
    message?: string,
  ): void {
    const row = this.ctx.storage.sql
      .exec<WebhookJobRow>(
        'SELECT * FROM webhook_jobs WHERE job_id = ? AND published = 0 AND publish_state = \'pending\' LIMIT 1',
        jobId,
      )
      .toArray()[0]
    if (!row)
      return

    const now = Date.now()
    const attempt = row.publish_attempts + 1
    this.ctx.storage.sql.exec(
      `UPDATE webhook_jobs
       SET publish_state = 'publishing',
           publish_attempts = ?,
           next_publish_at = ?,
           job_status = ?,
           job_message = ?
       WHERE job_id = ?`,
      attempt,
      now + 60_000,
      status,
      message ?? null,
      jobId,
    )

    this.scheduleBackgroundWork(
      this.executeWebhookPublication(row, status, message, attempt),
    )
  }

  private runSerializedPrPublication(
    prKey: string | null,
    task: () => Promise<void>,
  ): Promise<void> {
    if (!prKey)
      return task()
    const prior = this.prPublishChains.get(prKey) ?? Promise.resolve()
    const next = prior
      .catch(() => {
        // Prior publication failure must not block subsequent publications for this PR.
      })
      .then(task)
    const tracked = next.finally(() => {
      if (this.prPublishChains.get(prKey) === tracked)
        this.prPublishChains.delete(prKey)
    })
    this.prPublishChains.set(prKey, tracked)
    return tracked
  }

  private async executeWebhookPublication(
    row: WebhookJobRow,
    status: 'succeeded' | 'failed' | 'cancelled',
    message: string | undefined,
    attempt: number,
  ): Promise<void> {
    const prKey = row.pr_number !== null ? `${row.repo.toLowerCase()}#${row.pr_number}` : null
    await this.runSerializedPrPublication(prKey, async () => {
      await this.executeWebhookPublicationSerialized(row, status, message, attempt)
    })
  }

  private async executeWebhookPublicationSerialized(
    initialRow: WebhookJobRow,
    status: 'succeeded' | 'failed' | 'cancelled',
    message: string | undefined,
    attempt: number,
  ): Promise<void> {
    const row = this.ctx.storage.sql
      .exec<WebhookJobRow>('SELECT * FROM webhook_jobs WHERE job_id = ? LIMIT 1', initialRow.job_id)
      .toArray()[0]
    if (!row || row.published === 1 || row.publish_state === 'superseded')
      return

    const maxAttempts = 3
    const appAuth = resolveGitHubAppAuth(this.env)
    if (!appAuth) {
      this.ctx.storage.sql.exec(
        'UPDATE webhook_jobs SET published = 0, publish_state = \'failed\', next_publish_at = NULL WHERE job_id = ?',
        row.job_id,
      )
      return
    }

    // Superseded-job guard: only PR review jobs supersede earlier PR review jobs on the same PR.
    if (row.pr_number !== null && row.job_trigger === 'pr_review') {
      const latestForPr = this.ctx.storage.sql
        .exec<{ job_id: string }>(
          `SELECT job_id FROM webhook_jobs
           WHERE LOWER(repo) = ? AND pr_number = ? AND job_trigger = 'pr_review'
           ORDER BY delivery_seq DESC, created_at DESC, rowid DESC
           LIMIT 1`,
          row.repo.toLowerCase(),
          row.pr_number,
        )
        .toArray()[0]
      if (latestForPr && latestForPr.job_id !== row.job_id) {
        this.ctx.storage.sql.exec(
          'UPDATE webhook_jobs SET published = 0, publish_state = \'superseded\', next_publish_at = NULL WHERE job_id = ?',
          row.job_id,
        )
        if (row.check_run_id !== null) {
          await completeReviewCheckRun({
            repo: row.repo,
            checkRunId: row.check_run_id,
            conclusion: 'cancelled',
            title: '⚪ Review superseded',
            summary: `Superseded by newer review job ${latestForPr.job_id}.`,
            appAuth,
            ...(this.env.PULLD_GITHUB_API_URL ? { apiUrl: this.env.PULLD_GITHUB_API_URL } : {}),
          }).catch(() => {
            // Best-effort check run cancellation for superseded job.
          })
        }
        return
      }
    }

    const eventRows = this.ctx.storage.sql
      .exec<EventRow>('SELECT job_id, seq, ts, payload_json FROM events WHERE job_id = ? ORDER BY seq ASC', row.job_id)
      .toArray()
    const proposalsByRound = new Map<number, SafeOutputProposal[]>()
    let latestRound = 0
    let checksEarlier = false
    // Only the program that wrote the prompt knows which rules it held.
    let ruleFiles: string[] | undefined
    for (const eventRow of eventRows) {
      let raw: unknown
      try {
        raw = JSON.parse(eventRow.payload_json)
      }
      catch {
        continue
      }
      const parsed = parseJobEventPayload(raw)
      if (parsed._tag === 'Ok' && parsed.value.type === 'job.claimed')
        checksEarlier = parsed.value.asksEarlier === true
      if (parsed._tag === 'Ok' && parsed.value.type === 'job.completed')
        ruleFiles = parsed.value.ruleFiles
      if (parsed._tag === 'Ok' && parsed.value.type === 'job.proposal') {
        const list = proposalsByRound.get(parsed.value.round) ?? []
        list.push(parsed.value.proposal)
        proposalsByRound.set(parsed.value.round, list)
        if (parsed.value.round > latestRound)
          latestRound = parsed.value.round
      }
    }
    const proposals = latestRound > 0 ? (proposalsByRound.get(latestRound) ?? []) : []

    let allowedOutputs: SafeOutputType[] = ['post_review', 'comment']
    try {
      const parsedOutputs: unknown = JSON.parse(row.allowed_outputs_json)
      if (Array.isArray(parsedOutputs))
        allowedOutputs = parsedOutputs.filter((item): item is SafeOutputType => typeof item === 'string')
    }
    catch {
      // Fallback to read-only safe outputs.
    }

    let nestedPolicies: Record<string, string> | undefined
    if (row.nested_policies_json) {
      try {
        const parsedNested: unknown = JSON.parse(row.nested_policies_json)
        if (isPlainObject(parsedNested)) {
          const valid: Record<string, string> = {}
          for (const [k, v] of Object.entries(parsedNested)) {
            if (typeof v === 'string')
              valid[k] = v
          }
          if (Object.keys(valid).length > 0)
            nestedPolicies = valid
        }
      }
      catch {
        // Ignore malformed nested_policies_json.
      }
    }

    let changedFiles: PullRequestFile[] | undefined
    if (row.changed_files_json) {
      try {
        const parsedFiles: unknown = JSON.parse(row.changed_files_json)
        if (Array.isArray(parsedFiles))
          changedFiles = parsedFiles as PullRequestFile[]
      }
      catch {
        // Ignore malformed changed_files_json.
      }
    }

    const job = this.ctx.storage.sql
      .exec<{ size: number | null, comment_id: number | null }>('SELECT length(json_extract(spec_json, \'$.metadata.prDiff\')) AS size, json_extract(spec_json, \'$.metadata.commentId\') AS comment_id FROM jobs WHERE id = ?', row.job_id)
      .toArray()[0]
    const record: WebhookJobRecord = {
      ...(ruleFiles ? { ruleFiles } : {}),
      jobId: row.job_id,
      repo: row.repo,
      ...(row.pr_number !== null ? { prNumber: row.pr_number } : {}),
      ...(row.issue_number !== null ? { issueNumber: row.issue_number } : {}),
      ...(row.head_sha !== null ? { headSha: row.head_sha } : {}),
      ...(row.base_ref !== null ? { baseRef: row.base_ref } : {}),
      ...(row.base_sha !== null ? { baseSha: row.base_sha } : {}),
      ...(row.trusted_policy_yaml !== null ? { trustedPolicyYaml: row.trusted_policy_yaml } : {}),
      ...(nestedPolicies !== undefined ? { nestedPolicies } : {}),
      ...(changedFiles !== undefined ? { changedFiles } : {}),
      compareComplete: row.compare_complete !== 0,
      isLargeChange: (job?.size ?? 0) > LARGE_DIFF_CHARS,
      policyCoverageComplete: row.policy_coverage_complete !== 0,
      ...(row.check_run_id !== null ? { checkRunId: row.check_run_id } : {}),
      ...(row.job_trigger === 'review_comment' && job?.comment_id ? { replyTo: { commentId: job.comment_id, isTrusted: row.is_fork !== 1 } } : {}),
      isFork: row.is_fork === 1,
      allowedOutputs,
    }
    const autoMergePaused = this.isAutoMergePausedForRepo(row.repo)

    let failedReason: string | undefined
    let review: TaskFailure['review']
    let retryable = false
    try {
      const pubRes = await publishWebhookJobOutputs({
        record,
        proposals,
        checksEarlier,
        status,
        ...(message !== undefined ? { message } : {}),
        appAuth,
        autoMergePaused,
        ...(this.env.PULLD_LICENSE_KEY ? { licenseKey: this.env.PULLD_LICENSE_KEY } : {}),
        ...(this.env.PULLD_LICENSE_PUBLIC_KEY ? { licensePublicKeyPem: this.env.PULLD_LICENSE_PUBLIC_KEY } : {}),
        ...(this.env.PULLD_GITHUB_API_URL ? { apiUrl: this.env.PULLD_GITHUB_API_URL } : {}),
      })
      if (pubRes._tag === 'Ok') {
        this.ctx.storage.sql.exec(
          'UPDATE webhook_jobs SET published = 1, publish_state = \'published\', next_publish_at = NULL WHERE job_id = ?',
          row.job_id,
        )
        // The warning can name a person, and a shared relay serves many people.
        if (pubRes.value.some(item => item.type === 'reply_review_comment' && item.warning))
          console.warn(`[pulld] Job ${row.job_id}: the reply is out, but its thread or the comment was not updated.`)
        return
      }
      failedReason = pubRes.error.message
      review = pubRes.error.review
      retryable = pubRes.error._tag !== 'Configuration' && pubRes.error._tag !== 'Authorization'
    }
    catch (error: unknown) {
      failedReason = error instanceof Error ? error.message : String(error)
      retryable = true
    }

    if (retryable && attempt < maxAttempts) {
      const backoffMs = 5_000 * (3 ** Math.max(0, attempt - 1))
      const retryAt = Date.now() + backoffMs
      this.ctx.storage.sql.exec(
        'UPDATE webhook_jobs SET published = 0, publish_state = \'pending\', next_publish_at = ? WHERE job_id = ?',
        retryAt,
        row.job_id,
      )
      await this.scheduleCleanupAlarm(retryAt)
      return
    }

    this.ctx.storage.sql.exec(
      'UPDATE webhook_jobs SET published = 0, publish_state = \'failed\', next_publish_at = NULL WHERE job_id = ?',
      row.job_id,
    )
    // The check has the result already when our comment is out and only something beside it failed.
    if (row.check_run_id !== null && !review?.output) {
      await completeReviewCheckRun({
        repo: row.repo,
        checkRunId: row.check_run_id,
        conclusion: 'failure',
        title: review ? 'Please read this review below.' : '🔴 Review publish failed',
        ...(review ? { text: review.body } : {}),
        summary: `Could not publish review outputs after ${attempt} attempt(s). Re-run the check run to retry. (${failedReason ?? 'unknown error'})`,
        appAuth,
        ...(this.env.PULLD_GITHUB_API_URL ? { apiUrl: this.env.PULLD_GITHUB_API_URL } : {}),
      }).catch(() => {
        // Best-effort check run finalization on terminal publish failure.
      })
    }
  }

  private async handleLicenseWebhook(request: Request): Promise<Response> {
    return handleLicenseWebhook({
      request,
      env: this.env,
      dedup: {
        deliveredTier: (dedupKey) => {
          const rows = this.ctx.storage.sql
            .exec<Pick<LicenseDeliveryRecord, 'tier'>>('SELECT tier FROM license_deliveries WHERE dedup_key = ? LIMIT 1', dedupKey)
            .toArray()
          return rows[0]?.tier
        },
        reserve: async (dedupKey, channel, nowSec) => {
          const sql = this.ctx.storage.sql
          // Only the HTTPS receiver supports idempotent requests.
          const inserted = sql.exec(
            `INSERT INTO license_delivery_attempts (dedup_key, channel, started_at) VALUES (?, ?, ?)
             ON CONFLICT(dedup_key) DO UPDATE SET channel = excluded.channel
             WHERE channel = 'Webhook' AND excluded.channel = 'Webhook'
             RETURNING dedup_key`,
            dedupKey,
            channel,
            nowSec,
          ).toArray()
          if (!inserted.length)
            return false
          await this.scheduleCleanupAlarm(nowSec * 1000 + ORDER_TTL_MS)
          if (channel === 'Email')
            await this.ctx.storage.sync()
          return true
        },
        release: (dedupKey) => {
          this.ctx.storage.sql.exec('DELETE FROM license_delivery_attempts WHERE dedup_key = ?', dedupKey)
        },
        markDelivered: (record) => {
          this.ctx.storage.sql.exec(
            'INSERT OR IGNORE INTO license_deliveries (dedup_key, provider, order_id, tier, delivered_at) VALUES (?, ?, ?, ?, ?)',
            record.dedupKey,
            record.provider,
            record.orderId,
            record.tier,
            record.deliveredAt,
          )
          this.ctx.storage.sql.exec('DELETE FROM license_delivery_attempts WHERE dedup_key = ?', record.dedupKey)
        },
      },
    })
  }

  private async handleWebhook(request: Request): Promise<Response> {
    const webhookSecret = this.env.PULLD_WEBHOOK_SECRET?.trim()
    if (!webhookSecret)
      return errorResponse(503, 'configuration_error', 'GitHub webhook secret is not configured.')

    const eventName = request.headers.get('x-github-event')?.trim()
    const deliveryId = request.headers.get('x-github-delivery')?.trim()
    const signatureHeader = request.headers.get('x-hub-signature-256')
    if (!eventName || !deliveryId)
      return errorResponse(400, 'invalid_request_error', 'Missing X-GitHub-Event or X-GitHub-Delivery header.')

    const bodyResult = await readBoundedBytes(request, MAX_JSON_BODY_BYTES)
    if (bodyResult._tag === 'Err') {
      if (bodyResult.error._tag === 'PayloadTooLarge')
        return errorResponse(413, 'payload_too_large', 'Webhook payload exceeds 2 MiB limit.')
      return errorResponse(400, 'invalid_request_error', bodyResult.error.message)
    }

    const sigValid = await verifyGitHubWebhookSignature({
      payload: bodyResult.value,
      signatureHeader,
      secret: webhookSecret,
    })
    if (!sigValid)
      return errorResponse(401, 'authentication_error', 'Invalid X-Hub-Signature-256 signature.')

    const now = Date.now()
    this.ctx.storage.sql.exec('DELETE FROM webhook_deliveries WHERE expires_at <= ?', now)
    const existingDelivery = this.ctx.storage.sql
      .exec<{ delivery_id: string, state: string, received_at: number }>(
        'SELECT delivery_id, state, received_at FROM webhook_deliveries WHERE delivery_id = ? LIMIT 1',
        deliveryId,
      )
      .toArray()[0]
    if (existingDelivery) {
      const isProcessed = existingDelivery.state === 'processed'
      const isQueuedRetry = existingDelivery.state === 'pending'
      const isInFlight = (existingDelivery.state === 'processing' || existingDelivery.state === 'received')
        && (now - existingDelivery.received_at) < 30_000
      if (isProcessed || isQueuedRetry || isInFlight)
        return jsonResponse({ ok: true, duplicate: true, deliveryId }, 200)
    }

    let parsedPayload: unknown
    try {
      parsedPayload = JSON.parse(textDecoder.decode(bodyResult.value))
    }
    catch {
      return errorResponse(400, 'invalid_request_error', 'Webhook body must be valid JSON.')
    }

    const classified = classifyWebhookEvent({
      eventName,
      payload: parsedPayload,
      ...(this.env.PULLD_BOT_HANDLE ? { botHandle: this.env.PULLD_BOT_HANDLE } : {}),
    })

    const repoName = classified._tag !== 'Ignore' ? classified.repo : null
    const deliveryExpiresAt = now + WEBHOOK_DELIVERY_TTL_MS

    if (classified._tag === 'Ignore') {
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO webhook_deliveries (delivery_id, event_name, repo, state, payload_json, origin, pool, attempts, next_retry_at, received_at, expires_at)
         VALUES (?, ?, ?, 'processed', NULL, NULL, NULL, 1, NULL, ?, ?)`,
        deliveryId,
        eventName,
        repoName,
        now,
        deliveryExpiresAt,
      )
      await this.scheduleCleanupAlarm(deliveryExpiresAt)
      return jsonResponse({ ok: true, ignored: true, deliveryId, reason: classified.reason }, 200)
    }

    if (classified._tag === 'MergedPr') {
      const breaker = this.recordMergedPrWebhookOutcome({
        repo: classified.repo,
        prNumber: classified.prNumber,
        title: classified.title,
        body: classified.body,
        headSha: classified.headSha,
        mergedAt: classified.mergedAt,
        autoMerged: classified.autoMerged,
      })
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO webhook_deliveries (delivery_id, event_name, repo, state, payload_json, origin, pool, attempts, next_retry_at, received_at, expires_at)
         VALUES (?, ?, ?, 'processed', NULL, NULL, NULL, 1, NULL, ?, ?)`,
        deliveryId,
        eventName,
        repoName,
        now,
        deliveryExpiresAt,
      )
      await this.scheduleCleanupAlarm(deliveryExpiresAt)
      return jsonResponse({
        ok: true,
        accepted: true,
        deliveryId,
        action: 'merged_pr_recorded',
        circuitBreaker: breaker.statusTag,
        recommendedAction: breaker.recommendedAction,
        isRevert: breaker.isRevert,
      }, 202)
    }

    const appAuth = resolveGitHubAppAuth(this.env)
    if (!appAuth)
      return errorResponse(503, 'configuration_error', 'GitHub App credentials (PULLD_APP_ID and PULLD_APP_PRIVATE_KEY) are not configured.')

    // Only the boxes that dismiss a remark do something here.
    if (classified._tag === 'InteractiveControl' && classified.plane !== 'plane2' && !classified.actions.some(({ kind }) => kind === 'dismiss' || kind === 'remember')) {
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO webhook_deliveries (delivery_id, event_name, repo, state, payload_json, origin, pool, attempts, next_retry_at, received_at, expires_at)
         VALUES (?, ?, ?, 'processed', NULL, NULL, NULL, 1, NULL, ?, ?)`,
        deliveryId,
        eventName,
        repoName,
        now,
        deliveryExpiresAt,
      )
      await this.scheduleCleanupAlarm(deliveryExpiresAt)
      return jsonResponse({ ok: true, accepted: true, deliveryId, action: 'interactive_control_noop' }, 202)
    }

    const url = new URL(request.url)
    const internalPool = request.headers.get(INTERNAL_TENANT_POOL_HEADER)?.trim() || null
    const poolResult = parsePoolName(internalPool ?? request.headers.get('x-pulld-pool') ?? url.searchParams.get('pool'))
    const pool = poolResult._tag === 'Ok' ? poolResult.value : DEFAULT_POOL_NAME
    const internalOwnerId = request.headers.get(INTERNAL_TENANT_OWNER_HEADER)?.trim() || null
    this.recordDoIdentity(internalOwnerId, pool)
    const payloadText = textDecoder.decode(bodyResult.value)

    const maxDelivSeq = this.ctx.storage.sql
      .exec<{ max_seq: number | null }>('SELECT MAX(delivery_seq) AS max_seq FROM webhook_deliveries')
      .toArray()[0]
      ?.max_seq ?? 0
    const maxJobSeq = this.ctx.storage.sql
      .exec<{ max_seq: number | null }>('SELECT MAX(delivery_seq) AS max_seq FROM webhook_jobs')
      .toArray()[0]
      ?.max_seq ?? 0
    const deliverySeq = Math.max(maxDelivSeq, maxJobSeq) + 1

    // Persist accepted delivery work BEFORE returning 202 so DO alarm() can retry transient failures.
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO webhook_deliveries (delivery_id, event_name, repo, state, payload_json, origin, pool, attempts, next_retry_at, delivery_seq, received_at, expires_at)
       VALUES (?, ?, ?, 'processing', ?, ?, ?, 1, ?, ?, ?, ?)`,
      deliveryId,
      eventName,
      repoName,
      payloadText,
      url.origin,
      pool,
      now + 60_000,
      deliverySeq,
      now,
      deliveryExpiresAt,
    )
    await this.scheduleCleanupAlarm(Math.min(now + 60_000, deliveryExpiresAt))

    const action = classified._tag === 'CheckSuiteCompleted'
      ? 'check_suite_status'
      : ((classified._tag === 'CommentCommand' || classified._tag === 'InteractiveControl' || classified._tag === 'TriageIssue') && classified.plane === 'plane2')
          ? 'plane2_dispatch'
          : 'plane1_enqueued'

    this.scheduleBackgroundWork(
      this.processAcceptedWebhookDelivery({
        deliveryId,
        eventName,
        parsedPayload,
        origin: url.origin,
        pool,
        deliverySeq,
        attempt: 1,
      }),
    )
    return jsonResponse({ ok: true, accepted: true, deliveryId, action }, 202)
  }

  private async processAcceptedWebhookDelivery(options: {
    deliveryId: string
    eventName: string
    parsedPayload: unknown
    origin: string
    pool: string
    deliverySeq: number
    attempt: number
  }): Promise<void> {
    const maxAttempts = 3
    // Many people can share one relay, so the log names no repository and no person. The stored reason does.
    const log = (line: string): void => console.warn(`[pulld] Delivery ${options.deliveryId}: ${line}`)
    const markProcessed = (reason: string | null = null): void => {
      this.ctx.storage.sql.exec(
        'UPDATE webhook_deliveries SET state = \'processed\', payload_json = NULL, next_retry_at = NULL, reason = ? WHERE delivery_id = ?',
        reason,
        options.deliveryId,
      )
    }
    const markFailure = async (retryable: boolean, reason: string | null = null): Promise<void> => {
      if (retryable && options.attempt < maxAttempts) {
        const backoffMs = 5_000 * (3 ** Math.max(0, options.attempt - 1))
        const retryAt = Date.now() + backoffMs
        this.ctx.storage.sql.exec(
          'UPDATE webhook_deliveries SET state = \'pending\', next_retry_at = ? WHERE delivery_id = ?',
          retryAt,
          options.deliveryId,
        )
        await this.scheduleCleanupAlarm(retryAt)
        return
      }
      this.ctx.storage.sql.exec(
        'UPDATE webhook_deliveries SET state = \'failed\', payload_json = NULL, next_retry_at = NULL, reason = ? WHERE delivery_id = ?',
        reason,
        options.deliveryId,
      )
      log(`failed after ${options.attempt} ${options.attempt === 1 ? 'try' : 'tries'}.`)
    }

    const appAuth = resolveGitHubAppAuth(this.env)
    if (!appAuth) {
      await markFailure(false)
      return
    }

    const classified = classifyWebhookEvent({
      eventName: options.eventName,
      payload: options.parsedPayload,
      ...(this.env.PULLD_BOT_HANDLE ? { botHandle: this.env.PULLD_BOT_HANDLE } : {}),
    })
    if (classified._tag === 'Ignore' || classified._tag === 'MergedPr') {
      markProcessed()
      return
    }

    try {
      if (classified._tag === 'CheckSuiteCompleted') {
        const res = await handleCheckSuiteCompletedWebhook({
          event: classified,
          appAuth,
          ...(this.env.PULLD_GITHUB_API_URL ? { apiUrl: this.env.PULLD_GITHUB_API_URL } : {}),
        })
        if (res._tag === 'Ok')
          markProcessed()
        else
          await markFailure(res.error._tag !== 'Configuration' && res.error._tag !== 'Authorization')
        return
      }

      if (
        (classified._tag === 'CommentCommand' || classified._tag === 'InteractiveControl' || classified._tag === 'TriageIssue')
        && classified.plane === 'plane2'
      ) {
        const payloadRepo = isPlainObject(options.parsedPayload) && isPlainObject(options.parsedPayload.repository)
          ? options.parsedPayload.repository
          : null
        const defaultBranch = typeof payloadRepo?.default_branch === 'string' && payloadRepo.default_branch.trim()
          ? payloadRepo.default_branch.trim()
          : 'main'
        const res = await dispatchPlane2Workflow({
          event: classified,
          deliveryId: options.deliveryId,
          appAuth,
          defaultBranch,
          ...(this.env.PULLD_EXEC_WORKFLOW_FILE ? { workflowFile: this.env.PULLD_EXEC_WORKFLOW_FILE } : {}),
          ...(this.env.PULLD_GITHUB_API_URL ? { apiUrl: this.env.PULLD_GITHUB_API_URL } : {}),
        })
        if (res._tag === 'Ok')
          markProcessed()
        else
          await markFailure(res.error._tag !== 'Configuration' && res.error._tag !== 'Authorization')
        return
      }

      if (classified._tag === 'InteractiveControl') {
        const res = await answerBoxWebhook({ event: classified, appAuth, ...(this.env.PULLD_GITHUB_API_URL ? { apiUrl: this.env.PULLD_GITHUB_API_URL } : {}) })
        if (res._tag === 'Ok')
          markProcessed()
        else
          await markFailure(res.error._tag !== 'Configuration' && res.error._tag !== 'Authorization', res.error.message)
        return
      }

      const normalizedEventName = options.eventName.trim().toLowerCase()
      const isRevisionDrivenReview = classified._tag === 'ReviewPr' && normalizedEventName === 'pull_request'

      if (classified._tag === 'ReviewPr') {
        // Short-circuit BEFORE preparation if a newer webhook delivery has already recorded a review for this PR.
        const newerReview = this.ctx.storage.sql
          .exec<{ job_id: string }>(
            `SELECT job_id FROM webhook_jobs
             WHERE LOWER(repo) = ? AND pr_number = ? AND job_trigger = 'pr_review' AND delivery_seq > ?
             LIMIT 1`,
            classified.repo.toLowerCase(),
            classified.prNumber,
            options.deliverySeq,
          )
          .toArray()[0]
        if (newerReview) {
          markProcessed()
          return
        }
      }

      const autoMergePaused = this.isAutoMergePausedForRepo(classified.repo)
      const prepared = await preparePlane1WebhookJob({
        event: classified,
        deliveryId: options.deliveryId,
        origin: options.origin,
        pool: options.pool,
        appAuth,
        autoMergePaused,
        ...(classified._tag === 'ReviewPr' ? { requirePayloadHeadMatch: true } : {}),
        ...(this.env.PULLD_LICENSE_KEY ? { licenseKey: this.env.PULLD_LICENSE_KEY } : {}),
        ...(this.env.PULLD_LICENSE_PUBLIC_KEY ? { licensePublicKeyPem: this.env.PULLD_LICENSE_PUBLIC_KEY } : {}),
        ...(this.env.PULLD_GITHUB_API_URL ? { apiUrl: this.env.PULLD_GITHUB_API_URL } : {}),
      })
      if (prepared._tag === 'Err') {
        await markFailure(prepared.error._tag !== 'Configuration' && prepared.error._tag !== 'Authorization', prepared.error.message)
        return
      }
      const preparedValue = prepared.value
      if ('_tag' in preparedValue) {
        if (preparedValue._tag === 'OutsideAuthor')
          log('started nothing, because it comes from outside the repository.')
        markProcessed('reason' in preparedValue ? preparedValue.reason : null)
        // A review of an older commit would only cost, because nobody sees its result.
        const older = (preparedValue._tag === 'SkippedByAuthor' || preparedValue._tag === 'OnlyDocs') && classified._tag === 'ReviewPr'
          ? this.ctx.storage.sql.exec<{ job_id: string }>(
              `SELECT job_id FROM webhook_jobs
             WHERE LOWER(repo) = ? AND pr_number = ? AND job_trigger = 'pr_review' AND delivery_seq < ? AND published = 0`,
              classified.repo.toLowerCase(),
              classified.prNumber,
              options.deliverySeq,
            ).toArray()
          : []
        for (const { job_id } of older)
          await this.cancelJob(job_id, preparedValue._tag === 'OnlyDocs' ? 'Only documentation changed.' : 'The author asked for no review of the newest commit.')
        return
      }

      const {
        spec,
        allowedOutputs,
        checkRunId,
        isFork,
        baseSha,
        trustedPolicyYaml,
        nestedPolicies,
        changedFiles,
        compareComplete,
        policyCoverageComplete,
        lazySnapshot,
      } = preparedValue
      const ts = Date.now()
      if (this.getJob(spec.id)) {
        markProcessed()
        return
      }

      const repoFull = `${spec.repo.owner}/${spec.repo.name}`
      const trustedOnlyPools = parseTrustedOnlyPools(this.env.PULLD_TRUSTED_ONLY_POOLS)
      if (trustedOnlyPools.has(options.pool.toLowerCase()) && spec.trustTier !== 'trusted') {
        if (checkRunId !== undefined) {
          await completeReviewCheckRun({
            repo: repoFull,
            checkRunId,
            conclusion: 'neutral',
            title: '⚪ Review skipped',
            summary: `Pool "${options.pool}" only accepts trusted jobs.`,
            appAuth,
            ...(this.env.PULLD_GITHUB_API_URL ? { apiUrl: this.env.PULLD_GITHUB_API_URL } : {}),
          }).catch(() => {
            // Best-effort check run completion for rejected untrusted webhook job.
          })
        }
        markProcessed()
        return
      }
      let supersededPriorReviews: Array<{ job_id: string, check_run_id: number | null }> = []
      if (spec.trigger === 'pr_review' && spec.repo.prNumber !== undefined) {
        // The base can change while the relay prepares the patch and loads repository policy.
        const revision = await verifyLivePullRequestHead({
          repo: repoFull,
          prNumber: spec.repo.prNumber,
          expectedHeadSha: spec.repo.headSha,
          ...(baseSha && spec.repo.baseRef ? { expectedBase: { ref: spec.repo.baseRef, sha: baseSha } } : {}),
          appAuth,
          ...(this.env.PULLD_GITHUB_API_URL ? { apiUrl: this.env.PULLD_GITHUB_API_URL } : {}),
        })
        const verified = revision._tag === 'Ok' && revision.value.matches
        const stale = revision._tag === 'Ok' && revision.value.liveHeadSha !== undefined && !verified

        // Re-check delivery order synchronously AFTER all awaits so a newer delivery that arrived
        // while this older delivery was preparing is NEVER superseded or overwritten.
        const newerRecordedReview = this.ctx.storage.sql
          .exec<{ job_id: string }>(
            `SELECT job_id FROM webhook_jobs
             WHERE LOWER(repo) = ? AND pr_number = ? AND job_trigger = 'pr_review' AND delivery_seq > ?
             LIMIT 1`,
            repoFull.toLowerCase(),
            spec.repo.prNumber,
            options.deliverySeq,
          )
          .toArray()[0]

        const supersedeFilterSql = `WHERE LOWER(repo) = ? AND pr_number = ? AND job_trigger = 'pr_review'
               AND delivery_seq < ? AND job_id != ?
               AND published = 0 AND publish_state IN ('pending', 'publishing')`
        const supersedeArgs = [repoFull.toLowerCase(), spec.repo.prNumber, options.deliverySeq, spec.id]
        const priorReviews = this.ctx.storage.sql
          .exec<Pick<WebhookJobRow, 'job_id' | 'check_run_id' | 'head_sha' | 'base_sha' | 'base_ref'>>(
            `SELECT job_id, check_run_id, head_sha, base_sha, base_ref FROM webhook_jobs ${supersedeFilterSql}`,
            ...supersedeArgs,
          )
          .toArray()
        // Explicit review requests may repeat the same revision.
        const duplicate = isRevisionDrivenReview && priorReviews.some(prior =>
          prior.head_sha?.toLowerCase() === spec.repo.headSha.toLowerCase()
          && (!verified || (prior.base_sha?.toLowerCase() === baseSha?.toLowerCase() && prior.base_ref === spec.repo.baseRef)),
        )
        if (stale || newerRecordedReview !== undefined || duplicate) {
          if (checkRunId !== undefined) {
            await completeReviewCheckRun({
              repo: repoFull,
              checkRunId,
              conclusion: 'cancelled',
              title: '⚪ Review superseded',
              summary: `Pull request #${spec.repo.prNumber} already has a newer revision or active review. Stale delivery was skipped.`,
              appAuth,
              ...(this.env.PULLD_GITHUB_API_URL ? { apiUrl: this.env.PULLD_GITHUB_API_URL } : {}),
            }).catch(() => {
              // Best-effort check run cancellation for stale delivery.
            })
          }
          markProcessed()
          return
        }
        // Keep the update and job insertion synchronous so a later delivery cannot interleave.
        if (verified && priorReviews.length > 0) {
          supersededPriorReviews = priorReviews
          this.ctx.storage.sql.exec(
            `UPDATE webhook_jobs SET publish_state = 'superseded', next_publish_at = NULL ${supersedeFilterSql}`,
            ...supersedeArgs,
          )
        }
      }

      if (lazySnapshot) {
        this.ctx.storage.sql.exec(
          `INSERT OR REPLACE INTO lazy_snapshots (snapshot_id, job_id, repo, ref_sha, installation_id, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          lazySnapshot.snapshotId,
          lazySnapshot.jobId,
          lazySnapshot.repo,
          lazySnapshot.refSha,
          lazySnapshot.installationId ?? null,
          lazySnapshot.expiresAt,
        )
      }

      const queuedEvent: JobEventPayload = {
        type: 'job.queued',
        repo: repoFull,
        trigger: spec.trigger,
        trustTier: spec.trustTier,
      }
      const initialJobDeadlineAt = ts + (spec.limits.timeoutSec * 1000) + JOB_DEADLINE_GRACE_MS
      this.ctx.storage.sql.exec(
        `INSERT INTO jobs (id, repo, trigger, trust_tier, backend, state, daemon_id, owner_run, spec_json, created_at, updated_at, last_seq, job_deadline_at)
         VALUES (?, ?, ?, ?, ?, 'queued', NULL, ?, ?, ?, ?, 1, ?)`,
        spec.id,
        repoFull,
        spec.trigger,
        spec.trustTier,
        spec.backend,
        `webhook:${options.deliveryId}`,
        JSON.stringify(spec),
        ts,
        ts,
        initialJobDeadlineAt,
      )
      this.ctx.storage.sql.exec(
        'INSERT INTO events (job_id, seq, ts, payload_json) VALUES (?, 1, ?, ?)',
        spec.id,
        ts,
        JSON.stringify(queuedEvent),
      )
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO webhook_jobs (
           job_id, repo, job_trigger, delivery_seq, pr_number, issue_number, head_sha, base_ref, base_sha,
           trusted_policy_yaml, nested_policies_json, changed_files_json, compare_complete, policy_coverage_complete,
           check_run_id, is_fork, allowed_outputs_json,
           published, publish_state, publish_attempts, next_publish_at, job_status, job_message, created_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', 0, NULL, NULL, NULL, ?)`,
        spec.id,
        repoFull,
        spec.trigger,
        options.deliverySeq,
        spec.repo.prNumber ?? null,
        spec.repo.issueNumber ?? null,
        spec.repo.headSha,
        spec.repo.baseRef ?? null,
        baseSha ?? null,
        trustedPolicyYaml ?? null,
        nestedPolicies ? JSON.stringify(nestedPolicies) : null,
        changedFiles ? JSON.stringify(changedFiles) : null,
        compareComplete === false ? 0 : 1,
        policyCoverageComplete === false ? 0 : 1,
        checkRunId ?? null,
        isFork ? 1 : 0,
        JSON.stringify(allowedOutputs),
        ts,
      )

      markProcessed()

      // Stop all displaced jobs before an await can dispatch an older queued revision.
      for (const prior of supersededPriorReviews) {
        const job = this.getJob(prior.job_id)
        if (job && !isTerminalState(job.state))
          this.stopJob(job, 'cancelled', `Superseded by newer review job ${spec.id}.`)
      }

      if (lazySnapshot)
        await this.scheduleCleanupAlarm(lazySnapshot.expiresAt)

      for (const prior of supersededPriorReviews) {
        if (prior.check_run_id !== null) {
          await completeReviewCheckRun({
            repo: repoFull,
            checkRunId: prior.check_run_id,
            conclusion: 'cancelled',
            title: '⚪ Review superseded',
            summary: `Superseded by newer review job ${spec.id}.`,
            appAuth,
            ...(this.env.PULLD_GITHUB_API_URL ? { apiUrl: this.env.PULLD_GITHUB_API_URL } : {}),
          }).catch(() => {
            // Best-effort check run cancellation for superseded review job.
          })
        }
      }

      const dispatchDeadline = this.dispatchQueuedJobs()
      await this.scheduleCleanupAlarm(
        dispatchDeadline !== null ? Math.min(dispatchDeadline, initialJobDeadlineAt) : initialJobDeadlineAt,
      )

      const live = this.getJob(spec.id)
      if (live?.state === 'queued') {
        const dispatchableDaemons = this.listAuthenticatedDaemons().filter(daemon => !daemon.attachment.draining)
        const matchingWorkers = dispatchableDaemons.filter(daemon => daemonMatchesSpecRouting(daemon.attachment, spec)).length
        if (matchingWorkers === 0) {
          const fallbackConfig = resolveFallbackConfig(this.env)
          const fallbackTenantOwnerId = this.getDoIdentity().tenantOwnerId
          const verifiedWebhookOwnerLogin = classified.repo.split('/')[0]?.trim() || null
          if (
            fallbackConfig
            && isFallbackEligibleJob(spec)
            && await this.canUseOperatorFallback({
              ownerId: fallbackTenantOwnerId,
              ownerLogin: verifiedWebhookOwnerLogin,
            })
          ) {
            this.startFallbackExecution(spec, fallbackConfig)
          }
        }
      }
    }
    catch {
      await markFailure(true)
    }
  }

  private dispatchQueuedJobs(): number | null {
    const queuedJobs = this.ctx.storage.sql
      .exec<JobRow>('SELECT * FROM jobs WHERE state = \'queued\' ORDER BY created_at ASC')
      .toArray()
    if (queuedJobs.length === 0)
      return null

    const now = Date.now()
    const activeBackoffs = this.getActiveDaemonBackoffs(now)
    const activeLaneBackoffs = this.getActiveDaemonLaneBackoffs(now)

    let candidates = this.listAuthenticatedDaemons()
      .filter(c => !c.attachment.draining && (activeBackoffs.get(c.attachment.daemonId) ?? 0) <= now)
    if (candidates.length === 0)
      return null

    const activeCounts = this.getActiveJobCountsByDaemon()
    const activeLaneCounts = this.getActiveJobCountsByDaemonAndLane()

    const parsedQueue: Array<{ row: JobRow, spec: JobSpec }> = []
    for (const row of queuedJobs) {
      // A lane can resume before the cleanup alarm processes expired jobs.
      if (row.job_deadline_at !== null && row.job_deadline_at <= now)
        continue
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(row.spec_json)
      }
      catch {
        continue
      }
      const specResult = parseJobSpec(parsedJson)
      if (specResult._tag === 'Err')
        continue
      parsedQueue.push({ row, spec: specResult.value })
    }
    parsedQueue.sort((a, b) => (b.spec.priority ?? 0) - (a.spec.priority ?? 0) || a.row.created_at - b.row.created_at)

    let earliestDeadline: number | null = null
    for (const { row, spec } of parsedQueue) {
      const jobLane = resolveJobLane(spec)
      while (candidates.length > 0) {
        const chosen = selectBestDaemon(candidates, activeCounts, spec, {
          activeLaneCounts,
          activeLaneBackoffs,
          now,
        })
        if (!chosen)
          break

        const resolvedBackend = resolveTargetBackendForSpec(spec)
        const assignedSpec = resolvedBackend !== 'auto' && spec.backend === 'auto'
          ? { ...spec, backend: resolvedBackend }
          : spec
        const tokenBytes = new Uint8Array(32)
        crypto.getRandomValues(tokenBytes)
        const assignmentToken = Array.from(tokenBytes, b => b.toString(16).padStart(2, '0')).join('')
        if (sendDaemonFrame(chosen.socket, { _tag: 'JobAssign', job: assignedSpec, snapshotToken: assignmentToken })) {
          const assignNow = Date.now()
          const claimDeadlineAt = assignNow + JOB_CLAIM_DEADLINE_MS
          const fallbackJobDeadlineAt = assignNow + (spec.limits.timeoutSec * 1000) + JOB_DEADLINE_GRACE_MS
          const jobDeadlineAt = row.job_deadline_at ?? fallbackJobDeadlineAt
          this.ctx.storage.sql.exec(
            'UPDATE jobs SET state = \'running\', daemon_id = ?, updated_at = ?, claim_deadline_at = ?, job_deadline_at = COALESCE(job_deadline_at, ?), assignment_token = ?, assigned_connection_id = ? WHERE id = ?',
            chosen.attachment.daemonId,
            assignNow,
            claimDeadlineAt,
            fallbackJobDeadlineAt,
            assignmentToken,
            chosen.attachment.connectionId,
            row.id,
          )
          const minForJob = Math.min(claimDeadlineAt, jobDeadlineAt)
          if (earliestDeadline === null || minForJob < earliestDeadline)
            earliestDeadline = minForJob
          activeCounts.set(chosen.attachment.daemonId, (activeCounts.get(chosen.attachment.daemonId) ?? 0) + 1)
          const currentLaneCounts = activeLaneCounts.get(chosen.attachment.daemonId) ?? { review: 0, patch: 0 }
          currentLaneCounts[jobLane] += 1
          activeLaneCounts.set(chosen.attachment.daemonId, currentLaneCounts)
          break
        }

        // Socket failed synchronously on send; close it and try another eligible daemon.
        safeClose(chosen.socket, 1011, 'Failed to send JobAssign.')
        candidates = candidates.filter(c => c.socket !== chosen.socket)
      }
    }
    return earliestDeadline
  }

  private hasQueuedJobs(): boolean {
    const count = this.ctx.storage.sql
      .exec<CountRow>('SELECT COUNT(*) AS count FROM jobs WHERE state = \'queued\'')
      .toArray()[0]
      ?.count ?? 0
    return count > 0
  }

  private getJob(jobId: string): JobRow | null {
    return this.ctx.storage.sql
      .exec<JobRow>('SELECT * FROM jobs WHERE id = ?', jobId)
      .toArray()[0] ?? null
  }

  private getActiveJobCountsByDaemon(): Map<string, number> {
    const counts = new Map<string, number>()
    const rows = this.ctx.storage.sql
      .exec<DaemonActiveRow>('SELECT daemon_id, COUNT(*) AS count FROM jobs WHERE state = \'running\' AND daemon_id IS NOT NULL GROUP BY daemon_id')
      .toArray()
    for (const row of rows)
      counts.set(row.daemon_id, row.count)
    return counts
  }

  private getActiveJobCountsByDaemonAndLane(): Map<string, Record<ExecutionLane, number>> {
    const counts = new Map<string, Record<ExecutionLane, number>>()
    const rows = this.ctx.storage.sql
      .exec<DaemonRunningJobRow>('SELECT daemon_id, spec_json FROM jobs WHERE state = \'running\' AND daemon_id IS NOT NULL')
      .toArray()
    for (const row of rows) {
      const lane = this.resolveJobRowLane(row.spec_json)
      if (!lane)
        continue
      const entry = counts.get(row.daemon_id) ?? { review: 0, patch: 0 }
      entry[lane] += 1
      counts.set(row.daemon_id, entry)
    }
    return counts
  }

  private evictDuplicateDaemonSockets(daemonId: string, activeWs: WebSocket): boolean {
    let evicted = false
    for (const socket of this.ctx.getWebSockets('daemon')) {
      if (socket === activeWs)
        continue
      const otherAttachment = parseSocketAttachment(socket.deserializeAttachment())
      if (otherAttachment?.role !== 'daemon' || !otherAttachment.authenticated)
        continue
      if (otherAttachment.daemonId !== daemonId)
        continue
      evicted = true
      try {
        socket.serializeAttachment({
          role: 'daemon',
          authenticated: false,
          pool: otherAttachment.pool,
        } satisfies DaemonSocketAttachment)
      }
      catch {
        // Socket may already be closing; proceed with safeClose.
      }
      safeClose(socket, DAEMON_SUPERSEDED_CLOSE_CODE, 'Superseded by newer daemon connection.')
    }
    return evicted
  }

  private listAuthenticatedDaemons(): DaemonCandidate[] {
    const daemons: DaemonCandidate[] = []
    for (const socket of this.ctx.getWebSockets('daemon')) {
      if (socket.readyState !== WebSocket.OPEN)
        continue
      const attachment = parseSocketAttachment(socket.deserializeAttachment())
      if (attachment?.role !== 'daemon' || !attachment.authenticated)
        continue
      daemons.push({ socket, attachment })
    }
    return daemons
  }

  private findDaemonSocket(daemonId: string, excludeSocket?: WebSocket): DaemonCandidate | null {
    for (const candidate of this.listAuthenticatedDaemons()) {
      if (excludeSocket && candidate.socket === excludeSocket)
        continue
      if (candidate.socket.readyState !== WebSocket.OPEN)
        continue
      if (candidate.attachment.daemonId === daemonId)
        return candidate
    }
    return null
  }

  private findJobClientSocket(jobId: string, excludeSocket?: WebSocket, requireCancelOnDisconnect = false): WebSocket | null {
    for (const socket of this.ctx.getWebSockets('client')) {
      if (socket === excludeSocket || socket.readyState !== WebSocket.OPEN)
        continue
      const attachment = parseSocketAttachment(socket.deserializeAttachment())
      if (attachment?.role !== 'client' || attachment.jobId !== jobId)
        continue
      if (requireCancelOnDisconnect && !attachment.cancelOnDisconnect)
        continue
      return socket
    }
    return null
  }

  private findToolClientSocket(jobId: string): { socket: WebSocket, socketId: string } | null {
    for (const socket of this.ctx.getWebSockets('client')) {
      if (socket.readyState !== WebSocket.OPEN)
        continue
      const attachment = parseSocketAttachment(socket.deserializeAttachment())
      if (attachment?.role !== 'client' || attachment.jobId !== jobId)
        continue
      if (attachment.supportsTools === true && attachment.socketId.length > 0)
        return { socket, socketId: attachment.socketId }
    }
    return null
  }

  private broadcastToClients(jobId: string, frame: RelayToClientFrame): void {
    for (const socket of this.ctx.getWebSockets('client')) {
      if (socket.readyState !== WebSocket.OPEN)
        continue
      const attachment = parseSocketAttachment(socket.deserializeAttachment())
      if (attachment?.role !== 'client' || attachment.jobId !== jobId)
        continue
      sendClientFrame(socket, frame)
    }
  }
}

function withSanitizedInternalHeaders(
  request: Request,
  tenant?: { ownerId: string, pool: string },
): Request {
  const headers = new Headers(request.headers)
  headers.delete(INTERNAL_TENANT_OWNER_HEADER)
  headers.delete(INTERNAL_TENANT_POOL_HEADER)
  if (tenant) {
    headers.set(INTERNAL_TENANT_OWNER_HEADER, tenant.ownerId)
    headers.set(INTERNAL_TENANT_POOL_HEADER, tenant.pool)
  }
  return new Request(request, { headers })
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)

    if (!isKnownRoute(url.pathname))
      return errorResponse(404, 'not_found', 'Not found.')

    if (url.pathname === '/license/checkout') {
      if (request.method !== 'GET')
        return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' })
      if (!env.PULLD_LICENSE_STRIPE_PAYMENT_LINK_ID?.trim())
        return checkoutResponse(null)
      const stub = env.BRIDGE_RELAY.getByName(isMultiTenantMode(env) ? 'license-webhook' : DEFAULT_POOL_NAME)
      return stub.fetch(withSanitizedInternalHeaders(request))
    }

    if (url.pathname === '/webhooks/license') {
      if (!isLicenseWebhookEnabled(env))
        return errorResponse(404, 'not_found', 'Not found.')
      if (request.method !== 'POST')
        return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' })
      const stub = env.BRIDGE_RELAY.getByName(isMultiTenantMode(env) ? 'license-webhook' : DEFAULT_POOL_NAME)
      return stub.fetch(withSanitizedInternalHeaders(request))
    }

    if (url.pathname === '/auth/github/start')
      return handleGitHubOAuthStart(request, env)

    if (url.pathname === '/auth/github/callback')
      return handleGitHubOAuthCallback(request, env)

    const pool = parsePoolName(request.headers.get('x-pulld-pool') ?? url.searchParams.get('pool'))
    if (pool._tag === 'Err')
      return errorResponse(400, 'invalid_request_error', pool.error)

    if (!isMultiTenantMode(env)) {
      const stub = env.BRIDGE_RELAY.getByName(pool.value)
      return stub.fetch(withSanitizedInternalHeaders(request))
    }

    const signingSecret = env.PULLD_TENANT_SIGNING_SECRET?.trim() ?? ''
    if (!signingSecret)
      return errorResponse(503, 'configuration_error', 'Multi-tenant signing secret is not configured.')

    const bearer = parseBearerToken(request.headers.get('authorization'))

    if (url.pathname === '/health' && !bearer)
      return jsonResponse({ ok: true, mode: 'multi_tenant' }, 200)

    if (url.pathname === '/webhooks/github') {
      if (request.method !== 'POST')
        return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' })
      const webhookSecret = env.PULLD_WEBHOOK_SECRET?.trim()
      if (!webhookSecret)
        return errorResponse(503, 'configuration_error', 'GitHub webhook secret is not configured.')
      const bodyResult = await readBoundedBytes(request, MAX_JSON_BODY_BYTES)
      if (bodyResult._tag === 'Err') {
        if (bodyResult.error._tag === 'PayloadTooLarge')
          return errorResponse(413, 'payload_too_large', 'Webhook payload exceeds 2 MiB limit.')
        return errorResponse(400, 'invalid_request_error', bodyResult.error.message)
      }
      const sigValid = await verifyGitHubWebhookSignature({
        payload: bodyResult.value,
        signatureHeader: request.headers.get('x-hub-signature-256'),
        secret: webhookSecret,
      })
      if (!sigValid)
        return errorResponse(401, 'authentication_error', 'Invalid X-Hub-Signature-256 signature.')

      let parsedPayload: unknown
      try {
        parsedPayload = JSON.parse(textDecoder.decode(bodyResult.value))
      }
      catch {
        return errorResponse(400, 'invalid_request_error', 'Webhook body must be valid JSON.')
      }
      const repoObj = isPlainObject(parsedPayload) && isPlainObject(parsedPayload.repository)
        ? parsedPayload.repository
        : null
      const ownerObj = repoObj && isPlainObject(repoObj.owner) ? repoObj.owner : null
      const rawOwnerId = ownerObj?.id
      const ownerId = typeof rawOwnerId === 'number' && Number.isSafeInteger(rawOwnerId) && rawOwnerId > 0
        ? String(rawOwnerId)
        : (typeof rawOwnerId === 'string' && /^\d{1,20}$/.test(rawOwnerId.trim()) ? rawOwnerId.trim() : null)
      if (!ownerId)
        return errorResponse(400, 'invalid_request_error', 'Webhook payload is missing numeric repository.owner.id for multi-tenant routing.')

      const doName = deriveTenantDoName(ownerId, pool.value)
      const stub = env.BRIDGE_RELAY.getByName(doName)
      const headers = new Headers(request.headers)
      headers.delete(INTERNAL_TENANT_OWNER_HEADER)
      headers.delete(INTERNAL_TENANT_POOL_HEADER)
      headers.set(INTERNAL_TENANT_OWNER_HEADER, ownerId)
      headers.set(INTERNAL_TENANT_POOL_HEADER, pool.value)
      return stub.fetch(new Request(request.url, {
        method: request.method,
        headers,
        body: bodyResult.value,
      }))
    }

    if (url.pathname === '/ws/daemon') {
      const daemonToken = bearer ?? url.searchParams.get('token')?.trim() ?? null
      if (daemonToken) {
        const verified = await verifyTenantDaemonToken(daemonToken, signingSecret)
        if (verified._tag === 'Err')
          return errorResponse(401, 'authentication_error', verified.error.message)
        const doName = deriveTenantDoName(verified.value.ownerId, verified.value.pool)
        const stub = env.BRIDGE_RELAY.getByName(doName)
        return stub.fetch(withSanitizedInternalHeaders(request, {
          ownerId: verified.value.ownerId,
          pool: verified.value.pool,
        }))
      }
      const queryOwnerId = url.searchParams.get('ownerId')?.trim()
      if (queryOwnerId && /^\d{1,20}$/.test(queryOwnerId)) {
        const doName = deriveTenantDoName(queryOwnerId, pool.value)
        const stub = env.BRIDGE_RELAY.getByName(doName)
        return stub.fetch(withSanitizedInternalHeaders(request, {
          ownerId: queryOwnerId,
          pool: pool.value,
        }))
      }
      return errorResponse(401, 'authentication_error', 'Multi-tenant daemon connection requires a signed tenant token or ownerId.')
    }

    if (!bearer)
      return errorResponse(401, 'authentication_error', 'Invalid or missing bearer token.')

    const operatorSecret = env.PULLD_OPERATOR_TOKEN?.trim() ?? ''
    if (url.pathname === '/v1/circuit-breaker/reset' && operatorSecret && await timingSafeTokenEqual(bearer, operatorSecret)) {
      const headerOwnerId = request.headers.get('x-pulld-tenant-owner-id')?.trim() ?? ''
      if (!/^\d{1,20}$/.test(headerOwnerId))
        return errorResponse(400, 'invalid_request_error', 'Multi-tenant circuit breaker reset requires numeric X-Pulld-Tenant-Owner-Id header.')
      const doName = deriveTenantDoName(headerOwnerId, pool.value)
      const stub = env.BRIDGE_RELAY.getByName(doName)
      return stub.fetch(withSanitizedInternalHeaders(request, {
        ownerId: headerOwnerId,
        pool: pool.value,
      }))
    }

    if (looksLikeTenantDaemonToken(bearer)) {
      const verified = await verifyTenantDaemonToken(bearer, signingSecret)
      if (verified._tag === 'Err')
        return errorResponse(401, 'authentication_error', verified.error.message)
      const doName = deriveTenantDoName(verified.value.ownerId, verified.value.pool)
      const stub = env.BRIDGE_RELAY.getByName(doName)
      return stub.fetch(withSanitizedInternalHeaders(request, {
        ownerId: verified.value.ownerId,
        pool: verified.value.pool,
      }))
    }

    if (looksLikeJwt(bearer)) {
      const oidcPolicy = buildOidcPolicy({
        ...(env.PULLD_OIDC_ALLOWED_OWNERS ? { allowedOwners: env.PULLD_OIDC_ALLOWED_OWNERS } : {}),
        ...(env.PULLD_OIDC_ALLOWED_REPOS ? { allowedRepos: env.PULLD_OIDC_ALLOWED_REPOS } : {}),
        allowAnyOwner: true,
        ...(env.PULLD_OIDC_ALLOWED_WORKFLOW_REFS ? { allowedWorkflowRefs: env.PULLD_OIDC_ALLOWED_WORKFLOW_REFS } : {}),
        ...(env.PULLD_OIDC_ALLOWED_TRUSTED_ACTORS ? { allowedTrustedActors: env.PULLD_OIDC_ALLOWED_TRUSTED_ACTORS } : {}),
        ...(env.PULLD_OIDC_AUDIENCE ? { audience: env.PULLD_OIDC_AUDIENCE } : {}),
        ...(env.PULLD_OIDC_ISSUER ? { issuer: env.PULLD_OIDC_ISSUER } : {}),
        ...(env.PULLD_OIDC_JWKS_URL ? { jwksUrl: env.PULLD_OIDC_JWKS_URL } : {}),
        requestOrigin: url.origin,
      })
      if (!oidcPolicy)
        return errorResponse(401, 'authentication_error', 'OIDC verification is not configured.')
      const verified = await verifyGitHubOidcJwt({ token: bearer, policy: oidcPolicy })
      if (verified._tag === 'Err') {
        if (verified.error._tag === 'Forbidden')
          return errorResponse(403, 'authorization_error', verified.error.message)
        if (verified.error._tag === 'JwksUnavailable')
          return errorResponse(503, 'service_unavailable', verified.error.message)
        return errorResponse(401, 'authentication_error', verified.error.message)
      }
      const ownerId = verified.value.repositoryOwnerId
      if (!ownerId)
        return errorResponse(401, 'authentication_error', 'OIDC JWT is missing repository_owner_id.')
      const doName = deriveTenantDoName(ownerId, pool.value)
      const stub = env.BRIDGE_RELAY.getByName(doName)
      return stub.fetch(withSanitizedInternalHeaders(request, {
        ownerId,
        pool: pool.value,
      }))
    }

    return errorResponse(401, 'authentication_error', 'Invalid or missing bearer token.')
  },
} satisfies ExportedHandler<Env>
