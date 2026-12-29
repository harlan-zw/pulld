import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Result, TaskFailure } from './types.ts'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { loadOrCreateE2eeKeyPair, resolveDefaultE2eeKeyPath } from './crypto.ts'
import { err, isPlainObject, ok } from './types.ts'

export const DEFAULT_PUBLIC_RELAY_URL = 'https://relay.pulld.dev'

const DEFAULT_TIMEOUT_SEC = 180
const MAX_CALLBACK_BODY_BYTES = 16_384
const MAX_TOKEN_CHARS = 4096
const POOL_RE = /^[\w.-]{1,64}$/
const LOGIN_RE = /^[a-z0-9][a-z0-9-]{0,38}$/i
const OWNER_ID_RE = /^\d{1,20}$/

export interface PulldLoginReadyInfo {
  readonly startUrl: string
  readonly callbackUrl: string
  readonly port: number
  readonly state: string
}

export interface RunPulldLoginOptions {
  relayUrl?: string
  pool?: string
  noOpen?: boolean
  timeoutSec?: number
  port?: number
  env?: NodeJS.ProcessEnv
  daemonEnvPath?: string
  e2eeKeyPath?: string
  openUrl?: (url: string) => void
  onReady?: (info: PulldLoginReadyInfo) => void
  onLog?: (line: string) => void
}

export interface PulldLoginResult {
  readonly relayUrl: string
  readonly pool: string
  readonly login: string
  readonly ownerId: string
  readonly daemonEnvPath: string
  readonly e2eeKeyPath: string
  readonly publicKey: string
  readonly keyCreated: boolean
}

interface CallbackPayload {
  token: string
  state: string
  login: string
  ownerId: string
  pool?: string
}

function constantTimeStrEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  return ba.byteLength === bb.byteLength && timingSafeEqual(ba, bb)
}

function openBrowserBestEffort(url: string): void {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32' : 'xdg-open'
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url]
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
    child.on('error', () => {
      // Browser launcher is best-effort; URL is printed for manual opening.
    })
    child.unref()
  }
  catch {
    // Browser launcher is best-effort; URL is printed for manual opening.
  }
}

export function resolveDefaultDaemonEnvPath(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME?.trim()
  return xdg ? join(xdg, 'pulld', 'daemon.env') : join(env.HOME?.trim() || homedir(), '.config', 'pulld', 'daemon.env')
}

export function validateLoginRelayUrl(raw: string): Result<string, TaskFailure> {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed)
    return err({ _tag: 'Configuration', message: 'Relay URL must not be empty.' })
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    return err({ _tag: 'Configuration', message: `Invalid relay URL: "${trimmed}".` })
  }
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback))
    return err({ _tag: 'Configuration', message: 'Relay URL must use https:// (or http://127.0.0.1 for local development).' })
  if (parsed.username || parsed.password)
    return err({ _tag: 'Configuration', message: 'Relay URL must not contain embedded credentials.' })
  return ok(parsed.origin + parsed.pathname.replace(/\/+$/, ''))
}

function isAllowedLoopbackHost(host: string | undefined, port: number): boolean {
  const norm = host?.trim().toLowerCase() ?? ''
  return norm === `127.0.0.1:${port}` || norm === `localhost:${port}`
}

function parseCallbackUrl(rawUrl: string | undefined, port: number): URL | null {
  try {
    return new URL(rawUrl ?? '/', `http://127.0.0.1:${port}`)
  }
  catch {
    return null
  }
}

function sendText(res: ServerResponse, status: number, body: string, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...(extraHeaders ?? {}) })
  res.end(body)
}

function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<Result<string, { status: number, message: string }>> {
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const finish = (r: Result<string, { status: number, message: string }>): void => {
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
        finish(err({ status: 413, message: 'Callback body exceeds size limit.' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('error', () => finish(err({ status: 400, message: 'Failed to read callback body.' })))
    req.on('end', () => finish(ok(Buffer.concat(chunks).toString('utf8'))))
  })
}

function parseCallbackPayload(contentTypeHeader: string | undefined, rawBody: string): Result<CallbackPayload, TaskFailure> {
  const ct = (contentTypeHeader ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  const fields: Record<string, string> = {}
  if (ct === 'application/json') {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawBody) as unknown
    }
    catch {
      return err({ _tag: 'Configuration', message: 'Callback JSON body is malformed.' })
    }
    if (!isPlainObject(parsed))
      return err({ _tag: 'Configuration', message: 'Callback JSON body must be an object.' })
    for (const k of ['token', 'state', 'login', 'ownerId', 'pool']) {
      if (typeof parsed[k] === 'string')
        fields[k] = parsed[k]
    }
  }
  else if (ct === 'application/x-www-form-urlencoded' || ct === '') {
    const params = new URLSearchParams(rawBody)
    for (const k of ['token', 'state', 'login', 'ownerId', 'pool']) {
      const v = params.get(k)
      if (v !== null)
        fields[k] = v
    }
  }
  else {
    return err({ _tag: 'Configuration', message: `Unsupported callback content-type "${ct}".` })
  }

  const token = fields.token?.trim() ?? ''
  const state = fields.state?.trim() ?? ''
  const login = fields.login?.trim() ?? ''
  const ownerId = fields.ownerId?.trim() ?? ''
  const pool = fields.pool?.trim()
  if (!token || token.length > MAX_TOKEN_CHARS || /[\r\n\0]/.test(token))
    return err({ _tag: 'Authorization', message: 'Callback is missing a valid daemon token.' })
  if (!state)
    return err({ _tag: 'Authorization', message: 'Callback is missing OAuth state.' })
  if (!LOGIN_RE.test(login))
    return err({ _tag: 'Authorization', message: 'Callback is missing a valid GitHub login.' })
  if (!OWNER_ID_RE.test(ownerId))
    return err({ _tag: 'Authorization', message: 'Callback is missing a valid numeric ownerId.' })
  if (pool && !POOL_RE.test(pool))
    return err({ _tag: 'Configuration', message: 'Callback pool name is invalid.' })
  return ok({ token, state, login, ownerId, ...(pool ? { pool } : {}) })
}

function escapeHtml(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function formatEnvValue(value: string): string {
  if (/[\r\n\0]/.test(value))
    throw new Error('Environment file value must not contain newline or NUL characters.')
  return /^[\w./:@+-]+$/.test(value) ? value : JSON.stringify(value)
}

export async function upsertDaemonEnvFile(envFilePath: string, entries: Readonly<Record<string, string>>): Promise<Result<void, TaskFailure>> {
  for (const [k, v] of Object.entries(entries)) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(k))
      return err({ _tag: 'Configuration', message: `Invalid env variable name "${k}".` })
    if (/[\r\n\0]/.test(v))
      return err({ _tag: 'Configuration', message: `Env value for "${k}" must not contain newlines.` })
  }

  const dir = dirname(envFilePath)
  const dirRes = await mkdir(dir, { recursive: true, mode: 0o700 })
    .then(() => chmod(dir, 0o700))
    .then(() => ok(undefined), (e: NodeJS.ErrnoException) => err<TaskFailure>({ _tag: 'Configuration', message: `Failed to prepare config directory "${dir}": ${e.message}` }))
  if (dirRes._tag === 'Err')
    return dirRes

  const st = await lstat(envFilePath).then(ok, (e: NodeJS.ErrnoException) => e.code === 'ENOENT' ? ok(null) : err<TaskFailure>({ _tag: 'Configuration', message: `Failed to inspect "${envFilePath}": ${e.message}` }))
  if (st._tag === 'Err')
    return st
  if (st.value !== null && (st.value.isSymbolicLink() || !st.value.isFile()))
    return err({ _tag: 'Authorization', message: `Refusing to write non-regular file "${envFilePath}".` })

  let existingLines: string[] = []
  if (st.value !== null) {
    const raw = await readFile(envFilePath, 'utf8').then(ok, (e: NodeJS.ErrnoException) => err<TaskFailure>({ _tag: 'Configuration', message: `Failed to read "${envFilePath}": ${e.message}` }))
    if (raw._tag === 'Err')
      return raw
    existingLines = raw.value.split(/\r?\n/)
    if (existingLines.length > 0 && existingLines[existingLines.length - 1] === '')
      existingLines.pop()
  }

  const pending = new Map<string, string>(Object.entries(entries))
  const written = new Set<string>()
  const nextLines: string[] = []
  for (const line of existingLines) {
    const match = /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=/.exec(line)
    if (match?.[1]) {
      const k = match[1]
      if (pending.has(k)) {
        nextLines.push(`${k}=${formatEnvValue(pending.get(k)!)}`)
        pending.delete(k)
        written.add(k)
        continue
      }
      if (written.has(k))
        continue
    }
    nextLines.push(line)
  }
  for (const [k, v] of pending.entries())
    nextLines.push(`${k}=${formatEnvValue(v)}`)

  const tmpPath = `${envFilePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  try {
    await writeFile(tmpPath, `${nextLines.join('\n')}\n`, { mode: 0o600, encoding: 'utf8' })
    await chmod(tmpPath, 0o600)
    await rename(tmpPath, envFilePath)
    await chmod(envFilePath, 0o600)
    return ok(undefined)
  }
  catch (error: unknown) {
    await rm(tmpPath, { force: true }).catch(() => {
      // Best-effort cleanup of temp file after failed write.
    })
    return err({ _tag: 'Configuration', message: `Failed to write "${envFilePath}": ${error instanceof Error ? error.message : String(error)}` })
  }
}

export async function runPulldLogin(options: RunPulldLoginOptions = {}): Promise<Result<PulldLoginResult, TaskFailure>> {
  const env = options.env ?? process.env
  const relayRes = validateLoginRelayUrl(options.relayUrl?.trim() || env.PULLD_RELAY_URL?.trim() || DEFAULT_PUBLIC_RELAY_URL)
  if (relayRes._tag === 'Err')
    return relayRes

  const pool = options.pool?.trim() || 'default'
  if (!POOL_RE.test(pool))
    return err({ _tag: 'Configuration', message: `Invalid pool name "${pool}".` })

  const timeoutSec = options.timeoutSec ?? DEFAULT_TIMEOUT_SEC
  if (!Number.isSafeInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 900)
    return err({ _tag: 'Configuration', message: '--timeout must be an integer between 1 and 900.' })

  const requestedPort = options.port ?? 0
  if (!Number.isSafeInteger(requestedPort) || requestedPort < 0 || requestedPort > 65_535)
    return err({ _tag: 'Configuration', message: 'Callback port must be an integer between 0 and 65535.' })

  const daemonEnvPath = options.daemonEnvPath ?? resolveDefaultDaemonEnvPath(env)
  const e2eeKeyPath = options.e2eeKeyPath ?? resolveDefaultE2eeKeyPath(env)
  const expectedState = randomBytes(32).toString('hex')

  const callbackRes = await new Promise<Result<CallbackPayload, TaskFailure>>((resolveFlow) => {
    let settled = false
    let boundPort = 0
    let timer: ReturnType<typeof setTimeout> | null = null

    const finish = (result: Result<CallbackPayload, TaskFailure>): void => {
      if (settled)
        return
      settled = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      server.closeAllConnections?.()
      server.close(() => resolveFlow(result))
    }

    const server = createServer((req, res) => {
      if (!isAllowedLoopbackHost(req.headers.host, boundPort))
        return sendText(res, 403, 'Forbidden host.')
      const parsedUrl = parseCallbackUrl(req.url, boundPort)
      if (!parsedUrl)
        return sendText(res, 400, 'Malformed request URL.')
      if (parsedUrl.pathname !== '/callback')
        return sendText(res, 404, 'Not found.')
      if (req.method !== 'POST')
        return sendText(res, 405, 'Method not allowed. Tokens must be posted via POST /callback.', { allow: 'POST' })

      void readBoundedBody(req, MAX_CALLBACK_BODY_BYTES).then((bodyRes) => {
        if (settled)
          return
        if (bodyRes._tag === 'Err')
          return sendText(res, bodyRes.error.status, bodyRes.error.message)
        const parsed = parseCallbackPayload(req.headers['content-type'], bodyRes.value)
        if (parsed._tag === 'Err')
          return sendText(res, 400, parsed.error.message)
        if (!constantTimeStrEqual(parsed.value.state, expectedState))
          return sendText(res, 403, 'State mismatch. Run "npx pulldemon login" again.')

        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-frame-options': 'DENY',
          'x-content-type-options': 'nosniff',
          'content-security-policy': 'default-src \'none\'; style-src \'unsafe-inline\'',
        })
        res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Pulld Login Complete</title><style>body{background:#0d1117;color:#e6edf3;font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0}main{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:24px 28px;max-width:440px;text-align:center}h1{font-size:18px;margin:0 0 8px}p{font-size:14px;color:#8b949e;margin:0}</style></head><body><main><h1>Signed in as @${escapeHtml(parsed.value.login)}</h1><p>You can close this tab and return to your terminal.</p></main></body></html>`)
        finish(ok(parsed.value))
      })
    })

    server.once('error', (e: Error) => finish(err({ _tag: 'Configuration', message: `Failed to start login callback server on 127.0.0.1: ${e.message}` })))
    server.listen(requestedPort, '127.0.0.1', () => {
      const addr = server.address()
      if (!addr || typeof addr === 'string')
        return finish(err({ _tag: 'Configuration', message: 'Failed to determine login callback port.' }))
      boundPort = addr.port
      const params = new URLSearchParams({ port: String(boundPort), state: expectedState, ...(pool !== 'default' ? { pool } : {}) })
      const startUrl = `${relayRes.value}/auth/github/start?${params.toString()}`
      const callbackUrl = `http://127.0.0.1:${boundPort}/callback`
      options.onLog?.(`Open this URL to sign in with GitHub:\n  ${startUrl}`)
      options.onReady?.({ startUrl, callbackUrl, port: boundPort, state: expectedState })
      if (!options.noOpen)
        (options.openUrl ?? openBrowserBestEffort)(startUrl)
      timer = setTimeout(() => finish(err({ _tag: 'Transient', message: `Login timed out after ${timeoutSec} seconds. Run "npx pulldemon login" again.` })), timeoutSec * 1000)
      timer.unref()
    })
  })

  if (callbackRes._tag === 'Err')
    return callbackRes

  const effectivePool = callbackRes.value.pool || pool
  const writeRes = await upsertDaemonEnvFile(daemonEnvPath, {
    PULLD_RELAY_URL: relayRes.value,
    PULLD_DAEMON_TOKEN: callbackRes.value.token,
    PULLD_POOL: effectivePool,
  })
  if (writeRes._tag === 'Err')
    return writeRes

  const keyRes = await loadOrCreateE2eeKeyPair(e2eeKeyPath)
  if (keyRes._tag === 'Err')
    return keyRes

  return ok({
    relayUrl: relayRes.value,
    pool: effectivePool,
    login: callbackRes.value.login,
    ownerId: callbackRes.value.ownerId,
    daemonEnvPath,
    e2eeKeyPath,
    publicKey: keyRes.value.keyPair.publicKey,
    keyCreated: keyRes.value.created,
  })
}

export function formatPulldLoginTextOutput(result: PulldLoginResult): string {
  return [
    `Signed in as @${result.login} (owner ${result.ownerId}) on ${result.relayUrl} (pool: ${result.pool}).`,
    `Saved daemon credentials (0600): ${result.daemonEnvPath}`,
    `${result.keyCreated ? 'Created' : 'Loaded'} E2EE key pair (0600): ${result.e2eeKeyPath}`,
    '',
    ...(result.pool === 'default' && result.relayUrl === DEFAULT_PUBLIC_RELAY_URL
      ? [
          'From your public repository, replace REPO and preview automatic reviews:',
          `npx pulldemon onboard ${result.login}/REPO --review-only --dir . --dry-run`,
          '',
        ]
      : []),
    'Public key for encrypted snapshots:',
    `PULLD_PUBLIC_KEY=${result.publicKey}`,
    '',
  ].join('\n')
}
