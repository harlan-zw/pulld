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

const DEFAULT_LOGIN_TIMEOUT_SEC = 180
const MIN_LOGIN_TIMEOUT_SEC = 1
const MAX_LOGIN_TIMEOUT_SEC = 900
const MAX_CALLBACK_BODY_BYTES = 16_384
const MAX_DAEMON_TOKEN_CHARS = 4096
const POOL_PATTERN = /^[\w.-]{1,64}$/
const GITHUB_LOGIN_PATTERN = /^[a-z0-9][a-z0-9-]{0,38}$/i
const OWNER_ID_PATTERN = /^\d{1,20}$/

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

function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.byteLength !== bufB.byteLength)
    return false
  return timingSafeEqual(bufA, bufB)
}

function defaultOpenBrowserUrl(url: string): void {
  const command = process.platform === 'darwin'
    ? 'open'
    : process.platform === 'win32'
      ? 'rundll32'
      : 'xdg-open'
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url]
  try {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
    })
    child.on('error', () => {
      // Browser launcher is best-effort; the CLI always prints the URL for manual opening.
    })
    child.unref()
  }
  catch {
    // Browser launcher is best-effort; the CLI always prints the URL for manual opening.
  }
}

export function resolveDefaultDaemonEnvPath(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME?.trim()
  if (xdg)
    return join(xdg, 'pulld', 'daemon.env')
  const home = env.HOME?.trim() || homedir()
  return join(home, '.config', 'pulld', 'daemon.env')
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
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    return err({
      _tag: 'Configuration',
      message: 'Relay URL must use https:// (or http://127.0.0.1 for local development).',
    })
  }
  if (parsed.username || parsed.password)
    return err({ _tag: 'Configuration', message: 'Relay URL must not contain embedded credentials.' })
  return ok(parsed.origin + parsed.pathname.replace(/\/+$/, ''))
}

function isAllowedLoopbackHostHeader(hostHeader: string | undefined, boundPort: number): boolean {
  if (!hostHeader)
    return false
  const normalized = hostHeader.trim().toLowerCase()
  return normalized === `127.0.0.1:${boundPort}` || normalized === `localhost:${boundPort}`
}

function parseCallbackRequestUrl(rawUrl: string | undefined, boundPort: number): URL | null {
  try {
    return new URL(rawUrl ?? '/', `http://127.0.0.1:${boundPort}`)
  }
  catch {
    return null
  }
}

function readBoundedRequestBody(req: IncomingMessage, maxBytes: number): Promise<Result<string, { status: number, message: string }>> {
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const finish = (result: Result<string, { status: number, message: string }>): void => {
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
  const contentType = (contentTypeHeader ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  let fields: Record<string, string>
  if (contentType === 'application/json') {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawBody) as unknown
    }
    catch {
      return err({ _tag: 'Configuration', message: 'Callback JSON body is malformed.' })
    }
    if (!isPlainObject(parsed))
      return err({ _tag: 'Configuration', message: 'Callback JSON body must be an object.' })
    fields = {}
    for (const key of ['token', 'state', 'login', 'ownerId', 'pool']) {
      if (typeof parsed[key] === 'string')
        fields[key] = parsed[key]
    }
  }
  else if (contentType === 'application/x-www-form-urlencoded' || contentType === '') {
    const params = new URLSearchParams(rawBody)
    fields = {}
    for (const key of ['token', 'state', 'login', 'ownerId', 'pool']) {
      const value = params.get(key)
      if (value !== null)
        fields[key] = value
    }
  }
  else {
    return err({ _tag: 'Configuration', message: `Unsupported callback content-type "${contentType}".` })
  }

  const token = fields.token?.trim() ?? ''
  const state = fields.state?.trim() ?? ''
  const login = fields.login?.trim() ?? ''
  const ownerId = fields.ownerId?.trim() ?? ''
  const pool = fields.pool?.trim()

  if (!token || token.length > MAX_DAEMON_TOKEN_CHARS || /[\r\n\0]/.test(token))
    return err({ _tag: 'Authorization', message: 'Callback is missing a valid daemon token.' })
  if (!state)
    return err({ _tag: 'Authorization', message: 'Callback is missing OAuth state.' })
  if (!GITHUB_LOGIN_PATTERN.test(login))
    return err({ _tag: 'Authorization', message: 'Callback is missing a valid GitHub login.' })
  if (!OWNER_ID_PATTERN.test(ownerId))
    return err({ _tag: 'Authorization', message: 'Callback is missing a valid numeric ownerId.' })
  if (pool && !POOL_PATTERN.test(pool))
    return err({ _tag: 'Configuration', message: 'Callback pool name is invalid.' })

  return ok({
    token,
    state,
    login,
    ownerId,
    ...(pool ? { pool } : {}),
  })
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'content-security-policy': 'default-src \'none\'; style-src \'unsafe-inline\'',
  })
  res.end(html)
}

function formatEnvValue(value: string): string {
  if (/[\r\n\0]/.test(value))
    throw new Error('Environment file value must not contain newline or NUL characters.')
  if (/^[\w./:@+-]+$/.test(value))
    return value
  return JSON.stringify(value)
}

/**
 * Atomically updates or creates a `0o600` KEY=VALUE env file inside a `0o700` directory,
 * preserving unrelated existing entries.
 */
export async function upsertDaemonEnvFile(
  envFilePath: string,
  entries: Readonly<Record<string, string>>,
): Promise<Result<void, TaskFailure>> {
  for (const [key, value] of Object.entries(entries)) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key))
      return err({ _tag: 'Configuration', message: `Invalid env variable name "${key}".` })
    if (/[\r\n\0]/.test(value))
      return err({ _tag: 'Configuration', message: `Env value for "${key}" must not contain newlines.` })
  }

  const dir = dirname(envFilePath)
  const dirRes = await mkdir(dir, { recursive: true, mode: 0o700 })
    .then(() => chmod(dir, 0o700))
    .then(() => ok(undefined), (error: NodeJS.ErrnoException) => err<TaskFailure>({
      _tag: 'Configuration',
      message: `Failed to prepare config directory "${dir}": ${error.message}`,
    }))
  if (dirRes._tag === 'Err')
    return dirRes

  const existingStat = await lstat(envFilePath).then(ok, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT')
      return ok(null)
    return err<TaskFailure>({
      _tag: 'Configuration',
      message: `Failed to inspect "${envFilePath}": ${error.message}`,
    })
  })
  if (existingStat._tag === 'Err')
    return existingStat
  if (existingStat.value !== null && (existingStat.value.isSymbolicLink() || !existingStat.value.isFile()))
    return err({ _tag: 'Authorization', message: `Refusing to write non-regular file "${envFilePath}".` })

  let existingLines: string[] = []
  if (existingStat.value !== null) {
    const existingText = await readFile(envFilePath, 'utf8').then(ok, (error: NodeJS.ErrnoException) => err<TaskFailure>({
      _tag: 'Configuration',
      message: `Failed to read "${envFilePath}": ${error.message}`,
    }))
    if (existingText._tag === 'Err')
      return existingText
    existingLines = existingText.value.split(/\r?\n/)
    if (existingLines.length > 0 && existingLines[existingLines.length - 1] === '')
      existingLines.pop()
  }

  const pendingKeys = new Map<string, string>(Object.entries(entries))
  const writtenKeys = new Set<string>()
  const nextLines: string[] = []
  for (const line of existingLines) {
    const match = /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=/.exec(line)
    if (match?.[1]) {
      const key = match[1]
      if (pendingKeys.has(key)) {
        nextLines.push(`${key}=${formatEnvValue(pendingKeys.get(key)!)}`)
        pendingKeys.delete(key)
        writtenKeys.add(key)
        continue
      }
      if (writtenKeys.has(key))
        continue
    }
    nextLines.push(line)
  }
  for (const [key, value] of pendingKeys.entries())
    nextLines.push(`${key}=${formatEnvValue(value)}`)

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
    const detail = error instanceof Error ? error.message : String(error)
    return err({ _tag: 'Configuration', message: `Failed to write "${envFilePath}": ${detail}` })
  }
}

/**
 * Runs the loopback `pulld login` OAuth flow against the public default relay (or any custom `--relay`),
 * stores the daemon token in `0o600` `~/.config/pulld/daemon.env`, ensures an E2EE key pair exists at
 * `0o600` `~/.config/pulld/e2ee.key`, and returns non-secret confirmation metadata.
 */
export async function runPulldLogin(options: RunPulldLoginOptions = {}): Promise<Result<PulldLoginResult, TaskFailure>> {
  const env = options.env ?? process.env
  const rawRelay = options.relayUrl?.trim() || env.PULLD_RELAY_URL?.trim() || DEFAULT_PUBLIC_RELAY_URL
  const relayRes = validateLoginRelayUrl(rawRelay)
  if (relayRes._tag === 'Err')
    return relayRes

  const pool = options.pool?.trim() || 'default'
  if (!POOL_PATTERN.test(pool))
    return err({ _tag: 'Configuration', message: `Invalid pool name "${pool}".` })

  const timeoutSec = options.timeoutSec ?? DEFAULT_LOGIN_TIMEOUT_SEC
  if (!Number.isSafeInteger(timeoutSec) || timeoutSec < MIN_LOGIN_TIMEOUT_SEC || timeoutSec > MAX_LOGIN_TIMEOUT_SEC) {
    return err({
      _tag: 'Configuration',
      message: `--timeout must be an integer between ${MIN_LOGIN_TIMEOUT_SEC} and ${MAX_LOGIN_TIMEOUT_SEC}.`,
    })
  }

  const requestedPort = options.port ?? 0
  if (!Number.isSafeInteger(requestedPort) || requestedPort < 0 || requestedPort > 65_535)
    return err({ _tag: 'Configuration', message: 'Callback port must be an integer between 0 and 65535.' })

  const daemonEnvPath = options.daemonEnvPath ?? resolveDefaultDaemonEnvPath(env)
  const e2eeKeyPath = options.e2eeKeyPath ?? resolveDefaultE2eeKeyPath(env)
  const expectedState = randomBytes(32).toString('hex')

  const callbackResult = await new Promise<Result<CallbackPayload, TaskFailure>>((resolveFlow) => {
    let settled = false
    let boundPort = 0
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null

    const server = createServer((req, res) => {
      if (!isAllowedLoopbackHostHeader(req.headers.host, boundPort)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        res.end('Forbidden host.')
        return
      }

      const parsedUrl = parseCallbackRequestUrl(req.url, boundPort)
      if (!parsedUrl) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        res.end('Malformed request URL.')
        return
      }
      if (parsedUrl.pathname !== '/callback') {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        res.end('Not found.')
        return
      }

      if (req.method !== 'POST') {
        res.writeHead(405, {
          'content-type': 'text/plain; charset=utf-8',
          'allow': 'POST',
          'cache-control': 'no-store',
        })
        res.end('Method not allowed. Tokens must be posted via POST /callback.')
        return
      }

      void readBoundedRequestBody(req, MAX_CALLBACK_BODY_BYTES).then((bodyRes) => {
        if (settled)
          return
        if (bodyRes._tag === 'Err') {
          res.writeHead(bodyRes.error.status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
          res.end(bodyRes.error.message)
          return
        }
        const parsed = parseCallbackPayload(req.headers['content-type'], bodyRes.value)
        if (parsed._tag === 'Err') {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
          res.end(parsed.error.message)
          return
        }
        if (!constantTimeStringEqual(parsed.value.state, expectedState)) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
          res.end('State mismatch. Run "pulld login" again.')
          return
        }

        sendHtml(
          res,
          200,
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Pulld Login Complete</title><style>body{background:#0d1117;color:#e6edf3;font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0}main{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:24px 28px;max-width:440px;text-align:center}h1{font-size:18px;margin:0 0 8px}p{font-size:14px;color:#8b949e;margin:0}</style></head><body><main><h1>Signed in as @${escapeHtmlText(parsed.value.login)}</h1><p>You can close this tab and return to your terminal.</p></main></body></html>`,
        )
        finish(ok(parsed.value))
      })
    })

    const finish = (result: Result<CallbackPayload, TaskFailure>): void => {
      if (settled)
        return
      settled = true
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle)
        timeoutHandle = null
      }
      server.closeAllConnections?.()
      server.close(() => resolveFlow(result))
    }

    server.once('error', (error: Error) => {
      finish(err({ _tag: 'Configuration', message: `Failed to start login callback server on 127.0.0.1: ${error.message}` }))
    })

    server.listen(requestedPort, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        finish(err({ _tag: 'Configuration', message: 'Failed to determine login callback port.' }))
        return
      }
      boundPort = address.port

      const startParams = new URLSearchParams({
        port: String(boundPort),
        state: expectedState,
      })
      if (pool !== 'default')
        startParams.set('pool', pool)
      const startUrl = `${relayRes.value}/auth/github/start?${startParams.toString()}`
      const callbackUrl = `http://127.0.0.1:${boundPort}/callback`

      options.onLog?.(`Open this URL to sign in with GitHub:\n  ${startUrl}`)
      options.onReady?.({ startUrl, callbackUrl, port: boundPort, state: expectedState })
      if (!options.noOpen)
        (options.openUrl ?? defaultOpenBrowserUrl)(startUrl)

      timeoutHandle = setTimeout(() => {
        finish(err({
          _tag: 'Transient',
          message: `Login timed out after ${timeoutSec} seconds. Run "pulld login" again.`,
        }))
      }, timeoutSec * 1000)
      timeoutHandle.unref()
    })
  })

  if (callbackResult._tag === 'Err')
    return callbackResult

  const effectivePool = callbackResult.value.pool || pool
  const envEntries: Record<string, string> = {
    PULLD_RELAY_URL: relayRes.value,
    PULLD_DAEMON_TOKEN: callbackResult.value.token,
    PULLD_POOL: effectivePool,
  }
  const writeEnvRes = await upsertDaemonEnvFile(daemonEnvPath, envEntries)
  if (writeEnvRes._tag === 'Err')
    return writeEnvRes

  const keyRes = await loadOrCreateE2eeKeyPair(e2eeKeyPath)
  if (keyRes._tag === 'Err')
    return keyRes

  return ok({
    relayUrl: relayRes.value,
    pool: effectivePool,
    login: callbackResult.value.login,
    ownerId: callbackResult.value.ownerId,
    daemonEnvPath,
    e2eeKeyPath,
    publicKey: keyRes.value.keyPair.publicKey,
    keyCreated: keyRes.value.created,
  })
}

/**
 * Formats non-secret login confirmation and copyable E2EE public key for terminal output.
 * Never prints daemon tokens or private keys.
 */
export function formatPulldLoginTextOutput(result: PulldLoginResult): string {
  const lines = [
    `Signed in as @${result.login} (owner ${result.ownerId}) on ${result.relayUrl} (pool: ${result.pool}).`,
    `Saved daemon credentials (0600): ${result.daemonEnvPath}`,
    `${result.keyCreated ? 'Created' : 'Loaded'} E2EE key pair (0600): ${result.e2eeKeyPath}`,
    '',
    'Add this public key to your repository variables for end-to-end encrypted snapshots:',
    `PULLD_PUBLIC_KEY=${result.publicKey}`,
    '',
  ]
  return lines.join('\n')
}
