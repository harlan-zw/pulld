import type {
  DaemonStatus,
  JobSpec,
  JobSummary,
  RelayToClientFrame,
  RelayToDaemonFrame,
} from '../src/protocol.ts'
import { createHmac, generateKeyPairSync } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_GITHUB_OIDC_ISSUER } from '../relay/src/oidc.ts'
import { SNAPSHOT_TTL_MS } from '../src/protocol.ts'

vi.mock('cloudflare:workers', () => {
  return {
    DurableObject: class DurableObject {
      ctx: unknown
      env: unknown
      constructor(ctx: unknown, env: unknown) {
        this.ctx = ctx
        this.env = env
      }
    },
  }
})

interface MockSocket {
  readyState: number
  received: string[]
  closeCode?: number
  closeReason?: string
  attachment: unknown
  peer: MockSocket | null
  send: (text: string) => void
  close: (code?: number, reason?: string) => void
  serializeAttachment: (value: unknown) => void
  deserializeAttachment: () => unknown
  frames: <T>() => T[]
}

function createMockSocketPair(): [MockSocket, MockSocket] {
  const makeSocket = (): MockSocket => ({
    readyState: WebSocket.OPEN,
    received: [],
    attachment: null,
    peer: null,
    send(text: string) {
      if (this.readyState !== WebSocket.OPEN)
        throw new Error('Socket is not open.')
      this.peer?.received.push(text)
    },
    close(code = 1000, reason = '') {
      this.readyState = WebSocket.CLOSED
      this.closeCode = code
      this.closeReason = reason
      if (this.peer) {
        this.peer.readyState = WebSocket.CLOSED
        this.peer.closeCode = code
        this.peer.closeReason = reason
      }
    },
    serializeAttachment(value: unknown) {
      this.attachment = structuredClone(value)
    },
    deserializeAttachment() {
      return structuredClone(this.attachment)
    },
    frames<T>(): T[] {
      return this.received.map(raw => JSON.parse(raw) as T)
    },
  })

  const client = makeSocket()
  const server = makeSocket()
  client.peer = server
  server.peer = client
  return [client, server]
}

interface RelayInstance {
  fetch: (request: Request) => Promise<Response & { webSocket?: MockSocket }>
  webSocketMessage: (ws: MockSocket, message: string | ArrayBuffer) => Promise<void>
  webSocketClose: (ws: MockSocket, code: number, reason: string) => Promise<void>
  webSocketError: (ws: MockSocket, error: unknown) => Promise<void>
  alarm: () => Promise<void>
}

interface RelayModule {
  BridgeRelay: new (ctx: unknown, env: unknown) => RelayInstance
  default: { fetch: (request: Request, env: unknown) => Promise<Response & { webSocket?: MockSocket }> }
}

const OriginalResponse = globalThis.Response
const OriginalWebSocketPair = (globalThis as unknown as Record<string, unknown>).WebSocketPair

function installCloudflareGlobals(): void {
  ;(globalThis as unknown as Record<string, unknown>).WebSocketPair = class MockWebSocketPair {
    0: MockSocket
    1: MockSocket
    constructor() {
      const [client, server] = createMockSocketPair()
      this[0] = client
      this[1] = server
    }
  }

  ;(globalThis as unknown as Record<string, unknown>).Response = class CloudflareCompatResponse extends OriginalResponse {
    webSocket?: MockSocket
    constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: MockSocket }) {
      if (init?.status === 101 && init.webSocket) {
        super(null, { status: 200, ...(init.headers !== undefined ? { headers: init.headers } : {}) })
        Object.defineProperty(this, 'status', { value: 101, enumerable: true })
        Object.defineProperty(this, 'ok', { value: false, enumerable: true })
        this.webSocket = init.webSocket
        return
      }
      super(body, init)
    }
  }
}

function restoreCloudflareGlobals(): void {
  globalThis.Response = OriginalResponse
  if (OriginalWebSocketPair === undefined)
    delete (globalThis as unknown as Record<string, unknown>).WebSocketPair
  else
    (globalThis as unknown as Record<string, unknown>).WebSocketPair = OriginalWebSocketPair
}

function createSqlStorageAdapter(db: DatabaseSync) {
  return {
    exec(query: string, ...bindings: unknown[]) {
      const normalized = bindings.map(arg => arg instanceof ArrayBuffer ? new Uint8Array(arg) : arg)
      const stmt = db.prepare(query)
      const rows = stmt.all(...(normalized as never[])).map((row) => {
        const out: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(row as Record<string, unknown>))
          out[key] = value instanceof Uint8Array ? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) : value
        return out
      })
      return {
        toArray: () => rows,
        one: () => rows[0],
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      }
    },
  }
}

interface MockR2Record {
  data: Uint8Array
  contentType: string
  customMetadata: Record<string, string>
  uploaded: Date
}

function createMockR2Bucket() {
  const store = new Map<string, MockR2Record>()
  return {
    store,
    async put(key: string, value: ArrayBuffer | ArrayBufferView, options?: {
      httpMetadata?: { contentType?: string }
      customMetadata?: Record<string, string>
    }) {
      const bytes = value instanceof Uint8Array
        ? new Uint8Array(value)
        : ArrayBuffer.isView(value)
          ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
          : new Uint8Array(value)
      store.set(key, {
        data: bytes,
        contentType: options?.httpMetadata?.contentType ?? 'application/octet-stream',
        customMetadata: { ...(options?.customMetadata ?? {}) },
        uploaded: new Date(Date.now()),
      })
      return { key }
    },
    async get(key: string) {
      const item = store.get(key)
      if (!item)
        return null
      return {
        key,
        httpMetadata: { contentType: item.contentType },
        customMetadata: item.customMetadata,
        uploaded: item.uploaded,
        async arrayBuffer() {
          return item.data.buffer.slice(item.data.byteOffset, item.data.byteOffset + item.data.byteLength)
        },
      }
    },
    async delete(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys]
      for (const k of list)
        store.delete(k)
    },
    async list() {
      return {
        objects: [...store.entries()].map(([key, item]) => ({
          key,
          customMetadata: item.customMetadata,
          uploaded: item.uploaded,
        })),
        truncated: false,
      }
    },
  }
}

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

function jsonBase64Url(value: unknown): string {
  return toBase64Url(new TextEncoder().encode(JSON.stringify(value)))
}

async function createRsaTestKey(kid: string) {
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
  return {
    kid,
    privateKey: pair.privateKey,
    jwk: {
      ...publicJwk,
      kid,
      use: 'sig',
      alg: 'RS256',
    },
  }
}

async function signJwt(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<string> {
  const signingInput = `${jsonBase64Url(header)}.${jsonBase64Url(payload)}`
  const sig = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    privateKey,
    new TextEncoder().encode(signingInput),
  )
  return `${signingInput}.${toBase64Url(new Uint8Array(sig))}`
}

const RELAY_ORIGIN = 'https://pulld-relay.example.workers.dev'
const BRIDGE_SECRET = 'super-secret-bridge-token'
const HEAD_SHA = 'a'.repeat(40)

function makeJobSpec(overrides: Partial<JobSpec> = {}): JobSpec {
  return {
    id: 'job_v1_test_01',
    repo: {
      owner: 'harlan-zw',
      name: 'pulld',
      headSha: HEAD_SHA,
      prNumber: 42,
    },
    trigger: 'pr_review',
    trustTier: 'untrusted',
    prompt: 'Review PR #42.',
    backend: 'auto',
    allowedOutputs: ['comment', 'post_review'],
    limits: {
      timeoutSec: 300,
    },
    ...overrides,
  }
}

async function createRelayHarness(envOverrides: Record<string, unknown> = {}) {
  installCloudflareGlobals()
  const relayModulePath: string = '../relay/src/index.ts'
  const relayModule = await import(relayModulePath) as RelayModule

  const db = new DatabaseSync(':memory:')
  const sockets: Array<{ ws: MockSocket, tags: string[] }> = []
  const waitUntilPromises: Array<Promise<unknown>> = []
  let alarmTs: number | null = null

  const ctx = {
    storage: {
      sql: createSqlStorageAdapter(db),
      getAlarm: async () => alarmTs,
      setAlarm: async (ts: number) => { alarmTs = ts },
    },
    waitUntil(promise: Promise<unknown>) {
      waitUntilPromises.push(promise)
    },
    acceptWebSocket(ws: MockSocket, tags: string[] = []) {
      sockets.push({ ws, tags })
    },
    getWebSockets(tag?: string) {
      return sockets
        .filter(entry => !tag || entry.tags.includes(tag))
        .map(entry => entry.ws)
    },
  }

  let relay!: RelayInstance
  const env: Record<string, unknown> = {
    PULLD_BRIDGE_SECRET: BRIDGE_SECRET,
    PULLD_OIDC_ALLOWED_REPOS: 'harlan-zw/pulld,harlan-zw/mdream',
    PULLD_OIDC_ALLOWED_TRUSTED_ACTORS: 'harlan-zw',
    ...envOverrides,
    BRIDGE_RELAY: {
      getByName: () => relay,
    },
  }

  relay = new relayModule.BridgeRelay(ctx, env)

  return {
    db,
    ctx,
    env,
    get relay() { return relay },
    getAlarm: () => alarmTs,
    async flushWaitUntil() {
      while (waitUntilPromises.length > 0) {
        const batch = waitUntilPromises.splice(0, waitUntilPromises.length)
        await Promise.allSettled(batch)
      }
    },
    simulateHibernation() {
      // Instantiate a fresh BridgeRelay over the exact same SQLite DB and serialized socket attachments.
      relay = new relayModule.BridgeRelay(ctx, env)
      return relay
    },
    fetch: (path: string, init?: RequestInit) =>
      relayModule.default.fetch(new Request(`${RELAY_ORIGIN}${path}`, init), env),
    async connectDaemon(opts: {
      daemonId?: string
      hostname?: string
      pool?: string
      maxConcurrency?: number
      laneLimits?: { review?: number, patch?: number }
      pausedLanes?: Array<'review' | 'patch'>
      pauseReason?: string
      drivers?: Array<{ kind: 'claude' | 'codex' | 'agy' | 'opencode', id: string, ready: boolean, detail?: string, trustTiers?: Array<'trusted' | 'untrusted'> }>
      token?: string
      activeJobIds?: string[]
      activeJobTokens?: Record<string, string>
    } = {}) {
      const wsPath = opts.pool ? `/ws/daemon?pool=${encodeURIComponent(opts.pool)}` : '/ws/daemon'
      const res = await relayModule.default.fetch(
        new Request(`${RELAY_ORIGIN}${wsPath}`, {
          method: 'GET',
          headers: { upgrade: 'websocket' },
        }),
        env,
      )
      expect(res.status).toBe(101)
      const client = res.webSocket!
      const server = client.peer!

      await relay.webSocketMessage(server, JSON.stringify({
        _tag: 'DaemonHello',
        version: 1,
        token: opts.token ?? BRIDGE_SECRET,
        daemonId: opts.daemonId ?? 'daemon-alpha',
        hostname: opts.hostname ?? 'mac-studio',
        maxConcurrency: opts.maxConcurrency ?? 2,
        drivers: opts.drivers ?? [{ kind: 'claude', id: 'claude-code', ready: true }],
        ...(opts.activeJobIds !== undefined ? { activeJobIds: opts.activeJobIds } : {}),
        ...(opts.activeJobTokens !== undefined ? { activeJobTokens: opts.activeJobTokens } : {}),
        ...(opts.laneLimits !== undefined ? { laneLimits: opts.laneLimits } : {}),
        ...(opts.pausedLanes !== undefined ? { pausedLanes: opts.pausedLanes } : {}),
        ...(opts.pauseReason !== undefined ? { pauseReason: opts.pauseReason } : {}),
      }))

      return {
        client,
        server,
        send: (frame: unknown) => relay.webSocketMessage(server, JSON.stringify(frame)),
        close: (code = 1000, reason = '') => relay.webSocketClose(server, code, reason),
        frames: () => client.frames<RelayToDaemonFrame>(),
      }
    },
    async connectClient(path: string, headers: Record<string, string> = {}) {
      const res = await relayModule.default.fetch(
        new Request(`${RELAY_ORIGIN}${path}`, {
          method: 'GET',
          headers: { upgrade: 'websocket', ...headers },
        }),
        env,
      )
      if (res.status !== 101)
        return { res, client: null, server: null }
      const client = res.webSocket!
      const server = client.peer!
      return {
        res,
        client,
        server,
        send: (frame: unknown) => relay.webSocketMessage(server, JSON.stringify(frame)),
        close: (code = 1000, reason = '') => relay.webSocketClose(server, code, reason),
        frames: () => client.frames<RelayToClientFrame>(),
      }
    },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  restoreCloudflareGlobals()
})

describe('cloudflare DO Relay v1', () => {
  it('preserves GET /health compatibility shape and serves GET /v1/ps', async () => {
    const h = await createRelayHarness()

    const initialHealth = await h.fetch('/health')
    expect(initialHealth.status).toBe(200)
    expect(await initialHealth.json()).toEqual({
      ok: true,
      connectedWorkers: 0,
      activeJobs: 0,
      providers: [],
    })

    // Unauthenticated /v1/ps is rejected
    const unauthPs = await h.fetch('/v1/ps')
    expect(unauthPs.status).toBe(401)

    const daemon = await h.connectDaemon({
      daemonId: 'daemon-1',
      hostname: 'devbox',
      maxConcurrency: 3,
      drivers: [
        { kind: 'claude', id: 'claude-code', ready: true },
        { kind: 'codex', id: 'codex-cli', ready: false, detail: 'not logged in' },
      ],
    })
    expect(daemon.frames()).toEqual([
      { _tag: 'RelayWelcome', version: 1, daemonId: 'daemon-1', pool: 'default', capabilities: ['round_ready'] },
    ])

    const connectedHealth = await h.fetch('/health')
    expect(await connectedHealth.json()).toEqual({
      ok: true,
      connectedWorkers: 1,
      activeJobs: 0,
      providers: [
        { kind: 'claude', id: 'claude-code', ready: true },
        { kind: 'codex', id: 'codex-cli', ready: false, detail: 'not logged in' },
      ],
    })

    // Create a job; health activeJobs increments and /v1/ps lists daemon and job
    const createRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_health_01', backend: 'claude' })),
    })
    expect(createRes.status).toBe(201)
    const createJson = await createRes.json() as { ok: boolean, connectedWorkers?: number }
    expect(createJson.connectedWorkers).toBe(1)

    // Backend-incompatible job sees connectedWorkers === 0 even though claude daemon is online
    const codexRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_health_codex_01', backend: 'codex' })),
    })
    expect(codexRes.status).toBe(201)
    const codexJson = await codexRes.json() as { ok: boolean, state?: string, connectedWorkers?: number }
    expect(codexJson.state).toBe('queued')
    expect(codexJson.connectedWorkers).toBe(0)

    // Auto backend sees the claude-ready daemon as compatible (connectedWorkers === 1)
    const autoRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_health_auto_01', backend: 'auto' })),
    })
    expect(autoRes.status).toBe(201)
    const autoJson = await autoRes.json() as { ok: boolean, connectedWorkers?: number }
    expect(autoJson.connectedWorkers).toBe(1)

    const runningHealth = await h.fetch('/health')
    const healthJson = await runningHealth.json() as { ok: boolean, connectedWorkers: number, activeJobs: number }
    expect(healthJson.ok).toBe(true)
    expect(healthJson.connectedWorkers).toBe(1)
    expect(healthJson.activeJobs).toBe(2)

    const psRes = await h.fetch('/v1/ps', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })
    expect(psRes.status).toBe(200)
    const ps = await psRes.json() as { ok: boolean, daemons: DaemonStatus[], jobs: JobSummary[] }
    expect(ps.ok).toBe(true)
    expect(ps.daemons).toHaveLength(1)
    expect(ps.daemons[0]!.daemonId).toBe('daemon-1')
    expect(ps.daemons[0]!.activeJobs).toBe(2)
    expect(ps.jobs).toHaveLength(3)
    expect(ps.jobs.find(j => j.id === 'job_health_01')?.state).toBe('running')
    expect(ps.jobs.find(j => j.id === 'job_health_codex_01')?.state).toBe('queued')
    expect(ps.jobs.find(j => j.id === 'job_health_auto_01')?.state).toBe('running')
  })

  it('exposes daemon lane pause state and reason on /v1/ps and updates it from DaemonLanes frames', async () => {
    const h = await createRelayHarness()
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-paused',
      pausedLanes: ['review', 'patch'],
      pauseReason: 'All ready providers reached their usage limit.',
    })

    const readDaemon = async () => {
      const psRes = await h.fetch('/v1/ps', {
        headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
      })
      expect(psRes.status).toBe(200)
      const ps = await psRes.json() as { ok: boolean, daemons: DaemonStatus[] }
      expect(ps.ok).toBe(true)
      return ps.daemons[0]!
    }

    expect(await readDaemon()).toMatchObject({
      daemonId: 'daemon-paused',
      pausedLanes: ['review', 'patch'],
      pauseReason: 'All ready providers reached their usage limit.',
    })

    await daemon.send({ _tag: 'DaemonLanes', pausedLanes: ['patch'] })
    let current = await readDaemon()
    expect(current.pausedLanes).toEqual(['patch'])
    expect(current.pauseReason).toBeUndefined()

    await daemon.send({ _tag: 'DaemonLanes', pausedLanes: ['patch'], pauseReason: 'Manual pause' })
    current = await readDaemon()
    expect(current.pausedLanes).toEqual(['patch'])
    expect(current.pauseReason).toBe('Manual pause')

    await daemon.send({ _tag: 'DaemonLanes', pausedLanes: [] })
    current = await readDaemon()
    expect(current.pausedLanes).toEqual([])
    expect(current.pauseReason).toBeUndefined()
  })

  it('counts the matching daemons that paused the lane of a queued job', async () => {
    const h = await createRelayHarness()
    const paused = await h.connectDaemon({ daemonId: 'daemon-paused', pausedLanes: ['review'] })
    const register = async (id: string) => {
      const res = await h.fetch('/v1/jobs', {
        method: 'POST',
        headers: { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
        body: JSON.stringify(makeJobSpec({ id })),
      })
      expect(res.status).toBe(201)
      return await res.json() as { state: string, connectedWorkers: number, pausedWorkers?: number, pauseReason?: string }
    }

    const byPerson = await register('job_paused_01')
    expect(byPerson).toMatchObject({ state: 'queued', connectedWorkers: 1, pausedWorkers: 1 })
    expect(byPerson.pauseReason).toBeUndefined()

    await paused.send({ _tag: 'DaemonLanes', pausedLanes: ['review', 'patch'], pauseReason: 'All ready providers reached their usage limit.' })
    expect(await register('job_paused_02')).toMatchObject({ pausedWorkers: 1, pauseReason: 'All ready providers reached their usage limit.' })

    await paused.send({ _tag: 'DaemonLanes', pausedLanes: ['patch'], pauseReason: 'All ready providers reached their usage limit.' })
    const ready = await register('job_paused_03')
    expect(ready.pausedWorkers).toBeUndefined()
    expect(ready.pauseReason).toBeUndefined()
  })

  it('reports connectedWorkers === 0 for auto jobs when connected daemons have no ready drivers', async () => {
    const h = await createRelayHarness()
    await h.connectDaemon({
      daemonId: 'daemon-unready',
      maxConcurrency: 2,
      drivers: [
        { kind: 'claude', id: 'claude-code', ready: false, detail: 'auth expired' },
        { kind: 'codex', id: 'codex-cli', ready: false, detail: 'not logged in' },
      ],
    })

    const res = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_no_ready_01', backend: 'auto' })),
    })
    expect(res.status).toBe(201)
    const body = await res.json() as { ok: boolean, state?: string, connectedWorkers?: number }
    expect(body.state).toBe('queued')
    expect(body.connectedWorkers).toBe(0)
  })

  it('stores and retrieves chunked SQLite snapshots, enforces 15m TTL expiry, and supports optional R2 bucket', async () => {
    let fakeNow = 1_750_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)

    const h = await createRelayHarness()

    // Multi-chunk binary payload (> 512 KiB so SQLite chunking spans 2 chunks)
    const payload = new Uint8Array(600 * 1024)
    for (let i = 0; i < payload.byteLength; i++)
      payload[i] = i & 0xFF

    const putRes = await h.fetch('/v1/snapshots/snap_chunked_01', {
      method: 'PUT',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/gzip',
      },
      body: payload,
    })
    expect(putRes.status).toBe(201)
    const putJson = await putRes.json() as { ok: boolean, id: string, bytes: number, expiresAt: number }
    expect(putJson).toEqual({
      ok: true,
      id: 'snap_chunked_01',
      bytes: payload.byteLength,
      expiresAt: fakeNow + SNAPSHOT_TTL_MS,
    })
    expect(h.getAlarm()).toBe(fakeNow + SNAPSHOT_TTL_MS)

    // Verify 2 chunks exist in DO SQLite
    const chunkCount = h.db.prepare('SELECT COUNT(*) AS c FROM snapshots WHERE id = ?').get('snap_chunked_01') as { c: number }
    expect(chunkCount.c).toBe(2)

    // Download before expiry returns exact byte-for-byte content
    const getRes = await h.fetch('/v1/snapshots/snap_chunked_01', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })
    expect(getRes.status).toBe(200)
    expect(getRes.headers.get('content-type')).toBe('application/gzip')
    const downloaded = new Uint8Array(await getRes.arrayBuffer())
    expect(downloaded.byteLength).toBe(payload.byteLength)
    expect(downloaded[0]).toBe(payload[0])
    expect(downloaded[512 * 1024]).toBe(payload[512 * 1024])
    expect(downloaded[payload.byteLength - 1]).toBe(payload[payload.byteLength - 1])

    // Advance past 15m TTL -> GET returns 404 and purges expired rows
    fakeNow += SNAPSHOT_TTL_MS + 1
    const expiredGet = await h.fetch('/v1/snapshots/snap_chunked_01', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })
    expect(expiredGet.status).toBe(404)

    // Upload a second snapshot and prove alarm() purges it after expiry
    const putRes2 = await h.fetch('/v1/snapshots/snap_alarm_02', {
      method: 'PUT',
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
      body: new Uint8Array([10, 20, 30]),
    })
    expect(putRes2.status).toBe(201)
    fakeNow += SNAPSHOT_TTL_MS + 10
    await h.relay.alarm()
    const remaining = h.db.prepare('SELECT COUNT(*) AS c FROM snapshots').get() as { c: number }
    expect(remaining.c).toBe(0)

    // Optional R2 bucket path
    const mockR2 = createMockR2Bucket()
    const r2Harness = await createRelayHarness({ SNAPSHOTS: mockR2 })
    const r2Put = await r2Harness.fetch('/v1/snapshots/snap_r2_01', {
      method: 'PUT',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/octet-stream',
      },
      body: new Uint8Array([1, 2, 3, 4]),
    })
    expect(r2Put.status).toBe(201)
    expect(mockR2.store.has('snap_r2_01')).toBe(true)

    const r2Get = await r2Harness.fetch('/v1/snapshots/snap_r2_01', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })
    expect(r2Get.status).toBe(200)
    expect([...new Uint8Array(await r2Get.arrayBuffer())]).toEqual([1, 2, 3, 4])

    fakeNow += SNAPSHOT_TTL_MS + 10
    await r2Harness.relay.alarm()
    expect(mockR2.store.size).toBe(0)
  })

  it('enforces OIDC trustTier downgrade, output clamping, and repository mismatch 403 on POST /v1/jobs', async () => {
    const key = await createRsaTestKey('v1-oidc-trust')
    const mergeSha = '9'.repeat(40)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/.well-known/jwks')) {
        return new Response(JSON.stringify({ keys: [key.jwk] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (String(url).includes(`/commits/${mergeSha}`)) {
        return new Response(JSON.stringify({
          sha: mergeSha,
          parents: [{ sha: 'b'.repeat(40) }, { sha: HEAD_SHA }],
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error(`Unexpected fetch: ${String(url)}`)
    })

    const h = await createRelayHarness()
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-trust',
      maxConcurrency: 4,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
    })

    const nowSec = Math.floor(Date.now() / 1000)
    const baseClaims = {
      iss: DEFAULT_GITHUB_OIDC_ISSUER,
      sub: 'repo:harlan-zw/pulld:pull_request',
      aud: RELAY_ORIGIN,
      exp: nowSec + 300,
      nbf: nowSec - 10,
      iat: nowSec - 10,
      repository: 'harlan-zw/pulld',
      repository_owner: 'harlan-zw',
    }

    // 1. Untrusted actor requesting trusted tier + privileged outputs gets downgraded and clamped
    const untrustedJwt = await signJwt(
      key.privateKey,
      { alg: 'RS256', kid: key.kid },
      { ...baseClaims, event_name: 'pull_request', ref: 'refs/pull/42/merge', sha: mergeSha, actor: 'fork-stranger', head_ref: 'evil-pr' },
    )
    const downgradedRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${untrustedJwt}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_downgraded_01',
        trustTier: 'trusted',
        allowedOutputs: ['comment', 'post_review', 'propose_patch', 'set_labels', 'create_issue'],
      })),
    })
    expect(downgradedRes.status).toBe(201)
    const downgradedJson = await downgradedRes.json() as {
      ok: boolean
      jobId: string
      trustTier: string
      allowedOutputs: string[]
    }
    expect(downgradedJson.trustTier).toBe('untrusted')
    expect(downgradedJson.allowedOutputs).toEqual(['comment', 'post_review'])

    // Verify daemon also received the downgraded spec in JobAssign
    const assignedFrames = daemon.frames().filter(f => f._tag === 'JobAssign')
    expect(assignedFrames).toHaveLength(1)
    expect(assignedFrames[0]!.job.trustTier).toBe('untrusted')
    expect(assignedFrames[0]!.job.allowedOutputs).toEqual(['comment', 'post_review'])

    // 2. Trusted actor retains trusted tier and privileged outputs
    const trustedJwt = await signJwt(
      key.privateKey,
      { alg: 'RS256', kid: key.kid },
      { ...baseClaims, event_name: 'issue_comment', actor: 'harlan-zw' },
    )
    const trustedRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${trustedJwt}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_trusted_02',
        trigger: 'issue_comment',
        trustTier: 'trusted',
        allowedOutputs: ['comment', 'propose_patch'],
      })),
    })
    expect(trustedRes.status).toBe(201)
    const trustedJson = await trustedRes.json() as { trustTier: string, allowedOutputs: string[] }
    expect(trustedJson.trustTier).toBe('trusted')
    expect(trustedJson.allowedOutputs).toEqual(['comment', 'propose_patch'])

    // 3. Repository mismatch returns 403
    const mismatchRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${trustedJwt}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_repo_mismatch',
        repo: { owner: 'harlan-zw', name: 'mdream', headSha: HEAD_SHA },
      })),
    })
    expect(mismatchRes.status).toBe(403)
  })

  it('runs full dual-WS flow with afterSeq replay, hibernation survival, and ClientVerifyResult -> JobVerifyFeedback', async () => {
    const h = await createRelayHarness()

    // 1. Queue job before any daemon connects
    const createRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_stream_01',
        trustTier: 'trusted',
        allowedOutputs: ['comment', 'propose_patch'],
        limits: { timeoutSec: 600, maxVerifyRounds: 2 },
      })),
    })
    expect(createRes.status).toBe(201)
    const created = await createRes.json() as { state: string, wsPath: string }
    expect(created.state).toBe('queued')
    expect(created.wsPath).toBe('/ws/client?jobId=job_stream_01')

    // 2. Daemon connects -> receives RelayWelcome and immediate JobAssign
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-stream',
      maxConcurrency: 1,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
    })
    expect(daemon.frames().map(f => f._tag)).toEqual(['RelayWelcome', 'JobAssign'])

    // 3. Query-string token is rejected (401); Client 1 subscribes via Authorization header -> gets seq 1 (job.queued) + RelayReplayDone
    const rejectedQueryToken = await h.connectClient(`/ws/client?jobId=job_stream_01&token=${encodeURIComponent(BRIDGE_SECRET)}`)
    expect(rejectedQueryToken.res.status).toBe(401)
    const client1 = await h.connectClient('/ws/client?jobId=job_stream_01', {
      authorization: `Bearer ${BRIDGE_SECRET}`,
    })
    expect(client1.res.status).toBe(101)
    expect(client1.frames!()).toHaveLength(2)
    expect(client1.frames!()[0]).toMatchObject({
      _tag: 'RelayEvent',
      event: { seq: 1, jobId: 'job_stream_01', type: 'job.queued' },
    })
    expect(client1.frames!()[1]).toEqual({
      _tag: 'RelayReplayDone',
      jobId: 'job_stream_01',
      lastSeq: 1,
      state: 'running',
    })

    // 4. Daemon streams job.claimed (seq 2), agent.log (seq 3), job.proposal (seq 4)
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: 'job_stream_01',
      event: { type: 'job.claimed', daemonId: 'daemon-stream', backend: 'claude', model: 'claude-sonnet' },
    })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: 'job_stream_01',
      event: { type: 'agent.log', stream: 'tool', summary: 'Running vitest' },
    })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: 'job_stream_01',
      event: {
        type: 'job.proposal',
        round: 1,
        proposal: {
          type: 'propose_patch',
          title: 'Fix bug',
          body: 'Fixes regression',
          diff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n',
        },
      },
    })

    const liveSeqs = client1.frames!()
      .filter((f): f is Extract<RelayToClientFrame, { _tag: 'RelayEvent' }> => f._tag === 'RelayEvent')
      .map(f => f.event.seq)
    expect(liveSeqs).toEqual([1, 2, 3, 4])

    // 5. Simulate DO hibernation + Client 2 reconnecting with afterSeq: 2 -> replays EXACTLY seq 3 & 4 with zero gaps
    h.simulateHibernation()
    const client2 = await h.connectClient('/ws/client', {
      authorization: `Bearer ${BRIDGE_SECRET}`,
    })
    expect(client2.res.status).toBe(101)
    await client2.send!({
      _tag: 'ClientSubscribe',
      jobId: 'job_stream_01',
      afterSeq: 2,
    })

    const replayed = client2.frames!()
    expect(replayed).toHaveLength(3)
    expect(replayed[0]).toMatchObject({ _tag: 'RelayEvent', event: { seq: 3, type: 'agent.log' } })
    expect(replayed[1]).toMatchObject({ _tag: 'RelayEvent', event: { seq: 4, type: 'job.proposal', round: 1 } })
    expect(replayed[2]).toEqual({
      _tag: 'RelayReplayDone',
      jobId: 'job_stream_01',
      lastSeq: 4,
      state: 'running',
    })

    // 6. Client 2 sends ClientVerifyResult -> persisted as seq 5, broadcast to clients, AND forwarded as JobVerifyFeedback to daemon!
    await client2.send!({
      _tag: 'ClientVerifyResult',
      jobId: 'job_stream_01',
      round: 1,
      passed: false,
      outputTail: 'FAIL test/foo.test.ts: expected 2 to be 3',
    })

    const daemonFeedback = daemon.frames().find(f => f._tag === 'JobVerifyFeedback')
    expect(daemonFeedback).toEqual({
      _tag: 'JobVerifyFeedback',
      jobId: 'job_stream_01',
      round: 1,
      passed: false,
      outputTail: 'FAIL test/foo.test.ts: expected 2 to be 3',
    })

    const client2EventsAfterVerify = client2.frames!()
      .filter((f): f is Extract<RelayToClientFrame, { _tag: 'RelayEvent' }> => f._tag === 'RelayEvent')
    expect(client2EventsAfterVerify.at(-1)).toMatchObject({
      _tag: 'RelayEvent',
      event: { seq: 5, type: 'job.verify_result', round: 1, passed: false },
    })

    // 7. Daemon completes job -> seq 6 broadcast and activeJobs returns to 0
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: 'job_stream_01',
      event: { type: 'job.completed', status: 'succeeded', message: 'All checks passed.' },
    })

    const healthAfter = await (await h.fetch('/health')).json() as { activeJobs: number }
    expect(healthAfter.activeJobs).toBe(0)
    expect(client2.frames!().at(-1)).toMatchObject({
      _tag: 'RelayEvent',
      event: { seq: 6, type: 'job.completed', status: 'succeeded' },
    })
  })

  it('cancels job on daemon when cancelOnDisconnect client drops, on HTTP cancel, and marks failed on daemon disconnect', async () => {
    const h = await createRelayHarness()
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-cancel',
      maxConcurrency: 3,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
    })

    // Case A: cancelOnDisconnect grants a 30s reconnect grace window, then cancels running job once grace expires
    await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_cancel_drop' })),
    })

    const actionsClient = await h.connectClient(
      '/ws/client?jobId=job_cancel_drop&cancelOnDisconnect=true',
      { authorization: `Bearer ${BRIDGE_SECRET}` },
    )
    expect(actionsClient.res.status).toBe(101)

    vi.useFakeTimers()
    try {
      await actionsClient.close!(1001, 'GitHub Actions step cancelled')

      // Still alive during the 30s reconnect grace window
      expect(daemon.frames().find(f => f._tag === 'JobCancel' && f.jobId === 'job_cancel_drop')).toBeUndefined()

      vi.advanceTimersByTime(31_000)
      await h.relay.alarm()

      const cancelFrame = daemon.frames().find(f => f._tag === 'JobCancel' && f.jobId === 'job_cancel_drop')
      expect(cancelFrame).toEqual({
        _tag: 'JobCancel',
        jobId: 'job_cancel_drop',
        reason: 'Client disconnected.',
      })
    }
    finally {
      vi.useRealTimers()
    }

    // Case B: POST /v1/jobs/:id/cancel cancels job and notifies both daemon and subscribed client
    await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_http_cancel' })),
    })
    const watcher = await h.connectClient(
      '/ws/client?jobId=job_http_cancel',
      { authorization: `Bearer ${BRIDGE_SECRET}` },
    )

    const cancelRes = await h.fetch('/v1/jobs/job_http_cancel/cancel', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ reason: 'Manual stop' }),
    })
    expect(cancelRes.status).toBe(200)
    expect(await cancelRes.json()).toEqual({ ok: true, jobId: 'job_http_cancel', state: 'cancelled' })

    expect(daemon.frames().find(f => f._tag === 'JobCancel' && f.jobId === 'job_http_cancel')).toEqual({
      _tag: 'JobCancel',
      jobId: 'job_http_cancel',
      reason: 'Manual stop',
    })
    expect(watcher.frames!().at(-1)).toMatchObject({
      _tag: 'RelayEvent',
      event: { type: 'job.completed', status: 'cancelled', message: 'Manual stop' },
    })

    // Case C: Daemon disconnect grants a 30s grace window, then fails jobs once the grace alarm expires
    await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_daemon_drop' })),
    })
    const observer = await h.connectClient(
      '/ws/client?jobId=job_daemon_drop',
      { authorization: `Bearer ${BRIDGE_SECRET}` },
    )

    vi.useFakeTimers()
    try {
      await daemon.close(1006, 'Network lost')

      // Still alive during the 30s reconnect grace window.
      expect(observer.frames!().some(f => f._tag === 'RelayEvent' && f.event.type === 'job.completed')).toBe(false)

      vi.advanceTimersByTime(31_000)
      await h.relay.alarm()

      expect(observer.frames!().at(-1)).toMatchObject({
        _tag: 'RelayEvent',
        event: { type: 'job.completed', status: 'failed', message: 'Daemon disconnected.' },
      })
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('preserves running jobs across cancelOnDisconnect client reconnect within grace and rebinds pending tool calls after auth', async () => {
    const h = await createRelayHarness()
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-client-grace',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
    })

    const createdRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_client_grace',
        trustTier: 'trusted',
        allowedTools: ['pr-list'],
      })),
    })
    expect(createdRes.status).toBe(201)
    const created = await createdRes.json() as { toolClientToken?: string }
    expect(typeof created.toolClientToken).toBe('string')

    const client1 = await h.connectClient(
      '/ws/client?jobId=job_client_grace&cancelOnDisconnect=1',
      { authorization: `Bearer ${BRIDGE_SECRET}` },
    )
    await client1.send!({
      _tag: 'ClientSubscribe',
      jobId: 'job_client_grace',
      afterSeq: 0,
      cancelOnDisconnect: true,
      supportsTools: true,
      toolClientToken: created.toolClientToken,
    })

    // Daemon dispatches a tool request to client1
    await daemon.send({
      _tag: 'ToolRequest',
      type: 'tool.request',
      jobId: 'job_client_grace',
      callId: 'call_reconnect_1',
      tool: 'pr-list',
      args: {},
    })
    expect(client1.frames!().some(f => f._tag === 'ToolRequest' && f.callId === 'call_reconnect_1')).toBe(true)

    vi.useFakeTimers()
    try {
      // Client1 drops mid-tool and mid-verify
      await client1.close!(1006, 'Idle edge disconnect')
      vi.advanceTimersByTime(10_000)

      // Job must NOT be cancelled during grace window
      expect(daemon.frames().some(f => f._tag === 'JobCancel' && f.jobId === 'job_client_grace')).toBe(false)

      // Replacement client2 reconnects within grace, re-authenticates tool channel, and flushes queued ToolResult + ClientVerifyResult
      const client2 = await h.connectClient(
        '/ws/client?jobId=job_client_grace&afterSeq=0&cancelOnDisconnect=1',
        { authorization: `Bearer ${BRIDGE_SECRET}` },
      )
      await client2.send!({
        _tag: 'ClientSubscribe',
        jobId: 'job_client_grace',
        afterSeq: 0,
        cancelOnDisconnect: true,
        supportsTools: true,
        toolClientToken: created.toolClientToken,
      })
      expect(client2.frames!().some(f => f._tag === 'RelayReplayDone' && f.toolsBound === true)).toBe(true)
      await client2.send!({
        _tag: 'ToolResult',
        type: 'tool.result',
        jobId: 'job_client_grace',
        callId: 'call_reconnect_1',
        ok: true,
        output: '[{"number":1}]',
      })
      await client2.send!({
        _tag: 'ClientVerifyResult',
        jobId: 'job_client_grace',
        round: 1,
        passed: true,
        outputTail: 'tests passed',
      })

      // Grace alarm later fires but client2 is active -> must NOT cancel
      vi.advanceTimersByTime(31_000)
      await h.relay.alarm()

      expect(daemon.frames().some(f => f._tag === 'JobCancel' && f.jobId === 'job_client_grace')).toBe(false)
      expect(daemon.frames().some(f => f._tag === 'ToolResult' && f.callId === 'call_reconnect_1' && f.ok === true)).toBe(true)
      expect(daemon.frames().some(f => f._tag === 'JobVerifyFeedback' && f.jobId === 'job_client_grace' && f.passed === true)).toBe(true)
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('preserves running jobs across brief daemon reconnects, flushes buffered verify frames, and fails lost jobs on daemon restart', async () => {
    const h = await createRelayHarness()
    const daemon1 = await h.connectDaemon({ daemonId: 'worker-grace', maxConcurrency: 2 })

    await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_survives_ws_recycle' })),
    })

    const observer = await h.connectClient(
      '/ws/client?jobId=job_survives_ws_recycle',
      { authorization: `Bearer ${BRIDGE_SECRET}` },
    )

    // Brief WS recycle: daemon disconnects while client sends verify feedback.
    await daemon1.close(1006, 'Cloudflare WS recycle')
    await observer.send!({
      _tag: 'ClientVerifyResult',
      jobId: 'job_survives_ws_recycle',
      round: 1,
      passed: false,
      outputTail: 'AssertionError: expected 1 to be 2',
    })

    const assignFrame1 = daemon1.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.id === 'job_survives_ws_recycle')!
    expect(assignFrame1?.snapshotToken).toBeTruthy()

    // Daemon reconnects with activeJobIds AND activeJobTokens proof for the job.
    const daemon2 = await h.connectDaemon({
      daemonId: 'worker-grace',
      maxConcurrency: 2,
      activeJobIds: ['job_survives_ws_recycle'],
      activeJobTokens: { job_survives_ws_recycle: assignFrame1.snapshotToken! },
    })

    expect(daemon2.frames().some(
      f => f._tag === 'JobVerifyFeedback' && f.jobId === 'job_survives_ws_recycle' && f.round === 1,
    )).toBe(true)

    // Daemon completes the job on the reconnected socket.
    await daemon2.send({
      _tag: 'DaemonEvent',
      jobId: 'job_survives_ws_recycle',
      event: { type: 'job.completed', status: 'succeeded' },
    })
    expect(observer.frames!().at(-1)).toMatchObject({
      _tag: 'RelayEvent',
      event: { type: 'job.completed', status: 'succeeded' },
    })

    // Now simulate an actual daemon restart where activeJobIds is empty.
    await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_lost_on_restart' })),
    })
    const observer2 = await h.connectClient(
      '/ws/client?jobId=job_lost_on_restart',
      { authorization: `Bearer ${BRIDGE_SECRET}` },
    )
    await daemon2.close(1006, 'Daemon restarted')

    const daemon3 = await h.connectDaemon({
      daemonId: 'worker-grace',
      maxConcurrency: 2,
      activeJobIds: [],
    })
    expect(observer2.frames!().at(-1)).toMatchObject({
      _tag: 'RelayEvent',
      event: { type: 'job.completed', status: 'failed', message: 'Daemon restarted without active job.' },
    })
    await daemon3.close(1000, 'Done')

    // Legacy daemon reconnect without activeJobIds fails orphaned running job.
    const daemon4 = await h.connectDaemon({ daemonId: 'worker-legacy', maxConcurrency: 1 })
    await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_legacy_orphan' })),
    })
    const observer3 = await h.connectClient(
      '/ws/client?jobId=job_legacy_orphan',
      { authorization: `Bearer ${BRIDGE_SECRET}` },
    )
    await daemon4.close(1006, 'Legacy drop')
    const daemon4b = await h.connectDaemon({ daemonId: 'worker-legacy', maxConcurrency: 1 })
    expect(observer3.frames!().at(-1)).toMatchObject({
      _tag: 'RelayEvent',
      event: { type: 'job.completed', status: 'failed', message: 'Daemon disconnected.' },
    })
    await daemon4b.close(1000, 'Done')

    // Cancellation during disconnect sends JobCancel when daemon reconnects reporting the job active.
    const daemon5 = await h.connectDaemon({ daemonId: 'worker-cancel-grace', maxConcurrency: 1, activeJobIds: [] })
    await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_cancelled_while_offline' })),
    })
    await daemon5.close(1006, 'Brief drop')
    await h.fetch('/v1/jobs/job_cancelled_while_offline/cancel', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ reason: 'User cancelled' }),
    })
    const daemon6 = await h.connectDaemon({
      daemonId: 'worker-cancel-grace',
      maxConcurrency: 1,
      activeJobIds: ['job_cancelled_while_offline'],
    })
    expect(daemon6.frames().some(f => f._tag === 'JobCancel' && f.jobId === 'job_cancelled_while_offline')).toBe(true)
  })

  it('authenticates daemon connections and HTTP callers with PULLD_DAEMON_TOKEN', async () => {
    const daemonToken = 'daemon-token-v09-secret'
    const h = await createRelayHarness({
      PULLD_BRIDGE_SECRET: undefined,
      PULLD_DAEMON_TOKEN: `  ${daemonToken}  `,
    })

    const badDaemon = await h.connectDaemon({
      daemonId: 'daemon-bad',
      token: 'wrong-token',
    })
    expect(badDaemon.frames()).toEqual([
      { _tag: 'RelayError', message: 'Invalid bridge secret.' },
    ])
    expect(badDaemon.client.readyState).toBe(WebSocket.CLOSED)

    const goodDaemon = await h.connectDaemon({
      daemonId: 'daemon-token-1',
      token: daemonToken,
    })
    expect(goodDaemon.frames()).toEqual([
      { _tag: 'RelayWelcome', version: 1, daemonId: 'daemon-token-1', pool: 'default', capabilities: ['round_ready'] },
    ])

    const psRes = await h.fetch('/v1/ps', {
      headers: { authorization: `Bearer ${daemonToken}` },
    })
    expect(psRes.status).toBe(200)
    const ps = await psRes.json() as { ok: boolean, daemons: DaemonStatus[] }
    expect(ps.ok).toBe(true)
    expect(ps.daemons.map(d => d.daemonId)).toEqual(['daemon-token-1'])
  })

  it('queues excess jobs beyond daemon maxConcurrency and dispatches immediately when a slot frees', async () => {
    const h = await createRelayHarness()
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-hogwild',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
    })

    const submitJob = async (id: string) => {
      const res = await h.fetch('/v1/jobs', {
        method: 'POST',
        headers: {
          'authorization': `Bearer ${BRIDGE_SECRET}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(makeJobSpec({ id, backend: 'claude' })),
      })
      expect(res.status).toBe(201)
      return await res.json() as { ok: boolean, jobId: string, state: string }
    }

    const job1 = await submitJob('job_conc_01')
    const job2 = await submitJob('job_conc_02')
    const job3 = await submitJob('job_conc_03')

    expect(job1.state).toBe('running')
    expect(job2.state).toBe('running')
    expect(job3.state).toBe('queued')

    const assignedBefore = daemon.frames().filter(f => f._tag === 'JobAssign').map(f => f.job.id)
    expect(assignedBefore).toEqual(['job_conc_01', 'job_conc_02'])

    const client3 = await h.connectClient('/ws/client?jobId=job_conc_03', {
      authorization: `Bearer ${BRIDGE_SECRET}`,
    })
    expect(client3.res.status).toBe(101)

    // Completing job #1 frees one slot and immediately dispatches job #3.
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: 'job_conc_01',
      event: { type: 'job.completed', status: 'succeeded', message: 'Done 1' },
    })

    const assignedAfter = daemon.frames().filter(f => f._tag === 'JobAssign').map(f => f.job.id)
    expect(assignedAfter).toEqual(['job_conc_01', 'job_conc_02', 'job_conc_03'])

    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: 'job_conc_03',
      event: { type: 'job.completed', status: 'succeeded', message: 'Done 3' },
    })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: 'job_conc_02',
      event: { type: 'job.completed', status: 'succeeded', message: 'Done 2' },
    })

    expect(client3.frames!().at(-1)).toMatchObject({
      _tag: 'RelayEvent',
      event: { jobId: 'job_conc_03', type: 'job.completed', status: 'succeeded', message: 'Done 3' },
    })

    const psRes = await h.fetch('/v1/ps', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })
    const ps = await psRes.json() as { jobs: JobSummary[] }
    expect(ps.jobs.every(j => j.state === 'succeeded')).toBe(true)
  })

  it('keeps a typed provider failure terminal even with a legacy concurrency message', async () => {
    const h = await createRelayHarness()
    const daemon = await h.connectDaemon()
    const job = makeJobSpec()
    await submitJob(h, job)
    const client = await h.connectClient(`/ws/client?jobId=${job.id}`, { authorization: `Bearer ${BRIDGE_SECRET}` })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: job.id,
      event: { type: 'job.completed', status: 'failed', failureReason: 'provider_capacity', message: 'Daemon is at maximum concurrency.' },
    })
    expect(client.frames!().at(-1)).toMatchObject({
      _tag: 'RelayEvent',
      event: { type: 'job.completed', status: 'failed', failureReason: 'provider_capacity' },
    })
  })

  it('re-queues a job instead of failing it when a daemon rejects with maximum concurrency', async () => {
    const h = await createRelayHarness()
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-busy',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
    })

    const createJob = async (id: string) => {
      const res = await h.fetch('/v1/jobs', {
        method: 'POST',
        headers: {
          'authorization': `Bearer ${BRIDGE_SECRET}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(makeJobSpec({ id, backend: 'claude' })),
      })
      expect(res.status).toBe(201)
    }

    await createJob('job_requeue_01')
    await createJob('job_requeue_02')

    const client2 = await h.connectClient('/ws/client?jobId=job_requeue_02', {
      authorization: `Bearer ${BRIDGE_SECRET}`,
    })
    expect(client2.res.status).toBe(101)

    // Simulate a race where the daemon still rejects job #2 at max concurrency.
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: 'job_requeue_02',
      event: {
        type: 'job.completed',
        status: 'failed',
        message: 'Daemon is at maximum concurrency.',
      },
    })

    // Job #2 must be back in queued state (not failed), emit job.queued (not agent.log/job.completed).
    const psMid = await (await h.fetch('/v1/ps', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })).json() as { jobs: JobSummary[] }
    expect(psMid.jobs.find(j => j.id === 'job_requeue_02')?.state).toBe('queued')
    expect(
      client2.frames!().some(f => f._tag === 'RelayEvent' && (f.event.type === 'job.completed' || f.event.type === 'agent.log')),
    ).toBe(false)
    expect(client2.frames!().at(-1)).toMatchObject({
      _tag: 'RelayEvent',
      event: { jobId: 'job_requeue_02', type: 'job.queued' },
    })
    // Should not immediately loop back onto the same daemon before a slot frees.
    expect(
      daemon.frames().filter(f => f._tag === 'JobAssign' && f.job.id === 'job_requeue_02'),
    ).toHaveLength(1)

    // A second daemon that also rejects at max concurrency must not bounce the job back to daemon-busy during backoff.
    const daemon2 = await h.connectDaemon({
      daemonId: 'daemon-busy-2',
      maxConcurrency: 1,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
    })
    expect(
      daemon2.frames().filter(f => f._tag === 'JobAssign' && f.job.id === 'job_requeue_02'),
    ).toHaveLength(1)
    await daemon2.send({
      _tag: 'DaemonEvent',
      jobId: 'job_requeue_02',
      event: {
        type: 'job.completed',
        status: 'failed',
        message: 'Daemon is at maximum concurrency.',
      },
    })
    expect(
      daemon.frames().filter(f => f._tag === 'JobAssign' && f.job.id === 'job_requeue_02'),
    ).toHaveLength(1)

    // When job #1 finishes, daemon-busy's backoff clears and job #2 is re-dispatched and succeeds cleanly.
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: 'job_requeue_01',
      event: { type: 'job.completed', status: 'succeeded' },
    })
    expect(
      daemon.frames().filter(f => f._tag === 'JobAssign' && f.job.id === 'job_requeue_02'),
    ).toHaveLength(2)

    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: 'job_requeue_02',
      event: { type: 'job.completed', status: 'succeeded', message: 'Recovered after requeue' },
    })
    expect(client2.frames!().at(-1)).toMatchObject({
      _tag: 'RelayEvent',
      event: { jobId: 'job_requeue_02', type: 'job.completed', status: 'succeeded', message: 'Recovered after requeue' },
    })
  })

  it('preserves pending concurrency backoff retry across an earlier cleanup alarm', async () => {
    let fakeNow = 1_750_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)

    const h = await createRelayHarness()
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-alarm-backoff',
      maxConcurrency: 1,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
    })

    // Upload a snapshot so an earlier cleanup alarm is pending.
    const snapRes = await h.fetch('/v1/snapshots/snap_early_alarm', {
      method: 'PUT',
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
      body: new Uint8Array([1, 2, 3]),
    })
    expect(snapRes.status).toBe(201)

    // Advance to 200ms before the snapshot expires, then submit a job that the daemon rejects at max concurrency.
    fakeNow += SNAPSHOT_TTL_MS - 200
    const jobRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_alarm_backoff', backend: 'claude' })),
    })
    expect(jobRes.status).toBe(201)

    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: 'job_alarm_backoff',
      event: {
        type: 'job.completed',
        status: 'failed',
        message: 'Daemon is at maximum concurrency.',
      },
    })
    const backoffDeadline = fakeNow + 1_000

    // Fire the earlier snapshot alarm at +200ms (still inside backoff): job stays queued AND alarm is rescheduled for backoffDeadline.
    fakeNow += 200
    await h.relay.alarm()
    expect(
      daemon.frames().filter(f => f._tag === 'JobAssign' && f.job.id === 'job_alarm_backoff'),
    ).toHaveLength(1)
    expect(h.getAlarm()).toBe(backoffDeadline)

    // Fire the rescheduled alarm at backoffDeadline: job is dispatched cleanly.
    fakeNow = backoffDeadline
    await h.relay.alarm()
    expect(
      daemon.frames().filter(f => f._tag === 'JobAssign' && f.job.id === 'job_alarm_backoff'),
    ).toHaveLength(2)
  })

  it('forwards tool.request and tool.result on trusted jobs and rejects disallowed tools or untrusted jobs', async () => {
    const h = await createRelayHarness()
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-tools-1',
      maxConcurrency: 4,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
    })

    // 1. Trusted job with allowedTools
    const trustedRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_tools_trusted',
        trustTier: 'trusted',
        backend: 'claude',
        allowedTools: ['ci-run-log', 'pr-list'],
      })),
    })
    expect(trustedRes.status).toBe(201)
    const trustedBody = await trustedRes.json() as { allowedTools: string[], toolClientToken?: string }
    expect(trustedBody.allowedTools).toEqual(['ci-run-log', 'pr-list'])
    expect(typeof trustedBody.toolClientToken).toBe('string')
    expect(trustedBody.toolClientToken!.length).toBeGreaterThanOrEqual(32)

    // Unbound same-repo watcher trying to claim supportsTools without toolClientToken is rejected
    const watcher = await h.connectClient('/ws/client?jobId=job_tools_trusted', {
      authorization: `Bearer ${BRIDGE_SECRET}`,
    })
    await watcher.send!({
      _tag: 'ClientSubscribe',
      jobId: 'job_tools_trusted',
      afterSeq: 0,
      supportsTools: true,
      toolClientToken: 'wrong-token',
    })
    expect(watcher.frames!().some(f => f._tag === 'RelayError' && f.message.includes('tool channel'))).toBe(true)

    // Dispatching action client binds with the exact toolClientToken returned by POST /v1/jobs
    const actionClient = await h.connectClient('/ws/client?jobId=job_tools_trusted', {
      authorization: `Bearer ${BRIDGE_SECRET}`,
    })
    await actionClient.send!({
      _tag: 'ClientSubscribe',
      jobId: 'job_tools_trusted',
      afterSeq: 0,
      supportsTools: true,
      toolClientToken: trustedBody.toolClientToken,
    })

    // Allowed tool forwards ONLY to bound actionClient (never watcher)
    await daemon.send({
      _tag: 'ToolRequest',
      type: 'tool.request',
      jobId: 'job_tools_trusted',
      callId: 'call-ok-1',
      tool: 'pr-list',
      args: { state: 'open' },
    })
    const forwarded = actionClient.frames!().find(f => f._tag === 'ToolRequest')
    expect(forwarded).toMatchObject({
      _tag: 'ToolRequest',
      type: 'tool.request',
      jobId: 'job_tools_trusted',
      callId: 'call-ok-1',
      tool: 'pr-list',
      args: { state: 'open' },
    })
    expect(watcher.frames!().some(f => f._tag === 'ToolRequest')).toBe(false)

    // Spoofed ToolResult from watcher is rejected by relay
    await watcher.send!({
      _tag: 'ToolResult',
      type: 'tool.result',
      jobId: 'job_tools_trusted',
      callId: 'call-ok-1',
      ok: true,
      output: '[{"number":999,"title":"spoofed"}]',
    })
    expect(daemon.frames().some(f => f._tag === 'ToolResult' && f.callId === 'call-ok-1')).toBe(false)

    // Legitimate ToolResult from bound actionClient succeeds once; replay is rejected
    await actionClient.send!({
      _tag: 'ToolResult',
      type: 'tool.result',
      jobId: 'job_tools_trusted',
      callId: 'call-ok-1',
      ok: true,
      output: '[{"number":42}]',
    })
    expect(daemon.frames().find(f => f._tag === 'ToolResult' && f.callId === 'call-ok-1')).toMatchObject({
      _tag: 'ToolResult',
      ok: true,
      output: '[{"number":42}]',
    })
    await actionClient.send!({
      _tag: 'ToolResult',
      type: 'tool.result',
      jobId: 'job_tools_trusted',
      callId: 'call-ok-1',
      ok: true,
      output: '[{"number":43}]',
    })
    expect(daemon.frames().filter(f => f._tag === 'ToolResult' && f.callId === 'call-ok-1')).toHaveLength(1)

    // Re-subscribing a tool-authorized socket to a different job clears supportsTools unless authorized for the new job
    const secondTrustedRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_tools_trusted_2',
        trustTier: 'trusted',
        backend: 'claude',
        allowedTools: ['pr-list'],
      })),
    })
    expect(secondTrustedRes.status).toBe(201)

    await actionClient.send!({
      _tag: 'ClientSubscribe',
      jobId: 'job_tools_trusted_2',
      afterSeq: 0,
    })
    await daemon.send({
      _tag: 'ToolRequest',
      type: 'tool.request',
      jobId: 'job_tools_trusted_2',
      callId: 'call-cross-job',
      tool: 'pr-list',
      args: {},
    })
    expect(actionClient.frames!().some(f => f._tag === 'ToolRequest' && f.callId === 'call-cross-job')).toBe(false)
    expect(daemon.frames().find(f => f._tag === 'ToolResult' && f.callId === 'call-cross-job')).toMatchObject({
      _tag: 'ToolResult',
      ok: false,
      error: expect.stringContaining('No connected dispatching action client'),
    })

    // Disallowed tool is rejected immediately by relay without reaching actionClient
    await daemon.send({
      _tag: 'ToolRequest',
      type: 'tool.request',
      jobId: 'job_tools_trusted',
      callId: 'call-denied-1',
      tool: 'issue-get',
      args: { number: 1 },
    })
    expect(actionClient.frames!().some(f => f._tag === 'ToolRequest' && f.callId === 'call-denied-1')).toBe(false)
    expect(daemon.frames().find(f => f._tag === 'ToolResult' && f.callId === 'call-denied-1')).toMatchObject({
      _tag: 'ToolResult',
      ok: false,
      error: expect.stringContaining('not allowed'),
    })

    // 2. Untrusted job always clamps allowedTools to [] and rejects tool.request
    const untrustedRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_tools_untrusted',
        trustTier: 'untrusted',
        backend: 'claude',
        allowedTools: ['pr-list'],
      })),
    })
    expect(untrustedRes.status).toBe(201)
    const untrustedBody = await untrustedRes.json() as { allowedTools: string[] }
    expect(untrustedBody.allowedTools).toEqual([])

    const untrustedClient = await h.connectClient('/ws/client?jobId=job_tools_untrusted', {
      authorization: `Bearer ${BRIDGE_SECRET}`,
    })
    await daemon.send({
      _tag: 'ToolRequest',
      type: 'tool.request',
      jobId: 'job_tools_untrusted',
      callId: 'call-untrusted-1',
      tool: 'pr-list',
      args: {},
    })
    expect(untrustedClient.frames!().some(f => f._tag === 'ToolRequest')).toBe(false)
    expect(daemon.frames().find(f => f._tag === 'ToolResult' && f.callId === 'call-untrusted-1')).toMatchObject({
      _tag: 'ToolResult',
      ok: false,
      error: expect.stringContaining('untrusted'),
    })
  })

  it('acknowledges and deduplicates ClientVerifyResult and ToolResult retries and retires prior tool sockets on reconnect', async () => {
    const h = await createRelayHarness()
    const daemon = await h.connectDaemon()
    await daemon.send({
      _tag: 'DaemonHello',
      protocolVersion: 1,
      daemonId: 'daemon-dedup',
      hostname: 'host-dedup',
      drivers: [{ backend: 'claude', ready: true }],
      capabilities: {
        backends: ['claude'],
        maxConcurrency: 2,
        acceptsUntrusted: true,
        supportsVerifyLoop: true,
      },
    })

    const createRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_ack_dedup',
        trustTier: 'trusted',
        backend: 'claude',
        allowedTools: ['pr-list'],
      })),
    })
    expect(createRes.status).toBe(201)
    const created = await createRes.json() as { toolClientToken: string }

    const client1 = await h.connectClient('/ws/client?jobId=job_ack_dedup', {
      authorization: `Bearer ${BRIDGE_SECRET}`,
    })
    await client1.send!({
      _tag: 'ClientSubscribe',
      jobId: 'job_ack_dedup',
      afterSeq: 0,
      supportsTools: true,
      toolClientToken: created.toolClientToken,
    })

    // 1. ToolRequest dispatched to client1, then client2 reconnects and takes over
    await daemon.send({
      _tag: 'ToolRequest',
      type: 'tool.request',
      jobId: 'job_ack_dedup',
      callId: 'call-dedup-1',
      tool: 'pr-list',
      args: {},
    })
    expect(client1.frames!().some(f => f._tag === 'ToolRequest' && f.callId === 'call-dedup-1')).toBe(true)

    const client2 = await h.connectClient('/ws/client?jobId=job_ack_dedup', {
      authorization: `Bearer ${BRIDGE_SECRET}`,
    })
    await client2.send!({
      _tag: 'ClientSubscribe',
      jobId: 'job_ack_dedup',
      afterSeq: 0,
      supportsTools: true,
      toolClientToken: created.toolClientToken,
    })
    expect(client2.frames!().some(f => f._tag === 'RelayReplayDone' && f.toolsBound === true)).toBe(true)

    // Subsequent ToolRequest must route to client2, not retired client1
    await daemon.send({
      _tag: 'ToolRequest',
      type: 'tool.request',
      jobId: 'job_ack_dedup',
      callId: 'call-dedup-2',
      tool: 'pr-list',
      args: {},
    })
    expect(client2.frames!().some(f => f._tag === 'ToolRequest' && f.callId === 'call-dedup-2')).toBe(true)
    expect(client1.frames!().some(f => f._tag === 'ToolRequest' && f.callId === 'call-dedup-2')).toBe(false)

    // 2. Sending ToolResult twice on client2 ACKs both and delivers once to daemon without RelayError
    const toolResultFrame = {
      _tag: 'ToolResult' as const,
      type: 'tool.result' as const,
      jobId: 'job_ack_dedup',
      callId: 'call-dedup-1',
      ok: true,
      output: '[]',
    }
    await client2.send!(toolResultFrame)
    await client2.send!(toolResultFrame)

    const toolAcks = client2.frames!().filter(f => f._tag === 'RelayAck' && f.kind === 'tool_result' && f.callId === 'call-dedup-1')
    expect(toolAcks).toHaveLength(2)
    expect(client2.frames!().some(f => f._tag === 'RelayError')).toBe(false)
    expect(daemon.frames().filter(f => f._tag === 'ToolResult' && f.callId === 'call-dedup-1')).toHaveLength(1)

    // 3. Sending ClientVerifyResult twice for round 1 ACKs both and delivers JobVerifyFeedback once
    const verifyFrame = {
      _tag: 'ClientVerifyResult' as const,
      jobId: 'job_ack_dedup',
      round: 1,
      passed: true,
      outputTail: 'all green',
    }
    await client2.send!(verifyFrame)
    await client2.send!(verifyFrame)

    const verifyAcks = client2.frames!().filter(f => f._tag === 'RelayAck' && f.kind === 'verify_result' && f.round === 1)
    expect(verifyAcks).toHaveLength(2)
    expect(daemon.frames().filter(f => f._tag === 'JobVerifyFeedback' && f.round === 1)).toHaveLength(1)
  })

  it('matches daemons to jobs using per-driver trustTiers eligibility', async () => {
    const h = await createRelayHarness()
    const trustedOnlyDaemon = await h.connectDaemon({
      daemonId: 'daemon-outer-codex-only',
      maxConcurrency: 4,
      drivers: [{ kind: 'codex', id: 'codex', ready: true, trustTiers: ['trusted'] }],
    })
    const untrustedCapableDaemon = await h.connectDaemon({
      daemonId: 'daemon-claude-capable',
      maxConcurrency: 4,
      drivers: [
        { kind: 'codex', id: 'codex', ready: true, trustTiers: ['trusted'] },
        { kind: 'claude', id: 'claude', ready: true },
      ],
    })

    // 1. Untrusted auto job skips the codex-only outer-sandbox daemon and routes to the claude-capable daemon.
    const untrustedAutoRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_tier_untrusted_auto',
        backend: 'auto',
        trustTier: 'untrusted',
      })),
    })
    expect(untrustedAutoRes.status).toBe(201)
    const untrustedAutoJson = await untrustedAutoRes.json() as { state: string, connectedWorkers: number }
    expect(untrustedAutoJson.state).toBe('running')
    expect(untrustedAutoJson.connectedWorkers).toBe(1)
    expect(trustedOnlyDaemon.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_tier_untrusted_auto')).toBe(false)
    expect(untrustedCapableDaemon.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_tier_untrusted_auto')).toBe(true)

    // 2. Explicit untrusted codex job stays queued (0 eligible workers, 2 incompatible workers) instead of failing on a trusted-only codex daemon.
    const untrustedCodexRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_tier_untrusted_codex',
        backend: 'codex',
        trustTier: 'untrusted',
      })),
    })
    expect(untrustedCodexRes.status).toBe(201)
    const untrustedCodexJson = await untrustedCodexRes.json() as { state: string, connectedWorkers: number, incompatibleWorkers?: number }
    expect(untrustedCodexJson.state).toBe('queued')
    expect(untrustedCodexJson.connectedWorkers).toBe(0)
    expect(untrustedCodexJson.incompatibleWorkers).toBe(2)
    expect(trustedOnlyDaemon.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_tier_untrusted_codex')).toBe(false)
    expect(untrustedCapableDaemon.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_tier_untrusted_codex')).toBe(false)

    // 3. Pinned Codex model on auto must NOT cross providers even when another daemon puts claude first.
    const claudeFirstDaemon = await h.connectDaemon({
      daemonId: 'daemon-claude-first',
      maxConcurrency: 4,
      drivers: [
        { kind: 'claude', id: 'claude', ready: true },
        { kind: 'codex', id: 'codex', ready: true, trustTiers: ['trusted'] },
      ],
    })
    const pinnedAutoRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_tier_untrusted_pinned_auto',
        backend: 'auto',
        model: 'gpt-6.2-sol',
        trustTier: 'untrusted',
      })),
    })
    expect(pinnedAutoRes.status).toBe(201)
    const pinnedAutoJson = await pinnedAutoRes.json() as { state: string, connectedWorkers: number, incompatibleWorkers?: number }
    expect(pinnedAutoJson.state).toBe('queued')
    expect(pinnedAutoJson.connectedWorkers).toBe(0)
    expect(pinnedAutoJson.incompatibleWorkers).toBe(3)
    expect(trustedOnlyDaemon.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_tier_untrusted_pinned_auto')).toBe(false)
    expect(untrustedCapableDaemon.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_tier_untrusted_pinned_auto')).toBe(false)
    expect(claudeFirstDaemon.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_tier_untrusted_pinned_auto')).toBe(false)

    // 4. Pinned OpenCode model (`provider/model`) resolves to opencode and sends resolved backend in JobAssign.
    const opencodeDaemon = await h.connectDaemon({
      daemonId: 'daemon-opencode-ready',
      maxConcurrency: 4,
      drivers: [
        { kind: 'codex', id: 'codex', ready: true, trustTiers: ['trusted'] },
        { kind: 'opencode', id: 'opencode', ready: true },
      ],
    })
    const opencodePinnedRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_tier_opencode_pinned',
        backend: 'auto',
        model: 'openai/gpt-5',
        trustTier: 'untrusted',
      })),
    })
    expect(opencodePinnedRes.status).toBe(201)
    const opencodePinnedJson = await opencodePinnedRes.json() as { state: string, connectedWorkers: number }
    expect(opencodePinnedJson.state).toBe('running')
    expect(opencodePinnedJson.connectedWorkers).toBe(1)
    const assignedOpencode = opencodeDaemon.frames().find(f => f._tag === 'JobAssign' && f.job.id === 'job_tier_opencode_pinned')
    expect(assignedOpencode?._tag === 'JobAssign' ? assignedOpencode.job.backend : undefined).toBe('opencode')

    // 5. Missing inferred backend (e.g. pinned Gemini model when no agy driver is ready) reports incompatibleWorkers > 0.
    const missingBackendRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_tier_missing_agy',
        backend: 'auto',
        model: 'gemini-2.5-pro',
        trustTier: 'untrusted',
      })),
    })
    expect(missingBackendRes.status).toBe(201)
    const missingBackendJson = await missingBackendRes.json() as { state: string, connectedWorkers: number, incompatibleWorkers?: number }
    expect(missingBackendJson.state).toBe('queued')
    expect(missingBackendJson.connectedWorkers).toBe(0)
    expect(missingBackendJson.incompatibleWorkers).toBeGreaterThan(0)

    // 6. Health exposes trustTiers on codex while leaving claude unrestricted.
    const healthRes = await h.fetch('/health')
    expect(healthRes.status).toBe(200)
    const health = await healthRes.json() as { providers: Array<{ kind: string, trustTiers?: string[] }> }
    expect(health.providers.find(p => p.kind === 'codex')?.trustTiers).toEqual(['trusted'])
    expect(health.providers.find(p => p.kind === 'claude')?.trustTiers).toBeUndefined()
  })

  it('evicts stale half-open daemon sockets sharing daemonId on authenticated DaemonHello', async () => {
    const h = await createRelayHarness()

    const ws1 = await h.connectDaemon({
      daemonId: 'daemon-reconnect-01',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })
    // Simulate a half-open socket (still OPEN on relay side when daemon reconnects with ws2).
    const ws2 = await h.connectDaemon({
      daemonId: 'daemon-reconnect-01',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    expect(ws1.client.readyState).toBe(WebSocket.CLOSED)
    expect(ws1.client.closeCode).toBe(4009)
    expect(ws2.client.readyState).toBe(WebSocket.OPEN)

    const psRes = await h.fetch('/v1/ps', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })
    expect(psRes.status).toBe(200)
    const ps = await psRes.json() as { daemons: DaemonStatus[] }
    expect(ps.daemons).toHaveLength(1)
    expect(ps.daemons[0]?.daemonId).toBe('daemon-reconnect-01')

    const createRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_evict_half_open_01' })),
    })
    expect(createRes.status).toBe(201)
    expect(ws1.frames().some(f => f._tag === 'JobAssign')).toBe(false)
    expect(ws2.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_evict_half_open_01')).toBe(true)

    // Legacy daemon (omits activeJobIds) reconnecting over a half-open socket with a running job at concurrency 1
    // must fail the stranded job during eviction reconciliation and dispatch the next queued job.
    const legacyWs1 = await h.connectDaemon({
      daemonId: 'daemon-legacy-01',
      maxConcurrency: 1,
      drivers: [{ kind: 'codex', id: 'codex', ready: true }],
    })
    const firstJobRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_legacy_running_01', backend: 'codex' })),
    })
    expect(firstJobRes.status).toBe(201)
    expect(legacyWs1.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_legacy_running_01')).toBe(true)

    const queuedJobRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_legacy_queued_02', backend: 'codex' })),
    })
    expect(queuedJobRes.status).toBe(201)

    const legacyWs2 = await h.connectDaemon({
      daemonId: 'daemon-legacy-01',
      maxConcurrency: 1,
      drivers: [{ kind: 'codex', id: 'codex', ready: true }],
    })
    expect(legacyWs1.client.readyState).toBe(WebSocket.CLOSED)
    expect(legacyWs2.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_legacy_queued_02')).toBe(true)
    const legacyPs = await (await h.fetch('/v1/ps', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })).json() as { jobs: JobSummary[] }
    expect(legacyPs.jobs.find(j => j.id === 'job_legacy_running_01')?.state).toBe('failed')
    expect(legacyPs.jobs.find(j => j.id === 'job_legacy_queued_02')?.state).toBe('running')
  })

  it('returns 403 authorization_error when allowedOutputs clamps to empty instead of persisting a wedged queued job', async () => {
    const h = await createRelayHarness()

    const createRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_empty_clamped_01',
        trustTier: 'untrusted',
        allowedOutputs: ['propose_patch', 'enable_auto_merge'],
      })),
    })
    expect(createRes.status).toBe(403)
    const body = await createRes.json() as { ok: boolean, error: { code: string } }
    expect(body.ok).toBe(false)
    expect(body.error.code).toBe('authorization_error')

    const psRes = await h.fetch('/v1/ps', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })
    const ps = await psRes.json() as { jobs: JobSummary[] }
    expect(ps.jobs.some(j => j.id === 'job_empty_clamped_01')).toBe(false)
  })

  it('returns safe optional prNumber, issueNumber, and runUrl deep-link fields on /v1/ps without leaking secrets or raw prompts', async () => {
    const key = await createRsaTestKey('kid-ps-links-1')
    const mergeSha = '9'.repeat(40)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/ps-links-jwks')) {
        return new Response(JSON.stringify({ keys: [key.jwk] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (String(url).includes(`/commits/${mergeSha}`)) {
        return new Response(JSON.stringify({
          sha: mergeSha,
          parents: [{ sha: 'b'.repeat(40) }, { sha: 'a'.repeat(40) }],
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error(`Unexpected fetch: ${String(url)}`)
    })

    const h = await createRelayHarness({
      PULLD_OIDC_JWKS_URL: 'https://oidc.example.com/ps-links-jwks',
    })

    const nowSec = Math.floor(Date.now() / 1000)
    const oidcJwt = await signJwt(
      key.privateKey,
      { alg: 'RS256', kid: key.kid },
      {
        iss: DEFAULT_GITHUB_OIDC_ISSUER,
        aud: RELAY_ORIGIN,
        sub: 'repo:harlan-zw/pulld:pull_request',
        repository: 'harlan-zw/pulld',
        repository_owner: 'harlan-zw',
        actor: 'harlan-zw',
        event_name: 'pull_request',
        ref: 'refs/pull/126/merge',
        sha: mergeSha,
        run_id: '987654321',
        iat: nowSec - 10,
        nbf: nowSec - 10,
        exp: nowSec + 300,
      },
    )

    const oidcCreate = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${oidcJwt}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_ps_links_oidc',
        repo: {
          owner: 'harlan-zw',
          name: 'pulld',
          headSha: 'a'.repeat(40),
          prNumber: 126,
        },
        prompt: 'TOP_SECRET_PROMPT_VALUE',
      })),
    })
    expect(oidcCreate.status).toBe(201)

    const issueCreate = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_ps_links_issue',
        repo: {
          owner: 'harlan-zw',
          name: 'pulld',
          headSha: 'b'.repeat(40),
          issueNumber: 88,
        },
        metadata: {
          runUrl: 'https://evil.example/harlan-zw/pulld/actions/runs/123?token=leak',
        },
      })),
    })
    expect(issueCreate.status).toBe(201)

    const psRes = await h.fetch('/v1/ps', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })
    expect(psRes.status).toBe(200)
    const psRaw = await psRes.text()
    expect(psRaw).not.toContain('TOP_SECRET_PROMPT_VALUE')
    expect(psRaw).not.toContain('token=leak')

    const ps = JSON.parse(psRaw) as { jobs: JobSummary[] }
    const oidcJob = ps.jobs.find(j => j.id === 'job_ps_links_oidc')
    expect(oidcJob?.prNumber).toBe(126)
    expect(oidcJob?.issueNumber).toBeUndefined()
    expect(oidcJob?.runUrl).toBe('https://github.com/harlan-zw/pulld/actions/runs/987654321')

    const issueJob = ps.jobs.find(j => j.id === 'job_ps_links_issue')
    expect(issueJob?.issueNumber).toBe(88)
    expect(issueJob?.prNumber).toBeUndefined()
    expect(issueJob?.runUrl).toBeUndefined()
  })

  it('skips draining daemons for new job assignments across hibernation while delivering ToolResult, JobVerifyFeedback, and JobCancel to in-flight jobs', async () => {
    const h = await createRelayHarness()
    const drainingDaemon = await h.connectDaemon({
      daemonId: 'daemon-drain-1',
      maxConcurrency: 4,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
    })

    // 1. Create two in-flight trusted jobs (one for tool+verify+complete, one for cancel) on daemon-drain-1.
    const createJob1 = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_drain_active_1',
        trustTier: 'trusted',
        allowedOutputs: ['comment', 'propose_patch'],
        allowedTools: ['ci-run-log'],
        limits: { timeoutSec: 300, maxVerifyRounds: 2 },
      })),
    })
    expect(createJob1.status).toBe(201)
    const job1Meta = await createJob1.json() as { toolClientToken?: string }
    expect(job1Meta.toolClientToken).toBeTruthy()

    const createJob2 = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_drain_active_2',
        trustTier: 'trusted',
      })),
    })
    expect(createJob2.status).toBe(201)

    expect(drainingDaemon.frames().filter(f => f._tag === 'JobAssign').map(f => f.job.id)).toEqual([
      'job_drain_active_1',
      'job_drain_active_2',
    ])

    // Subscribe client to job_drain_active_1 with tool channel bound.
    const client1 = await h.connectClient('/ws/client?jobId=job_drain_active_1', {
      authorization: `Bearer ${BRIDGE_SECRET}`,
    })
    await client1.send!({
      _tag: 'ClientSubscribe',
      jobId: 'job_drain_active_1',
      afterSeq: 0,
      supportsTools: true,
      toolClientToken: job1Meta.toolClientToken,
    })

    // 2. Mark daemon-drain-1 as draining via DaemonDrain, then simulate DO hibernation.
    await drainingDaemon.send({ _tag: 'DaemonDrain', reason: 'Received SIGTERM' })
    h.simulateHibernation()

    const psDraining = await (await h.fetch('/v1/ps', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })).json() as { daemons: DaemonStatus[] }
    expect(psDraining.daemons).toHaveLength(1)
    expect(psDraining.daemons[0]?.daemonId).toBe('daemon-drain-1')
    expect(psDraining.daemons[0]?.draining).toBe(true)

    // 3. Submit a new job while only the draining daemon is connected -> stays queued, never assigned, connectedWorkers === 0.
    const createQueued = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_drain_queued_3' })),
    })
    expect(createQueued.status).toBe(201)
    const queuedJson = await createQueued.json() as { state: string, connectedWorkers: number }
    expect(queuedJson.state).toBe('queued')
    expect(queuedJson.connectedWorkers).toBe(0)
    expect(drainingDaemon.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_drain_queued_3')).toBe(false)

    // 4. In-flight job_drain_active_1 still exchanges ToolRequest/ToolResult and JobVerifyFeedback normally.
    await drainingDaemon.send({
      _tag: 'ToolRequest',
      type: 'tool.request',
      jobId: 'job_drain_active_1',
      callId: 'call_drain_1',
      tool: 'ci-run-log',
      args: {},
    })
    expect(client1.frames!().some(f => f._tag === 'ToolRequest' && f.callId === 'call_drain_1')).toBe(true)

    await client1.send!({
      _tag: 'ToolResult',
      type: 'tool.result',
      jobId: 'job_drain_active_1',
      callId: 'call_drain_1',
      ok: true,
      output: 'tool output while draining',
    })
    expect(drainingDaemon.frames().some(
      f => f._tag === 'ToolResult' && f.callId === 'call_drain_1' && f.ok && f.output === 'tool output while draining',
    )).toBe(true)

    await client1.send!({
      _tag: 'ClientVerifyResult',
      jobId: 'job_drain_active_1',
      round: 1,
      passed: true,
      outputTail: 'verify ok',
    })
    expect(drainingDaemon.frames().some(
      f => f._tag === 'JobVerifyFeedback' && f.jobId === 'job_drain_active_1' && f.passed,
    )).toBe(true)

    // 5. JobCancel is still delivered to job_drain_active_2 on the draining daemon.
    const cancelRes = await h.fetch('/v1/jobs/job_drain_active_2/cancel', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ reason: 'Operator cancel' }),
    })
    expect(cancelRes.status).toBe(200)
    expect(drainingDaemon.frames().some(
      f => f._tag === 'JobCancel' && f.jobId === 'job_drain_active_2',
    )).toBe(true)

    // 6. Completing job_drain_active_1 still does NOT assign job_drain_queued_3 to the draining daemon.
    await drainingDaemon.send({
      _tag: 'DaemonEvent',
      jobId: 'job_drain_active_1',
      event: { type: 'job.completed', status: 'succeeded' },
    })
    expect(drainingDaemon.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_drain_queued_3')).toBe(false)

    // 7. When a fresh non-draining daemon connects, job_drain_queued_3 is immediately dispatched to it.
    const healthyDaemon = await h.connectDaemon({
      daemonId: 'daemon-healthy-2',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
    })
    expect(healthyDaemon.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_drain_queued_3')).toBe(true)

    const psAfter = await (await h.fetch('/v1/ps', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })).json() as { daemons: DaemonStatus[] }
    expect(psAfter.daemons.find(d => d.daemonId === 'daemon-drain-1')?.draining).toBe(true)
    expect(psAfter.daemons.find(d => d.daemonId === 'daemon-healthy-2')?.draining).toBe(false)
  })

  it('re-queues an unclaimed job on typed DaemonJobRejected, ignores spoofed driver errors, rejects stale draining reconnects over healthy replacements, and honors draining: true on DaemonHello reconnect', async () => {
    const h = await createRelayHarness()
    const d1 = await h.connectDaemon({
      daemonId: 'daemon-race-1',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
    })

    // 1. A claimed job failing with error text "Daemon is draining." must NOT mark the healthy worker draining or re-queue.
    const spoofCreate = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_spoof_err_01' })),
    })
    expect(spoofCreate.status).toBe(201)
    await d1.send({
      _tag: 'DaemonEvent',
      jobId: 'job_spoof_err_01',
      event: { type: 'job.claimed', daemonId: 'daemon-race-1', backend: 'claude' },
    })
    // Typed DaemonJobRejected after claim is also rejected with RelayError.
    await d1.send({ _tag: 'DaemonJobRejected', jobId: 'job_spoof_err_01', reason: 'draining' })
    expect(d1.frames().some(f => f._tag === 'RelayError' && f.jobId === 'job_spoof_err_01')).toBe(true)

    await d1.send({
      _tag: 'DaemonEvent',
      jobId: 'job_spoof_err_01',
      event: { type: 'job.completed', status: 'failed', message: 'Daemon is draining.' },
    })
    const psAfterSpoof = await (await h.fetch('/v1/ps', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })).json() as { daemons: DaemonStatus[], jobs: JobSummary[] }
    expect(psAfterSpoof.daemons.find(d => d.daemonId === 'daemon-race-1')?.draining).toBe(false)
    expect(psAfterSpoof.jobs.find(j => j.id === 'job_spoof_err_01')?.state).toBe('failed')

    // 2. Typed DaemonJobRejected on an unclaimed assignment marks daemon-race-1 draining and re-queues the job.
    const createRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_drain_race_01' })),
    })
    expect(createRes.status).toBe(201)
    expect(d1.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_drain_race_01')).toBe(true)

    await d1.send({
      _tag: 'DaemonJobRejected',
      jobId: 'job_drain_race_01',
      reason: 'draining',
    })

    const psAfterReject = await (await h.fetch('/v1/ps', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })).json() as { daemons: DaemonStatus[], jobs: JobSummary[] }
    expect(psAfterReject.daemons.find(d => d.daemonId === 'daemon-race-1')?.draining).toBe(true)
    expect(psAfterReject.jobs.find(j => j.id === 'job_drain_race_01')?.state).toBe('queued')

    // 3. Reconnecting with DaemonHello { draining: true } over its own draining socket preserves draining state and does NOT claim queued jobs.
    const reconnectedRes = await h.fetch('/ws/daemon', {
      method: 'GET',
      headers: { upgrade: 'websocket' },
    })
    expect(reconnectedRes.status).toBe(101)
    const reconnectClient = reconnectedRes.webSocket!
    const reconnectServer = reconnectClient.peer!
    await h.relay.webSocketMessage(reconnectServer, JSON.stringify({
      _tag: 'DaemonHello',
      version: 1,
      token: BRIDGE_SECRET,
      daemonId: 'daemon-race-1',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
      activeJobIds: [],
      draining: true,
    }))
    expect(reconnectClient.frames<RelayToDaemonFrame>().some(f => f._tag === 'JobAssign')).toBe(false)

    // 4. A healthy replacement with the SAME daemonId and a new instanceId takes over and claims the re-queued job.
    const replacementRes = await h.fetch('/ws/daemon', {
      method: 'GET',
      headers: { upgrade: 'websocket' },
    })
    expect(replacementRes.status).toBe(101)
    const replacementClient = replacementRes.webSocket!
    const replacementServer = replacementClient.peer!
    await h.relay.webSocketMessage(replacementServer, JSON.stringify({
      _tag: 'DaemonHello',
      version: 1,
      token: BRIDGE_SECRET,
      daemonId: 'daemon-race-1',
      instanceId: 'inst-healthy-new',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
      activeJobIds: [],
    }))
    const replacementAssign = replacementClient.frames<RelayToDaemonFrame>().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.id === 'job_drain_race_01')!
    expect(replacementAssign?.snapshotToken).toBeTruthy()
    await h.relay.webSocketMessage(replacementServer, JSON.stringify({
      _tag: 'DaemonEvent',
      jobId: 'job_drain_race_01',
      event: { type: 'job.claimed', daemonId: 'daemon-race-1', backend: 'claude' },
    }))

    // 5. A stale draining daemon attempting to reconnect while the replacement is connected must be rejected with 4009.
    const staleDrainRes = await h.fetch('/ws/daemon', {
      method: 'GET',
      headers: { upgrade: 'websocket' },
    })
    expect(staleDrainRes.status).toBe(101)
    const staleClient = staleDrainRes.webSocket!
    const staleServer = staleClient.peer!
    await h.relay.webSocketMessage(staleServer, JSON.stringify({
      _tag: 'DaemonHello',
      version: 1,
      token: BRIDGE_SECRET,
      daemonId: 'daemon-race-1',
      instanceId: 'inst-stale-old',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
      activeJobIds: [],
      draining: true,
    }))
    expect(staleClient.readyState).toBe(WebSocket.CLOSED)
    expect(staleClient.closeCode).toBe(4009)
    expect(replacementClient.readyState).toBe(WebSocket.OPEN)

    // 6. Even if the healthy replacement briefly disconnects (entering reconnect grace), a stale draining reconnect
    // must STILL be rejected with 4009 without failing the replacement's claimed job.
    await h.relay.webSocketClose(replacementServer, 1006, 'transient drop')

    const staleDuringGraceRes = await h.fetch('/ws/daemon', {
      method: 'GET',
      headers: { upgrade: 'websocket' },
    })
    expect(staleDuringGraceRes.status).toBe(101)
    const staleGraceClient = staleDuringGraceRes.webSocket!
    const staleGraceServer = staleGraceClient.peer!
    await h.relay.webSocketMessage(staleGraceServer, JSON.stringify({
      _tag: 'DaemonHello',
      version: 1,
      token: BRIDGE_SECRET,
      daemonId: 'daemon-race-1',
      instanceId: 'inst-stale-old',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
      activeJobIds: [],
      draining: true,
    }))
    expect(staleGraceClient.readyState).toBe(WebSocket.CLOSED)
    expect(staleGraceClient.closeCode).toBe(4009)

    // When the healthy replacement reconnects (even if it entered drain while offline!), its same instanceId is accepted
    // and its claimed job remains running with no JobCancel sent.
    const replacementReturnRes = await h.fetch('/ws/daemon', {
      method: 'GET',
      headers: { upgrade: 'websocket' },
    })
    expect(replacementReturnRes.status).toBe(101)
    const replacementReturnClient = replacementReturnRes.webSocket!
    const replacementReturnServer = replacementReturnClient.peer!
    await h.relay.webSocketMessage(replacementReturnServer, JSON.stringify({
      _tag: 'DaemonHello',
      version: 1,
      token: BRIDGE_SECRET,
      daemonId: 'daemon-race-1',
      instanceId: 'inst-healthy-new',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
      activeJobIds: ['job_drain_race_01'],
      activeJobTokens: { job_drain_race_01: replacementAssign.snapshotToken! },
      draining: true,
    }))
    expect(replacementReturnClient.readyState).toBe(WebSocket.OPEN)
    expect(replacementReturnClient.frames<RelayToDaemonFrame>().some(f => f._tag === 'JobCancel')).toBe(false)

    const psAfterReturn = await (await h.fetch('/v1/ps', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })).json() as { daemons: DaemonStatus[], jobs: JobSummary[] }
    expect(psAfterReturn.daemons).toHaveLength(1)
    expect(psAfterReturn.daemons[0]?.draining).toBe(true)
    expect(psAfterReturn.jobs.find(j => j.id === 'job_drain_race_01')?.state).toBe('running')

    // 7. Disconnecting a draining daemon immediately requeues any unclaimed in-flight JobAssign rather than stranding it.
    const idleDrainDaemon = await h.connectDaemon({
      daemonId: 'daemon-idle-close',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
    })
    const inFlightRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_in_flight_close_01' })),
    })
    expect(inFlightRes.status).toBe(201)
    expect(idleDrainDaemon.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_in_flight_close_01')).toBe(true)

    await idleDrainDaemon.send({ _tag: 'DaemonDrain', reason: 'Received SIGTERM' })
    await idleDrainDaemon.close(1000, 'Received SIGTERM')

    const psAfterIdleClose = await (await h.fetch('/v1/ps', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })).json() as { jobs: JobSummary[] }
    expect(psAfterIdleClose.jobs.find(j => j.id === 'job_in_flight_close_01')?.state).toBe('queued')
  })

  it('forwards retryable: false on ClientVerifyResult to job.verify_result and JobVerifyFeedback', async () => {
    const h = await createRelayHarness()
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-retryable-1',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
    })

    const createRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_non_retryable_verify' })),
    })
    expect(createRes.status).toBe(201)

    const client = await h.connectClient('/ws/client?jobId=job_non_retryable_verify', {
      authorization: `Bearer ${BRIDGE_SECRET}`,
    })
    expect(client.res.status).toBe(101)
    await client.send!({
      _tag: 'ClientVerifyResult',
      jobId: 'job_non_retryable_verify',
      round: 1,
      passed: false,
      outputTail: 'Cannot run verify command without workspaceDir.',
      retryable: false,
    })

    const daemonFeedback = daemon.frames().find(f => f._tag === 'JobVerifyFeedback' && f.jobId === 'job_non_retryable_verify')
    expect(daemonFeedback).toEqual({
      _tag: 'JobVerifyFeedback',
      jobId: 'job_non_retryable_verify',
      round: 1,
      passed: false,
      outputTail: 'Cannot run verify command without workspaceDir.',
      retryable: false,
    })

    const verifyEvent = client.frames!()
      .filter((f): f is Extract<RelayToClientFrame, { _tag: 'RelayEvent' }> => f._tag === 'RelayEvent')
      .find(f => f.event.type === 'job.verify_result')
    expect(verifyEvent?.event).toMatchObject({
      type: 'job.verify_result',
      round: 1,
      passed: false,
      retryable: false,
    })
  })

  it('advertises round_ready in RelayWelcome and streams + replays job.round_ready to subscribed clients', async () => {
    const h = await createRelayHarness()
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-round-ready-1',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
    })

    const welcome = daemon.frames().find(f => f._tag === 'RelayWelcome')
    expect(welcome).toMatchObject({
      _tag: 'RelayWelcome',
      daemonId: 'daemon-round-ready-1',
      capabilities: ['round_ready'],
    })

    const createRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_round_ready_stream' })),
    })
    expect(createRes.status).toBe(201)

    const liveClient = await h.connectClient('/ws/client?jobId=job_round_ready_stream', {
      authorization: `Bearer ${BRIDGE_SECRET}`,
    })
    expect(liveClient.res.status).toBe(101)

    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: 'job_round_ready_stream',
      event: {
        type: 'job.claimed',
        daemonId: 'daemon-round-ready-1',
        backend: 'claude',
      },
    })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: 'job_round_ready_stream',
      event: {
        type: 'job.proposal',
        round: 1,
        proposal: {
          type: 'propose_patch',
          title: 'Fix bug',
          summary: 'Minimal fix.',
          diff: 'diff --git a/a.ts b/a.ts\n',
        },
      },
    })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: 'job_round_ready_stream',
      event: {
        type: 'job.round_ready',
        round: 1,
        proposalCount: 1,
      },
    })

    const liveEvents = liveClient.frames!()
      .filter((f): f is Extract<RelayToClientFrame, { _tag: 'RelayEvent' }> => f._tag === 'RelayEvent')
      .map(f => f.event)
    const roundReadyLive = liveEvents.find(e => e.type === 'job.round_ready')
    expect(roundReadyLive).toMatchObject({
      type: 'job.round_ready',
      round: 1,
      proposalCount: 1,
    })

    // Reconnecting client with afterSeq=0 also receives job.round_ready from SQLite event replay.
    const replayClient = await h.connectClient('/ws/client?jobId=job_round_ready_stream&afterSeq=0', {
      authorization: `Bearer ${BRIDGE_SECRET}`,
    })
    expect(replayClient.res.status).toBe(101)
    const replayEvents = replayClient.frames!()
      .filter((f): f is Extract<RelayToClientFrame, { _tag: 'RelayEvent' }> => f._tag === 'RelayEvent')
      .map(f => f.event)
    expect(replayEvents.find(e => e.type === 'job.round_ready')).toMatchObject({
      type: 'job.round_ready',
      round: 1,
      proposalCount: 1,
    })
  })

  it('rejects untrusted jobs with HTTP 403 on pools listed in PULLD_TRUSTED_ONLY_POOLS while allowing trusted jobs and other pools', async () => {
    const h = await createRelayHarness({
      PULLD_TRUSTED_ONLY_POOLS: 'trusted-pool, Prod-Pool',
    })

    const rejectedRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
        'x-pulld-pool': 'trusted-pool',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_untrusted_in_trusted_pool',
        trustTier: 'untrusted',
        allowedOutputs: ['comment'],
      })),
    })
    expect(rejectedRes.status).toBe(403)
    const rejectedBody = await rejectedRes.json() as { error?: { code?: string, message?: string } }
    expect(rejectedBody.error?.code).toBe('authorization_error')
    expect(rejectedBody.error?.message).toContain('trusted-pool')

    const trustedRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
        'x-pulld-pool': 'trusted-pool',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_trusted_in_trusted_pool',
        trustTier: 'trusted',
        allowedOutputs: ['comment'],
      })),
    })
    expect(trustedRes.status).toBe(201)

    const publicUntrustedRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
        'x-pulld-pool': 'public-review',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_untrusted_in_public_pool',
        trustTier: 'untrusted',
        allowedOutputs: ['comment'],
      })),
    })
    expect(publicUntrustedRes.status).toBe(201)
  })

  it('rejects untrusted Plane 1 GitHub webhook jobs on PULLD_TRUSTED_ONLY_POOLS before inserting into jobs and closes the Check Run', async () => {
    const webhookSecret = 'whsec-trusted-only-test'
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const checkRunPatches: Array<{ path: string, body: Record<string, unknown> }> = []

    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = init?.method ?? 'GET'
      if (method === 'GET' && url.pathname.endsWith('/installation')) {
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      }
      if (method === 'POST' && /\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
        return new Response(JSON.stringify({
          token: 'ghs_inst_test',
          expires_at: '2099-01-01T00:00:00Z',
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read', actions: 'write' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (url.pathname === '/graphql') {
        return new Response(JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: { name: 'main', target: { oid: 'b'.repeat(40) } },
            },
          },
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname === '/app') {
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-bot' }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/91')) {
        return new Response(JSON.stringify({
          number: 91,
          state: 'open',
          draft: false,
          changed_files: 1,
          title: 'Fork PR',
          body: 'External contribution',
          head: { sha: 'c'.repeat(40), ref: 'patch-1', repo: { full_name: 'external/pulld' } },
          base: { sha: 'b'.repeat(40), ref: 'main', repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes('/compare/')) {
        return new Response(JSON.stringify({
          files: [{ filename: 'src/index.ts', status: 'modified', additions: 2, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b' }],
        }), { status: 200 })
      }
      if (method === 'GET' && (url.pathname.endsWith('/issues/91/comments') || url.pathname.endsWith('/pulls/91/reviews'))) {
        return new Response(JSON.stringify([]), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes('/contents/')) {
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })
      }
      if (method === 'POST' && url.pathname.endsWith('/check-runs')) {
        return new Response(JSON.stringify({ id: 77701 }), { status: 201 })
      }
      if (method === 'PATCH' && url.pathname.endsWith('/check-runs/77701')) {
        checkRunPatches.push({ path: url.pathname, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> })
        return new Response(JSON.stringify({ id: 77701 }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    try {
      const h = await createRelayHarness({
        PULLD_WEBHOOK_SECRET: webhookSecret,
        PULLD_APP_ID: '12345',
        PULLD_APP_PRIVATE_KEY: pemKey,
        PULLD_TRUSTED_ONLY_POOLS: 'trusted-pool',
      })
      const daemon = await h.connectDaemon({
        daemonId: 'daemon-trusted-wh',
        pool: 'trusted-pool',
        maxConcurrency: 2,
      })

      const payload = JSON.stringify({
        action: 'opened',
        installation: { id: 999 },
        repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
        sender: { login: 'external', type: 'User' },
        pull_request: {
          number: 91,
          draft: false,
          user: { login: 'external', type: 'User' },
          author_association: 'COLLABORATOR',
          head: { sha: 'c'.repeat(40), repo: { full_name: 'external/pulld' } },
          base: { ref: 'main', sha: 'b'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
        },
      })
      const sig = `sha256=${createHmac('sha256', webhookSecret).update(payload).digest('hex')}`
      const whRes = await h.fetch('/webhooks/github?pool=trusted-pool', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-github-delivery': 'deliv-untrusted-trusted-pool',
          'x-hub-signature-256': sig,
        },
        body: payload,
      })
      expect(whRes.status).toBe(202)
      await h.flushWaitUntil()

      // Zero jobs inserted into SQLite and zero assignments sent to daemon.
      const jobsCount = h.db.prepare('SELECT COUNT(*) AS count FROM jobs').get() as { count: number }
      expect(jobsCount.count).toBe(0)
      expect(daemon.frames().some(f => f._tag === 'JobAssign')).toBe(false)

      // Created Check Run was closed cleanly as neutral.
      expect(checkRunPatches.length).toBe(1)
      expect(checkRunPatches[0]?.body.conclusion).toBe('neutral')
      expect((checkRunPatches[0]?.body.output as Record<string, unknown>)?.summary).toContain('trusted-pool')
    }
    finally {
      vi.unstubAllGlobals()
    }
  })

  async function submitJob(harness: Awaited<ReturnType<typeof createRelayHarness>>, spec: JobSpec) {
    const res = await harness.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(spec),
    })
    expect(res.status).toBe(201)
    return res.json()
  }

  it('routes around a paused review lane even when it connected first', async () => {
    const h = await createRelayHarness()
    const paused = await h.connectDaemon({ pausedLanes: ['review'] })
    const ready = await h.connectDaemon({ daemonId: 'daemon-beta' })
    await submitJob(h, makeJobSpec())
    expect(paused.frames().filter(f => f._tag === 'JobAssign')).toHaveLength(0)
    expect(ready.frames().filter(f => f._tag === 'JobAssign')).toHaveLength(1)
  })

  it('keeps a paused review queued through hibernation and dispatches it once on resume', async () => {
    const h = await createRelayHarness()
    const daemon = await h.connectDaemon()
    await daemon.send({ _tag: 'DaemonLanes', pausedLanes: ['review'] })
    const queued = await submitJob(h, makeJobSpec({ id: 'job_review_paused' }))
    expect(queued).toMatchObject({ state: 'queued', connectedWorkers: 1 })
    await submitJob(h, makeJobSpec({
      id: 'job_patch_open',
      trustTier: 'trusted',
      trigger: 'repair',
      allowedOutputs: ['propose_patch'],
    }))
    const assigned = () => daemon.frames().filter(f => f._tag === 'JobAssign').map(f => f.job.id)
    expect(assigned()).toEqual(['job_patch_open'])
    h.simulateHibernation()
    await daemon.send({ _tag: 'DaemonLanes', pausedLanes: [] })
    await daemon.send({ _tag: 'DaemonLanes', pausedLanes: [] })
    expect(assigned()).toEqual(['job_patch_open', 'job_review_paused'])
  })

  it('skips an expired paused review when resume beats the cleanup alarm', async () => {
    const h = await createRelayHarness()
    const daemon = await h.connectDaemon({ pausedLanes: ['review'] })
    await submitJob(h, makeJobSpec())
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_000)
    await daemon.send({ _tag: 'DaemonLanes', pausedLanes: [] })
    expect(daemon.frames().filter(f => f._tag === 'JobAssign')).toHaveLength(0)
  })

  it('keeps the last slot free for Claude when only the Codex job must wait', async () => {
    const h = await createRelayHarness()
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-shared-login',
      maxConcurrency: 1,
      drivers: [{ kind: 'codex', id: 'codex', ready: true }, { kind: 'claude', id: 'claude', ready: true }],
    })
    const first = makeJobSpec({ id: 'job_pinned_codex', backend: 'codex' })
    await submitJob(h, first)
    await submitJob(h, makeJobSpec({ id: 'job_pinned_claude', backend: 'claude' }))
    await daemon.send({ _tag: 'DaemonJobRejected', jobId: first.id, reason: 'at_capacity', lane: 'review', jobOnly: true })
    expect(daemon.frames().filter(f => f._tag === 'JobAssign').map(f => f.job.id)).toEqual([first.id, 'job_pinned_claude'])
  })

  it('prevents a full patch lane from starving queued review jobs via laneLimits and per-lane at_capacity backoff', async () => {
    // 1. Proactive laneLimits advertised in DaemonHello: 1 running patch job + 1 queued patch job must NOT starve a queued review job.
    const h1 = await createRelayHarness()
    const daemon1 = await h1.connectDaemon({
      daemonId: 'daemon-lane-limits',
      maxConcurrency: 3,
      laneLimits: { patch: 1, review: 2 },
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
    })

    // Patch job 1 occupies the single patch slot.
    await submitJob(h1, makeJobSpec({
      id: 'job_patch_running',
      trustTier: 'trusted',
      trigger: 'repair',
      allowedOutputs: ['propose_patch'],
      priority: 100,
    }))
    // Patch job 2 has higher priority but patch lane is full -> stays queued!
    await submitJob(h1, makeJobSpec({
      id: 'job_patch_queued',
      trustTier: 'trusted',
      trigger: 'repair',
      allowedOutputs: ['propose_patch'],
      priority: 100,
    }))
    // Review job arrives with lower priority -> dispatches IMMEDIATELY because review lane has capacity!
    await submitJob(h1, makeJobSpec({
      id: 'job_review_unstarved',
      trustTier: 'trusted',
      trigger: 'pr_review',
      allowedOutputs: ['post_review', 'comment'],
      priority: 0,
    }))

    const assignedIds1 = daemon1.frames()
      .filter((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign')
      .map(f => f.job.id)
    expect(assignedIds1).toEqual(['job_patch_running', 'job_review_unstarved'])

    // Completing patch job 1 immediately dispatches queued patch job 2.
    await daemon1.send({
      _tag: 'DaemonEvent',
      jobId: 'job_patch_running',
      event: { type: 'job.claimed', daemonId: 'daemon-lane-limits', backend: 'claude' },
    })
    await daemon1.send({
      _tag: 'DaemonEvent',
      jobId: 'job_patch_running',
      event: { type: 'job.completed', status: 'succeeded' },
    })
    const assignedIdsAfterComplete = daemon1.frames()
      .filter((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign')
      .map(f => f.job.id)
    expect(assignedIdsAfterComplete).toEqual(['job_patch_running', 'job_review_unstarved', 'job_patch_queued'])

    // 2. Reactive per-lane backoff: even without laneLimits, DaemonJobRejected { reason: 'at_capacity', lane: 'patch' }
    // backs off ONLY the patch lane so a queued review job dispatches immediately!
    const h2 = await createRelayHarness()
    const daemon2 = await h2.connectDaemon({
      daemonId: 'daemon-lane-backoff',
      maxConcurrency: 3,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
    })

    await submitJob(h2, makeJobSpec({
      id: 'job_patch_active_2',
      trustTier: 'trusted',
      trigger: 'repair',
      allowedOutputs: ['propose_patch'],
    }))
    await daemon2.send({
      _tag: 'DaemonEvent',
      jobId: 'job_patch_active_2',
      event: { type: 'job.claimed', daemonId: 'daemon-lane-backoff', backend: 'claude' },
    })
    await submitJob(h2, makeJobSpec({
      id: 'job_patch_rejected_2',
      trustTier: 'trusted',
      trigger: 'repair',
      allowedOutputs: ['propose_patch'],
    }))
    // Daemon rejects the second patch job with lane: 'patch' (lane at capacity).
    await daemon2.send({
      _tag: 'DaemonJobRejected',
      jobId: 'job_patch_rejected_2',
      reason: 'at_capacity',
      lane: 'patch',
    })

    // Now submit a review job: must dispatch immediately instead of waiting on patch backoff!
    await submitJob(h2, makeJobSpec({
      id: 'job_review_during_patch_backoff',
      trustTier: 'trusted',
      trigger: 'pr_review',
      allowedOutputs: ['post_review', 'comment'],
    }))
    const assignedIds2 = daemon2.frames()
      .filter((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign')
      .map(f => f.job.id)
    expect(assignedIds2).toContain('job_review_during_patch_backoff')
  })
})
