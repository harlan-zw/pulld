import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ReportsBackend } from './reports/github.ts'
import type { JsonValue, Result, TaskFailure } from './types.ts'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { requestControl } from './control.ts'
import { loadE2eeKeyPair, resolveDefaultE2eeKeyPath } from './crypto.ts'
import { describeOwnCommands } from './installed-copy.ts'
import { REPORTS_CSS, REPORTS_NAV, REPORTS_SCRIPT } from './reports/page.ts'
import { resolveDefaultPulldBin } from './service.ts'
import { err, isPlainObject, ok } from './types.ts'

export const DEFAULT_LOCAL_UI_PORT = 4319

const MAX_API_BODY_BYTES = 4096
const DEFAULT_SSE_POLL_MS = 2000
const DEFAULT_EVENT_TICKET_TTL_MS = 30_000
const MAX_PENDING_EVENT_TICKETS = 64

const PULLDEMON_MARK_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" fill="none" role="img" aria-label="Pulldemon logo"><circle cx="128" cy="128" r="118" fill="#F4C224"/><path fill="#111111" fill-rule="evenodd" d="M 128 8 A 120 120 0 1 1 128 248 A 120 120 0 1 1 128 8 Z M 110 74 C 121 74 131 76 138 81 C 150 73 155 59 151 42 C 173 51 179 76 163 100 C 168 107 170 115 170 124 C 170 140 150 144 150 154 C 150 163 158 168 158 180 C 180 186 202 156 190.2 116.7 C 185.3 116.8 182.1 124.4 180.8 128.8 C 176.5 112.3 179.7 92.3 179.5 78.7 C 189.9 87.6 207.3 98 217.1 111.9 C 212.9 110 205 107.6 201.8 111.3 C 224 148 214 210 153 201 C 148 212 141 217 131 217 C 120 217 118 201 110 201 C 102 201 100 217 89 217 C 73 217 62 203 62 182 C 62 168 70 163 70 154 C 70 144 50 140 50 124 C 50 115 52 107 57 100 C 41 76 47 51 69 42 C 65 59 70 73 82 81 C 89 76 99 74 110 74 Z"/></svg>'

export type LocalUiLane = 'all' | 'review' | 'patch'
export interface LocalUiLaneBudget { readonly budget: number, readonly active: number, readonly paused: boolean, readonly todayCount?: number, readonly maxJobsPerDay?: number | null, readonly minPriorityWhenDegraded?: number | null }
export interface LocalUiProviderStatus { readonly kind: string, readonly ready: boolean, readonly detail?: string, readonly cooldownUntil?: number }
export interface LocalUiRecentJob {
  readonly jobId: string
  readonly repo: string
  readonly lane: string
  readonly trigger: string
  readonly status: string
  readonly startedAt?: number
  readonly finishedAt?: number
  readonly durationMs?: number
  readonly backend?: string
  readonly target?: string
  readonly message?: string
}
export interface LocalUiStatusSnapshot {
  readonly online: boolean
  readonly message?: string
  readonly daemonId?: string
  readonly pool?: string
  readonly mode?: string
  readonly uptimeSec?: number
  readonly relayUrl?: string
  readonly connected?: boolean
  readonly draining?: boolean
  readonly sandbox?: string
  readonly concurrency?: number
  readonly allowedLanes?: readonly string[]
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
  /** Optional explicit HTTPS reverse-proxy origins permitted in Host/Origin checks (e.g. Tailscale Serve or Caddy). */
  allowedOrigins?: readonly string[]
  /** Optional preconfigured bearer token (32 to 256 printable non-whitespace ASCII chars, e.g. from PULLD_UI_TOKEN). */
  token?: string
  getStatus: () => Promise<LocalUiStatusSnapshot> | LocalUiStatusSnapshot
  pause: (lane: LocalUiLane) => Promise<Result<LocalUiStatusSnapshot, TaskFailure>> | Result<LocalUiStatusSnapshot, TaskFailure>
  resume: (lane: LocalUiLane) => Promise<Result<LocalUiStatusSnapshot, TaskFailure>> | Result<LocalUiStatusSnapshot, TaskFailure>
  /** Reads the reviews of one repository from GitHub. Without it, the page has only the service view. */
  reports?: ReportsBackend
  pollIntervalMs?: number
  eventTicketTtlMs?: number
}
export interface LocalUiServerHandle {
  readonly host: '127.0.0.1'
  readonly port: number
  readonly origin: string
  readonly allowedOrigins: readonly string[]
  readonly token: string
  readonly tokenSource: 'ephemeral' | 'configured'
  readonly url: string
  readonly emitEvent: (event: string, payload: JsonValue) => void
  readonly close: () => Promise<void>
}
export interface ControlSocketUiBackendOptions {
  socketPath?: string
  env?: NodeJS.ProcessEnv
  e2eeKeyPath?: string
  timeoutMs?: number
  /** Our own file, to name a command that works. */
  program?: string
}

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function constantTimeStrEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  return ba.byteLength === bb.byteLength && timingSafeEqual(ba, bb)
}

const VALID_UI_TOKEN_RE = /^[\x21-\x7E]{32,256}$/

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x20 || code === 0x7F)
      return true
  }
  return false
}

export function parseAllowedUiOrigins(rawOrigins: readonly string[] | undefined): Result<{ readonly origins: readonly string[], readonly hosts: ReadonlySet<string>, readonly originSet: ReadonlySet<string> }, TaskFailure> {
  const origins: string[] = []
  const originSet = new Set<string>()
  const hosts = new Set<string>()
  for (const entry of rawOrigins ?? []) {
    for (const part of entry.split(',')) {
      const trimmed = part.trim()
      if (!trimmed)
        continue
      if (hasControlOrWhitespace(trimmed))
        return err({ _tag: 'Configuration', message: `Invalid allowed UI origin "${trimmed}": control characters and whitespace are not permitted.` })
      let parsed: URL
      try {
        parsed = new URL(trimmed)
      }
      catch {
        return err({ _tag: 'Configuration', message: `Invalid allowed UI origin "${trimmed}": expected an https:// origin URL.` })
      }
      if (parsed.protocol !== 'https:')
        return err({ _tag: 'Configuration', message: `Invalid allowed UI origin "${trimmed}": reverse-proxy origins must use https://.` })
      if (parsed.username || parsed.password)
        return err({ _tag: 'Configuration', message: `Invalid allowed UI origin "${trimmed}": embedded credentials are not permitted.` })
      if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash)
        return err({ _tag: 'Configuration', message: `Invalid allowed UI origin "${trimmed}": origin must not include a path, query, or fragment.` })
      if (!parsed.hostname || parsed.hostname.includes('*'))
        return err({ _tag: 'Configuration', message: `Invalid allowed UI origin "${trimmed}": wildcard or empty hostnames are not permitted.` })
      const normalizedOrigin = parsed.origin.toLowerCase()
      const normalizedHost = parsed.host.toLowerCase()
      if (!originSet.has(normalizedOrigin)) {
        originSet.add(normalizedOrigin)
        origins.push(normalizedOrigin)
      }
      hosts.add(normalizedHost)
      if (!parsed.port)
        hosts.add(`${parsed.hostname.toLowerCase()}:443`)
    }
  }
  return ok({ origins, hosts, originSet })
}

function isAllowedHost(host: string | undefined, port: number, extraHosts: ReadonlySet<string>): boolean {
  const norm = host?.trim().toLowerCase() ?? ''
  return norm === `127.0.0.1:${port}` || norm === `localhost:${port}` || extraHosts.has(norm)
}

function isAllowedOrigin(origin: string | undefined, port: number, extraOrigins: ReadonlySet<string>): boolean {
  if (origin === undefined)
    return true
  const norm = origin.trim().toLowerCase()
  return norm === `http://127.0.0.1:${port}` || norm === `http://localhost:${port}` || extraOrigins.has(norm)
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
  const fin = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) ? v : undefined
  const budget = fin(raw.budget) ?? fin(raw.maxConcurrency)
  const active = fin(raw.active)
  if (budget === undefined || active === undefined || typeof raw.paused !== 'boolean')
    return undefined
  const todayCount = fin(raw.todayCount) !== undefined && (raw.todayCount as number) >= 0 ? (raw.todayCount as number) : undefined
  const maxJobsPerDay = raw.maxJobsPerDay === null ? null : (fin(raw.maxJobsPerDay) !== undefined && (raw.maxJobsPerDay as number) >= 0 ? (raw.maxJobsPerDay as number) : undefined)
  const minPriorityWhenDegraded = raw.minPriorityWhenDegraded === null ? null : fin(raw.minPriorityWhenDegraded)
  return {
    budget,
    active,
    paused: raw.paused,
    ...(todayCount !== undefined ? { todayCount } : {}),
    ...(maxJobsPerDay !== undefined ? { maxJobsPerDay } : {}),
    ...(minPriorityWhenDegraded !== undefined ? { minPriorityWhenDegraded } : {}),
  }
}

export function sanitizeLocalUiStatus(raw: unknown): LocalUiStatusSnapshot {
  if (!isPlainObject(raw))
    return { online: false, message: 'Daemon status is unavailable.' }
  const online = raw.online === true || (raw.online === undefined && typeof raw.daemonId === 'string')
  const str = (v: unknown): string | undefined => typeof v === 'string' ? v : undefined
  const num = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) ? v : undefined
  const sandbox = str(raw.sandbox) ?? str(raw.sandboxBackend)
  const concurrency = num(raw.concurrency) ?? num(raw.maxConcurrency)
  const relayUrl = str(raw.relayUrl) ?? str(raw.relay)
  const mode = str(raw.mode)
  const uptimeSec = num(raw.uptimeSec) !== undefined && (raw.uptimeSec as number) >= 0 ? (raw.uptimeSec as number) : undefined
  const allowedLanes = Array.isArray(raw.allowedLanes) ? raw.allowedLanes.filter((l): l is string => typeof l === 'string') : undefined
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
        .map((i) => {
          const backend = str(i.backend) ?? str(i.driver)
          const target = str(i.target) ?? (num(i.prNumber) !== undefined ? `PR #${i.prNumber}` : (num(i.issueNumber) !== undefined ? `Issue #${i.issueNumber}` : undefined))
          const durationMs = num(i.durationMs) !== undefined && (i.durationMs as number) >= 0 ? (i.durationMs as number) : undefined
          const message = str(i.message) ?? str(i.summary)
          return {
            jobId: (str(i.jobId) ?? str(i.id))!,
            repo: i.repo as string,
            lane: i.lane as string,
            trigger: i.trigger as string,
            status: i.status as string,
            ...(typeof i.startedAt === 'number' ? { startedAt: i.startedAt } : {}),
            ...(typeof i.finishedAt === 'number' ? { finishedAt: i.finishedAt } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(backend !== undefined ? { backend } : {}),
            ...(target !== undefined ? { target } : {}),
            ...(message !== undefined ? { message } : {}),
          }
        })
    : undefined

  return {
    online,
    ...(str(raw.message) !== undefined ? { message: raw.message as string } : {}),
    ...(str(raw.daemonId) !== undefined ? { daemonId: raw.daemonId as string } : {}),
    ...(str(raw.pool) !== undefined ? { pool: raw.pool as string } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(uptimeSec !== undefined ? { uptimeSec } : {}),
    ...(relayUrl !== undefined ? { relayUrl } : {}),
    ...(typeof raw.connected === 'boolean' ? { connected: raw.connected } : {}),
    ...(typeof raw.draining === 'boolean' ? { draining: raw.draining } : {}),
    ...(sandbox !== undefined ? { sandbox } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(allowedLanes !== undefined ? { allowedLanes } : {}),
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

const transientFailure = (e: unknown): Result<never, TaskFailure> => err({ _tag: 'Transient', message: e instanceof Error ? e.message : String(e) })
const failureStatus = (error: TaskFailure): number => error._tag === 'Configuration' ? 400 : error._tag === 'Authorization' ? 403 : 503

function renderLocalUiHtml(nonce: string, hasReports: boolean): string {
  const safeNonce = escapeHtml(nonce)
  const css = [
    ':root{color-scheme:dark;--bg:#07080a;--sf:#111111;--sf2:#17181c;--bd:#232323;--bd2:#34363d;--tx:#f2efe8;--mu:#9a9891;--ac:#f4c224;--ac-i:#111111;--ok:#5be4a8;--ok-bg:rgba(91,228,168,.13);--wn:#f4c224;--wn-bg:rgba(244,194,36,.15);--er:#f06250;--er-bg:rgba(224,53,32,.16);--fc:#f4c224;--sh:0 18px 48px rgba(0,0,0,.55);--mo:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--sa:ui-sans-serif,system-ui,-apple-system,sans-serif}',
    ':root[data-theme="light"]{color-scheme:light;--bg:#f2efe8;--sf:#faf8f4;--sf2:#ece7dc;--bd:#dcd6c8;--bd2:#beb6a4;--tx:#111316;--mu:#58554d;--ac:#f4c224;--ac-i:#111316;--ok:#127347;--ok-bg:rgba(18,115,71,.11);--wn:#855300;--wn-bg:rgba(244,194,36,.28);--er:#b8311b;--er-bg:rgba(184,49,27,.11);--fc:#111316;--sh:0 18px 48px rgba(17,19,22,.16)}',
    '*{box-sizing:border-box}html,body{margin:0;overflow-x:hidden;background:var(--bg);color:var(--tx);font:15px/1.5 var(--sa);-webkit-font-smoothing:antialiased}button{font:inherit;color:inherit;background:0;border:0;cursor:pointer}button:focus-visible,[tabindex]:focus-visible{outline:2px solid var(--fc);outline-offset:2px}code,pre,.mo{font-family:var(--mo)}',
    '.top{position:sticky;top:0;z-index:20;background:var(--sf);border-bottom:1px solid var(--bd)}.top-in{max-width:1080px;margin:0 auto;padding:12px 20px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}.brand,.chips,.hr{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.brand{gap:10px;min-width:0}.mark{width:30px;height:30px;flex:0 0 30px;display:block}.brand h1{margin:0;font-size:18px;font-weight:800;letter-spacing:-.02em}',
    '.ch{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border-radius:999px;font-size:12px;font-weight:600;border:1px solid var(--bd);background:var(--sf2);color:var(--tx)}.ch.mo{font-size:11.5px;font-weight:500}.ch.ok{background:var(--ok-bg);border-color:transparent;color:var(--ok)}.ch.wn{background:var(--wn-bg);border-color:transparent;color:var(--wn)}.ch.er{background:var(--er-bg);border-color:transparent;color:var(--er)}.ch.ac{background:var(--ac);border-color:var(--ac);color:var(--ac-i)}.ch[hidden]{display:none}',
    '.dot{width:8px;height:8px;border-radius:999px;background:currentColor;flex:0 0 8px}.ch.ok .dot{animation:pu 2.2s ease-in-out infinite}@keyframes pu{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.82)}}',
    '.rm{font-size:12px;color:var(--mu)}.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:5px 11px;min-height:32px;border-radius:8px;border:1px solid var(--bd2);background:var(--sf2);color:var(--tx);font-size:12.5px;font-weight:600}.btn:hover:not(:disabled){border-color:var(--ac)}.btn:disabled{opacity:.48;cursor:not-allowed}.btn.pri{background:var(--ac);border-color:var(--ac);color:var(--ac-i)}kbd{font:10.5px var(--mo);padding:1px 5px;border-radius:4px;border:1px solid var(--bd2);background:var(--sf);color:var(--mu)}',
    '.sh{max-width:1080px;margin:0 auto;padding:20px 20px 56px;display:grid;gap:18px}.bn{display:none;padding:12px 14px;border-radius:10px;border:1px solid var(--bd2);border-left:3px solid var(--wn);background:var(--wn-bg);font-size:13.5px}.bn.er{border-left-color:var(--er);background:var(--er-bg)}.bn.on{display:block}.ul{display:none;align-items:center;gap:10px;flex-wrap:wrap;padding:12px 14px;border-radius:12px;border:1px solid var(--bd2);background:var(--sf)}.ul.on{display:flex}.ul input[type="password"]{flex:1 1 240px;min-width:180px;padding:7px 10px;border-radius:8px;border:1px solid var(--bd2);background:var(--bg);color:var(--tx);font:13px var(--mo)}.ul label{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:var(--mu);cursor:pointer}',
    '.ms{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}.m,.card{background:var(--sf);border:1px solid var(--bd);border-radius:12px;padding:14px 16px;min-width:0}.mk,.hd h2,.card h2{margin:0;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.07em;color:var(--mu)}.mv{margin-top:4px;font:700 16px var(--mo);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.hd,.lt{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:12px}.lt h3{margin:0;font-size:16px;font-weight:700}.lg{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}.sp{display:grid;grid-template-columns:1.55fr 1fr;gap:14px}',
    '.mt{margin-top:10px}.mr{display:flex;justify-content:space-between;gap:8px;font-size:12.5px;margin-bottom:5px}.mr .k{color:var(--mu)}.mr .v{font:600 12.5px var(--mo)}.mr .v.wn{color:var(--wn)}.mr .v.er{color:var(--er)}.bar{height:7px;border-radius:999px;background:var(--sf2);overflow:hidden;border:1px solid var(--bd)}.bf{height:100%;width:0;border-radius:999px;background:var(--ac);transition:width .25s ease}.bf.ok{background:var(--ok)}.bf.wn{background:var(--wn)}.bf.er{background:var(--er)}.bf.mu{background:var(--mu)}',
    '.pg{display:flex;flex-wrap:wrap;gap:8px}.pc{display:inline-flex;align-items:center;gap:8px;padding:7px 11px;min-height:38px;border-radius:10px;border:1px solid var(--bd);background:var(--sf2);font-size:13px}.pc:hover,.pc[aria-expanded="true"]{border-color:var(--ac)}.ps{font:600 11.5px var(--mo);padding:1px 7px;border-radius:999px}.ps.ok{background:var(--ok-bg);color:var(--ok)}.ps.wn{background:var(--wn-bg);color:var(--wn)}.ps.er{background:var(--er-bg);color:var(--er)}',
    '.pd,.kb{margin:10px 0 0;padding:10px 12px;border-radius:8px;border:1px solid var(--bd);background:var(--bg);font:12px/1.5 var(--mo);white-space:pre-wrap;word-break:break-word}.kb{margin:0 0 10px;word-break:break-all}.pd[hidden]{display:none}',
    '.fl{display:flex;gap:6px;flex-wrap:wrap}.fp{padding:5px 11px;min-height:30px;border-radius:999px;border:1px solid var(--bd);background:var(--sf2);color:var(--mu);font-size:12.5px;font-weight:600;display:inline-flex;align-items:center;gap:6px}.fp:hover{border-color:var(--bd2);color:var(--tx)}.fp[aria-pressed="true"]{background:var(--ac);border-color:var(--ac);color:var(--ac-i)}',
    '.jl{display:grid;gap:8px}.jr{width:100%;text-align:left;display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:12px;padding:11px 13px;min-height:48px;border-radius:10px;border:1px solid var(--bd);background:var(--sf2)}.jr:hover{border-color:var(--ac)}.jm{min-width:0;width:100%}.jt{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.jrp{font-weight:700;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.jmg{margin-top:2px;font-size:12.5px;color:var(--mu);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.jmt{display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end;font:12px var(--mo);color:var(--mu)}.em{margin:0;color:var(--mu);font-size:13.5px}',
    '.bk{position:fixed;inset:0;z-index:40;background:rgba(7,8,10,.62);opacity:0;pointer-events:none;transition:opacity .2s}.bk.open{opacity:1;pointer-events:auto}.dr{position:fixed;top:0;right:0;bottom:0;z-index:50;width:min(460px,100vw);background:var(--sf);border-left:1px solid var(--bd);box-shadow:var(--sh);transform:translateX(100%);visibility:hidden;transition:transform .22s ease,visibility .22s;display:flex;flex-direction:column}.dr.open{transform:translateX(0);visibility:visible}',
    '.dh{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:14px 18px;border-bottom:1px solid var(--bd)}.dh h2{margin:0;font-size:16px;font-weight:700;color:var(--tx);text-transform:none;letter-spacing:0}.db{padding:16px 18px 28px;overflow-y:auto;display:grid;gap:14px;align-content:start}.did{font:12px var(--mo);color:var(--mu);word-break:break-all}.kv{display:grid;grid-template-columns:108px minmax(0,1fr);gap:8px 12px;font-size:13.5px;margin:0}.kv dt{color:var(--mu)}.kv dd{margin:0;word-break:break-word;font:12.5px var(--mo)}.pre{margin:0;padding:12px;border-radius:10px;border:1px solid var(--bd);background:var(--bg);font:12.5px/1.55 var(--mo);white-space:pre-wrap;word-break:break-word;max-height:46vh;overflow-y:auto}',
    '@media(max-width:767px){.top{position:static}.top-in{padding:10px 14px}.sh{padding:14px 14px 44px;gap:14px}.ms{grid-template-columns:repeat(2,minmax(0,1fr))}.lg,.sp{grid-template-columns:1fr}.jr{grid-template-columns:1fr;gap:8px}.jr>.ch{justify-self:start}.jmt{justify-content:flex-start}.btn,.fp{min-height:40px}}@media(max-width:520px){.rm{display:none}}@media(prefers-reduced-motion:reduce){.ch.ok .dot{animation:none}.bf,.bk,.dr{transition:none}}',
    REPORTS_CSS,
  ].join('\n')

  const js = `(function(){
var h=location.hash||'',m=/(?:^#|&)token=([^&]+)/.exec(h),tok='';
if(m){tok=decodeURIComponent(m[1]);try{sessionStorage.setItem('pulld-ui-token',tok)}catch(_){}}
if(m)history.replaceState(null,'','/');
if(!tok){try{tok=sessionStorage.getItem('pulld-ui-token')||localStorage.getItem('pulld-ui-token')||''}catch(_){}}
var $=function(i){return document.getElementById(i)},R=document.documentElement,bn=$('offline-banner'),ul=$('unlock-box'),ti=$('tok-input'),tr=$('tok-rem'),bu=$('btn-unlock'),bl=$('btn-lock'),cp=$('conn-pill'),cl=$('conn-label'),hd=$('h-daemon'),hs=$('h-sandbox'),hm=$('h-mode'),lr=$('last-refresh'),br=$('btn-refresh'),bt=$('btn-theme'),ma=$('m-active'),mp=$('m-pool'),mr=$('m-relay'),mu=$('m-uptime'),lg=$('lanes-grid'),bpa=$('btn-pause-all'),bra=$('btn-resume-all'),ps=$('providers-summary'),pb=$('providers-box'),pd=$('provider-detail'),pk=$('pubkey-box'),bck=$('btn-copy-key'),jb=$('jobs-box'),jf=$('job-filters'),bk=$('drawer-backdrop'),dr=$('job-drawer'),bcd=$('btn-close-drawer'),ds=$('d-status'),di=$('d-job-id'),dk=$('d-kv'),dm=$('d-message');
var st={s:null,f:'all',at:0,p:{},sp:null,sj:null,lf:null,es:null},sv='';
try{sv=localStorage.getItem('pulld-ui-theme')||''}catch(_){}
var sl=window.matchMedia&&window.matchMedia('(prefers-color-scheme: light)').matches;
function setT(t,w){R.setAttribute('data-theme',t);bt.textContent=t==='dark'?'Light':'Dark';bt.setAttribute('aria-label','Switch to '+(t==='dark'?'light':'dark')+' theme');bt.setAttribute('aria-pressed',t==='light'?'true':'false');if(w)try{localStorage.setItem('pulld-ui-theme',t)}catch(_){}}
setT((sv==='light'||sv==='dark')?sv:(sl?'light':'dark'),false);
bt.addEventListener('click',function(){setT(R.getAttribute('data-theme')==='dark'?'light':'dark',true)});
function el(t,c,x){var n=document.createElement(t);if(c)n.className=c;if(x!==undefined)n.textContent=x;return n}
function setBn(x,e){bn.textContent=x||'';bn.className='bn'+(e?' er':'')+(x?' on':'')}
function fDur(ms){if(typeof ms!=='number'||!isFinite(ms)||ms<0)return 'n/a';var s=Math.floor(ms/1000);if(s<60)return s+'s';var mi=Math.floor(s/60),rs=s%60;if(mi<60)return mi+'m '+String(rs).padStart(2,'0')+'s';var hr=Math.floor(mi/60);return hr<24?(hr+'h '+(mi%60)+'m'):(Math.floor(hr/24)+'d '+(hr%24)+'h')}
function fAgo(ts){if(!ts)return 'n/a';var d=Math.max(0,Date.now()-ts);return d<5000?'just now':d<60000?Math.floor(d/1000)+'s ago':d<3600000?Math.floor(d/60000)+'m ago':d<86400000?Math.floor(d/3600000)+'h ago':Math.floor(d/86400000)+'d ago'}
function fHost(u){if(!u)return 'n/a';try{return new URL(u).host||u}catch(_){return u}}
function tone(v){var s=String(v||'').toLowerCase();return /^(succeeded|completed|passed|ok)$/.test(s)?'ok':/^(running|queued|pending)$/.test(s)?'ac':/^(cancelled|canceled|skipped)$/.test(s)?'wn':'er'}
function jDur(j){return typeof j.durationMs==='number'?j.durationMs:(typeof j.finishedAt==='number'&&typeof j.startedAt==='number')?Math.max(0,j.finishedAt-j.startedAt):String(j.status).toLowerCase()==='running'&&typeof j.startedAt==='number'?Math.max(0,Date.now()-j.startedAt):null}
function chip(n,x,c){if(!x){n.hidden=true;n.textContent='';return}n.hidden=false;n.className='ch '+c;n.textContent=x}
function rHead(s){
  var c=!tok?['er','Locked']:(!s||!s.online)?['er','Offline']:s.draining?['wn','Draining']:s.connected?['ok','Connected']:['wn','Reconnecting'];
  cp.className='ch '+c[0];cl.textContent=c[1];chip(hd,s&&s.daemonId,'mo');chip(hs,s&&s.sandbox,'mo '+(s&&s.sandbox==='none'?'wn':'ok'));chip(hm,s&&s.mode,'mo');
  var ac=s&&typeof s.activeJobs==='number'?s.activeJobs:((s&&s.activeJobIds&&s.activeJobIds.length)||0);
  ma.textContent=s&&s.online?(ac+(typeof s.concurrency==='number'?' / '+s.concurrency:'')):'n/a';
  mp.textContent=(s&&s.pool)||'default';mr.textContent=fHost(s&&s.relayUrl);mr.title=(s&&s.relayUrl)||'';mu.textContent=s&&typeof s.uptimeSec==='number'?fDur(s.uptimeSec*1000):'n/a';
}
function rLanes(s){
  var on=!!(s&&s.online),ls=s&&s.lanes,ab=!!st.p.all;
  bpa.disabled=!on||ab||!!(s&&s.paused&&s.paused.all);bpa.textContent=st.p.all==='pause'?'Pausing...':'Pause all';
  bra.disabled=!on||ab||!(s&&s.paused&&(s.paused.review||s.paused.patch));bra.textContent=st.p.all==='resume'?'Resuming...':'Resume all';
  lg.textContent='';
  ['review','patch'].forEach(function(k){
    var ln=ls&&ls[k],card=el('div','card'),top=el('div','lt'),ti=el('div','chips'),pz=!!(ln&&ln.paused);
    ti.appendChild(el('h3','',k==='review'?'Review':'Patch'));ti.appendChild(el('span','ch '+(ln?(pz?'wn':'ok'):''),ln?(pz?'Paused':'Active'):'n/a'));
    if(ln&&typeof ln.minPriorityWhenDegraded==='number')ti.appendChild(el('span','ch mo','Degraded min P'+ln.minPriorityWhenDegraded));
    top.appendChild(ti);
    var act=pz?'resume':'pause',busy=!!(st.p[k]||st.p.all),b=el('button','btn'+(pz?' pri':''),busy?(act==='pause'?'Pausing...':'Resuming...'):(pz?'Resume':'Pause'));
    b.type='button';b.disabled=!on||!ln||busy;b.setAttribute('data-action',act);b.setAttribute('data-lane',k);b.addEventListener('click',function(){actLane(act,k)});top.appendChild(b);card.appendChild(top);
    var cm=el('div','mt'),cr=el('div','mr'),bg=ln?ln.budget:0,ac=ln?ln.active:0,cpct=bg>0?Math.min(100,Math.round((ac/bg)*100)):0;
    cr.appendChild(el('span','k','Concurrency'));cr.appendChild(el('span','v',ln?(ac+' / '+bg):'n/a'));cm.appendChild(cr);
    var cb=el('div','bar'),cf=el('div','bf'+(pz?' mu':(cpct>=100&&ac>0?' er':'')));cf.style.width=cpct+'%';cb.appendChild(cf);cm.appendChild(cb);card.appendChild(cm);
    var dm2=el('div','mt'),dr2=el('div','mr'),mx=ln&&typeof ln.maxJobsPerDay==='number'&&ln.maxJobsPerDay>=0?ln.maxJobsPerDay:null,td=ln&&typeof ln.todayCount==='number'?ln.todayCount:0;
    dr2.appendChild(el('span','k','Daily budget'));
    if(mx!==null){var rt=mx===0?1:(td/mx),dp=mx===0?100:Math.min(100,Math.round(rt*100)),dt=rt>=1?'er':(rt>=0.8?'wn':'ok');dr2.appendChild(el('span','v'+(dt!=='ok'?' '+dt:''),td+' / '+mx+' ('+dp+'%)'));dm2.appendChild(dr2);var db=el('div','bar'),df=el('div','bf '+dt);df.style.width=dp+'%';db.appendChild(df);dm2.appendChild(db)}
    else{dr2.appendChild(el('span','v',ln&&typeof ln.todayCount==='number'?(td+' today (unlimited)'):'Unlimited'));dm2.appendChild(dr2)}
    card.appendChild(dm2);lg.appendChild(card);
  });
}
function rProv(s){
  var list=(s&&s.providers)||[];pb.textContent='';
  var okc=list.filter(function(p){return p.ready&&!(p.cooldownUntil&&p.cooldownUntil>Date.now())}).length;
  ps.textContent=list.length?(okc+' / '+list.length+' ready'):'0 reported';
  if(!list.length){pb.appendChild(el('p','em','No agent providers reported.'));pd.hidden=true;return}
  var g=el('div','pg'),sel=null;
  list.forEach(function(p){
    var cd=p.cooldownUntil&&p.cooldownUntil>Date.now()?p.cooldownUntil:0,t=cd?'wn':(p.ready?'ok':'er'),b=el('button','pc');
    b.type='button';b.setAttribute('aria-expanded',st.sp===p.kind?'true':'false');if(p.detail)b.title=p.detail;
    var d=el('span','dot');d.style.color='var(--'+t+')';b.appendChild(d);b.appendChild(el('span','mo',p.kind));
    var badge=el('span','ps '+t,cd?'Cooldown '+fDur(cd-Date.now()):(p.ready?'Ready':'Error'));
    if(cd)badge.setAttribute('data-cd',String(cd));
    b.appendChild(badge);b.addEventListener('click',function(){st.sp=st.sp===p.kind?null:p.kind;rProv(st.s)});
    if(st.sp===p.kind)sel=p;g.appendChild(b);
  });
  pb.appendChild(g);
  if(sel){var left=sel.cooldownUntil&&sel.cooldownUntil>Date.now()?('Cooldown remaining: '+fDur(sel.cooldownUntil-Date.now())):'';var lines=[sel.kind+': '+(left||(sel.ready?'Ready':'Unavailable'))];if(sel.detail)lines.push(sel.detail);pd.textContent=lines.join('\\n');pd.hidden=false}
  else pd.hidden=true;
}
function rKey(s){
  if(s&&s.publicKey){pk.className='kb';pk.textContent=s.publicKey;bck.hidden=false}
  else{pk.className='em';pk.textContent='No E2EE key found. Run npx pulldemon login to generate one.';bck.hidden=true}
}
bck.addEventListener('click',function(){var k=st.s&&st.s.publicKey;if(k&&navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(k).then(function(){bck.textContent='Copied';setTimeout(function(){bck.textContent='Copy key'},1500)}).catch(function(){})});
function fJobs(l,f){return f==='review'||f==='patch'?l.filter(function(j){return String(j.lane).toLowerCase()===f}):f==='running'?l.filter(function(j){return String(j.status).toLowerCase()==='running'}):l}
function rJobs(s){
  var all=(s&&s.recentJobs)||[];jf.textContent='';
  [['all','All',all.length],['review','Review',fJobs(all,'review').length],['patch','Patch',fJobs(all,'patch').length],['running','Running',fJobs(all,'running').length]].forEach(function(d){
    var b=el('button','fp');b.type='button';b.setAttribute('data-filter',d[0]);b.setAttribute('aria-pressed',st.f===d[0]?'true':'false');
    b.appendChild(el('span','',d[1]));b.appendChild(el('span','mo',String(d[2])));b.addEventListener('click',function(){st.f=d[0];rJobs(st.s)});jf.appendChild(b);
  });
  var vis=fJobs(all,st.f);jb.textContent='';
  if(st.sj){var f=all.find(function(x){return x.jobId===st.sj});if(f)fillDr(f)}
  if(!vis.length){jb.appendChild(el('p','em',all.length?'No jobs match the selected filter.':'No recent jobs recorded.'));return}
  var w=el('div','jl');
  vis.forEach(function(j){
    var row=el('button','jr');row.type='button';row.setAttribute('data-job-id',j.jobId);
    var sp=el('span','ch '+tone(j.status));sp.appendChild(el('span','dot'));sp.appendChild(el('span','',j.status));row.appendChild(sp);
    var mn=el('div','jm'),tp=el('div','jt');tp.appendChild(el('span','jrp',j.repo));tp.appendChild(el('span','ch mo',j.target||j.trigger));mn.appendChild(tp);
    if(j.message)mn.appendChild(el('div','jmg',j.message));row.appendChild(mn);
    var mt=el('div','jmt');mt.appendChild(el('span','ch mo',j.lane));if(j.backend)mt.appendChild(el('span','ch mo',j.backend));
    var dms=jDur(j);if(dms!==null){var de=el('span','ch mo',fDur(dms));if(String(j.status).toLowerCase()==='running'&&typeof j.startedAt==='number')de.setAttribute('data-rs',String(j.startedAt));mt.appendChild(de)}
    mt.appendChild(el('span','',fAgo(j.finishedAt||j.startedAt)));row.appendChild(mt);
    row.addEventListener('click',function(){openDr(j,row)});w.appendChild(row);
  });
  jb.appendChild(w);
}
function kv(p,k,v){p.appendChild(el('dt','',k));p.appendChild(el('dd','',v))}
function fillDr(j){
  ds.className='ch '+tone(j.status);ds.textContent=j.status;di.textContent=j.jobId;dk.textContent='';
  kv(dk,'Repository',j.repo);kv(dk,'Target',j.target||j.trigger);if(j.target&&j.trigger)kv(dk,'Trigger',j.trigger);
  kv(dk,'Lane',j.lane);kv(dk,'Provider',j.backend||'n/a');
  var dms=jDur(j);kv(dk,'Duration',dms!==null?fDur(dms):'n/a');
  kv(dk,'Started',j.startedAt?new Date(j.startedAt).toLocaleString():'n/a');
  kv(dk,'Finished',j.finishedAt?new Date(j.finishedAt).toLocaleString():(String(j.status).toLowerCase()==='running'?'In progress':'n/a'));
  dm.textContent=j.message||'No summary recorded for this job.';
}
function openDr(j,t){st.sj=j.jobId;st.lf=t||document.activeElement;fillDr(j);bk.classList.add('open');dr.classList.add('open');dr.setAttribute('aria-hidden','false');bcd.focus()}
function closeDr(){if(!dr.classList.contains('open'))return;st.sj=null;bk.classList.remove('open');dr.classList.remove('open');dr.setAttribute('aria-hidden','true');if(st.lf&&st.lf.focus)st.lf.focus()}
bcd.addEventListener('click',closeDr);bk.addEventListener('click',closeDr);
document.addEventListener('keydown',function(ev){if(ev.key==='Escape')closeDr();else if((ev.key==='r'||ev.key==='R')&&!ev.ctrlKey&&!ev.metaKey&&!ev.altKey&&!/INPUT|TEXTAREA|SELECT/.test((ev.target&&ev.target.tagName)||''))vs.hidden?show(true):refresh()});
function render(s){st.s=s;st.at=Date.now();rHead(s);setBn(!s||!s.online?((s&&s.message)||'Daemon not running.'):'',false);rLanes(s);rProv(s);rKey(s);rJobs(s);tick()}
function tick(){
  lr.textContent=st.at?('Updated '+fAgo(st.at)):'';var now=Date.now();
  document.querySelectorAll('[data-cd]').forEach(function(n){var u=Number(n.getAttribute('data-cd'));if(u>now)n.textContent='Cooldown '+fDur(u-now);else{n.textContent='Ready';n.className='ps ok';n.removeAttribute('data-cd')}});
  document.querySelectorAll('[data-rs]').forEach(function(n){var s=Number(n.getAttribute('data-rs'));if(s>0)n.textContent=fDur(Math.max(0,now-s))});
}
setInterval(tick,1000);
function api(p,i){return fetch(p,Object.assign({},i||{},{headers:Object.assign({authorization:'Bearer '+tok},(i&&i.headers)||{})}))}
function actLane(a,l){
  if(!tok||st.p[l]||st.p.all)return;st.p[l]=a;rLanes(st.s);
  api('/api/'+a,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({lane:l})}).then(function(r){return r.json()}).then(function(x){
    delete st.p[l];if(x&&x.status)render(x.status);else{rLanes(st.s);if(x&&x.error)setBn(x.error,true)}
  }).catch(function(e){delete st.p[l];rLanes(st.s);setBn('Control action failed: '+e.message,true)});
}
bpa.addEventListener('click',function(){actLane('pause','all')});bra.addEventListener('click',function(){actLane('resume','all')});
function syncLock(){ul.className='ul'+(tok?'':' on');bl.hidden=!tok}
function clearTok(){tok='';if(st.es){try{st.es.close()}catch(_){}st.es=null}try{sessionStorage.removeItem('pulld-ui-token');localStorage.removeItem('pulld-ui-token')}catch(_){}syncLock();rHead(null);repo=null;show()}
function unlock(){var v=(ti.value||'').trim();if(!v)return;tok=v;ti.value='';try{sessionStorage.setItem('pulld-ui-token',tok);if(tr.checked)localStorage.setItem('pulld-ui-token',tok);else localStorage.removeItem('pulld-ui-token')}catch(_){}syncLock();refresh();connect();show()}
bu.addEventListener('click',unlock);ti.addEventListener('keydown',function(ev){if(ev.key==='Enter')unlock()});bl.addEventListener('click',function(){clearTok();setBn('Locked. Paste your UI token or open the URL with #token= to unlock.',false)});
function refresh(){
  syncLock();
  if(!tok){setBn('Enter your Pulld UI token below or open the URL with #token= to unlock.',false);rHead(null);return}
  br.disabled=true;
  api('/api/status').then(function(r){if(r.status===401){clearTok();throw new Error('Unauthorized (check token)')}if(!r.ok)throw new Error('HTTP '+r.status);return r.json()}).then(function(s){br.disabled=false;render(s)}).catch(function(e){br.disabled=false;setBn('Status request failed: '+e.message,true)});
}
br.addEventListener('click',refresh);
function connect(){
  if(!tok)return;
  if(st.es){try{st.es.close()}catch(_){}st.es=null}
  api('/api/events-ticket',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}).then(function(r){if(r.status===401){clearTok();return null}if(!r.ok)throw new Error('HTTP '+r.status);return r.json()}).then(function(d){
    if(!d||!d.ticket)return;
    var es=new EventSource('/api/events?ticket='+encodeURIComponent(d.ticket));
    st.es=es;
    es.addEventListener('status',function(ev){try{render(JSON.parse(ev.data))}catch(_){}});
    es.onerror=function(){es.close();if(st.es===es)st.es=null;if(tok)setTimeout(connect,3000)};
  }).catch(function(){if(tok)setTimeout(connect,5000)});
}
${REPORTS_SCRIPT}
refresh();connect();show();
})();`

  return `<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pulldemon</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><style>${css}</style></head><body><header class="top"><div class="top-in"><div class="brand"><span class="mark">${PULLDEMON_MARK_SVG}</span><h1>Pulldemon</h1><div class="chips" data-service hidden><span id="h-daemon" class="ch mo" hidden></span><span id="h-sandbox" class="ch mo" hidden></span><span id="h-mode" class="ch mo" hidden></span></div></div><div class="hr"><span class="hr" data-service hidden><span id="conn-pill" class="ch wn"><span class="dot" aria-hidden="true"></span><span id="conn-label">Connecting</span></span><span id="last-refresh" class="rm mo"></span><button type="button" id="btn-refresh" class="btn" title="Refresh status (R)">Refresh <kbd>R</kbd></button></span><button type="button" id="btn-lock" class="btn" hidden>Lock</button><button type="button" id="btn-theme" class="btn" aria-label="Switch theme">Light</button></div></div>${hasReports ? REPORTS_NAV : ''}</header><main class="sh"><div id="view-reports" class="rp"></div><div id="unlock-box" class="ul"><input type="password" id="tok-input" placeholder="Paste PULLD_UI_TOKEN" autocomplete="off" spellcheck="false"><label><input type="checkbox" id="tok-rem" checked> Remember in this browser</label><button type="button" id="btn-unlock" class="btn pri">Unlock</button></div><section id="view-service" class="sv" aria-label="Service" hidden><div id="offline-banner" class="bn" role="alert"></div><section class="ms" aria-label="Daemon telemetry"><div class="m"><div class="mk">Active Jobs</div><div id="m-active" class="mv">n/a</div></div><div class="m"><div class="mk">Pool</div><div id="m-pool" class="mv">default</div></div><div class="m"><div class="mk">Relay</div><div id="m-relay" class="mv">n/a</div></div><div class="m"><div class="mk">Uptime</div><div id="m-uptime" class="mv">n/a</div></div></section><section aria-labelledby="lanes-h"><div class="hd"><h2 id="lanes-h">Execution Lanes</h2><div class="chips"><button type="button" id="btn-pause-all" class="btn" data-action="pause" data-lane="all" disabled>Pause all</button><button type="button" id="btn-resume-all" class="btn" data-action="resume" data-lane="all" disabled>Resume all</button></div></div><div id="lanes-grid" class="lg"></div></section><section class="sp" aria-label="Agent providers and daemon key"><div class="card"><div class="hd"><h2>Agent Providers</h2><span id="providers-summary" class="ch mo">0 reported</span></div><div id="providers-box"><p class="em">No agent providers reported.</p></div><div id="provider-detail" class="pd" hidden></div></div><div class="card"><div class="hd"><h2>Daemon Key</h2><span class="ch mo">E2EE</span></div><p id="pubkey-box" class="em">Not configured</p><button type="button" id="btn-copy-key" class="btn" hidden>Copy key</button></div></section><section class="card" aria-labelledby="jobs-h"><div class="hd"><h2 id="jobs-h">Recent Jobs</h2><div id="job-filters" class="fl" role="group" aria-label="Filter recent jobs"></div></div><div id="jobs-box"><p class="em">No recent jobs recorded.</p></div></section></section></main><div id="drawer-backdrop" class="bk"></div><aside id="job-drawer" class="dr" aria-hidden="true" aria-labelledby="drawer-heading" role="dialog"><div class="dh"><div class="chips"><span id="d-status" class="ch"></span><h2 id="drawer-heading">Job Details</h2></div><button type="button" id="btn-close-drawer" class="btn" aria-label="Close job details">&times;</button></div><div class="db"><div id="d-job-id" class="did"></div><dl id="d-kv" class="kv"></dl><div><h3 class="mk" style="margin:0 0 6px">Summary</h3><pre id="d-message" class="pre"></pre></div></div></aside><script nonce="${safeNonce}">${js}</script></body></html>`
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
  const own = describeOwnCommands(options.program ?? resolveDefaultPulldBin(), env)
  const notRunning = `Daemon not running. Run \`${own.pulldemon} start\`. To keep it in the background, run ${own.installService().map(line => `\`${line}\``).join(', then ')}.`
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
        message: res === null ? notRunning : res.error.message,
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
      return err({ _tag: 'Transient', message: notRunning })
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

  const allowedOriginsRes = parseAllowedUiOrigins(options.allowedOrigins)
  if (allowedOriginsRes._tag === 'Err')
    return allowedOriginsRes
  const { origins: allowedOrigins, hosts: allowedHosts, originSet: allowedOriginSet } = allowedOriginsRes.value

  let sessionToken: string
  let tokenSource: 'ephemeral' | 'configured'
  if (options.token !== undefined) {
    const trimmedToken = options.token.trim()
    if (!VALID_UI_TOKEN_RE.test(trimmedToken))
      return err({ _tag: 'Configuration', message: 'PULLD_UI_TOKEN must be 32 to 256 printable non-whitespace ASCII characters.' })
    sessionToken = trimmedToken
    tokenSource = 'configured'
  }
  else {
    sessionToken = randomBytes(32).toString('base64url')
    tokenSource = 'ephemeral'
  }

  const pollIntervalMs = Math.max(250, options.pollIntervalMs ?? DEFAULT_SSE_POLL_MS)
  const eventTicketTtlMs = Math.max(1000, options.eventTicketTtlMs ?? DEFAULT_EVENT_TICKET_TTL_MS)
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
    if (!isAllowedHost(req.headers.host, boundPort, allowedHosts))
      return sendJson(res, 403, { error: 'Forbidden host header.' })
    const parsedUrl = parseLoopbackUrl(req.url, boundPort)
    if (!parsedUrl)
      return sendJson(res, 400, { error: 'Malformed request URL.' })
    const isApi = parsedUrl.pathname.startsWith('/api/')
    if ((isApi || req.method === 'POST') && !isAllowedOrigin(req.headers.origin, boundPort, allowedOriginSet))
      return sendJson(res, 403, { error: 'Forbidden cross-origin request.' })

    if (parsedUrl.pathname === '/' && req.method === 'GET') {
      const nonce = randomBytes(16).toString('base64url')
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        'cache-control': 'no-store',
        'x-frame-options': 'DENY',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      })
      res.end(renderLocalUiHtml(nonce, options.reports !== undefined))
      return
    }

    if (parsedUrl.pathname === '/favicon.svg' && req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'image/svg+xml; charset=utf-8',
        'cache-control': 'no-store',
        'x-frame-options': 'DENY',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      })
      res.end(PULLDEMON_MARK_SVG)
      return
    }

    if (parsedUrl.pathname === '/favicon.ico' && req.method === 'GET') {
      res.writeHead(204, { 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff' })
      res.end()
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
      const report = /^\/api\/reports(?:\/([1-9]\d{0,8}))?$/.exec(parsedUrl.pathname)
      const { reports } = options
      if (report && reports) {
        if (req.method !== 'GET')
          return sendJson(res, 405, { error: 'Method not allowed.' }, { allow: 'GET' })
        const read = async (): Promise<Result<unknown, TaskFailure>> => report[1] ? reports.readReport(Number(report[1])) : reports.readRepository({ fresh: parsedUrl.searchParams.get('fresh') === '1' })
        void read().catch(transientFailure).then(found => found._tag === 'Err' ? sendJson(res, failureStatus(found.error), { error: found.error.message }) : sendJson(res, 200, found.value))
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
            .catch(transientFailure)
          if (outcome._tag === 'Err')
            return sendJson(res, failureStatus(outcome.error), { error: outcome.error.message })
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
    allowedOrigins,
    token: sessionToken,
    tokenSource,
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
