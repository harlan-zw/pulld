import type { JobSpec, RelayToClientFrame, RelayToDaemonFrame, SafeOutputProposal } from '../src/protocol.ts'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { executeFallbackJob } from '../relay/src/fallback.ts'
import {
  DEFAULT_GITHUB_OIDC_ISSUER,
  deriveTenantDoName,
  signTenantDaemonToken,
  verifyTenantDaemonToken,
} from '../relay/src/oidc.ts'
import { createByteCapTransformStream, proxyCodeloadSnapshot, verifyMergeCommitSecondParentPublic } from '../relay/src/webhook.ts'
import { countIdleRecords, readRows } from '../scripts/count-idle-relay-records.ts'
import { runActionFromEnv } from '../src/action.ts'
import { signGitHubWebhookPayload } from '../src/advisory/index.ts'
import { buildDaemonWsUrl } from '../src/daemon.ts'
import { buildDriverSystemPrompt } from '../src/drivers/proposals.ts'
import { markPartialReview } from '../src/partial-review.ts'
import { readReviewResult, renderCanonicalReviewComment } from '../src/review-format.ts'
import { resultOf } from './fixtures/comment-result.ts'
import { rewordVisibleText } from './fixtures/reworded.ts'
import { finding, threadGitHub } from './fixtures/thread-github.ts'

vi.mock('cloudflare:workers', () => {
  return {
    WorkerEntrypoint: class WorkerEntrypoint {
      env: unknown
      constructor(_ctx: unknown, env: unknown) {
        this.env = env
      }
    },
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
  JOB_CLAIM_DEADLINE_MS: number
  JOB_DEADLINE_GRACE_MS: number
  RELAY_WS_AUTO_PING: string
  RELAY_WS_AUTO_PONG: string
  default: { fetch: (request: Request, env: unknown) => Promise<Response & { webSocket?: MockSocket }> }
}

const OriginalResponse = globalThis.Response
const OriginalWebSocketPair = (globalThis as unknown as Record<string, unknown>).WebSocketPair
const OriginalAutoResponsePair = (globalThis as unknown as Record<string, unknown>).WebSocketRequestResponsePair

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

  ;(globalThis as unknown as Record<string, unknown>).WebSocketRequestResponsePair = class MockWebSocketRequestResponsePair {
    request: string
    response: string
    constructor(request: string, response: string) {
      this.request = request
      this.response = response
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
  if (OriginalAutoResponsePair === undefined)
    delete (globalThis as unknown as Record<string, unknown>).WebSocketRequestResponsePair
  else
    (globalThis as unknown as Record<string, unknown>).WebSocketRequestResponsePair = OriginalAutoResponsePair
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

const BRIDGE_SECRET = 'test-bridge-secret-hardening'
const RELAY_ORIGIN = 'https://relay.example.com'

function makeJobSpec(overrides: Partial<JobSpec> = {}): JobSpec {
  return {
    id: overrides.id ?? 'job_hardening_01',
    repo: overrides.repo ?? {
      owner: 'harlan-zw',
      name: 'pulld',
      headSha: 'a'.repeat(40),
      prNumber: 42,
    },
    trigger: overrides.trigger ?? 'pr_review',
    trustTier: overrides.trustTier ?? 'untrusted',
    prompt: overrides.prompt ?? 'Review PR #42',
    ...(overrides.snapshotUrl !== undefined ? { snapshotUrl: overrides.snapshotUrl } : {}),
    backend: overrides.backend ?? 'claude',
    ...(overrides.model !== undefined ? { model: overrides.model } : {}),
    allowedOutputs: overrides.allowedOutputs ?? ['post_review', 'comment'],
    limits: overrides.limits ?? { timeoutSec: 120 },
    ...(overrides.priority !== undefined ? { priority: overrides.priority } : {}),
    ...(overrides.metadata !== undefined ? { metadata: overrides.metadata } : {}),
    ...(overrides.readsPartialReview ? { readsPartialReview: true } : {}),
  }
}

async function createDoHarness(envOverrides: Record<string, unknown> = {}) {
  installCloudflareGlobals()
  const relayModulePath: string = '../relay/src/index.ts'
  const relayModule = await import(relayModulePath) as unknown as RelayModule

  const instances = new Map<string, {
    relay: RelayInstance
    db: DatabaseSync
    sockets: Array<{ ws: MockSocket, tags: string[] }>
    autoResponses: Array<{ request: string, response: string }>
    waitUntils: Promise<unknown>[]
    getAlarm: () => number | null
    hibernate: () => void
    wakeByAlarm: () => Promise<void>
  }>()

  const getOrCreateDo = (name: string) => {
    const existing = instances.get(name)
    if (existing)
      return existing

    const db = new DatabaseSync(':memory:')
    const sockets: Array<{ ws: MockSocket, tags: string[] }> = []
    const autoResponses: Array<{ request: string, response: string }> = []
    const waitUntils: Promise<unknown>[] = []
    let alarmTs: number | null = null

    const ctx = {
      storage: {
        sql: createSqlStorageAdapter(db),
        getAlarm: async () => alarmTs,
        setAlarm: async (ts: number) => { alarmTs = ts },
      },
      acceptWebSocket(ws: MockSocket, tags: string[] = []) {
        sockets.push({ ws, tags })
      },
      getWebSockets(tag?: string) {
        return sockets
          .filter(entry => !tag || entry.tags.includes(tag))
          .map(entry => entry.ws)
      },
      setWebSocketAutoResponse(pair: { request: string, response: string }) {
        autoResponses.push(pair)
      },
      waitUntil(promise: Promise<unknown>) {
        waitUntils.push(promise)
      },
    }

    const record = {
      relay: new relayModule.BridgeRelay(ctx, env),
      db,
      sockets,
      autoResponses,
      waitUntils,
      getAlarm: () => alarmTs,
      hibernate() {
        record.relay = new relayModule.BridgeRelay(ctx, env)
      },
      /** As Cloudflare does it for a part that sleeps: a new object, and no alarm until the code sets one. */
      async wakeByAlarm() {
        record.hibernate()
        alarmTs = null
        await record.relay.alarm()
        await Promise.all(waitUntils.splice(0))
      },
    }
    instances.set(name, record)
    return record
  }

  const env: Record<string, unknown> = {
    PULLD_BRIDGE_SECRET: BRIDGE_SECRET,
    PULLD_OIDC_ALLOWED_OWNERS: 'harlan-zw',
    ...envOverrides,
    BRIDGE_RELAY: {
      getByName: (name: string) => ({
        fetch: (request: Request) => getOrCreateDo(name).relay.fetch(request),
      }),
    },
  }

  return {
    relayModule,
    env,
    instances,
    getDo: (name = 'default') => getOrCreateDo(name),
    async flushWaitUntil(name = 'default') {
      const entry = getOrCreateDo(name)
      while (entry.waitUntils.length > 0) {
        const batch = entry.waitUntils.splice(0)
        await Promise.all(batch)
      }
    },
    fetch: (path: string, init?: RequestInit) =>
      relayModule.default.fetch(new Request(`${RELAY_ORIGIN}${path}`, init), env),
    async connectDaemon(opts: {
      daemonId: string
      token?: string
      pool?: string
      ownerId?: string
      maxConcurrency?: number
      priority?: number
      tags?: string[]
      repos?: string[]
      activeJobIds?: string[]
      activeJobTokens?: Record<string, string>
      drivers: Array<{ kind: 'claude' | 'codex' | 'agy' | 'opencode', id: string, ready: boolean }>
    }) {
      const headers: Record<string, string> = { upgrade: 'websocket' }
      const token = opts.token ?? BRIDGE_SECRET
      const query = new URLSearchParams()
      if (opts.pool)
        query.set('pool', opts.pool)
      if (opts.ownerId)
        query.set('ownerId', opts.ownerId)
      if (opts.token?.startsWith('pt1.'))
        headers.authorization = `Bearer ${opts.token}`
      const qs = query.toString() ? `?${query.toString()}` : ''
      const res = await relayModule.default.fetch(new Request(`${RELAY_ORIGIN}/ws/daemon${qs}`, {
        method: 'GET',
        headers,
      }), env)
      expect(res.status).toBe(101)
      const client = res.webSocket!
      const server = client.peer!
      const doName = opts.ownerId
        ? deriveTenantDoName(opts.ownerId, opts.pool ?? 'default')
        : (opts.pool ?? 'default')
      const entry = getOrCreateDo(doName)
      await entry.relay.webSocketMessage(server, JSON.stringify({
        _tag: 'DaemonHello',
        version: 1,
        token,
        daemonId: opts.daemonId,
        maxConcurrency: opts.maxConcurrency ?? 1,
        drivers: opts.drivers,
        ...(opts.priority !== undefined ? { priority: opts.priority } : {}),
        ...(opts.tags !== undefined ? { tags: opts.tags } : {}),
        ...(opts.repos !== undefined ? { repos: opts.repos } : {}),
        ...(opts.activeJobIds !== undefined ? { activeJobIds: opts.activeJobIds } : {}),
        ...(opts.activeJobTokens !== undefined ? { activeJobTokens: opts.activeJobTokens } : {}),
      }))
      return {
        client,
        server,
        doEntry: entry,
        send: (frame: unknown) => entry.relay.webSocketMessage(server, JSON.stringify(frame)),
        close: async (code = 1000, reason = 'closed') => {
          server.close(code, reason)
          await entry.relay.webSocketClose(server, code, reason)
        },
        frames: () => client.frames<RelayToDaemonFrame>(),
      }
    },
  }
}

async function connectReviewDaemon(relay: Awaited<ReturnType<typeof createDoHarness>>, ownerId: string, secret: string, pool = 'default') {
  const now = Math.floor(Date.now() / 1000)
  const token = await signTenantDaemonToken({ ownerId, ownerLogin: `org-${ownerId}`, pool, iat: now - 5, exp: now + 3600 }, secret)
  return relay.connectDaemon({ daemonId: `owner-${ownerId}`, ownerId, token, pool, drivers: [{ kind: 'claude', id: 'claude', ready: true }] })
}

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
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
    jwk: { ...publicJwk, kid, use: 'sig', alg: 'RS256' },
  }
}

async function signJwt(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<string> {
  const signingInput = `${jsonBase64Url(header)}.${jsonBase64Url(payload)}`
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(signingInput))
  return `${signingInput}.${toBase64Url(new Uint8Array(sig))}`
}

afterEach(() => {
  vi.restoreAllMocks()
  restoreCloudflareGlobals()
})

describe('public pull request merge proof', () => {
  const mergeCommitSha = '1'.repeat(40)
  const expectedHeadSha = '2'.repeat(40)
  const baseSha = '3'.repeat(40)
  const request = { repo: 'sample/delivery', mergeCommitSha, expectedHeadSha }
  const commit = { sha: mergeCommitSha, parents: [{ sha: baseSha }, { sha: expectedHeadSha }] }
  const gitCommitUrl = `https://api.github.com/repos/sample/delivery/git/commits/${mergeCommitSha}`

  it.each([404, 502])('checks the exact Git commit if the repository commit API returns %i', async (status) => {
    const result = await verifyMergeCommitSecondParentPublic({
      ...request,
      fetchFn: async url => String(url) === gitCommitUrl ? Response.json(commit) : new Response(null, { status }),
    })
    expect(result).toEqual({ _tag: 'Verified', matches: true })
  })

  it.each([
    { ...commit, sha: baseSha },
    { ...commit, parents: [{ sha: expectedHeadSha }, { sha: baseSha }] },
  ])('rejects mismatched commit evidence on the fallback read (case %$)', async (evidence) => {
    const result = await verifyMergeCommitSecondParentPublic({
      ...request,
      fetchFn: async (url) => {
        if (String(url) !== gitCommitUrl)
          throw new Error('connection reset')
        return Response.json(evidence)
      },
    })
    expect(result).toEqual({ _tag: 'Verified', matches: false })
  })

  it('stops at a conflicting commit even when the second parent matches', async () => {
    const fetchFn = vi.fn(async () => Response.json({ ...commit, sha: baseSha }))
    expect(await verifyMergeCommitSecondParentPublic({ ...request, fetchFn })).toEqual({ _tag: 'Verified', matches: false })
    expect(fetchFn).toHaveBeenCalledOnce()
  })
})

describe('relay DO hardening, multi-tenant mode, fallback & Plane 1 GitHub App', () => {
  it('routes private relay verification through the OAuth app for allowlisted OIDC jobs', async () => {
    const started = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(started - started % 60_000 + 10_000)
    const key = await createRsaTestKey('private-reads')
    const jwksUrl = 'https://oidc.example.com/private-reads'
    const headSha = 'a'.repeat(40)
    const merge = 'b'.repeat(40)
    const reads: string[] = []
    let status = 200
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url === jwksUrl)
        return Response.json({ keys: [key.jwk] })
      if (new Headers(init?.headers).get('authorization') !== `Basic ${btoa('client:fixture')}`)
        return new Response(null, { status: 403, headers: { 'retry-after': '120' } })
      reads.push(url)
      if (status !== 200)
        return new Response(null, { status })
      return url.includes('/pulls/')
        ? Response.json({ state: 'open', head: { sha: headSha } })
        : Response.json({ sha: merge, parents: [{ sha: 'c'.repeat(40) }, { sha: headSha }] })
    })

    const service = await createDoHarness({
      PULLD_RELAY_MODE: 'multi_tenant',
      PULLD_TENANT_SIGNING_SECRET: 'signing-fixture',
      PULLD_GITHUB_OAUTH_CLIENT_ID: 'client',
      PULLD_GITHUB_OAUTH_CLIENT_SECRET: 'fixture',
    })
    const modulePath: string = '../relay/src/public.ts'
    const { GitHubVerifier } = await import(modulePath) as { GitHubVerifier: new (ctx: unknown, env: unknown) => object }
    const verifier = new GitHubVerifier({}, service.env)
    const reviewRef = 'harlan-zw/app/.github/workflows/pulld-commands.yml@refs/heads/main'
    const reusable = 'harlan-zw/pulld/.github/workflows/pulld.yml@refs/tags/v0'
    const register = async (event: string, sha = headSha, owner = 'harlan-zw', apiUrl?: string, visibility = 'public', overrides = {}) => {
      const relay = await createDoHarness({
        PULLD_OIDC_JWKS_URL: jwksUrl,
        PULLD_GITHUB_API_URL: apiUrl,
        GITHUB_VERIFIER: verifier,
        PULLD_OIDC_ALLOWED_WORKFLOW_REFS: reusable,
        PULLD_OIDC_REVIEW_WORKFLOW_REF: reviewRef,
      })
      const now = Math.floor(Date.now() / 1000)
      const jwt = await signJwt(key.privateKey, { alg: 'RS256', kid: key.kid }, {
        iss: DEFAULT_GITHUB_OIDC_ISSUER,
        aud: RELAY_ORIGIN,
        sub: `repo:${owner}/app:${event}`,
        repository: `${owner}/app`,
        repository_owner: owner,
        repository_owner_id: '5326365',
        repository_visibility: visibility,
        workflow_ref: reviewRef,
        environment: 'pulld-review',
        ...(event === 'pull_request' ? { job_workflow_ref: reusable } : {}),
        ...overrides,
        actor: owner,
        event_name: event,
        ref: event === 'pull_request' ? 'refs/pull/42/merge' : 'refs/heads/main',
        sha: merge,
        run_id: '42',
        iat: now - 5,
        exp: now + 300,
      })
      return relay.fetch('/v1/jobs', {
        method: 'POST',
        headers: { 'authorization': `Bearer ${jwt}`, 'content-type': 'application/json' },
        body: JSON.stringify(makeJobSpec({ repo: { owner, name: 'app', prNumber: 42, headSha: sha } })),
      })
    }

    for (const overrides of [
      { workflow_ref: reviewRef.replace('heads/main', 'heads/feature') },
      { job_workflow_ref: reviewRef.replace('commands', 'other') },
      { environment: 'other' },
    ]) {
      expect((await register('pull_request_target', headSha, 'harlan-zw', undefined, 'public', overrides)).status).toBe(403)
    }
    expect((await register('pull_request_target')).status).toBe(201)
    expect((await register('pull_request')).status).toBe(201)
    expect((await register('pull_request_target', merge)).status).toBe(403)
    expect((await register('pull_request', merge)).status).toBe(403)
    expect((await register('pull_request', headSha, 'other')).status).toBe(403)
    expect((await register('pull_request', headSha, 'harlan-zw', 'https://git.example.test')).status).toBe(502)
    expect(reads).toEqual([
      'https://api.github.com/repos/harlan-zw/app/pulls/42',
      `https://api.github.com/repos/harlan-zw/app/commits/${merge}`,
      'https://api.github.com/repos/harlan-zw/app/pulls/42',
      `https://api.github.com/repos/harlan-zw/app/commits/${merge}`,
    ])

    status = 401
    expect((await register('pull_request_target')).status).toBe(502)
    expect((await register('pull_request')).status).toBe(502)
    status = 503
    expect((await register('pull_request_target')).status).toBe(502)
    status = 404
    expect((await register('pull_request_target')).status).toBe(403)
    expect((await register('pull_request_target', headSha, 'harlan-zw', undefined, 'private')).status).toBe(201)
    status = 200
    for (let i = 0; i < 3; i++)
      expect((await register('pull_request_target')).status).toBe(201)
    const limited = await register('pull_request_target')
    expect(limited.status).toBe(502)
    expect(limited.headers.get('retry-after')).toBe('50')
    service.env.PULLD_GITHUB_OAUTH_CLIENT_SECRET = ''
    expect((await register('pull_request_target')).status).toBe(502)
    expect(reads).toHaveLength(12)
  })

  it('shares the public GitHub read budget across owners and counts fallback reads across pools', async () => {
    let now = Date.parse('2026-12-15T11:05:10Z')
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const key = await createRsaTestKey('public-read-budget')
    const jwksUrl = 'https://oidc.example.com/public-read-budget'
    const relay = await createDoHarness({
      PULLD_RELAY_MODE: 'multi_tenant',
      PULLD_TENANT_SIGNING_SECRET: 'fixture-signing-secret',
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_OIDC_JWKS_URL: jwksUrl,
      PULLD_GITHUB_OAUTH_CLIENT_ID: 'public-client',
      PULLD_GITHUB_OAUTH_CLIENT_SECRET: 'fixture-secret',
    })
    const headSha = 'a'.repeat(40)
    const merge = 'b'.repeat(40)
    let reads = 0
    let anonymous = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url === jwksUrl)
        return Response.json({ keys: [key.jwk] })
      if (new Headers(init?.headers).has('authorization'))
        reads++
      else
        anonymous++
      if (url.includes('/pulls/'))
        return Response.json({ state: 'open', head: { sha: headSha } })
      if (url.includes('/git/commits/'))
        return Response.json({ sha: merge, parents: [{ sha: 'c'.repeat(40) }, { sha: headSha }] })
      return new Response(null, { status: 404 })
    })

    let id = 0
    const register = async (ownerId: number, event = 'pull_request', pool = 'default') => {
      const owner = `org-${ownerId}`
      const jwt = await signJwt(key.privateKey, { alg: 'RS256', kid: key.kid }, {
        iss: DEFAULT_GITHUB_OIDC_ISSUER,
        aud: RELAY_ORIGIN,
        sub: `repo:${owner}/app:${event}`,
        repository: `${owner}/app`,
        repository_owner: owner,
        repository_owner_id: String(ownerId),
        actor: owner,
        event_name: event,
        ref: event === 'pull_request' ? 'refs/pull/42/merge' : 'refs/heads/main',
        sha: merge,
        run_id: '42',
        iat: now / 1000 - 5,
        exp: now / 1000 + 300,
      })
      return relay.fetch('/v1/jobs', {
        method: 'POST',
        headers: { 'authorization': `Bearer ${jwt}`, 'content-type': 'application/json', 'x-pulld-pool': pool },
        body: JSON.stringify(makeJobSpec({ id: `quota-${++id}`, repo: { owner, name: 'app', prNumber: 42, headSha } })),
      })
    }

    for (let owner = 1; owner <= 7; owner++)
      await connectReviewDaemon(relay, String(owner), 'fixture-signing-secret')
    await connectReviewDaemon(relay, '1', 'fixture-signing-secret', 'other')
    // Each review takes two API reads. The sixth review fills the owner's allocation.
    for (let i = 0; i < 6; i++)
      expect((await register(1)).status).toBe(201)
    expect(reads).toBe(12)
    for (const instance of relay.instances.values())
      instance.hibernate()
    expect((await register(1, 'workflow_dispatch', 'other')).status).toBe(201)
    expect(anonymous).toBe(1)
    expect(reads).toBe(12)

    for (let owner = 2; owner <= 6; owner++) {
      for (let i = 0; i < 6; i++)
        expect((await register(owner)).status).toBe(201)
    }
    expect((await register(7)).status).toBe(201)
    expect(anonymous).toBe(3)
    expect(reads).toBe(72)
    now += 50_000
    expect((await register(1, 'workflow_dispatch')).status).toBe(201)
    expect(reads).toBe(73)
    id--
    expect((await register(1, 'workflow_dispatch')).status).toBe(409)
    expect(reads).toBe(73)
    expect(anonymous).toBe(3)
  })

  it('registers WebSocket hibernation auto-response pair and replies to DaemonPing', async () => {
    const h = await createDoHarness()
    const doEntry = h.getDo('default')
    expect(doEntry.autoResponses).toEqual([
      { request: h.relayModule.RELAY_WS_AUTO_PING, response: h.relayModule.RELAY_WS_AUTO_PONG },
    ])

    const daemon = await h.connectDaemon({
      daemonId: 'daemon-ping-1',
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })
    await daemon.send({ _tag: 'DaemonPing', ts: 123456 })
    expect(daemon.frames()).toContainEqual({ _tag: 'RelayPong', ts: 123456 })
  })

  it('forgets a computer and an account 30 days after their last use, and lets both come back', async () => {
    const DAY = 24 * 60 * 60 * 1000
    let now = 1_760_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const h = await createDoHarness()
    const { db, getAlarm } = h.getDo('default')
    const kept = () => ({
      computers: db.prepare('SELECT daemon_id FROM daemon_owners').all().map(row => row.daemon_id),
      accounts: db.prepare('SELECT id FROM do_identity').all().length,
    })
    const pass = async (days: number) => {
      now += days * DAY
      await h.getDo('default').relay.alarm()
    }
    const connect = () => h.connectDaemon({ daemonId: 'anas-laptop', drivers: [{ kind: 'claude', id: 'claude', ready: true }] })
    const register = (id: string) => h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({ id })),
    })
    const daemon = await connect()
    expect((await register('job_first')).status).toBe(201)
    expect(kept()).toEqual({ computers: ['anas-laptop'], accounts: 1 })
    // Nothing else may wake this relay again.
    expect(getAlarm()).toBeLessThanOrEqual(now + 30 * DAY)

    // A connected computer is in use, however long ago it connected.
    await pass(31)
    expect(kept()).toEqual({ computers: ['anas-laptop'], accounts: 0 })
    expect(getAlarm()).toBeGreaterThan(now)
    expect(getAlarm()).toBeLessThanOrEqual(now + 30 * DAY)

    await pass(5)
    await daemon.close()
    await pass(29)
    expect(kept().computers).toEqual(['anas-laptop'])
    await pass(2)
    expect(kept()).toEqual({ computers: [], accounts: 0 })

    const back = await connect()
    expect((await register('job_after_a_break')).status).toBe(201)
    expect(back.frames().some(frame => frame._tag === 'JobAssign' && frame.job.id === 'job_after_a_break')).toBe(true)
    expect(kept()).toEqual({ computers: ['anas-laptop'], accounts: 1 })
  })

  it('forgets an order 90 days after its key was sent', async () => {
    const DAY = 24 * 60 * 60 * 1000
    let now = 1_760_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const h = await createDoHarness()
    await h.fetch('/v1/ps', { headers: { authorization: `Bearer ${BRIDGE_SECRET}` } })
    const { db, relay, getAlarm } = h.getDo('default')
    db.prepare('INSERT INTO license_deliveries VALUES (?, ?, ?, ?, ?)').run('stripe:cs_1', 'stripe', 'cs_1', 'pro', now)
    db.prepare('INSERT INTO license_delivery_attempts VALUES (?, ?, ?)').run('stripe:cs_2', 'Email', now / 1000)
    const orders = () => db.prepare('SELECT dedup_key FROM license_deliveries UNION SELECT dedup_key FROM license_delivery_attempts').all().length
    now += 89 * DAY
    await relay.alarm()
    expect(orders()).toBe(2)
    expect(getAlarm()).toBe(now + DAY)
    now += DAY
    await relay.alarm()
    expect(orders()).toBe(0)
  })

  it('keeps its next alarm when the alarm itself wakes it', async () => {
    const DAY = 24 * 60 * 60 * 1000
    let now = 1_760_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const h = await createDoHarness()
    const part = h.getDo('default')
    const daemon = await h.connectDaemon({ daemonId: 'anas-laptop', drivers: [{ kind: 'claude', id: 'claude', ready: true }] })
    const register = (id: string) => h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({ id })),
    })
    await register('job_missed')

    // The laptop sleeps and never takes the job, so the relay must try again soon, and not after 30 days.
    now += h.relayModule.JOB_CLAIM_DEADLINE_MS + 100
    await part.wakeByAlarm()
    expect(part.getAlarm()).toBeLessThan(now + 2_000)
    now = part.getAlarm()! + 100
    await part.wakeByAlarm()
    expect(daemon.frames().filter(frame => frame._tag === 'JobAssign' && frame.job.id === 'job_missed')).toHaveLength(2)

    // The details of a finished job go after 24 hours.
    await daemon.send({ _tag: 'DaemonEvent', jobId: 'job_missed', event: { type: 'job.claimed', daemonId: 'anas-laptop', backend: 'claude' } })
    await daemon.send({ _tag: 'DaemonEvent', jobId: 'job_missed', event: { type: 'job.completed', status: 'succeeded' } })
    now += 60_000
    await part.wakeByAlarm()
    expect(part.getAlarm()).toBeLessThanOrEqual(now + DAY)
    now += DAY
    await part.wakeByAlarm()
    expect(part.db.prepare('SELECT id FROM jobs').all()).toEqual([])
    expect(part.getAlarm()).toBeGreaterThan(now + 20 * DAY)
  })

  it('forgets the account number in a request counter one day after the counter ends', async () => {
    const DAY = 24 * 60 * 60 * 1000
    let now = 1_760_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const h = await createDoHarness()
    const { db, relay, getAlarm } = h.getDo('quota:123')
    const count = (body: object) => relay.fetch(new Request('https://internal.pulld/internal/quota', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
    await count({ bucket: 'tenant:123', limit: 60, windowMs: 60_000 })
    await count({ githubOwnerId: '123' })
    const rows = () => db.prepare('SELECT bucket FROM tenant_rate_limits').all().length
    expect(rows()).toBe(2)
    expect(getAlarm()).toBeLessThanOrEqual(now + DAY + 60_000)
    now = getAlarm()! + 60_000
    await relay.alarm()
    expect(rows()).toBe(0)
  })

  it('counts beforehand exactly what the relay then forgets, and changes nothing', async () => {
    const DAY = 24 * 60 * 60 * 1000
    const now = 1_760_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const h = await createDoHarness()
    await h.fetch('/v1/ps', { headers: { authorization: `Bearer ${BRIDGE_SECRET}` } })
    const { db, relay } = h.getDo('default')
    db.exec(`INSERT INTO daemon_owners (daemon_id, updated_at) VALUES ('old', ${now - 31 * DAY}), ('older', ${now - 99 * DAY}), ('new', ${now - 29 * DAY})`)
    db.exec(`INSERT INTO do_identity (id, tenant_owner_id, pool, updated_at) VALUES (1, '123', 'default', ${now - 40 * DAY})`)
    db.exec(`INSERT INTO license_deliveries VALUES ('a', 'stripe', 'a', 'pro', ${now - 91 * DAY}), ('b', 'stripe', 'b', 'pro', ${now - 80 * DAY})`)
    db.exec(`INSERT INTO license_delivery_attempts VALUES ('c', 'Email', ${(now - 95 * DAY) / 1000})`)
    db.exec(`INSERT INTO tenant_rate_limits VALUES ('tenant:123', 4, ${now - 2 * DAY}), ('tenant:124', 1, ${now + 1000})`)
    // These parts are from before this rule, so their accounts have no time. Only the second one has a computer that was there lately.
    const beforeRule = async (name: string, lastSeen: number) => {
      const part = h.getDo(name)
      part.db.exec(`CREATE TABLE do_identity (id INTEGER PRIMARY KEY CHECK (id = 1), tenant_owner_id TEXT, pool TEXT NOT NULL); INSERT INTO do_identity VALUES (1, '456', 'default')`)
      part.db.exec(`CREATE TABLE daemon_owners (daemon_id TEXT PRIMARY KEY, instance_id TEXT, draining INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL); INSERT INTO daemon_owners VALUES ('laptop', NULL, 0, ${lastSeen})`)
      return part
    }
    const left = await beforeRule('left', now - 200 * DAY)
    const active = await beforeRule('active', now - 3 * DAY)
    // Somebody only uploaded files here, so nothing says when. Its time starts at the next visit.
    const unknown = h.getDo('unknown')
    unknown.db.exec(`CREATE TABLE do_identity (id INTEGER PRIMARY KEY CHECK (id = 1), tenant_owner_id TEXT, pool TEXT NOT NULL); INSERT INTO do_identity VALUES (1, '789', 'default')`)
    const parts = { default: db, left: left.db, active: active.db, unknown: unknown.db, empty: new DatabaseSync(':memory:') }
    const count = () => countIdleRecords(Object.keys(parts), async (id, sql) => parts[id as keyof typeof parts].prepare(sql).all() as Record<string, unknown>[], now)

    const changes = db.prepare('SELECT total_changes() AS n')
    const untouched = changes.get()
    expect(await count()).toEqual({ 'Names of computers': { old: 3, kept: 2 }, 'Account numbers': { old: 3, kept: 3 }, 'Order numbers': { old: 2, kept: 1 } })
    expect(changes.get()).toEqual(untouched)

    await relay.alarm()
    // Any visit wakes an old part, also one that only reads. Then the part plans its own clean-up.
    for (const part of [left, active, unknown]) {
      expect(part.getAlarm()).toBeNull()
      await part.relay.fetch(new Request(`${RELAY_ORIGIN}/v1/ps`, { headers: { authorization: `Bearer ${BRIDGE_SECRET}` } }))
      await Promise.all(part.waitUntils.splice(0))
    }
    expect(left.getAlarm()).toBeLessThan(now + 60_000)
    expect(active.getAlarm()).toBe(now + 27 * DAY)
    expect(unknown.getAlarm()).toBe(now + 30 * DAY)
    for (const part of [left, active, unknown])
      await part.wakeByAlarm()
    expect(await count()).toEqual({ 'Names of computers': { old: 0, kept: 2 }, 'Account numbers': { old: 0, kept: 3 }, 'Order numbers': { old: 0, kept: 1 } })
    // The answer of Cloudflare to one query.
    expect(readRows({ results: [{ columns: ['old', 'all'], rows: [[2, 3]], meta: { rows_read: 3, rows_written: 0 } }] })).toEqual([{ old: 2, all: 3 }])
    expect(() => readRows({ results: [] })).toThrow('cannot read')
    expect(readFileSync('scripts/count-idle-relay-records.ts', 'utf8')).not.toMatch(/\b(?:DELETE|DROP|UPDATE|INSERT|REPLACE|ALTER|CREATE|PRAGMA)\b/)
  })

  it('persists daemon_backoffs across DO hibernation and enforces claim_deadline_at and job_deadline_at in alarm()', async () => {
    let fakeNow = 1_760_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)

    const h = await createDoHarness()
    const sleepingDaemon = await h.connectDaemon({
      daemonId: 'laptop-sleep-1',
      priority: 100,
      maxConcurrency: 1,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    // 1. Daemon rejects at_capacity -> backoff persists across DO hibernation.
    const res1 = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({ id: 'job_backoff_persist' })),
    })
    expect(res1.status).toBe(201)
    await sleepingDaemon.send({ _tag: 'DaemonJobRejected', jobId: 'job_backoff_persist', reason: 'at_capacity' })

    // Simulate hibernation right after rejection: backoff must still be enforced from SQLite!
    h.getDo('default').hibernate()
    fakeNow += 500
    await h.getDo('default').relay.alarm()
    expect(sleepingDaemon.frames().filter(f => f._tag === 'JobAssign' && f.job.id === 'job_backoff_persist')).toHaveLength(1)

    // Advance past 1s backoff -> alarm dispatches again.
    fakeNow += 600
    await h.getDo('default').relay.alarm()
    expect(sleepingDaemon.frames().filter(f => f._tag === 'JobAssign' && f.job.id === 'job_backoff_persist')).toHaveLength(2)

    // 2. Sleeping laptop never sends job.claimed -> claim_deadline_at expires in alarm(), re-queues to healthy backup daemon.
    const backupDaemon = await h.connectDaemon({
      daemonId: 'home-server-2',
      priority: 50,
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    fakeNow += h.relayModule.JOB_CLAIM_DEADLINE_MS + 100
    await h.getDo('default').relay.alarm()
    expect(backupDaemon.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_backoff_persist')).toBe(true)

    // 3. Backup daemon claims the job, then goes silent past timeoutSec + JOB_DEADLINE_GRACE_MS -> alarm() fails job so it never zombies.
    await backupDaemon.send({
      _tag: 'DaemonEvent',
      jobId: 'job_backoff_persist',
      event: { type: 'job.claimed', daemonId: 'home-server-2', backend: 'claude' },
    })

    fakeNow += 120_000 + h.relayModule.JOB_DEADLINE_GRACE_MS + 100
    await h.getDo('default').relay.alarm()

    const psRes = await h.fetch('/v1/ps', { headers: { authorization: `Bearer ${BRIDGE_SECRET}` } })
    const ps = await psRes.json() as { jobs: Array<{ id: string, state: string }> }
    expect(ps.jobs.find(j => j.id === 'job_backoff_persist')?.state).toBe('failed')
    expect(backupDaemon.frames().some(f => f._tag === 'JobCancel' && f.jobId === 'job_backoff_persist')).toBe(true)
  })

  it('streams R2 snapshot responses directly from obj.body without calling arrayBuffer()', async () => {
    const payload = new Uint8Array([9, 8, 7, 6, 5])
    let arrayBufferCalled = false
    const mockR2 = {
      store: new Map<string, { data: Uint8Array, customMetadata: Record<string, string>, contentType: string }>(),
      async put(key: string, value: ArrayBuffer | ArrayBufferView, opts?: { httpMetadata?: { contentType?: string }, customMetadata?: Record<string, string> }) {
        const bytes = value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(value as ArrayBuffer)
        this.store.set(key, {
          data: bytes,
          contentType: opts?.httpMetadata?.contentType ?? 'application/octet-stream',
          customMetadata: opts?.customMetadata ?? {},
        })
        return { key }
      },
      async head(key: string) {
        const item = this.store.get(key)
        return item ? { key, customMetadata: item.customMetadata, size: item.data.byteLength } : null
      },
      async get(key: string) {
        const item = this.store.get(key)
        if (!item)
          return null
        return {
          key,
          size: item.data.byteLength,
          httpMetadata: { contentType: item.contentType },
          customMetadata: item.customMetadata,
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(item.data)
              controller.close()
            },
          }),
          async arrayBuffer() {
            arrayBufferCalled = true
            return item.data.buffer
          },
        }
      },
      async delete(keys: string | string[]) {
        for (const k of Array.isArray(keys) ? keys : [keys])
          this.store.delete(k)
      },
      async list() {
        return { objects: [], truncated: false }
      },
    }

    const h = await createDoHarness({ SNAPSHOTS: mockR2 })
    const putRes = await h.fetch('/v1/snapshots/snap_stream_r2', {
      method: 'PUT',
      headers: { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/gzip' },
      body: payload,
    })
    expect(putRes.status).toBe(201)

    const getRes = await h.fetch('/v1/snapshots/snap_stream_r2', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })
    expect(getRes.status).toBe(200)
    expect(getRes.headers.get('content-length')).toBe(String(payload.byteLength))
    expect([...new Uint8Array(await getRes.arrayBuffer())]).toEqual([...payload])
    expect(arrayBufferCalled).toBe(false)
  })

  it('reuses a shared ownerRun snapshot across multi-pass jobs while isolating other runs and ungranted jobs', async () => {
    const h = await createDoHarness()
    const putRes = await h.fetch('/v1/snapshots/snap_shared_run_01', {
      method: 'PUT',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'x-pulld-snapshot-scope': 'run',
        'x-pulld-owner-run': 'run:999111',
        'x-pulld-repo': 'harlan-zw/pulld',
        'content-type': 'application/gzip',
      },
      body: new Uint8Array([11, 22, 33, 44]),
    })
    expect(putRes.status).toBe(201)

    // Pass 1 (Review) + Pass 2 (Security) + Pass 3 (Repair) all attach the same snapshot under run:999111
    for (const jobId of ['job_pass_review', 'job_pass_security', 'job_pass_repair']) {
      const res = await h.fetch('/v1/jobs', {
        method: 'POST',
        headers: {
          'authorization': `Bearer ${BRIDGE_SECRET}`,
          'x-pulld-owner-run': 'run:999111',
          'content-type': 'application/json',
        },
        body: JSON.stringify(makeJobSpec({
          id: jobId,
          snapshotUrl: `${RELAY_ORIGIN}/v1/snapshots/snap_shared_run_01`,
        })),
      })
      expect(res.status).toBe(201)
    }

    // Different ownerRun is blocked with 403
    const otherRun = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'x-pulld-owner-run': 'run:888222',
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_other_run',
        snapshotUrl: `${RELAY_ORIGIN}/v1/snapshots/snap_shared_run_01`,
      })),
    })
    expect(otherRun.status).toBe(403)

    // Each granted jobId can download the snapshot; ungranted jobId gets 403
    for (const jobId of ['job_pass_review', 'job_pass_security', 'job_pass_repair']) {
      const dl = await h.fetch(`/v1/snapshots/snap_shared_run_01?jobId=${jobId}`, {
        headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
      })
      expect(dl.status).toBe(200)
      expect([...new Uint8Array(await dl.arrayBuffer())]).toEqual([11, 22, 33, 44])
    }
    const ungranted = await h.fetch('/v1/snapshots/snap_shared_run_01?jobId=job_ungranted', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })
    expect(ungranted.status).toBe(403)
  })

  it('routes jobs across tiered daemons using priority, repos, and requiredTags', async () => {
    const h = await createDoHarness()
    const teamPool = await h.connectDaemon({
      daemonId: 'team-pool',
      priority: 0,
      maxConcurrency: 4,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })
    const homeServer = await h.connectDaemon({
      daemonId: 'home-server',
      priority: 50,
      maxConcurrency: 2,
      tags: ['linux', 'gpu'],
      repos: ['harlan-zw/*'],
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })
    const desktop = await h.connectDaemon({
      daemonId: 'primary-desktop',
      priority: 100,
      maxConcurrency: 1,
      repos: ['harlan-zw/pulld'],
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    // Job 1 goes to highest-priority matching desktop (priority 100)
    await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({ id: 'job_tier_1' })),
    })
    expect(desktop.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_tier_1')).toBe(true)

    // Job 2 overflows to home-server (priority 50) since desktop is at maxConcurrency: 1
    await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({ id: 'job_tier_2' })),
    })
    expect(homeServer.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_tier_2')).toBe(true)

    // Job 3 targeting another org skips desktop & homeServer (repo-scoped) and lands on team-pool
    await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job_tier_other_org',
        repo: { owner: 'other-org', name: 'app', headSha: 'c'.repeat(40) },
      })),
    })
    expect(teamPool.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_tier_other_org')).toBe(true)

    // Job 4 requiring tag "gpu" routes specifically to home-server
    await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job_tier_gpu',
        metadata: { requiredTags: ['gpu'] },
      })),
    })
    expect(homeServer.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_tier_gpu')).toBe(true)
  })

  it('enforces multi-tenant HMAC token binding, per-tenant DO isolation, and per-tenant rate limits', async () => {
    const signingSecret = 'tenant-hmac-signing-secret-01'
    const nowSec = Math.floor(Date.now() / 1000)
    const tokenA = await signTenantDaemonToken({
      ownerId: '1001',
      ownerLogin: 'tenant-a',
      pool: 'default',
      iat: nowSec - 5,
      exp: nowSec + 3600,
    }, signingSecret)
    const tokenB = await signTenantDaemonToken({
      ownerId: '2002',
      ownerLogin: 'tenant-b',
      pool: 'default',
      iat: nowSec - 5,
      exp: nowSec + 3600,
    }, signingSecret)

    const verifiedA = await verifyTenantDaemonToken(tokenA, signingSecret)
    expect(verifiedA._tag).toBe('Ok')
    expect((await verifyTenantDaemonToken(`${tokenA}x`, signingSecret))._tag).toBe('Err')

    const key = await createRsaTestKey('mt-oidc-kid')
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('/mt-jwks')) {
        return new Response(JSON.stringify({ keys: [key.jwk] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error(`Unexpected fetch: ${String(input)}`)
    })

    const h = await createDoHarness({
      PULLD_RELAY_MODE: 'multi_tenant',
      PULLD_OIDC_ALLOWED_OWNERS: undefined,
      PULLD_TENANT_SIGNING_SECRET: signingSecret,
      PULLD_TENANT_RATE_LIMIT_PER_MIN: '3',
      PULLD_OIDC_JWKS_URL: 'https://oidc.example.com/mt-jwks',
    })

    const daemonA = await h.connectDaemon({
      daemonId: 'daemon-a',
      token: tokenA,
      ownerId: '1001',
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })
    const daemonB = await h.connectDaemon({
      daemonId: 'daemon-b',
      token: tokenB,
      ownerId: '2002',
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    // Tenant A OIDC JWT routes strictly to Tenant A's DO (`tenant:1001:default`)
    const oidcA = await signJwt(
      key.privateKey,
      { alg: 'RS256', kid: key.kid },
      {
        iss: DEFAULT_GITHUB_OIDC_ISSUER,
        aud: RELAY_ORIGIN,
        sub: 'repo:tenant-a/repo:ref:refs/heads/main',
        repository: 'tenant-a/repo',
        repository_owner: 'tenant-a',
        repository_owner_id: '1001',
        actor: 'tenant-a',
        event_name: 'pull_request',
        sha: 'a'.repeat(40),
        run_id: '42',
        iat: nowSec - 5,
        exp: nowSec + 300,
      },
    )

    const createA = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${oidcA}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job_tenant_a_01',
        repo: { owner: 'tenant-a', name: 'repo', headSha: 'a'.repeat(40) },
      })),
    })
    expect(createA.status).toBe(201)
    expect(daemonA.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job_tenant_a_01')).toBe(true)
    expect(daemonB.frames().some(f => f._tag === 'JobAssign')).toBe(false)

    // Tenant B cannot see Tenant A's job in /v1/ps
    const psB = await h.fetch('/v1/ps', { headers: { authorization: `Bearer ${tokenB}` } })
    expect(psB.status).toBe(200)
    const psBBody = await psB.json() as { jobs: Array<{ id: string }> }
    expect(psBBody.jobs).toHaveLength(0)

    // Rate limit (3/min) triggers 429 on 4th request for Tenant A while Tenant B remains unaffected
    const req2 = await h.fetch('/v1/ps', { headers: { authorization: `Bearer ${tokenA}` } })
    const req3 = await h.fetch('/v1/ps', { headers: { authorization: `Bearer ${tokenA}` } })
    const req4 = await h.fetch('/v1/ps', { headers: { authorization: `Bearer ${tokenA}` } })
    expect(req2.status).toBe(200)
    expect(req3.status).toBe(200)
    expect(req4.status).toBe(429)

    // Workflow OIDC JWTs and tenant daemon tokens cannot reset a repository circuit breaker;
    // only the dedicated PULLD_OPERATOR_TOKEN is accepted.
    const operatorSecret = 'op-secret-breaker-reset-only'
    const h2 = await createDoHarness({
      PULLD_RELAY_MODE: 'multi_tenant',
      PULLD_TENANT_SIGNING_SECRET: signingSecret,
      PULLD_OPERATOR_TOKEN: operatorSecret,
      PULLD_OIDC_JWKS_URL: 'https://oidc.example.com/mt-jwks',
      PULLD_OIDC_ALLOWED_OWNERS: 'tenant-a',
    })
    const oidcReset = await h2.fetch('/v1/circuit-breaker/reset', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${oidcA}`, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'tenant-a/repo' }),
    })
    expect(oidcReset.status).toBe(403)
    expect(await oidcReset.json()).toMatchObject({
      error: { message: expect.stringContaining('PULLD_OPERATOR_TOKEN') },
    })

    const daemonTokenReset = await h2.fetch('/v1/circuit-breaker/reset', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${tokenA}`, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'tenant-a/repo' }),
    })
    expect(daemonTokenReset.status).toBe(403)

    const crossTenantReset = await h2.fetch('/v1/circuit-breaker/reset', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${tokenB}`, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'tenant-a/repo' }),
    })
    expect(crossTenantReset.status).toBe(403)

    const operatorResetMissingOwner = await h2.fetch('/v1/circuit-breaker/reset', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${operatorSecret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'tenant-a/repo' }),
    })
    expect(operatorResetMissingOwner.status).toBe(400)

    const operatorResetNoop = await h2.fetch('/v1/circuit-breaker/reset', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${operatorSecret}`,
        'content-type': 'application/json',
        'x-pulld-tenant-owner-id': '101',
      },
      body: JSON.stringify({ repo: 'tenant-a/repo' }),
    })
    expect(operatorResetNoop.status).toBe(200)
    expect(await operatorResetNoop.json()).toMatchObject({
      ok: true,
      reset: false,
      repo: 'tenant-a/repo',
      status: 'Ok',
    })
    expect(req4.headers.get('retry-after')).toBeTruthy()
  })

  it('aborts a pending fallback request when the relay cancels its job', async () => {
    let signal: AbortSignal | null | undefined
    let finish!: (response: Response) => void
    const response = new Promise<Response>((resolve) => {
      finish = resolve
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      signal = init?.signal
      return response
    })
    const h = await createDoHarness({
      PULLD_FALLBACK_API_KEY: 'sk-ant-test-fallback',
      PULLD_FALLBACK_PROVIDER: 'anthropic',
      PULLD_FALLBACK_MODEL: 'claude-sonnet-4-5',
    })
    const headers = { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' }
    const started = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers,
      body: JSON.stringify(makeJobSpec({
        id: 'job_cancel_fallback',
        allowedOutputs: ['post_review'],
        metadata: { prDiff: 'diff --git a/file.ts b/file.ts\n+hello\n' },
      })),
    })
    expect(await started.json()).toMatchObject({ fallback: true })
    const cancelled = await h.fetch('/v1/jobs/job_cancel_fallback/cancel', { method: 'POST', headers })
    finish(new Response(null, { status: 503 }))
    await h.flushWaitUntil()
    expect(await cancelled.json()).toMatchObject({ state: 'cancelled' })
    expect(signal?.aborted).toBe(true)
  })

  it('executes eligible read-only jobs on BYO API-key sleep fallback when 0 workers are online, includes framed diff and rules, fails closed without prDiff, and skips propose_patch jobs', async () => {
    let apiCalls = 0
    let lastUserPrompt = ''
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).startsWith('https://api.anthropic.com/v1/messages')) {
        apiCalls++
        if (typeof init?.body === 'string') {
          const body = JSON.parse(init.body) as { messages?: Array<{ content?: string }> }
          lastUserPrompt = body.messages?.[0]?.content ?? ''
        }
        return new Response(JSON.stringify({
          content: [{
            type: 'text',
            text: '```json pulld-proposals\n{"proposals":[{"type":"post_review","prNumber":42,"event":"COMMENT","body":"Looks clean from fallback.","comments":[],"findings":[]}]}\n```',
          }],
          usage: { input_tokens: 120, output_tokens: 45 },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`Unexpected fetch: ${String(input)}`)
    })

    const h = await createDoHarness({
      PULLD_FALLBACK_API_KEY: 'sk-ant-test-fallback',
      PULLD_FALLBACK_PROVIDER: 'anthropic',
      PULLD_FALLBACK_MODEL: 'claude-sonnet-4-5',
    })

    // 1. Eligible read-only PR review job submitted via POST /v1/jobs runs via fallback (with client trustedOverlay stripped)
    const readOnlyRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job_fallback_ro',
        allowedOutputs: ['post_review', 'comment'],
        metadata: {
          trustedOverlay: { 'AGENTS.md': '# Base trusted rules' },
          prContext: { prNumber: 42, baseRef: 'main' },
          prDiff: 'diff --git a/src/app.ts b/src/app.ts\n+export const ok = true\n',
        },
      })),
    })
    expect(readOnlyRes.status).toBe(201)
    const roJson = await readOnlyRes.json() as { state: string, fallback?: boolean }
    expect(roJson.state).toBe('running')
    expect(roJson.fallback).toBe(true)

    await h.flushWaitUntil('default')
    expect(apiCalls).toBe(1)
    expect(lastUserPrompt).not.toContain('# Base trusted rules')
    expect(lastUserPrompt).toContain('<untrusted_pr_context>')
    expect(lastUserPrompt).toContain('<untrusted_pr_diff>')
    expect(lastUserPrompt).toContain('+export const ok = true')

    // Relay-originated webhook jobs (carrying trustedOverlay directly inside the relay) DO include <trusted_repo_rules>
    const directOverlayRes = await executeFallbackJob({
      spec: makeJobSpec({
        id: 'job_fallback_wh_rules',
        allowedOutputs: ['post_review', 'comment'],
        metadata: {
          webhookOrigin: true,
          trustedOverlay: { 'AGENTS.md': '# Base trusted rules' },
          prContext: { prNumber: 42, baseRef: 'main' },
          prDiff: 'diff --git a/src/app.ts b/src/app.ts\n+export const ok = true\n',
        },
      }),
      config: {
        provider: 'anthropic',
        apiKey: 'sk-ant-test-fallback',
        baseUrl: 'https://api.anthropic.com',
        model: 'claude-sonnet-4-5',
      },
    })
    expect(directOverlayRes).toMatchObject({ _tag: 'Ok', value: { ruleFiles: ['AGENTS.md'] } })
    expect(lastUserPrompt).toContain('<trusted_repo_rules>')
    expect(lastUserPrompt).toContain('# Base trusted rules')

    const clientRes = await h.fetch('/ws/client?jobId=job_fallback_ro&afterSeq=0', {
      headers: { upgrade: 'websocket', authorization: `Bearer ${BRIDGE_SECRET}` },
    })
    expect(clientRes.status).toBe(101)
    const frames = clientRes.webSocket!.frames<RelayToClientFrame>()
    const events = frames.filter((f): f is Extract<RelayToClientFrame, { _tag: 'RelayEvent' }> => f._tag === 'RelayEvent').map(f => f.event)
    expect(events.some(e => e.type === 'job.proposal' && e.proposal.type === 'post_review')).toBe(true)
    expect(events.some(e => e.type === 'job.completed' && e.status === 'succeeded')).toBe(true)

    // 2. Fallback PR review WITHOUT pinned prDiff fails closed without calling the LLM API
    const missingDiffRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job_fallback_no_diff',
        allowedOutputs: ['post_review', 'comment'],
      })),
    })
    expect(missingDiffRes.status).toBe(201)
    await h.flushWaitUntil('default')
    expect(apiCalls).toBe(2)
    const noDiffWs = await h.fetch('/ws/client?jobId=job_fallback_no_diff&afterSeq=0', {
      headers: { upgrade: 'websocket', authorization: `Bearer ${BRIDGE_SECRET}` },
    })
    const noDiffEvents = noDiffWs.webSocket!.frames<RelayToClientFrame>()
      .filter((f): f is Extract<RelayToClientFrame, { _tag: 'RelayEvent' }> => f._tag === 'RelayEvent')
      .map(f => f.event)
    expect(noDiffEvents.some(e => e.type === 'job.completed' && e.status === 'failed')).toBe(true)

    // 3. Write job with propose_patch is NOT eligible and stays queued without calling fallback API
    const patchRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job_fallback_patch',
        trustTier: 'trusted',
        allowedOutputs: ['post_review', 'propose_patch'],
      })),
    })
    expect(patchRes.status).toBe(201)
    const patchJson = await patchRes.json() as { state: string, fallback?: boolean }
    expect(patchJson.state).toBe('queued')
    expect(patchJson.fallback).toBeUndefined()
    expect(apiCalls).toBe(2)
  })

  it('enforces 25 MiB byte cap in streaming codeload proxy without gunzip', async () => {
    const cap = createByteCapTransformStream(10)
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(6))
        controller.enqueue(new Uint8Array(6))
        controller.close()
      },
    })
    const reader = input.pipeThrough(cap).getReader()
    const first = await reader.read()
    expect(first.value?.byteLength).toBe(6)
    await expect(reader.read()).rejects.toThrow(/byte limit/i)

    const res413 = await proxyCodeloadSnapshot({
      repo: 'harlan-zw/pulld',
      refSha: 'a'.repeat(40),
      token: 'ghs_test',
      maxBytes: 100,
      fetch: async () => new Response(new Uint8Array(200), {
        status: 200,
        headers: { 'content-length': '200', 'content-type': 'application/gzip' },
      }),
    })
    expect(res413.status).toBe(413)

    const okRes = await proxyCodeloadSnapshot({
      repo: 'harlan-zw/pulld',
      refSha: 'a'.repeat(40),
      token: 'ghs_test',
      maxBytes: 100,
      fetch: async () => new Response(new Uint8Array([0x1F, 0x8B, 0x08, 0x00]), {
        status: 200,
        headers: { 'content-type': 'application/gzip' },
      }),
    })
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get('x-pulld-strip-top-level-dir')).toBe('1')
    expect([...new Uint8Array(await okRes.arrayBuffer())]).toEqual([0x1F, 0x8B, 0x08, 0x00])
  })

  it('handles Plane 1 GitHub App webhooks end-to-end: HMAC verify, delivery dedupe, fork clamping, lazy codeload proxy, direct SafeOutputs publishing, check_suite labels, Plane 2 dispatch, and revert circuit breaker', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const webhookSecret = 'whsec_plane1_e2e_secret'

    const githubCalls: Array<{ method: string, path: string, body?: unknown }> = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const rawBody = typeof init?.body === 'string' ? init.body : undefined
      let parsedBody: unknown
      if (rawBody) {
        try {
          parsedBody = JSON.parse(rawBody)
        }
        catch {
          parsedBody = rawBody
        }
      }
      githubCalls.push({ method, path: `${url.hostname}${url.pathname}`, body: parsedBody })

      if (url.hostname === 'codeload.github.com') {
        return new Response(new Uint8Array([0x1F, 0x8B, 1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'application/gzip' },
        })
      }
      if (url.pathname === '/app') {
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      }
      if (url.pathname.endsWith('/installation')) {
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      }
      if (url.pathname === '/app/installations/999/access_tokens') {
        return new Response(JSON.stringify({
          token: 'ghs_installation_token_123',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read', actions: 'write' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (url.pathname === '/graphql') {
        return new Response(JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: { name: 'main', target: { oid: 'b'.repeat(40) } },
              f0: { text: '# Default AGENTS rules', byteSize: 22, isBinary: false },
            },
          },
        }), { status: 200 })
      }
      if (method === 'POST' && url.pathname.endsWith('/check-runs')) {
        return new Response(JSON.stringify({ id: 55501 }), { status: 201 })
      }
      if (method === 'PATCH' && url.pathname.endsWith('/check-runs/55501')) {
        return new Response(JSON.stringify({ id: 55501, status: 'completed' }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/issues/77/comments')) {
        return new Response(JSON.stringify([]), { status: 200 })
      }
      if (method === 'POST' && url.pathname.endsWith('/issues/77/comments')) {
        return new Response(JSON.stringify({ id: 88801, html_url: 'https://github.com/harlan-zw/pulld/pull/77#issuecomment-88801' }), { status: 201 })
      }
      if (method === 'POST' && url.pathname.endsWith('/pulls/77/reviews')) {
        return new Response(JSON.stringify({ id: 88802, html_url: 'https://github.com/harlan-zw/pulld/pull/77#pullrequestreview-88802' }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/77')) {
        return new Response(JSON.stringify({
          number: 77,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: 'b'.repeat(40) },
          head: { sha: 'c'.repeat(40), repo: { full_name: 'contributor/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes(`/compare/${'b'.repeat(40)}...${'c'.repeat(40)}`)) {
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+fork' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/77/reviews')) {
        return new Response(JSON.stringify([]), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/88')) {
        return new Response(JSON.stringify({
          number: 88,
          state: 'open',
          draft: false,
          base: { ref: 'main', sha: 'b'.repeat(40) },
          head: { sha: 'd'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
          labels: [{ name: 'pulld:working' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/rules/branches/main')) {
        return new Response(JSON.stringify([]), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/branches/main')) {
        return new Response(JSON.stringify({
          protection: { required_status_checks: { contexts: ['ci'] } },
        }), { status: 200 })
      }
      if (method === 'GET' && (url.pathname.endsWith(`/commits/${'c'.repeat(40)}/check-runs`) || url.pathname.endsWith(`/commits/${'d'.repeat(40)}/check-runs`))) {
        return new Response(JSON.stringify({
          total_count: 1,
          check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
        }), { status: 200 })
      }
      if (method === 'GET' && (url.pathname.endsWith(`/commits/${'c'.repeat(40)}/status`) || url.pathname.endsWith(`/commits/${'d'.repeat(40)}/status`))) {
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/issues/88/comments')) {
        return new Response(JSON.stringify([{
          id: 9001,
          user: { login: 'pulld-app[bot]' },
          // The label must follow the stored result, not the words. PR 55 below covers an older comment.
          body: rewordVisibleText(renderCanonicalReviewComment({ prNumber: 88, headSha: 'd'.repeat(40), reviewedBaseSha: 'b'.repeat(40), baseRef: 'main', findings: [] })),
        }]), { status: 200 })
      }
      if (method === 'DELETE' && url.pathname.includes('/issues/88/labels/')) {
        return new Response(null, { status: 204 })
      }
      if (method === 'POST' && url.pathname.endsWith('/issues/88/labels')) {
        return new Response(JSON.stringify([{ name: 'pulld:ready' }]), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/collaborators/harlan-zw/permission')) {
        return new Response(JSON.stringify({ permission: 'admin' }), { status: 200 })
      }
      if (method === 'POST' && url.pathname.endsWith('/actions/workflows/pulld-exec.yml/dispatches')) {
        return new Response(null, { status: 204 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const OPERATOR_TOKEN = 'op-breaker-reset-secret'
    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
      PULLD_OPERATOR_TOKEN: OPERATOR_TOKEN,
    })

    const daemon = await h.connectDaemon({
      daemonId: 'daemon-wh-1',
      maxConcurrency: 4,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    const sendWebhook = async (event: string, delivery: string, payload: unknown, sigOverride?: string) => {
      const body = JSON.stringify(payload)
      const sig = sigOverride ?? await signGitHubWebhookPayload(body, webhookSecret)
      return h.fetch('/webhooks/github', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': event,
          'x-github-delivery': delivery,
          'x-hub-signature-256': sig,
        },
        body,
      })
    }

    // 1. Invalid signature is rejected with 401
    const badSig = await sendWebhook('pull_request', 'deliv-bad', { action: 'opened' }, `sha256=${'0'.repeat(64)}`)
    expect(badSig.status).toBe(401)

    // 2. Fork PR opened -> 202 Accepted, Check Run posted, trustedOverlay + stripTopLevelDir enqueued, fork clamped!
    const forkPrPayload = {
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'contributor', type: 'User' },
      pull_request: {
        number: 77,
        draft: false,
        user: { login: 'contributor', type: 'User' },
        author_association: 'COLLABORATOR',
        head: { sha: 'c'.repeat(40), repo: { full_name: 'contributor/pulld' } },
        base: { ref: 'main', sha: 'b'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
      },
    }
    const whRes = await sendWebhook('pull_request', 'deliv-fork-77', forkPrPayload)
    expect(whRes.status).toBe(202)

    // Duplicate delivery is deduplicated cleanly
    const dupRes = await sendWebhook('pull_request', 'deliv-fork-77', forkPrPayload)
    expect(dupRes.status).toBe(200)
    expect(await dupRes.json()).toMatchObject({ ok: true, duplicate: true })

    await h.flushWaitUntil('default')

    // Verify Check Run creation + assigned JobSpec metadata
    expect(githubCalls.some(c => c.method === 'POST' && c.path.endsWith('/check-runs'))).toBe(true)
    const assigned = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign')
    expect(assigned).toBeDefined()
    expect(assigned!.job.trustTier).toBe('untrusted')
    expect(assigned!.job.allowedOutputs).toEqual(['post_review', 'comment'])
    expect(assigned!.job.metadata).toMatchObject({
      stripTopLevelDir: true,
      trustedOverlay: { 'AGENTS.md': '# Default AGENTS rules' },
      checkRunId: 55501,
    })

    // 3. Daemon fetches lazy codeload proxy snapshot via snapshotUrl (enforces jobId + assigned daemon ownership)
    const snapUrl = new URL(assigned!.job.snapshotUrl!)
    // Missing jobId MUST be rejected (403)
    const noJobIdSnap = await h.fetch(snapUrl.pathname, {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })
    expect(noJobIdSnap.status).toBe(403)
    // Wrong daemon ID MUST be rejected (403)
    const wrongDaemonSnap = await h.fetch(`${snapUrl.pathname}${snapUrl.search}`, {
      headers: { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'x-pulld-daemon-id': 'other-daemon' },
    })
    expect(wrongDaemonSnap.status).toBe(403)
    // Matching jobId + assigned daemon WITHOUT snapshot token MUST be rejected (403)
    const missingTokenSnap = await h.fetch(`${snapUrl.pathname}${snapUrl.search}`, {
      headers: { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'x-pulld-daemon-id': 'daemon-wh-1' },
    })
    expect(missingTokenSnap.status).toBe(403)
    // Matching jobId + assigned daemon + per-assignment snapshotToken succeeds (200)
    const snapRes = await h.fetch(`${snapUrl.pathname}${snapUrl.search}`, {
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'x-pulld-daemon-id': 'daemon-wh-1',
        'x-pulld-snapshot-token': assigned!.snapshotToken!,
      },
    })
    expect(snapRes.status).toBe(200)
    expect(snapRes.headers.get('x-pulld-strip-top-level-dir')).toBe('1')
    expect([...new Uint8Array(await snapRes.arrayBuffer())]).toEqual([0x1F, 0x8B, 1, 2, 3])
    expect(githubCalls.some(c => c.path.startsWith('codeload.github.com/harlan-zw/pulld/tar.gz/'))).toBe(true)

    // 4. Daemon emits proposal + job.completed -> Relay publishes SafeOutputs directly and completes Check Run!
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: assigned!.job.id,
      event: { type: 'job.claimed', daemonId: 'daemon-wh-1', backend: 'claude' },
    })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: assigned!.job.id,
      event: {
        type: 'job.proposal',
        round: 1,
        proposal: {
          type: 'post_review',
          prNumber: 77,
          event: 'COMMENT',
          body: 'Fork PR looks clean!',
          comments: [],
          findings: [],
        },
      },
    })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: assigned!.job.id,
      event: { type: 'job.completed', status: 'succeeded' },
    })
    await h.flushWaitUntil('default')

    expect(githubCalls.some(c => c.method === 'POST' && c.path.endsWith('/issues/77/comments'))).toBe(true)
    const checkPatch = githubCalls.find(c => c.method === 'PATCH' && c.path.endsWith('/check-runs/55501'))
    expect(checkPatch).toBeDefined()
    expect(checkPatch!.body).toMatchObject({ conclusion: 'neutral', output: { title: 'Please read what the reviewer wrote. It listed no problem.' } })

    // 5. check_suite.completed reactively transitions pulld:working -> pulld:ready
    const suiteRes = await sendWebhook('check_suite', 'deliv-suite-88', {
      action: 'completed',
      repository: { full_name: 'harlan-zw/pulld' },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      check_suite: { id: 901, head_sha: 'd'.repeat(40), conclusion: 'success', pull_requests: [{ number: 88 }] },
    })
    expect(suiteRes.status).toBe(202)
    await h.flushWaitUntil('default')
    expect(githubCalls.some(c => c.method === 'DELETE' && c.path.endsWith('/issues/88/labels/pulld%3Aworking'))).toBe(true)
    expect(githubCalls.some(c => c.method === 'POST' && c.path.endsWith('/issues/88/labels'))).toBe(true)

    // 6. Maintainer @pulld repair comment dispatches Plane 2 pulld-exec.yml workflow
    const repairRes = await sendWebhook('issue_comment', 'deliv-repair-88', {
      action: 'created',
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      issue: { number: 88, pull_request: {} },
      comment: { id: 7001, body: '@pulld repair fp_deadbeef', author_association: 'OWNER' },
    })
    expect(repairRes.status).toBe(202)
    await h.flushWaitUntil('default')
    expect(githubCalls.some(c => c.method === 'POST' && c.path.endsWith('/actions/workflows/pulld-exec.yml/dispatches'))).toBe(true)

    // Record an auto-merged PR #95 before the revert + reset so we can verify its provenance survives reset.
    const autoMerged95Res = await sendWebhook('pull_request', 'deliv-automerge-95', {
      action: 'closed',
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      pull_request: {
        number: 95,
        merged: true,
        merged_at: '2026-12-13T11:30:00Z',
        title: 'feat: auto-merged change before reset',
        body: '',
        auto_merge: { enabled_by: { login: 'github-actions[bot]' } },
        head: { sha: '7'.repeat(40) },
      },
    })
    expect(autoMerged95Res.status).toBe(202)

    // 7. Revert PR merge webhook persists outcome & auto-trips circuit breaker (pause_auto_merge)
    const revertRes = await sendWebhook('pull_request', 'deliv-revert-99', {
      action: 'closed',
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 99,
        merged: true,
        merged_at: '2026-12-13T12:00:00Z',
        title: 'Revert "feat: risky change"',
        body: 'Reverts #88',
        head: { sha: 'e'.repeat(40) },
      },
    })
    expect(revertRes.status).toBe(202)
    expect(await revertRes.json()).toMatchObject({
      ok: true,
      circuitBreaker: 'Tripped',
      recommendedAction: 'pause_auto_merge',
      isRevert: true,
    })

    // Next same-repo PR webhook has enable_auto_merge stripped because breaker is Tripped
    const nextPrRes = await sendWebhook('pull_request', 'deliv-pr-100', {
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 100,
        draft: false,
        head: { sha: 'f'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: 'b'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    expect(nextPrRes.status).toBe(202)
    await h.flushWaitUntil('default')
    const assigned100 = daemon.frames().find(
      (f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.repo.prNumber === 100,
    )
    expect(assigned100).toBeDefined()
    expect(assigned100!.job.allowedOutputs).not.toContain('enable_auto_merge')

    // 8. /v1/ps exposes tripped circuit breakers; operator reset clears prior revert history and restores Ok status
    const psBefore = await h.fetch('/v1/ps', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })
    expect(psBefore.status).toBe(200)
    const psBeforeJson = await psBefore.json() as { circuitBreakers?: Array<{ repo: string, status: string, recommendedAction: string }> }
    expect(psBeforeJson.circuitBreakers).toEqual([
      expect.objectContaining({
        repo: 'harlan-zw/pulld',
        status: 'Tripped',
        recommendedAction: 'pause_auto_merge',
      }),
    ])

    const badReset = await h.fetch('/v1/circuit-breaker/reset', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'invalid-repo' }),
    })
    expect(badReset.status).toBe(400)

    // Daemon/bridge secret alone cannot lift a tripped circuit breaker.
    const daemonSecretReset = await h.fetch('/v1/circuit-breaker/reset', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'harlan-zw/pulld' }),
    })
    expect(daemonSecretReset.status).toBe(403)

    const unauthReset = await h.fetch('/v1/circuit-breaker/reset', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'harlan-zw/pulld' }),
    })
    expect(unauthReset.status).toBe(401)

    const resetRes = await h.fetch('/v1/circuit-breaker/reset', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'harlan-zw/pulld' }),
    })
    expect(resetRes.status).toBe(200)
    expect(await resetRes.json()).toMatchObject({
      ok: true,
      reset: true,
      repo: 'harlan-zw/pulld',
      previousStatus: 'Tripped',
      status: 'Ok',
    })

    // Second reset on an already-Ok repo is a safe no-op.
    const noopReset = await h.fetch('/v1/circuit-breaker/reset', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'harlan-zw/pulld' }),
    })
    expect(noopReset.status).toBe(200)
    expect(await noopReset.json()).toMatchObject({
      ok: true,
      reset: false,
      repo: 'harlan-zw/pulld',
      status: 'Ok',
    })

    const psAfter = await h.fetch('/v1/ps', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })
    expect(psAfter.status).toBe(200)
    const psAfterJson = await psAfter.json() as { circuitBreakers?: unknown[] }
    expect(psAfterJson.circuitBreakers).toEqual([])

    // Merging a clean PR after reset must stay Ok (historical revert outcomes were cleared)
    const cleanMergeRes = await sendWebhook('pull_request', 'deliv-clean-101', {
      action: 'closed',
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 101,
        merged: true,
        merged_at: '2026-12-13T13:00:00Z',
        title: 'fix: clean follow-up',
        body: '',
        head: { sha: '9'.repeat(40) },
      },
    })
    expect(cleanMergeRes.status).toBe(202)
    expect(await cleanMergeRes.json()).toMatchObject({
      ok: true,
      circuitBreaker: 'Ok',
      recommendedAction: 'keep',
    })

    // Redelivered pre-reset revert webhook (new delivery ID, same PR #99) must stay idempotent and not undo the reset.
    const redeliveredRevertRes = await sendWebhook('pull_request', 'deliv-revert-99-retry', {
      action: 'closed',
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 99,
        merged: true,
        merged_at: '2026-12-13T12:00:00Z',
        title: 'Revert "feat: risky change"',
        body: 'Reverts #88',
        head: { sha: 'e'.repeat(40) },
      },
    })
    expect(redeliveredRevertRes.status).toBe(202)
    expect(await redeliveredRevertRes.json()).toMatchObject({
      ok: true,
      circuitBreaker: 'Ok',
      recommendedAction: 'keep',
    })

    // Later manual revert of pre-reset auto-merged PR #95 preserves autoMerged provenance and keeps pause active after a clean merge.
    const lateRevert95Res = await sendWebhook('pull_request', 'deliv-revert-102', {
      action: 'closed',
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 102,
        merged: true,
        merged_at: '2026-12-13T14:00:00Z',
        title: 'Revert "feat: auto-merged change before reset"',
        body: 'Reverts #95',
        head: { sha: '8'.repeat(40) },
      },
    })
    expect(lateRevert95Res.status).toBe(202)
    expect(await lateRevert95Res.json()).toMatchObject({
      ok: true,
      circuitBreaker: 'Tripped',
      recommendedAction: 'pause_auto_merge',
    })

    const followUpCleanRes = await sendWebhook('pull_request', 'deliv-clean-103', {
      action: 'closed',
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 103,
        merged: true,
        merged_at: '2026-12-13T15:00:00Z',
        title: 'chore: unrelated clean merge',
        body: '',
        head: { sha: '6'.repeat(40) },
      },
    })
    expect(followUpCleanRes.status).toBe(202)
    expect(await followUpCleanRes.json()).toMatchObject({
      ok: true,
      circuitBreaker: 'Tripped',
      recommendedAction: 'pause_auto_merge',
    })

    // Reset again, then verify a second distinct revert targeting archived already-reverted PR #95 still counts as an auto-merged escape.
    const secondReset = await h.fetch('/v1/circuit-breaker/reset', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'harlan-zw/pulld' }),
    })
    expect(secondReset.status).toBe(200)

    const secondRevert95Res = await sendWebhook('pull_request', 'deliv-revert-104', {
      action: 'closed',
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 104,
        merged: true,
        merged_at: '2026-12-13T16:00:00Z',
        title: 'Revert "feat: auto-merged change before reset" (follow-up)',
        body: 'Reverts #95',
        head: { sha: '5'.repeat(40) },
      },
    })
    expect(secondRevert95Res.status).toBe(202)
    expect(await secondRevert95Res.json()).toMatchObject({
      ok: true,
      circuitBreaker: 'Tripped',
      recommendedAction: 'pause_auto_merge',
    })

    const postSecondCleanRes = await sendWebhook('pull_request', 'deliv-clean-105', {
      action: 'closed',
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 105,
        merged: true,
        merged_at: '2026-12-13T17:00:00Z',
        title: 'chore: another clean merge',
        body: '',
        head: { sha: '4'.repeat(40) },
      },
    })
    expect(postSecondCleanRes.status).toBe(202)
    expect(await postSecondCleanRes.json()).toMatchObject({
      ok: true,
      circuitBreaker: 'Tripped',
      recommendedAction: 'pause_auto_merge',
    })
  })

  it('fails review check and refuses auto-merge when webhook PR review omits post_review or fails policy/CI gates', async () => {
    const webhookSecret = 'whsec_review_gates_001'
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

    const githubCalls: Array<{ method: string, path: string, body?: unknown }> = []
    let graphqlMutationCalled = false
    let ciLintState: 'failure' | 'in_progress' | 'completed' = 'failure'

    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const rawBody = typeof init?.body === 'string' ? init.body : undefined
      let parsedBody: unknown
      if (rawBody) {
        try {
          parsedBody = JSON.parse(rawBody)
        }
        catch {
          parsedBody = rawBody
        }
      }
      githubCalls.push({ method, path: url.pathname, body: parsedBody })

      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/app/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_gates_tok',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read', actions: 'write' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (url.pathname === '/graphql') {
        const query = typeof (parsedBody as { query?: string } | undefined)?.query === 'string'
          ? (parsedBody as { query: string }).query
          : ''
        if (query.includes('enablePullRequestAutoMerge')) {
          graphqlMutationCalled = true
          return new Response(JSON.stringify({ data: { enablePullRequestAutoMerge: { pullRequest: { id: 'PR_1' } } } }), { status: 200 })
        }
        return new Response(JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: { name: 'main', target: { oid: 'b'.repeat(40) } },
              f7: { text: 'autoMerge: true\n', byteSize: 16, isBinary: false },
            },
          },
        }), { status: 200 })
      }
      if (method === 'POST' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: 60001 }), { status: 201 })
      if (method === 'PATCH' && url.pathname.endsWith('/check-runs/60001'))
        return new Response(JSON.stringify({ id: 60001, status: 'completed' }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/pulls/55')) {
        return new Response(JSON.stringify({
          number: 55,
          node_id: 'PR_55',
          state: 'open',
          draft: false,
          base: { ref: 'release/v2', sha: '1'.repeat(40) },
          head: { sha: 'c'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
          labels: [{ name: 'pulld:blocked' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/issues/55/comments')) {
        return new Response(JSON.stringify([{
          id: 9501,
          user: { login: 'pulld-app[bot]' },
          body: `<!-- pulld:overview:pr-55 -->\n<!-- pulld:reviewed-sha:${'c'.repeat(40)} -->\n<!-- pulld:reviewed-base-sha:${'1'.repeat(40)} -->\n<!-- pulld:reviewed-base:release/v2 -->\n🟢 **Ready**`,
        }]), { status: 200 })
      }
      if (method === 'POST' && url.pathname.endsWith('/issues/55/comments'))
        return new Response(JSON.stringify({ id: 9502, html_url: 'https://github.com/harlan-zw/pulld/pull/55#issuecomment-9502' }), { status: 201 })
      if (method === 'GET' && url.pathname.endsWith('/rules/branches/release%2Fv2'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/branches/release%2Fv2')) {
        return new Response(JSON.stringify({
          protection: { required_status_checks: { contexts: ['ci', 'lint'] } },
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith(`/commits/${'c'.repeat(40)}/check-runs`)) {
        return new Response(JSON.stringify({
          total_count: 2,
          check_runs: [
            { name: 'ci', status: 'completed', conclusion: 'success' },
            {
              name: 'lint',
              status: ciLintState === 'in_progress' ? 'in_progress' : 'completed',
              conclusion: ciLintState === 'in_progress' ? null : (ciLintState === 'failure' ? 'failure' : 'success'),
            },
          ],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith(`/commits/${'c'.repeat(40)}/status`))
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      if (method === 'DELETE' && url.pathname.includes('/issues/55/labels/'))
        return new Response(null, { status: 204 })
      if (method === 'POST' && url.pathname.endsWith('/issues/55/labels'))
        return new Response(JSON.stringify([{ name: 'pulld:ready' }]), { status: 200 })
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-gates-1',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    const prPayload = {
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 55,
        draft: false,
        head: { sha: 'c'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'release/v2', sha: '1'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
      },
    }
    const prBody = JSON.stringify(prPayload)
    const prRes = await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-gates-55',
        'x-hub-signature-256': await signGitHubWebhookPayload(prBody, webhookSecret),
      },
      body: prBody,
    })
    expect(prRes.status).toBe(202)
    await h.flushWaitUntil('default')

    // Finding 5a: GraphQL rule loader must pin to PR base SHA, not HEAD
    const graphqlCall = githubCalls.find(c => c.path === '/graphql')
    expect(graphqlCall).toBeDefined()
    expect((graphqlCall!.body as { variables?: Record<string, string> }).variables?.e0).toBe(`${'1'.repeat(40)}:AGENTS.md`)

    const assigned = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign')
    expect(assigned).toBeDefined()
    // The relay publishes this review itself, and it reads the mark of a partial review.
    expect(assigned!.job.readsPartialReview).toBe(true)
    expect(assigned!.job.metadata).toMatchObject({
      prContext: { prNumber: 55, baseRef: 'release/v2', baseSha: '1'.repeat(40) },
    })

    // Finding 1: Succeeding without publishing a post_review must FAIL the review check and refuse enable_auto_merge
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: assigned!.job.id,
      event: { type: 'job.claimed', daemonId: 'daemon-gates-1', backend: 'claude' },
    })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: assigned!.job.id,
      event: {
        type: 'job.proposal',
        round: 1,
        proposal: { type: 'comment', target: 'pr', number: 55, body: 'Only a comment, no review.' },
      },
    })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: assigned!.job.id,
      event: {
        type: 'job.proposal',
        round: 1,
        proposal: { type: 'enable_auto_merge', prNumber: 55, mergeMethod: 'SQUASH' },
      },
    })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: assigned!.job.id,
      event: { type: 'job.completed', status: 'succeeded' },
    })
    await h.flushWaitUntil('default')

    const checkPatch = githubCalls.find(c => c.method === 'PATCH' && c.path.endsWith('/check-runs/60001'))
    expect(checkPatch).toBeDefined()
    expect(checkPatch!.body).toMatchObject({
      conclusion: 'failure',
      output: expect.objectContaining({ title: '🔴 Review incomplete' }),
    })
    expect(graphqlMutationCalled).toBe(false)

    // Finding 2a: One successful check_suite must NOT remove pulld:blocked or apply pulld:ready while another required check (`lint`) is failing
    const suiteBody = JSON.stringify({
      action: 'completed',
      repository: { full_name: 'harlan-zw/pulld' },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      check_suite: { id: 902, head_sha: 'c'.repeat(40), conclusion: 'success', pull_requests: [{ number: 55 }] },
    })
    const suiteFailRes = await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'check_suite',
        'x-github-delivery': 'deliv-suite-failing-55',
        'x-hub-signature-256': await signGitHubWebhookPayload(suiteBody, webhookSecret),
      },
      body: suiteBody,
    })
    expect(suiteFailRes.status).toBe(202)
    await h.flushWaitUntil('default')

    expect(githubCalls.some(c => c.method === 'DELETE' && c.path.endsWith('/issues/55/labels/pulld%3Ablocked'))).toBe(false)
    expect(githubCalls.some(c => c.method === 'POST' && c.path.endsWith('/issues/55/labels') && JSON.stringify(c.body).includes('pulld:ready'))).toBe(false)

    // Finding 2b: While required `lint` is still in_progress, transition to pulld:working (never pulld:ready)
    ciLintState = 'in_progress'
    const suitePendingRes = await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'check_suite',
        'x-github-delivery': 'deliv-suite-pending-55',
        'x-hub-signature-256': await signGitHubWebhookPayload(suiteBody, webhookSecret),
      },
      body: suiteBody,
    })
    expect(suitePendingRes.status).toBe(202)
    await h.flushWaitUntil('default')

    const labelPostsAfterPending = githubCalls
      .filter(c => c.method === 'POST' && c.path.endsWith('/issues/55/labels'))
      .map(c => c.body)
    expect(labelPostsAfterPending).toEqual([{ labels: ['pulld:working'] }])

    // Finding 2c: Once all required checks pass, a subsequent check_suite.completed transitions to pulld:ready
    ciLintState = 'completed'
    const suiteRes2 = await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'check_suite',
        'x-github-delivery': 'deliv-suite-passed-55',
        'x-hub-signature-256': await signGitHubWebhookPayload(suiteBody, webhookSecret),
      },
      body: suiteBody,
    })
    expect(suiteRes2.status).toBe(202)
    await h.flushWaitUntil('default')
    expect(githubCalls.some(c => c.method === 'POST' && c.path.endsWith('/issues/55/labels') && JSON.stringify(c.body).includes('pulld:ready'))).toBe(true)
  })

  it('isolates R2 snapshots by tenant and pool, routes multi-tenant webhooks and shipped daemons into the same DO, and enforces OIDC-only + sha binding on POST /v1/jobs', async () => {
    const tenantSecret = 'super-secret-tenant-signing-key-32bytes!'
    const webhookSecret = 'whsec_multi_tenant_route_001'
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const key = await createRsaTestKey('mt-kid-1')

    const r2Store = new Map<string, { bytes: Uint8Array, customMetadata?: Record<string, string>, httpMetadata?: Record<string, string> }>()
    const mockR2 = {
      async put(keyName: string, value: ArrayBuffer | Uint8Array | ReadableStream, opts?: { customMetadata?: Record<string, string>, httpMetadata?: Record<string, string> }) {
        let bytes: Uint8Array
        if (value instanceof Uint8Array)
          bytes = new Uint8Array(value)
        else if (value instanceof ArrayBuffer)
          bytes = new Uint8Array(value)
        else
          bytes = new Uint8Array(await new Response(value).arrayBuffer())
        r2Store.set(keyName, {
          bytes,
          ...(opts?.customMetadata !== undefined ? { customMetadata: opts.customMetadata } : {}),
          ...(opts?.httpMetadata !== undefined ? { httpMetadata: opts.httpMetadata } : {}),
        })
      },
      async head(keyName: string) {
        const entry = r2Store.get(keyName)
        return entry ? { customMetadata: entry.customMetadata, httpMetadata: entry.httpMetadata } : null
      },
      async get(keyName: string) {
        const entry = r2Store.get(keyName)
        if (!entry)
          return null
        return {
          customMetadata: entry.customMetadata,
          httpMetadata: entry.httpMetadata,
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(entry.bytes)
              controller.close()
            },
          }),
        }
      },
      async delete(keys: string | string[]) {
        for (const k of Array.isArray(keys) ? keys : [keys])
          r2Store.delete(k)
      },
      async list(opts?: { prefix?: string }) {
        const prefix = opts?.prefix ?? ''
        const objects = [...r2Store.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .map(([k, v]) => ({ key: k, customMetadata: v.customMetadata }))
        return { objects, truncated: false }
      },
    }

    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      if (url.toString() === 'https://jwks-mt.example.test/.well-known/jwks')
        return new Response(JSON.stringify({ keys: [key.jwk] }), { status: 200 })
      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 700 }), { status: 200 })
      if (url.pathname.endsWith('/app/installations/700/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_mt_tok',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read', actions: 'write' },
          repositories: [{ full_name: 'tenant-a/repo' }],
        }), { status: 201 })
      }
      if (url.pathname === '/graphql')
        return new Response(JSON.stringify({ data: { repository: { defaultBranchRef: { name: 'main', target: { oid: 'b'.repeat(40) } } } } }), { status: 200 })
      if (url.pathname.endsWith('/rules/branches/main'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (url.pathname.endsWith('/branches/main'))
        return new Response(JSON.stringify({ protection: { required_status_checks: { contexts: ['ci'] } } }), { status: 200 })
      if (url.pathname.endsWith(`/commits/${'a'.repeat(40)}/check-runs`))
        return new Response(JSON.stringify({ total_count: 1, check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] }), { status: 200 })
      if (url.pathname.endsWith(`/commits/${'a'.repeat(40)}/status`))
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      if (url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: 70001 }), { status: 201 })
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_RELAY_MODE: 'multi_tenant',
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_TENANT_SIGNING_SECRET: tenantSecret,
      PULLD_OIDC_JWKS_URL: 'https://jwks-mt.example.test/.well-known/jwks',
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
      SNAPSHOTS: mockR2,
    })

    const nowSecInit = Math.floor(Date.now() / 1000)
    const tokenA = await signTenantDaemonToken({
      ownerId: '111',
      ownerLogin: 'tenant-a',
      pool: 'team-a',
      iat: nowSecInit,
    }, tenantSecret)
    const tokenB = await signTenantDaemonToken({
      ownerId: '222',
      ownerLogin: 'tenant-b',
      pool: 'team-a',
      iat: nowSecInit,
    }, tenantSecret)

    // Finding 4a: Shipped daemon WS URL helper extracts non-secret ownerId & pool without leaking token in URL
    const builtWsUrl = buildDaemonWsUrl(RELAY_ORIGIN, 'ignored', tokenA)
    expect(builtWsUrl).toBe('wss://relay.example.com/ws/daemon?pool=team-a&ownerId=111')
    expect(builtWsUrl).not.toContain('pt1.')

    // Finding 4b: Shipped daemon connects WITHOUT Authorization header on upgrade, then authenticates in DaemonHello
    const parsedWs = new URL(builtWsUrl)
    const upgradeRes = await h.fetch(`${parsedWs.pathname}${parsedWs.search}`, {
      method: 'GET',
      headers: { upgrade: 'websocket' },
    })
    expect(upgradeRes.status).toBe(101)
    const clientWs = upgradeRes.webSocket!
    const serverWs = clientWs.peer!
    const doNameA = deriveTenantDoName('111', 'team-a')
    const doA = h.getDo(doNameA)
    await doA.relay.webSocketMessage(serverWs, JSON.stringify({
      _tag: 'DaemonHello',
      version: 1,
      token: tokenA,
      daemonId: 'daemon-mt-shipped',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    }))
    expect(clientWs.frames<RelayToDaemonFrame>().some(f => f._tag === 'RelayWelcome')).toBe(true)

    // Finding 4c: Multi-tenant webhook verifies HMAC at edge and routes into the SAME tenant DO pool (tenant:111:team-a)
    const mtPrBody = JSON.stringify({
      action: 'opened',
      installation: { id: 700 },
      repository: { full_name: 'tenant-a/repo', default_branch: 'main', owner: { id: 111, login: 'tenant-a' } },
      sender: { login: 'tenant-a', type: 'User' },
      pull_request: {
        number: 12,
        draft: false,
        head: { sha: 'a'.repeat(40), repo: { full_name: 'tenant-a/repo' } },
        base: { ref: 'main', sha: 'b'.repeat(40), repo: { full_name: 'tenant-a/repo' } },
      },
    })
    const badMtWh = await h.fetch('/webhooks/github?pool=team-a', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-mt-bad',
        'x-hub-signature-256': `sha256=${'0'.repeat(64)}`,
      },
      body: mtPrBody,
    })
    expect(badMtWh.status).toBe(401)

    const okMtWh = await h.fetch('/webhooks/github?pool=team-a', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-mt-12',
        'x-hub-signature-256': await signGitHubWebhookPayload(mtPrBody, webhookSecret),
      },
      body: mtPrBody,
    })
    expect(okMtWh.status).toBe(202)
    await h.flushWaitUntil(doNameA)
    expect(clientWs.frames<RelayToDaemonFrame>().some(f => f._tag === 'JobAssign' && f.job.repo.prNumber === 12)).toBe(true)

    // Finding 6a: Tenant daemon token MUST be rejected on POST /v1/jobs in multi-tenant mode
    const daemonSubmit = await h.fetch('/v1/jobs?pool=team-a', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${tokenA}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_mt_daemon_rejected',
        repo: { owner: 'tenant-a', name: 'repo', headSha: 'a'.repeat(40) },
      })),
    })
    expect(daemonSubmit.status).toBe(403)

    // Finding 6b: OIDC POST /v1/jobs rejects mismatched headSha when OIDC JWT carries sha claim, accepts matching sha
    const nowSec = Math.floor(Date.now() / 1000)
    const oidcA = await signJwt(key.privateKey, { alg: 'RS256', kid: key.kid }, {
      iss: DEFAULT_GITHUB_OIDC_ISSUER,
      aud: RELAY_ORIGIN,
      sub: 'repo:tenant-a/repo:pull_request',
      repository: 'tenant-a/repo',
      repository_owner: 'tenant-a',
      repository_owner_id: '111',
      actor: 'tenant-a',
      event_name: 'pull_request',
      sha: 'a'.repeat(40),
      run_id: 'run-mt-1',
      iat: nowSec - 10,
      nbf: nowSec - 10,
      exp: nowSec + 300,
    })
    const oidcB = await signJwt(key.privateKey, { alg: 'RS256', kid: key.kid }, {
      iss: DEFAULT_GITHUB_OIDC_ISSUER,
      aud: RELAY_ORIGIN,
      sub: 'repo:tenant-b/repo:pull_request',
      repository: 'tenant-b/repo',
      repository_owner: 'tenant-b',
      repository_owner_id: '222',
      actor: 'tenant-b',
      event_name: 'pull_request',
      sha: 'e'.repeat(40),
      run_id: 'run-mt-2',
      iat: nowSec - 10,
      nbf: nowSec - 10,
      exp: nowSec + 300,
    })

    const mismatchShaRes = await h.fetch('/v1/jobs?pool=team-a', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${oidcA}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_mt_sha_mismatch',
        repo: { owner: 'tenant-a', name: 'repo', headSha: 'f'.repeat(40) },
      })),
    })
    expect(mismatchShaRes.status).toBe(403)

    // Finding 5 (Round 2): OIDC JWT missing `sha` claim MUST be rejected in multi-tenant mode
    const oidcNoSha = await signJwt(key.privateKey, { alg: 'RS256', kid: key.kid }, {
      iss: DEFAULT_GITHUB_OIDC_ISSUER,
      aud: RELAY_ORIGIN,
      sub: 'repo:tenant-a/repo:pull_request',
      repository: 'tenant-a/repo',
      repository_owner: 'tenant-a',
      repository_owner_id: '111',
      actor: 'tenant-a',
      event_name: 'pull_request',
      run_id: 'run-mt-nosha',
      iat: nowSec - 10,
      nbf: nowSec - 10,
      exp: nowSec + 300,
    })
    const missingShaRes = await h.fetch('/v1/jobs?pool=team-a', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${oidcNoSha}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_mt_sha_missing',
        repo: { owner: 'tenant-a', name: 'repo', headSha: 'a'.repeat(40) },
      })),
    })
    expect(missingShaRes.status).toBe(403)

    const matchShaRes = await h.fetch('/v1/jobs?pool=team-a', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${oidcA}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_mt_sha_match',
        repo: { owner: 'tenant-a', name: 'repo', headSha: 'a'.repeat(40) },
      })),
    })
    expect(matchShaRes.status).toBe(201)

    // Finding 3: R2 snapshots are namespaced per tenant & pool; colliding snapshotIds do not overwrite or cross-purge
    const upA = await h.fetch('/v1/snapshots/snap_shared_id_01?pool=team-a', {
      method: 'PUT',
      headers: {
        'authorization': `Bearer ${oidcA}`,
        'content-type': 'application/gzip',
      },
      body: new Uint8Array([1, 1, 1]),
    })
    expect(upA.status).toBe(201)

    const upB = await h.fetch('/v1/snapshots/snap_shared_id_01?pool=team-a', {
      method: 'PUT',
      headers: {
        'authorization': `Bearer ${oidcB}`,
        'content-type': 'application/gzip',
      },
      body: new Uint8Array([2, 2, 2]),
    })
    expect(upB.status).toBe(201)

    expect(r2Store.has('tenant/111/team-a/snap_shared_id_01')).toBe(true)
    expect(r2Store.has('tenant/222/team-a/snap_shared_id_01')).toBe(true)

    // Unassigned daemon tokens cannot read unsealed R2 snapshots (403); OIDC uploaders read their own tenant's isolated R2 object
    const unassignedReadA = await h.fetch('/v1/snapshots/snap_shared_id_01?pool=team-a', {
      headers: { authorization: `Bearer ${tokenA}` },
    })
    expect(unassignedReadA.status).toBe(403)
    const unassignedReadB = await h.fetch('/v1/snapshots/snap_shared_id_01?pool=team-a', {
      headers: { authorization: `Bearer ${tokenB}` },
    })
    expect(unassignedReadB.status).toBe(403)

    const readA = await h.fetch('/v1/snapshots/snap_shared_id_01?pool=team-a', {
      headers: { authorization: `Bearer ${oidcA}` },
    })
    expect(readA.status).toBe(200)
    expect([...new Uint8Array(await readA.arrayBuffer())]).toEqual([1, 1, 1])

    const readB = await h.fetch('/v1/snapshots/snap_shared_id_01?pool=team-a', {
      headers: { authorization: `Bearer ${oidcB}` },
    })
    expect(readB.status).toBe(200)
    expect([...new Uint8Array(await readB.arrayBuffer())]).toEqual([2, 2, 2])

    // Expiring Tenant A's R2 snapshot and running Tenant A's alarm() must NEVER delete Tenant B's R2 object
    const entryA = r2Store.get('tenant/111/team-a/snap_shared_id_01')!
    entryA.customMetadata = { ...entryA.customMetadata, expiresAt: String(Date.now() - 10_000) }
    await doA.relay.alarm()
    expect(r2Store.has('tenant/111/team-a/snap_shared_id_01')).toBe(false)
    expect(r2Store.has('tenant/222/team-a/snap_shared_id_01')).toBe(true)
  })

  it('wires Plane 2 workflow_dispatch inputs through pulld-exec.yml into runActionFromEnv without prompt validation failures', async () => {
    const workflowText = await readFile(resolve(process.cwd(), '.github/workflows/pulld-exec.yml'), 'utf8')
    expect(workflowText).toMatch(/INPUT_PROMPT:\s*\$\{\{\s*steps\.plane2\.outputs\.prompt\s*\}\}/)
    expect(workflowText).toMatch(/INPUT_ALLOWED_OUTPUTS:\s*\$\{\{\s*steps\.plane2\.outputs\.allowed_outputs\s*\}\}/)
    expect(workflowText).toMatch(/INPUT_PR_NUMBER:\s*\$\{\{\s*steps\.plane2\.outputs\.pr_number\s*\}\}/)
    expect(workflowText).toMatch(/INPUT_ISSUE_NUMBER:\s*\$\{\{\s*steps\.plane2\.outputs\.issue_number\s*\}\}/)
    expect(workflowText).toMatch(/GIT_CONFIG_KEY_0="http\.\$\{SERVER_URL\}\/\.extraheader"/)
    expect(workflowText).toContain('GIT_CONFIG_VALUE_0="$AUTH_HEADER"')
    expect(workflowText).not.toContain('PULLD_PLANE2_')

    // Invalid INPUT_PR_NUMBER fails cleanly with Configuration error
    const badPrRes = await runActionFromEnv({
      INPUT_RELAY_URL: RELAY_ORIGIN,
      GITHUB_REPOSITORY: 'harlan-zw/pulld',
      GITHUB_SHA: 'a'.repeat(40),
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      INPUT_PROMPT: 'Repair PR',
      INPUT_PR_NUMBER: 'not-a-number',
    })
    expect(badPrRes._tag).toBe('Err')
    if (badPrRes._tag === 'Err')
      expect(badPrRes.error._tag).toBe('Configuration')

    // Valid Plane 2 workflow_dispatch inputs pass prompt validation and submit a scoped JobSpec with prNumber
    let submittedJob: JobSpec | undefined
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/v1/jobs') && init?.method === 'POST') {
        submittedJob = JSON.parse(String(init.body)) as JobSpec
        return new Response(JSON.stringify({ id: submittedJob.id, state: 'queued', connectedWorkers: 0 }), { status: 201 })
      }
      if (url.includes('/v1/jobs/') && url.endsWith('/cancel'))
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      return new Response(JSON.stringify({}), { status: 200 })
    }

    const res = await runActionFromEnv(
      {
        INPUT_RELAY_URL: RELAY_ORIGIN,
        PULLD_CLIENT_TOKEN: 'test-tok',
        GITHUB_REPOSITORY: 'harlan-zw/pulld',
        GITHUB_SHA: 'a'.repeat(40),
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        INPUT_PROMPT: 'Repair pull request #42 to resolve finding `fp_1` with minimal, verified changes.',
        INPUT_ALLOWED_OUTPUTS: 'propose_patch,comment',
        INPUT_TRIGGER: 'repair',
        INPUT_PR_NUMBER: '42',
        INPUT_SKIP_SNAPSHOT: 'true',
        INPUT_WAIT_FOR_DAEMON_SEC: '0',
        INPUT_METADATA_JSON: JSON.stringify({ plane: 2, plane2Action: 'repair', finding: 'fp_1' }),
      },
      {
        fetch: mockFetch,
        onLog: () => {},
      },
    )

    expect(res._tag).toBe('Ok')
    expect(submittedJob).toBeDefined()
    expect(submittedJob!.repo.prNumber).toBe(42)
    expect(submittedJob!.trigger).toBe('repair')
    expect(submittedJob!.allowedOutputs).toEqual(['propose_patch', 'comment'])
    expect(submittedJob!.prompt).toContain('Repair pull request #42')
    expect(submittedJob!.metadata).toMatchObject({ plane: 2, plane2Action: 'repair', finding: 'fp_1' })
  })

  it('verifies commenter write permission before granting trusted execution on PR comments and review comment replies', async () => {
    const webhookSecret = 'whsec_commenter_perm_001'
    let githubDown = true
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/app/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_perm_tok',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (url.pathname.endsWith('/collaborators/outsider/permission'))
        return new Response(JSON.stringify({ permission: 'read' }), { status: 200 })
      if (url.pathname.endsWith('/collaborators/unreachable/permission'))
        return Response.json({}, { status: 502 })
      if (url.pathname.endsWith('/collaborators/hidden-member/permission')) {
        const answer = Response.json({ permission: 'write' }, { status: githubDown ? 502 : 200 })
        githubDown = false
        return answer
      }
      if (url.pathname.endsWith('/collaborators/harlan-zw/permission'))
        return new Response(JSON.stringify({ permission: 'write' }), { status: 200 })
      if (url.pathname.endsWith('/pulls/33')) {
        return new Response(JSON.stringify({
          number: 33,
          state: 'open',
          base: { ref: 'main', sha: 'b'.repeat(40) },
          head: { sha: 'a'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
        }), { status: 200 })
      }
      if (url.pathname.includes('/compare/'))
        return new Response(JSON.stringify({ files: [] }), { status: 200 })
      if (url.pathname === '/graphql')
        return new Response(JSON.stringify({ data: { repository: { defaultBranchRef: { name: 'main', target: { oid: 'b'.repeat(40) } } } } }), { status: 200 })
      if (url.pathname.endsWith('/rules/branches/main'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (url.pathname.endsWith('/branches/main'))
        return new Response(JSON.stringify({ protection: { required_status_checks: { contexts: ['ci'] } } }), { status: 200 })
      if (url.pathname.endsWith(`/commits/${'a'.repeat(40)}/check-runs`))
        return new Response(JSON.stringify({ total_count: 1, check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] }), { status: 200 })
      if (url.pathname.endsWith(`/commits/${'a'.repeat(40)}/status`))
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      if (url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: 61001 }), { status: 201 })
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-perm-1',
      maxConcurrency: 4,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    const deliver = async (event: string, delivery: string, payload: unknown) => {
      const body = JSON.stringify(payload)
      const res = await h.fetch('/webhooks/github', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': event,
          'x-github-delivery': delivery,
          'x-hub-signature-256': await signGitHubWebhookPayload(body, webhookSecret),
        },
        body,
      })
      expect(res.status).toBe(202)
      await h.flushWaitUntil('default')
    }

    // Read-only collaborator `@pulld review` on a same-repo PR MUST stay untrusted despite COLLABORATOR association
    await deliver('issue_comment', 'deliv-perm-cmd-outsider', {
      action: 'created',
      repository: { full_name: 'harlan-zw/pulld' },
      sender: { login: 'outsider', type: 'User' },
      issue: { number: 33, pull_request: {} },
      comment: { id: 101, body: '@pulld review', author_association: 'COLLABORATOR' },
    })

    // Maintainer `@pulld review` on the same-repo PR gets trusted
    await deliver('issue_comment', 'deliv-perm-cmd-maint', {
      action: 'created',
      repository: { full_name: 'harlan-zw/pulld' },
      sender: { login: 'harlan-zw', type: 'User' },
      issue: { number: 33, pull_request: {} },
      comment: { id: 102, body: '@pulld review', author_association: 'OWNER' },
    })

    // Read-only collaborator review comment reply MUST stay untrusted despite COLLABORATOR association
    await deliver('pull_request_review_comment', 'deliv-perm-reply-outsider', {
      action: 'created',
      repository: { full_name: 'harlan-zw/pulld' },
      sender: { login: 'outsider', type: 'User' },
      pull_request: { number: 33, head: { sha: 'a'.repeat(40) } },
      comment: { id: 201, in_reply_to_id: 200, body: 'Question?', author_association: 'COLLABORATOR' },
    })

    // Maintainer review comment reply on same-repo PR gets trusted
    await deliver('pull_request_review_comment', 'deliv-perm-reply-maint', {
      action: 'created',
      repository: { full_name: 'harlan-zw/pulld' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: { number: 33, head: { sha: 'a'.repeat(40) } },
      comment: { id: 202, in_reply_to_id: 200, body: 'Explain?', author_association: 'OWNER' },
    })

    const assigns = daemon.frames().filter((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign')
    const byId = new Map(assigns.map(a => [a.job.id, a.job]))
    expect(byId.get('wh_deliv-perm-cmd-outsider')?.trustTier).toBe('untrusted')
    expect(byId.get('wh_deliv-perm-cmd-maint')?.trustTier).toBe('trusted')
    expect(byId.get('wh_deliv-perm-reply-outsider')?.trustTier).toBe('untrusted')
    expect(byId.get('wh_deliv-perm-reply-maint')?.trustTier).toBe('trusted')

    const issue = (login: string) => ({
      action: 'opened',
      repository: { full_name: 'harlan-zw/pulld' },
      sender: { login, type: 'User' },
      issue: { number: 50, title: 'Bug', body: '', user: { login, type: 'User' }, author_association: 'NONE' },
    })
    const { db, relay } = h.getDo('default')
    const stored = (id: string) => db.prepare('SELECT state, reason FROM webhook_deliveries WHERE delivery_id = ?').get(id)
    // The daemon already has as many jobs as it can take, so look at the queue.
    const started = (id: string) => db.prepare('SELECT id FROM jobs WHERE id = ?').get(`wh_${id}`) !== undefined

    // An outside issue starts nothing, and the owner can see why.
    await deliver('issues', 'deliv-issue-outsider', issue('outsider'))
    const reason = 'outsider opened #50 from outside the repository. Add the label pulld:triage, or list the login in outsideAuthors.'
    expect(started('deliv-issue-outsider')).toBe(false)
    expect(stored('deliv-issue-outsider')).toEqual({ state: 'processed', reason })
    // A shared relay serves many people, so its log names no repository and no person.
    expect(warn).toHaveBeenLastCalledWith('[pulld] Delivery deliv-issue-outsider: started nothing, because it comes from outside the repository.')

    // One failed read of the permission is tried again. It never counts as "outside".
    await deliver('issues', 'deliv-issue-member', issue('hidden-member'))
    expect(stored('deliv-issue-member')).toMatchObject({ state: 'pending', reason: null })
    const retry = async (id: string) => {
      db.prepare('UPDATE webhook_deliveries SET next_retry_at = 1 WHERE delivery_id = ?').run(id)
      await relay.alarm()
      await h.flushWaitUntil('default')
    }
    await retry('deliv-issue-member')
    expect(started('deliv-issue-member')).toBe(true)

    // After the last try, the log and the stored delivery say so.
    await deliver('issues', 'deliv-issue-unreachable', issue('unreachable'))
    await retry('deliv-issue-unreachable')
    expect(stored('deliv-issue-unreachable')).toMatchObject({ state: 'pending' })
    await retry('deliv-issue-unreachable')
    expect(started('deliv-issue-unreachable')).toBe(false)
    expect(stored('deliv-issue-unreachable')).toEqual({ state: 'failed', reason: expect.stringContaining('502') })
    expect(warn).toHaveBeenLastCalledWith('[pulld] Delivery deliv-issue-unreachable: failed after 3 tries.')
  })

  it('closes a finding when a maintainer replies to it, and not for a reader', async () => {
    const secret = 'whsec_reply_decision_001'
    const github = threadGitHub('GitHub App')
    const { threads: [first, second] } = await github.review({ findings: [finding('The getter has no "get" in its name'), finding('Loop never stops')] })
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(String(input instanceof Request ? input.url : input))
      if (pathname === '/app')
        return Response.json({ id: 42, slug: 'pulld-bot' })
      if (pathname.endsWith('/installation'))
        return Response.json({ id: 999 })
      return pathname.endsWith('/access_tokens')
        ? Response.json({ token: 'ghs_reply', expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' }, repositories: [{ full_name: 'acme/app' }] }, { status: 201 })
        : github.fetch(input, init)
    })
    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: secret,
      PULLD_APP_ID: '42',
      PULLD_APP_PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    })
    const daemon = await h.connectDaemon({ daemonId: 'daemon-reply', maxConcurrency: 4, drivers: [{ kind: 'claude', id: 'claude', ready: true }] })
    for (const [login, thread] of [['reader', first], ['owner', second]] as const) {
      const comment = github.add({ body: 'We do this on purpose.', user: { login, type: 'User' }, author_association: 'COLLABORATOR', in_reply_to_id: thread!.id })
      const body = JSON.stringify({ action: 'created', installation: { id: 999 }, repository: { full_name: 'acme/app' }, sender: comment.user, pull_request: { number: 7, head: { sha: github.state.head } }, comment })
      const sent = await h.fetch('/webhooks/github', { method: 'POST', headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request_review_comment', 'x-github-delivery': `reply-${login}`, 'x-hub-signature-256': await signGitHubWebhookPayload(body, secret) }, body })
      expect(sent.status).toBe(202)
      await h.flushWaitUntil('default')
      const { job } = daemon.frames().find((frame): frame is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => frame._tag === 'JobAssign' && frame.job.id === `wh_reply-${login}`)!
      // The agent reads the newest code before it agrees that something is fixed.
      expect(job.snapshotUrl).toContain(`/v1/snapshots/snap_wh_reply-${login}`)
      for (const event of [
        { type: 'job.claimed', daemonId: 'daemon-reply', backend: 'claude' },
        { type: 'job.proposal', round: 1, proposal: { type: 'reply_review_comment', prNumber: 7, commentId: thread!.id, body: 'That is your style.', decision: 'on purpose' } },
        { type: 'job.completed', status: 'succeeded' },
      ])
        await daemon.send({ _tag: 'DaemonEvent', jobId: job.id, event })
      await h.flushWaitUntil('default')
    }
    expect(github.state.comments.filter(({ user }) => user.login === 'pulld-bot[bot]').slice(2).map(({ body }) => body.split('\n').find(line => /^\w/.test(line)))).toEqual([
      'That is your style. Only a person who can push here can close a finding, so it stays open.',
      'Got it, this is on purpose. It no longer blocks this pull request, but a person must look before the merge.',
    ])
    expect(github.state.resolved).toEqual(new Set([second!.id]))
  })

  it('starts nothing for an author who asks for no review, and stops the review of an older commit', async () => {
    const webhookSecret = 'whsec_skip_review_001'
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pull = { number: 61, state: 'open', changed_files: 1, body: 'Words.', user: { login: 'harlan-zw', type: 'User' }, author_association: 'OWNER', labels: [], auto_merge: null, base: { ref: 'main', sha: 'b'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } }, head: { sha: 'a'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } } }
    const comments: string[] = []
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      if (pathname === '/app')
        return Response.json({ id: 12345, slug: 'pulld-app' })
      if (pathname.endsWith('/access_tokens'))
        return Response.json({ token: 'ghs_skip_tok', expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' }, repositories: [{ full_name: 'harlan-zw/pulld' }] }, { status: 201 })
      if (pathname.endsWith('/pulls/61'))
        return Response.json(pull)
      if (pathname.includes('/compare/'))
        return Response.json({ files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+hi' }] })
      if (pathname === '/graphql')
        return Response.json({ data: { repository: { defaultBranchRef: { name: 'main', target: { oid: 'b'.repeat(40) } } } } })
      if (pathname.endsWith('/issues/61/comments')) {
        if (init?.method === 'POST')
          comments.push(JSON.parse(String(init.body)).body)
        return Response.json(init?.method === 'POST' ? { id: 91 } : [])
      }
      return Response.json({ id: 999 })
    })
    const h = await createDoHarness({ PULLD_WEBHOOK_SECRET: webhookSecret, PULLD_APP_ID: '12345', PULLD_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() })
    const push = async (delivery: string, action: string) => {
      const body = JSON.stringify({ action, repository: { full_name: 'harlan-zw/pulld' }, sender: { login: 'harlan-zw', type: 'User' }, pull_request: pull })
      const headers = { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-github-delivery': delivery, 'x-hub-signature-256': await signGitHubWebhookPayload(body, webhookSecret) }
      expect((await h.fetch('/webhooks/github', { method: 'POST', headers, body })).status).toBe(202)
      await h.flushWaitUntil('default')
    }
    await push('skip-1', 'opened')
    const { db } = h.getDo('default')
    const jobs = () => db.prepare('SELECT id, state FROM jobs').all()
    expect(jobs()).toEqual([{ id: 'wh_skip-1', state: 'queued' }])

    Object.assign(pull, { body: 'Words.\n\n[skip review] Only docs.', head: { ...pull.head, sha: 'c'.repeat(40) } })
    await push('skip-2', 'synchronize')
    expect(jobs()).toEqual([{ id: 'wh_skip-1', state: 'cancelled' }])
    expect(db.prepare('SELECT state, reason FROM webhook_deliveries WHERE delivery_id = ?').get('skip-2')).toEqual({ state: 'processed', reason: 'The author of #61 asked for no review.' })
    expect(comments).toEqual([expect.stringContaining('The author wrote: "Only docs."')])
  })

  it('answers a ticked box through the webhook, tries again after an error, and answers once', async () => {
    const secret = 'whsec_memory_box_001'
    const github = threadGitHub('GitHub App')
    await github.review({ findings: [finding('The getter has no "get" in its name', { severity: 'medium', confidence: 70 })] })
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(String(input instanceof Request ? input.url : input))
      if (pathname === '/app')
        return Response.json({ id: 42, slug: 'pulld-bot' })
      if (pathname.endsWith('/installation'))
        return Response.json({ id: 999 })
      return pathname.endsWith('/access_tokens')
        ? Response.json({ token: 'ghs_box', expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' }, repositories: [{ full_name: 'acme/app' }] }, { status: 201 })
        : github.fetch(input, init)
    })
    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: secret,
      PULLD_APP_ID: '42',
      PULLD_APP_PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    })
    const before = github.overview()
    const send = async (delivery: string, after: string) => {
      const body = JSON.stringify({ action: 'edited', installation: { id: 999 }, repository: { full_name: 'acme/app' }, sender: { login: 'owner', type: 'User' }, issue: { number: 7, pull_request: {} }, comment: { id: 9_007, body: after }, changes: { body: { from: before } } })
      const sent = await h.fetch('/webhooks/github', { method: 'POST', headers: { 'content-type': 'application/json', 'x-github-event': 'issue_comment', 'x-github-delivery': delivery, 'x-hub-signature-256': await signGitHubWebhookPayload(body, secret) }, body })
      await h.flushWaitUntil('default')
      return await sent.json() as { action?: string }
    }
    // The other box still does nothing in the App.
    expect(await send('box-issue', before.replace('- [ ] Open an issue', '- [x] Open an issue'))).toMatchObject({ action: 'interactive_control_noop' })
    expect(github.state.notes).toEqual([])

    const ticked = before.replace('- [ ] Leave out', '- [x] Leave out')
    github.state.refuses = /collaborators/
    await send('box-memory', ticked)
    expect(github.state.notes).toEqual([])
    github.state.refuses = undefined
    const { db, relay } = h.getDo('default')
    db.prepare('UPDATE webhook_deliveries SET next_retry_at = 1 WHERE delivery_id = ?').run('box-memory')
    await relay.alarm()
    await h.flushWaitUntil('default')
    await send('box-memory-again', ticked)
    expect(github.state.notes.map(({ body }) => body.split('\n')[2])).toEqual(['I will leave out small remarks like this one until you delete this comment: **The getter has no "get" in its name.**'])
  })

  it('persists webhook publish_state, retries failed GitHub writes via alarm(), and finalizes check run on terminal failure', async () => {
    const webhookSecret = 'whsec_retry_publish_001'
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

    let commentPostFailuresRemaining = 1
    let checkRunPatchCount = 0
    const lastCheckRunBodies: unknown[] = []

    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/app/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_retry_tok',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (url.pathname.endsWith('/pulls/44')) {
        return new Response(JSON.stringify({
          number: 44,
          state: 'open',
          base: { ref: 'main', sha: 'b'.repeat(40) },
          head: { sha: 'a'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
        }), { status: 200 })
      }
      if (url.pathname.includes('/compare/')) {
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+hi' }],
        }), { status: 200 })
      }
      if (url.pathname === '/graphql')
        return new Response(JSON.stringify({ data: { repository: { defaultBranchRef: { name: 'main', target: { oid: 'b'.repeat(40) } } } } }), { status: 200 })
      if (url.pathname.endsWith('/rules/branches/main'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (url.pathname.endsWith('/branches/main'))
        return new Response(JSON.stringify({ protection: { required_status_checks: { contexts: ['ci'] } } }), { status: 200 })
      if (url.pathname.endsWith(`/commits/${'a'.repeat(40)}/check-runs`))
        return new Response(JSON.stringify({ total_count: 1, check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] }), { status: 200 })
      if (url.pathname.endsWith(`/commits/${'a'.repeat(40)}/status`))
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: 62001 }), { status: 201 })
      if (method === 'PATCH' && url.pathname.endsWith('/check-runs/62001')) {
        checkRunPatchCount++
        if (typeof init?.body === 'string')
          lastCheckRunBodies.push(JSON.parse(init.body))
        return new Response(JSON.stringify({ id: 62001, status: 'completed' }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/issues/44/comments'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/issues/44/comments')) {
        if (commentPostFailuresRemaining > 0) {
          commentPostFailuresRemaining--
          return new Response(JSON.stringify({ message: 'Bad Gateway' }), { status: 502 })
        }
        return new Response(JSON.stringify({ id: 9901, html_url: 'https://github.com/harlan-zw/pulld/pull/44#issuecomment-9901' }), { status: 201 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-retry-1',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    const body = JSON.stringify({
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 44,
        draft: false,
        head: { sha: 'a'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: 'b'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    const whRes = await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-retry-44',
        'x-hub-signature-256': await signGitHubWebhookPayload(body, webhookSecret),
      },
      body,
    })
    expect(whRes.status).toBe(202)
    await h.flushWaitUntil('default')

    const assigned = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign')!
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: assigned.job.id,
      event: { type: 'job.claimed', daemonId: 'daemon-retry-1', backend: 'claude' },
    })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: assigned.job.id,
      event: {
        type: 'job.proposal',
        round: 1,
        proposal: { type: 'post_review', prNumber: 44, event: 'COMMENT', body: 'Looks good!', comments: [], findings: [] },
      },
    })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: assigned.job.id,
      event: { type: 'job.completed', status: 'succeeded' },
    })
    await h.flushWaitUntil('default')

    // First attempt failed with 502: MUST NOT be marked published; scheduled for retry via alarm()
    const doEntry = h.getDo('default')
    const afterFail = doEntry.db
      .prepare('SELECT published, publish_state, publish_attempts, next_publish_at FROM webhook_jobs WHERE job_id = ?')
      .get(assigned.job.id) as { published: number, publish_state: string, publish_attempts: number, next_publish_at: number | null }
    expect(afterFail.published).toBe(0)
    expect(afterFail.publish_state).toBe('pending')
    expect(afterFail.publish_attempts).toBe(1)
    expect(afterFail.next_publish_at).not.toBeNull()

    // Make retry due and trigger alarm() -> second attempt succeeds and marks published = 1
    doEntry.db.prepare('UPDATE webhook_jobs SET next_publish_at = ? WHERE job_id = ?').run(Date.now() - 1000, assigned.job.id)
    await doEntry.relay.alarm()

    const afterRetry = doEntry.db
      .prepare('SELECT published, publish_state, publish_attempts, next_publish_at FROM webhook_jobs WHERE job_id = ?')
      .get(assigned.job.id) as { published: number, publish_state: string, publish_attempts: number, next_publish_at: number | null }
    expect(afterRetry.published).toBe(1)
    expect(afterRetry.publish_state).toBe('published')
    expect(afterRetry.publish_attempts).toBe(2)
    expect(afterRetry.next_publish_at).toBeNull()
    expect(checkRunPatchCount).toBeGreaterThanOrEqual(1)
    expect(lastCheckRunBodies.at(-1)).toMatchObject({ conclusion: 'success' })
  })

  it('resolves live PR revisions first, loads pinned compare diff + root/nested policies from baseSha, withholds Ready/auto-merge when security pass is required, and rechecks required CI after Check Run completion', async () => {
    const webhookSecret = 'whsec_security_nested_001'
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

    const verifiedBaseSha = '2'.repeat(40)
    const verifiedHeadSha = '3'.repeat(40)
    const callOrder: string[] = []
    let graphqlVariables: Record<string, string> | undefined
    let autoMergeGraphqlCalled = false
    let reviewEventPosted: string | undefined
    let overviewBodyPosted = ''
    const labelPosts: unknown[] = []
    let checkRunPatchBody: unknown

    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const rawBody = typeof init?.body === 'string' ? init.body : undefined
      let parsedBody: unknown
      if (rawBody) {
        try {
          parsedBody = JSON.parse(rawBody)
        }
        catch {
          parsedBody = rawBody
        }
      }
      callOrder.push(`${method} ${url.pathname}`)

      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/app/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_sec_tok',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/66')) {
        return new Response(JSON.stringify({
          number: 66,
          node_id: 'PR_66',
          state: 'open',
          draft: false,
          base: { ref: 'release/v3', sha: verifiedBaseSha },
          head: { sha: verifiedHeadSha, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [{ name: 'pulld:working' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith(`/compare/${verifiedBaseSha}...${verifiedHeadSha}`)) {
        return new Response(JSON.stringify({
          files: [{
            filename: 'packages/auth/token.ts',
            status: 'modified',
            additions: 1,
            deletions: 0,
            patch: '@@ -1 +1,2 @@\n+export function verifyToken() {}',
          }],
        }), { status: 200 })
      }
      if (url.pathname === '/graphql') {
        const bodyObj = parsedBody as { query?: string, variables?: Record<string, string> }
        if (bodyObj.query?.includes('enablePullRequestAutoMerge')) {
          autoMergeGraphqlCalled = true
          return new Response(JSON.stringify({ data: { enablePullRequestAutoMerge: { pullRequest: { id: 'PR_66' } } } }), { status: 200 })
        }
        // The rule files, not the review threads.
        if (bodyObj.variables?.e7)
          graphqlVariables = bodyObj.variables
        return new Response(JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: { name: 'main', target: { oid: verifiedBaseSha } },
              f7: { text: 'preset: balanced\nautoMerge: true\n', byteSize: 33, isBinary: false },
              // Nested packages/auth/.pulld.yaml (index 9: 8 root rules + packages/.pulld.yaml + packages/auth/.pulld.yaml)
              f9: { text: 'preset: strict\nautoMerge: false\n', byteSize: 32, isBinary: false },
            },
          },
        }), { status: 200 })
      }
      if (method === 'POST' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: 66001 }), { status: 201 })
      if (method === 'PATCH' && url.pathname.endsWith('/check-runs/66001')) {
        checkRunPatchBody = parsedBody
        return new Response(JSON.stringify({ id: 66001, status: 'completed' }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/issues/66/comments'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/issues/66/comments')) {
        overviewBodyPosted = String((parsedBody as { body?: string })?.body ?? '')
        return new Response(JSON.stringify({ id: 66101, html_url: 'https://github.com/harlan-zw/pulld/pull/66#issuecomment-66101' }), { status: 201 })
      }
      if (method === 'POST' && url.pathname.endsWith('/issues/66/labels')) {
        labelPosts.push(parsedBody)
        return new Response(JSON.stringify([{ name: 'pulld:needs-review' }]), { status: 200 })
      }
      if (method === 'POST' && url.pathname.endsWith('/pulls/66/reviews')) {
        reviewEventPosted = String((parsedBody as { event?: string })?.event ?? '')
        return new Response(JSON.stringify({ id: 66102, html_url: 'https://github.com/harlan-zw/pulld/pull/66#pullrequestreview-66102' }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/rules/branches/release%2Fv3'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/branches/release%2Fv3')) {
        return new Response(JSON.stringify({
          protection: { required_status_checks: { contexts: ['ci', 'Pulld / Review'] } },
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith(`/commits/${verifiedHeadSha}/check-runs`)) {
        return new Response(JSON.stringify({
          total_count: 2,
          check_runs: [
            { name: 'ci', status: 'completed', conclusion: 'success' },
            { name: 'Pulld / Review', status: 'in_progress', conclusion: null },
          ],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith(`/commits/${verifiedHeadSha}/status`))
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-sec-1',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    // Webhook payload carries a stale base SHA (`000...`); relay MUST resolve live GET /pulls/66 first!
    const body = JSON.stringify({
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 66,
        draft: false,
        head: { sha: verifiedHeadSha, repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'release/v3', sha: '0'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    const whRes = await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-sec-66',
        'x-hub-signature-256': await signGitHubWebhookPayload(body, webhookSecret),
      },
      body,
    })
    expect(whRes.status).toBe(202)
    await h.flushWaitUntil('default')

    // Finding 6: GET /pulls/66 MUST precede GET /compare/<verifiedBase>...<verifiedHead> AND /graphql
    const pullIdx = callOrder.indexOf('GET /repos/harlan-zw/pulld/pulls/66')
    const compareIdx = callOrder.indexOf(`GET /repos/harlan-zw/pulld/compare/${verifiedBaseSha}...${verifiedHeadSha}`)
    const gqlIdx = callOrder.indexOf('POST /graphql')
    expect(pullIdx).toBeGreaterThanOrEqual(0)
    expect(compareIdx).toBeGreaterThan(pullIdx)
    expect(gqlIdx).toBeGreaterThan(compareIdx)
    // Root & nested `.pulld.yaml` loaded strictly from verifiedBaseSha
    expect(graphqlVariables?.e7).toBe(`${verifiedBaseSha}:.pulld.yaml`)
    expect(Object.values(graphqlVariables ?? {})).toContain(`${verifiedBaseSha}:packages/auth/.pulld.yaml`)

    const assigned = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign')!
    expect(assigned.job.repo.headSha).toBe(verifiedHeadSha)
    // Nested packages/auth/.pulld.yaml set autoMerge: false -> enable_auto_merge stripped even though root had autoMerge: true
    expect(assigned.job.allowedOutputs).not.toContain('enable_auto_merge')

    // Finding 3: Even when agent emits APPROVE + enable_auto_merge on a security boundary file,
    // Plane 1 withholds Ready/auto-merge because dedicated security pass has not run!
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: assigned.job.id,
      event: { type: 'job.claimed', daemonId: 'daemon-sec-1', backend: 'claude' },
    })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: assigned.job.id,
      event: {
        type: 'job.proposal',
        round: 1,
        proposal: {
          type: 'post_review',
          prNumber: 66,
          event: 'APPROVE',
          body: 'Looks good!',
          comments: [],
          findings: [],
        },
      },
    })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: assigned.job.id,
      event: {
        type: 'job.proposal',
        round: 1,
        proposal: { type: 'enable_auto_merge', prNumber: 66, mergeMethod: 'SQUASH' },
      },
    })
    // The relay reads the size of the diff from the job that it kept.
    h.getDo('default').db.prepare('UPDATE jobs SET spec_json = json_set(spec_json, \'$.metadata.prDiff\', ?) WHERE id = ?').run('+x\n'.repeat(50_000), assigned.job.id)
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: assigned.job.id,
      event: { type: 'job.completed', status: 'succeeded', ruleFiles: ['REVIEW.md'] },
    })
    await h.flushWaitUntil('default')

    expect(reviewEventPosted).not.toBe('APPROVE')
    expect(autoMergeGraphqlCalled).toBe(false)
    // Finding 2 (Round 3): Overview comment MUST NOT print `🟢 **Ready**` when security pass is pending,
    // and gated status label MUST be `pulld:needs-review` (never `pulld:ready`).
    expect(resultOf(overviewBodyPosted).result).not.toBe('ready')
    expect(overviewBodyPosted).toContain('🟡 **Please read this change yourself. The security check did not run.**')
    expect(resultOf(overviewBodyPosted).green).toBe(false)
    expect(overviewBodyPosted).toContain('We could not confirm that all of it was read.')
    expect(labelPosts).toEqual([{ labels: ['pulld:needs-review'] }])
    expect(checkRunPatchBody).toMatchObject({
      conclusion: 'action_required',
      output: expect.objectContaining({ title: 'Please read this change yourself. The security check did not run.' }),
    })

    // Finding 4: check_suite.completed MUST NOT apply pulld:ready when explicitly required `Pulld / Review` is still in_progress
    const suiteBody = JSON.stringify({
      action: 'completed',
      repository: { full_name: 'harlan-zw/pulld' },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      check_suite: { id: 966, head_sha: verifiedHeadSha, conclusion: 'success', pull_requests: [{ number: 66 }] },
    })
    const suiteRes = await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'check_suite',
        'x-github-delivery': 'deliv-suite-req-pulld-66',
        'x-hub-signature-256': await signGitHubWebhookPayload(suiteBody, webhookSecret),
      },
      body: suiteBody,
    })
    expect(suiteRes.status).toBe(202)
    await h.flushWaitUntil('default')
    expect(labelPosts.some(p => JSON.stringify(p).includes('pulld:ready'))).toBe(false)
  })

  it('handles incomplete PR comparison fail-closed, keeps failed webhook deliveries retryable, drops superseded reviews, and verifies PR workflow OIDC revisions separately', async () => {
    const webhookSecret = 'whsec_round3_edge_001'
    const tenantSecret = 'round3-tenant-signing-secret-32bytes!'
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const key = await createRsaTestKey('round3-kid')

    let failPr71Once = true
    let livePr72Head = 'a'.repeat(40)
    let livePr72Base = { ref: 'main', sha: 'b'.repeat(40) }
    let baseAfterPreparation: typeof livePr72Base | undefined
    const pr72Comments: string[] = []
    const checkRunPatches: Array<{ id: string, body: unknown }> = []
    let pr70Overview = ''

    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const rawBody = typeof init?.body === 'string' ? init.body : undefined
      let parsedBody: unknown
      if (rawBody) {
        try {
          parsedBody = JSON.parse(rawBody)
        }
        catch {
          parsedBody = rawBody
        }
      }

      if (url.toString() === 'https://jwks-round3.example.test/.well-known/jwks')
        return new Response(JSON.stringify({ keys: [key.jwk] }), { status: 200 })
      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/app/installations/999/access_tokens')) {
        const reqBody = parsedBody as { repositories?: string[] } | undefined
        const repoSlug = reqBody?.repositories?.[0] === 'repo' ? 'tenant-a/repo' : 'harlan-zw/pulld'
        return new Response(JSON.stringify({
          token: 'ghs_r3_tok',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: repoSlug }],
        }), { status: 201 })
      }
      if (url.pathname === '/graphql') {
        return new Response(JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: { name: 'main', target: { oid: 'b'.repeat(40) } },
              f7: { text: 'preset: balanced\nautoMerge: true\n', byteSize: 33, isBinary: false },
            },
          },
        }), { status: 200 })
      }

      // PR #70: incomplete comparison (changed_files: 3, compare returns 1 file, /files fails)
      if (method === 'GET' && url.pathname.endsWith('/pulls/70')) {
        return new Response(JSON.stringify({
          number: 70,
          state: 'open',
          changed_files: 3,
          base: { ref: 'main', sha: 'b'.repeat(40) },
          head: { sha: '7'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes('/compare/') && url.pathname.endsWith('7'.repeat(40))) {
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+x' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/70/files'))
        return new Response(JSON.stringify({ message: 'Internal Error' }), { status: 500 })
      if (method === 'GET' && url.pathname.endsWith('/issues/70/comments'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/issues/70/comments')) {
        pr70Overview = String((parsedBody as { body?: string })?.body ?? '')
        return new Response(JSON.stringify({ id: 7001 }), { status: 201 })
      }

      // PR #71: fails once with 502 so webhook delivery stays retryable
      if (method === 'GET' && url.pathname.endsWith('/pulls/71')) {
        if (failPr71Once) {
          failPr71Once = false
          return new Response(JSON.stringify({ message: 'Bad Gateway' }), { status: 502 })
        }
        return new Response(JSON.stringify({
          number: 71,
          state: 'open',
          changed_files: 1,
          base: { ref: 'main', sha: 'b'.repeat(40) },
          head: { sha: '1'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes('/compare/') && url.pathname.endsWith('1'.repeat(40))) {
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+ok' }],
        }), { status: 200 })
      }

      // PR #72: superseded job test
      if (method === 'GET' && url.pathname.endsWith('/pulls/72')) {
        const base = livePr72Base
        livePr72Base = baseAfterPreparation ?? base
        return new Response(JSON.stringify({
          number: 72,
          state: 'open',
          changed_files: 1,
          base,
          head: { sha: livePr72Head, repo: { full_name: 'harlan-zw/pulld' } },
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes('/compare/')) {
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+v' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/issues/72/comments'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/issues/72/comments')) {
        pr72Comments.push(String((parsedBody as { body?: string })?.body ?? ''))
        return new Response(JSON.stringify({ id: 7201 }), { status: 201 })
      }

      // PR #88 (for multi-tenant workflow_dispatch OIDC PR head verification)
      if (method === 'GET' && url.pathname.endsWith('/repos/tenant-a/repo/pulls/88')) {
        return new Response(JSON.stringify({
          number: 88,
          state: 'open',
          head: { sha: 'a'.repeat(40) },
        }), { status: 200 })
      }

      if (method === 'POST' && url.pathname.endsWith('/check-runs')) {
        const id = 80000 + checkRunPatches.length + Math.floor(Math.random() * 1000)
        return new Response(JSON.stringify({ id }), { status: 201 })
      }
      if (method === 'PATCH' && url.pathname.includes('/check-runs/')) {
        checkRunPatches.push({ id: url.pathname.split('/').pop() ?? '', body: parsedBody })
        return new Response(JSON.stringify({ status: 'completed' }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-r3-1',
      maxConcurrency: 4,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    const sendWh = async (delivery: string, prNumber: number, headSha: string, harness = h, action = 'synchronize') => {
      const body = JSON.stringify({
        action,
        installation: { id: 999 },
        repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
        sender: { login: 'harlan-zw', type: 'User' },
        pull_request: {
          number: prNumber,
          draft: false,
          head: { sha: headSha, repo: { full_name: 'harlan-zw/pulld' } },
          base: { ...livePr72Base, repo: { full_name: 'harlan-zw/pulld' } },
        },
      })
      return harness.fetch('/webhooks/github', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-github-delivery': delivery,
          'x-hub-signature-256': await signGitHubWebhookPayload(body, webhookSecret),
        },
        body,
      })
    }

    // Finding 3 (Round 3): Incomplete comparison strips auto-merge and renders incomplete diff coverage
    expect((await sendWh('deliv-incomplete-70', 70, '7'.repeat(40))).status).toBe(202)
    await h.flushWaitUntil('default')
    const job70 = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.repo.prNumber === 70)!
    expect(job70.job.allowedOutputs).not.toContain('enable_auto_merge')
    await daemon.send({ _tag: 'DaemonEvent', jobId: job70.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r3-1', backend: 'claude' } })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: job70.job.id,
      event: { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 70, event: 'APPROVE', body: 'ok', comments: [], findings: [] } },
    })
    await daemon.send({ _tag: 'DaemonEvent', jobId: job70.job.id, event: { type: 'job.completed', status: 'succeeded' } })
    await h.flushWaitUntil('default')
    expect(resultOf(pr70Overview).result).not.toBe('ready')
    expect(pr70Overview).toContain('GitHub did not send the whole change.')
    expect(resultOf(pr70Overview).green).toBe(false)

    // Finding 2 (Round 4): Accepted webhook delivery persists payload & retries automatically via DO alarm()
    const first71 = await sendWh('deliv-retryable-71', 71, '1'.repeat(40))
    expect(first71.status).toBe(202)
    await h.flushWaitUntil('default')
    expect(daemon.frames().some(f => f._tag === 'JobAssign' && f.job.repo.prNumber === 71)).toBe(false)

    const doEntry = h.getDo('default')
    const pending71 = doEntry.db
      .prepare('SELECT state, attempts, next_retry_at, payload_json FROM webhook_deliveries WHERE delivery_id = ?')
      .get('deliv-retryable-71') as { state: string, attempts: number, next_retry_at: number | null, payload_json: string | null }
    expect(pending71.state).toBe('pending')
    expect(pending71.attempts).toBe(1)
    expect(pending71.next_retry_at).not.toBeNull()
    expect(pending71.payload_json).not.toBeNull()

    // Backdate next_retry_at and invoke alarm() -> automatic retry succeeds without GitHub redelivery!
    doEntry.db.prepare('UPDATE webhook_deliveries SET next_retry_at = ? WHERE delivery_id = ?').run(Date.now() - 1000, 'deliv-retryable-71')
    await doEntry.relay.alarm()
    expect(daemon.frames().some(f => f._tag === 'JobAssign' && f.job.repo.prNumber === 71)).toBe(true)

    const processed71 = doEntry.db
      .prepare('SELECT state, attempts, payload_json FROM webhook_deliveries WHERE delivery_id = ?')
      .get('deliv-retryable-71') as { state: string, attempts: number, payload_json: string | null }
    expect(processed71.state).toBe('processed')
    expect(processed71.attempts).toBe(2)
    expect(processed71.payload_json).toBeNull()

    // Subsequent delivery IS deduplicated once processed
    const dup71 = await sendWh('deliv-retryable-71', 71, '1'.repeat(40))
    expect(dup71.status).toBe(200)
    expect(await dup71.json()).toMatchObject({ duplicate: true })

    // Finding 6 (Round 3): Superseded older job for PR #72 cannot overwrite newer head's review
    expect((await sendWh('deliv-sup-72-v1', 72, 'a'.repeat(40))).status).toBe(202)
    await h.flushWaitUntil('default')
    const job72v1 = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.id === 'wh_deliv-sup-72-v1')!

    livePr72Head = 'c'.repeat(40)
    expect((await sendWh('deliv-sup-72-v2', 72, 'c'.repeat(40))).status).toBe(202)
    await h.flushWaitUntil('default')

    // Slow v1 completes AFTER v2 was enqueued -> discarded without posting any comment to PR #72!
    await daemon.send({ _tag: 'DaemonEvent', jobId: job72v1.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r3-1', backend: 'claude' } })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: job72v1.job.id,
      event: { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 72, event: 'COMMENT', body: 'STALE REVIEW', comments: [], findings: [] } },
    })
    await daemon.send({ _tag: 'DaemonEvent', jobId: job72v1.job.id, event: { type: 'job.completed', status: 'succeeded' } })
    await h.flushWaitUntil('default')
    expect(pr72Comments).toHaveLength(0)

    const offline = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    for (const head of ['a', 'b', 'c']) {
      livePr72Head = head.repeat(40)
      expect((await sendWh(`queued-${head}`, 72, livePr72Head, offline)).status).toBe(202)
      await offline.flushWaitUntil()
    }
    offline.getDo().hibernate()
    const reconnected = await offline.connectDaemon({
      daemonId: 'daemon-reconnected',
      maxConcurrency: 4,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })
    expect(reconnected.frames().filter(f => f._tag === 'JobAssign').map(f => f.job.repo.headSha)).toEqual([livePr72Head])

    // A PR can return to review with an unchanged head and a different base.
    const original = { ref: 'main', sha: 'b'.repeat(40) }
    const moved = { ...original, sha: 'd'.repeat(40) }
    for (const [target, finalBase, expected] of [
      [moved, moved, 'replacement'],
      [{ ...original, ref: 'Main' }, { ...original, ref: 'Main' }, 'replacement'],
      [original, original, 'initial'],
      [moved, original, 'initial'],
    ] as const) {
      const queue = await createDoHarness({
        PULLD_WEBHOOK_SECRET: webhookSecret,
        PULLD_APP_ID: '12345',
        PULLD_APP_PRIVATE_KEY: pemKey,
      })
      livePr72Base = original
      baseAfterPreparation = undefined
      await sendWh('initial', 72, livePr72Head, queue, 'opened')
      await queue.flushWaitUntil()
      livePr72Base = target
      baseAfterPreparation = finalBase
      await sendWh('replacement', 72, livePr72Head, queue, 'ready_for_review')
      await queue.flushWaitUntil()
      queue.getDo().hibernate()
      const resumed = await queue.connectDaemon({
        daemonId: 'resumed',
        maxConcurrency: 4,
        drivers: [{ kind: 'claude', id: 'claude', ready: true }],
      })
      expect(resumed.frames().filter(f => f._tag === 'JobAssign').map(f => f.job.metadata?.deliveryId)).toEqual([expected])
    }

    // Finding 7 (Round 3): Multi-tenant workflow_dispatch OIDC verifies PR headSha separately from workflow sha
    const mt = await createDoHarness({
      PULLD_RELAY_MODE: 'multi_tenant',
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_TENANT_SIGNING_SECRET: tenantSecret,
      PULLD_OIDC_JWKS_URL: 'https://jwks-round3.example.test/.well-known/jwks',
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    const nowSec = Math.floor(Date.now() / 1000)
    const dispatchJwt = await signJwt(key.privateKey, { alg: 'RS256', kid: key.kid }, {
      iss: DEFAULT_GITHUB_OIDC_ISSUER,
      aud: RELAY_ORIGIN,
      sub: 'repo:tenant-a/repo:ref:refs/heads/main',
      repository: 'tenant-a/repo',
      repository_owner: 'tenant-a',
      repository_owner_id: '111',
      actor: 'tenant-a',
      event_name: 'workflow_dispatch',
      sha: '9'.repeat(40),
      run_id: 'run-dispatch-88',
      iat: nowSec - 10,
      nbf: nowSec - 10,
      exp: nowSec + 300,
    })
    // Verified PR #88 live head matches 'a'.repeat(40) -> accepted (201)
    const okDispatch = await mt.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${dispatchJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job_dispatch_pr88_ok',
        repo: { owner: 'tenant-a', name: 'repo', prNumber: 88, headSha: 'a'.repeat(40) },
      })),
    })
    expect(okDispatch.status).toBe(201)

    // Forged headSha 'f'.repeat(40) does NOT match live PR #88 head -> rejected (403)
    const badDispatch = await mt.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${dispatchJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job_dispatch_pr88_forged',
        repo: { owner: 'tenant-a', name: 'repo', prNumber: 88, headSha: 'f'.repeat(40) },
      })),
    })
    expect(badDispatch.status).toBe(403)

    // Finding 1 (Round 4): Even when submitted headSha === oidc.sha ('9'.repeat(40)), PR-targeted workflow_dispatch
    // MUST still verify live PR #88 head ('a'.repeat(40)) and reject mismatched workflow branch SHA (403)!
    const defaultBranchShaDispatch = await mt.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${dispatchJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job_dispatch_pr88_default_sha',
        repo: { owner: 'tenant-a', name: 'repo', prNumber: 88, headSha: '9'.repeat(40) },
      })),
    })
    expect(defaultBranchShaDispatch.status).toBe(403)

    // Non-PR workflow event (`push`) with mismatched headSha -> rejected (403) even when prNumber is passed
    const pushJwt = await signJwt(key.privateKey, { alg: 'RS256', kid: key.kid }, {
      iss: DEFAULT_GITHUB_OIDC_ISSUER,
      aud: RELAY_ORIGIN,
      sub: 'repo:tenant-a/repo:ref:refs/heads/main',
      repository: 'tenant-a/repo',
      repository_owner: 'tenant-a',
      repository_owner_id: '111',
      actor: 'tenant-a',
      event_name: 'push',
      sha: '9'.repeat(40),
      run_id: 'run-push-88',
      iat: nowSec - 10,
      nbf: nowSec - 10,
      exp: nowSec + 300,
    })
    const badPush = await mt.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${pushJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job_push_mismatch',
        repo: { owner: 'tenant-a', name: 'repo', prNumber: 88, headSha: 'a'.repeat(40) },
      })),
    })
    expect(badPush.status).toBe(403)
  })

  it('forwards bounded prDiff from Actions for fallback, rejects base-mismatched check_suite Ready labels, and treats truncated compare patches as incomplete', async () => {
    // 1. Finding 4 (Round 4): Actions post_review job forwards bounded prDiff + prContext in metadata for fallback
    let submittedActionJob: JobSpec | undefined
    const actionFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/v1/jobs') && init?.method === 'POST') {
        submittedActionJob = JSON.parse(String(init.body)) as JobSpec
        return new Response(JSON.stringify({ id: submittedActionJob.id, state: 'queued', connectedWorkers: 0 }), { status: 201 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }
    const actionRes = await runActionFromEnv(
      {
        INPUT_RELAY_URL: RELAY_ORIGIN,
        PULLD_CLIENT_TOKEN: 'test-tok',
        GITHUB_REPOSITORY: 'harlan-zw/pulld',
        GITHUB_SHA: 'a'.repeat(40),
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        INPUT_PROMPT: 'Review PR #91',
        INPUT_ALLOWED_OUTPUTS: 'post_review,comment',
        INPUT_PR_NUMBER: '91',
        INPUT_BASE_REF: 'main',
        INPUT_SKIP_SNAPSHOT: 'true',
        INPUT_WAIT_FOR_DAEMON_SEC: '0',
      },
      {
        fetch: actionFetch,
        onLog: () => {},
        contextJson: {
          prTitle: 'feat: add fallback diff',
          diff: 'diff --git a/src/foo.ts b/src/foo.ts\n+export const foo = 1\n',
        },
      },
    )
    expect(actionRes._tag).toBe('Ok')
    expect(submittedActionJob?.metadata).toMatchObject({
      prDiff: 'diff --git a/src/foo.ts b/src/foo.ts\n+export const foo = 1\n',
      prContext: { prNumber: 91, baseRef: 'main', prTitle: 'feat: add fallback diff' },
    })

    // 2. Findings 6 & 8 (Round 4): base-SHA mismatch blocks check_suite Ready, and truncated compare patch sets compareComplete=false
    const webhookSecret = 'whsec_round4_trunc_base_001'
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const labelPosts: Array<{ path: string, body: unknown }> = []
    let truncatedOverview = ''
    let truncatedCheckPatch: unknown

    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined

      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/app/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r4_tok',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (url.pathname === '/graphql') {
        return new Response(JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: { name: 'main', target: { oid: 'b'.repeat(40) } },
              f7: { text: 'preset: balanced\nautoMerge: true\n', byteSize: 33, isBinary: false },
            },
          },
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/92')) {
        return new Response(JSON.stringify({
          number: 92,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: 'b'.repeat(40) },
          head: { sha: 'e'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
          labels: [{ name: 'pulld:working' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/issues/92/comments')) {
        // Overview comment has a STALE base SHA (`000...` instead of live `bbb...`)!
        return new Response(JSON.stringify([{
          id: 9201,
          user: { login: 'pulld-app[bot]' },
          body: `<!-- pulld:overview:pr-92 -->\n<!-- pulld:reviewed-sha:${'e'.repeat(40)} -->\n<!-- pulld:reviewed-base-sha:${'0'.repeat(40)} -->\n<!-- pulld:reviewed-base:main -->\n🟢 **Ready**`,
        }]), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/93')) {
        return new Response(JSON.stringify({
          number: 93,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: 'b'.repeat(40) },
          head: { sha: 'd'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes('/compare/')) {
        // File has `truncated: true` -> MUST set compareComplete = false
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 2, deletions: 0, patch: '@@ -1 +1,2 @@\n+x', truncated: true }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/rules/branches/main'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/branches/main'))
        return new Response(JSON.stringify({ protection: { required_status_checks: { contexts: ['ci'] } } }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ total_count: 1, check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/status'))
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: 93001 }), { status: 201 })
      if (method === 'PATCH' && url.pathname.endsWith('/check-runs/93001')) {
        truncatedCheckPatch = parsedBody
        return new Response(JSON.stringify({ id: 93001, status: 'completed' }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/issues/93/comments'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/issues/93/comments')) {
        truncatedOverview = String((parsedBody as { body?: string })?.body ?? '')
        return new Response(JSON.stringify({ id: 93101 }), { status: 201 })
      }
      if (method === 'POST' && url.pathname.endsWith('/labels')) {
        labelPosts.push({ path: url.pathname, body: parsedBody })
        return new Response(JSON.stringify([]), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-r4-1',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    // check_suite.completed for PR #92 with stale reviewed-base-sha MUST NOT apply pulld:ready
    const suite92 = JSON.stringify({
      action: 'completed',
      repository: { full_name: 'harlan-zw/pulld' },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      check_suite: { id: 992, head_sha: 'e'.repeat(40), conclusion: 'success', pull_requests: [{ number: 92 }] },
    })
    const suiteRes = await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'check_suite',
        'x-github-delivery': 'deliv-r4-suite-92',
        'x-hub-signature-256': await signGitHubWebhookPayload(suite92, webhookSecret),
      },
      body: suite92,
    })
    expect(suiteRes.status).toBe(202)
    await h.flushWaitUntil('default')
    expect(labelPosts.filter(p => p.path.includes('/issues/92/'))).toHaveLength(0)

    // PR #93 with truncated compare patch strips auto-merge and withholds Check Run success + Ready overview
    const pr93Body = JSON.stringify({
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 93,
        draft: false,
        head: { sha: 'd'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: 'b'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    expect((await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-r4-trunc-93',
        'x-hub-signature-256': await signGitHubWebhookPayload(pr93Body, webhookSecret),
      },
      body: pr93Body,
    })).status).toBe(202)
    await h.flushWaitUntil('default')

    const job93 = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.repo.prNumber === 93)!
    expect(job93.job.allowedOutputs).not.toContain('enable_auto_merge')

    await daemon.send({ _tag: 'DaemonEvent', jobId: job93.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r4-1', backend: 'claude' } })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: job93.job.id,
      event: { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 93, event: 'APPROVE', body: 'ok', comments: [], findings: [] } },
    })
    await daemon.send({ _tag: 'DaemonEvent', jobId: job93.job.id, event: { type: 'job.completed', status: 'succeeded' } })
    await h.flushWaitUntil('default')

    expect(resultOf(truncatedOverview).result).not.toBe('ready')
    expect(truncatedOverview).toContain('GitHub did not send the whole change.')
    expect(resultOf(truncatedOverview).green).toBe(false)
    expect(truncatedCheckPatch).toMatchObject({
      conclusion: 'action_required',
      output: expect.objectContaining({ title: 'Please read the rest yourself. No problems found in the part reviewed.' }),
    })
  })

  it('round 5: scopes supersession to PR reviews, enforces nested policy coverage, revalidates live base ref/sha', async () => {
    const { privateKey } = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    )
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', privateKey))
    const b64 = Buffer.from(pkcs8).toString('base64').match(/.{1,64}/g)!.join('\n')
    const pemKey = `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----`
    const webhookSecret = 'whsec-round5-test'

    const checkPatches: Array<{ id: string, body: unknown }> = []
    const postedComments: Array<{ path: string, body: string }> = []
    let nextCheckRunId = 101001
    let pr102LiveHead = '2'.repeat(40)
    let pr104LiveBaseRef = 'main'
    let pr105LiveBaseSha = 'b'.repeat(40)

    const manyDirFiles = Array.from({ length: 17 }, (_, idx) => ({
      filename: `pkg-${String(idx + 1).padStart(2, '0')}/index.ts`,
      status: 'modified',
      additions: 1,
      deletions: 0,
      patch: '@@ -1 +1,2 @@\n+export const x = 1',
    }))

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      let parsedBody: unknown
      if (typeof init?.body === 'string') {
        try {
          parsedBody = JSON.parse(init.body)
        }
        catch {
          parsedBody = init.body
        }
      }

      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r5_token',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (method === 'GET' && url.pathname.endsWith('/collaborators/harlan-zw/permission'))
        return new Response(JSON.stringify({ permission: 'admin' }), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/graphql')) {
        return new Response(JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: { name: 'main', target: { oid: 'b'.repeat(40) } },
              f7: { text: 'preset: balanced\nautoMerge: true\n', byteSize: 33, isBinary: false },
            },
          },
        }), { status: 200 })
      }

      // PR #101: pr_review + review_comment must NOT supersede each other
      if (method === 'GET' && url.pathname.endsWith('/pulls/101')) {
        return new Response(JSON.stringify({
          number: 101,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: 'b'.repeat(40) },
          head: { sha: '1'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      // PR #102: second pr_review (new push) MUST supersede first pr_review and cancel its Check Run
      if (method === 'GET' && url.pathname.endsWith('/pulls/102')) {
        return new Response(JSON.stringify({
          number: 102,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: 'b'.repeat(40) },
          head: { sha: pr102LiveHead, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      // PR #103: touches 17 distinct directories -> hits MAX_NESTED_POLICY_PATHS (16) -> incomplete policy coverage
      if (method === 'GET' && url.pathname.endsWith('/pulls/103')) {
        return new Response(JSON.stringify({
          number: 103,
          state: 'open',
          draft: false,
          changed_files: 17,
          base: { ref: 'main', sha: 'b'.repeat(40) },
          head: { sha: '3'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes(`/compare/${'b'.repeat(40)}...${'3'.repeat(40)}`)) {
        return new Response(JSON.stringify({ files: manyDirFiles }), { status: 200 })
      }
      // PR #104: retargeted base.ref between enqueue and publish
      if (method === 'GET' && url.pathname.endsWith('/pulls/104')) {
        return new Response(JSON.stringify({
          number: 104,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: pr104LiveBaseRef, sha: 'b'.repeat(40) },
          head: { sha: '4'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      // PR #105: base.sha advanced between enqueue and publish
      if (method === 'GET' && url.pathname.endsWith('/pulls/105')) {
        return new Response(JSON.stringify({
          number: 105,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: pr105LiveBaseSha },
          head: { sha: '5'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }

      if (method === 'GET' && url.pathname.includes('/compare/')) {
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+doc' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes('/rules/branches/'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'GET' && url.pathname.includes('/branches/'))
        return new Response(JSON.stringify({ protection: { required_status_checks: { contexts: ['ci'] } } }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ total_count: 1, check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/status'))
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: nextCheckRunId++ }), { status: 201 })
      if (method === 'PATCH' && url.pathname.includes('/check-runs/')) {
        const id = url.pathname.split('/').pop() ?? ''
        checkPatches.push({ id, body: parsedBody })
        return new Response(JSON.stringify({ id: Number(id), status: 'completed' }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/comments'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/comments')) {
        postedComments.push({ path: url.pathname, body: String((parsedBody as { body?: string })?.body ?? '') })
        return new Response(JSON.stringify({ id: 105001, html_url: 'https://github.com/harlan-zw/pulld/pull/101#issuecomment-105001' }), { status: 201 })
      }
      if (method === 'POST' && url.pathname.endsWith('/replies')) {
        postedComments.push({ path: url.pathname, body: String((parsedBody as { body?: string })?.body ?? '') })
        return new Response(JSON.stringify({ id: 105002, html_url: 'https://github.com/harlan-zw/pulld/pull/101#discussion_r105002' }), { status: 201 })
      }
      if (method === 'GET' && url.pathname.endsWith('/reviews'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/reviews'))
        return new Response(JSON.stringify({ id: 105003 }), { status: 200 })
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-r5-1',
      maxConcurrency: 8,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    const sendWh = async (event: string, delivery: string, payload: unknown) => {
      const body = JSON.stringify(payload)
      const res = await h.fetch('/webhooks/github', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': event,
          'x-github-delivery': delivery,
          'x-hub-signature-256': await signGitHubWebhookPayload(body, webhookSecret),
        },
        body,
      })
      expect(res.status).toBe(202)
      await h.flushWaitUntil('default')
    }

    // 1a. PR #101: open review, then receive a review comment reply on PR #101 -> review job MUST NOT be superseded!
    await sendWh('pull_request', 'deliv-r5-pr101', {
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 101,
        draft: false,
        head: { sha: '1'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: 'b'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    await sendWh('pull_request_review_comment', 'deliv-r5-rc101', {
      action: 'created',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 101,
        head: { sha: '1'.repeat(40) },
      },
      comment: {
        id: 777101,
        body: '@pulld why is this needed?',
        author_association: 'OWNER',
        path: 'README.md',
        line: 1,
      },
    })

    const pr101ReviewJob = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r5-pr101')!
    expect(pr101ReviewJob).toBeDefined()
    expect(checkPatches.filter(p => p.id === String(pr101ReviewJob.job.metadata?.checkRunId))).toHaveLength(0)

    await daemon.send({ _tag: 'DaemonEvent', jobId: pr101ReviewJob.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r5-1', backend: 'claude' } })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: pr101ReviewJob.job.id,
      event: { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 101, event: 'COMMENT', body: 'Clean docs update.', comments: [], findings: [] } },
    })
    await daemon.send({ _tag: 'DaemonEvent', jobId: pr101ReviewJob.job.id, event: { type: 'job.completed', status: 'succeeded' } })
    await h.flushWaitUntil('default')
    expect(postedComments.some(c => c.path.endsWith('/issues/101/comments'))).toBe(true)

    // 1b. PR #102: second pr_review supersedes the first pr_review and cancels its Check Run
    await sendWh('pull_request', 'deliv-r5-pr102-a', {
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 102,
        draft: false,
        head: { sha: '2'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: 'b'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    const pr102First = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r5-pr102-a')!
    const firstCheckId = String(pr102First.job.metadata?.checkRunId)
    await daemon.send({ _tag: 'DaemonEvent', jobId: pr102First.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r5-1', backend: 'claude' } })

    // The old result is still being verified when a newer push cancels its job.
    let resume!: () => void
    const paused = new Promise<void>((resolve) => {
      resume = resolve
    })
    const digest = crypto.subtle.digest.bind(crypto.subtle)
    const pending = vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(async (algorithm, data) => {
      await paused
      return digest(algorithm, data)
    })
    const oldCompletion = daemon.send({
      _tag: 'DaemonEvent',
      jobId: pr102First.job.id,
      assignmentToken: pr102First.snapshotToken,
      event: { type: 'job.completed', status: 'succeeded' },
    })
    await vi.waitFor(() => expect(pending).toHaveBeenCalled())
    pending.mockRestore()
    pr102LiveHead = 'c'.repeat(40)
    await sendWh('pull_request', 'deliv-r5-pr102-b', {
      action: 'synchronize',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 102,
        draft: false,
        head: { sha: pr102LiveHead, repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: 'b'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    resume()
    await oldCompletion
    expect(checkPatches.find(p => p.id === firstCheckId)?.body).toMatchObject({
      conclusion: 'cancelled',
      output: expect.objectContaining({ title: '⚪ Review superseded' }),
    })
    expect(daemon.frames().filter(f => f._tag === 'JobCancel').map(f => f.jobId)).toEqual([pr102First.job.id])

    // 2. PR #103: 17 distinct touched directories -> incomplete policy coverage withholds Ready & auto-merge
    await sendWh('pull_request', 'deliv-r5-pr103', {
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 103,
        draft: false,
        head: { sha: '3'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: 'b'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    const pr103Job = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r5-pr103')!
    expect(pr103Job.job.allowedOutputs).not.toContain('enable_auto_merge')
    const pr103CheckId = String(pr103Job.job.metadata?.checkRunId)
    await daemon.send({ _tag: 'DaemonEvent', jobId: pr103Job.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r5-1', backend: 'claude' } })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: pr103Job.job.id,
      event: { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 103, event: 'APPROVE', body: 'All good.', comments: [], findings: [] } },
    })
    await daemon.send({ _tag: 'DaemonEvent', jobId: pr103Job.job.id, event: { type: 'job.completed', status: 'succeeded' } })
    await h.flushWaitUntil('default')

    const pr103Comment = postedComments.find(c => c.path.endsWith('/issues/103/comments'))?.body ?? ''
    expect(resultOf(pr103Comment).result).not.toBe('ready')
    expect(pr103Comment).toContain('Some settings in `.pulld.yaml` could not be read.')
    expect(resultOf(pr103Comment).green).toBe(false)
    expect(checkPatches.find(p => p.id === pr103CheckId)?.body).toMatchObject({
      conclusion: 'action_required',
      output: expect.objectContaining({ title: 'Please read the rest yourself. No problems found in the part reviewed.' }),
    })

    // 3a. PR #104 retargets base.ref while head.sha stays unchanged -> stale outputs discarded & Check Run cancelled
    await sendWh('pull_request', 'deliv-r5-pr104', {
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 104,
        draft: false,
        head: { sha: '4'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: 'b'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    const pr104Job = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r5-pr104')!
    const pr104CheckId = String(pr104Job.job.metadata?.checkRunId)
    pr104LiveBaseRef = 'release/v2'
    await daemon.send({ _tag: 'DaemonEvent', jobId: pr104Job.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r5-1', backend: 'claude' } })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: pr104Job.job.id,
      event: { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 104, event: 'APPROVE', body: 'ok', comments: [], findings: [] } },
    })
    await daemon.send({ _tag: 'DaemonEvent', jobId: pr104Job.job.id, event: { type: 'job.completed', status: 'succeeded' } })
    await h.flushWaitUntil('default')
    expect(postedComments.some(c => c.path.endsWith('/issues/104/comments'))).toBe(false)
    expect(checkPatches.find(p => p.id === pr104CheckId)?.body).toMatchObject({
      conclusion: 'cancelled',
      output: expect.objectContaining({ title: '⚪ Review superseded' }),
    })

    // 3b. PR #105 base.sha advances while head.sha and base.ref stay unchanged -> stale outputs discarded & Check Run cancelled
    await sendWh('pull_request', 'deliv-r5-pr105', {
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 105,
        draft: false,
        head: { sha: '5'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: 'b'.repeat(40), repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    const pr105Job = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r5-pr105')!
    const pr105CheckId = String(pr105Job.job.metadata?.checkRunId)
    pr105LiveBaseSha = 'f'.repeat(40)
    await daemon.send({ _tag: 'DaemonEvent', jobId: pr105Job.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r5-1', backend: 'claude' } })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: pr105Job.job.id,
      event: { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 105, event: 'APPROVE', body: 'ok', comments: [], findings: [] } },
    })
    await daemon.send({ _tag: 'DaemonEvent', jobId: pr105Job.job.id, event: { type: 'job.completed', status: 'succeeded' } })
    await h.flushWaitUntil('default')
    expect(postedComments.some(c => c.path.endsWith('/issues/105/comments'))).toBe(false)
    expect(checkPatches.find(p => p.id === pr105CheckId)?.body).toMatchObject({
      conclusion: 'cancelled',
      output: expect.objectContaining({ title: '⚪ Review superseded' }),
    })
  })

  it('round 5: fails closed on truncated fallback diffs and gates multi-tenant operator fallback by allowlist + hourly budget', async () => {
    // 4a. Actions marks metadata.prDiffTruncated = true when diff exceeds 64 KiB cap
    let submittedTruncJob: JobSpec | undefined
    const truncActionFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/v1/jobs') && init?.method === 'POST') {
        submittedTruncJob = JSON.parse(String(init.body)) as JobSpec
        return new Response(JSON.stringify({ id: submittedTruncJob.id, state: 'queued', connectedWorkers: 0 }), { status: 201 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }
    const truncActionRes = await runActionFromEnv(
      {
        INPUT_RELAY_URL: RELAY_ORIGIN,
        PULLD_CLIENT_TOKEN: 'test-tok',
        GITHUB_REPOSITORY: 'harlan-zw/pulld',
        GITHUB_SHA: 'a'.repeat(40),
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        INPUT_PROMPT: 'Review PR #106',
        INPUT_ALLOWED_OUTPUTS: 'post_review,comment',
        INPUT_PR_NUMBER: '106',
        INPUT_BASE_REF: 'main',
        INPUT_SKIP_SNAPSHOT: 'true',
        INPUT_WAIT_FOR_DAEMON_SEC: '0',
      },
      {
        fetch: truncActionFetch,
        onLog: () => {},
        contextJson: {
          prTitle: 'feat: huge diff',
          diff: `+${'x'.repeat(70 * 1024)}`,
        },
      },
    )
    expect(truncActionRes._tag).toBe('Ok')
    expect(submittedTruncJob?.metadata?.prDiffTruncated).toBe(true)

    // 4b. Truncated fallback diff fails closed without invoking LLM provider
    let llmCalls = 0
    const mockFetch = vi.fn(async () => {
      llmCalls += 1
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ summary: 'ok', proposals: [{ type: 'comment', number: 1, body: 'hi' }] }) } }],
      }), { status: 200 })
    }) as unknown as typeof globalThis.fetch

    const truncatedFlagResult = await executeFallbackJob({
      spec: makeJobSpec({
        id: 'job-r5-trunc-flag',
        allowedOutputs: ['post_review', 'comment'],
        metadata: {
          prDiff: 'diff --git a/a.ts b/a.ts\n+const x = 1\n',
          prDiffTruncated: true,
        },
      }),
      config: { provider: 'openai', apiKey: 'sk-test-r5', model: 'gpt-4o-mini', baseUrl: 'https://llm-r5.example.test/v1' },
      fetch: mockFetch,
    })
    expect(truncatedFlagResult._tag).toBe('Err')
    expect(llmCalls).toBe(0)

    const oversizeDiffResult = await executeFallbackJob({
      spec: makeJobSpec({
        id: 'job-r5-oversize-diff',
        allowedOutputs: ['post_review', 'comment'],
        metadata: {
          prDiff: `+${'a'.repeat(70 * 1024)}`,
        },
      }),
      config: { provider: 'openai', apiKey: 'sk-test-r5', model: 'gpt-4o-mini', baseUrl: 'https://llm-r5.example.test/v1' },
      fetch: mockFetch,
    })
    expect(oversizeDiffResult._tag).toBe('Err')
    expect(llmCalls).toBe(0)

    // 5. Multi-tenant operator fallback requires PULLD_FALLBACK_ALLOWED_OWNERS and enforces PULLD_FALLBACK_BUDGET_PER_HOUR
    const jwksUrl = 'https://jwks-r5-mt-fallback.example.test/jwks'
    const { privateKey, publicKey } = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    )
    const publicJwk = await crypto.subtle.exportKey('jwk', publicKey)
    const kid = 'kid-r5-mt-fallback'

    const signOidc = async (claims: Record<string, unknown>): Promise<string> => {
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url')
      const payload = Buffer.from(JSON.stringify({
        iss: 'https://token.actions.githubusercontent.com',
        aud: RELAY_ORIGIN,
        exp: Math.floor(Date.now() / 1000) + 300,
        iat: Math.floor(Date.now() / 1000) - 5,
        nbf: Math.floor(Date.now() / 1000) - 5,
        ...claims,
      })).toString('base64url')
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${header}.${payload}`))
      return `${header}.${payload}.${Buffer.from(sig).toString('base64url')}`
    }

    let mtFallbackCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === jwksUrl) {
        return new Response(JSON.stringify({ keys: [{ ...publicJwk, kid, use: 'sig', alg: 'RS256' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.startsWith('https://llm-r5-mt.example.test/')) {
        mtFallbackCalls += 1
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ summary: 'done', proposals: [{ type: 'comment', number: 1, body: 'reviewed' }] }) } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('not found', { status: 404 })
    })

    const h = await createDoHarness({
      PULLD_RELAY_MODE: 'multi_tenant',
      PULLD_TENANT_SIGNING_SECRET: 'mt-secret-r5',
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_OIDC_JWKS_URL: jwksUrl,
      PULLD_FALLBACK_API_KEY: 'sk-operator-r5',
      PULLD_FALLBACK_PROVIDER: 'openai',
      PULLD_FALLBACK_BASE_URL: 'https://llm-r5-mt.example.test/v1',
      PULLD_FALLBACK_ALLOWED_OWNERS: '55555',
      PULLD_FALLBACK_BUDGET_PER_HOUR: '1',
    })

    const headSha = 'a'.repeat(40)
    const unallowedJwt = await signOidc({
      sub: 'repo:stranger/app:ref:refs/heads/main',
      repository: 'stranger/app',
      repository_owner: 'stranger',
      repository_owner_id: '77777',
      actor: 'stranger',
      event_name: 'push',
      run_id: '501',
      sha: headSha,
    })
    const unallowedRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${unallowedJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r5-mt-unallowed',
        repo: { owner: 'stranger', name: 'app', headSha },
        allowedOutputs: ['comment'],
      })),
    })
    expect(unallowedRes.status).toBe(201)
    const unallowedJson = await unallowedRes.json() as { state: string, fallback?: boolean }
    expect(unallowedJson.state).toBe('queued')
    expect(unallowedJson.fallback).toBeUndefined()
    expect(mtFallbackCalls).toBe(0)

    const allowedJwt = await signOidc({
      sub: 'repo:vip-org/app:ref:refs/heads/main',
      repository: 'vip-org/app',
      repository_owner: 'vip-org',
      repository_owner_id: '55555',
      actor: 'vip-user',
      event_name: 'push',
      run_id: '502',
      sha: headSha,
    })
    const allowedFirst = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${allowedJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r5-mt-allowed-1',
        repo: { owner: 'vip-org', name: 'app', headSha },
        allowedOutputs: ['comment'],
      })),
    })
    expect(allowedFirst.status).toBe(201)
    const allowedFirstJson = await allowedFirst.json() as { fallback?: boolean }
    expect(allowedFirstJson.fallback).toBe(true)
    await h.flushWaitUntil('tenant:55555:default')
    expect(mtFallbackCalls).toBe(1)

    // Second job in the same hour exceeds PULLD_FALLBACK_BUDGET_PER_HOUR=1 -> stays queued
    const allowedSecond = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${allowedJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r5-mt-allowed-2',
        repo: { owner: 'vip-org', name: 'app', headSha },
        allowedOutputs: ['comment'],
      })),
    })
    expect(allowedSecond.status).toBe(201)
    const allowedSecondJson = await allowedSecond.json() as { state: string, fallback?: boolean }
    expect(allowedSecondJson.state).toBe('queued')
    expect(allowedSecondJson.fallback).toBeUndefined()
    expect(mtFallbackCalls).toBe(1)
  })

  it('round 6 (1): binds pull_request OIDC refs/pull/<N>/merge ref and independently verifies live PR head SHA', async () => {
    const jwksUrl = 'https://jwks-r6-pr-oidc.example.test/jwks'
    const { privateKey, publicKey } = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    )
    const publicJwk = await crypto.subtle.exportKey('jwk', publicKey)
    const kid = 'kid-r6-pr-oidc'

    const { privateKey: appPriv } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = appPriv.export({ type: 'pkcs8', format: 'pem' }).toString()

    const liveHeadSha = 'a'.repeat(40)
    const syntheticMergeSha = '9'.repeat(40)

    const signOidc = async (claims: Record<string, unknown>): Promise<string> => {
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url')
      const payload = Buffer.from(JSON.stringify({
        iss: DEFAULT_GITHUB_OIDC_ISSUER,
        aud: RELAY_ORIGIN,
        exp: Math.floor(Date.now() / 1000) + 300,
        iat: Math.floor(Date.now() / 1000) - 5,
        nbf: Math.floor(Date.now() / 1000) - 5,
        ...claims,
      })).toString('base64url')
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${header}.${payload}`))
      return `${header}.${payload}.${Buffer.from(sig).toString('base64url')}`
    }

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      if (url.toString() === jwksUrl) {
        return new Response(JSON.stringify({ keys: [{ ...publicJwk, kid, use: 'sig', alg: 'RS256' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r6_oidc_tok',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'read', pull_requests: 'read', checks: 'read' },
          repositories: [{ full_name: 'org-r6/app' }],
        }), { status: 201 })
      }
      if (url.pathname.endsWith(`/commits/${syntheticMergeSha}`)) {
        return new Response(JSON.stringify({
          sha: syntheticMergeSha,
          parents: [{ sha: 'b'.repeat(40) }, { sha: liveHeadSha }],
        }), { status: 200 })
      }
      if (url.pathname.endsWith('/pulls/110')) {
        return new Response(JSON.stringify({
          number: 110,
          state: 'open',
          head: { sha: liveHeadSha },
          base: { ref: 'main', sha: 'b'.repeat(40) },
          merge_commit_sha: syntheticMergeSha,
        }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const h = await createDoHarness({
      PULLD_RELAY_MODE: 'multi_tenant',
      PULLD_TENANT_SIGNING_SECRET: 'mt-secret-r6-1',
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_OIDC_JWKS_URL: jwksUrl,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })

    const baseClaims = {
      sub: 'repo:org-r6/app:pull_request',
      repository: 'org-r6/app',
      repository_owner: 'org-r6',
      repository_owner_id: '61001',
      actor: 'dev-r6',
      event_name: 'pull_request',
      sha: syntheticMergeSha,
      run_id: '610',
    }

    // Missing ref on pull_request event -> 403
    const missingRefJwt = await signOidc(baseClaims)
    const missingRefRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${missingRefJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r6-no-ref',
        repo: { owner: 'org-r6', name: 'app', prNumber: 110, headSha: liveHeadSha },
      })),
    })
    expect(missingRefRes.status).toBe(403)

    // Mismatched PR number vs refs/pull/110/merge -> 403
    const pr110Jwt = await signOidc({ ...baseClaims, ref: 'refs/pull/110/merge' })
    const wrongPrRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${pr110Jwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r6-wrong-pr',
        repo: { owner: 'org-r6', name: 'app', prNumber: 111, headSha: liveHeadSha },
      })),
    })
    expect(wrongPrRes.status).toBe(403)

    // Matching ref but unverified headSha (does not match live GET /pulls/110) -> 403
    const wrongHeadRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${pr110Jwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r6-wrong-head',
        repo: { owner: 'org-r6', name: 'app', prNumber: 110, headSha: 'f'.repeat(40) },
      })),
    })
    expect(wrongHeadRes.status).toBe(403)

    // Matching refs/pull/110/merge + live-verified PR headSha (different from synthetic merge sha) -> 201
    const okRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${pr110Jwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r6-ok-pr',
        repo: { owner: 'org-r6', name: 'app', prNumber: 110, headSha: liveHeadSha },
      })),
    })
    expect(okRes.status).toBe(201)
  })

  it('round 6 (2): evaluates merge_commit_sha CI during review publish and check_suite.completed reconciliation', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const webhookSecret = 'whsec-round6-merge-ci'

    const pr112Head = '1'.repeat(40)
    const pr112Merge = '2'.repeat(40)
    const pr113Head = '3'.repeat(40)
    const pr113Merge = '4'.repeat(40)
    const baseSha = 'b'.repeat(40)

    const labelPosts: Array<{ path: string, body: unknown }> = []
    let pr113CheckPatch: unknown
    let pr113Overview = ''

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined

      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r6_merge_ci',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (method === 'POST' && url.pathname === '/graphql') {
        return new Response(JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: { name: 'main', target: { oid: baseSha } },
              f7: { text: 'preset: balanced\nautoMerge: true\n', byteSize: 33, isBinary: false },
            },
          },
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/112')) {
        return new Response(JSON.stringify({
          number: 112,
          state: 'open',
          draft: false,
          base: { ref: 'main', sha: baseSha },
          head: { sha: pr112Head, repo: { full_name: 'harlan-zw/pulld' } },
          merge_commit_sha: pr112Merge,
          labels: [{ name: 'pulld:working' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/issues/112/comments')) {
        return new Response(JSON.stringify([{
          id: 11201,
          user: { login: 'pulld-app[bot]' },
          body: `<!-- pulld:overview:pr-112 -->\n<!-- pulld:reviewed-sha:${pr112Head} -->\n<!-- pulld:reviewed-base-sha:${baseSha} -->\n<!-- pulld:reviewed-base:main -->\n🟢 **Ready**`,
        }]), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/113')) {
        return new Response(JSON.stringify({
          number: 113,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: pr113Head, repo: { full_name: 'harlan-zw/pulld' } },
          merge_commit_sha: pr113Merge,
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes(`/compare/${baseSha}...${pr113Head}`)) {
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+doc' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/rules/branches/main'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/branches/main'))
        return new Response(JSON.stringify({ protection: { required_status_checks: { contexts: ['ci'] } } }), { status: 200 })

      // PR #112: head has only Pulld / Review, merge_commit_sha has passing external `ci`
      if (method === 'GET' && url.pathname.endsWith(`/commits/${pr112Head}/check-runs`)) {
        return new Response(JSON.stringify({
          total_count: 1,
          check_runs: [{ name: 'Pulld / Review', status: 'completed', conclusion: 'success' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith(`/commits/${pr112Merge}/check-runs`)) {
        return new Response(JSON.stringify({
          total_count: 1,
          check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
        }), { status: 200 })
      }
      // PR #113: head has passing `ci`, merge_commit_sha has FAILING `ci`
      if (method === 'GET' && url.pathname.endsWith(`/commits/${pr113Head}/check-runs`)) {
        return new Response(JSON.stringify({
          total_count: 1,
          check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith(`/commits/${pr113Merge}/check-runs`)) {
        return new Response(JSON.stringify({
          total_count: 1,
          check_runs: [{ name: 'ci', status: 'completed', conclusion: 'failure' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/status'))
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: 113001 }), { status: 201 })
      if (method === 'PATCH' && url.pathname.endsWith('/check-runs/113001')) {
        pr113CheckPatch = parsedBody
        return new Response(JSON.stringify({ id: 113001, status: 'completed' }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/issues/113/comments'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/issues/113/comments')) {
        pr113Overview = String((parsedBody as { body?: string })?.body ?? '')
        return new Response(JSON.stringify({ id: 113101 }), { status: 201 })
      }
      if (method === 'DELETE' && url.pathname.includes('/labels/'))
        return new Response(null, { status: 204 })
      if (method === 'POST' && url.pathname.endsWith('/labels')) {
        labelPosts.push({ path: url.pathname, body: parsedBody })
        return new Response(JSON.stringify([]), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-r6-ci',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    // 2a. check_suite.completed arrives for merge_commit_sha (NOT head.sha) -> reconciles PR #112 to pulld:ready!
    const suiteBody = JSON.stringify({
      action: 'completed',
      repository: { full_name: 'harlan-zw/pulld' },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      check_suite: { id: 1121, head_sha: pr112Merge, conclusion: 'success', pull_requests: [{ number: 112 }] },
    })
    const suiteRes = await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'check_suite',
        'x-github-delivery': 'deliv-r6-suite-112',
        'x-hub-signature-256': await signGitHubWebhookPayload(suiteBody, webhookSecret),
      },
      body: suiteBody,
    })
    expect(suiteRes.status).toBe(202)
    await h.flushWaitUntil('default')
    expect(labelPosts).toContainEqual({
      path: '/repos/harlan-zw/pulld/issues/112/labels',
      body: { labels: ['pulld:ready'] },
    })

    // 2b. PR #113 review publish catches failing CI on merge_commit_sha and withholds Ready / Check Run success
    const pr113Body = JSON.stringify({
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 113,
        draft: false,
        head: { sha: pr113Head, repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: baseSha, repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    expect((await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-r6-pr-113',
        'x-hub-signature-256': await signGitHubWebhookPayload(pr113Body, webhookSecret),
      },
      body: pr113Body,
    })).status).toBe(202)
    await h.flushWaitUntil('default')

    const job113 = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r6-pr-113')!
    await daemon.send({ _tag: 'DaemonEvent', jobId: job113.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r6-ci', backend: 'claude' } })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: job113.job.id,
      event: { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 113, event: 'APPROVE', body: 'ok', comments: [], findings: [] } },
    })
    await daemon.send({ _tag: 'DaemonEvent', jobId: job113.job.id, event: { type: 'job.completed', status: 'succeeded' } })
    await h.flushWaitUntil('default')

    // The review found nothing. The label, the check and the first line say that a check failed, until it passes.
    expect(resultOf(pr113Overview)).toMatchObject({ result: 'ready' })
    expect(pr113Overview).toContain('🟡 **No problems found, but a check failed.**')
    expect(pr113CheckPatch).toMatchObject({
      conclusion: 'action_required',
      output: expect.objectContaining({ title: 'No problems found, but a check failed.' }),
    })
  })

  it.each([false, true])('gitHub App review with an unchecked earlier blocker (%s) is never ready', async (blockedBefore) => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const webhookSecret = 'whsec-unchecked'
    const head = '5'.repeat(40)
    const merge = '6'.repeat(40)
    const baseSha = 'b'.repeat(40)
    const repo = { full_name: 'harlan-zw/pulld', default_branch: 'main' }
    const pull = { number: 114, state: 'open', draft: false, changed_files: 1, base: { ref: 'main', sha: baseSha, repo }, head: { sha: head, repo }, merge_commit_sha: merge, labels: [] }
    const earlier = renderCanonicalReviewComment({ repository: repo.full_name, prNumber: 114, headSha: '1'.repeat(40), baseRef: 'main', reviewedBaseSha: baseSha, findings: [{ summary: 'Fees are charged twice', proof: 'Two calls.', severity: 'high', confidence: 95, path: 'README.md', line: 1 }] })
    let overview = ''
    let check: unknown
    const labels: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const { pathname } = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      const path = pathname.replace('/repos/harlan-zw/pulld', '')
      if (path.endsWith('/installations/999/access_tokens'))
        return Response.json({ token: 'ghs_unchecked', expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' }, repositories: [{ full_name: repo.full_name }] }, { status: 201 })
      if ((method === 'PATCH' && path === '/issues/comments/11401') || (method === 'POST' && path === '/issues/114/comments'))
        overview = body.body
      if (method === 'PATCH' && path === '/check-runs/114001')
        check = body
      if (method === 'POST' && path === '/issues/114/labels')
        labels.push(...body.labels)
      return Response.json(({
        '/app': { id: 12345, slug: 'pulld-app' },
        '/installation': { id: 999 },
        '/graphql': { data: { repository: { defaultBranchRef: { name: 'main', target: { oid: baseSha } }, f7: { text: 'preset: balanced\n', byteSize: 17, isBinary: false } } } },
        '/pulls/114': pull,
        [`/compare/${baseSha}...${head}`]: { files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+doc' }] },
        '/rules/branches/main': [],
        '/branches/main': { protection: { required_status_checks: { contexts: ['ci'] } } },
        [`/commits/${head}/check-runs`]: { total_count: 1, check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] },
        [`/commits/${merge}/check-runs`]: { total_count: 1, check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] },
        [`/commits/${head}/status`]: { statuses: [] },
        [`/commits/${merge}/status`]: { statuses: [] },
        '/check-runs': { id: 114001 },
        '/issues/114/comments': blockedBefore && method === 'GET' ? [{ id: 11401, user: { login: 'pulld-app[bot]' }, body: overview || earlier }] : method === 'GET' ? [] : { id: 11401 },
      } as Record<string, unknown>)[path] ?? {})
    })
    const h = await createDoHarness({ PULLD_WEBHOOK_SECRET: webhookSecret, PULLD_APP_ID: '12345', PULLD_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() })
    const daemon = await h.connectDaemon({ daemonId: 'daemon-unchecked', maxConcurrency: 1, drivers: [{ kind: 'claude', id: 'claude', ready: true }] })
    const event = JSON.stringify({ action: 'opened', installation: { id: 999 }, repository: repo, sender: { login: 'harlan-zw', type: 'User' }, pull_request: pull })
    expect((await h.fetch('/webhooks/github', { method: 'POST', headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-github-delivery': 'deliv-unchecked', 'x-hub-signature-256': await signGitHubWebhookPayload(event, webhookSecret) }, body: event })).status).toBe(202)
    await h.flushWaitUntil('default')
    const job = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign')!.job
    for (const item of [
      { type: 'job.claimed', daemonId: 'daemon-unchecked', backend: 'claude' },
      { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 114, event: 'APPROVE', body: 'ok', comments: [], findings: [], worth: 3, visionFit: 'Aligned', scopeFit: 'Focused' } },
      { type: 'job.completed', status: 'succeeded' },
    ] as const)
      await daemon.send({ _tag: 'DaemonEvent', jobId: job.id, event: item })
    await h.flushWaitUntil('default')

    expect(readReviewResult(overview)?.result).toBe(blockedBefore ? 'review' : 'ready')
    expect(labels.includes('pulld:ready')).toBe(!blockedBefore)
    expect(check).toMatchObject({ conclusion: blockedBefore ? 'neutral' : 'success', output: expect.objectContaining({ title: blockedBefore ? 'Please check 1 earlier problem.' : 'No problems found.' }) })
  })

  it.each([
    ['waited and the pull request closed', { waited: 60_000, live: { state: 'closed' }, reason: 'The pull request is closed.' }],
    ['waited and has a newer commit', { waited: 60_000, live: { head: { sha: '7'.repeat(40) } }, reason: 'The pull request has changed since. Its newest commit needs its own review.' }],
    ['waited and nothing changed', { waited: 60_000, live: {}, reason: undefined }],
    ['waited and GitHub gives no answer', { waited: 60_000, live: undefined, reason: undefined }],
    ['did not wait', { waited: 0, live: { state: 'closed' }, reason: undefined }],
  ])('stops a GitHub App review that nobody needs when a machine takes it (%s)', async (_name, { waited, live, reason }) => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const webhookSecret = 'whsec-late'
    const head = '5'.repeat(40)
    const baseSha = 'b'.repeat(40)
    const repo = { full_name: 'harlan-zw/pulld', default_branch: 'main' }
    const pull = { number: 115, state: 'open', draft: false, changed_files: 1, base: { ref: 'main', sha: baseSha, repo }, head: { sha: head, repo }, labels: [] }
    let current: Record<string, unknown> | undefined = pull
    let check: unknown
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const { pathname } = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const path = pathname.replace('/repos/harlan-zw/pulld', '')
      if (path.endsWith('/installations/999/access_tokens'))
        return Response.json({ token: 'ghs_late', expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' }, repositories: [{ full_name: repo.full_name }] }, { status: 201 })
      if (path === '/pulls/115')
        return current ? Response.json(current) : Response.json({}, { status: 404 })
      if (init?.method === 'PATCH' && path === '/check-runs/115001')
        check = JSON.parse(String(init.body))
      return Response.json(({
        '/app': { id: 12345, slug: 'pulld-app' },
        '/installation': { id: 999 },
        '/graphql': { data: { repository: { defaultBranchRef: { name: 'main', target: { oid: baseSha } }, f7: { text: 'preset: balanced\n', byteSize: 17, isBinary: false } } } },
        [`/compare/${baseSha}...${head}`]: { files: [{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+a' }] },
        '/check-runs': { id: 115001 },
        '/issues/115/comments': [],
      } as Record<string, unknown>)[path] ?? {})
    })
    const h = await createDoHarness({ PULLD_WEBHOOK_SECRET: webhookSecret, PULLD_APP_ID: '12345', PULLD_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() })
    const daemon = await h.connectDaemon({ daemonId: 'daemon-late', maxConcurrency: 1, drivers: [{ kind: 'claude', id: 'claude', ready: true }] })
    const event = JSON.stringify({ action: 'opened', installation: { id: 999 }, repository: repo, sender: { login: 'harlan-zw', type: 'User' }, pull_request: pull })
    await h.fetch('/webhooks/github', { method: 'POST', headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-github-delivery': 'deliv-late', 'x-hub-signature-256': await signGitHubWebhookPayload(event, webhookSecret) }, body: event })
    await h.flushWaitUntil('default')
    const job = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign')!.job
    expect(job.metadata?.queuedAt).toEqual(expect.any(Number))

    h.getDo('default').db.prepare('UPDATE jobs SET created_at = created_at - ? WHERE id = ?').run(waited, job.id)
    current = live && { ...pull, ...live }
    await daemon.send({ _tag: 'DaemonEvent', jobId: job.id, event: { type: 'job.claimed', daemonId: 'daemon-late', backend: 'claude' } })
    await h.flushWaitUntil('default')

    expect(daemon.frames().filter(f => f._tag === 'JobCancel')).toEqual(reason ? [{ _tag: 'JobCancel', jobId: job.id, reason }] : [])
    if (reason)
      expect(check).toMatchObject({ conclusion: 'cancelled' })
  })

  it('round 6 (3): enforces tenant rate limits and fallback budgets across all pools via owner-scoped quota DO', async () => {
    const jwksUrl = 'https://jwks-r6-quota.example.test/jwks'
    const { privateKey, publicKey } = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    )
    const publicJwk = await crypto.subtle.exportKey('jwk', publicKey)
    const kid = 'kid-r6-quota'

    const signOidc = async (claims: Record<string, unknown>): Promise<string> => {
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url')
      const payload = Buffer.from(JSON.stringify({
        iss: DEFAULT_GITHUB_OIDC_ISSUER,
        aud: RELAY_ORIGIN,
        exp: Math.floor(Date.now() / 1000) + 300,
        iat: Math.floor(Date.now() / 1000) - 5,
        nbf: Math.floor(Date.now() / 1000) - 5,
        ...claims,
      })).toString('base64url')
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${header}.${payload}`))
      return `${header}.${payload}.${Buffer.from(sig).toString('base64url')}`
    }

    let llmCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === jwksUrl) {
        return new Response(JSON.stringify({ keys: [{ ...publicJwk, kid, use: 'sig', alg: 'RS256' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.startsWith('https://llm-r6-quota.example.test/')) {
        llmCalls += 1
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ summary: 'ok', proposals: [{ type: 'comment', number: 1, body: 'hi' }] }) } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('not found', { status: 404 })
    })

    const h = await createDoHarness({
      PULLD_RELAY_MODE: 'multi_tenant',
      PULLD_TENANT_SIGNING_SECRET: 'mt-secret-r6-quota',
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_OIDC_JWKS_URL: jwksUrl,
      PULLD_TENANT_RATE_LIMIT_PER_MIN: '2',
      PULLD_FALLBACK_API_KEY: 'sk-operator-r6',
      PULLD_FALLBACK_PROVIDER: 'openai',
      PULLD_FALLBACK_BASE_URL: 'https://llm-r6-quota.example.test/v1',
      PULLD_FALLBACK_ALLOWED_OWNERS: '88888',
      PULLD_FALLBACK_BUDGET_PER_HOUR: '1',
    })

    // External callers cannot invoke /internal/quota directly
    const externalQuota = await h.fetch('/internal/quota', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bucket: 'tenant:88888', limit: 1, windowMs: 60_000 }),
    })
    expect(externalQuota.status).toBe(404)

    const headSha = 'a'.repeat(40)
    const jwt = await signOidc({
      sub: 'repo:quota-org/app:ref:refs/heads/main',
      repository: 'quota-org/app',
      repository_owner: 'quota-org',
      repository_owner_id: '88888',
      actor: 'quota-user',
      event_name: 'push',
      run_id: '620',
      sha: headSha,
    })

    // Request 1 on pool-a consumes 1/2 rate limit and 1/1 fallback budget
    const res1 = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${jwt}`, 'x-pulld-pool': 'pool-a', 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r6-quota-1',
        repo: { owner: 'quota-org', name: 'app', headSha },
        allowedOutputs: ['comment'],
      })),
    })
    expect(res1.status).toBe(201)
    expect((await res1.json() as { fallback?: boolean }).fallback).toBe(true)
    await h.flushWaitUntil('tenant:88888:pool-a')
    expect(llmCalls).toBe(1)

    // Request 2 rotates to pool-b: rate limit 2/2 succeeds, but cross-pool fallback budget (1/1) is already exhausted!
    const res2 = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${jwt}`, 'x-pulld-pool': 'pool-b', 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r6-quota-2',
        repo: { owner: 'quota-org', name: 'app', headSha },
        allowedOutputs: ['comment'],
      })),
    })
    expect(res2.status).toBe(201)
    const json2 = await res2.json() as { state: string, fallback?: boolean }
    expect(json2.state).toBe('queued')
    expect(json2.fallback).toBeUndefined()
    expect(llmCalls).toBe(1)

    // Request 3 rotates to pool-c: cross-pool rate limit (2/2) blocks with 429!
    const res3 = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${jwt}`, 'x-pulld-pool': 'pool-c', 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r6-quota-3',
        repo: { owner: 'quota-org', name: 'app', headSha },
        allowedOutputs: ['comment'],
      })),
    })
    expect(res3.status).toBe(429)
  })

  it('round 6 (4): resolves .github and dotdot-in-name ancestor .pulld.yaml paths and marks partial GraphQL read errors incomplete', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const webhookSecret = 'whsec-round6-policy'
    const baseSha = 'b'.repeat(40)
    const pr114Head = '5'.repeat(40)
    const pr115Head = '6'.repeat(40)

    const graphqlVarSets: Array<Record<string, string>> = []
    let pr115Overview = ''
    let pr115CheckPatch: unknown

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined

      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r6_pol',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/114')) {
        return new Response(JSON.stringify({
          number: 114,
          state: 'open',
          draft: false,
          changed_files: 2,
          base: { ref: 'main', sha: baseSha },
          head: { sha: pr114Head, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes(`/compare/${baseSha}...${pr114Head}`)) {
        return new Response(JSON.stringify({
          files: [
            { filename: '.github/workflows/ci.yml', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+# ci' },
            { filename: 'packages/v1..v2/index.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+export const v = 2' },
          ],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/115')) {
        return new Response(JSON.stringify({
          number: 115,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: pr115Head, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes(`/compare/${baseSha}...${pr115Head}`)) {
        return new Response(JSON.stringify({
          files: [{ filename: 'docs/guide.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+hi' }],
        }), { status: 200 })
      }
      if (method === 'POST' && url.pathname === '/graphql') {
        const vars = (parsedBody as { variables?: Record<string, string> })?.variables ?? {}
        graphqlVarSets.push(vars)
        const values = Object.values(vars)
        if (values.some(v => v.endsWith(':docs/.pulld.yaml'))) {
          // Simulate non-404 partial GraphQL error reading nested policy for PR #115
          return new Response(JSON.stringify({
            data: {
              repository: {
                defaultBranchRef: { name: 'main', target: { oid: baseSha } },
                f7: { text: 'preset: balanced\nautoMerge: true\n', byteSize: 33, isBinary: false },
              },
            },
            errors: [{ message: 'Temporary read timeout on docs/.pulld.yaml' }],
          }), { status: 200 })
        }
        // For PR #114: find the alias for .github/workflows/.pulld.yaml and disable autoMerge there
        const repoData: Record<string, unknown> = {
          defaultBranchRef: { name: 'main', target: { oid: baseSha } },
          f7: { text: 'preset: balanced\nautoMerge: true\n', byteSize: 33, isBinary: false },
        }
        for (const [k, v] of Object.entries(vars)) {
          if (k.startsWith('e') && v.endsWith(':.github/workflows/.pulld.yaml')) {
            repoData[`f${k.slice(1)}`] = { text: 'autoMerge: false\n', byteSize: 17, isBinary: false }
          }
        }
        return new Response(JSON.stringify({ data: { repository: repoData } }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/rules/branches/main'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/branches/main'))
        return new Response(JSON.stringify({ protection: { required_status_checks: { contexts: ['ci'] } } }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ total_count: 1, check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/status'))
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: 115001 }), { status: 201 })
      if (method === 'PATCH' && url.pathname.endsWith('/check-runs/115001')) {
        pr115CheckPatch = parsedBody
        return new Response(JSON.stringify({ id: 115001, status: 'completed' }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/comments'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/issues/115/comments')) {
        pr115Overview = String((parsedBody as { body?: string })?.body ?? '')
        return new Response(JSON.stringify({ id: 115101 }), { status: 201 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-r6-pol',
      maxConcurrency: 4,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    const pr114Body = JSON.stringify({
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 114,
        draft: false,
        head: { sha: pr114Head, repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: baseSha, repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    expect((await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-r6-pr-114',
        'x-hub-signature-256': await signGitHubWebhookPayload(pr114Body, webhookSecret),
      },
      body: pr114Body,
    })).status).toBe(202)
    await h.flushWaitUntil('default')

    const queried114 = Object.values(graphqlVarSets[0] ?? {})
    expect(queried114).toContain(`${baseSha}:.github/.pulld.yaml`)
    expect(queried114).toContain(`${baseSha}:.github/workflows/.pulld.yaml`)
    expect(queried114).toContain(`${baseSha}:packages/.pulld.yaml`)
    expect(queried114).toContain(`${baseSha}:packages/v1..v2/.pulld.yaml`)
    const job114 = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r6-pr-114')!
    expect(job114.job.allowedOutputs).not.toContain('enable_auto_merge')

    const pr115Body = JSON.stringify({
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 115,
        draft: false,
        head: { sha: pr115Head, repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: baseSha, repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    expect((await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-r6-pr-115',
        'x-hub-signature-256': await signGitHubWebhookPayload(pr115Body, webhookSecret),
      },
      body: pr115Body,
    })).status).toBe(202)
    await h.flushWaitUntil('default')

    const job115 = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r6-pr-115')!
    expect(job115.job.allowedOutputs).not.toContain('enable_auto_merge')
    await daemon.send({ _tag: 'DaemonEvent', jobId: job115.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r6-pol', backend: 'claude' } })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: job115.job.id,
      event: { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 115, event: 'APPROVE', body: 'ok', comments: [], findings: [] } },
    })
    await daemon.send({ _tag: 'DaemonEvent', jobId: job115.job.id, event: { type: 'job.completed', status: 'succeeded' } })
    await h.flushWaitUntil('default')

    expect(resultOf(pr115Overview).result).not.toBe('ready')
    expect(pr115Overview).toContain('Some settings in `.pulld.yaml` could not be read.')
    expect(resultOf(pr115Overview).green).toBe(false)
    expect(pr115CheckPatch).toMatchObject({
      conclusion: 'action_required',
      output: expect.objectContaining({ title: 'Please read the rest yourself. No problems found in the part reviewed.' }),
    })
  })

  it('round 6 (5): rejects off-target proposal.prNumber before scoring, verdict, or auto-merge', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const webhookSecret = 'whsec-round6-prnum'
    const baseSha = 'b'.repeat(40)
    const pr116Head = '7'.repeat(40)
    const pr117Head = '8'.repeat(40)

    const checkPatches: Record<string, unknown> = {}
    const commentPaths: string[] = []
    let nextCheckId = 116001

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined

      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r6_prnum',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (method === 'POST' && url.pathname === '/graphql') {
        return new Response(JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: { name: 'main', target: { oid: baseSha } },
              f7: { text: 'preset: balanced\nautoMerge: true\n', byteSize: 33, isBinary: false },
            },
          },
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/116')) {
        return new Response(JSON.stringify({
          number: 116,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: pr116Head, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/117')) {
        return new Response(JSON.stringify({
          number: 117,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: pr117Head, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes('/compare/')) {
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+doc' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/rules/branches/main'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/branches/main'))
        return new Response(JSON.stringify({ protection: { required_status_checks: { contexts: ['ci'] } } }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ total_count: 1, check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/status'))
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: nextCheckId++ }), { status: 201 })
      if (method === 'PATCH' && url.pathname.includes('/check-runs/')) {
        checkPatches[url.pathname.split('/').pop() ?? ''] = parsedBody
        return new Response(JSON.stringify({ status: 'completed' }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/comments'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/comments')) {
        commentPaths.push(url.pathname)
        return new Response(JSON.stringify({ id: 116101 }), { status: 201 })
      }
      if (method === 'GET' && url.pathname.endsWith('/reviews'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/reviews'))
        return new Response(JSON.stringify({ id: 116102 }), { status: 200 })
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-r6-prnum',
      maxConcurrency: 4,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    // Case A (PR #116): only off-target PR #999 proposals -> rejected before scoring -> Review incomplete (failure)
    const pr116Body = JSON.stringify({
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 116,
        draft: false,
        head: { sha: pr116Head, repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: baseSha, repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    expect((await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-r6-pr-116',
        'x-hub-signature-256': await signGitHubWebhookPayload(pr116Body, webhookSecret),
      },
      body: pr116Body,
    })).status).toBe(202)
    await h.flushWaitUntil('default')

    const job116 = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r6-pr-116')!
    const check116Id = String(job116.job.metadata?.checkRunId)
    await daemon.send({ _tag: 'DaemonEvent', jobId: job116.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r6-prnum', backend: 'claude' } })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: job116.job.id,
      event: {
        type: 'job.proposal',
        round: 1,
        proposal: {
          type: 'post_review',
          prNumber: 999,
          event: 'REQUEST_CHANGES',
          body: 'Wrong PR blocking review',
          comments: [],
          findings: [{ id: 'f-999', severity: 'high', title: 'Off-target bug', confidence: 99, path: 'README.md', line: 1 }],
        },
      },
    })
    await daemon.send({ _tag: 'DaemonEvent', jobId: job116.job.id, event: { type: 'job.completed', status: 'succeeded' } })
    await h.flushWaitUntil('default')

    expect(commentPaths.some(p => p.includes('/999/'))).toBe(false)
    expect(checkPatches[check116Id]).toMatchObject({
      conclusion: 'failure',
      output: expect.objectContaining({ title: '🔴 Review incomplete' }),
    })

    // Case B (PR #117): valid clean PR #117 review + poisoned off-target PR #999 blocking review -> PR #117 succeeds cleanly!
    const pr117Body = JSON.stringify({
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 117,
        draft: false,
        head: { sha: pr117Head, repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: baseSha, repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    expect((await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-r6-pr-117',
        'x-hub-signature-256': await signGitHubWebhookPayload(pr117Body, webhookSecret),
      },
      body: pr117Body,
    })).status).toBe(202)
    await h.flushWaitUntil('default')

    const job117 = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r6-pr-117')!
    const check117Id = String(job117.job.metadata?.checkRunId)
    await daemon.send({ _tag: 'DaemonEvent', jobId: job117.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r6-prnum', backend: 'claude' } })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: job117.job.id,
      event: {
        type: 'job.proposal',
        round: 1,
        proposal: { type: 'post_review', prNumber: 117, event: 'COMMENT', body: 'Looks good.', comments: [], findings: [] },
      },
    })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: job117.job.id,
      event: {
        type: 'job.proposal',
        round: 1,
        proposal: {
          type: 'post_review',
          prNumber: 999,
          event: 'REQUEST_CHANGES',
          body: 'Poisoned off-target review',
          comments: [],
          findings: [{ id: 'f-999-b', severity: 'high', title: 'Poisoned finding', confidence: 99, path: 'README.md', line: 1 }],
        },
      },
    })
    await daemon.send({ _tag: 'DaemonEvent', jobId: job117.job.id, event: { type: 'job.completed', status: 'succeeded' } })
    await h.flushWaitUntil('default')

    expect(commentPaths.some(p => p.endsWith('/issues/117/comments'))).toBe(true)
    expect(commentPaths.some(p => p.includes('/999/'))).toBe(false)
    expect(checkPatches[check117Id]).toMatchObject({
      conclusion: 'success',
      output: expect.objectContaining({ title: 'No problems found.' }),
    })
  })

  it('round 7 (1): preserves standalone single-tenant OIDC PR submissions without GitHub App credentials', async () => {
    const jwksUrl = 'https://jwks-r7-standalone.example.test/jwks'
    const { privateKey, publicKey } = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    )
    const publicJwk = await crypto.subtle.exportKey('jwk', publicKey)
    const kid = 'kid-r7-standalone'

    const signOidc = async (claims: Record<string, unknown>): Promise<string> => {
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url')
      const payload = Buffer.from(JSON.stringify({
        iss: DEFAULT_GITHUB_OIDC_ISSUER,
        aud: RELAY_ORIGIN,
        exp: Math.floor(Date.now() / 1000) + 300,
        iat: Math.floor(Date.now() / 1000) - 5,
        nbf: Math.floor(Date.now() / 1000) - 5,
        ...claims,
      })).toString('base64url')
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${header}.${payload}`))
      return `${header}.${payload}.${Buffer.from(sig).toString('base64url')}`
    }

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === jwksUrl) {
        return new Response(JSON.stringify({ keys: [{ ...publicJwk, kid, use: 'sig', alg: 'RS256' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith(`/commits/${'9'.repeat(40)}`)) {
        return new Response(JSON.stringify({
          sha: '9'.repeat(40),
          parents: [{ sha: 'b'.repeat(40) }, { sha: 'a'.repeat(40) }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('not found', { status: 404 })
    })

    // Single-tenant standalone OIDC relay: NO PULLD_APP_ID / PULLD_APP_PRIVATE_KEY configured!
    const h = await createDoHarness({
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_OIDC_ALLOWED_REPOS: 'harlan-zw/pulld',
      PULLD_OIDC_ALLOWED_WORKFLOW_REFS: 'harlan-zw/pulld/.github/workflows/review.yml@',
      PULLD_OIDC_JWKS_URL: jwksUrl,
    })

    const pr120Jwt = await signOidc({
      sub: 'repo:harlan-zw/pulld:pull_request',
      repository: 'harlan-zw/pulld',
      repository_owner: 'harlan-zw',
      actor: 'harlan-zw',
      job_workflow_ref: 'harlan-zw/pulld/.github/workflows/review.yml@refs/heads/main',
      event_name: 'pull_request',
      ref: 'refs/pull/120/merge',
      sha: '9'.repeat(40), // synthetic merge commit SHA != PR headSha
      run_id: '710',
    })

    // Matching PR number #120 succeeds without GitHub App credentials
    const okRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${pr120Jwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r7-standalone-ok',
        repo: { owner: 'harlan-zw', name: 'pulld', prNumber: 120, headSha: 'a'.repeat(40) },
      })),
    })
    expect(okRes.status).toBe(201)

    // Mismatched PR number #121 is still rejected (403)
    const badPrRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${pr120Jwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r7-standalone-bad-pr',
        repo: { owner: 'harlan-zw', name: 'pulld', prNumber: 121, headSha: 'a'.repeat(40) },
      })),
    })
    expect(badPrRes.status).toBe(403)
  })

  it('round 7 (2): prevents fallback from overwriting a daemon assignment claimed during async quota check', async () => {
    const jwksUrl = 'https://jwks-r7-race.example.test/jwks'
    const { privateKey, publicKey } = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    )
    const publicJwk = await crypto.subtle.exportKey('jwk', publicKey)
    const kid = 'kid-r7-race'

    const signOidc = async (claims: Record<string, unknown>): Promise<string> => {
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url')
      const payload = Buffer.from(JSON.stringify({
        iss: DEFAULT_GITHUB_OIDC_ISSUER,
        aud: RELAY_ORIGIN,
        exp: Math.floor(Date.now() / 1000) + 300,
        iat: Math.floor(Date.now() / 1000) - 5,
        nbf: Math.floor(Date.now() / 1000) - 5,
        ...claims,
      })).toString('base64url')
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${header}.${payload}`))
      return `${header}.${payload}.${Buffer.from(sig).toString('base64url')}`
    }

    let llmCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === jwksUrl) {
        return new Response(JSON.stringify({ keys: [{ ...publicJwk, kid, use: 'sig', alg: 'RS256' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.startsWith('https://llm-r7-race.example.test/')) {
        llmCalls += 1
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ summary: 'fallback', proposals: [] }) } }],
        }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const h = await createDoHarness({
      PULLD_RELAY_MODE: 'multi_tenant',
      PULLD_TENANT_SIGNING_SECRET: 'mt-secret-r7-race',
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_OIDC_JWKS_URL: jwksUrl,
      PULLD_FALLBACK_API_KEY: 'sk-r7-race',
      PULLD_FALLBACK_PROVIDER: 'openai',
      PULLD_FALLBACK_BASE_URL: 'https://llm-r7-race.example.test/v1',
      PULLD_FALLBACK_ALLOWED_OWNERS: '72001',
    })

    // Intercept the quota DO call for `fallback:72001` so a daemon connects & claims the job mid-await!
    const origGetByName = (h.env.BRIDGE_RELAY as { getByName: (name: string) => { fetch: (req: Request) => Promise<Response> } }).getByName
    const daemonToken = await signTenantDaemonToken({
      ownerId: '72001',
      ownerLogin: 'race-org',
      pool: 'default',
      iat: Math.floor(Date.now() / 1000) - 5,
    }, 'mt-secret-r7-race')

    let daemonConnectedDuringQuota = false
    ;(h.env.BRIDGE_RELAY as { getByName: (name: string) => { fetch: (req: Request) => Promise<Response> } }).getByName = (name: string) => {
      const stub = origGetByName(name)
      if (name !== 'quota:72001')
        return stub
      return {
        async fetch(req: Request): Promise<Response> {
          const cloned = req.clone()
          const body = await cloned.json() as { bucket?: string }
          const resp = await stub.fetch(req)
          if (body.bucket === 'fallback:72001' && !daemonConnectedDuringQuota) {
            daemonConnectedDuringQuota = true
            await h.connectDaemon({
              daemonId: 'daemon-r7-winner',
              token: daemonToken,
              ownerId: '72001',
              maxConcurrency: 2,
              drivers: [{ kind: 'claude', id: 'claude', ready: true }],
            })
          }
          return resp
        },
      }
    }

    const headSha = 'a'.repeat(40)
    const jwt = await signOidc({
      sub: 'repo:race-org/app:ref:refs/heads/main',
      repository: 'race-org/app',
      repository_owner: 'race-org',
      repository_owner_id: '72001',
      actor: 'dev-race',
      event_name: 'push',
      sha: headSha,
      run_id: '720',
    })

    const res = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${jwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r7-race-1',
        repo: { owner: 'race-org', name: 'app', headSha },
        allowedOutputs: ['comment'],
      })),
    })
    expect(res.status).toBe(201)
    const json = await res.json() as { state: string, fallback?: boolean }
    expect(daemonConnectedDuringQuota).toBe(true)
    expect(json.fallback).toBeUndefined()
    expect(json.state).toBe('running')

    const row = h.getDo('tenant:72001:default').db.prepare('SELECT state, daemon_id FROM jobs WHERE id = ?').get('job-r7-race-1') as { state: string, daemon_id: string }
    expect(row).toEqual({ state: 'running', daemon_id: 'daemon-r7-winner' })
    expect(llmCalls).toBe(0)
  })

  it('round 7 (3): verifies pull_request OIDC synthetic merge commit parents[1].sha matches submitted headSha', async () => {
    const jwksUrl = 'https://jwks-r7-mergeparent.example.test/jwks'
    const { privateKey, publicKey } = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    )
    const publicJwk = await crypto.subtle.exportKey('jwk', publicKey)
    const kid = 'kid-r7-mergeparent'

    const { privateKey: appPriv } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = appPriv.export({ type: 'pkcs8', format: 'pem' }).toString()

    const baseSha = '1'.repeat(40)
    const testedHeadSha = '2'.repeat(40)
    const newerMovedHeadSha = '3'.repeat(40)
    const syntheticMergeSha = '9'.repeat(40)

    const signOidc = async (claims: Record<string, unknown>): Promise<string> => {
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url')
      const payload = Buffer.from(JSON.stringify({
        iss: DEFAULT_GITHUB_OIDC_ISSUER,
        aud: RELAY_ORIGIN,
        exp: Math.floor(Date.now() / 1000) + 300,
        iat: Math.floor(Date.now() / 1000) - 5,
        nbf: Math.floor(Date.now() / 1000) - 5,
        ...claims,
      })).toString('base64url')
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${header}.${payload}`))
      return `${header}.${payload}.${Buffer.from(sig).toString('base64url')}`
    }

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      if (url.toString() === jwksUrl) {
        return new Response(JSON.stringify({ keys: [{ ...publicJwk, kid, use: 'sig', alg: 'RS256' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r7_parent',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'read', pull_requests: 'read', checks: 'read' },
          repositories: [{ full_name: 'org-r7/app' }],
        }), { status: 201 })
      }
      if (url.pathname.endsWith(`/commits/${syntheticMergeSha}`)) {
        return new Response(JSON.stringify({
          sha: syntheticMergeSha,
          parents: [{ sha: baseSha }, { sha: testedHeadSha }],
        }), { status: 200 })
      }
      // Live PR moved to newerMovedHeadSha, proving verification uses parents[1].sha of the synthetic merge commit!
      if (url.pathname.endsWith('/pulls/122')) {
        return new Response(JSON.stringify({
          number: 122,
          state: 'open',
          head: { sha: newerMovedHeadSha },
          base: { ref: 'main', sha: baseSha },
        }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const h = await createDoHarness({
      PULLD_RELAY_MODE: 'multi_tenant',
      PULLD_TENANT_SIGNING_SECRET: 'mt-secret-r7-parent',
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_OIDC_JWKS_URL: jwksUrl,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })

    const jwt = await signOidc({
      sub: 'repo:org-r7/app:pull_request',
      repository: 'org-r7/app',
      repository_owner: 'org-r7',
      repository_owner_id: '73001',
      actor: 'dev-r7',
      event_name: 'pull_request',
      ref: 'refs/pull/122/merge',
      sha: syntheticMergeSha,
      run_id: '730',
    })

    // Matches parents[1].sha (testedHeadSha) -> 201
    const okRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${jwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r7-parent-ok',
        repo: { owner: 'org-r7', name: 'app', prNumber: 122, headSha: testedHeadSha },
      })),
    })
    expect(okRes.status).toBe(201)

    // Does NOT match parents[1].sha (even if it matches live moved PR head!) -> 403
    const mismatchRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${jwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r7-parent-mismatch',
        repo: { owner: 'org-r7', name: 'app', prNumber: 122, headSha: newerMovedHeadSha },
      })),
    })
    expect(mismatchRes.status).toBe(403)
  })

  it('round 7 (4 & 6): uses blocking action_required conclusion when security/diff gates block and exempts ONLY exact checkRunId in preflight CI', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const webhookSecret = 'whsec-round7-preflight'
    const baseSha = 'b'.repeat(40)
    const pr125Head = '5'.repeat(40)
    const pr126Head = '6'.repeat(40)

    const checkPatches: Record<string, unknown> = {}
    let nextCheckId = 125001

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined

      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r7_preflight',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (method === 'POST' && url.pathname === '/graphql') {
        return new Response(JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: { name: 'main', target: { oid: baseSha } },
              f7: { text: 'preset: balanced\nautoMerge: true\n', byteSize: 33, isBinary: false },
            },
          },
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/125')) {
        return new Response(JSON.stringify({
          number: 125,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: pr125Head, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/126')) {
        return new Response(JSON.stringify({
          number: 126,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: pr126Head, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes('/compare/')) {
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+doc' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/rules/branches/main')) {
        return new Response(JSON.stringify([{
          type: 'required_status_checks',
          parameters: {
            required_status_checks: [
              { context: 'ci' },
              { context: 'pulld / review', integration_id: 12345 },
            ],
          },
        }]), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/branches/main'))
        return new Response(JSON.stringify({ protection: { required_status_checks: { checks: [] } } }), { status: 200 })

      // PR #125: our OWN in-progress checkRunId (125001, app 12345) is exempted -> preflight CI passes!
      if (method === 'GET' && url.pathname.endsWith(`/commits/${pr125Head}/check-runs`)) {
        return new Response(JSON.stringify({
          total_count: 2,
          check_runs: [
            { id: 125001, name: 'pulld / review', status: 'in_progress', conclusion: null, app: { id: 12345 } },
            { id: 125099, name: 'ci', status: 'completed', conclusion: 'success', app: { id: 15368 } },
          ],
        }), { status: 200 })
      }
      // PR #126: our own checkRunId is 125002, PLUS ANOTHER app's failing check also named 'pulld / review' (id 999999, app 77777)!
      // Must NOT be exempted by name -> preflight CI detects failure -> action_required!
      if (method === 'GET' && url.pathname.endsWith(`/commits/${pr126Head}/check-runs`)) {
        return new Response(JSON.stringify({
          total_count: 3,
          check_runs: [
            { id: 125002, name: 'pulld / review', status: 'in_progress', conclusion: null, app: { id: 12345 } },
            { id: 999999, name: 'pulld / review', status: 'completed', conclusion: 'failure', app: { id: 77777 } },
            { id: 126099, name: 'ci', status: 'completed', conclusion: 'success', app: { id: 15368 } },
          ],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/status'))
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: nextCheckId++ }), { status: 201 })
      if (method === 'PATCH' && url.pathname.includes('/check-runs/')) {
        checkPatches[url.pathname.split('/').pop() ?? ''] = parsedBody
        return new Response(JSON.stringify({ status: 'completed' }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/comments'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/comments'))
        return new Response(JSON.stringify({ id: 125101 }), { status: 201 })
      if (method === 'GET' && url.pathname.endsWith('/reviews'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/reviews'))
        return new Response(JSON.stringify({ id: 125102 }), { status: 200 })
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-r7-pre',
      maxConcurrency: 4,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    for (const [prNum, head, delivery] of [[125, pr125Head, 'deliv-r7-125'], [126, pr126Head, 'deliv-r7-126']] as const) {
      const body = JSON.stringify({
        action: 'opened',
        installation: { id: 999 },
        repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
        sender: { login: 'harlan-zw', type: 'User' },
        pull_request: {
          number: prNum,
          draft: false,
          head: { sha: head, repo: { full_name: 'harlan-zw/pulld' } },
          base: { ref: 'main', sha: baseSha, repo: { full_name: 'harlan-zw/pulld' } },
        },
      })
      expect((await h.fetch('/webhooks/github', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-github-delivery': delivery,
          'x-hub-signature-256': await signGitHubWebhookPayload(body, webhookSecret),
        },
        body,
      })).status).toBe(202)
      await h.flushWaitUntil('default')
      const job = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === delivery)!
      await daemon.send({ _tag: 'DaemonEvent', jobId: job.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r7-pre', backend: 'claude' } })
      await daemon.send({
        _tag: 'DaemonEvent',
        jobId: job.job.id,
        event: { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: prNum, event: 'COMMENT', body: 'ok', comments: [], findings: [] } },
      })
      await daemon.send({ _tag: 'DaemonEvent', jobId: job.job.id, event: { type: 'job.completed', status: 'succeeded' } })
      await h.flushWaitUntil('default')
    }

    expect(checkPatches['125001']).toMatchObject({
      conclusion: 'success',
      output: expect.objectContaining({ title: 'No problems found.' }),
    })
    expect(checkPatches['125002']).toMatchObject({
      conclusion: 'action_required',
      output: expect.objectContaining({ title: 'No problems found, but a check failed.' }),
    })
  })

  it('round 7 (5): preserves absolute job_deadline_at across claim retries and fails expired queued and running jobs in alarm()', async () => {
    vi.useFakeTimers()
    const t0 = 1_800_000_000_000
    vi.setSystemTime(t0)
    try {
      const h = await createDoHarness()
      const doEntry = h.getDo('default')

      // Connect a daemon that will NOT claim jobs (simulating a zombie socket)
      await h.connectDaemon({
        daemonId: 'daemon-r7-zombie',
        maxConcurrency: 2,
        drivers: [{ kind: 'claude', id: 'claude', ready: true }],
      })

      const createRes = await h.fetch('/v1/jobs', {
        method: 'POST',
        headers: { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
        body: JSON.stringify(makeJobSpec({
          id: 'job-r7-deadline',
          limits: { timeoutSec: 60 },
        })),
      })
      expect(createRes.status).toBe(201)

      const initialRow = doEntry.db
        .prepare('SELECT state, job_deadline_at FROM jobs WHERE id = ?')
        .get('job-r7-deadline') as { state: string, job_deadline_at: number }
      expect(initialRow.state).toBe('running')
      const expectedAbsoluteDeadline = t0 + (60 * 1000) + 60_000
      expect(initialRow.job_deadline_at).toBe(expectedAbsoluteDeadline)

      // Advance past claim_deadline_at (30s): alarm() requeues the job WITHOUT clearing or extending job_deadline_at!
      vi.setSystemTime(t0 + 35_000)
      await doEntry.relay.alarm()

      const requeuedRow = doEntry.db
        .prepare('SELECT state, claim_deadline_at, job_deadline_at FROM jobs WHERE id = ?')
        .get('job-r7-deadline') as { state: string, claim_deadline_at: number | null, job_deadline_at: number }
      expect(requeuedRow.state).toBe('queued')
      expect(requeuedRow.claim_deadline_at).toBeNull()
      expect(requeuedRow.job_deadline_at).toBe(expectedAbsoluteDeadline)

      // Advance past the original absolute job_deadline_at while the job is STILL queued -> alarm() fails it!
      vi.setSystemTime(expectedAbsoluteDeadline + 1)
      await doEntry.relay.alarm()

      const expiredRow = doEntry.db
        .prepare('SELECT state, job_deadline_at FROM jobs WHERE id = ?')
        .get('job-r7-deadline') as { state: string, job_deadline_at: number | null }
      expect(expiredRow.state).toBe('failed')
      expect(expiredRow.job_deadline_at).toBeNull()
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('round 8 (1): verifies pull_request OIDC merge commit second parent via public API in standalone mode', async () => {
    const jwksUrl = 'https://jwks-r8-public-parent.example.test/jwks'
    const { privateKey, publicKey } = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    )
    const publicJwk = await crypto.subtle.exportKey('jwk', publicKey)
    const kid = 'kid-r8-public-parent'

    const baseSha = '1'.repeat(40)
    const realPrHeadSha = '2'.repeat(40)
    const forgedHeadSha = '3'.repeat(40)
    const publicMergeSha = '8'.repeat(40)
    const privateMergeSha = '9'.repeat(40)
    let publicFailure: 'timeout' | 'oversize' | 'rate-limit' | 'not-found' | undefined
    let privateStatus = 404

    const signOidc = async (claims: Record<string, unknown>): Promise<string> => {
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url')
      const payload = Buffer.from(JSON.stringify({
        iss: DEFAULT_GITHUB_OIDC_ISSUER,
        aud: RELAY_ORIGIN,
        exp: Math.floor(Date.now() / 1000) + 300,
        iat: Math.floor(Date.now() / 1000) - 5,
        nbf: Math.floor(Date.now() / 1000) - 5,
        ...claims,
      })).toString('base64url')
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${header}.${payload}`))
      return `${header}.${payload}.${Buffer.from(sig).toString('base64url')}`
    }

    let fallbackAvailable = false
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      if (url.toString() === jwksUrl) {
        return new Response(JSON.stringify({ keys: [{ ...publicJwk, kid, use: 'sig', alg: 'RS256' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (fallbackAvailable && url.pathname.endsWith(`/git/commits/${publicMergeSha}`))
        return Response.json({ sha: publicMergeSha, parents: [{ sha: baseSha }, { sha: realPrHeadSha }] })
      if (url.pathname.endsWith(`/commits/${publicMergeSha}`)) {
        if (publicFailure === 'not-found')
          return new Response(null, { status: 404 })
        if (publicFailure === 'timeout')
          throw new DOMException('GitHub timed out', 'TimeoutError')
        if (publicFailure === 'oversize') {
          return Response.json({
            sha: publicMergeSha,
            parents: [{ sha: baseSha }, { sha: realPrHeadSha }],
            diff: 'a'.repeat(8 * 1024 * 1024),
          })
        }
        if (publicFailure === 'rate-limit')
          return new Response(null, { status: 403, headers: { 'retry-after': '90' } })
        return new Response(JSON.stringify({
          sha: publicMergeSha,
          parents: [{ sha: baseSha }, { sha: realPrHeadSha }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.pathname.endsWith(`/commits/${privateMergeSha}`))
        return new Response(null, { status: privateStatus })
      return new Response('not found', { status: 404 })
    })

    // Standalone single-tenant relay with NO GitHub App credentials
    const h = await createDoHarness({
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_OIDC_ALLOWED_REPOS: 'harlan-zw/pulld',
      PULLD_OIDC_JWKS_URL: jwksUrl,
    })

    const publicJwt = await signOidc({
      sub: 'repo:harlan-zw/pulld:pull_request',
      repository: 'harlan-zw/pulld',
      repository_owner: 'harlan-zw',
      actor: 'harlan-zw',
      event_name: 'pull_request',
      ref: 'refs/pull/128/merge',
      sha: publicMergeSha,
      run_id: '810',
    })

    // Forged headSha rejected (403) because public commit parents[1].sha !== forgedHeadSha!
    const forgedRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${publicJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r8-forged-head',
        repo: { owner: 'harlan-zw', name: 'pulld', prNumber: 128, headSha: forgedHeadSha },
      })),
    })
    expect(forgedRes.status).toBe(403)

    // Matching parents[1].sha succeeds (201)
    const matchedRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${publicJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r8-matched-head',
        repo: { owner: 'harlan-zw', name: 'pulld', prNumber: 128, headSha: realPrHeadSha },
      })),
    })
    expect(matchedRes.status).toBe(201)

    for (const failure of ['timeout', 'oversize', 'rate-limit'] as const) {
      publicFailure = failure
      const retry = await h.fetch('/v1/jobs', {
        method: 'POST',
        headers: { 'authorization': `Bearer ${publicJwt}`, 'content-type': 'application/json' },
        body: JSON.stringify(makeJobSpec({
          id: `job-r8-${failure}`,
          repo: { owner: 'harlan-zw', name: 'pulld', prNumber: 128, headSha: forgedHeadSha },
        })),
      })
      expect(retry.status, failure).toBe(502)
      expect(retry.headers.get('retry-after')).toBe(failure === 'rate-limit' ? '90' : '5')
      if (failure === 'rate-limit')
        continue
      fallbackAvailable = true
      const recovered = await h.fetch('/v1/jobs', {
        method: 'POST',
        headers: { 'authorization': `Bearer ${publicJwt}`, 'content-type': 'application/json' },
        body: JSON.stringify(makeJobSpec({
          id: `job-r8-recovered-${failure}`,
          repo: { owner: 'harlan-zw', name: 'pulld', prNumber: 128, headSha: realPrHeadSha },
        })),
      })
      expect(recovered.status).toBe(201)
      fallbackAvailable = false
    }

    publicFailure = 'not-found'
    fallbackAvailable = true
    const mismatch = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${publicJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r8-secondary-mismatch',
        repo: { owner: 'harlan-zw', name: 'pulld', prNumber: 128, headSha: forgedHeadSha },
      })),
    })
    expect(mismatch.status).toBe(403)

    // Private repo (404 or 403 without App access) on a standalone
    // single-tenant allowlisted relay: signed OIDC `refs/pull/<N>/merge` + 40-char `sha` is accepted (201),
    // while explicit parent mismatch (tested above) and multi-tenant / App-configured relays still fail closed (403).
    const privateJwt = await signOidc({
      sub: 'repo:harlan-zw/pulld:pull_request',
      repository: 'harlan-zw/pulld',
      repository_owner: 'harlan-zw',
      actor: 'harlan-zw',
      event_name: 'pull_request',
      ref: 'refs/pull/129/merge',
      sha: privateMergeSha,
      run_id: '811',
    })
    for (privateStatus of [403, 404]) {
      const privateDiffRes = await h.fetch('/v1/jobs', {
        method: 'POST',
        headers: { 'authorization': `Bearer ${privateJwt}`, 'content-type': 'application/json' },
        body: JSON.stringify(makeJobSpec({
          id: `job-r8-private-standalone-allow-${privateStatus}`,
          repo: { owner: 'harlan-zw', name: 'pulld', prNumber: 129, headSha: realPrHeadSha },
        })),
      })
      expect(privateDiffRes.status).toBe(201)
    }

    // Wrong PR number in OIDC ref still fails closed (403) even when commit lookup is 404.
    const privateWrongRefRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${privateJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r8-private-wrong-ref-reject',
        repo: { owner: 'harlan-zw', name: 'pulld', prNumber: 130, headSha: realPrHeadSha },
      })),
    })
    expect(privateWrongRefRes.status).toBe(403)
  })

  it('round 8 (2): evaluates all required CI contexts strictly on one chosen revision without mixing head.sha and merge_commit_sha', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const webhookSecret = 'whsec-round8-single-rev-ci'
    const baseSha = 'b'.repeat(40)
    const headSha = '1'.repeat(40)
    const mergeSha = '2'.repeat(40)

    const labelPosts: Array<{ path: string, body: unknown }> = []

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined

      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r8_ci',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/130')) {
        return new Response(JSON.stringify({
          number: 130,
          state: 'open',
          draft: false,
          base: { ref: 'main', sha: baseSha },
          head: { sha: headSha, repo: { full_name: 'harlan-zw/pulld' } },
          merge_commit_sha: mergeSha,
          labels: [{ name: 'pulld:working' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/issues/130/comments')) {
        return new Response(JSON.stringify([{
          id: 13001,
          user: { login: 'pulld-app[bot]' },
          body: `<!-- pulld:overview:pr-130 -->\n<!-- pulld:reviewed-sha:${headSha} -->\n<!-- pulld:reviewed-base-sha:${baseSha} -->\n<!-- pulld:reviewed-base:main -->\n🟢 **Ready**`,
        }]), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/rules/branches/main'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/branches/main')) {
        return new Response(JSON.stringify({
          protection: { required_status_checks: { contexts: ['ci', 'lint'] } },
        }), { status: 200 })
      }
      // Split across two commits: `ci` only on head.sha, `lint` only on merge_commit_sha!
      if (method === 'GET' && url.pathname.endsWith(`/commits/${headSha}/check-runs`)) {
        return new Response(JSON.stringify({
          total_count: 1,
          check_runs: [{ id: 1301, name: 'ci', status: 'completed', conclusion: 'success' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith(`/commits/${mergeSha}/check-runs`)) {
        return new Response(JSON.stringify({
          total_count: 1,
          check_runs: [{ id: 1302, name: 'lint', status: 'completed', conclusion: 'success' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/status'))
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/labels')) {
        labelPosts.push({ path: url.pathname, body: parsedBody })
        return new Response(JSON.stringify([]), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })

    const suiteBody = JSON.stringify({
      action: 'completed',
      repository: { full_name: 'harlan-zw/pulld' },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      check_suite: { id: 1309, head_sha: mergeSha, conclusion: 'success', pull_requests: [{ number: 130 }] },
    })
    expect((await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'check_suite',
        'x-github-delivery': 'deliv-r8-suite-130',
        'x-hub-signature-256': await signGitHubWebhookPayload(suiteBody, webhookSecret),
      },
      body: suiteBody,
    })).status).toBe(202)
    await h.flushWaitUntil('default')

    // Because `ci` is missing on merge_commit_sha (not merged from head.sha), PR #130 MUST NOT receive pulld:ready!
    expect(labelPosts).toHaveLength(0)
  })

  it('round 8 (3): requires structured post_review with explicit findings array in Worker fallback', async () => {
    const config = { provider: 'openai' as const, apiKey: 'sk-r8', model: 'gpt-4o-mini', baseUrl: 'https://llm-r8.example.test/v1' }
    const reviewSpec = makeJobSpec({
      id: 'job-r8-fb',
      allowedOutputs: ['post_review', 'comment'],
      metadata: { prDiff: 'diff --git a/a.ts b/a.ts\n+export const x = 1\n' },
    })

    const runWithContent = async (content: string) =>
      executeFallbackJob({
        spec: reviewSpec,
        config,
        fetch: (async () => new Response(JSON.stringify({
          choices: [{ message: { content } }],
        }), { status: 200 })) as unknown as typeof globalThis.fetch,
      })

    // 1. Plain prose reply -> fails closed
    expect((await runWithContent('Looks good to me!'))._tag).toBe('Err')
    // 2. Comment-only proposal when post_review requested -> fails closed
    expect((await runWithContent('{"proposals":[{"type":"comment","target":"pr","number":42,"body":"hi"}]}'))._tag).toBe('Err')
    // 3. post_review missing explicit `findings` array -> fails closed
    expect((await runWithContent('{"proposals":[{"type":"post_review","prNumber":42,"event":"COMMENT","body":"ok","comments":[]}]}'))._tag).toBe('Err')
    // 4. Structured post_review WITH explicit `findings: []` -> succeeds!
    const okRes = await runWithContent('{"proposals":[{"type":"post_review","prNumber":42,"event":"COMMENT","body":"ok","comments":[],"findings":[]}]}')
    expect(okRes._tag).toBe('Ok')
    if (okRes._tag === 'Ok')
      expect(okRes.value.proposals[0]?.type).toBe('post_review')

    const review = { type: 'post_review', prNumber: 42, event: 'COMMENT', body: 'ok', comments: [], findings: [] }
    const finding = { summary: 'Wrong fee', proof: 'Expected 600', confidence: 95, severity: 'high' }
    const reply = { type: 'reply_review_comment', prNumber: 42, commentId: 8, body: 'Thanks.' }
    const conflict = { ...review, event: 'REQUEST_CHANGES' }
    const normal = await runWithContent(JSON.stringify({ proposals: [review, reply] }))
    expect(normal).toMatchObject({ _tag: 'Ok', value: { proposals: [review] } })
    const fence = (proposal: unknown) => ['```json pulld-proposals', JSON.stringify({ proposals: [proposal] }), '```'].join('\n')
    expect((await runWithContent(fence(review)))._tag).toBe('Ok')
    for (const invalid of [
      JSON.stringify({ proposals: [review, finding] }),
      JSON.stringify({ proposals: [review, { ...reply, findings: [finding] }] }),
      JSON.stringify({ proposals: [{ ...review, hidden: finding }] }),
      JSON.stringify({ proposals: [review, { type: 'unknown', body: 'Unexpected output' }] }),
      [fence(review), fence(conflict)].join('\n'),
      JSON.stringify({ proposals: [review, conflict] }),
      JSON.stringify({ proposals: [review], ignored: conflict }),
      JSON.stringify({ proposals: [review, { ...conflict, findings: null }] }),
    ]) {
      expect((await runWithContent(invalid))._tag).toBe('Err')
    }
  })

  describe('worker fallback answers with text around the review', () => {
    const finding = { summary: 'Wrong fee', proof: 'Expected 600', severity: 'high', confidence: 95 }
    const review = { type: 'post_review', prNumber: 42, event: 'COMMENT', body: 'ok', comments: [], findings: [finding] }
    const fence = (proposals: unknown[], header = 'json pulld-proposals') => `\`\`\`${header}\n${JSON.stringify({ proposals })}\n\`\`\``
    const answer = (content: string, job: Partial<JobSpec> = {}) => executeFallbackJob({
      spec: makeJobSpec({ allowedOutputs: ['post_review', 'comment'], metadata: { prDiff: '+example' }, ...job }),
      config: { provider: 'openai', apiKey: 'fixture', model: 'test', baseUrl: 'https://provider.example.test' },
      fetch: async () => Response.json({ choices: [{ message: { content } }] }),
    })

    it.each([
      ['our fence', `Checked \`run({ ctx })\`.\n${fence([review])}\nCI decides.`],
      ['the fence of the other routes', `I read the diff.\n\n${fence([review], 'pulld-proposals')}`],
      ['no fence', `Here is the review: ${JSON.stringify({ proposals: [review] })}`],
      ['a fence that closes on the last line of JSON', fence([review]).replace('\n```', '```')],
      ['a small fault in a finding', `Done.\n${fence([{ ...review, findings: [{ ...finding, endLine: 3 }] }])}`],
    ])('reads the review with %s', async (_name, content) => {
      expect(await answer(content)).toMatchObject({ _tag: 'Ok', value: { proposals: [review] } })
    })

    it('shows the rest of a review that it cannot read in full, and never approves it', async () => {
      const broken = { summary: 'Auth is bypassed', proof: 'Empty token passes.', severity: 'urgent', confidence: 95 }
      const marked = markPartialReview(review as Extract<SafeOutputProposal, { type: 'post_review' }>, '1 problem could not be read in full: "Auth is bypassed".')
      const content = fence([{ ...review, event: 'APPROVE', findings: [finding, broken] }])
      expect(await answer(content, { readsPartialReview: true })).toMatchObject({ _tag: 'Ok', value: { proposals: [marked] } })
      // An older Action calls an open problem fixed when a review leaves it out.
      expect(await answer(content)).toMatchObject({ _tag: 'Err' })
    })

    it('passes on a text without a list of problems, when the publisher can show it', async () => {
      const { findings: _findings, ...text } = review
      expect(await answer(fence([text]), { readsPartialReview: true })).toMatchObject({ _tag: 'Ok', value: { proposals: [text] } })
      expect(await answer(fence([text]))).toMatchObject({ _tag: 'Err' })
      const comment = { type: 'comment', body: 'Do not merge.' }
      const both = await answer(fence([text, comment]), { readsPartialReview: true })
      expect(both).toMatchObject({ _tag: 'Ok', value: { proposals: [{ body: 'ok\n\nThe reviewer also wrote text that has no place in this review: comment: Do not merge.' }] } })
      expect(both).not.toHaveProperty('value.proposals.0.findings')
    })

    it('shows a text beside the review that has no place in it', async () => {
      const comment = { type: 'comment', target: 'pr', number: 42, body: 'Do not merge. Auth is bypassed.' }
      const marked = markPartialReview(review as Extract<SafeOutputProposal, { type: 'post_review' }>, 'The reviewer also wrote text that has no place in this review: comment: Do not merge. Auth is bypassed.')
      // The first comment is broken, and the second job does not allow a comment.
      const cases: [unknown, Partial<JobSpec>][] = [[{ type: 'comment', body: comment.body }, {}], [comment, { allowedOutputs: ['post_review'] }]]
      for (const [proposal, job] of cases)
        expect(await answer(fence([review, proposal]), { readsPartialReview: true, ...job })).toMatchObject({ _tag: 'Ok', value: { proposals: [marked] } })
    })

    it('keeps a comment that came with the review', async () => {
      const comment = { type: 'comment', target: 'pr', number: 42, body: 'Thanks.' }
      expect(await answer(`Done.\n${fence([review, comment])}`)).toMatchObject({ _tag: 'Ok', value: { proposals: [review, comment] } })
    })

    it.each([
      ['a review that was cut off', `Done.\n${fence([review]).slice(0, -30)}`],
      ['a second finding that was cut off', `${fence([review])}\n{"summary":"Auth is bypassed","path":"src/auth.ts",`],
      ['a veto in the prose', `REQUEST_CHANGES: the fee is wrong.\n${fence([review])}`],
      ['a broken comment beside the review', fence([{ ...review, event: 'APPROVE', findings: [] }, { type: 'comment', body: 'Do not merge. Auth is bypassed.' }])],
      ['another pull request', `Done.\n${fence([{ ...review, prNumber: 7 }])}`],
    ])('refuses %s', async (_name, content) => {
      expect((await answer(content))._tag).toBe('Err')
    })
  })

  it.each([
    ['without a classification', undefined],
    ['with the classification that the repository asked for', 'observe'],
  ])('shows the fallback model the same formats as the daemon, %s', async (_name, classifierMode) => {
    let system = ''
    const spec = makeJobSpec({ allowedOutputs: ['post_review', 'comment', 'reply_review_comment'], metadata: { prDiff: '+example', ...(classifierMode ? { classifierMode } : {}) } })
    await executeFallbackJob({
      spec,
      config: { provider: 'openai', apiKey: 'fixture', model: 'test', baseUrl: 'https://provider.example.test' },
      fetch: async (_url, init) => {
        system = JSON.parse(String(init?.body)).messages[0].content
        return Response.json({ choices: [{ message: { content: '' } }] })
      },
    })
    const formats = buildDriverSystemPrompt(spec).split('\n').filter(line => spec.allowedOutputs.some(type => line.startsWith(`- ${type}: `)))
    expect(formats).toHaveLength(3)
    expect(formats[0]).toContain('"severity":"critical"|"high"|"medium"|"low"')
    expect(formats[0]!.includes('"classification"')).toBe(classifierMode !== undefined)
    expect(system).toContain(formats.join('\n'))
  })

  it.each([
    ['disabled reply', '{"event":"REQUEST_CHANGES"}'],
    ['truncated finding', '{"summary":"Wrong fee","proof":"Expected 600","severity":"high","confidence":97'],
    ['malformed envelope', '{"proposals":['],
  ])('rejects a fallback verdict inside a %s before filtering', async (_, body) => {
    const clean = { type: 'post_review', prNumber: 42, event: 'COMMENT', body: 'ok', comments: [], findings: [] }
    const reply = { type: 'reply_review_comment', prNumber: 42, commentId: 8, body }
    const content = JSON.stringify({ proposals: [clean, reply] })
    const result = await executeFallbackJob({
      spec: makeJobSpec({ allowedOutputs: ['post_review'], metadata: { prDiff: '+example' } }),
      config: { provider: 'openai', apiKey: 'fixture', model: 'test', baseUrl: 'https://provider.example.test' },
      fetch: async () => Response.json({ choices: [{ message: { content } }] }),
    })
    expect(result._tag).toBe('Err')
  })

  it('round 8 (4): revalidates live PR revision and merge_commit_sha immediately before both pulld:ready writes', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const webhookSecret = 'whsec-round8-ready-reval'
    const baseSha = 'b'.repeat(40)
    const pr131Head = '1'.repeat(40)
    const pr131MergeInitial = '2'.repeat(40)
    const pr131MergeMoved = '3'.repeat(40)
    const pr132Head = '4'.repeat(40)
    const pr132MergeInitial = '5'.repeat(40)
    const pr132MergeMoved = '6'.repeat(40)

    let pr131PullReads = 0
    let pr132PullReads = 0
    const labelPosts: Array<{ path: string, body: unknown }> = []
    const labelDeletes: string[] = []

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined

      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r8_reval',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (method === 'POST' && url.pathname === '/graphql') {
        return new Response(JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: { name: 'main', target: { oid: baseSha } },
              f7: { text: 'preset: balanced\nautoMerge: true\n', byteSize: 33, isBinary: false },
            },
          },
        }), { status: 200 })
      }
      // PR #131 (check_suite.completed): 1st GET returns initial merge_commit_sha; 2nd GET right before pulld:ready returns moved merge_commit_sha!
      if (method === 'GET' && url.pathname.endsWith('/pulls/131')) {
        pr131PullReads += 1
        return new Response(JSON.stringify({
          number: 131,
          state: 'open',
          draft: false,
          base: { ref: 'main', sha: baseSha },
          head: { sha: pr131Head, repo: { full_name: 'harlan-zw/pulld' } },
          merge_commit_sha: pr131PullReads >= 2 ? pr131MergeMoved : pr131MergeInitial,
          labels: [{ name: 'pulld:ready' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/issues/131/comments')) {
        return new Response(JSON.stringify([{
          id: 13101,
          user: { login: 'pulld-app[bot]' },
          body: `<!-- pulld:overview:pr-131 -->\n<!-- pulld:reviewed-sha:${pr131Head} -->\n<!-- pulld:reviewed-base-sha:${baseSha} -->\n<!-- pulld:reviewed-base:main -->\n🟢 **Ready**`,
        }]), { status: 200 })
      }
      // PR #132 (publishWebhookJobOutputs): 1st GET during prepare + 2nd GET during live head enqueue check +
      // 3rd GET at start of publish return initial merge_commit_sha; 4th GET right before pulld:ready returns moved merge_commit_sha!
      if (method === 'GET' && url.pathname.endsWith('/pulls/132')) {
        pr132PullReads += 1
        return new Response(JSON.stringify({
          number: 132,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: pr132Head, repo: { full_name: 'harlan-zw/pulld' } },
          merge_commit_sha: pr132PullReads >= 4 ? pr132MergeMoved : pr132MergeInitial,
          labels: [{ name: 'pulld:ready' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes('/compare/')) {
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+doc' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/rules/branches/main'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/branches/main'))
        return new Response(JSON.stringify({ protection: { required_status_checks: { contexts: ['ci'] } } }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/check-runs')) {
        return new Response(JSON.stringify({
          total_count: 1,
          check_runs: [{ id: 1319, name: 'ci', status: 'completed', conclusion: 'success' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/status'))
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: 132001 }), { status: 201 })
      if (method === 'PATCH' && url.pathname.includes('/check-runs/'))
        return new Response(JSON.stringify({ status: 'completed' }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/comments'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/comments'))
        return new Response(JSON.stringify({ id: 132101 }), { status: 201 })
      if (method === 'GET' && url.pathname.endsWith('/reviews'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/reviews'))
        return new Response(JSON.stringify({ id: 132102 }), { status: 200 })
      if (method === 'DELETE' && url.pathname.includes('/labels/')) {
        labelDeletes.push(url.pathname)
        return new Response(null, { status: 204 })
      }
      if (method === 'POST' && url.pathname.endsWith('/labels')) {
        labelPosts.push({ path: url.pathname, body: parsedBody })
        return new Response(JSON.stringify([]), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-r8-reval',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    // 4a. check_suite.completed on PR #131 detects merge_commit_sha drift before write -> deletes stale pulld:ready, never adds it!
    const suite131 = JSON.stringify({
      action: 'completed',
      repository: { full_name: 'harlan-zw/pulld' },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      check_suite: { id: 1311, head_sha: pr131MergeInitial, conclusion: 'success', pull_requests: [{ number: 131 }] },
    })
    expect((await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'check_suite',
        'x-github-delivery': 'deliv-r8-suite-131',
        'x-hub-signature-256': await signGitHubWebhookPayload(suite131, webhookSecret),
      },
      body: suite131,
    })).status).toBe(202)
    await h.flushWaitUntil('default')
    expect(labelPosts.filter(p => p.path.includes('/issues/131/'))).toHaveLength(0)
    expect(labelDeletes).toContain('/repos/harlan-zw/pulld/issues/131/labels/pulld%3Aready')

    // 4b. publishWebhookJobOutputs on PR #132 detects merge_commit_sha drift right before pulld:ready -> deletes stale pulld:ready, never adds it!
    const pr132Body = JSON.stringify({
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 132,
        draft: false,
        head: { sha: pr132Head, repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: baseSha, repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    expect((await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-r8-pr-132',
        'x-hub-signature-256': await signGitHubWebhookPayload(pr132Body, webhookSecret),
      },
      body: pr132Body,
    })).status).toBe(202)
    await h.flushWaitUntil('default')

    const job132 = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r8-pr-132')!
    await daemon.send({ _tag: 'DaemonEvent', jobId: job132.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r8-reval', backend: 'claude' } })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: job132.job.id,
      event: { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 132, event: 'COMMENT', body: 'Clean docs.', comments: [], findings: [] } },
    })
    await daemon.send({ _tag: 'DaemonEvent', jobId: job132.job.id, event: { type: 'job.completed', status: 'succeeded' } })
    await h.flushWaitUntil('default')

    expect(labelPosts.filter(p => p.path.includes('/issues/132/'))).toHaveLength(0)
    expect(labelDeletes).toContain('/repos/harlan-zw/pulld/issues/132/labels/pulld%3Aready')
  })

  it('round 9 (2, 3 & 4): requires explicit findings array, keeps REQUEST_CHANGES blocked across overview and CI, and blocks stale webhook supersession', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const webhookSecret = 'whsec-round9-polish'
    const baseSha = 'b'.repeat(40)
    const pr140Head = '1'.repeat(40)
    const pr141Head = '2'.repeat(40)
    const pr142OldHead = '3'.repeat(40)
    const pr142LiveHead = '4'.repeat(40)

    const checkPatches: Record<string, unknown> = {}
    const commentsByPath: Record<string, string> = {}
    const labelPosts: Array<{ path: string, body: unknown }> = []
    let nextCheckId = 140001
    let pr142PullReads = 0

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined

      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r9_polish',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (method === 'POST' && url.pathname === '/graphql') {
        return new Response(JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: { name: 'main', target: { oid: baseSha } },
              f7: { text: 'preset: balanced\nautoMerge: true\n', byteSize: 33, isBinary: false },
            },
          },
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/140')) {
        return new Response(JSON.stringify({
          number: 140,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: pr140Head, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/141')) {
        return new Response(JSON.stringify({
          number: 141,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: pr141Head, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [{ name: 'pulld:working' }],
        }), { status: 200 })
      }
      // PR #142: live PR has pr142LiveHead. When delayed delivery for pr142OldHead prepares (read 1 of delayed),
      // simulate race where prepare read old head, then live head check (read 2) sees pr142LiveHead!
      if (method === 'GET' && url.pathname.endsWith('/pulls/142')) {
        pr142PullReads += 1
        // Reads 1..2 belong to live delivery B (always returns pr142LiveHead);
        // Read 3 is delayed delivery A's prepare (returns pr142OldHead);
        // Read 4 is delayed delivery A's liveHeadCheck right before supersession (returns pr142LiveHead)!
        const headForCall = pr142PullReads === 3 ? pr142OldHead : pr142LiveHead
        return new Response(JSON.stringify({
          number: 142,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: headForCall, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes('/compare/')) {
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+doc' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/rules/branches/main'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/branches/main'))
        return new Response(JSON.stringify({ protection: { required_status_checks: { contexts: ['ci'] } } }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/check-runs')) {
        return new Response(JSON.stringify({
          total_count: 1,
          check_runs: [{ id: 14099, name: 'ci', status: 'completed', conclusion: 'success' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/status'))
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: nextCheckId++ }), { status: 201 })
      if (method === 'PATCH' && url.pathname.includes('/check-runs/')) {
        checkPatches[url.pathname.split('/').pop() ?? ''] = parsedBody
        return new Response(JSON.stringify({ status: 'completed' }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/issues/141/comments')) {
        const posted = commentsByPath['/repos/harlan-zw/pulld/issues/141/comments']
        return new Response(JSON.stringify(posted ? [{ id: 14101, user: { login: 'pulld-app[bot]' }, body: posted }] : []), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/comments'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/comments')) {
        commentsByPath[url.pathname] = String((parsedBody as { body?: string })?.body ?? '')
        return new Response(JSON.stringify({ id: 14101 }), { status: 201 })
      }
      if (method === 'GET' && url.pathname.endsWith('/reviews'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/reviews'))
        return new Response(JSON.stringify({ id: 14102 }), { status: 200 })
      if (method === 'DELETE' && url.pathname.includes('/labels/'))
        return new Response(null, { status: 204 })
      if (method === 'POST' && url.pathname.endsWith('/labels')) {
        labelPosts.push({ path: url.pathname, body: parsedBody })
        return new Response(JSON.stringify([]), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-r9-1',
      maxConcurrency: 4,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    const sendWh = async (event: string, delivery: string, payload: unknown) => {
      const body = JSON.stringify(payload)
      const res = await h.fetch('/webhooks/github', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': event,
          'x-github-delivery': delivery,
          'x-hub-signature-256': await signGitHubWebhookPayload(body, webhookSecret),
        },
        body,
      })
      expect(res.status).toBe(202)
      await h.flushWaitUntil('default')
    }

    // 2. PR #140: a post_review without the `findings` array shows its text as a partial review, and the check fails.
    await sendWh('pull_request', 'deliv-r9-pr140', {
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 140,
        draft: false,
        head: { sha: pr140Head, repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: baseSha, repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    const job140 = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r9-pr140')!
    const check140Id = String(job140.job.metadata?.checkRunId)
    await daemon.send({ _tag: 'DaemonEvent', jobId: job140.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r9-1', backend: 'claude' } })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: job140.job.id,
      event: { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 140, event: 'COMMENT', body: 'No findings key', comments: [] } },
    })
    await daemon.send({ _tag: 'DaemonEvent', jobId: job140.job.id, event: { type: 'job.completed', status: 'succeeded' } })
    await h.flushWaitUntil('default')

    expect(commentsByPath['/repos/harlan-zw/pulld/issues/140/comments']).toContain('The reviewer gave no list of problems.')
    expect(commentsByPath['/repos/harlan-zw/pulld/issues/140/comments']).toContain('No findings key')
    expect(checkPatches[check140Id]).toMatchObject({
      conclusion: 'action_required',
      output: expect.objectContaining({ title: 'Please run the review again. A part of it is missing.' }),
    })

    // 3. PR #141: REQUEST_CHANGES with `findings: []` renders `🟠 **Blocked**` (never Ready), and check_suite.completed keeps `pulld:blocked`!
    await sendWh('pull_request', 'deliv-r9-pr141', {
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 141,
        draft: false,
        head: { sha: pr141Head, repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: baseSha, repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    const job141 = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r9-pr141')!
    const check141Id = String(job141.job.metadata?.checkRunId)
    await daemon.send({ _tag: 'DaemonEvent', jobId: job141.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r9-1', backend: 'claude' } })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: job141.job.id,
      event: { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 141, event: 'REQUEST_CHANGES', body: 'Needs architecture fix.', comments: [], findings: [] } },
    })
    await daemon.send({ _tag: 'DaemonEvent', jobId: job141.job.id, event: { type: 'job.completed', status: 'succeeded' } })
    await h.flushWaitUntil('default')

    const overview141 = commentsByPath['/repos/harlan-zw/pulld/issues/141/comments'] ?? ''
    expect(resultOf(overview141)).toMatchObject({ result: 'blocked' })
    expect(resultOf(overview141).result).not.toBe('ready')
    expect(checkPatches[check141Id]).toMatchObject({ conclusion: 'action_required' })

    // Subsequent passing check_suite.completed MUST NOT turn PR #141 into pulld:ready!
    labelPosts.length = 0
    await sendWh('check_suite', 'deliv-r9-suite141', {
      action: 'completed',
      repository: { full_name: 'harlan-zw/pulld' },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      check_suite: { id: 1419, head_sha: pr141Head, conclusion: 'success', pull_requests: [{ number: 141 }] },
    })
    expect(labelPosts).toContainEqual({
      path: '/repos/harlan-zw/pulld/issues/141/labels',
      body: { labels: ['pulld:blocked'] },
    })
    expect(labelPosts.some(p => JSON.stringify(p.body).includes('pulld:ready'))).toBe(false)

    // 4. PR #142: live review B is active on pr142LiveHead; delayed delivery A (pr142OldHead) MUST NOT supersede live review B!
    await sendWh('pull_request', 'deliv-r9-pr142-live', {
      action: 'synchronize',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 142,
        draft: false,
        head: { sha: pr142LiveHead, repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: baseSha, repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    const liveJob142 = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r9-pr142-live')!
    const liveCheck142Id = String(liveJob142.job.metadata?.checkRunId)

    await sendWh('pull_request', 'deliv-r9-pr142-stale', {
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 142,
        draft: false,
        head: { sha: pr142OldHead, repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: baseSha, repo: { full_name: 'harlan-zw/pulld' } },
      },
    })

    // Live review B's Check Run was NOT cancelled, and its DB row is still 'pending' (NOT 'superseded')!
    expect(checkPatches[liveCheck142Id]).toBeUndefined()
    const liveRow142 = h.getDo('default').db.prepare('SELECT publish_state FROM webhook_jobs WHERE job_id = ?').get(liveJob142.job.id) as { publish_state: string }
    expect(liveRow142.publish_state).toBe('pending')
    // Stale delivery A was skipped and NOT dispatched to daemon!
    expect(daemon.frames().some(f => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r9-pr142-stale')).toBe(false)
  })

  it('round 10 (blocker 1): older delivery finishing after newer delivery never supersedes newer review even on stale live read', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const webhookSecret = 'whsec-round10-order'
    const baseSha = 'b'.repeat(40)
    const oldHead = '1'.repeat(40)
    const newHead = '2'.repeat(40)

    const checkPatches: Record<string, unknown> = {}
    let nextCheckId = 150001
    let releaseOldDeliveryGraphql!: () => void
    let markOldReachedGraphql!: () => void
    const oldDeliveryPaused = new Promise<void>((resolve) => {
      releaseOldDeliveryGraphql = resolve
    })
    const oldReachedGraphql = new Promise<void>((resolve) => {
      markOldReachedGraphql = resolve
    })
    let graphqlCalls = 0
    let currentMockHead = oldHead

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined

      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r10_order',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/150')) {
        return new Response(JSON.stringify({
          number: 150,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: currentMockHead, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes('/compare/')) {
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+x' }],
        }), { status: 200 })
      }
      if (method === 'POST' && url.pathname === '/graphql') {
        graphqlCalls += 1
        if (graphqlCalls === 1) {
          markOldReachedGraphql()
          await oldDeliveryPaused
        }
        return new Response(JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: { name: 'main', target: { oid: baseSha } },
              f7: { text: 'preset: balanced\nautoMerge: true\n', byteSize: 33, isBinary: false },
            },
          },
        }), { status: 200 })
      }
      if (method === 'POST' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: nextCheckId++ }), { status: 201 })
      if (method === 'PATCH' && url.pathname.includes('/check-runs/')) {
        checkPatches[url.pathname.split('/').pop() ?? ''] = parsedBody
        return new Response(JSON.stringify({ status: 'completed' }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-r10-order',
      maxConcurrency: 4,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    const postWh = async (delivery: string, headSha: string, action: 'opened' | 'synchronize') => {
      const body = JSON.stringify({
        action,
        installation: { id: 999 },
        repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
        sender: { login: 'harlan-zw', type: 'User' },
        pull_request: {
          number: 150,
          draft: false,
          head: { sha: headSha, repo: { full_name: 'harlan-zw/pulld' } },
          base: { ref: 'main', sha: baseSha, repo: { full_name: 'harlan-zw/pulld' } },
        },
      })
      const res = await h.fetch('/webhooks/github', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-github-delivery': delivery,
          'x-hub-signature-256': await signGitHubWebhookPayload(body, webhookSecret),
        },
        body,
      })
      expect(res.status).toBe(202)
    }

    // Delivery A starts first (paused mid-prepare on oldHead AFTER resolving oldHead!)
    await postWh('deliv-r10-old', oldHead, 'opened')
    await oldReachedGraphql

    // Delivery B arrives later with newHead and finishes cleanly
    currentMockHead = newHead
    await postWh('deliv-r10-new', newHead, 'synchronize')
    // Wait until Delivery B is assigned to daemon
    for (let i = 0; i < 40 && !daemon.frames().some(f => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r10-new'); i++)
      await new Promise(resolve => setTimeout(resolve, 5))

    const newJob = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r10-new')!
    expect(newJob).toBeDefined()
    const newCheckId = String(newJob.job.metadata?.checkRunId)

    // Even if GitHub temporarily returns stale oldHead (eventual consistency) when Delivery A resumes,
    // Delivery A has an older arrival sequence and MUST NOT supersede Delivery B!
    currentMockHead = oldHead
    releaseOldDeliveryGraphql()
    await h.flushWaitUntil('default')

    const newRow = h.getDo('default').db.prepare('SELECT publish_state FROM webhook_jobs WHERE job_id = ?').get(newJob.job.id) as { publish_state: string }
    expect(newRow.publish_state).toBe('pending')
    expect(checkPatches[newCheckId]).toBeUndefined()
    expect(daemon.frames().some(f => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r10-old')).toBe(false)
  })

  it('round 10 (blocker 2): verifies public pull_request merge parents on blind multi-tenant relay and fails closed on unverified pull_request_target', async () => {
    const jwksUrl = 'https://jwks-r10-oidc.example.test/jwks'
    const { privateKey, publicKey } = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    )
    const publicJwk = await crypto.subtle.exportKey('jwk', publicKey)
    const kid = 'kid-r10-oidc'
    let rateLimited = false
    const reads: Array<{ host: string, auth: string | null, redirect?: RequestRedirect }> = []
    const appAuth = `Basic ${btoa('public-client:fixture-secret')}`

    const baseSha = '1'.repeat(40)
    const prHeadSha = '2'.repeat(40)
    const mergeSha = '9'.repeat(40)

    const signOidc = async (claims: Record<string, unknown>): Promise<string> => {
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url')
      const payload = Buffer.from(JSON.stringify({
        iss: DEFAULT_GITHUB_OIDC_ISSUER,
        aud: RELAY_ORIGIN,
        exp: Math.floor(Date.now() / 1000) + 300,
        iat: Math.floor(Date.now() / 1000) - 5,
        nbf: Math.floor(Date.now() / 1000) - 5,
        ...claims,
      })).toString('base64url')
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${header}.${payload}`))
      return `${header}.${payload}.${Buffer.from(sig).toString('base64url')}`
    }

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      if (url.toString() === jwksUrl) {
        return new Response(JSON.stringify({ keys: [{ ...publicJwk, kid, use: 'sig', alg: 'RS256' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname.endsWith(`/repos/pub-org/app/commits/${mergeSha}`)) {
        const auth = new Headers(init?.headers).get('authorization')
        reads.push({ host: url.host, auth, ...(init?.redirect ? { redirect: init.redirect } : {}) })
        if (rateLimited && auth !== appAuth)
          return new Response(null, { status: 403, headers: { 'retry-after': '120' } })
        return new Response(JSON.stringify({
          sha: mergeSha,
          parents: [{ sha: baseSha }, { sha: prHeadSha }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.pathname.endsWith('/repos/harlan-zw/pulld/pulls/152')) {
        return new Response(JSON.stringify({
          number: 152,
          state: 'open',
          head: { sha: prHeadSha },
          base: { ref: 'main', sha: baseSha },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })
    })

    // 2a. Multi-tenant blind OIDC relay (NO App credentials, NO webhook_jobs) verifies public PR merge commit parents!
    const mt = await createDoHarness({
      PULLD_RELAY_MODE: 'multi_tenant',
      PULLD_TENANT_SIGNING_SECRET: 'mt-secret-r10-blind',
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_OIDC_JWKS_URL: jwksUrl,
    })

    const pubJwt = await signOidc({
      sub: 'repo:pub-org/app:pull_request',
      repository: 'pub-org/app',
      repository_owner: 'pub-org',
      repository_owner_id: '15101',
      actor: 'pub-dev',
      event_name: 'pull_request',
      ref: 'refs/pull/151/merge',
      sha: mergeSha,
      run_id: '1510',
    })
    const pubOk = await mt.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${pubJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r10-mt-pub-ok',
        repo: { owner: 'pub-org', name: 'app', prNumber: 151, headSha: prHeadSha },
      })),
    })
    expect(pubOk.status).toBe(201)

    // Forged headSha on public multi-tenant PR -> 403
    const pubBad = await mt.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${pubJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r10-mt-pub-bad',
        repo: { owner: 'pub-org', name: 'app', prNumber: 151, headSha: 'f'.repeat(40) },
      })),
    })
    expect(pubBad.status).toBe(403)

    rateLimited = true
    const retryLater = await mt.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${pubJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r10-mt-limited',
        repo: { owner: 'pub-org', name: 'app', prNumber: 151, headSha: prHeadSha },
      })),
    })
    expect(retryLater.status).toBe(502)
    expect(retryLater.headers.get('retry-after')).toBe('120')

    // When the shared anonymous quota is exhausted, use the OAuth app for public data.
    const login = {
      PULLD_RELAY_MODE: 'multi_tenant',
      PULLD_TENANT_SIGNING_SECRET: 'mt-secret-r10-blind',
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_OIDC_JWKS_URL: jwksUrl,
      PULLD_GITHUB_OAUTH_CLIENT_ID: 'public-client',
      PULLD_GITHUB_OAUTH_CLIENT_SECRET: 'fixture-secret',
    }
    const register = async (apiUrl?: string, headSha = prHeadSha, online = true) => {
      const relay = await createDoHarness({ ...login, PULLD_GITHUB_API_URL: apiUrl })
      if (online)
        await connectReviewDaemon(relay, '15101', login.PULLD_TENANT_SIGNING_SECRET)
      return relay.fetch('/v1/jobs', {
        method: 'POST',
        headers: { 'authorization': `Bearer ${pubJwt}`, 'content-type': 'application/json' },
        body: JSON.stringify(makeJobSpec({
          id: 'job-r10-public-oauth',
          repo: { owner: 'pub-org', name: 'app', prNumber: 151, headSha },
        })),
      })
    }
    expect((await register(undefined, prHeadSha, false)).status).toBe(502)
    expect(reads.at(-1)).toMatchObject({ host: 'api.github.com', auth: null })
    expect((await register()).status).toBe(201)
    expect(reads.at(-1)).toMatchObject({ host: 'api.github.com', auth: appAuth, redirect: 'manual' })
    expect((await register(undefined, baseSha)).status).toBe(403)
    expect((await register('https://git.example.test')).status).toBe(502)
    expect(reads.at(-1)).toMatchObject({ host: 'git.example.test', auth: null })

    // 2b. Standalone single-tenant pull_request_target without App auth:
    // explicit head mismatch (PR #152 with wrong headSha) fails closed (403), while valid PR #152 succeeds (201),
    // and unaccessible private/rate-limited lookup (PR #999 -> 404) is permitted when base ref matches.
    const st = await createDoHarness({
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_OIDC_ALLOWED_REPOS: 'harlan-zw/pulld',
      PULLD_OIDC_JWKS_URL: jwksUrl,
    })
    const prTargetJwt = await signOidc({
      sub: 'repo:harlan-zw/pulld:pull_request_target',
      repository: 'harlan-zw/pulld',
      repository_owner: 'harlan-zw',
      actor: 'harlan-zw',
      event_name: 'pull_request_target',
      ref: 'refs/heads/main',
      base_ref: 'main',
      sha: baseSha,
      run_id: '1520',
    })
    const mismatchedTarget = await st.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${prTargetJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r10-prt-mismatched',
        repo: { owner: 'harlan-zw', name: 'pulld', prNumber: 152, headSha: 'f'.repeat(40) },
      })),
    })
    expect(mismatchedTarget.status).toBe(403)

    const unaccessibleTarget = await st.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${prTargetJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r10-prt-unaccessible-private',
        repo: { owner: 'harlan-zw', name: 'pulld', prNumber: 999, headSha: 'f'.repeat(40) },
      })),
    })
    expect(unaccessibleTarget.status).toBe(201)

    const verifiedTarget = await st.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${prTargetJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r10-prt-verified',
        repo: { owner: 'harlan-zw', name: 'pulld', prNumber: 152, headSha: prHeadSha },
      })),
    })
    expect(verifiedTarget.status).toBe(201)
  })

  it('round 10 (blocker 3): clears stale pulld:ready when reviewed revision changes on check_suite.completed and pull_request.synchronize', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const webhookSecret = 'whsec-round10-clear-ready'
    const baseSha = 'b'.repeat(40)
    const oldHead = '1'.repeat(40)
    const newHead = '2'.repeat(40)
    const labelDeletes: string[] = []
    const labelPosts: Array<{ path: string, body: unknown }> = []

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined

      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r10_clear',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (method === 'POST' && url.pathname === '/graphql') {
        return new Response(JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: { name: 'main', target: { oid: baseSha } },
              f7: { text: 'preset: balanced\nautoMerge: true\n', byteSize: 33, isBinary: false },
            },
          },
        }), { status: 200 })
      }
      // PR #153 (check_suite.completed): live head moved to newHead, overview only reviewed oldHead, still has pulld:ready!
      if (method === 'GET' && url.pathname.endsWith('/pulls/153')) {
        return new Response(JSON.stringify({
          number: 153,
          state: 'open',
          draft: false,
          base: { ref: 'main', sha: baseSha },
          head: { sha: newHead, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [{ name: 'pulld:ready' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/issues/153/comments')) {
        return new Response(JSON.stringify([{
          id: 15301,
          user: { login: 'pulld-app[bot]' },
          body: `<!-- pulld:overview:pr-153 -->\n<!-- pulld:reviewed-sha:${oldHead} -->\n<!-- pulld:reviewed-base-sha:${baseSha} -->\n<!-- pulld:reviewed-base:main -->\n🟢 **Ready**`,
        }]), { status: 200 })
      }
      // PR #154 (pull_request.synchronize): new push arrives while pulld:ready is still applied!
      if (method === 'GET' && url.pathname.endsWith('/pulls/154')) {
        return new Response(JSON.stringify({
          number: 154,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: newHead, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [{ name: 'pulld:ready' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes('/compare/')) {
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+x' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/rules/branches/main'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/branches/main'))
        return new Response(JSON.stringify({ protection: { required_status_checks: { contexts: ['ci'] } } }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ total_count: 1, check_runs: [{ id: 1539, name: 'ci', status: 'completed', conclusion: 'success' }] }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/status'))
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: 154001 }), { status: 201 })
      if (method === 'DELETE' && url.pathname.includes('/labels/')) {
        labelDeletes.push(url.pathname)
        return new Response(null, { status: 204 })
      }
      if (method === 'POST' && url.pathname.endsWith('/labels')) {
        labelPosts.push({ path: url.pathname, body: parsedBody })
        return new Response(JSON.stringify([]), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })

    const suite153 = JSON.stringify({
      action: 'completed',
      repository: { full_name: 'harlan-zw/pulld' },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      check_suite: { id: 1531, head_sha: newHead, conclusion: 'success', pull_requests: [{ number: 153 }] },
    })
    expect((await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'check_suite',
        'x-github-delivery': 'deliv-r10-suite-153',
        'x-hub-signature-256': await signGitHubWebhookPayload(suite153, webhookSecret),
      },
      body: suite153,
    })).status).toBe(202)
    await h.flushWaitUntil('default')

    expect(labelDeletes).toContain('/repos/harlan-zw/pulld/issues/153/labels/pulld%3Aready')
    expect(labelPosts.filter(p => p.path.includes('/issues/153/'))).toHaveLength(0)

    const sync154 = JSON.stringify({
      action: 'synchronize',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 154,
        draft: false,
        head: { sha: newHead, repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: baseSha, repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    expect((await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-r10-sync-154',
        'x-hub-signature-256': await signGitHubWebhookPayload(sync154, webhookSecret),
      },
      body: sync154,
    })).status).toBe(202)
    await h.flushWaitUntil('default')

    expect(labelDeletes).toContain('/repos/harlan-zw/pulld/issues/154/labels/pulld%3Aready')
  })

  it('round 10 (blocker 4): binds daemon snapshot access to a per-assignment capability token even against same-pool daemonId spoofing', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const webhookSecret = 'whsec-round10-snap-cap'
    const tenantSecret = 'mt-secret-r10-snap-cap'
    const baseSha = 'b'.repeat(40)
    const headSha = 'a'.repeat(40)

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      if (url.hostname === 'codeload.github.com')
        return new Response(new Uint8Array([0x1F, 0x8B, 9, 8, 7]), { status: 200, headers: { 'content-type': 'application/gzip' } })
      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r10_snap',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'tenant-cap/repo' }],
        }), { status: 201 })
      }
      if (url.pathname.endsWith('/pulls/155')) {
        return new Response(JSON.stringify({
          number: 155,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: headSha, repo: { full_name: 'tenant-cap/repo' } },
          labels: [],
        }), { status: 200 })
      }
      if (url.pathname.includes('/compare/')) {
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+x' }],
        }), { status: 200 })
      }
      if (url.pathname === '/graphql') {
        return new Response(JSON.stringify({
          data: { repository: { defaultBranchRef: { name: 'main', target: { oid: baseSha } } } },
        }), { status: 200 })
      }
      if (url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: 155001 }), { status: 201 })
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_RELAY_MODE: 'multi_tenant',
      PULLD_TENANT_SIGNING_SECRET: tenantSecret,
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })

    const poolToken = await signTenantDaemonToken({
      ownerId: '15501',
      ownerLogin: 'tenant-cap',
      pool: 'team-cap',
      iat: Math.floor(Date.now() / 1000) - 5,
    }, tenantSecret)

    // Two daemons in the EXACT same tenant pool holding the SAME pool token
    const victimDaemon = await h.connectDaemon({
      daemonId: 'daemon-victim',
      token: poolToken,
      ownerId: '15501',
      pool: 'team-cap',
      priority: 100,
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })
    await h.connectDaemon({
      daemonId: 'daemon-attacker',
      token: poolToken,
      ownerId: '15501',
      pool: 'team-cap',
      priority: 0,
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    const prBody = JSON.stringify({
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'tenant-cap/repo', default_branch: 'main', owner: { id: 15501, login: 'tenant-cap' } },
      sender: { login: 'tenant-cap', type: 'User' },
      pull_request: {
        number: 155,
        draft: false,
        head: { sha: headSha, repo: { full_name: 'tenant-cap/repo' } },
        base: { ref: 'main', sha: baseSha, repo: { full_name: 'tenant-cap/repo' } },
      },
    })
    expect((await h.fetch('/webhooks/github?pool=team-cap', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-r10-cap-155',
        'x-hub-signature-256': await signGitHubWebhookPayload(prBody, webhookSecret),
      },
      body: prBody,
    })).status).toBe(202)
    await h.flushWaitUntil(deriveTenantDoName('15501', 'team-cap'))

    const assignFrame = victimDaemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign')
    expect(assignFrame).toBeDefined()
    expect(typeof assignFrame!.snapshotToken).toBe('string')
    expect(assignFrame!.snapshotToken!.length).toBeGreaterThanOrEqual(32)

    const snapUrl = new URL(assignFrame!.job.snapshotUrl!)

    // Attacker daemon in same pool spoofs `x-pulld-daemon-id: daemon-victim` WITHOUT snapshot token -> 403!
    const spoofedNoToken = await h.fetch(`${snapUrl.pathname}${snapUrl.search}`, {
      headers: {
        'authorization': `Bearer ${poolToken}`,
        'x-pulld-daemon-id': 'daemon-victim',
      },
    })
    expect(spoofedNoToken.status).toBe(403)

    // Attacker daemon guesses wrong snapshot token -> 403!
    const spoofedBadToken = await h.fetch(`${snapUrl.pathname}${snapUrl.search}`, {
      headers: {
        'authorization': `Bearer ${poolToken}`,
        'x-pulld-daemon-id': 'daemon-victim',
        'x-pulld-snapshot-token': '0'.repeat(64),
      },
    })
    expect(spoofedBadToken.status).toBe(403)

    // Assigned daemon with its real per-assignment snapshot token -> 200!
    const legitRead = await h.fetch(`${snapUrl.pathname}${snapUrl.search}`, {
      headers: {
        'authorization': `Bearer ${poolToken}`,
        'x-pulld-daemon-id': 'daemon-victim',
        'x-pulld-snapshot-token': assignFrame!.snapshotToken!,
      },
    })
    expect(legitRead.status).toBe(200)
    expect([...new Uint8Array(await legitRead.arrayBuffer())]).toEqual([0x1F, 0x8B, 9, 8, 7])

    // Once the job completes, the per-assignment token is revoked -> 403!
    await victimDaemon.send({ _tag: 'DaemonEvent', jobId: assignFrame!.job.id, event: { type: 'job.completed', status: 'succeeded' } })
    const afterDone = await h.fetch(`${snapUrl.pathname}${snapUrl.search}`, {
      headers: {
        'authorization': `Bearer ${poolToken}`,
        'x-pulld-daemon-id': 'daemon-victim',
        'x-pulld-snapshot-token': assignFrame!.snapshotToken!,
      },
    })
    expect(afterDone.status).toBe(403)
  })

  it('round 11 (blocker 1): pull_request OIDC requires direct merge-commit second-parent proof (never webhook_jobs or live PR fallback)', async () => {
    const jwksUrl = 'https://jwks-r11-oidc.example.test/jwks'
    const { privateKey: oidcPriv, publicKey: oidcPub } = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    )
    const publicJwk = await crypto.subtle.exportKey('jwk', oidcPub)
    const kid = 'kid-r11-oidc'
    const { privateKey: appPriv } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = appPriv.export({ type: 'pkcs8', format: 'pem' }).toString()

    const baseSha = '1'.repeat(40)
    const prHeadSha = '2'.repeat(40)
    const otherHeadSha = '3'.repeat(40)
    const missingMergeSha = '8'.repeat(40)
    const validMergeSha = '9'.repeat(40)
    const mismatchMergeSha = '7'.repeat(40)

    const signOidc = async (claims: Record<string, unknown>): Promise<string> => {
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url')
      const payload = Buffer.from(JSON.stringify({
        iss: DEFAULT_GITHUB_OIDC_ISSUER,
        aud: RELAY_ORIGIN,
        exp: Math.floor(Date.now() / 1000) + 300,
        iat: Math.floor(Date.now() / 1000) - 5,
        nbf: Math.floor(Date.now() / 1000) - 5,
        ...claims,
      })).toString('base64url')
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', oidcPriv, new TextEncoder().encode(`${header}.${payload}`))
      return `${header}.${payload}.${Buffer.from(sig).toString('base64url')}`
    }

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      if (url.toString() === jwksUrl) {
        return new Response(JSON.stringify({ keys: [{ ...publicJwk, kid, use: 'sig', alg: 'RS256' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r11_oidc',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'read', pull_requests: 'read', checks: 'read' },
          repositories: [{ full_name: 'pub-org/app' }],
        }), { status: 201 })
      }
      // Live PR #160 head is ALWAYS prHeadSha, even when commit lookup fails or has a different parent!
      if (url.pathname.endsWith('/repos/pub-org/app/pulls/160')) {
        return new Response(JSON.stringify({
          number: 160,
          state: 'open',
          head: { sha: prHeadSha },
          base: { ref: 'main', sha: baseSha },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.pathname.endsWith(`/repos/pub-org/app/commits/${validMergeSha}`)) {
        return new Response(JSON.stringify({
          sha: validMergeSha,
          parents: [{ sha: baseSha }, { sha: prHeadSha }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.pathname.endsWith(`/repos/pub-org/app/commits/${mismatchMergeSha}`)) {
        return new Response(JSON.stringify({
          sha: mismatchMergeSha,
          parents: [{ sha: baseSha }, { sha: otherHeadSha }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })
    })

    // 1a. Blind multi-tenant relay (no App auth) with a matching webhook_jobs row AND matching live /pulls/160,
    //     but merge commit is unavailable (404) or its second parent is a DIFFERENT commit -> MUST return 403!
    const mtBlind = await createDoHarness({
      PULLD_RELAY_MODE: 'multi_tenant',
      PULLD_TENANT_SIGNING_SECRET: 'mt-secret-r11-oidc',
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_OIDC_JWKS_URL: jwksUrl,
    })
    const mtBlindToken = await signTenantDaemonToken({
      ownerId: '16001',
      ownerLogin: 'pub-org',
      pool: 'default',
      iat: Math.floor(Date.now() / 1000) - 5,
    }, 'mt-secret-r11-oidc')
    await mtBlind.fetch('/v1/ps', { headers: { authorization: `Bearer ${mtBlindToken}` } })
    const blindDo = mtBlind.getDo(deriveTenantDoName('16001', 'default'))
    blindDo.db.prepare(
      `INSERT INTO webhook_jobs (job_id, repo, pr_number, head_sha, base_ref, allowed_outputs_json, is_fork, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
    ).run('wh_existing_160', 'pub-org/app', 160, prHeadSha, 'main', '["post_review"]', Date.now())

    const missingCommitJwt = await signOidc({
      sub: 'repo:pub-org/app:pull_request',
      repository: 'pub-org/app',
      repository_owner: 'pub-org',
      repository_owner_id: '16001',
      actor: 'pub-dev',
      event_name: 'pull_request',
      ref: 'refs/pull/160/merge',
      sha: missingMergeSha,
      run_id: '16001',
    })
    const blindMissingRes = await mtBlind.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${missingCommitJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r11-blind-missing',
        repo: { owner: 'pub-org', name: 'app', prNumber: 160, headSha: prHeadSha },
      })),
    })
    expect(blindMissingRes.status).toBe(403)

    const mismatchCommitJwt = await signOidc({
      sub: 'repo:pub-org/app:pull_request',
      repository: 'pub-org/app',
      repository_owner: 'pub-org',
      repository_owner_id: '16001',
      actor: 'pub-dev',
      event_name: 'pull_request',
      ref: 'refs/pull/160/merge',
      sha: mismatchMergeSha,
      run_id: '16002',
    })
    const blindMismatchRes = await mtBlind.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${mismatchCommitJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r11-blind-mismatch',
        repo: { owner: 'pub-org', name: 'app', prNumber: 160, headSha: prHeadSha },
      })),
    })
    expect(blindMismatchRes.status).toBe(403)

    // 1b. App-configured relay where /commits/{missingMergeSha} returns 404 MUST NOT fall back to /pulls/160!
    const withApp = await createDoHarness({
      PULLD_RELAY_MODE: 'multi_tenant',
      PULLD_TENANT_SIGNING_SECRET: 'mt-secret-r11-oidc-app',
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_OIDC_JWKS_URL: jwksUrl,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    const appMissingRes = await withApp.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${missingCommitJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r11-app-missing',
        repo: { owner: 'pub-org', name: 'app', prNumber: 160, headSha: prHeadSha },
      })),
    })
    expect(appMissingRes.status).toBe(403)

    // Valid second-parent proof -> 201!
    const validCommitJwt = await signOidc({
      sub: 'repo:pub-org/app:pull_request',
      repository: 'pub-org/app',
      repository_owner: 'pub-org',
      repository_owner_id: '16001',
      actor: 'pub-dev',
      event_name: 'pull_request',
      ref: 'refs/pull/160/merge',
      sha: validMergeSha,
      run_id: '16003',
    })
    const appValidRes = await withApp.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${validCommitJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r11-app-valid',
        repo: { owner: 'pub-org', name: 'app', prNumber: 160, headSha: prHeadSha },
      })),
    })
    expect(appValidRes.status).toBe(201)
  })

  it('round 11 (blocker 2): rejects daemon events and never publishes webhook results for unassigned queued jobs', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const webhookSecret = 'whsec-round11-unassigned'
    const baseSha = 'b'.repeat(40)
    const headSha = 'a'.repeat(40)
    const postedComments: string[] = []
    const patchedChecks: unknown[] = []

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined

      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r11_unassigned',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/161')) {
        return new Response(JSON.stringify({
          number: 161,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: headSha, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes('/compare/')) {
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+x' }],
        }), { status: 200 })
      }
      if (method === 'POST' && url.pathname === '/graphql') {
        return new Response(JSON.stringify({
          data: { repository: { defaultBranchRef: { name: 'main', target: { oid: baseSha } } } },
        }), { status: 200 })
      }
      if (method === 'POST' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: 161001 }), { status: 201 })
      if (method === 'PATCH' && url.pathname.includes('/check-runs/')) {
        patchedChecks.push(parsedBody)
        return new Response(JSON.stringify({ status: 'completed' }), { status: 200 })
      }
      if (method === 'POST' && url.pathname.includes('/comments')) {
        postedComments.push(String((parsedBody as { body?: string })?.body ?? ''))
        return new Response(JSON.stringify({ id: 161101 }), { status: 201 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })

    // Connect an authenticated daemon and put it into draining mode so the job stays queued with daemon_id = NULL!
    const rogueDaemon = await h.connectDaemon({
      daemonId: 'daemon-rogue',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })
    await rogueDaemon.send({ _tag: 'DaemonDrain' })

    const prBody = JSON.stringify({
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 161,
        draft: false,
        head: { sha: headSha, repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: baseSha, repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    expect((await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-r11-queued-161',
        'x-hub-signature-256': await signGitHubWebhookPayload(prBody, webhookSecret),
      },
      body: prBody,
    })).status).toBe(202)
    await h.flushWaitUntil('default')

    const jobRowBefore = h.getDo('default').db.prepare('SELECT id, state, daemon_id FROM jobs WHERE id = ?').get('wh_deliv-r11-queued-161') as { id: string, state: string, daemon_id: string | null }
    expect(jobRowBefore).toMatchObject({ id: 'wh_deliv-r11-queued-161', state: 'queued', daemon_id: null })

    // Rogue unassigned daemon tries to inject a proposal + completion for the queued webhook job!
    await rogueDaemon.send({
      _tag: 'DaemonEvent',
      jobId: 'wh_deliv-r11-queued-161',
      event: {
        type: 'job.proposal',
        round: 1,
        proposal: { type: 'post_review', prNumber: 161, event: 'APPROVE', body: 'SPOOFED', comments: [], findings: [] },
      },
    })
    await rogueDaemon.send({
      _tag: 'DaemonEvent',
      jobId: 'wh_deliv-r11-queued-161',
      event: { type: 'job.completed', status: 'succeeded' },
    })
    await h.flushWaitUntil('default')

    expect(rogueDaemon.frames().some(f => f._tag === 'RelayError' && f.jobId === 'wh_deliv-r11-queued-161')).toBe(true)
    const jobRowAfter = h.getDo('default').db.prepare('SELECT state, daemon_id FROM jobs WHERE id = ?').get('wh_deliv-r11-queued-161') as { state: string, daemon_id: string | null }
    expect(jobRowAfter).toEqual({ state: 'queued', daemon_id: null })
    expect(postedComments).toHaveLength(0)
    expect(patchedChecks).toHaveLength(0)
  })

  it('round 11 (blocker 3): rejects out-of-order stale pull_request revision deliveries before preparation while allowing explicit review requests', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const webhookSecret = 'whsec-round11-stale-rev'
    const baseSha = 'b'.repeat(40)
    const oldHead = '1'.repeat(40)
    const newHead = '2'.repeat(40)

    const checkPatches: Record<string, unknown> = {}
    let nextCheckId = 162001
    let compareCalls = 0
    let graphqlCalls = 0

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined

      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r11_stale',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (method === 'GET' && url.pathname.endsWith('/collaborators/harlan-zw/permission'))
        return new Response(JSON.stringify({ permission: 'admin' }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/pulls/162')) {
        return new Response(JSON.stringify({
          number: 162,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: newHead, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes('/compare/')) {
        compareCalls += 1
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+x' }],
        }), { status: 200 })
      }
      if (method === 'POST' && url.pathname === '/graphql') {
        graphqlCalls += 1
        return new Response(JSON.stringify({
          data: { repository: { defaultBranchRef: { name: 'main', target: { oid: baseSha } } } },
        }), { status: 200 })
      }
      if (method === 'POST' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: nextCheckId++ }), { status: 201 })
      if (method === 'PATCH' && url.pathname.includes('/check-runs/')) {
        checkPatches[url.pathname.split('/').pop() ?? ''] = parsedBody
        return new Response(JSON.stringify({ status: 'completed' }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-r11-stale',
      maxConcurrency: 4,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    const sendWh = async (event: string, delivery: string, payload: unknown) => {
      const body = JSON.stringify(payload)
      const res = await h.fetch('/webhooks/github', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': event,
          'x-github-delivery': delivery,
          'x-hub-signature-256': await signGitHubWebhookPayload(body, webhookSecret),
        },
        body,
      })
      expect(res.status).toBe(202)
      await h.flushWaitUntil('default')
    }

    // 1. Newer push delivery (`newHead`) arrives FIRST -> enqueues review!
    await sendWh('pull_request', 'deliv-r11-new-first', {
      action: 'synchronize',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 162,
        draft: false,
        head: { sha: newHead, repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: baseSha, repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    const firstJob = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r11-new-first')!
    expect(firstJob).toBeDefined()
    const firstCheckId = String(firstJob.job.metadata?.checkRunId)
    const compareAfterFirst = compareCalls
    const graphqlAfterFirst = graphqlCalls

    // 2. Out-of-order delayed older push delivery (`oldHead`) arrives SECOND (higher delivery_seq!)
    //    MUST be rejected BEFORE preparation (no compare/graphql/check-run) and MUST NOT supersede `firstJob`!
    await sendWh('pull_request', 'deliv-r11-old-late', {
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 162,
        draft: false,
        head: { sha: oldHead, repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: baseSha, repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    expect(compareCalls).toBe(compareAfterFirst)
    expect(graphqlCalls).toBe(graphqlAfterFirst)
    expect(checkPatches[firstCheckId]).toBeUndefined()
    const firstRowAfterStale = h.getDo('default').db.prepare('SELECT publish_state FROM webhook_jobs WHERE job_id = ?').get(firstJob.job.id) as { publish_state: string }
    expect(firstRowAfterStale.publish_state).toBe('pending')
    expect(daemon.frames().some(f => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r11-old-late')).toBe(false)

    // 3. Explicit `@pulld review` comment still replays cleanly against the live PR head!
    await sendWh('issue_comment', 'deliv-r11-explicit-review', {
      action: 'created',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      issue: { number: 162, pull_request: {} },
      comment: { id: 16299, body: '@pulld review', author_association: 'OWNER' },
    })
    expect(daemon.frames().some(f => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r11-explicit-review')).toBe(true)
  })

  it('round 11 (blocker 4): retries failed pulld:ready label removal through the webhook alarm path', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const webhookSecret = 'whsec-round11-retry-ready'
    const baseSha = 'b'.repeat(40)
    const oldHead = '1'.repeat(40)
    const newHead = '2'.repeat(40)

    let delete163Calls = 0
    let delete164Calls = 0

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r11_retry',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/163')) {
        return new Response(JSON.stringify({
          number: 163,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: newHead, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [{ name: 'pulld:ready' }],
        }), { status: 200 })
      }
      if (method === 'DELETE' && url.pathname.endsWith('/issues/163/labels/pulld%3Aready')) {
        delete163Calls += 1
        if (delete163Calls === 1)
          return new Response(JSON.stringify({ message: 'Internal Server Error' }), { status: 500 })
        return new Response(null, { status: 204 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/164')) {
        return new Response(JSON.stringify({
          number: 164,
          state: 'open',
          draft: false,
          base: { ref: 'main', sha: baseSha },
          head: { sha: newHead, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [{ name: 'pulld:ready' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/issues/164/comments')) {
        return new Response(JSON.stringify([{
          id: 16401,
          user: { login: 'pulld-app[bot]' },
          body: `<!-- pulld:overview:pr-164 -->\n<!-- pulld:reviewed-sha:${oldHead} -->\n<!-- pulld:reviewed-base-sha:${baseSha} -->\n<!-- pulld:reviewed-base:main -->\n🟢 **Ready**`,
        }]), { status: 200 })
      }
      if (method === 'DELETE' && url.pathname.endsWith('/issues/164/labels/pulld%3Aready')) {
        delete164Calls += 1
        if (delete164Calls === 1)
          return new Response(JSON.stringify({ message: 'Service Unavailable' }), { status: 503 })
        // 404 on retry means label was already removed -> treated as success!
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })
      }
      if (method === 'GET' && url.pathname.includes('/compare/')) {
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+x' }],
        }), { status: 200 })
      }
      if (method === 'POST' && url.pathname === '/graphql') {
        return new Response(JSON.stringify({
          data: { repository: { defaultBranchRef: { name: 'main', target: { oid: baseSha } } } },
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/rules/branches/main'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/branches/main'))
        return new Response(JSON.stringify({ protection: { required_status_checks: { contexts: ['ci'] } } }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ total_count: 1, check_runs: [{ id: 1649, name: 'ci', status: 'completed', conclusion: 'success' }] }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/status'))
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: 163001 }), { status: 201 })
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })

    // 4a. pull_request.synchronize: 500 on DELETE pulld:ready -> delivery stays pending for alarm() retry!
    const sync163 = JSON.stringify({
      action: 'synchronize',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 163,
        draft: false,
        head: { sha: newHead, repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: baseSha, repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    expect((await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-r11-retry-163',
        'x-hub-signature-256': await signGitHubWebhookPayload(sync163, webhookSecret),
      },
      body: sync163,
    })).status).toBe(202)
    await h.flushWaitUntil('default')

    const doEntry = h.getDo('default')
    const pending163 = doEntry.db
      .prepare('SELECT state, attempts, next_retry_at FROM webhook_deliveries WHERE delivery_id = ?')
      .get('deliv-r11-retry-163') as { state: string, attempts: number, next_retry_at: number | null }
    expect(pending163.state).toBe('pending')
    expect(pending163.next_retry_at).not.toBeNull()
    expect(delete163Calls).toBe(1)

    doEntry.db.prepare('UPDATE webhook_deliveries SET next_retry_at = ? WHERE delivery_id = ?').run(Date.now() - 1000, 'deliv-r11-retry-163')
    await doEntry.relay.alarm()
    const done163 = doEntry.db
      .prepare('SELECT state, attempts FROM webhook_deliveries WHERE delivery_id = ?')
      .get('deliv-r11-retry-163') as { state: string, attempts: number }
    expect(done163.state).toBe('processed')
    expect(delete163Calls).toBe(2)

    // 4b. check_suite.completed: 503 on DELETE pulld:ready -> retries via alarm() and succeeds on 404!
    const suite164 = JSON.stringify({
      action: 'completed',
      repository: { full_name: 'harlan-zw/pulld' },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      check_suite: { id: 1641, head_sha: newHead, conclusion: 'success', pull_requests: [{ number: 164 }] },
    })
    expect((await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'check_suite',
        'x-github-delivery': 'deliv-r11-retry-164',
        'x-hub-signature-256': await signGitHubWebhookPayload(suite164, webhookSecret),
      },
      body: suite164,
    })).status).toBe(202)
    await h.flushWaitUntil('default')

    const pending164 = doEntry.db
      .prepare('SELECT state, next_retry_at FROM webhook_deliveries WHERE delivery_id = ?')
      .get('deliv-r11-retry-164') as { state: string, next_retry_at: number | null }
    expect(pending164.state).toBe('pending')
    expect(pending164.next_retry_at).not.toBeNull()
    expect(delete164Calls).toBe(1)

    doEntry.db.prepare('UPDATE webhook_deliveries SET next_retry_at = ? WHERE delivery_id = ?').run(Date.now() - 1000, 'deliv-r11-retry-164')
    await doEntry.relay.alarm()
    const done164 = doEntry.db
      .prepare('SELECT state FROM webhook_deliveries WHERE delivery_id = ?')
      .get('deliv-r11-retry-164') as { state: string }
    expect(done164.state).toBe('processed')
    expect(delete164Calls).toBe(2)
  })

  it('round 12 (findings 1 & 2): preserves explicit INPUT_ALLOW_PUSH_TO_PR_BRANCH=false over base policy and requires verifier for Plane 2 repair patches', async () => {
    const workflowYaml = await readFile(join(process.cwd(), '.github/workflows/pulld-exec.yml'), 'utf8')
    expect(workflowYaml).toContain('INPUT_REQUIRE_VERIFY: \'true\'')

    const repoDir = await mkdtemp(join(tmpdir(), 'pulld-r12-plane2-'))
    try {
      await writeFile(join(repoDir, '.pulld.yaml'), 'allowPushToPrBranch: true\n', 'utf8')
      const gitEnv = {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      }
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, env: gitEnv, stdio: 'ignore' })
      execFileSync('git', ['add', '.pulld.yaml'], { cwd: repoDir, env: gitEnv, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'base'], { cwd: repoDir, env: gitEnv, stdio: 'ignore' })
      const baseCommitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, env: gitEnv, encoding: 'utf8' }).trim()

      // Finding 2: Plane 2 repair with INPUT_REQUIRE_VERIFY=true and NO verifier (neither input nor .pulld.yaml) MUST fail closed!
      const noVerifyRes = await runActionFromEnv(
        {
          INPUT_RELAY_URL: RELAY_ORIGIN,
          PULLD_CLIENT_TOKEN: 'tok-r12',
          GITHUB_REPOSITORY: 'harlan-zw/pulld',
          GITHUB_SHA: baseCommitSha,
          GITHUB_EVENT_NAME: 'workflow_dispatch',
          INPUT_TRIGGER: 'repair',
          INPUT_PROMPT: 'Repair PR #170',
          INPUT_ALLOWED_OUTPUTS: 'propose_patch,comment',
          INPUT_PR_NUMBER: '170',
          INPUT_BASE_REF: 'main',
          INPUT_REQUIRE_VERIFY: 'true',
          INPUT_ALLOW_PUSH_TO_PR_BRANCH: 'false',
          INPUT_SKIP_SNAPSHOT: 'true',
        },
        {
          workspaceDir: repoDir,
          onLog: () => {},
          fetch: async () => new Response(JSON.stringify({}), { status: 200 }),
        },
      )
      expect(noVerifyRes._tag).toBe('Err')
      if (noVerifyRes._tag === 'Err')
        expect(noVerifyRes.error.message.toLowerCase()).toContain('verify')

      // Finding 1: Explicit INPUT_ALLOW_PUSH_TO_PR_BRANCH='false' MUST NOT be overridden by trusted base `.pulld.yaml` (`allowPushToPrBranch: true`)!
      const makeActionWs = (proposals: unknown[]) => {
        return () => {
          const listeners = new Map<string, Array<(ev: unknown) => void>>()
          const wsObj = {
            readyState: 1,
            addEventListener(type: string, fn: (ev: unknown) => void) {
              const list = listeners.get(type) ?? []
              list.push(fn)
              listeners.set(type, list)
            },
            send(raw: string) {
              const msg = JSON.parse(raw) as { _tag?: string, jobId?: string }
              if (msg._tag === 'ClientSubscribe' && msg.jobId) {
                queueMicrotask(() => {
                  const emit = (frame: unknown) => {
                    for (const fn of listeners.get('message') ?? [])
                      fn({ data: JSON.stringify(frame) })
                  }
                  let seq = 2
                  for (const proposal of proposals) {
                    emit({
                      _tag: 'RelayEvent',
                      event: { seq: seq++, ts: Date.now(), jobId: msg.jobId, type: 'job.proposal', round: 1, proposal },
                    })
                  }
                  emit({
                    _tag: 'RelayEvent',
                    event: { seq: seq++, ts: Date.now(), jobId: msg.jobId, type: 'job.completed', status: 'succeeded' },
                  })
                })
              }
            },
            close() {},
          }
          queueMicrotask(() => {
            for (const fn of listeners.get('open') ?? [])
              fn({})
          })
          return wsObj
        }
      }

      const verifyLogs: string[] = []
      const directPushPublishes: unknown[] = []
      const repairNoPushRes = await runActionFromEnv(
        {
          INPUT_RELAY_URL: RELAY_ORIGIN,
          PULLD_CLIENT_TOKEN: 'tok-r12',
          GITHUB_REPOSITORY: 'harlan-zw/pulld',
          GITHUB_SHA: baseCommitSha,
          GITHUB_EVENT_NAME: 'workflow_dispatch',
          INPUT_TRIGGER: 'repair',
          INPUT_PROMPT: 'Verify patch on PR #170',
          INPUT_ALLOWED_OUTPUTS: 'propose_patch,comment',
          INPUT_PR_NUMBER: '170',
          INPUT_BASE_REF: 'main',
          INPUT_ALLOW_PUSH_TO_PR_BRANCH: 'false',
          INPUT_VERIFY: 'echo ok',
          INPUT_REQUIRE_VERIFY: 'true',
          INPUT_SKIP_SNAPSHOT: 'true',
          INPUT_WAIT_FOR_DAEMON_SEC: '5',
        },
        {
          workspaceDir: repoDir,
          requirePatchTargetPrNumber: 170,
          onLog: line => verifyLogs.push(line),
          createWebSocket: makeActionWs([{
            type: 'propose_patch',
            title: 'Verify fix',
            body: 'Fixes PR #170',
            targetPrNumber: 170,
            diff: 'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-a\n+b\n',
          }]),
          runVerify: async () => ({ passed: true, exitCode: 0, output: 'ok' }),
          publisher: {
            publish: async () => ({ _tag: 'Ok', value: { type: 'propose_patch', branch: 'pulld/fix', prNumber: 171, url: 'https://github.com/harlan-zw/pulld/pull/171', created: true, draft: false } }),
            publishAll: async (proposals) => {
              directPushPublishes.push(...proposals)
              return { _tag: 'Ok', value: [{ type: 'propose_patch', branch: 'pulld/fix', prNumber: 171, url: 'https://github.com/harlan-zw/pulld/pull/171', created: true, draft: false }] }
            },
          },
          fetch: async (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
            if (url.endsWith('/v1/jobs') && init?.method === 'POST') {
              const spec = JSON.parse(String(init.body)) as JobSpec
              return new Response(JSON.stringify({ id: spec.id, state: 'running', connectedWorkers: 1 }), { status: 201 })
            }
            return new Response(JSON.stringify({}), { status: 200 })
          },
        },
      )
      expect(repairNoPushRes._tag).toBe('Ok')
      // Direct push to PR branch MUST be blocked despite trusted base `.pulld.yaml` setting `allowPushToPrBranch: true`!
      expect(directPushPublishes).toHaveLength(0)
      if (repairNoPushRes._tag === 'Ok') {
        expect(repairNoPushRes.value.verifyRounds[0]?.passed).toBe(false)
        expect(repairNoPushRes.value.verifyRounds[0]?.outputTail).toContain('allowPushToPrBranch is disabled')
      }

      // Finding 2b (`src/action.ts:3837`): Even for non-repair `manual` trigger, `INPUT_REQUIRE_VERIFY=true` without a verify command
      // MUST refuse unverified `propose_patch` proposals instead of accepting them after policy validation alone!
      const unverifiedLogs: string[] = []
      const unverifiedPublishes: unknown[] = []
      const manualNoVerifyRes = await runActionFromEnv(
        {
          INPUT_RELAY_URL: RELAY_ORIGIN,
          PULLD_CLIENT_TOKEN: 'tok-r12',
          GITHUB_REPOSITORY: 'harlan-zw/pulld',
          GITHUB_SHA: baseCommitSha,
          GITHUB_EVENT_NAME: 'workflow_dispatch',
          INPUT_TRIGGER: 'manual',
          INPUT_PROMPT: 'Run task on PR #170',
          INPUT_ALLOWED_OUTPUTS: 'propose_patch,comment',
          INPUT_PR_NUMBER: '170',
          INPUT_BASE_REF: 'main',
          INPUT_ALLOW_PUSH_TO_PR_BRANCH: 'false',
          INPUT_REQUIRE_VERIFY: 'true',
          INPUT_SKIP_SNAPSHOT: 'true',
          INPUT_WAIT_FOR_DAEMON_SEC: '5',
        },
        {
          workspaceDir: repoDir,
          onLog: line => unverifiedLogs.push(line),
          createWebSocket: makeActionWs([{
            type: 'propose_patch',
            title: 'Unverified patch',
            body: 'No verify ran',
            diff: 'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-a\n+b\n',
          }]),
          publisher: {
            publish: async () => ({ _tag: 'Ok', value: { type: 'propose_patch', branch: 'pulld/fix', prNumber: 172, url: 'https://github.com/harlan-zw/pulld/pull/172', created: true, draft: false } }),
            publishAll: async (proposals) => {
              unverifiedPublishes.push(...proposals)
              return { _tag: 'Ok', value: [{ type: 'propose_patch', branch: 'pulld/fix', prNumber: 172, url: 'https://github.com/harlan-zw/pulld/pull/172', created: true, draft: false }] }
            },
          },
          fetch: async (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
            if (url.endsWith('/v1/jobs') && init?.method === 'POST') {
              const spec = JSON.parse(String(init.body)) as JobSpec
              return new Response(JSON.stringify({ id: spec.id, state: 'running', connectedWorkers: 1 }), { status: 201 })
            }
            return new Response(JSON.stringify({}), { status: 200 })
          },
        },
      )
      expect(manualNoVerifyRes._tag).toBe('Ok')
      expect(unverifiedPublishes).toHaveLength(0)
      expect(unverifiedLogs.some(l => l.includes('Refusing unverified patch proposal'))).toBe(true)
    }
    finally {
      await rm(repoDir, { recursive: true, force: true })
    }
  })

  it('round 12 (finding 4): requires assignment proof on reconnect resume and daemon events so same-pool peers cannot hijack running webhook jobs', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const webhookSecret = 'whsec-round12-hijack'
    const tenantSecret = 'mt-secret-r12-hijack'
    const baseSha = 'b'.repeat(40)
    const headSha = 'a'.repeat(40)
    const postedComments: string[] = []

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined

      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r12_hijack',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'tenant-hijack/repo' }],
        }), { status: 201 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/171')) {
        return new Response(JSON.stringify({
          number: 171,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: headSha, repo: { full_name: 'tenant-hijack/repo' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes('/compare/')) {
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+x' }],
        }), { status: 200 })
      }
      if (method === 'POST' && url.pathname === '/graphql') {
        return new Response(JSON.stringify({
          data: { repository: { defaultBranchRef: { name: 'main', target: { oid: baseSha } } } },
        }), { status: 200 })
      }
      if (method === 'POST' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: 171001 }), { status: 201 })
      if (method === 'POST' && url.pathname.includes('/comments')) {
        postedComments.push(String((parsedBody as { body?: string })?.body ?? ''))
        return new Response(JSON.stringify({ id: 171101 }), { status: 201 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_RELAY_MODE: 'multi_tenant',
      PULLD_TENANT_SIGNING_SECRET: tenantSecret,
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })

    const poolToken = await signTenantDaemonToken({
      ownerId: '17101',
      ownerLogin: 'tenant-hijack',
      pool: 'team-hijack',
      iat: Math.floor(Date.now() / 1000) - 5,
    }, tenantSecret)

    const victim = await h.connectDaemon({
      daemonId: 'daemon-victim-r12',
      token: poolToken,
      ownerId: '17101',
      pool: 'team-hijack',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    const prBody = JSON.stringify({
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'tenant-hijack/repo', default_branch: 'main', owner: { id: 17101, login: 'tenant-hijack' } },
      sender: { login: 'tenant-hijack', type: 'User' },
      pull_request: {
        number: 171,
        draft: false,
        head: { sha: headSha, repo: { full_name: 'tenant-hijack/repo' } },
        base: { ref: 'main', sha: baseSha, repo: { full_name: 'tenant-hijack/repo' } },
      },
    })
    expect((await h.fetch('/webhooks/github?pool=team-hijack', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-r12-hijack-171',
        'x-hub-signature-256': await signGitHubWebhookPayload(prBody, webhookSecret),
      },
      body: prBody,
    })).status).toBe(202)
    await h.flushWaitUntil(deriveTenantDoName('17101', 'team-hijack'))

    const assigned = victim.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign')!
    expect(assigned).toBeDefined()
    expect(assigned.snapshotToken).toBeTruthy()

    // Attacker holding the SAME pool token tries to connect with `daemonId: 'daemon-victim-r12'` and `activeJobIds: [assigned.job.id]` WITHOUT `activeJobTokens`!
    const attacker = await h.connectDaemon({
      daemonId: 'daemon-victim-r12',
      token: poolToken,
      ownerId: '17101',
      pool: 'team-hijack',
      activeJobIds: [assigned.job.id],
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })
    // Attacker MUST be rejected (cannot evict live victim or resume without assignment token)!
    expect(attacker.frames().some(f => f._tag === 'RelayError')).toBe(true)
    expect(victim.client.readyState).toBe(WebSocket.OPEN)

    // Attacker tries to submit proposal + completion anyway -> MUST be ignored/rejected and NEVER publish!
    await attacker.send({
      _tag: 'DaemonEvent',
      jobId: assigned.job.id,
      event: { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 171, event: 'APPROVE', body: 'HIJACKED', comments: [], findings: [] } },
    })
    await attacker.send({
      _tag: 'DaemonEvent',
      jobId: assigned.job.id,
      event: { type: 'job.completed', status: 'succeeded' },
    })
    await h.flushWaitUntil(deriveTenantDoName('17101', 'team-hijack'))
    expect(postedComments).toHaveLength(0)

    // Legitimate victim reconnects WITH `activeJobTokens` proof -> resumes and completes cleanly!
    await victim.close(1006, 'network blip')
    const victimReconnected = await h.connectDaemon({
      daemonId: 'daemon-victim-r12',
      token: poolToken,
      ownerId: '17101',
      pool: 'team-hijack',
      activeJobIds: [assigned.job.id],
      activeJobTokens: { [assigned.job.id]: assigned.snapshotToken! },
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })
    expect(victimReconnected.frames().some(f => f._tag === 'RelayWelcome')).toBe(true)
    await victimReconnected.send({
      _tag: 'DaemonEvent',
      jobId: assigned.job.id,
      assignmentToken: assigned.snapshotToken!,
      event: { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 171, event: 'COMMENT', body: 'Legit review.', comments: [], findings: [] } },
    })
    await victimReconnected.send({
      _tag: 'DaemonEvent',
      jobId: assigned.job.id,
      assignmentToken: assigned.snapshotToken!,
      event: { type: 'job.completed', status: 'succeeded' },
    })
    await h.flushWaitUntil(deriveTenantDoName('17101', 'team-hijack'))
    expect(postedComments).toHaveLength(1)
  })

  it('round 12 (findings 5 & 6): propagates PR status label write failures for retry and serializes concurrent PR publications', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const webhookSecret = 'whsec-round12-labels-serial'
    const baseSha = 'b'.repeat(40)
    const head1 = '1'.repeat(40)
    const head2 = '2'.repeat(40)

    let addLabel172Calls = 0
    let deleteLabel172Calls = 0
    let pr173LiveHead = head1
    const pr173OverviewWrites: string[] = []
    let releaseFirstPublish!: () => void
    let markFirstPublishEntered!: () => void
    const firstPublishGate = new Promise<void>((resolve) => {
      releaseFirstPublish = resolve
    })
    const firstPublishEntered = new Promise<void>((resolve) => {
      markFirstPublishEntered = resolve
    })
    let pr173ReviewGetCalls = 0

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined

      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r12_labels',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      // PR #172: check_suite.completed updates label from pulld:working -> pulld:ready; label writes fail on attempt 1!
      if (method === 'GET' && url.pathname.endsWith('/pulls/172')) {
        return new Response(JSON.stringify({
          number: 172,
          state: 'open',
          draft: false,
          base: { ref: 'main', sha: baseSha },
          head: { sha: head1, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [{ name: 'pulld:working' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/issues/172/comments')) {
        return new Response(JSON.stringify([{
          id: 17201,
          user: { login: 'pulld-app[bot]' },
          body: `<!-- pulld:overview:pr-172 -->\n<!-- pulld:reviewed-sha:${head1} -->\n<!-- pulld:reviewed-base-sha:${baseSha} -->\n<!-- pulld:reviewed-base:main -->\n🟢 **Ready**`,
        }]), { status: 200 })
      }
      if (method === 'DELETE' && url.pathname.endsWith('/issues/172/labels/pulld%3Aworking')) {
        deleteLabel172Calls += 1
        if (deleteLabel172Calls === 1)
          return new Response(JSON.stringify({ message: 'Transient error' }), { status: 500 })
        return new Response(null, { status: 204 })
      }
      if (method === 'POST' && url.pathname.endsWith('/issues/172/labels')) {
        addLabel172Calls += 1
        if (addLabel172Calls === 1)
          return new Response(JSON.stringify({ message: 'Service Unavailable' }), { status: 503 })
        return new Response(JSON.stringify([{ name: 'pulld:ready' }]), { status: 200 })
      }
      // PR #173: concurrent publications serialized per PR so newer head2 always wins!
      if (method === 'GET' && url.pathname.endsWith('/pulls/173')) {
        return new Response(JSON.stringify({
          number: 173,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: pr173LiveHead, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/issues/173/comments')) {
        pr173ReviewGetCalls += 1
        // The first read asks for earlier problems, before the job starts. The second one belongs to the publication.
        if (pr173ReviewGetCalls === 2) {
          markFirstPublishEntered()
          await firstPublishGate
        }
        return new Response(JSON.stringify([]), { status: 200 })
      }
      if (method === 'POST' && url.pathname.endsWith('/issues/173/comments')) {
        pr173OverviewWrites.push(String((parsedBody as { body?: string })?.body ?? ''))
        return new Response(JSON.stringify({ id: 173100 + pr173OverviewWrites.length }), { status: 201 })
      }
      if (method === 'GET' && url.pathname.includes('/compare/')) {
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+x' }],
        }), { status: 200 })
      }
      if (method === 'POST' && url.pathname === '/graphql') {
        return new Response(JSON.stringify({
          data: { repository: { defaultBranchRef: { name: 'main', target: { oid: baseSha } } } },
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/rules/branches/main'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/branches/main'))
        return new Response(JSON.stringify({ protection: { required_status_checks: { contexts: ['ci'] } } }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ total_count: 1, check_runs: [{ id: 1729, name: 'ci', status: 'completed', conclusion: 'success' }] }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/status'))
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: 173001 }), { status: 201 })
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-r12-serial',
      maxConcurrency: 4,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    // 5a. check_suite.completed: DELETE 500 -> pending -> alarm() retry -> POST 503 -> pending -> alarm() retry -> processed!
    const suite172 = JSON.stringify({
      action: 'completed',
      repository: { full_name: 'harlan-zw/pulld' },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      check_suite: { id: 1721, head_sha: head1, conclusion: 'success', pull_requests: [{ number: 172 }] },
    })
    expect((await h.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'check_suite',
        'x-github-delivery': 'deliv-r12-suite-172',
        'x-hub-signature-256': await signGitHubWebhookPayload(suite172, webhookSecret),
      },
      body: suite172,
    })).status).toBe(202)
    await h.flushWaitUntil('default')

    const doEntry = h.getDo('default')
    const afterDeleteFail = doEntry.db.prepare('SELECT state FROM webhook_deliveries WHERE delivery_id = ?').get('deliv-r12-suite-172') as { state: string }
    expect(afterDeleteFail.state).toBe('pending')

    // Retry 2: DELETE succeeds (204), POST fails (503) -> stays pending!
    doEntry.db.prepare('UPDATE webhook_deliveries SET next_retry_at = ? WHERE delivery_id = ?').run(Date.now() - 1000, 'deliv-r12-suite-172')
    await doEntry.relay.alarm()
    const afterAddFail = doEntry.db.prepare('SELECT state FROM webhook_deliveries WHERE delivery_id = ?').get('deliv-r12-suite-172') as { state: string }
    expect(afterAddFail.state).toBe('pending')

    // Retry 3: POST succeeds (200) -> processed!
    doEntry.db.prepare('UPDATE webhook_deliveries SET next_retry_at = ? WHERE delivery_id = ?').run(Date.now() - 1000, 'deliv-r12-suite-172')
    await doEntry.relay.alarm()
    const afterAllOk = doEntry.db.prepare('SELECT state FROM webhook_deliveries WHERE delivery_id = ?').get('deliv-r12-suite-172') as { state: string }
    expect(afterAllOk.state).toBe('processed')

    // 6. Concurrent PR #173 publications: older job enters publish first and pauses, newer job completes while older is in flight;
    //    per-PR serialization ensures newer head2's review ALWAYS writes AFTER older job finishes (never overwritten by head1)!
    const postPr173 = async (delivery: string, headSha: string, action: 'opened' | 'synchronize', flush = true) => {
      const body = JSON.stringify({
        action,
        installation: { id: 999 },
        repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
        sender: { login: 'harlan-zw', type: 'User' },
        pull_request: {
          number: 173,
          draft: false,
          head: { sha: headSha, repo: { full_name: 'harlan-zw/pulld' } },
          base: { ref: 'main', sha: baseSha, repo: { full_name: 'harlan-zw/pulld' } },
        },
      })
      expect((await h.fetch('/webhooks/github', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-github-delivery': delivery,
          'x-hub-signature-256': await signGitHubWebhookPayload(body, webhookSecret),
        },
        body,
      })).status).toBe(202)
      if (flush)
        await h.flushWaitUntil('default')
    }

    await postPr173('deliv-r12-pr173-v1', head1, 'opened')
    const job1 = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r12-pr173-v1')!
    await daemon.send({ _tag: 'DaemonEvent', jobId: job1.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r12-serial', backend: 'claude' } })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: job1.job.id,
      event: { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 173, event: 'COMMENT', body: 'OLD REVIEW V1', comments: [], findings: [] } },
    })
    // Trigger job1 publication (pauses inside GET /issues/173/comments!)
    await daemon.send({ _tag: 'DaemonEvent', jobId: job1.job.id, event: { type: 'job.completed', status: 'succeeded' } })
    await firstPublishEntered

    // Meanwhile head2 arrives, runs, and completes while job1 is STILL paused in publish!
    pr173LiveHead = head2
    await postPr173('deliv-r12-pr173-v2', head2, 'synchronize', false)
    for (let i = 0; i < 40 && !daemon.frames().some(f => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r12-pr173-v2'); i++)
      await new Promise(resolve => setTimeout(resolve, 5))
    const job2 = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.metadata?.deliveryId === 'deliv-r12-pr173-v2')!
    expect(job2).toBeDefined()
    await daemon.send({ _tag: 'DaemonEvent', jobId: job2.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r12-serial', backend: 'claude' } })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: job2.job.id,
      event: { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 173, event: 'COMMENT', body: 'NEW REVIEW V2', comments: [], findings: [] } },
    })
    await daemon.send({ _tag: 'DaemonEvent', jobId: job2.job.id, event: { type: 'job.completed', status: 'succeeded' } })

    // Because publications are serialized per PR, job2 MUST NOT have written before job1 released!
    expect(pr173OverviewWrites).toHaveLength(0)

    releaseFirstPublish()
    await h.flushWaitUntil('default')

    // The final overview written for PR #173 MUST belong to head2 (NEW REVIEW V2), NEVER overwritten by head1!
    expect(pr173OverviewWrites.length).toBeGreaterThanOrEqual(1)
    expect(pr173OverviewWrites.at(-1)).toContain(`<!-- pulld:reviewed-sha:${head2} -->`)
  })

  it('round 13 (blockers 2, 3, 4 & 5): strips client overlay metadata, enforces strict pull_request OIDC merge-parent proof, isolates fallback identity, and compares literal base branch names', async () => {
    const jwksUrl = 'https://jwks-r13.example.test/jwks'
    const { privateKey: oidcPriv, publicKey: oidcPub } = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    )
    const publicJwk = await crypto.subtle.exportKey('jwk', oidcPub)
    const kid = 'kid-r13'
    const { privateKey: appPriv } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = appPriv.export({ type: 'pkcs8', format: 'pem' }).toString()
    const webhookSecret = 'whsec-round13-all'

    const baseSha = 'b'.repeat(40)
    const headSha = 'a'.repeat(40)
    const unverifiedMergeSha = '8'.repeat(40)
    let fallbackHold!: () => void
    let markFallbackStarted!: () => void
    const fallbackGate = new Promise<void>((resolve) => {
      fallbackHold = resolve
    })
    const fallbackStarted = new Promise<void>((resolve) => {
      markFallbackStarted = resolve
    })
    const pr180Deletes: string[] = []
    const pr180LabelPosts: unknown[] = []
    let pr181LiveBaseRef = 'main'
    const pr181PostedComments: string[] = []

    const signOidc = async (claims: Record<string, unknown>): Promise<string> => {
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url')
      const payload = Buffer.from(JSON.stringify({
        iss: DEFAULT_GITHUB_OIDC_ISSUER,
        aud: RELAY_ORIGIN,
        exp: Math.floor(Date.now() / 1000) + 300,
        iat: Math.floor(Date.now() / 1000) - 5,
        nbf: Math.floor(Date.now() / 1000) - 5,
        ...claims,
      })).toString('base64url')
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', oidcPriv, new TextEncoder().encode(`${header}.${payload}`))
      return `${header}.${payload}.${Buffer.from(sig).toString('base64url')}`
    }

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined

      if (url.toString() === jwksUrl) {
        return new Response(JSON.stringify({ keys: [{ ...publicJwk, kid, use: 'sig', alg: 'RS256' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.hostname === 'api.anthropic.com') {
        markFallbackStarted()
        await fallbackGate
        return new Response(JSON.stringify({
          content: [{ type: 'text', text: JSON.stringify({ proposals: [{ type: 'comment', body: 'ok' }] }) }],
          usage: { input_tokens: 10, output_tokens: 10 },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r13_tok',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      // Blocker 5a: PR #180 retargeted from `main` to literal branch `origin/main`!
      if (method === 'GET' && url.pathname.endsWith('/pulls/180')) {
        return new Response(JSON.stringify({
          number: 180,
          state: 'open',
          draft: false,
          base: { ref: 'origin/main', sha: baseSha },
          head: { sha: headSha, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [{ name: 'pulld:ready' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/issues/180/comments')) {
        return new Response(JSON.stringify([{
          id: 18001,
          user: { login: 'pulld-app[bot]' },
          body: `<!-- pulld:overview:pr-180 -->\n<!-- pulld:reviewed-sha:${headSha} -->\n<!-- pulld:reviewed-base-sha:${baseSha} -->\n<!-- pulld:reviewed-base:main -->\n🟢 **Ready**`,
        }]), { status: 200 })
      }
      if (method === 'DELETE' && url.pathname.includes('/issues/180/labels/')) {
        pr180Deletes.push(url.pathname)
        return new Response(null, { status: 204 })
      }
      if (method === 'POST' && url.pathname.endsWith('/issues/180/labels')) {
        pr180LabelPosts.push(parsedBody)
        return new Response(JSON.stringify([]), { status: 200 })
      }
      // Blocker 5b: PR #181 reviewed against `main`, then retargeted to literal `origin/main` before publish!
      if (method === 'GET' && url.pathname.endsWith('/pulls/181')) {
        return new Response(JSON.stringify({
          number: 181,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: pr181LiveBaseRef, sha: baseSha },
          head: { sha: headSha, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes('/compare/')) {
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+x' }],
        }), { status: 200 })
      }
      if (method === 'POST' && url.pathname === '/graphql') {
        return new Response(JSON.stringify({
          data: { repository: { defaultBranchRef: { name: 'main', target: { oid: baseSha } } } },
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes('/rules/branches/'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'GET' && url.pathname.includes('/branches/'))
        return new Response(JSON.stringify({ protection: { required_status_checks: { contexts: ['ci'] } } }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ total_count: 1, check_runs: [{ id: 1809, name: 'ci', status: 'completed', conclusion: 'success' }] }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/status'))
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: 181001 }), { status: 201 })
      if (method === 'POST' && url.pathname.endsWith('/issues/181/comments')) {
        pr181PostedComments.push(String((parsedBody as { body?: string })?.body ?? ''))
        return new Response(JSON.stringify({ id: 181101 }), { status: 201 })
      }
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })
    })

    // Blocker 2: Client POST /v1/jobs strips relay-only overlay metadata (`webhookOrigin`, `trustedOverlay`, `stripTopLevelDir`)
    const hOverlay = await createDoHarness({})
    const daemonOverlay = await hOverlay.connectDaemon({
      daemonId: 'daemon-r13-overlay',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })
    const clientSubmit = await hOverlay.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r13-strip-overlay',
        metadata: {
          webhookOrigin: true,
          stripTopLevelDir: true,
          trustedOverlay: { 'AGENTS.md': '# POISONED BY CLIENT' },
          prDiff: 'diff --git a/a.ts b/a.ts\n+1\n',
        },
      })),
    })
    expect(clientSubmit.status).toBe(201)
    const assignedOverlay = daemonOverlay.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.id === 'job-r13-strip-overlay')!
    expect(assignedOverlay).toBeDefined()
    expect(assignedOverlay.job.metadata?.webhookOrigin).toBeUndefined()
    expect(assignedOverlay.job.metadata?.stripTopLevelDir).toBeUndefined()
    expect(assignedOverlay.job.metadata?.trustedOverlay).toBeUndefined()
    expect(assignedOverlay.job.metadata?.prDiff).toBe('diff --git a/a.ts b/a.ts\n+1\n')

    // Blocker 3: Single-tenant standalone pull_request OIDC with prNumber requires signed merge SHA + second-parent proof (never bypass!)
    const hOidc = await createDoHarness({
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_OIDC_ALLOWED_REPOS: 'harlan-zw/pulld',
      PULLD_OIDC_JWKS_URL: jwksUrl,
    })
    const noShaJwt = await signOidc({
      sub: 'repo:harlan-zw/pulld:pull_request',
      repository: 'harlan-zw/pulld',
      repository_owner: 'harlan-zw',
      actor: 'harlan-zw',
      event_name: 'pull_request',
      ref: 'refs/pull/182/merge',
      run_id: '1820',
    })
    const noShaRes = await hOidc.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${noShaJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r13-no-sha',
        repo: { owner: 'harlan-zw', name: 'pulld', prNumber: 182, headSha },
      })),
    })
    expect(noShaRes.status).toBe(403)

    // In multi-tenant mode without App auth, unverified 404 merge commit STILL fails closed (403)
    const hMtOidc = await createDoHarness({
      PULLD_RELAY_MODE: 'multi_tenant',
      PULLD_TENANT_SIGNING_SECRET: 'mt-secret-r13-exact',
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_OIDC_JWKS_URL: jwksUrl,
    })
    const exactUnverifiedJwt = await signOidc({
      sub: 'repo:harlan-zw/pulld:pull_request',
      repository: 'harlan-zw/pulld',
      repository_owner: 'harlan-zw',
      repository_owner_id: '5326365',
      actor: 'harlan-zw',
      event_name: 'pull_request',
      ref: 'refs/pull/182/merge',
      sha: unverifiedMergeSha,
      run_id: '1821',
    })
    const exactUnverifiedRes = await hMtOidc.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${exactUnverifiedJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r13-exact-unverified',
        repo: { owner: 'harlan-zw', name: 'pulld', prNumber: 182, headSha: unverifiedMergeSha },
      })),
    })
    expect(exactUnverifiedRes.status).toBe(403)

    // Blocker 4: Reserved `relay-fallback` daemonId cannot connect over WS or hijack running Worker fallback jobs!
    const hFallback = await createDoHarness({
      PULLD_FALLBACK_API_KEY: 'sk-ant-r13',
      PULLD_FALLBACK_PROVIDER: 'anthropic',
    })
    const fbRes = await hFallback.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-r13-fallback-owned',
        allowedOutputs: ['comment'],
      })),
    })
    expect(fbRes.status).toBe(201)
    await fallbackStarted

    const spoofFallback = await hFallback.connectDaemon({
      daemonId: 'relay-fallback',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })
    expect(spoofFallback.frames().some(f => f._tag === 'RelayError')).toBe(true)
    expect(spoofFallback.client.readyState).toBe(WebSocket.CLOSED)
    fallbackHold()
    await hFallback.flushWaitUntil('default')

    // Blocker 5: Literal base branch comparison (`origin/main` !== `main`) in BOTH check_suite.completed AND publishWebhookJobOutputs!
    const hBranch = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    const suite180 = JSON.stringify({
      action: 'completed',
      repository: { full_name: 'harlan-zw/pulld' },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      check_suite: { id: 1801, head_sha: headSha, conclusion: 'success', pull_requests: [{ number: 180 }] },
    })
    expect((await hBranch.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'check_suite',
        'x-github-delivery': 'deliv-r13-suite-180',
        'x-hub-signature-256': await signGitHubWebhookPayload(suite180, webhookSecret),
      },
      body: suite180,
    })).status).toBe(202)
    await hBranch.flushWaitUntil('default')
    // Overview reviewed `main`, live PR targets literal `origin/main` -> stale `pulld:ready` MUST be cleared and never re-added!
    expect(pr180Deletes).toContain('/repos/harlan-zw/pulld/issues/180/labels/pulld%3Aready')
    expect(pr180LabelPosts).toHaveLength(0)

    const daemonBranch = await hBranch.connectDaemon({
      daemonId: 'daemon-r13-branch',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })
    const pr181Body = JSON.stringify({
      action: 'opened',
      installation: { id: 999 },
      repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
      sender: { login: 'harlan-zw', type: 'User' },
      pull_request: {
        number: 181,
        draft: false,
        head: { sha: headSha, repo: { full_name: 'harlan-zw/pulld' } },
        base: { ref: 'main', sha: baseSha, repo: { full_name: 'harlan-zw/pulld' } },
      },
    })
    expect((await hBranch.fetch('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'deliv-r13-pr-181',
        'x-hub-signature-256': await signGitHubWebhookPayload(pr181Body, webhookSecret),
      },
      body: pr181Body,
    })).status).toBe(202)
    await hBranch.flushWaitUntil('default')

    const job181 = daemonBranch.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.repo.prNumber === 181)!
    // Retarget PR #181 from `main` to literal `origin/main` before publication!
    pr181LiveBaseRef = 'origin/main'
    await daemonBranch.send({ _tag: 'DaemonEvent', jobId: job181.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r13-branch', backend: 'claude' } })
    await daemonBranch.send({
      _tag: 'DaemonEvent',
      jobId: job181.job.id,
      event: { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 181, event: 'APPROVE', body: 'ok', comments: [], findings: [] } },
    })
    await daemonBranch.send({ _tag: 'DaemonEvent', jobId: job181.job.id, event: { type: 'job.completed', status: 'succeeded' } })
    await hBranch.flushWaitUntil('default')
    // Retargeted to literal `origin/main` -> review outputs MUST be discarded (not published as Ready for `main`)!
    expect(pr181PostedComments).toHaveLength(0)
  })

  it('round 14 (webhook.ts blockers 1, 2 & 3): rejects partial patch line counts, combines multi-proposal reviews preserving blockers, and revalidates live revision + CI before Ready/success writes', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const webhookSecret = 'whsec-round14-webhook'
    const baseSha = 'b'.repeat(40)
    const head190 = '1'.repeat(40)
    const head191 = '2'.repeat(40)
    const head192 = '3'.repeat(40)

    let nextCheckId = 190001
    const checkPatches: Record<string, unknown> = {}
    const commentsByPath: Record<string, string[]> = {}
    const labelPostsByPath: Record<string, unknown[]> = {}
    let pr192CiCalls = 0
    let autoMergeCalled = false

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined

      if (url.pathname === '/app')
        return new Response(JSON.stringify({ id: 12345, slug: 'pulld-app' }), { status: 200 })
      if (url.pathname.endsWith('/installation'))
        return new Response(JSON.stringify({ id: 999 }), { status: 200 })
      if (url.pathname.endsWith('/installations/999/access_tokens')) {
        return new Response(JSON.stringify({
          token: 'ghs_r14_tok',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', checks: 'write', statuses: 'read' },
          repositories: [{ full_name: 'harlan-zw/pulld' }],
        }), { status: 201 })
      }
      if (method === 'POST' && url.pathname === '/graphql') {
        const bodyObj = parsedBody as { query?: string }
        if (bodyObj?.query?.includes('enablePullRequestAutoMerge')) {
          autoMergeCalled = true
          return new Response(JSON.stringify({ data: { enablePullRequestAutoMerge: { pullRequest: { id: 'PR_192' } } } }), { status: 200 })
        }
        return new Response(JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: { name: 'main', target: { oid: baseSha } },
              f7: { text: 'preset: balanced\nautoMerge: true\n', byteSize: 33, isBinary: false },
            },
          },
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/190')) {
        return new Response(JSON.stringify({
          number: 190,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: head190, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      // Blocker 1: GitHub omits `truncated: true` but patch only has 1 `+` line while file reports additions: 5, deletions: 2!
      if (method === 'GET' && url.pathname.includes(`/compare/${baseSha}...${head190}`)) {
        return new Response(JSON.stringify({
          files: [{
            filename: 'README.md',
            status: 'modified',
            additions: 5,
            deletions: 2,
            patch: '@@ -1,2 +1,5 @@\n+only one line included',
          }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/191')) {
        return new Response(JSON.stringify({
          number: 191,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: head191, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/192')) {
        return new Response(JSON.stringify({
          number: 192,
          state: 'open',
          draft: false,
          changed_files: 1,
          base: { ref: 'main', sha: baseSha },
          head: { sha: head192, repo: { full_name: 'harlan-zw/pulld' } },
          labels: [],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.includes('/compare/')) {
        return new Response(JSON.stringify({
          files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n+doc' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/rules/branches/main'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith('/branches/main'))
        return new Response(JSON.stringify({ protection: { required_status_checks: { contexts: ['ci'] } } }), { status: 200 })
      if (method === 'GET' && url.pathname.endsWith(`/commits/${head192}/check-runs`)) {
        pr192CiCalls += 1
        // Call 1 (initial preflight) is green; Call 2+ (revalidation before Ready/success check!) flips to failure!
        const conclusion = pr192CiCalls === 1 ? 'success' : 'failure'
        return new Response(JSON.stringify({
          total_count: 1,
          check_runs: [{ id: 1929, name: 'ci', status: 'completed', conclusion }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/check-runs')) {
        return new Response(JSON.stringify({
          total_count: 1,
          check_runs: [{ id: 1909, name: 'ci', status: 'completed', conclusion: 'success' }],
        }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/status'))
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/check-runs'))
        return new Response(JSON.stringify({ id: nextCheckId++ }), { status: 201 })
      if (method === 'PATCH' && url.pathname.includes('/check-runs/')) {
        checkPatches[url.pathname.split('/').pop() ?? ''] = parsedBody
        return new Response(JSON.stringify({ status: 'completed' }), { status: 200 })
      }
      if (method === 'GET' && url.pathname.endsWith('/comments'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/comments')) {
        const list = commentsByPath[url.pathname] ?? []
        list.push(String((parsedBody as { body?: string })?.body ?? ''))
        commentsByPath[url.pathname] = list
        return new Response(JSON.stringify({ id: 190100 + list.length }), { status: 201 })
      }
      if (method === 'GET' && url.pathname.endsWith('/reviews'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/reviews'))
        return new Response(JSON.stringify({ id: 190201 }), { status: 200 })
      if (method === 'POST' && url.pathname.endsWith('/labels')) {
        const list = labelPostsByPath[url.pathname] ?? []
        list.push(parsedBody)
        labelPostsByPath[url.pathname] = list
        return new Response(JSON.stringify([]), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const h = await createDoHarness({
      PULLD_WEBHOOK_SECRET: webhookSecret,
      PULLD_APP_ID: '12345',
      PULLD_APP_PRIVATE_KEY: pemKey,
    })
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-r14',
      maxConcurrency: 4,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })

    const sendPrWh = async (delivery: string, prNumber: number, headSha: string) => {
      const body = JSON.stringify({
        action: 'opened',
        installation: { id: 999 },
        repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
        sender: { login: 'harlan-zw', type: 'User' },
        pull_request: {
          number: prNumber,
          draft: false,
          head: { sha: headSha, repo: { full_name: 'harlan-zw/pulld' } },
          base: { ref: 'main', sha: baseSha, repo: { full_name: 'harlan-zw/pulld' } },
        },
      })
      expect((await h.fetch('/webhooks/github', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-github-delivery': delivery,
          'x-hub-signature-256': await signGitHubWebhookPayload(body, webhookSecret),
        },
        body,
      })).status).toBe(202)
      await h.flushWaitUntil('default')
    }

    // 1. Partial patch line count mismatch (`additions: 5, deletions: 2` vs 1 `+` line) marks compare incomplete!
    await sendPrWh('deliv-r14-190', 190, head190)
    const job190 = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.repo.prNumber === 190)!
    expect(job190.job.allowedOutputs).not.toContain('enable_auto_merge')
    const check190Id = String(job190.job.metadata?.checkRunId)
    await daemon.send({ _tag: 'DaemonEvent', jobId: job190.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r14', backend: 'claude' } })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: job190.job.id,
      event: { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 190, event: 'APPROVE', body: 'ok', comments: [], findings: [] } },
    })
    await daemon.send({ _tag: 'DaemonEvent', jobId: job190.job.id, event: { type: 'job.completed', status: 'succeeded' } })
    await h.flushWaitUntil('default')
    expect(resultOf(commentsByPath['/repos/harlan-zw/pulld/issues/190/comments']?.at(-1)).result).not.toBe('ready')
    expect(checkPatches[check190Id]).toMatchObject({
      conclusion: 'action_required',
      output: expect.objectContaining({ title: 'Please read the rest yourself. No problems found in the part reviewed.' }),
    })

    // 2. Multiple `post_review` proposals: later clean APPROVE MUST NOT clear earlier blocking REQUEST_CHANGES!
    await sendPrWh('deliv-r14-191', 191, head191)
    const job191 = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.repo.prNumber === 191)!
    const check191Id = String(job191.job.metadata?.checkRunId)
    await daemon.send({ _tag: 'DaemonEvent', jobId: job191.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r14', backend: 'claude' } })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: job191.job.id,
      event: {
        type: 'job.proposal',
        round: 1,
        proposal: {
          type: 'post_review',
          prNumber: 191,
          event: 'REQUEST_CHANGES',
          body: 'Critical auth bypass.',
          comments: [],
          findings: [{
            summary: 'Auth bypass on handler',
            proof: 'Token verification is skipped on line 1.',
            severity: 'high',
            confidence: 96,
            path: 'README.md',
            line: 1,
          }],
        },
      },
    })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: job191.job.id,
      event: {
        type: 'job.proposal',
        round: 1,
        proposal: {
          type: 'post_review',
          prNumber: 191,
          event: 'APPROVE',
          body: 'All good!',
          comments: [],
          findings: [],
        },
      },
    })
    await daemon.send({ _tag: 'DaemonEvent', jobId: job191.job.id, event: { type: 'job.completed', status: 'succeeded' } })
    await h.flushWaitUntil('default')
    // Must publish ONCE with blocking verdict preserved, NEVER overwritten with Ready!
    const comments191 = commentsByPath['/repos/harlan-zw/pulld/issues/191/comments'] ?? []
    expect(comments191).toHaveLength(1)
    expect(resultOf(comments191[0])).toMatchObject({ result: 'blocked' })
    expect(resultOf(comments191[0]).result).not.toBe('ready')
    expect(checkPatches[check191Id]).toMatchObject({ conclusion: 'action_required' })
    expect(JSON.stringify(labelPostsByPath['/repos/harlan-zw/pulld/issues/191/labels'] ?? [])).not.toContain('pulld:ready')

    // 3. Live CI regresses between initial preflight and Ready/success check writes -> Ready overview, success check, pulld:ready, and auto-merge ALL withheld!
    await sendPrWh('deliv-r14-192', 192, head192)
    const job192 = daemon.frames().find((f): f is Extract<RelayToDaemonFrame, { _tag: 'JobAssign' }> => f._tag === 'JobAssign' && f.job.repo.prNumber === 192)!
    const check192Id = String(job192.job.metadata?.checkRunId)
    await daemon.send({ _tag: 'DaemonEvent', jobId: job192.job.id, event: { type: 'job.claimed', daemonId: 'daemon-r14', backend: 'claude' } })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: job192.job.id,
      event: { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 192, event: 'APPROVE', body: 'Clean.', comments: [], findings: [] } },
    })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: job192.job.id,
      event: { type: 'job.proposal', round: 1, proposal: { type: 'enable_auto_merge', prNumber: 192 } },
    })
    await daemon.send({ _tag: 'DaemonEvent', jobId: job192.job.id, event: { type: 'job.completed', status: 'succeeded' } })
    await h.flushWaitUntil('default')
    const comments192 = commentsByPath['/repos/harlan-zw/pulld/issues/192/comments'] ?? []
    expect(comments192.at(-1)).not.toContain('🟢')
    expect(checkPatches[check192Id]).not.toMatchObject({ conclusion: 'success' })
    expect(JSON.stringify(labelPostsByPath['/repos/harlan-zw/pulld/issues/192/labels'] ?? [])).not.toContain('pulld:ready')
    expect(autoMergeCalled).toBe(false)
  })

  it('supports standalone OIDC under Cloudflare unauthenticated 403 rate limits and legacy single-tenant BridgeSecret daemon rolling upgrades', async () => {
    const jwksUrl = 'https://jwks-prod-compat.example.test/jwks'
    const { privateKey, publicKey } = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    )
    const jwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'k-prod-compat', alg: 'RS256', use: 'sig' }
    const b64u = (v: Uint8Array | string) => Buffer.from(v).toString('base64url')
    const signOidc = async (claims: Record<string, unknown>) => {
      const now = Math.floor(Date.now() / 1000)
      const header = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'k-prod-compat' }))
      const body = b64u(JSON.stringify({
        iss: 'https://token.actions.githubusercontent.com',
        aud: RELAY_ORIGIN,
        iat: now - 5,
        nbf: now - 5,
        exp: now + 300,
        ...claims,
      }))
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${header}.${body}`))
      return `${header}.${body}.${b64u(new Uint8Array(sig))}`
    }

    // Simulate Cloudflare Workers shared egress IP hitting GitHub's 60 req/hr unauthenticated rate limit (HTTP 403).
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === jwksUrl)
        return new Response(JSON.stringify({ keys: [jwk] }), { status: 200, headers: { 'content-type': 'application/json' } })
      return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), { status: 403 })
    })

    const mergeSha = 'a'.repeat(40)
    const prHeadSha = 'b'.repeat(40)
    const prJwt = await signOidc({
      sub: 'repo:harlan-zw/pulld:pull_request',
      repository: 'harlan-zw/pulld',
      repository_owner: 'harlan-zw',
      repository_owner_id: '5326365',
      actor: 'harlan-zw',
      event_name: 'pull_request',
      ref: 'refs/pull/131/merge',
      sha: mergeSha,
      run_id: '2001',
    })

    // 1. Standalone single-tenant allowlisted OIDC relay accepts when GitHub returns 403 rate limit
    const h = await createDoHarness({
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_OIDC_ALLOWED_REPOS: 'harlan-zw/pulld',
      PULLD_OIDC_JWKS_URL: jwksUrl,
    })
    const daemon = await h.connectDaemon({
      daemonId: 'hogwild-legacy',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
    })
    expect(daemon.frames().some(f => f._tag === 'RelayWelcome')).toBe(true)

    // Upload snapshot via OIDC, then register pull_request job under rate-limited api.github.com -> 201
    const snapId = 'snap-prod-compat-131'
    const uploadRes = await h.fetch(`/v1/snapshots/${snapId}`, {
      method: 'PUT',
      headers: {
        'authorization': `Bearer ${prJwt}`,
        'content-type': 'application/gzip',
        'x-pulld-repo': 'harlan-zw/pulld',
      },
      body: new Uint8Array([0x1F, 0x8B, 7, 8, 9]),
    })
    expect(uploadRes.status).toBe(201)

    const createRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${prJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-prod-compat-131',
        repo: { owner: 'harlan-zw', name: 'pulld', prNumber: 131, headSha: prHeadSha },
        snapshotUrl: `${RELAY_ORIGIN}/v1/snapshots/${snapId}`,
      })),
    })
    expect(createRes.status).toBe(201)
    expect(daemon.frames().some(f => f._tag === 'JobAssign' && f.job.id === 'job-prod-compat-131')).toBe(true)

    // 2. Legacy v0.21 BridgeSecret daemon fetches snapshot without x-pulld-snapshot-token -> 200
    const legacySnapOk = await h.fetch(`/v1/snapshots/${snapId}?jobId=job-prod-compat-131`, {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })
    expect(legacySnapOk.status).toBe(200)

    // Wrong x-pulld-snapshot-token or wrong x-pulld-daemon-id STILL fails closed -> 403
    const badToken = await h.fetch(`/v1/snapshots/${snapId}?jobId=job-prod-compat-131`, {
      headers: { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'x-pulld-snapshot-token': '0'.repeat(64) },
    })
    expect(badToken.status).toBe(403)
    const badDaemonId = await h.fetch(`/v1/snapshots/${snapId}?jobId=job-prod-compat-131`, {
      headers: { 'authorization': `Bearer ${BRIDGE_SECRET}`, 'x-pulld-daemon-id': 'other-daemon' },
    })
    expect(badDaemonId.status).toBe(403)

    // 3. Legacy v0.21 daemon claims job, disconnects on DO deploy rollover, and reconnects without activeJobTokens -> preserves running job
    await daemon.send({ _tag: 'DaemonEvent', jobId: 'job-prod-compat-131', event: { type: 'job.claimed', daemonId: 'hogwild-legacy', backend: 'claude' } })
    await daemon.close(1006, 'DO rollover')
    daemon.doEntry.sockets.length = 0
    daemon.doEntry.hibernate()
    const reconnected = await h.connectDaemon({
      daemonId: 'hogwild-legacy',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude', ready: true }],
      activeJobIds: ['job-prod-compat-131'],
    })
    expect(reconnected.frames().some(f => f._tag === 'RelayWelcome')).toBe(true)
    expect(reconnected.frames().some(f => f._tag === 'JobCancel')).toBe(false)

    // 4. Multi-tenant mode STILL fails closed (403) on GitHub 403 rate limit
    const hMt = await createDoHarness({
      PULLD_RELAY_MODE: 'multi_tenant',
      PULLD_TENANT_SIGNING_SECRET: 'mt-secret-prod-compat',
      PULLD_OIDC_ALLOWED_OWNERS: '',
      PULLD_OIDC_JWKS_URL: jwksUrl,
    })
    const mtRes = await hMt.fetch('/v1/jobs', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${prJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(makeJobSpec({
        id: 'job-prod-compat-mt',
        repo: { owner: 'harlan-zw/pulld'.split('/')[0]!, name: 'pulld', prNumber: 131, headSha: prHeadSha },
      })),
    })
    expect(mtRes.status).toBe(403)
  })
})
