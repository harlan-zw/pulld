import type { IncomingMessage, ServerResponse } from 'node:http'
import type { JsonValue, Result, TaskFailure } from './types.ts'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { requestControl } from './control.ts'
import { loadE2eeKeyPair, resolveDefaultE2eeKeyPath } from './crypto.ts'
import { err, isPlainObject, ok } from './types.ts'

export const DEFAULT_LOCAL_UI_PORT = 4319

const MAX_API_BODY_BYTES = 4096
const DEFAULT_SSE_POLL_MS = 2000
const DEFAULT_EVENT_TICKET_TTL_MS = 30_000
const MAX_PENDING_EVENT_TICKETS = 64

export type LocalUiLane = 'all' | 'review' | 'patch'
export interface LocalUiLaneBudget { readonly budget: number, readonly active: number, readonly paused: boolean }
export interface LocalUiProviderStatus { readonly kind: string, readonly ready: boolean, readonly detail?: string, readonly cooldownUntil?: number }
export interface LocalUiRecentJob {
  readonly jobId: string
  readonly repo: string
  readonly lane: string
  readonly trigger: string
  readonly status: string
  readonly startedAt: number
  readonly finishedAt?: number
  readonly message?: string
}
export interface LocalUiStatusSnapshot {
  readonly online: boolean
  readonly message?: string
  readonly daemonId?: string
  readonly pool?: string
  readonly relayUrl?: string
  readonly connected?: boolean
  readonly draining?: boolean
  readonly sandbox?: string
  readonly concurrency?: number
  readonly paused?: { readonly review: boolean, readonly patch: boolean, readonly all: boolean }
  readonly lanes?: { readonly review: LocalUiLaneBudget, readonly patch: LocalUiLaneBudget }
  readonly providers?: readonly LocalUiProviderStatus[]
  readonly activeJobs?: number
  readonly activeJobIds?: readonly string[]
  readonly recentJobs?: readonly LocalUiRecentJob[]
  readonly publicKey?: string
}
export interface StartLocalUiServerOptions {
  host?: string
  port?: number
  getStatus: () => Promise<LocalUiStatusSnapshot> | LocalUiStatusSnapshot
  pause: (lane: LocalUiLane) => Promise<Result<LocalUiStatusSnapshot, TaskFailure>> | Result<LocalUiStatusSnapshot, TaskFailure>
  resume: (lane: LocalUiLane) => Promise<Result<LocalUiStatusSnapshot, TaskFailure>> | Result<LocalUiStatusSnapshot, TaskFailure>
  pollIntervalMs?: number
  eventTicketTtlMs?: number
}
export interface LocalUiServerHandle {
  readonly host: '127.0.0.1'
  readonly port: number
  readonly origin: string
  readonly token: string
  readonly url: string
  readonly emitEvent: (event: string, payload: JsonValue) => void
  readonly close: () => Promise<void>
}
export interface ControlSocketUiBackendOptions { socketPath?: string, env?: NodeJS.ProcessEnv, e2eeKeyPath?: string, timeoutMs?: number }

function constantTimeStrEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  return ba.byteLength === bb.byteLength && timingSafeEqual(ba, bb)
}

function isAllowedHost(host: string | undefined, port: number): boolean {
  const norm = host?.trim().toLowerCase() ?? ''
  return norm === `127.0.0.1:${port}` || norm === `localhost:${port}`
}

function isAllowedOrigin(origin: string | undefined, port: number): boolean {
  if (origin === undefined)
    return true
  const norm = origin.trim().toLowerCase()
  return norm === `http://127.0.0.1:${port}` || norm === `http://localhost:${port}`
}

function parseLoopbackUrl(rawUrl: string | undefined, port: number): URL | null {
  try {
    return new URL(rawUrl ?? '/', `http://127.0.0.1:${port}`)
  }
  catch {
    return null
  }
}

const extractBearer = (header: string | undefined): string | null => /^Bearer\s+(\S+)$/i.exec(header?.trim() ?? '')?.[1] ?? null
const isJsonCt = (header: string | undefined): boolean => (header?.split(';')[0]?.trim().toLowerCase() ?? '') === 'application/json'

function readBoundedJsonBody(req: IncomingMessage, maxBytes: number): Promise<Result<Record<string, unknown>, { status: number, message: string }>> {
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const finish = (r: Result<Record<string, unknown>, { status: number, message: string }>): void => {
      if (settled)
        return
      settled = true
      resolvePromise(r)
    }
    req.on('data', (chunk: Buffer) => {
      if (settled)
        return
      total += chunk.byteLength
      if (total > maxBytes) {
        finish(err({ status: 413, message: 'Request body exceeds 4 KiB limit.' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('error', () => finish(err({ status: 400, message: 'Failed to read request body.' })))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw)
        return finish(ok({}))
      try {
        const parsed = JSON.parse(raw) as unknown
        return isPlainObject(parsed) ? finish(ok(parsed)) : finish(err({ status: 400, message: 'Request body must be a JSON object.' }))
      }
      catch {
        return finish(err({ status: 400, message: 'Request body must be valid JSON.' }))
      }
    })
  })
}

function parseLaneField(body: Record<string, unknown>): Result<LocalUiLane, TaskFailure> {
  if (body.lane === undefined)
    return ok('all')
  const norm = typeof body.lane === 'string' ? body.lane.trim().toLowerCase() : ''
  if (norm === 'all' || norm === 'review' || norm === 'patch')
    return ok(norm)
  return err({ _tag: 'Configuration', message: 'Field "lane" must be "all", "review", or "patch".' })
}

function sanitizeLaneBudget(raw: unknown): LocalUiLaneBudget | undefined {
  if (!isPlainObject(raw))
    return undefined
  const budget = typeof raw.budget === 'number' ? raw.budget : (typeof raw.maxConcurrency === 'number' ? raw.maxConcurrency : undefined)
  return budget !== undefined && typeof raw.active === 'number' && typeof raw.paused === 'boolean'
    ? { budget, active: raw.active, paused: raw.paused }
    : undefined
}

export function sanitizeLocalUiStatus(raw: unknown): LocalUiStatusSnapshot {
  if (!isPlainObject(raw))
    return { online: false, message: 'Daemon status is unavailable.' }
  const online = raw.online === true || (raw.online === undefined && typeof raw.daemonId === 'string')
  const str = (v: unknown): string | undefined => typeof v === 'string' ? v : undefined
  const num = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) ? v : undefined
  const sandbox = str(raw.sandbox) ?? str(raw.sandboxBackend)
  const concurrency = num(raw.concurrency) ?? num(raw.maxConcurrency)
  const publicKey = typeof raw.publicKey === 'string' && raw.publicKey.startsWith('pulld_pk_v1.') ? raw.publicKey : undefined

  let lanes: LocalUiStatusSnapshot['lanes']
  if (isPlainObject(raw.lanes)) {
    const review = sanitizeLaneBudget(raw.lanes.review)
    const patch = sanitizeLaneBudget(raw.lanes.patch)
    if (review && patch)
      lanes = { review, patch }
  }
  const paused: LocalUiStatusSnapshot['paused'] = isPlainObject(raw.paused) && typeof raw.paused.review === 'boolean' && typeof raw.paused.patch === 'boolean'
    ? { review: raw.paused.review, patch: raw.paused.patch, all: typeof raw.paused.all === 'boolean' ? raw.paused.all : (raw.paused.review && raw.paused.patch) }
    : (lanes ? { review: lanes.review.paused, patch: lanes.patch.paused, all: lanes.review.paused && lanes.patch.paused } : undefined)

  const rawProviders = Array.isArray(raw.providers) ? raw.providers : (Array.isArray(raw.drivers) ? raw.drivers : null)
  const providers: LocalUiProviderStatus[] | undefined = rawProviders
    ? rawProviders
        .filter((i): i is Record<string, unknown> => isPlainObject(i) && (typeof i.kind === 'string' || typeof i.id === 'string') && typeof i.ready === 'boolean')
        .map((i) => {
          const cooldownUntil = num(i.cooldownUntil) ?? (num(i.cooldownRemainingSec) && (i.cooldownRemainingSec as number) > 0 ? Date.now() + Math.round((i.cooldownRemainingSec as number) * 1000) : undefined)
          return {
            kind: (str(i.kind) ?? str(i.id))!,
            ready: i.ready as boolean,
            ...(str(i.detail) !== undefined ? { detail: i.detail as string } : {}),
            ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
          }
        })
    : undefined

  const activeJobIds = Array.isArray(raw.activeJobIds) ? raw.activeJobIds.filter((id): id is string => typeof id === 'string') : undefined
  const activeJobs = num(raw.activeJobs) !== undefined && (raw.activeJobs as number) >= 0
    ? (raw.activeJobs as number)
    : (activeJobIds !== undefined ? activeJobIds.length : (lanes ? lanes.review.active + lanes.patch.active : undefined))

  const recentJobs: LocalUiRecentJob[] | undefined = Array.isArray(raw.recentJobs)
    ? raw.recentJobs
        .filter((i): i is Record<string, unknown> => isPlainObject(i) && (typeof i.jobId === 'string' || typeof i.id === 'string') && typeof i.repo === 'string' && typeof i.lane === 'string' && typeof i.trigger === 'string' && typeof i.status === 'string' && (typeof i.startedAt === 'number' || typeof i.finishedAt === 'number'))
        .map(i => ({
          jobId: (str(i.jobId) ?? str(i.id))!,
          repo: i.repo as string,
          lane: i.lane as string,
          trigger: i.trigger as string,
          status: i.status as string,
          startedAt: (typeof i.startedAt === 'number' ? i.startedAt : i.finishedAt) as number,
          ...(typeof i.finishedAt === 'number' ? { finishedAt: i.finishedAt } : {}),
          ...(str(i.message) !== undefined ? { message: i.message as string } : {}),
        }))
    : undefined

  return {
    online,
    ...(str(raw.message) !== undefined ? { message: raw.message as string } : {}),
    ...(str(raw.daemonId) !== undefined ? { daemonId: raw.daemonId as string } : {}),
    ...(str(raw.pool) !== undefined ? { pool: raw.pool as string } : {}),
    ...(str(raw.relayUrl) !== undefined ? { relayUrl: raw.relayUrl as string } : {}),
    ...(typeof raw.connected === 'boolean' ? { connected: raw.connected } : {}),
    ...(typeof raw.draining === 'boolean' ? { draining: raw.draining } : {}),
    ...(sandbox !== undefined ? { sandbox } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(paused !== undefined ? { paused } : {}),
    ...(lanes !== undefined ? { lanes } : {}),
    ...(providers !== undefined ? { providers } : {}),
    ...(activeJobs !== undefined ? { activeJobs } : {}),
    ...(activeJobIds !== undefined ? { activeJobIds } : {}),
    ...(recentJobs !== undefined ? { recentJobs } : {}),
    ...(publicKey !== undefined ? { publicKey } : {}),
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, extra?: Record<string, string>): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', ...(extra ?? {}) })
  res.end(JSON.stringify(body))
}

function renderLocalUiHtml(nonce: string): string {
  const css = ':root{color-scheme:dark;--bg:#0b0f14;--panel:#131a22;--border:#26303d;--text:#e6edf3;--muted:#8b949e;--ok:#3fb950;--warn:#d29922;--err:#f85149;--accent:#58a6ff}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;line-height:1.5}header{display:flex;align-items:center;justify-content:space-between;padding:16px 24px;border-bottom:1px solid var(--border);background:var(--panel)}h1{margin:0;font-size:18px}main{max-width:1020px;margin:0 auto;padding:20px 24px 48px;display:grid;gap:16px}.banner{padding:12px 16px;border-radius:8px;border:1px solid var(--warn);background:rgba(210,153,34,.12);color:#f2cc60;display:none}.banner.visible{display:block}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px}.card{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:16px}.card h2{margin:0 0 10px;font-size:14px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted)}.kv{display:grid;grid-template-columns:110px 1fr;gap:6px 10px;font-size:13px}.kv dt{color:var(--muted)}.kv dd{margin:0;word-break:break-all}.pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600}.pill.ok{background:rgba(63,185,80,.18);color:var(--ok)}.pill.warn{background:rgba(210,153,34,.18);color:var(--warn)}.pill.err{background:rgba(248,81,73,.18);color:var(--err)}.controls{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}button{background:#21262d;color:var(--text);border:1px solid var(--border);border-radius:6px;padding:6px 12px;font-size:13px;cursor:pointer}button:hover{border-color:var(--accent)}code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--border)}th{color:var(--muted);font-weight:600}.empty{color:var(--muted);font-size:13px;margin:0}'
  const js = `(function(){var h=location.hash||'',m=/(?:^#|&)token=([^&]+)/.exec(h),tok=m?decodeURIComponent(m[1]):'';if(h)history.replaceState(null,'','/');var $=function(id){return document.getElementById(id)},banner=$('offline-banner'),pill=$('conn-pill'),dkv=$('daemon-kv'),lkv=$('lanes-kv'),pkb=$('pubkey-box'),pbox=$('providers-box'),jbox=$('jobs-box');function setBanner(t){banner.textContent=t||'';banner.classList.toggle('visible',!!t)}function kv(el,k,v){var dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=k;dd.textContent=v;el.appendChild(dt);el.appendChild(dd)}function tbl(el,cols,rows,empty){el.textContent='';if(!rows.length){var p=document.createElement('p');p.className='empty';p.textContent=empty;el.appendChild(p);return}var t=document.createElement('table'),hr=document.createElement('tr');cols.forEach(function(c){var th=document.createElement('th');th.textContent=c;hr.appendChild(th)});t.appendChild(hr);rows.forEach(function(r){var tr=document.createElement('tr');r.forEach(function(v){var td=document.createElement('td');td.textContent=String(v);tr.appendChild(td)});t.appendChild(tr)});el.appendChild(t)}function render(s){if(!s||!s.online){pill.textContent='Offline';pill.className='pill err';setBanner((s&&s.message)||'Daemon not running. Run pulld start or pulld service install.')}else{pill.textContent=s.connected?'Online':'Reconnecting';pill.className=s.connected?'pill ok':'pill warn';setBanner('')}dkv.textContent='';kv(dkv,'Daemon ID',(s&&s.daemonId)||'n/a');kv(dkv,'Relay',(s&&s.relayUrl)||'n/a');kv(dkv,'Pool',(s&&s.pool)||'default');kv(dkv,'Sandbox',(s&&s.sandbox)||'n/a');var ac=s&&typeof s.activeJobs==='number'?s.activeJobs:((s&&s.activeJobIds&&s.activeJobIds.length)||0);kv(dkv,'Active jobs',String(ac));lkv.textContent='';var rv=s&&s.lanes&&s.lanes.review,pt=s&&s.lanes&&s.lanes.patch;kv(lkv,'Review lane',rv?(rv.active+'/'+rv.budget+(rv.paused?' (paused)':'')):'n/a');kv(lkv,'Patch lane',pt?(pt.active+'/'+pt.budget+(pt.paused?' (paused)':'')):'n/a');pkb.textContent='';if(s&&s.publicKey){var c=document.createElement('code');c.textContent=s.publicKey;pkb.appendChild(c)}else{pkb.textContent='No E2EE key found. Run pulld login to generate one.'}tbl(pbox,['Provider','State','Detail'],((s&&s.providers)||[]).map(function(p){return[p.kind,p.cooldownUntil?'Cooldown':(p.ready?'Ready':'Unavailable'),p.detail||'']}),'No agent providers reported.');tbl(jbox,['Job','Repository','Lane','Status'],((s&&s.recentJobs)||[]).map(function(j){return[j.jobId,j.repo,j.lane,j.status]}),'No recent jobs recorded.')}function api(path,init){var hdr=Object.assign({authorization:'Bearer '+tok},(init&&init.headers)||{});return fetch(path,Object.assign({},init||{},{headers:hdr}))}function refresh(){if(!tok){setBanner('Missing session token in URL fragment. Re-open the URL printed by pulld ui.');pill.textContent='Locked';pill.className='pill err';return}api('/api/status').then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.json()}).then(render).catch(function(e){setBanner('Status request failed: '+e.message)})}function connect(){if(!tok)return;api('/api/events-ticket',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}).then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.json()}).then(function(d){var es=new EventSource('/api/events?ticket='+encodeURIComponent(d.ticket));es.addEventListener('status',function(ev){try{render(JSON.parse(ev.data))}catch(_){}});es.onerror=function(){es.close();setTimeout(connect,3000)}}).catch(function(){setTimeout(connect,5000)})}document.querySelectorAll('button[data-action]').forEach(function(b){b.addEventListener('click',function(){api('/api/'+b.getAttribute('data-action'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({lane:b.getAttribute('data-lane')||'all'})}).then(function(r){return r.json()}).then(function(x){if(x&&x.status)render(x.status);else if(x&&x.error)setBanner(x.error)}).catch(function(e){setBanner('Control action failed: '+e.message)})})});refresh();connect()})();`
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pulld Local Console</title><style>${css}</style></head><body><header><h1>Pulld Local Console</h1><span id="conn-pill" class="pill warn">Connecting</span></header><main><div id="offline-banner" class="banner"></div><section class="grid"><div class="card"><h2>Daemon</h2><dl class="kv" id="daemon-kv"></dl></div><div class="card"><h2>Lanes</h2><dl class="kv" id="lanes-kv"></dl><div class="controls"><button type="button" data-action="pause" data-lane="all">Pause all</button><button type="button" data-action="resume" data-lane="all">Resume all</button><button type="button" data-action="pause" data-lane="review">Pause review</button><button type="button" data-action="resume" data-lane="review">Resume review</button><button type="button" data-action="pause" data-lane="patch">Pause patch</button><button type="button" data-action="resume" data-lane="patch">Resume patch</button></div></div><div class="card"><h2>E2EE Public Key</h2><p id="pubkey-box" class="empty">Not configured</p></div></section><section class="card"><h2>Agent Providers</h2><div id="providers-box"><p class="empty">No provider data yet.</p></div></section><section class="card"><h2>Recent Jobs</h2><div id="jobs-box"><p class="empty">No recent jobs.</p></div></section></main><script nonce="${nonce}">${js}</script></body></html>`
}

export function resolveDefaultControlSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_STATE_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.local', 'state'), 'pulld', 'control.sock')
}

export function createControlSocketUiBackend(options: ControlSocketUiBackendOptions = {}): {
  getStatus: () => Promise<LocalUiStatusSnapshot>
  pause: (lane: LocalUiLane) => Promise<Result<LocalUiStatusSnapshot, TaskFailure>>
  resume: (lane: LocalUiLane) => Promise<Result<LocalUiStatusSnapshot, TaskFailure>>
} {
  const env = options.env ?? process.env
  const socketPath = options.socketPath?.trim() || resolveDefaultControlSocketPath(env)
  const e2eeKeyPath = options.e2eeKeyPath?.trim() || resolveDefaultE2eeKeyPath(env)
  const timeoutMs = options.timeoutMs ?? 5000
  const readPubKey = async (): Promise<string | undefined> => {
    const loaded = await loadE2eeKeyPair(e2eeKeyPath)
    return loaded._tag === 'Ok' && loaded.value ? loaded.value.publicKey : undefined
  }

  const getStatus = async (): Promise<LocalUiStatusSnapshot> => {
    const res = await requestControl({ path: socketPath, command: 'status', args: {}, timeoutMs })
    if (res === null || res._tag === 'Err') {
      const publicKey = await readPubKey()
      return {
        online: false,
        message: res === null ? 'Daemon not running. Run `pulld start` or `pulld service install`.' : res.error.message,
        ...(publicKey !== undefined ? { publicKey } : {}),
      }
    }
    const sanitized = sanitizeLocalUiStatus(res.value)
    if (sanitized.publicKey === undefined) {
      const publicKey = await readPubKey()
      if (publicKey !== undefined)
        return { ...sanitized, publicKey }
    }
    return sanitized
  }

  const runAction = async (command: 'pause' | 'resume', lane: LocalUiLane): Promise<Result<LocalUiStatusSnapshot, TaskFailure>> => {
    const res = await requestControl({ path: socketPath, command, args: { lane }, timeoutMs })
    if (res === null)
      return err({ _tag: 'Transient', message: 'Daemon not running. Run `pulld start` or `pulld service install`.' })
    return res._tag === 'Err' ? res : ok(await getStatus())
  }

  return { getStatus, pause: l => runAction('pause', l), resume: l => runAction('resume', l) }
}

export async function startLocalUiServer(options: StartLocalUiServerOptions): Promise<Result<LocalUiServerHandle, TaskFailure>> {
  const host = options.host ?? '127.0.0.1'
  if (host !== '127.0.0.1')
    return err({ _tag: 'Authorization', message: `Refusing to bind local UI to non-loopback host "${host}". Only 127.0.0.1 is permitted.` })

  const requestedPort = options.port ?? DEFAULT_LOCAL_UI_PORT
  if (!Number.isSafeInteger(requestedPort) || requestedPort < 0 || requestedPort > 65_535)
    return err({ _tag: 'Configuration', message: 'Local UI port must be an integer between 0 and 65535.' })

  const pollIntervalMs = Math.max(250, options.pollIntervalMs ?? DEFAULT_SSE_POLL_MS)
  const eventTicketTtlMs = Math.max(1000, options.eventTicketTtlMs ?? DEFAULT_EVENT_TICKET_TTL_MS)
  const sessionToken = randomBytes(32).toString('base64url')
  const sseClients = new Set<ServerResponse>()
  const eventTickets = new Map<string, number>()
  let boundPort = 0
  let closed = false

  const pruneTickets = (nowMs: number): void => {
    for (const [k, exp] of eventTickets.entries()) {
      if (exp <= nowMs)
        eventTickets.delete(k)
    }
  }
  const issueTicket = (): string => {
    const nowMs = Date.now()
    pruneTickets(nowMs)
    if (eventTickets.size >= MAX_PENDING_EVENT_TICKETS) {
      const oldest = eventTickets.keys().next().value
      if (oldest !== undefined)
        eventTickets.delete(oldest)
    }
    const ticket = randomBytes(24).toString('base64url')
    eventTickets.set(ticket, nowMs + eventTicketTtlMs)
    return ticket
  }
  const consumeTicket = (candidate: string): boolean => {
    const nowMs = Date.now()
    pruneTickets(nowMs)
    for (const [ticket, exp] of eventTickets.entries()) {
      if (constantTimeStrEqual(ticket, candidate)) {
        eventTickets.delete(ticket)
        return exp > nowMs
      }
    }
    return false
  }
  const writeSse = (res: ServerResponse, event: string, payload: unknown): void => {
    if (!res.writableEnded && !res.destroyed)
      res.write(`event: ${event.replace(/[\r\n]/g, '')}\ndata: ${JSON.stringify(payload)}\n\n`)
  }
  const broadcast = (event: string, payload: unknown): void => {
    for (const client of sseClients)
      writeSse(client, event, payload)
  }
  const getSanitizedStatus = async (): Promise<LocalUiStatusSnapshot> => sanitizeLocalUiStatus(
    await Promise.resolve().then(() => options.getStatus()).catch((e: unknown): LocalUiStatusSnapshot => ({ online: false, message: e instanceof Error ? e.message : String(e) })),
  )

  const ssePollTimer = setInterval(() => {
    if (!closed && sseClients.size > 0) {
      void getSanitizedStatus().then((s) => {
        if (!closed)
          broadcast('status', s)
      })
    }
  }, pollIntervalMs)
  ssePollTimer.unref()

  const server = createServer((req, res) => {
    if (!isAllowedHost(req.headers.host, boundPort))
      return sendJson(res, 403, { error: 'Forbidden host header.' })
    const parsedUrl = parseLoopbackUrl(req.url, boundPort)
    if (!parsedUrl)
      return sendJson(res, 400, { error: 'Malformed request URL.' })
    const isApi = parsedUrl.pathname.startsWith('/api/')
    if ((isApi || req.method === 'POST') && !isAllowedOrigin(req.headers.origin, boundPort))
      return sendJson(res, 403, { error: 'Forbidden cross-origin request.' })

    if (parsedUrl.pathname === '/' && req.method === 'GET') {
      const nonce = randomBytes(16).toString('base64url')
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'`,
        'cache-control': 'no-store',
        'x-frame-options': 'DENY',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      })
      res.end(renderLocalUiHtml(nonce))
      return
    }

    if (parsedUrl.pathname === '/api/events') {
      if (req.method !== 'GET')
        return sendJson(res, 405, { error: 'Method not allowed.' }, { allow: 'GET' })
      if (parsedUrl.searchParams.has('token'))
        return sendJson(res, 401, { error: 'Bearer token must not be passed in URL query string. Use Authorization header or /api/events-ticket.' })
      const bearer = extractBearer(req.headers.authorization)
      const ticket = parsedUrl.searchParams.get('ticket')
      if (!((bearer !== null && constantTimeStrEqual(bearer, sessionToken)) || (ticket !== null && consumeTicket(ticket))))
        return sendJson(res, 401, { error: 'Unauthorized.' })

      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'connection': 'keep-alive', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff' })
      sseClients.add(res)
      req.on('close', () => sseClients.delete(res))
      void getSanitizedStatus().then(s => writeSse(res, 'status', s))
      return
    }

    if (isApi) {
      const bearer = extractBearer(req.headers.authorization)
      if (!bearer || !constantTimeStrEqual(bearer, sessionToken))
        return sendJson(res, 401, { error: 'Unauthorized.' })
      if (parsedUrl.pathname === '/api/status') {
        if (req.method !== 'GET')
          return sendJson(res, 405, { error: 'Method not allowed.' }, { allow: 'GET' })
        void getSanitizedStatus().then(s => sendJson(res, 200, s))
        return
      }
      if (parsedUrl.pathname === '/api/events-ticket') {
        if (req.method !== 'POST')
          return sendJson(res, 405, { error: 'Method not allowed.' }, { allow: 'POST' })
        return sendJson(res, 200, { ticket: issueTicket(), expiresInMs: eventTicketTtlMs })
      }
      if (parsedUrl.pathname === '/api/pause' || parsedUrl.pathname === '/api/resume') {
        if (req.method !== 'POST')
          return sendJson(res, 405, { error: 'Method not allowed.' }, { allow: 'POST' })
        if (!isJsonCt(req.headers['content-type']))
          return sendJson(res, 415, { error: 'Content-Type must be application/json.' })
        const isPause = parsedUrl.pathname === '/api/pause'
        void readBoundedJsonBody(req, MAX_API_BODY_BYTES).then(async (bodyRes) => {
          if (bodyRes._tag === 'Err')
            return sendJson(res, bodyRes.error.status, { error: bodyRes.error.message })
          const laneRes = parseLaneField(bodyRes.value)
          if (laneRes._tag === 'Err')
            return sendJson(res, 400, { error: laneRes.error.message })
          const outcome = await Promise.resolve()
            .then(() => isPause ? options.pause(laneRes.value) : options.resume(laneRes.value))
            .catch((e: unknown) => err<TaskFailure>({ _tag: 'Transient', message: e instanceof Error ? e.message : String(e) }))
          if (outcome._tag === 'Err')
            return sendJson(res, outcome.error._tag === 'Configuration' ? 400 : outcome.error._tag === 'Authorization' ? 403 : 503, { error: outcome.error.message })
          const sanitized = sanitizeLocalUiStatus(outcome.value)
          broadcast('status', sanitized)
          sendJson(res, 200, { ok: true, status: sanitized })
        })
        return
      }
    }

    sendJson(res, 404, { error: 'Not found.' })
  })

  const bindRes = await new Promise<Result<number, TaskFailure>>((resolveBind) => {
    server.once('error', (e: Error) => resolveBind(err({ _tag: 'Configuration', message: `Failed to bind local UI server on 127.0.0.1:${requestedPort}: ${e.message}` })))
    server.listen(requestedPort, '127.0.0.1', () => {
      const addr = server.address()
      resolveBind(addr && typeof addr !== 'string' ? ok(addr.port) : err({ _tag: 'Configuration', message: 'Failed to determine local UI server port.' }))
    })
  })
  if (bindRes._tag === 'Err') {
    clearInterval(ssePollTimer)
    server.close()
    return bindRes
  }

  boundPort = bindRes.value
  const origin = `http://127.0.0.1:${boundPort}`
  return ok({
    host: '127.0.0.1',
    port: boundPort,
    origin,
    token: sessionToken,
    url: `${origin}/#token=${sessionToken}`,
    emitEvent: (event: string, payload: JsonValue) => {
      if (!closed)
        broadcast(event, payload)
    },
    close: async () => {
      if (closed)
        return
      closed = true
      clearInterval(ssePollTimer)
      eventTickets.clear()
      for (const client of sseClients)
        client.end()
      sseClients.clear()
      await new Promise<void>((resolveClose) => {
        server.closeAllConnections?.()
        server.close(() => resolveClose())
      })
    },
  })
}
