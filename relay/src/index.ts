import type {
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
  JobTrigger,
  RelayToClientFrame,
  RelayToDaemonFrame,
  ToolRequestFrame,
  TrustTier,
} from '../../src/protocol.ts'
import type { JsonObject, JsonValue, Result } from '../../src/types.ts'
import type { OidcPolicy, VerifiedOidcIdentity } from './oidc.ts'
import { DurableObject } from 'cloudflare:workers'
import {
  clampAllowedOutputsForTrustTier,
  clampAllowedToolsForTrustTier,
  clampToolDescriptorsForTrustTier,
  DAEMON_SUPERSEDED_CLOSE_CODE,
  inferBackendFromModel,
  MAX_SNAPSHOT_BYTES,
  parseClientFrame,
  parseDaemonFrame,
  parseDriverStatuses,
  parseJobEventPayload,
  parseJobSpec,
  PROTOCOL_VERSION,
  SNAPSHOT_TTL_MS,
} from '../../src/protocol.ts'
import { err, isPlainObject, ok } from '../../src/types.ts'
import { buildOidcPolicy, deriveMaxTrustTier, looksLikeJwt, verifyGitHubOidcJwt } from './oidc.ts'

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

export interface Env {
  BRIDGE_RELAY: DurableObjectNamespace<BridgeRelay>
  SNAPSHOTS?: R2Bucket
  PULLD_DAEMON_TOKEN?: string
  PULLD_BRIDGE_SECRET?: string
  PULLD_OIDC_ALLOWED_OWNERS?: string
  PULLD_OIDC_ALLOWED_REPOS?: string
  PULLD_OIDC_ALLOWED_WORKFLOW_REFS?: string
  PULLD_OIDC_ALLOWED_TRUSTED_ACTORS?: string
  PULLD_OIDC_AUDIENCE?: string
  PULLD_OIDC_ISSUER?: string
  PULLD_OIDC_JWKS_URL?: string
}

type DaemonSocketAttachment
  = | {
    role: 'daemon'
    authenticated: false
    pool: string
  }
  | {
    role: 'daemon'
    authenticated: true
    pool: string
    daemonId: string
    instanceId?: string
    hostname?: string
    maxConcurrency: number
    drivers: DaemonDriverStatus[]
    connectedAt: number
    draining: boolean
  }

type AuthenticatedDaemonAttachment = Extract<DaemonSocketAttachment, { authenticated: true }>

interface ClientSocketAttachment {
  role: 'client'
  authenticated: true
  authKind: 'secret' | 'oidc'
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

const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024
const SNAPSHOT_CHUNK_BYTES = 512 * 1024
const COMPLETED_JOB_TTL_MS = 24 * 60 * 60 * 1000
const CONCURRENCY_RETRY_DELAY_MS = 1_000
export const DAEMON_DISCONNECT_GRACE_MS = 30_000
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
    || pathname === '/ws/daemon'
    || pathname === '/ws/client'
  ) {
    return true
  }
  return SNAPSHOT_ROUTE_PATTERN.test(pathname) || JOB_CANCEL_ROUTE_PATTERN.test(pathname)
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
    if (raw.authenticated !== true)
      return { role: 'daemon', authenticated: false, pool }
    if (
      !isNonEmptyString(raw.daemonId)
      || !isPositiveInt(raw.maxConcurrency)
      || typeof raw.connectedAt !== 'number'
      || !Number.isFinite(raw.connectedAt)
    ) {
      return { role: 'daemon', authenticated: false, pool }
    }
    const parsedDrivers = raw.drivers !== undefined ? parseDriverStatuses(raw.drivers) : null
    const drivers: DaemonDriverStatus[] = parsedDrivers && parsedDrivers._tag === 'Ok' ? parsedDrivers.value : []
    return {
      role: 'daemon',
      authenticated: true,
      pool,
      daemonId: raw.daemonId,
      ...(isNonEmptyString(raw.instanceId) ? { instanceId: raw.instanceId } : {}),
      ...(isNonEmptyString(raw.hostname) ? { hostname: raw.hostname } : {}),
      maxConcurrency: raw.maxConcurrency,
      drivers,
      connectedAt: raw.connectedAt,
      draining: raw.draining === true,
    }
  }
  if (raw.role === 'client' && raw.authenticated === true) {
    const authKind = raw.authKind === 'oidc' ? 'oidc' : 'secret'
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

function selectBestDaemon(
  candidates: readonly DaemonCandidate[],
  activeCounts: ReadonlyMap<string, number>,
  spec: Pick<JobSpec, 'backend' | 'trustTier' | 'model'>,
): DaemonCandidate | null {
  let selected: DaemonCandidate | null = null
  let selectedLoad = Number.POSITIVE_INFINITY
  let selectedConnectedAt = Number.POSITIVE_INFINITY

  for (const candidate of candidates) {
    const { daemonId, maxConcurrency, drivers, connectedAt, draining } = candidate.attachment
    if (draining)
      continue
    if (!daemonMatchesJob(drivers, spec))
      continue
    const active = activeCounts.get(daemonId) ?? 0
    if (active >= maxConcurrency)
      continue
    const load = active / maxConcurrency
    if (load < selectedLoad || (load === selectedLoad && connectedAt < selectedConnectedAt)) {
      selected = candidate
      selectedLoad = load
      selectedConnectedAt = connectedAt
    }
  }

  return selected
}

export class BridgeRelay extends DurableObject<Env> {
  private schemaReady = false
  private readonly daemonBackoffUntil = new Map<string, number>()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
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
        last_seq INTEGER NOT NULL DEFAULT 0
      )
    `)
    const jobColumns = sql.exec<{ name: string }>('PRAGMA table_info(jobs)').toArray()
    if (!jobColumns.some(col => col.name === 'owner_run'))
      sql.exec('ALTER TABLE jobs ADD COLUMN owner_run TEXT')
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
        expires_at INTEGER NOT NULL
      )
    `)
    sql.exec('CREATE INDEX IF NOT EXISTS idx_jobs_state_created ON jobs (state, created_at)')
    sql.exec('CREATE INDEX IF NOT EXISTS idx_snapshots_expires ON snapshots (expires_at)')
    sql.exec('CREATE INDEX IF NOT EXISTS idx_snapshot_bindings_expires ON snapshot_bindings (expires_at)')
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
    this.schemaReady = true
  }

  override async fetch(request: Request): Promise<Response> {
    this.ensureSchema()
    const url = new URL(request.url)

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
    this.ensureSchema()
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
    this.ensureSchema()
    const attachment = parseSocketAttachment(ws.deserializeAttachment())
    if (attachment?.role === 'daemon' && attachment.authenticated) {
      this.daemonBackoffUntil.delete(attachment.daemonId)
      if (attachment.draining && !this.findDaemonSocket(attachment.daemonId, ws))
        this.requeueUnclaimedJobsForDaemon(attachment.daemonId)
      await this.scheduleDaemonDisconnectGrace(attachment.daemonId, ws)
    }
    else if (attachment?.role === 'client' && attachment.cancelOnDisconnect && attachment.jobId) {
      await this.scheduleClientDisconnectGrace(attachment.jobId, ws)
    }
    safeClose(ws, code, reason)
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    this.ensureSchema()
    const attachment = parseSocketAttachment(ws.deserializeAttachment())
    if (attachment?.role === 'daemon' && attachment.authenticated) {
      this.daemonBackoffUntil.delete(attachment.daemonId)
      if (attachment.draining && !this.findDaemonSocket(attachment.daemonId, ws))
        this.requeueUnclaimedJobsForDaemon(attachment.daemonId)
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

    // 0. Fail jobs for daemons whose reconnect grace window expired without reconnecting.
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

    // 1. Purge expired SQLite snapshots and snapshot ownership bindings.
    this.ctx.storage.sql.exec('DELETE FROM snapshots WHERE expires_at <= ?', now)
    this.ctx.storage.sql.exec('DELETE FROM snapshot_bindings WHERE expires_at <= ?', now)

    // 2. Purge expired R2 snapshots if an R2 bucket is bound.
    let nextR2Snapshot: number | null = null
    if (this.env.SNAPSHOTS)
      nextR2Snapshot = await this.purgeExpiredR2Snapshots(this.env.SNAPSHOTS, now)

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

    // 4. Retry any queued jobs waiting on concurrency backoff or cleanup.
    this.dispatchQueuedJobs()

    // 5. Reschedule next cleanup alarm if snapshots, disconnect graces, or completed jobs remain.
    const nextSnapshot = this.ctx.storage.sql
      .exec<MinTsRow>('SELECT MIN(expires_at) AS min_ts FROM snapshots')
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
    const nextCompletedJobUpdated = this.ctx.storage.sql
      .exec<MinTsRow>(
        'SELECT MIN(updated_at) AS min_ts FROM jobs WHERE state IN (\'succeeded\', \'failed\', \'cancelled\')',
      )
      .toArray()[0]
      ?.min_ts ?? null

    const candidates: number[] = []
    if (nextSnapshot !== null)
      candidates.push(nextSnapshot)
    if (nextDisconnectGrace !== null)
      candidates.push(nextDisconnectGrace)
    if (nextClientDisconnectGrace !== null)
      candidates.push(nextClientDisconnectGrace)
    if (nextR2Snapshot !== null)
      candidates.push(nextR2Snapshot)
    if (nextCompletedJobUpdated !== null)
      candidates.push(nextCompletedJobUpdated + COMPLETED_JOB_TTL_MS)

    if (this.hasQueuedJobs() && this.daemonBackoffUntil.size > 0) {
      const earliestBackoff = Math.min(...this.daemonBackoffUntil.values())
      if (Number.isFinite(earliestBackoff))
        candidates.push(earliestBackoff)
    }

    if (candidates.length > 0) {
      const nextAlarm = Math.max(now + 100, Math.min(...candidates))
      await this.ctx.storage.setAlarm(nextAlarm)
    }
  }

  private async purgeExpiredR2Snapshots(bucket: R2Bucket, now: number): Promise<number | null> {
    let cursor: string | undefined
    let earliestLiveExpiry: number | null = null
    while (true) {
      const listed = await bucket.list(cursor !== undefined ? { cursor } : undefined)
      const expiredKeys: string[] = []
      for (const obj of listed.objects) {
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

  private buildOidcPolicyForOrigin(requestOrigin: string): OidcPolicy | null {
    return buildOidcPolicy({
      ...(this.env.PULLD_OIDC_ALLOWED_OWNERS ? { allowedOwners: this.env.PULLD_OIDC_ALLOWED_OWNERS } : {}),
      ...(this.env.PULLD_OIDC_ALLOWED_REPOS ? { allowedRepos: this.env.PULLD_OIDC_ALLOWED_REPOS } : {}),
      ...(this.env.PULLD_OIDC_ALLOWED_WORKFLOW_REFS ? { allowedWorkflowRefs: this.env.PULLD_OIDC_ALLOWED_WORKFLOW_REFS } : {}),
      ...(this.env.PULLD_OIDC_ALLOWED_TRUSTED_ACTORS ? { allowedTrustedActors: this.env.PULLD_OIDC_ALLOWED_TRUSTED_ACTORS } : {}),
      ...(this.env.PULLD_OIDC_AUDIENCE ? { audience: this.env.PULLD_OIDC_AUDIENCE } : {}),
      ...(this.env.PULLD_OIDC_ISSUER ? { issuer: this.env.PULLD_OIDC_ISSUER } : {}),
      ...(this.env.PULLD_OIDC_JWKS_URL ? { jwksUrl: this.env.PULLD_OIDC_JWKS_URL } : {}),
      requestOrigin,
    })
  }

  private async authenticateRequest(
    request: Request,
  ): Promise<Result<CallerIdentity, Response>> {
    const url = new URL(request.url)
    const token = parseBearerToken(request.headers.get('authorization'))

    if (!token)
      return err(errorResponse(401, 'authentication_error', 'Invalid or missing bearer token.'))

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
    return jsonResponse({
      ok: true,
      daemons: daemons as unknown as JsonValue,
      jobs: jobs as unknown as JsonValue,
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
    const ownerRepo = auth.value._tag === 'Oidc' ? auth.value.identity.repository.toLowerCase() : null
    const ownerRun = auth.value._tag === 'Oidc' ? this.oidcOwnerRun(auth.value.identity) : null

    this.ctx.storage.sql.exec('DELETE FROM snapshot_bindings WHERE snapshot_id = ? AND expires_at <= ?', snapshotId, now)
    const existingBinding = this.ctx.storage.sql
      .exec<{ job_id: string | null, repo: string | null, owner_run: string | null, sealed: number, expires_at: number }>(
        'SELECT job_id, repo, owner_run, sealed, expires_at FROM snapshot_bindings WHERE snapshot_id = ? LIMIT 1',
        snapshotId,
      )
      .toArray()[0]

    let existingRepo: string | null = existingBinding?.repo?.toLowerCase() ?? null
    let existingOwnerRun: string | null = existingBinding?.owner_run ?? null
    let existingExpiresAt = existingBinding?.expires_at ?? 0
    if (existingExpiresAt <= now) {
      if (this.env.SNAPSHOTS) {
        const existingHead = await this.readR2SnapshotMeta(this.env.SNAPSHOTS, snapshotId)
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
        'INSERT INTO snapshot_bindings (snapshot_id, job_id, repo, owner_run, sealed, expires_at) VALUES (?, NULL, ?, ?, 0, ?)',
        snapshotId,
        ownerRepo,
        ownerRun,
        expiresAt,
      )
    }
    catch {
      return errorResponse(409, 'conflict', 'Snapshot already exists and is immutable.')
    }

    const requestUrl = new URL(request.url)
    const poolResult = parsePoolName(request.headers.get('x-pulld-pool') ?? requestUrl.searchParams.get('pool'))
    if (poolResult._tag === 'Err')
      return errorResponse(400, 'invalid_request_error', poolResult.error)
    const requestPool = poolResult.value

    if (this.env.SNAPSHOTS) {
      try {
        await this.env.SNAPSHOTS.put(snapshotId, bytes, {
          httpMetadata: { contentType },
          customMetadata: {
            expiresAt: String(expiresAt),
            pool: requestPool,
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
    const poolResult = parsePoolName(request.headers.get('x-pulld-pool') ?? requestUrl.searchParams.get('pool'))
    if (poolResult._tag === 'Err')
      return errorResponse(400, 'invalid_request_error', poolResult.error)
    const requestPool = poolResult.value
    const requestedJobId = requestUrl.searchParams.get('jobId')?.trim() || undefined

    const now = Date.now()

    const binding = this.ctx.storage.sql
      .exec<{ job_id: string | null, repo: string | null, owner_run: string | null, sealed: number, expires_at: number }>(
        'SELECT job_id, repo, owner_run, sealed, expires_at FROM snapshot_bindings WHERE snapshot_id = ? LIMIT 1',
        snapshotId,
      )
      .toArray()[0]

    if (requestedJobId !== undefined && (!binding || binding.sealed !== 1 || binding.job_id !== requestedJobId))
      return errorResponse(403, 'authorization_error', 'Snapshot is not bound to the requested job.')

    if (this.env.SNAPSHOTS) {
      const obj = await this.env.SNAPSHOTS.get(snapshotId)
      if (!obj)
        return errorResponse(404, 'not_found', 'Snapshot not found.')

      const storedPool = obj.customMetadata?.pool
      if (storedPool !== undefined && storedPool !== requestPool)
        return errorResponse(404, 'not_found', 'Snapshot not found.')
      if (!binding && requestPool !== DEFAULT_POOL_NAME && storedPool === undefined)
        return errorResponse(404, 'not_found', 'Snapshot not found.')

      const expiresAt = Number(obj.customMetadata?.expiresAt ?? '0')
      if (!Number.isFinite(expiresAt) || expiresAt <= now) {
        await this.env.SNAPSHOTS.delete(snapshotId)
        this.ctx.storage.sql.exec('DELETE FROM snapshot_bindings WHERE snapshot_id = ?', snapshotId)
        return errorResponse(404, 'not_found', 'Snapshot has expired.')
      }

      const storedRepo = obj.customMetadata?.repo?.toLowerCase() ?? binding?.repo?.toLowerCase() ?? null
      const storedOwnerRun = obj.customMetadata?.ownerRun ?? binding?.owner_run ?? null
      if (auth.value._tag === 'Oidc' && !this.oidcCanAccessSnapshot(auth.value.identity, storedRepo, storedOwnerRun))
        return errorResponse(403, 'authorization_error', 'OIDC token is not authorized to read this snapshot.')

      const data = await obj.arrayBuffer()
      return new Response(data, {
        status: 200,
        headers: {
          'content-type': obj.httpMetadata?.contentType || 'application/octet-stream',
          'cache-control': 'no-store',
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
    snapshotId: string,
  ): Promise<{ repo: string | null, ownerRun: string | null, pool: string | null, expiresAt: number } | null> {
    const obj = typeof bucket.head === 'function'
      ? await bucket.head(snapshotId)
      : await bucket.get(snapshotId)
    if (!obj)
      return null
    return {
      repo: obj.customMetadata?.repo?.toLowerCase() ?? null,
      ownerRun: obj.customMetadata?.ownerRun ?? null,
      pool: obj.customMetadata?.pool ?? null,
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
    const repoFull = `${spec.repo.owner}/${spec.repo.name}`

    if (auth.value._tag === 'Oidc') {
      if (auth.value.identity.repository.toLowerCase() !== repoFull.toLowerCase()) {
        return errorResponse(
          403,
          'authorization_error',
          `OIDC token repository ${auth.value.identity.repository} does not match job repository ${repoFull}.`,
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
    let boundSnapshotExpiresAt = Date.now() + SNAPSHOT_TTL_MS
    const requestUrl = new URL(request.url)
    const requestPoolResult = parsePoolName(request.headers.get('x-pulld-pool') ?? requestUrl.searchParams.get('pool'))
    if (requestPoolResult._tag === 'Err')
      return errorResponse(400, 'invalid_request_error', requestPoolResult.error)
    const requestPool = requestPoolResult.value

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
        .exec<{ job_id: string | null, repo: string | null, owner_run: string | null, sealed: number, expires_at: number }>(
          'SELECT job_id, repo, owner_run, sealed, expires_at FROM snapshot_bindings WHERE snapshot_id = ? LIMIT 1',
          snapshotId,
        )
        .toArray()[0]

      if (binding && binding.expires_at > nowSnap && binding.sealed === 1 && binding.job_id !== spec.id) {
        return errorResponse(409, 'conflict', 'Referenced snapshot is already sealed to another job.')
      }

      let storedRepo: string | null = binding?.repo ?? null
      let storedOwnerRun: string | null = binding?.owner_run ?? null
      let storedExpiresAt = binding?.expires_at ?? 0
      if (this.env.SNAPSHOTS) {
        const head = await this.readR2SnapshotMeta(this.env.SNAPSHOTS, snapshotId)
        if (!head)
          return errorResponse(404, 'not_found', 'Referenced snapshot was not found.')
        if (head.pool !== null && head.pool !== requestPool)
          return errorResponse(404, 'not_found', 'Referenced snapshot was not found.')
        storedRepo = head.repo ?? storedRepo
        storedOwnerRun = head.ownerRun ?? storedOwnerRun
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
      boundSnapshotId = snapshotId
      boundSnapshotRepo = storedRepo?.toLowerCase() ?? (auth.value._tag === 'Oidc' ? repoFull.toLowerCase() : null)
      boundSnapshotOwnerRun = storedOwnerRun ?? (auth.value._tag === 'Oidc' ? this.oidcOwnerRun(auth.value.identity) : null)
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
        .exec<{ job_id: string | null, sealed: number, expires_at: number }>(
          'SELECT job_id, sealed, expires_at FROM snapshot_bindings WHERE snapshot_id = ? LIMIT 1',
          boundSnapshotId,
        )
        .toArray()[0]
      if (liveBinding && liveBinding.expires_at <= now)
        return errorResponse(404, 'not_found', 'Referenced snapshot has expired.')
      if (liveBinding && liveBinding.sealed === 1 && liveBinding.job_id !== spec.id) {
        return errorResponse(409, 'conflict', 'Referenced snapshot is already sealed to another job.')
      }
      if (liveBinding) {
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
      else {
        this.ctx.storage.sql.exec(
          `INSERT INTO snapshot_bindings (snapshot_id, job_id, repo, owner_run, sealed, expires_at)
           VALUES (?, ?, ?, ?, 1, ?)`,
          boundSnapshotId,
          spec.id,
          boundSnapshotRepo,
          boundSnapshotOwnerRun,
          boundSnapshotExpiresAt,
        )
      }
    }
    const queuedEvent: JobEventPayload = {
      type: 'job.queued',
      repo: repoFull,
      trigger: spec.trigger,
      trustTier: spec.trustTier,
    }

    const jobOwnerRun = auth.value._tag === 'Oidc' ? this.oidcOwnerRun(auth.value.identity) : null

    this.ctx.storage.sql.exec(
      `INSERT INTO jobs (id, repo, trigger, trust_tier, backend, state, daemon_id, owner_run, spec_json, created_at, updated_at, last_seq)
       VALUES (?, ?, ?, ?, ?, 'queued', NULL, ?, ?, ?, ?, 1)`,
      spec.id,
      repoFull,
      spec.trigger,
      spec.trustTier,
      spec.backend,
      jobOwnerRun,
      JSON.stringify(spec),
      now,
      now,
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

    this.dispatchQueuedJobs()

    const current = this.getJob(spec.id)
    const state = (current?.state ?? 'queued') as JobState
    if (state === 'queued' && this.daemonBackoffUntil.size > 0) {
      const earliestBackoff = Math.min(...this.daemonBackoffUntil.values())
      if (Number.isFinite(earliestBackoff))
        await this.scheduleCleanupAlarm(earliestBackoff)
    }

    const dispatchableDaemons = this.listAuthenticatedDaemons().filter(daemon => !daemon.attachment.draining)
    const connectedWorkers = dispatchableDaemons.filter(daemon =>
      daemonMatchesJob(daemon.attachment.drivers, spec),
    ).length
    const incompatibleWorkers = connectedWorkers === 0
      ? dispatchableDaemons.filter(daemon =>
        daemonHasAnyReadyDriver(daemon.attachment.drivers),
      ).length
      : 0
    return jsonResponse({
      ok: true,
      jobId: spec.id,
      state,
      connectedWorkers,
      ...(incompatibleWorkers > 0 ? { incompatibleWorkers } : {}),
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
    const poolResult = parsePoolName(request.headers.get('x-pulld-pool') ?? url.searchParams.get('pool'))
    if (poolResult._tag === 'Err')
      return errorResponse(400, 'invalid_request_error', poolResult.error)

    const pair = new WebSocketPair()
    const client = pair[0]
    const server = pair[1]

    this.ctx.acceptWebSocket(server, ['daemon'])
    server.serializeAttachment({
      role: 'daemon',
      authenticated: false,
      pool: poolResult.value,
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
      authKind: auth.value._tag === 'Oidc' ? 'oidc' : 'secret',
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
      const secret = daemonSecret(this.env)
      const valid = await timingSafeTokenEqual(hello.token, secret)
      if (!valid) {
        sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Invalid bridge secret.' })
        safeClose(ws, UNAUTHORIZED_CLOSE_CODE, 'Invalid bridge secret.')
        return
      }

      if (hello.draining === true && this.isDrainingReconnectSuperseded(hello.daemonId, ws, hello.instanceId)) {
        sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Daemon connection superseded by a newer instance.' })
        safeClose(ws, DAEMON_SUPERSEDED_CLOSE_CODE, 'Superseded by newer daemon connection.')
        return
      }

      const nextAttachment: AuthenticatedDaemonAttachment = {
        role: 'daemon',
        authenticated: true,
        pool: attachment.pool,
        daemonId: hello.daemonId,
        ...(hello.instanceId !== undefined ? { instanceId: hello.instanceId } : {}),
        ...(hello.hostname !== undefined ? { hostname: hello.hostname } : {}),
        maxConcurrency: hello.maxConcurrency,
        drivers: hello.drivers,
        connectedAt: Date.now(),
        draining: hello.draining === true,
      }
      ws.serializeAttachment(nextAttachment)

      if (!sendDaemonFrame(ws, {
        _tag: 'RelayWelcome',
        version: PROTOCOL_VERSION,
        daemonId: hello.daemonId,
        pool: attachment.pool,
      })) {
        ws.serializeAttachment({
          role: 'daemon',
          authenticated: false,
          pool: attachment.pool,
        } satisfies DaemonSocketAttachment)
        safeClose(ws, 1011, 'Failed to send RelayWelcome.')
        return
      }

      this.upsertDaemonOwner(hello.daemonId, hello.instanceId, nextAttachment.draining)

      const evictedDuplicate = this.evictDuplicateDaemonSockets(hello.daemonId, ws)
      await this.reconcileReconnectedDaemon(ws, hello.daemonId, hello.activeJobIds, evictedDuplicate)
      this.dispatchQueuedJobs()
      return
    }

    if (frameResult._tag === 'Err') {
      sendDaemonFrame(ws, { _tag: 'RelayError', message: frameResult.error.message })
      return
    }

    const frame: DaemonToRelayFrame = frameResult.value
    switch (frame._tag) {
      case 'DaemonPong':
        return
      case 'DaemonHello': {
        const secret = daemonSecret(this.env)
        if (!(await timingSafeTokenEqual(frame.token, secret))) {
          sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Invalid bridge secret.' })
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
        ws.serializeAttachment({
          role: 'daemon',
          authenticated: true,
          pool: attachment.pool,
          daemonId: frame.daemonId,
          ...(nextInstanceId !== undefined ? { instanceId: nextInstanceId } : {}),
          ...(frame.hostname !== undefined ? { hostname: frame.hostname } : {}),
          maxConcurrency: frame.maxConcurrency,
          drivers: frame.drivers,
          connectedAt: attachment.connectedAt,
          draining: nextDraining,
        } satisfies AuthenticatedDaemonAttachment)
        this.upsertDaemonOwner(frame.daemonId, nextInstanceId, nextDraining)
        const evictedDuplicate = this.evictDuplicateDaemonSockets(frame.daemonId, ws)
        await this.reconcileReconnectedDaemon(ws, frame.daemonId, frame.activeJobIds, evictedDuplicate)
        this.dispatchQueuedJobs()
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
      case 'DaemonJobRejected': {
        await this.handleDaemonJobRejected(ws, attachment, frame.jobId, frame.reason)
        return
      }
      case 'DaemonEvent': {
        await this.handleDaemonEvent(ws, attachment, frame.jobId, frame.event)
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

  private requeueUnclaimedJobsForDaemon(daemonId: string): void {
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
    if (requeued)
      this.dispatchQueuedJobs()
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
    jobId: string,
    reason: 'draining' | 'at_capacity',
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
      const retryAt = Date.now() + CONCURRENCY_RETRY_DELAY_MS
      this.daemonBackoffUntil.set(attachment.daemonId, retryAt)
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
    this.dispatchQueuedJobs()
    if (reason === 'at_capacity' && this.hasQueuedJobs()) {
      const retryAt = this.daemonBackoffUntil.get(attachment.daemonId)
      if (retryAt !== undefined)
        await this.scheduleCleanupAlarm(retryAt)
    }
  }

  private async handleDaemonEvent(
    ws: WebSocket,
    attachment: AuthenticatedDaemonAttachment,
    jobId: string,
    payload: JobEventPayload,
  ): Promise<void> {
    const job = this.getJob(jobId)
    if (!job) {
      sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Unknown job.', jobId })
      return
    }

    if (job.daemon_id !== null && job.daemon_id !== attachment.daemonId) {
      sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Job is owned by another daemon.', jobId })
      return
    }

    if (isTerminalState(job.state)) {
      if (payload.type === 'job.completed' && !isConcurrencyRejectionMessage(payload.message)) {
        this.daemonBackoffUntil.delete(attachment.daemonId)
        this.dispatchQueuedJobs()
      }
      return
    }

    if (
      payload.type === 'job.completed'
      && payload.status === 'failed'
      && payload.usage === undefined
      && isConcurrencyRejectionMessage(payload.message)
    ) {
      const retryAt = Date.now() + CONCURRENCY_RETRY_DELAY_MS
      this.daemonBackoffUntil.set(attachment.daemonId, retryAt)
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
      this.dispatchQueuedJobs()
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
      this.daemonBackoffUntil.delete(attachment.daemonId)
    }

    const event = this.appendJobEvent(job, payload, nextState, nextDaemonId)
    this.broadcastToClients(jobId, { _tag: 'RelayEvent', event })

    if (payload.type === 'job.completed') {
      this.ctx.storage.sql.exec('DELETE FROM tool_channels WHERE job_id = ?', jobId)
      this.ctx.storage.sql.exec('DELETE FROM tool_pending_calls WHERE job_id = ?', jobId)
      this.ctx.storage.sql.exec('DELETE FROM tool_completed_calls WHERE job_id = ?', jobId)
      this.ctx.storage.sql.exec('DELETE FROM daemon_pending_frames WHERE job_id = ?', jobId)
      this.ctx.storage.sql.exec('DELETE FROM client_disconnects WHERE job_id = ?', jobId)
      await this.scheduleCleanupAlarm(event.ts + COMPLETED_JOB_TTL_MS)
      this.dispatchQueuedJobs()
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
    this.ctx.storage.sql.exec(
      'UPDATE jobs SET state = ?, daemon_id = ?, last_seq = ?, updated_at = ? WHERE id = ?',
      nextState,
      nextDaemonId,
      seq,
      ts,
      job.id,
    )
    return {
      ...payload,
      seq,
      ts,
      jobId: job.id,
    }
  }

  private async cancelJob(jobId: string, reason: string): Promise<JobState | null> {
    const job = this.getJob(jobId)
    if (!job)
      return null
    if (isTerminalState(job.state))
      return job.state

    const event = this.appendJobEvent(
      job,
      { type: 'job.completed', status: 'cancelled', message: reason },
      'cancelled',
      job.daemon_id,
    )
    this.broadcastToClients(jobId, { _tag: 'RelayEvent', event })

    if (job.daemon_id !== null) {
      const daemon = this.findDaemonSocket(job.daemon_id)
      if (daemon)
        sendDaemonFrame(daemon.socket, { _tag: 'JobCancel', jobId, reason })
    }

    this.ctx.storage.sql.exec('DELETE FROM tool_channels WHERE job_id = ?', jobId)
    this.ctx.storage.sql.exec('DELETE FROM tool_pending_calls WHERE job_id = ?', jobId)
    this.ctx.storage.sql.exec('DELETE FROM tool_completed_calls WHERE job_id = ?', jobId)
    this.ctx.storage.sql.exec('DELETE FROM daemon_pending_frames WHERE job_id = ?', jobId)
    this.ctx.storage.sql.exec('DELETE FROM client_disconnects WHERE job_id = ?', jobId)
    await this.scheduleCleanupAlarm(event.ts + COMPLETED_JOB_TTL_MS)
    this.dispatchQueuedJobs()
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
    daemonId: string,
    activeJobIds?: readonly string[],
    evictedDuplicate = false,
  ): Promise<void> {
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
      for (const job of runningJobs) {
        if (liveSet.has(job.id))
          continue
        const event = this.appendJobEvent(
          job,
          { type: 'job.completed', status: 'failed', message: missingReason },
          'failed',
          job.daemon_id,
        )
        latestTs = event.ts
        this.broadcastToClients(job.id, { _tag: 'RelayEvent', event })
        this.ctx.storage.sql.exec('DELETE FROM tool_channels WHERE job_id = ?', job.id)
        this.ctx.storage.sql.exec('DELETE FROM tool_pending_calls WHERE job_id = ?', job.id)
        this.ctx.storage.sql.exec('DELETE FROM tool_completed_calls WHERE job_id = ?', job.id)
        this.ctx.storage.sql.exec('DELETE FROM daemon_pending_frames WHERE job_id = ?', job.id)
        this.ctx.storage.sql.exec('DELETE FROM client_disconnects WHERE job_id = ?', job.id)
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
      this.ctx.storage.sql.exec('DELETE FROM tool_channels WHERE job_id = ?', job.id)
      this.ctx.storage.sql.exec('DELETE FROM tool_pending_calls WHERE job_id = ?', job.id)
      this.ctx.storage.sql.exec('DELETE FROM tool_completed_calls WHERE job_id = ?', job.id)
      this.ctx.storage.sql.exec('DELETE FROM daemon_pending_frames WHERE job_id = ?', job.id)
      this.ctx.storage.sql.exec('DELETE FROM client_disconnects WHERE job_id = ?', job.id)
    }

    await this.scheduleCleanupAlarm(latestTs + COMPLETED_JOB_TTL_MS)
  }

  private dispatchQueuedJobs(): void {
    const queuedJobs = this.ctx.storage.sql
      .exec<JobRow>('SELECT * FROM jobs WHERE state = \'queued\' ORDER BY created_at ASC')
      .toArray()
    if (queuedJobs.length === 0)
      return

    const now = Date.now()
    for (const [daemonId, until] of this.daemonBackoffUntil) {
      if (until <= now)
        this.daemonBackoffUntil.delete(daemonId)
    }

    let candidates = this.listAuthenticatedDaemons()
      .filter(c => !c.attachment.draining && (this.daemonBackoffUntil.get(c.attachment.daemonId) ?? 0) <= now)
    if (candidates.length === 0)
      return

    const activeCounts = this.getActiveJobCountsByDaemon()

    const parsedQueue: Array<{ row: JobRow, spec: JobSpec }> = []
    for (const row of queuedJobs) {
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

    for (const { row, spec } of parsedQueue) {
      while (candidates.length > 0) {
        const chosen = selectBestDaemon(candidates, activeCounts, spec)
        if (!chosen)
          break

        const resolvedBackend = resolveTargetBackendForSpec(spec)
        const assignedSpec = resolvedBackend !== 'auto' && spec.backend === 'auto'
          ? { ...spec, backend: resolvedBackend }
          : spec
        if (sendDaemonFrame(chosen.socket, { _tag: 'JobAssign', job: assignedSpec })) {
          const now = Date.now()
          this.ctx.storage.sql.exec(
            'UPDATE jobs SET state = \'running\', daemon_id = ?, updated_at = ? WHERE id = ?',
            chosen.attachment.daemonId,
            now,
            row.id,
          )
          activeCounts.set(chosen.attachment.daemonId, (activeCounts.get(chosen.attachment.daemonId) ?? 0) + 1)
          break
        }

        // Socket failed synchronously on send; close it and try another eligible daemon.
        safeClose(chosen.socket, 1011, 'Failed to send JobAssign.')
        candidates = candidates.filter(c => c.socket !== chosen.socket)
      }
    }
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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)

    if (!isKnownRoute(url.pathname))
      return errorResponse(404, 'not_found', 'Not found.')

    const pool = parsePoolName(request.headers.get('x-pulld-pool') ?? url.searchParams.get('pool'))
    if (pool._tag === 'Err')
      return errorResponse(400, 'invalid_request_error', pool.error)

    const stub = env.BRIDGE_RELAY.getByName(pool.value)
    return stub.fetch(request)
  },
} satisfies ExportedHandler<Env>
