import type { IncomingMessage } from 'node:http'
import type { LocalUiLane, LocalUiServerHandle, LocalUiStatusSnapshot } from '../src/local-ui.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startControlServer } from '../src/control.ts'
import { generateE2eeKeyPair, loadOrCreateE2eeKeyPair } from '../src/crypto.ts'
import {
  createControlSocketUiBackend,
  startLocalUiServer,
} from '../src/local-ui.ts'
import { ok } from '../src/types.ts'

const activeServers: LocalUiServerHandle[] = []
const closeHooks: Array<() => Promise<void>> = []
const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pulld-local-ui-test-'))
  tempDirs.push(dir)
  return dir
}

function rawLoopbackRequest(options: {
  port: number
  method?: string
  path?: string
  headers?: Record<string, string>
  body?: string
}): Promise<{ status: number, headers: IncomingMessage['headers'], body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path ?? '/',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    if (options.body !== undefined)
      req.write(options.body)
    req.end()
  })
}

afterEach(async () => {
  await Promise.all(activeServers.splice(0).map(s => s.close()))
  await Promise.all(closeHooks.splice(0).map(fn => fn()))
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('loopback local Web UI server (src/local-ui.ts)', () => {
  it('refuses to bind to any non-loopback host', async () => {
    const res = await startLocalUiServer({
      host: '0.0.0.0',
      port: 0,
      getStatus: () => ({ online: false }),
      pause: () => ok({ online: false }),
      resume: () => ok({ online: false }),
    })
    expect(res._tag).toBe('Err')
    if (res._tag === 'Err')
      expect(res.error._tag).toBe('Authorization')
  })

  it('serves CSP-locked dark HTML on GET / and rejects bad Host, cross-origin Origin, and missing/wrong bearer tokens', async () => {
    const e2ee = generateE2eeKeyPair()
    const paused = { review: false, patch: false }
    const makeStatus = (): LocalUiStatusSnapshot & Record<string, unknown> => ({
      online: true,
      daemonId: 'pulld-test-1',
      pool: 'default',
      relayUrl: 'https://relay.pulld.dev',
      connected: true,
      draining: false,
      sandbox: 'bwrap',
      concurrency: 2,
      paused: { review: paused.review, patch: paused.patch, all: paused.review && paused.patch },
      lanes: {
        review: { budget: 2, active: 1, paused: paused.review },
        patch: { budget: 2, active: 0, paused: paused.patch },
      },
      providers: [{ kind: 'claude', ready: true, detail: 'ready' }],
      activeJobIds: ['job_1'],
      recentJobs: [{ jobId: 'job_1', repo: 'harlan-zw/pulld', lane: 'review', trigger: 'pr_review', status: 'running', startedAt: 1700000000000 }],
      publicKey: e2ee.publicKey,
      // Attempted secret fields that sanitizeLocalUiStatus must strip!
      privateKey: e2ee.privateKey,
      daemonToken: 'pt1.super-secret-daemon-token.sig',
      token: 'secret-token-value',
    })

    const uiRes = await startLocalUiServer({
      port: 0,
      getStatus: makeStatus,
      pause: (lane: LocalUiLane) => {
        if (lane === 'all' || lane === 'review')
          paused.review = true
        if (lane === 'all' || lane === 'patch')
          paused.patch = true
        return ok(makeStatus())
      },
      resume: (lane: LocalUiLane) => {
        if (lane === 'all' || lane === 'review')
          paused.review = false
        if (lane === 'all' || lane === 'patch')
          paused.patch = false
        return ok(makeStatus())
      },
    })
    expect(uiRes._tag).toBe('Ok')
    if (uiRes._tag !== 'Ok')
      return
    const ui = uiRes.value
    activeServers.push(ui)

    expect(ui.host).toBe('127.0.0.1')
    expect(ui.url).toBe(`http://127.0.0.1:${ui.port}/#token=${ui.token}`)

    // 1. GET / returns hardened HTML with strict CSP, no-store, and X-Frame-Options: DENY.
    const rootRes = await rawLoopbackRequest({ port: ui.port, path: '/' })
    expect(rootRes.status).toBe(200)
    expect(rootRes.headers['x-frame-options']).toBe('DENY')
    expect(rootRes.headers['cache-control']).toBe('no-store')
    const csp = String(rootRes.headers['content-security-policy'] ?? '')
    expect(csp).toContain('default-src \'none\'')
    expect(csp).toContain('script-src \'nonce-')
    expect(csp).toContain('connect-src \'self\'')
    expect(rootRes.body).toContain('history.replaceState')
    expect(rootRes.body).not.toContain(ui.token)

    // 2. DNS rebinding protection: arbitrary Host header rejected with 403.
    const badHost = await rawLoopbackRequest({
      port: ui.port,
      path: '/',
      headers: { host: 'evil.attacker.test:4319' },
    })
    expect(badHost.status).toBe(403)

    const badApiHost = await rawLoopbackRequest({
      port: ui.port,
      path: '/api/status',
      headers: {
        host: '127.0.0.1.nip.io:4319',
        authorization: `Bearer ${ui.token}`,
      },
    })
    expect(badApiHost.status).toBe(403)

    // 3. Cross-origin CSRF protection: foreign Origin rejected with 403.
    const badOrigin = await rawLoopbackRequest({
      port: ui.port,
      method: 'POST',
      path: '/api/pause',
      headers: {
        'host': `127.0.0.1:${ui.port}`,
        'origin': 'https://evil.example',
        'authorization': `Bearer ${ui.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ lane: 'all' }),
    })
    expect(badOrigin.status).toBe(403)

    // 4. Missing or wrong bearer token rejected with 401.
    const noAuth = await rawLoopbackRequest({ port: ui.port, path: '/api/status' })
    expect(noAuth.status).toBe(401)
    const wrongAuth = await rawLoopbackRequest({
      port: ui.port,
      path: '/api/status',
      headers: { authorization: 'Bearer wrong-token' },
    })
    expect(wrongAuth.status).toBe(401)

    // 5. Authorized GET /api/status returns sanitized snapshot with zero leaked secrets.
    const statusRes = await rawLoopbackRequest({
      port: ui.port,
      path: '/api/status',
      headers: { authorization: `Bearer ${ui.token}` },
    })
    expect(statusRes.status).toBe(200)
    expect(statusRes.body).not.toContain(e2ee.privateKey)
    expect(statusRes.body).not.toContain('pt1.super-secret-daemon-token.sig')
    expect(statusRes.body).not.toContain('secret-token-value')
    const statusJson = JSON.parse(statusRes.body) as LocalUiStatusSnapshot
    expect(statusJson.online).toBe(true)
    expect(statusJson.daemonId).toBe('pulld-test-1')
    expect(statusJson.publicKey).toBe(e2ee.publicKey)
    expect(statusJson.paused?.review).toBe(false)

    // 6. POST /api/pause requires application/json and pauses requested lane.
    const badCt = await rawLoopbackRequest({
      port: ui.port,
      method: 'POST',
      path: '/api/pause',
      headers: {
        'authorization': `Bearer ${ui.token}`,
        'content-type': 'text/plain',
      },
      body: '{"lane":"review"}',
    })
    expect(badCt.status).toBe(415)

    const pauseRes = await rawLoopbackRequest({
      port: ui.port,
      method: 'POST',
      path: '/api/pause',
      headers: {
        'origin': ui.origin,
        'authorization': `Bearer ${ui.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ lane: 'review' }),
    })
    expect(pauseRes.status).toBe(200)
    const pauseJson = JSON.parse(pauseRes.body) as { ok: boolean, status: LocalUiStatusSnapshot }
    expect(pauseJson.ok).toBe(true)
    expect(pauseJson.status.paused?.review).toBe(true)
    expect(pauseJson.status.paused?.patch).toBe(false)

    // 7. POST /api/resume resumes the lane cleanly.
    const resumeRes = await rawLoopbackRequest({
      port: ui.port,
      method: 'POST',
      path: '/api/resume',
      headers: {
        'origin': ui.origin,
        'authorization': `Bearer ${ui.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ lane: 'review' }),
    })
    expect(resumeRes.status).toBe(200)
    const resumeJson = JSON.parse(resumeRes.body) as { ok: boolean, status: LocalUiStatusSnapshot }
    expect(resumeJson.status.paused?.review).toBe(false)

    // 8. SSE /api/events rejects ?token= in URLs, accepts single-use /api/events-ticket, and rejects ticket reuse.
    const tokenInUrl = await rawLoopbackRequest({
      port: ui.port,
      path: `/api/events?token=${encodeURIComponent(ui.token)}`,
    })
    expect(tokenInUrl.status).toBe(401)

    const ticketRes = await rawLoopbackRequest({
      port: ui.port,
      method: 'POST',
      path: '/api/events-ticket',
      headers: {
        'authorization': `Bearer ${ui.token}`,
        'content-type': 'application/json',
      },
      body: '{}',
    })
    expect(ticketRes.status).toBe(200)
    const { ticket } = JSON.parse(ticketRes.body) as { ticket: string }
    expect(ticket.length).toBeGreaterThan(16)

    const firstSseChunk = await new Promise<string>((resolveChunk, rejectChunk) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: ui.port,
          method: 'GET',
          path: `/api/events?ticket=${encodeURIComponent(ticket)}`,
        },
        (res) => {
          expect(res.statusCode).toBe(200)
          expect(String(res.headers['content-type'])).toContain('text/event-stream')
          res.once('data', (chunk: Buffer) => {
            const text = chunk.toString('utf8')
            req.destroy()
            resolveChunk(text)
          })
        },
      )
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET')
          rejectChunk(err)
      })
      req.end()
    })
    expect(firstSseChunk).toContain('event: status')
    expect(firstSseChunk).toContain('pulld-test-1')
    expect(firstSseChunk).not.toContain(e2ee.privateKey)

    // Single-use ticket must not be reusable.
    const replayTicket = await rawLoopbackRequest({
      port: ui.port,
      path: `/api/events?ticket=${encodeURIComponent(ticket)}`,
    })
    expect(replayTicket.status).toBe(401)

    // 9. Malformed request URL returns HTTP 400 cleanly without crashing the server.
    const malformedUrl = await rawLoopbackRequest({
      port: ui.port,
      path: 'http://[invalid',
    })
    expect(malformedUrl.status).toBe(400)
  })

  it('connects to daemon Unix control socket and falls back cleanly when daemon is offline', async () => {
    const dir = await makeTempDir()
    const socketPath = join(dir, 'control.sock')
    const keyPath = join(dir, 'e2ee.key')
    const keyRes = await loadOrCreateE2eeKeyPair(keyPath)
    expect(keyRes._tag).toBe('Ok')
    if (keyRes._tag !== 'Ok')
      return

    const backend = createControlSocketUiBackend({ socketPath, e2eeKeyPath: keyPath })

    // Offline daemon returns graceful banner + local E2EE public key.
    const offline = await backend.getStatus()
    expect(offline.online).toBe(false)
    expect(offline.message).toContain('pulld start')
    expect(offline.publicKey).toBe(keyRes.value.keyPair.publicKey)
    expect((await backend.pause('all'))._tag).toBe('Err')

    // Start a mock daemon control socket matching PR #152's unified control.sock schema.
    let pausedReview = false
    let pausedPatch = false
    const ctrl = await startControlServer({
      path: socketPath,
      handle: async (command, args) => {
        if (command === 'pause' || command === 'resume') {
          const next = command === 'pause'
          const lane = typeof args.lane === 'string' ? args.lane : 'all'
          if (lane === 'all' || lane === 'review')
            pausedReview = next
          if (lane === 'all' || lane === 'patch')
            pausedPatch = next
          return ok({
            lane,
            paused: [
              ...(pausedReview ? ['review'] : []),
              ...(pausedPatch ? ['patch'] : []),
            ],
            lanes: { review: pausedReview, patch: pausedPatch },
          })
        }
        return ok({
          daemonId: 'pulld-live-9',
          pool: 'default',
          relayUrl: 'https://relay.pulld.dev',
          connected: true,
          draining: false,
          sandboxBackend: 'bwrap',
          activeJobs: 2,
          maxConcurrency: 2,
          lanes: {
            review: { active: 1, maxConcurrency: 2, todayCount: 1, maxJobsPerDay: 20, paused: pausedReview },
            patch: { active: 1, maxConcurrency: 1, todayCount: 0, maxJobsPerDay: 5, paused: pausedPatch },
          },
          drivers: [{ id: 'claude', ready: true, detail: 'v1', cooldownRemainingSec: 0 }],
          recentJobs: [{ id: 'job-99', repo: 'harlan-zw/pulld', lane: 'review', trigger: 'pr_review', status: 'succeeded', finishedAt: 1700000000000 }],
          privateKey: 'pulld_sk_v1.must_never_leak',
        })
      },
    })
    closeHooks.push(ctrl.close)

    const online = await backend.getStatus()
    expect(online.online).toBe(true)
    expect(online.daemonId).toBe('pulld-live-9')
    expect(online.sandbox).toBe('bwrap')
    expect(online.activeJobs).toBe(2)
    expect(online.lanes?.review.budget).toBe(2)
    expect(online.lanes?.patch.budget).toBe(1)
    expect(online.providers?.[0]?.kind).toBe('claude')
    expect(online.recentJobs?.[0]?.jobId).toBe('job-99')
    expect(online.publicKey).toBe(keyRes.value.keyPair.publicKey)
    expect('privateKey' in online).toBe(false)

    const pausedRes = await backend.pause('all')
    expect(pausedRes._tag).toBe('Ok')
    if (pausedRes._tag === 'Ok') {
      expect(pausedRes.value.online).toBe(true)
      expect(pausedRes.value.paused?.all).toBe(true)
      expect(pausedRes.value.lanes?.review.paused).toBe(true)
      expect(pausedRes.value.lanes?.patch.paused).toBe(true)
    }
  })
})
