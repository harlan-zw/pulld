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

export interface LocalUiLaneBudget {
  readonly budget: number
  readonly active: number
  readonly paused: boolean
}

export interface LocalUiProviderStatus {
  readonly kind: string
  readonly ready: boolean
  readonly detail?: string
  readonly cooldownUntil?: number
}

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
  readonly paused?: {
    readonly review: boolean
    readonly patch: boolean
    readonly all: boolean
  }
  readonly lanes?: {
    readonly review: LocalUiLaneBudget
    readonly patch: LocalUiLaneBudget
  }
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

export interface ControlSocketUiBackendOptions {
  socketPath?: string
  env?: NodeJS.ProcessEnv
  e2eeKeyPath?: string
  timeoutMs?: number
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.byteLength !== bufB.byteLength)
    return false
  return timingSafeEqual(bufA, bufB)
}

function isAllowedLoopbackHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader)
    return false
  const normalized = hostHeader.trim().toLowerCase()
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`
}

function isAllowedLoopbackOrigin(originHeader: string | undefined, port: number): boolean {
  if (originHeader === undefined)
    return true
  const normalized = originHeader.trim().toLowerCase()
  return normalized === `http://127.0.0.1:${port}` || normalized === `http://localhost:${port}`
}

function parseLoopbackRequestUrl(rawUrl: string | undefined, port: number): URL | null {
  try {
    return new URL(rawUrl ?? '/', `http://127.0.0.1:${port}`)
  }
  catch {
    return null
  }
}

function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader)
    return null
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim())
  return match?.[1] ?? null
}

function isJsonContentType(header: string | undefined): boolean {
  if (!header)
    return false
  const mediaType = header.split(';')[0]?.trim().toLowerCase()
  return mediaType === 'application/json'
}

function readBoundedJsonBody(req: IncomingMessage, maxBytes: number): Promise<Result<Record<string, unknown>, { status: number, message: string }>> {
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const finish = (result: Result<Record<string, unknown>, { status: number, message: string }>): void => {
      if (settled)
        return
      settled = true
      resolvePromise(result)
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
      if (!raw) {
        finish(ok({}))
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw) as unknown
      }
      catch {
        finish(err({ status: 400, message: 'Request body must be valid JSON.' }))
        return
      }
      if (!isPlainObject(parsed)) {
        finish(err({ status: 400, message: 'Request body must be a JSON object.' }))
        return
      }
      finish(ok(parsed))
    })
  })
}

function parseLaneField(body: Record<string, unknown>): Result<LocalUiLane, TaskFailure> {
  const raw = body.lane
  if (raw === undefined)
    return ok('all')
  if (typeof raw !== 'string')
    return err({ _tag: 'Configuration', message: 'Field "lane" must be "all", "review", or "patch".' })
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'all' || normalized === 'review' || normalized === 'patch')
    return ok(normalized)
  return err({ _tag: 'Configuration', message: 'Field "lane" must be "all", "review", or "patch".' })
}

function sanitizeLaneBudget(raw: unknown): LocalUiLaneBudget | undefined {
  if (!isPlainObject(raw))
    return undefined
  const budget = typeof raw.budget === 'number'
    ? raw.budget
    : (typeof raw.maxConcurrency === 'number' ? raw.maxConcurrency : undefined)
  if (budget === undefined || typeof raw.active !== 'number' || typeof raw.paused !== 'boolean')
    return undefined
  return {
    budget,
    active: raw.active,
    paused: raw.paused,
  }
}

/**
 * Strips any unknown or secret-bearing fields before serializing status to the local Web UI.
 * Accepts both normalized `LocalUiStatusSnapshot` and raw daemon `control.sock` status payloads.
 */
export function sanitizeLocalUiStatus(raw: unknown): LocalUiStatusSnapshot {
  if (!isPlainObject(raw)) {
    return {
      online: false,
      message: 'Daemon status is unavailable.',
    }
  }
  const online = raw.online === true || (raw.online === undefined && typeof raw.daemonId === 'string')
  const message = typeof raw.message === 'string' ? raw.message : undefined
  const daemonId = typeof raw.daemonId === 'string' ? raw.daemonId : undefined
  const pool = typeof raw.pool === 'string' ? raw.pool : undefined
  const relayUrl = typeof raw.relayUrl === 'string' ? raw.relayUrl : undefined
  const connected = typeof raw.connected === 'boolean' ? raw.connected : undefined
  const draining = typeof raw.draining === 'boolean' ? raw.draining : undefined
  const sandbox = typeof raw.sandbox === 'string'
    ? raw.sandbox
    : (typeof raw.sandboxBackend === 'string' ? raw.sandboxBackend : undefined)
  const concurrency = typeof raw.concurrency === 'number' && Number.isFinite(raw.concurrency)
    ? raw.concurrency
    : (typeof raw.maxConcurrency === 'number' && Number.isFinite(raw.maxConcurrency) ? raw.maxConcurrency : undefined)
  const publicKey = typeof raw.publicKey === 'string' && raw.publicKey.startsWith('pulld_pk_v1.')
    ? raw.publicKey
    : undefined

  let lanes: LocalUiStatusSnapshot['lanes']
  if (isPlainObject(raw.lanes)) {
    const review = sanitizeLaneBudget(raw.lanes.review)
    const patch = sanitizeLaneBudget(raw.lanes.patch)
    if (review && patch)
      lanes = { review, patch }
  }

  let paused: LocalUiStatusSnapshot['paused']
  if (isPlainObject(raw.paused) && typeof raw.paused.review === 'boolean' && typeof raw.paused.patch === 'boolean') {
    paused = {
      review: raw.paused.review,
      patch: raw.paused.patch,
      all: typeof raw.paused.all === 'boolean' ? raw.paused.all : (raw.paused.review && raw.paused.patch),
    }
  }
  else if (lanes) {
    paused = {
      review: lanes.review.paused,
      patch: lanes.patch.paused,
      all: lanes.review.paused && lanes.patch.paused,
    }
  }

  let providers: LocalUiProviderStatus[] | undefined
  const rawProviders = Array.isArray(raw.providers) ? raw.providers : (Array.isArray(raw.drivers) ? raw.drivers : null)
  if (rawProviders) {
    const nowMs = Date.now()
    providers = rawProviders
      .filter((item): item is Record<string, unknown> =>
        isPlainObject(item)
        && (typeof item.kind === 'string' || typeof item.id === 'string')
        && typeof item.ready === 'boolean',
      )
      .map((item) => {
        const kind = (typeof item.kind === 'string' ? item.kind : item.id) as string
        const cooldownUntil = typeof item.cooldownUntil === 'number' && Number.isFinite(item.cooldownUntil)
          ? item.cooldownUntil
          : (typeof item.cooldownRemainingSec === 'number' && Number.isFinite(item.cooldownRemainingSec) && item.cooldownRemainingSec > 0
              ? nowMs + Math.round(item.cooldownRemainingSec * 1000)
              : undefined)
        return {
          kind,
          ready: item.ready as boolean,
          ...(typeof item.detail === 'string' ? { detail: item.detail } : {}),
          ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
        }
      })
  }

  let activeJobIds: string[] | undefined
  if (Array.isArray(raw.activeJobIds))
    activeJobIds = raw.activeJobIds.filter((id): id is string => typeof id === 'string')

  const activeJobs = typeof raw.activeJobs === 'number' && Number.isFinite(raw.activeJobs) && raw.activeJobs >= 0
    ? raw.activeJobs
    : (activeJobIds !== undefined
        ? activeJobIds.length
        : (lanes !== undefined ? lanes.review.active + lanes.patch.active : undefined))

  let recentJobs: LocalUiRecentJob[] | undefined
  if (Array.isArray(raw.recentJobs)) {
    recentJobs = raw.recentJobs
      .filter((item): item is Record<string, unknown> =>
        isPlainObject(item)
        && (typeof item.jobId === 'string' || typeof item.id === 'string')
        && typeof item.repo === 'string'
        && typeof item.lane === 'string'
        && typeof item.trigger === 'string'
        && typeof item.status === 'string'
        && (typeof item.startedAt === 'number' || typeof item.finishedAt === 'number'),
      )
      .map(item => ({
        jobId: (typeof item.jobId === 'string' ? item.jobId : item.id) as string,
        repo: item.repo as string,
        lane: item.lane as string,
        trigger: item.trigger as string,
        status: item.status as string,
        startedAt: (typeof item.startedAt === 'number' ? item.startedAt : item.finishedAt) as number,
        ...(typeof item.finishedAt === 'number' ? { finishedAt: item.finishedAt } : {}),
        ...(typeof item.message === 'string' ? { message: item.message } : {}),
      }))
  }

  return {
    online,
    ...(message !== undefined ? { message } : {}),
    ...(daemonId !== undefined ? { daemonId } : {}),
    ...(pool !== undefined ? { pool } : {}),
    ...(relayUrl !== undefined ? { relayUrl } : {}),
    ...(connected !== undefined ? { connected } : {}),
    ...(draining !== undefined ? { draining } : {}),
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

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    ...(extraHeaders ?? {}),
  })
  res.end(JSON.stringify(body))
}

function renderLocalUiHtml(nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pulld Local Console</title>
<style>
  :root { color-scheme: dark; --bg: #0b0f14; --panel: #131a22; --border: #26303d; --text: #e6edf3; --muted: #8b949e; --ok: #3fb950; --warn: #d29922; --err: #f85149; --accent: #58a6ff; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; line-height: 1.5; }
  header { display: flex; align-items: center; justify-content: space-between; padding: 16px 24px; border-bottom: 1px solid var(--border); background: var(--panel); }
  h1 { margin: 0; font-size: 18px; letter-spacing: 0.01em; }
  main { max-width: 1020px; margin: 0 auto; padding: 20px 24px 48px; display: grid; gap: 16px; }
  .banner { padding: 12px 16px; border-radius: 8px; border: 1px solid var(--warn); background: rgba(210, 153, 34, 0.12); color: #f2cc60; display: none; }
  .banner.visible { display: block; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 16px; }
  .card h2 { margin: 0 0 10px; font-size: 14px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
  .kv { display: grid; grid-template-columns: 110px 1fr; gap: 6px 10px; font-size: 13px; }
  .kv dt { color: var(--muted); }
  .kv dd { margin: 0; word-break: break-all; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; }
  .pill.ok { background: rgba(63, 185, 80, 0.18); color: var(--ok); }
  .pill.warn { background: rgba(210, 153, 34, 0.18); color: var(--warn); }
  .pill.err { background: rgba(248, 81, 73, 0.18); color: var(--err); }
  .controls { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
  button { background: #21262d; color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 12px; font-size: 13px; cursor: pointer; }
  button:hover { border-color: var(--accent); }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
  th { color: var(--muted); font-weight: 600; }
  .empty { color: var(--muted); font-size: 13px; margin: 0; }
</style>
</head>
<body>
<header>
  <h1>Pulld Local Console</h1>
  <span id="conn-pill" class="pill warn">Connecting</span>
</header>
<main>
  <div id="offline-banner" class="banner"></div>
  <section class="grid">
    <div class="card">
      <h2>Daemon</h2>
      <dl class="kv" id="daemon-kv"></dl>
    </div>
    <div class="card">
      <h2>Lanes</h2>
      <dl class="kv" id="lanes-kv"></dl>
      <div class="controls">
        <button type="button" data-action="pause" data-lane="all">Pause all</button>
        <button type="button" data-action="resume" data-lane="all">Resume all</button>
        <button type="button" data-action="pause" data-lane="review">Pause review</button>
        <button type="button" data-action="resume" data-lane="review">Resume review</button>
        <button type="button" data-action="pause" data-lane="patch">Pause patch</button>
        <button type="button" data-action="resume" data-lane="patch">Resume patch</button>
      </div>
    </div>
    <div class="card">
      <h2>E2EE Public Key</h2>
      <p id="pubkey-box" class="empty">Not configured</p>
    </div>
  </section>
  <section class="card">
    <h2>Agent Providers</h2>
    <div id="providers-box"><p class="empty">No provider data yet.</p></div>
  </section>
  <section class="card">
    <h2>Recent Jobs</h2>
    <div id="jobs-box"><p class="empty">No recent jobs.</p></div>
  </section>
</main>
<script nonce="${nonce}">
(function () {
  var hash = window.location.hash || '';
  var match = /(?:^#|&)token=([^&]+)/.exec(hash);
  var token = match ? decodeURIComponent(match[1]) : '';
  if (hash) {
    window.history.replaceState(null, '', '/');
  }
  var banner = document.getElementById('offline-banner');
  var connPill = document.getElementById('conn-pill');
  var daemonKv = document.getElementById('daemon-kv');
  var lanesKv = document.getElementById('lanes-kv');
  var pubkeyBox = document.getElementById('pubkey-box');
  var providersBox = document.getElementById('providers-box');
  var jobsBox = document.getElementById('jobs-box');

  function setBanner(text) {
    if (!text) {
      banner.textContent = '';
      banner.classList.remove('visible');
      return;
    }
    banner.textContent = text;
    banner.classList.add('visible');
  }

  function appendKv(container, label, value) {
    var dt = document.createElement('dt');
    dt.textContent = label;
    var dd = document.createElement('dd');
    dd.textContent = value;
    container.appendChild(dt);
    container.appendChild(dd);
  }

  function renderStatus(status) {
    if (!status || !status.online) {
      connPill.textContent = 'Offline';
      connPill.className = 'pill err';
      setBanner((status && status.message) || 'Daemon not running. Run pulld start or pulld service install.');
    } else {
      connPill.textContent = status.connected ? 'Online' : 'Reconnecting';
      connPill.className = status.connected ? 'pill ok' : 'pill warn';
      setBanner('');
    }

    daemonKv.textContent = '';
    appendKv(daemonKv, 'Daemon ID', (status && status.daemonId) || 'n/a');
    appendKv(daemonKv, 'Relay', (status && status.relayUrl) || 'n/a');
    appendKv(daemonKv, 'Pool', (status && status.pool) || 'default');
    appendKv(daemonKv, 'Sandbox', (status && status.sandbox) || 'n/a');
    var activeCount = status && typeof status.activeJobs === 'number'
      ? status.activeJobs
      : ((status && status.activeJobIds && status.activeJobIds.length) || 0);
    appendKv(daemonKv, 'Active jobs', String(activeCount));

    lanesKv.textContent = '';
    var review = status && status.lanes && status.lanes.review;
    var patch = status && status.lanes && status.lanes.patch;
    appendKv(lanesKv, 'Review lane', review ? (review.active + '/' + review.budget + (review.paused ? ' (paused)' : '')) : 'n/a');
    appendKv(lanesKv, 'Patch lane', patch ? (patch.active + '/' + patch.budget + (patch.paused ? ' (paused)' : '')) : 'n/a');

    pubkeyBox.textContent = '';
    if (status && status.publicKey) {
      var code = document.createElement('code');
      code.textContent = status.publicKey;
      pubkeyBox.appendChild(code);
    } else {
      pubkeyBox.textContent = 'No E2EE key found. Run pulld login to generate one.';
    }

    providersBox.textContent = '';
    var providers = (status && status.providers) || [];
    if (providers.length === 0) {
      var ep = document.createElement('p');
      ep.className = 'empty';
      ep.textContent = 'No agent providers reported.';
      providersBox.appendChild(ep);
    } else {
      var pt = document.createElement('table');
      var ph = document.createElement('tr');
      ['Provider', 'State', 'Detail'].forEach(function (h) {
        var th = document.createElement('th');
        th.textContent = h;
        ph.appendChild(th);
      });
      pt.appendChild(ph);
      providers.forEach(function (p) {
        var tr = document.createElement('tr');
        var td1 = document.createElement('td');
        td1.textContent = p.kind;
        var td2 = document.createElement('td');
        td2.textContent = p.cooldownUntil ? 'Cooldown' : (p.ready ? 'Ready' : 'Unavailable');
        var td3 = document.createElement('td');
        td3.textContent = p.detail || '';
        tr.appendChild(td1);
        tr.appendChild(td2);
        tr.appendChild(td3);
        pt.appendChild(tr);
      });
      providersBox.appendChild(pt);
    }

    jobsBox.textContent = '';
    var jobs = (status && status.recentJobs) || [];
    if (jobs.length === 0) {
      var ej = document.createElement('p');
      ej.className = 'empty';
      ej.textContent = 'No recent jobs recorded.';
      jobsBox.appendChild(ej);
    } else {
      var jt = document.createElement('table');
      var jh = document.createElement('tr');
      ['Job', 'Repository', 'Lane', 'Status'].forEach(function (h) {
        var th = document.createElement('th');
        th.textContent = h;
        jh.appendChild(th);
      });
      jt.appendChild(jh);
      jobs.forEach(function (j) {
        var tr = document.createElement('tr');
        [j.jobId, j.repo, j.lane, j.status].forEach(function (v) {
          var td = document.createElement('td');
          td.textContent = String(v);
          tr.appendChild(td);
        });
        jt.appendChild(tr);
      });
      jobsBox.appendChild(jt);
    }
  }

  function apiFetch(path, init) {
    var headers = Object.assign({ authorization: 'Bearer ' + token }, (init && init.headers) || {});
    return fetch(path, Object.assign({}, init || {}, { headers: headers }));
  }

  function refreshStatus() {
    if (!token) {
      setBanner('Missing session token in URL fragment. Re-open the URL printed by pulld ui.');
      connPill.textContent = 'Locked';
      connPill.className = 'pill err';
      return;
    }
    apiFetch('/api/status').then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(renderStatus).catch(function (err) {
      setBanner('Status request failed: ' + err.message);
    });
  }

  function connectEvents() {
    if (!token) return;
    apiFetch('/api/events-ticket', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (data) {
        var es = new EventSource('/api/events?ticket=' + encodeURIComponent(data.ticket));
        es.addEventListener('status', function (ev) {
          try { renderStatus(JSON.parse(ev.data)); } catch (_) {}
        });
        es.onerror = function () {
          es.close();
          window.setTimeout(connectEvents, 3000);
        };
      })
      .catch(function () {
        window.setTimeout(connectEvents, 5000);
      });
  }

  document.querySelectorAll('button[data-action]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var action = btn.getAttribute('data-action');
      var lane = btn.getAttribute('data-lane') || 'all';
      apiFetch('/api/' + action, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ lane: lane }),
      }).then(function (r) { return r.json(); }).then(function (body) {
        if (body && body.status) renderStatus(body.status);
        else if (body && body.error) setBanner(body.error);
      }).catch(function (err) {
        setBanner('Control action failed: ' + err.message);
      });
    });
  });

  refreshStatus();
  connectEvents();
})();
</script>
</body>
</html>`
}

export function resolveDefaultControlSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const xdgState = env.XDG_STATE_HOME?.trim()
  const base = xdgState || join(env.HOME?.trim() || homedir(), '.local', 'state')
  return join(base, 'pulld', 'control.sock')
}

/**
 * Connects the local Web UI server to a running Pulld daemon's Unix control socket,
 * falling back cleanly to an offline status banner when no daemon is running.
 */
export function createControlSocketUiBackend(options: ControlSocketUiBackendOptions = {}): {
  getStatus: () => Promise<LocalUiStatusSnapshot>
  pause: (lane: LocalUiLane) => Promise<Result<LocalUiStatusSnapshot, TaskFailure>>
  resume: (lane: LocalUiLane) => Promise<Result<LocalUiStatusSnapshot, TaskFailure>>
} {
  const env = options.env ?? process.env
  const socketPath = options.socketPath?.trim() || resolveDefaultControlSocketPath(env)
  const e2eeKeyPath = options.e2eeKeyPath?.trim() || resolveDefaultE2eeKeyPath(env)
  const timeoutMs = options.timeoutMs ?? 5000

  const readPublicKey = async (): Promise<string | undefined> => {
    const loaded = await loadE2eeKeyPair(e2eeKeyPath)
    return loaded._tag === 'Ok' && loaded.value ? loaded.value.publicKey : undefined
  }

  const getStatus = async (): Promise<LocalUiStatusSnapshot> => {
    const response = await requestControl({
      path: socketPath,
      command: 'status',
      args: {},
      timeoutMs,
    })
    if (response === null) {
      const publicKey = await readPublicKey()
      return {
        online: false,
        message: 'Daemon not running. Run `pulld start` or `pulld service install`.',
        ...(publicKey !== undefined ? { publicKey } : {}),
      }
    }
    if (response._tag === 'Err') {
      const publicKey = await readPublicKey()
      return {
        online: false,
        message: response.error.message,
        ...(publicKey !== undefined ? { publicKey } : {}),
      }
    }
    const sanitized = sanitizeLocalUiStatus(response.value)
    if (sanitized.publicKey === undefined) {
      const publicKey = await readPublicKey()
      if (publicKey !== undefined)
        return { ...sanitized, publicKey }
    }
    return sanitized
  }

  const runControlAction = async (
    command: 'pause' | 'resume',
    lane: LocalUiLane,
  ): Promise<Result<LocalUiStatusSnapshot, TaskFailure>> => {
    const response = await requestControl({
      path: socketPath,
      command,
      args: { lane },
      timeoutMs,
    })
    if (response === null) {
      return err({
        _tag: 'Transient',
        message: 'Daemon not running. Run `pulld start` or `pulld service install`.',
      })
    }
    if (response._tag === 'Err')
      return response
    // Daemon pause/resume returns a compact ack; fetch fresh full status snapshot for the UI.
    return ok(await getStatus())
  }

  return {
    getStatus,
    pause: lane => runControlAction('pause', lane),
    resume: lane => runControlAction('resume', lane),
  }
}

/**
 * Starts a hardened loopback-only (`127.0.0.1`) HTTP UI server protected against DNS rebinding,
 * cross-site CSRF, framing, and token leakage into URLs.
 */
export async function startLocalUiServer(
  options: StartLocalUiServerOptions,
): Promise<Result<LocalUiServerHandle, TaskFailure>> {
  const host = options.host ?? '127.0.0.1'
  if (host !== '127.0.0.1') {
    return err({
      _tag: 'Authorization',
      message: `Refusing to bind local UI to non-loopback host "${host}". Only 127.0.0.1 is permitted.`,
    })
  }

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

  const pruneExpiredTickets = (nowMs: number): void => {
    for (const [ticket, exp] of eventTickets.entries()) {
      if (exp <= nowMs)
        eventTickets.delete(ticket)
    }
  }

  const issueEventTicket = (): string => {
    const nowMs = Date.now()
    pruneExpiredTickets(nowMs)
    if (eventTickets.size >= MAX_PENDING_EVENT_TICKETS) {
      const oldestKey = eventTickets.keys().next().value
      if (oldestKey !== undefined)
        eventTickets.delete(oldestKey)
    }
    const ticket = randomBytes(24).toString('base64url')
    eventTickets.set(ticket, nowMs + eventTicketTtlMs)
    return ticket
  }

  const consumeEventTicket = (candidate: string): boolean => {
    const nowMs = Date.now()
    pruneExpiredTickets(nowMs)
    for (const [ticket, exp] of eventTickets.entries()) {
      if (constantTimeStringEqual(ticket, candidate)) {
        eventTickets.delete(ticket)
        return exp > nowMs
      }
    }
    return false
  }

  const writeSseEvent = (res: ServerResponse, event: string, payload: unknown): void => {
    if (res.writableEnded || res.destroyed)
      return
    const safeEvent = event.replace(/[\r\n]/g, '')
    res.write(`event: ${safeEvent}\ndata: ${JSON.stringify(payload)}\n\n`)
  }

  const broadcastEvent = (event: string, payload: unknown): void => {
    for (const client of sseClients)
      writeSseEvent(client, event, payload)
  }

  const getSanitizedStatus = async (): Promise<LocalUiStatusSnapshot> => {
    const raw = await Promise.resolve().then(() => options.getStatus()).catch((error: unknown): LocalUiStatusSnapshot => ({
      online: false,
      message: error instanceof Error ? error.message : String(error),
    }))
    return sanitizeLocalUiStatus(raw)
  }

  const ssePollTimer = setInterval(() => {
    if (closed || sseClients.size === 0)
      return
    void getSanitizedStatus().then((status) => {
      if (!closed)
        broadcastEvent('status', status)
    })
  }, pollIntervalMs)
  ssePollTimer.unref()

  const server = createServer((req, res) => {
    if (!isAllowedLoopbackHost(req.headers.host, boundPort)) {
      sendJson(res, 403, { error: 'Forbidden host header.' })
      return
    }

    const parsedUrl = parseLoopbackRequestUrl(req.url, boundPort)
    if (!parsedUrl) {
      sendJson(res, 400, { error: 'Malformed request URL.' })
      return
    }
    const isApi = parsedUrl.pathname.startsWith('/api/')
    if ((isApi || req.method === 'POST') && !isAllowedLoopbackOrigin(req.headers.origin, boundPort)) {
      sendJson(res, 403, { error: 'Forbidden cross-origin request.' })
      return
    }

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
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed.' }, { allow: 'GET' })
        return
      }
      if (parsedUrl.searchParams.has('token')) {
        sendJson(res, 401, { error: 'Bearer token must not be passed in URL query string. Use Authorization header or /api/events-ticket.' })
        return
      }
      const bearer = extractBearerToken(req.headers.authorization)
      const queryTicket = parsedUrl.searchParams.get('ticket')
      const authorized = (bearer !== null && constantTimeStringEqual(bearer, sessionToken))
        || (queryTicket !== null && consumeEventTicket(queryTicket))
      if (!authorized) {
        sendJson(res, 401, { error: 'Unauthorized.' })
        return
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        'connection': 'keep-alive',
        'x-frame-options': 'DENY',
        'x-content-type-options': 'nosniff',
      })
      sseClients.add(res)
      req.on('close', () => {
        sseClients.delete(res)
      })
      void getSanitizedStatus().then((status) => {
        writeSseEvent(res, 'status', status)
      })
      return
    }

    if (isApi) {
      const bearer = extractBearerToken(req.headers.authorization)
      if (!bearer || !constantTimeStringEqual(bearer, sessionToken)) {
        sendJson(res, 401, { error: 'Unauthorized.' })
        return
      }

      if (parsedUrl.pathname === '/api/status') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { allow: 'GET' })
          return
        }
        void getSanitizedStatus().then(status => sendJson(res, 200, status))
        return
      }

      if (parsedUrl.pathname === '/api/events-ticket') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { allow: 'POST' })
          return
        }
        const ticket = issueEventTicket()
        sendJson(res, 200, { ticket, expiresInMs: eventTicketTtlMs })
        return
      }

      if (parsedUrl.pathname === '/api/pause' || parsedUrl.pathname === '/api/resume') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { allow: 'POST' })
          return
        }
        if (!isJsonContentType(req.headers['content-type'])) {
          sendJson(res, 415, { error: 'Content-Type must be application/json.' })
          return
        }
        const isPause = parsedUrl.pathname === '/api/pause'
        void readBoundedJsonBody(req, MAX_API_BODY_BYTES).then(async (bodyRes) => {
          if (bodyRes._tag === 'Err') {
            sendJson(res, bodyRes.error.status, { error: bodyRes.error.message })
            return
          }
          const laneRes = parseLaneField(bodyRes.value)
          if (laneRes._tag === 'Err') {
            sendJson(res, 400, { error: laneRes.error.message })
            return
          }
          const outcome = await Promise.resolve()
            .then(() => isPause ? options.pause(laneRes.value) : options.resume(laneRes.value))
            .catch((error: unknown) => err<TaskFailure>({
              _tag: 'Transient',
              message: error instanceof Error ? error.message : String(error),
            }))
          if (outcome._tag === 'Err') {
            const statusCode = outcome.error._tag === 'Configuration'
              ? 400
              : outcome.error._tag === 'Authorization'
                ? 403
                : 503
            sendJson(res, statusCode, { error: outcome.error.message })
            return
          }
          const sanitized = sanitizeLocalUiStatus(outcome.value)
          broadcastEvent('status', sanitized)
          sendJson(res, 200, { ok: true, status: sanitized })
        })
        return
      }
    }

    sendJson(res, 404, { error: 'Not found.' })
  })

  const bindRes = await new Promise<Result<number, TaskFailure>>((resolveBind) => {
    server.once('error', (error: Error) => {
      resolveBind(err({ _tag: 'Configuration', message: `Failed to bind local UI server on 127.0.0.1:${requestedPort}: ${error.message}` }))
    })
    server.listen(requestedPort, '127.0.0.1', () => {
      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        resolveBind(err({ _tag: 'Configuration', message: 'Failed to determine local UI server port.' }))
        return
      }
      resolveBind(ok(addr.port))
    })
  })

  if (bindRes._tag === 'Err') {
    clearInterval(ssePollTimer)
    server.close()
    return bindRes
  }

  boundPort = bindRes.value
  const origin = `http://127.0.0.1:${boundPort}`
  const url = `${origin}/#token=${sessionToken}`

  return ok({
    host: '127.0.0.1',
    port: boundPort,
    origin,
    token: sessionToken,
    url,
    emitEvent: (event: string, payload: JsonValue) => {
      if (!closed)
        broadcastEvent(event, payload)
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
