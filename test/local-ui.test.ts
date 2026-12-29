import type { IncomingMessage } from 'node:http'
import type { LocalUiLane, LocalUiServerHandle, LocalUiStatusSnapshot } from '../src/local-ui.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startControlServer } from '../src/control.ts'
import { generateE2eeKeyPair, loadOrCreateE2eeKeyPair } from '../src/crypto.ts'
import { createControlSocketUiBackend, escapeHtml, parseAllowedUiOrigins, sanitizeLocalUiStatus, startLocalUiServer } from '../src/local-ui.ts'
import { buildReport, buildRepositoryReport } from '../src/reports/report.ts'
import { err, ok } from '../src/types.ts'

const activeServers: LocalUiServerHandle[] = []
const closeHooks: Array<() => Promise<void>> = []
const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pulld-local-ui-test-'))
  tempDirs.push(dir)
  return dir
}

function reqLoopback(opts: { port: number, method?: string, path?: string, headers?: Record<string, string>, body?: string }): Promise<{ status: number, headers: IncomingMessage['headers'], body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: opts.port, method: opts.method ?? 'GET', path: opts.path ?? '/', headers: opts.headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (opts.body !== undefined)
      req.write(opts.body)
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
    const res = await startLocalUiServer({ host: '0.0.0.0', port: 0, getStatus: () => ({ online: false }), pause: () => ok({ online: false }), resume: () => ok({ online: false }) })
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
      lanes: { review: { budget: 2, active: 1, paused: paused.review }, patch: { budget: 2, active: 0, paused: paused.patch } },
      providers: [{ kind: 'claude', ready: true, detail: 'ready' }],
      activeJobIds: ['job_1'],
      recentJobs: [{ jobId: 'job_1', repo: 'harlan-zw/pulld', lane: 'review', trigger: 'pr_review', status: 'running', startedAt: 1700000000000 }],
      publicKey: e2ee.publicKey,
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

    const rootRes = await reqLoopback({ port: ui.port, path: '/' })
    expect(rootRes.status).toBe(200)
    expect(rootRes.headers['x-frame-options']).toBe('DENY')
    expect(rootRes.headers['x-content-type-options']).toBe('nosniff')
    expect(rootRes.headers['referrer-policy']).toBe('no-referrer')
    expect(rootRes.headers['cache-control']).toBe('no-store')
    const csp = String(rootRes.headers['content-security-policy'] ?? '')
    expect(csp).toContain('default-src \'none\'')
    expect(csp).toContain('script-src \'nonce-')
    expect(csp).toContain('connect-src \'self\'')
    expect(csp).toContain('frame-ancestors \'none\'')
    expect(rootRes.body).toContain('history.replaceState')
    expect(rootRes.body).toContain('#F4C224')
    expect(rootRes.body).toContain('Pulldemon logo')
    expect(rootRes.body).toContain('data-theme="light"')
    expect(rootRes.body).toContain('id="job-drawer"')
    expect(rootRes.body).toContain('id="job-filters"')
    expect(rootRes.body).not.toContain('innerHTML')
    expect(rootRes.body).not.toContain('https://')
    expect(rootRes.body).not.toContain(ui.token)

    const favSvg = await reqLoopback({ port: ui.port, path: '/favicon.svg' })
    expect(favSvg.status).toBe(200)
    expect(String(favSvg.headers['content-type'])).toContain('image/svg+xml')
    expect(favSvg.body).toContain('#F4C224')
    expect((await reqLoopback({ port: ui.port, path: '/favicon.ico' })).status).toBe(204)

    expect((await reqLoopback({ port: ui.port, path: '/', headers: { host: 'evil.attacker.test:4319' } })).status).toBe(403)
    expect((await reqLoopback({ port: ui.port, path: '/api/status', headers: { host: '127.0.0.1.nip.io:4319', authorization: `Bearer ${ui.token}` } })).status).toBe(403)
    expect((await reqLoopback({ port: ui.port, method: 'POST', path: '/api/pause', headers: { 'host': `127.0.0.1:${ui.port}`, 'origin': 'https://evil.example', 'authorization': `Bearer ${ui.token}`, 'content-type': 'application/json' }, body: '{"lane":"all"}' })).status).toBe(403)
    expect((await reqLoopback({ port: ui.port, path: '/api/status' })).status).toBe(401)
    expect((await reqLoopback({ port: ui.port, path: '/api/status', headers: { authorization: 'Bearer wrong-token' } })).status).toBe(401)

    const statusRes = await reqLoopback({ port: ui.port, path: '/api/status', headers: { authorization: `Bearer ${ui.token}` } })
    expect(statusRes.status).toBe(200)
    expect(statusRes.body).not.toContain(e2ee.privateKey)
    expect(statusRes.body).not.toContain('pt1.super-secret-daemon-token.sig')
    expect(statusRes.body).not.toContain('secret-token-value')
    const statusJson = JSON.parse(statusRes.body) as LocalUiStatusSnapshot
    expect(statusJson.online).toBe(true)
    expect(statusJson.daemonId).toBe('pulld-test-1')
    expect(statusJson.publicKey).toBe(e2ee.publicKey)
    expect(statusJson.paused?.review).toBe(false)

    expect((await reqLoopback({ port: ui.port, method: 'POST', path: '/api/pause', headers: { 'authorization': `Bearer ${ui.token}`, 'content-type': 'text/plain' }, body: '{"lane":"review"}' })).status).toBe(415)

    const jsonHeaders = { 'origin': ui.origin, 'authorization': `Bearer ${ui.token}`, 'content-type': 'application/json' }
    const pauseRes = await reqLoopback({ port: ui.port, method: 'POST', path: '/api/pause', headers: jsonHeaders, body: '{"lane":"review"}' })
    expect(pauseRes.status).toBe(200)
    const pauseJson = JSON.parse(pauseRes.body) as { ok: boolean, status: LocalUiStatusSnapshot }
    expect(pauseJson.ok).toBe(true)
    expect(pauseJson.status.paused?.review).toBe(true)
    expect(pauseJson.status.paused?.patch).toBe(false)

    const resumeRes = await reqLoopback({ port: ui.port, method: 'POST', path: '/api/resume', headers: jsonHeaders, body: '{"lane":"review"}' })
    expect(resumeRes.status).toBe(200)
    expect((JSON.parse(resumeRes.body) as { status: LocalUiStatusSnapshot }).status.paused?.review).toBe(false)

    expect((await reqLoopback({ port: ui.port, path: `/api/events?token=${encodeURIComponent(ui.token)}` })).status).toBe(401)
    const ticketRes = await reqLoopback({ port: ui.port, method: 'POST', path: '/api/events-ticket', headers: jsonHeaders, body: '{}' })
    expect(ticketRes.status).toBe(200)
    const { ticket } = JSON.parse(ticketRes.body) as { ticket: string }
    expect(ticket.length).toBeGreaterThan(16)

    const firstSseChunk = await new Promise<string>((resolveChunk, rejectChunk) => {
      const req = httpRequest({ host: '127.0.0.1', port: ui.port, method: 'GET', path: `/api/events?ticket=${encodeURIComponent(ticket)}` }, (res) => {
        expect(res.statusCode).toBe(200)
        expect(String(res.headers['content-type'])).toContain('text/event-stream')
        res.once('data', (chunk: Buffer) => {
          req.destroy()
          resolveChunk(chunk.toString('utf8'))
        })
      })
      req.on('error', (e) => {
        if ((e as NodeJS.ErrnoException).code !== 'ECONNRESET')
          rejectChunk(e)
      })
      req.end()
    })
    expect(firstSseChunk).toContain('event: status')
    expect(firstSseChunk).toContain('pulld-test-1')
    expect(firstSseChunk).not.toContain(e2ee.privateKey)
    expect((await reqLoopback({ port: ui.port, path: `/api/events?ticket=${encodeURIComponent(ticket)}` })).status).toBe(401)
    expect((await reqLoopback({ port: ui.port, path: 'http://[invalid' })).status).toBe(400)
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
    const offline = await backend.getStatus()
    expect(offline.online).toBe(false)
    expect(offline.message).toContain('pulldemon start')
    expect(offline.publicKey).toBe(keyRes.value.keyPair.publicKey)
    expect((await backend.pause('all'))._tag).toBe('Err')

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
          return ok({ lane, paused: [...(pausedReview ? ['review'] : []), ...(pausedPatch ? ['patch'] : [])], lanes: { review: pausedReview, patch: pausedPatch } })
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

  it('escapes HTML entities safely and sanitizes extended daemon status fields without leaking secrets', () => {
    expect(escapeHtml('<script>alert("x" & \'y\')</script>'))
      .toBe('&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;')

    const sanitized = sanitizeLocalUiStatus({
      daemonId: 'pulld-laptop-1',
      pool: 'default',
      mode: 'laptop',
      uptimeSec: 7540,
      relay: 'https://relay.pulld.dev',
      connected: true,
      draining: false,
      sandboxBackend: 'seatbelt',
      maxConcurrency: 3,
      allowedLanes: ['review', 'patch'],
      activeJobs: 2,
      lanes: {
        review: { active: 1, maxConcurrency: 2, todayCount: 17, maxJobsPerDay: 20, minPriorityWhenDegraded: 2, paused: false },
        patch: { active: 1, maxConcurrency: 1, todayCount: 3, maxJobsPerDay: null, minPriorityWhenDegraded: null, paused: true },
      },
      drivers: [
        { id: 'claude', ready: true, detail: 'v2.1 ok', cooldownRemainingSec: 0 },
        { id: 'codex', ready: false, detail: '429 rate limited <script>x</script>', cooldownRemainingSec: 120 },
      ],
      recentJobs: [
        { id: 'job-1', repo: 'harlan-zw/pulld', lane: 'review', trigger: 'pr_review', status: 'succeeded', startedAt: 1700000000000, finishedAt: 1700000065000, backend: 'claude', prNumber: 42, summary: 'Found 0 blockers' },
        { id: 'job-2', repo: 'harlan-zw/pulld', lane: 'patch', trigger: 'issue_patch', status: 'failed', finishedAt: 1700000090000, driver: 'codex', issueNumber: 19, durationMs: 4200, message: '<img src=x onerror=alert(1)>' },
      ],
      privateKey: 'pulld_sk_v1.secret',
      daemonToken: 'pt1.secret',
      unknownField: 'should-not-pass',
    })

    expect(sanitized.online).toBe(true)
    expect(sanitized.mode).toBe('laptop')
    expect(sanitized.uptimeSec).toBe(7540)
    expect(sanitized.relayUrl).toBe('https://relay.pulld.dev')
    expect(sanitized.sandbox).toBe('seatbelt')
    expect(sanitized.concurrency).toBe(3)
    expect(sanitized.allowedLanes).toEqual(['review', 'patch'])
    expect(sanitized.activeJobs).toBe(2)
    expect(sanitized.lanes?.review).toEqual({ budget: 2, active: 1, paused: false, todayCount: 17, maxJobsPerDay: 20, minPriorityWhenDegraded: 2 })
    expect(sanitized.lanes?.patch).toEqual({ budget: 1, active: 1, paused: true, todayCount: 3, maxJobsPerDay: null, minPriorityWhenDegraded: null })
    expect(sanitized.providers?.[0]).toEqual({ kind: 'claude', ready: true, detail: 'v2.1 ok' })
    expect(sanitized.providers?.[1]?.kind).toBe('codex')
    expect(sanitized.providers?.[1]?.cooldownUntil).toBeGreaterThan(Date.now())
    expect(sanitized.recentJobs?.[0]).toMatchObject({ jobId: 'job-1', backend: 'claude', target: 'PR #42', message: 'Found 0 blockers' })
    expect(sanitized.recentJobs?.[1]).toMatchObject({ jobId: 'job-2', backend: 'codex', target: 'Issue #19', durationMs: 4200, message: '<img src=x onerror=alert(1)>' })
    expect(sanitized.recentJobs?.[1]?.startedAt).toBeUndefined()
    expect('privateKey' in sanitized).toBe(false)
    expect('daemonToken' in sanitized).toBe(false)
    expect('unknownField' in sanitized).toBe(false)
  })

  it('validates allowed HTTPS reverse-proxy origins and configured PULLD_UI_TOKEN securely', async () => {
    expect(parseAllowedUiOrigins(['http://hogwild.local:4319'])._tag).toBe('Err')
    expect(parseAllowedUiOrigins(['https://user:pass@hogwild.tail.ts.net'])._tag).toBe('Err')
    expect(parseAllowedUiOrigins(['https://hogwild.tail.ts.net/subpath'])._tag).toBe('Err')
    expect(parseAllowedUiOrigins(['https://*.tail.ts.net'])._tag).toBe('Err')

    const parsed = parseAllowedUiOrigins(['https://Hogwild.tailcad325.ts.net:4319, https://pulld.example.com'])
    expect(parsed._tag).toBe('Ok')
    if (parsed._tag === 'Ok') {
      expect(parsed.value.origins).toEqual(['https://hogwild.tailcad325.ts.net:4319', 'https://pulld.example.com'])
      expect(parsed.value.hosts.has('hogwild.tailcad325.ts.net:4319')).toBe(true)
      expect(parsed.value.hosts.has('pulld.example.com')).toBe(true)
      expect(parsed.value.hosts.has('pulld.example.com:443')).toBe(true)
    }

    const shortTok = await startLocalUiServer({
      port: 0,
      token: 'too-short',
      getStatus: () => ({ online: true }),
      pause: () => ok({ online: true }),
      resume: () => ok({ online: true }),
    })
    expect(shortTok._tag).toBe('Err')

    const configuredToken = 'pulld_ui_test_token_0123456789abcdef0123456789abcdef'
    const started = await startLocalUiServer({
      port: 0,
      allowedOrigins: ['https://hogwild.tailcad325.ts.net:4319'],
      token: configuredToken,
      getStatus: () => ({ online: true, daemonId: 'hogwild' }),
      pause: () => ok({ online: true, daemonId: 'hogwild' }),
      resume: () => ok({ online: true, daemonId: 'hogwild' }),
    })
    expect(started._tag).toBe('Ok')
    if (started._tag !== 'Ok')
      return
    activeServers.push(started.value)
    expect(started.value.tokenSource).toBe('configured')
    expect(started.value.allowedOrigins).toEqual(['https://hogwild.tailcad325.ts.net:4319'])

    // Reverse-proxy Host + Origin are accepted with the configured bearer token.
    const proxiedGet = await reqLoopback({
      port: started.value.port,
      path: '/api/status',
      headers: {
        host: 'hogwild.tailcad325.ts.net:4319',
        origin: 'https://hogwild.tailcad325.ts.net:4319',
        authorization: `Bearer ${configuredToken}`,
      },
    })
    expect(proxiedGet.status).toBe(200)
    expect(JSON.parse(proxiedGet.body)).toMatchObject({ online: true, daemonId: 'hogwild' })

    // Unconfigured foreign Host and Origin remain rejected with 403.
    const badHost = await reqLoopback({
      port: started.value.port,
      path: '/api/status',
      headers: {
        host: 'evil.example.com:4319',
        authorization: `Bearer ${configuredToken}`,
      },
    })
    expect(badHost.status).toBe(403)

    const badOrigin = await reqLoopback({
      port: started.value.port,
      method: 'POST',
      path: '/api/pause',
      headers: {
        'host': 'hogwild.tailcad325.ts.net:4319',
        'origin': 'https://evil.example.com',
        'content-type': 'application/json',
        'authorization': `Bearer ${configuredToken}`,
      },
      body: '{"lane":"all"}',
    })
    expect(badOrigin.status).toBe(403)
  })
})

describe('the reports in the local page', () => {
  const TRUST = { repository: 'acme/app' }
  const pull = { number: 7, title: '<img src=x onerror=alert(1)>', body: '', state: 'open', draft: false, headSha: 'c'.repeat(40), mergeCommitSha: '', createdAt: '2026-12-20T10:00:00Z', updatedAt: '2026-12-24T10:00:00Z', comments: [] } as const
  const list = buildRepositoryReport({ repository: 'acme/app', pulls: [pull], complete: true, since: '2026-11-25T12:00:00Z', readAt: '2026-12-25T12:00:00Z' }, TRUST)

  async function start(changes: Partial<Parameters<typeof startLocalUiServer>[0]> = {}) {
    const asked: unknown[] = []
    const started = await startLocalUiServer({
      port: 0,
      getStatus: () => ({ online: false }),
      pause: () => ok({ online: false }),
      resume: () => ok({ online: false }),
      reports: {
        readRepository: async (options) => {
          asked.push(options)
          return ok(list)
        },
        readReport: async (number) => {
          asked.push(number)
          return number === 7 ? ok({ ...buildReport(pull, TRUST), checks: { text: 'The checks passed.', failed: [] } }) : err({ _tag: 'Permanent', message: 'GitHub did not find it.' })
        },
      },
      ...changes,
    })
    if (started._tag === 'Err')
      throw new Error(started.error.message)
    activeServers.push(started.value)
    const { port, token } = started.value
    const get = (path: string, headers: Record<string, string> = { authorization: `Bearer ${token}` }, method = 'GET') => reqLoopback({ port, path, method, headers })
    return { asked, get, port, token }
  }

  it('gives the list and one report without the background service', async () => {
    const { asked, get } = await start()
    expect(JSON.parse((await get('/api/reports')).body)).toMatchObject({ repository: 'acme/app', withoutReview: 1 })
    expect(JSON.parse((await get('/api/reports?fresh=1')).body)).toMatchObject({ repository: 'acme/app' })
    expect(JSON.parse((await get('/api/reports/7')).body)).toMatchObject({ number: 7, checks: { text: 'The checks passed.' } })
    expect(asked).toEqual([{ fresh: false }, { fresh: true }, 7])
  })

  it('keeps every protection of the other endpoints, and only reads', async () => {
    const { asked, get, port, token } = await start()
    for (const path of ['/api/reports', '/api/reports/7']) {
      const authorization = `Bearer ${token}`
      expect((await get(path, {})).status).toBe(401)
      expect((await get(path, { authorization: 'Bearer wrong' })).status).toBe(401)
      expect((await get(`${path}?token=${token}`, {})).status).toBe(401)
      expect((await get(path, { authorization, host: 'evil.example' })).status).toBe(403)
      expect((await get(path, { authorization, origin: 'https://evil.example' })).status).toBe(403)
      for (const method of ['POST', 'PUT', 'DELETE'])
        expect((await get(path, { authorization, origin: `http://127.0.0.1:${port}` }, method)).status).toBe(405)
      const { headers } = await get(path)
      expect(headers).toMatchObject({ 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-type': 'application/json; charset=utf-8' })
    }
    expect(asked).toHaveLength(2)
  })

  it('takes only a pull request number', async () => {
    const { asked, get } = await start()
    for (const path of ['/api/reports/', '/api/reports/0', '/api/reports/7/files', '/api/reports/..%2Fuser', '/api/reports/-1', '/api/reports/99999999999'])
      expect((await get(path)).status).toBe(404)
    expect(asked).toEqual([])
  })

  it('passes on the reason when GitHub gives nothing', async () => {
    const { get } = await start({ reports: { readRepository: async () => err({ _tag: 'Configuration', message: 'This folder has no GitHub repository.' }), readReport: async () => Promise.reject(new Error('boom')) } })
    expect(await get('/api/reports')).toMatchObject({ status: 400, body: JSON.stringify({ error: 'This folder has no GitHub repository.' }) })
    expect(await get('/api/reports/7')).toMatchObject({ status: 503, body: JSON.stringify({ error: 'boom' }) })
  })

  it('shows only the service to a host that gives no reports', async () => {
    const { get } = await start({ reports: undefined as never })
    expect((await get('/api/reports')).status).toBe(404)
    expect((await get('/')).body).not.toContain('<nav')
  })

  it('opens on the reports, and keeps the service in its own view', async () => {
    const { body } = await (await start()).get('/', {})
    expect(body).toMatch(/<nav[^>]*>.*Pull requests.*Stats.*Service.*<\/nav>/)
    expect(body).toMatch(/<section[^>]*id="view-service"[^>]*hidden/)
    // The page builds every text from GitHub with textContent.
    expect(body).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/)
    expect(body).not.toContain('https://')
  })
})
