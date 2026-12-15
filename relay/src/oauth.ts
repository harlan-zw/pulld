import type { Result } from '../../src/types.ts'
import { err, isPlainObject, ok } from '../../src/types.ts'
import { signTenantDaemonToken } from './oidc.ts'

export const DEFAULT_GITHUB_OAUTH_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize'
export const DEFAULT_GITHUB_OAUTH_TOKEN_URL = 'https://github.com/login/oauth/access_token'
export const DEFAULT_GITHUB_API_URL = 'https://api.github.com'
export const OAUTH_NONCE_COOKIE_NAME = 'pulld_oauth_nonce'
export const OAUTH_DAEMON_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60

const OAUTH_STATE_PREFIX = 'pos1'
const OAUTH_STATE_TTL_SECONDS = 600
const CLOCK_SKEW_SECONDS = 30
const PORT_RE = /^\d{4,5}$/
const CLIENT_STATE_RE = /^[0-9a-f]{16,128}$/i
const COOKIE_NONCE_RE = /^[0-9a-f]{32}$/i
const POOL_RE = /^[\w.-]{1,64}$/
const LOGIN_RE = /^[a-z0-9][a-z0-9-]{0,38}$/i
const REPO_ENTRY_RE = /^([^/\s]+)\/[^/\s]+$/

const enc = new TextEncoder()
const dec = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })

export interface GitHubOAuthEnv {
  PULLD_RELAY_MODE?: string
  PULLD_TENANT_SIGNING_SECRET?: string
  PULLD_OIDC_ALLOWED_OWNERS?: string
  PULLD_OIDC_ALLOWED_REPOS?: string
  PULLD_GITHUB_OAUTH_CLIENT_ID?: string
  PULLD_GITHUB_OAUTH_CLIENT_SECRET?: string
  PULLD_GITHUB_OAUTH_AUTHORIZE_URL?: string
  PULLD_GITHUB_OAUTH_TOKEN_URL?: string
  PULLD_GITHUB_API_URL?: string
}

export interface SignedOAuthStateClaims {
  v: 1
  port: number
  clientState: string
  pool: string
  cookieNonce: string
  iat: number
  exp: number
}

export type OAuthStateError
  = | { _tag: 'InvalidState', message: string }
    | { _tag: 'ExpiredState', message: string }

export interface GitHubOAuthHandlerOptions {
  fetch?: typeof globalThis.fetch
  nowMs?: () => number
}

function encodeBase64Url(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++)
    bin += String.fromCharCode(bytes[i]!)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function decodeBase64Url(segment: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[\w-]+$/.test(segment))
    return null
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/')
  try {
    const bin = atob(`${padded}${'='.repeat((4 - (padded.length % 4)) % 4)}`)
    const bytes = new Uint8Array(new ArrayBuffer(bin.length))
    for (let i = 0; i < bin.length; i++)
      bytes[i] = bin.charCodeAt(i)
    return bytes
  }
  catch {
    return null
  }
}

function constantTimeBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i++)
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  return diff === 0
}

function constantTimeStringEqual(a: string, b: string): boolean {
  return constantTimeBytesEqual(enc.encode(a), enc.encode(b))
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

function buildOAuthNonceCookie(value: string, maxAge: number, secure: boolean): string {
  return `${OAUTH_NONCE_COOKIE_NAME}=${value}; HttpOnly; SameSite=Lax; Path=/auth/github/callback; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
}

function readCookieValue(header: string | null, name: string): string | null {
  if (!header)
    return null
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx > 0 && part.slice(0, idx).trim() === name)
      return part.slice(idx + 1).trim()
  }
  return null
}

function parseAllowedOAuthOwners(env: GitHubOAuthEnv): Set<string> | null {
  const rawOwners = env.PULLD_OIDC_ALLOWED_OWNERS?.trim() ?? ''
  const rawRepos = env.PULLD_OIDC_ALLOWED_REPOS?.trim() ?? ''
  if (!rawOwners && !rawRepos)
    return null
  const allowed = new Set<string>()
  for (const entry of rawOwners.split(',')) {
    const trimmed = entry.trim().toLowerCase()
    if (trimmed)
      allowed.add(trimmed)
  }
  for (const entry of rawRepos.split(',')) {
    const match = REPO_ENTRY_RE.exec(entry.trim())
    if (match?.[1])
      allowed.add(match[1].toLowerCase())
  }
  return allowed
}

async function computeStateHmac(input: string, secret: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(input)))
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function jsonError(status: number, code: string, message: string, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(extraHeaders ?? {}) },
  })
}

export function isGitHubOAuthLoginEnabled(env: GitHubOAuthEnv): boolean {
  return env.PULLD_RELAY_MODE?.trim().toLowerCase() === 'multi_tenant'
    && Boolean(env.PULLD_GITHUB_OAUTH_CLIENT_ID?.trim())
    && Boolean(env.PULLD_GITHUB_OAUTH_CLIENT_SECRET?.trim())
    && Boolean(env.PULLD_TENANT_SIGNING_SECRET?.trim())
}

/** Use the OAuth app's public data quota for PR verification on GitHub.com. */
export function publicGitHubReads(
  env: GitHubOAuthEnv,
  reserve?: (client: string) => Promise<{ allowed: boolean, retryAfterSec?: number }>,
  mode: 'best-effort' | 'authenticated' = 'best-effort',
): { apiUrl: string, fetchFn: typeof globalThis.fetch } {
  const apiUrl = (env.PULLD_GITHUB_API_URL?.trim() || DEFAULT_GITHUB_API_URL).replace(/\/+$/, '')
  if (!reserve || apiUrl !== DEFAULT_GITHUB_API_URL || !isGitHubOAuthLoginEnabled(env))
    return { apiUrl, fetchFn: globalThis.fetch }

  const client = env.PULLD_GITHUB_OAUTH_CLIENT_ID!.trim()
  const secret = env.PULLD_GITHUB_OAUTH_CLIENT_SECRET!.trim()
  return {
    apiUrl,
    fetchFn: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin !== DEFAULT_GITHUB_API_URL || !url.pathname.startsWith('/repos/') || init?.method !== 'GET')
        throw new Error('Expected a public GitHub repository read.')
      const quota = await reserve(client)
      if (!quota.allowed && mode === 'authenticated')
        return new Response(null, { status: 429, headers: { 'retry-after': String(quota.retryAfterSec ?? 60) } })
      const headers = new Headers(init.headers)
      // An exhausted local allocation must not displace the original public read.
      if (quota.allowed)
        headers.set('authorization', `Basic ${btoa(`${client}:${secret}`)}`)
      else
        headers.delete('authorization')
      return fetch(url.toString(), { ...init, headers, redirect: 'manual' })
    },
  }
}

function parseCallbackPort(raw: string | null): number | null {
  const trimmed = raw?.trim() ?? ''
  if (!PORT_RE.test(trimmed))
    return null
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed >= 1024 && parsed <= 65_535 ? parsed : null
}

function parseOAuthPool(raw: string | null): string | null {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed)
    return 'default'
  return POOL_RE.test(trimmed) ? trimmed : null
}

export async function signOAuthState(claims: Omit<SignedOAuthStateClaims, 'v'>, secret: string): Promise<string> {
  if (!secret.trim())
    throw new Error('Tenant signing secret is required.')
  if (!Number.isSafeInteger(claims.port) || claims.port < 1024 || claims.port > 65_535)
    throw new Error('OAuth callback port must be an integer between 1024 and 65535.')
  if (!CLIENT_STATE_RE.test(claims.clientState))
    throw new Error('OAuth clientState must be 16..128 hex characters.')
  if (!POOL_RE.test(claims.pool))
    throw new Error('OAuth pool name is invalid.')
  if (!COOKIE_NONCE_RE.test(claims.cookieNonce))
    throw new Error('OAuth cookieNonce must be 32 hex characters.')

  const normalized: SignedOAuthStateClaims = {
    v: 1,
    port: claims.port,
    clientState: claims.clientState,
    pool: claims.pool,
    cookieNonce: claims.cookieNonce.toLowerCase(),
    iat: Math.floor(claims.iat),
    exp: Math.floor(claims.exp),
  }
  const signingInput = `${OAUTH_STATE_PREFIX}.${encodeBase64Url(enc.encode(JSON.stringify(normalized)))}`
  return `${signingInput}.${encodeBase64Url(await computeStateHmac(signingInput, secret))}`
}

export async function verifyOAuthState(
  token: string,
  secret: string,
  nowMs: () => number = Date.now,
): Promise<Result<SignedOAuthStateClaims, OAuthStateError>> {
  if (!secret.trim())
    return err({ _tag: 'InvalidState', message: 'Signing secret is not configured.' })
  if (!token || token.length > 2048 || !token.startsWith(`${OAUTH_STATE_PREFIX}.`))
    return err({ _tag: 'InvalidState', message: 'Malformed OAuth state parameter.' })

  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== OAUTH_STATE_PREFIX || !parts[1] || !parts[2])
    return err({ _tag: 'InvalidState', message: 'Malformed OAuth state parameter.' })

  const sigBytes = decodeBase64Url(parts[2])
  if (!sigBytes || sigBytes.byteLength !== 32)
    return err({ _tag: 'InvalidState', message: 'Invalid OAuth state signature.' })
  if (!constantTimeBytesEqual(await computeStateHmac(`${parts[0]}.${parts[1]}`, secret), sigBytes))
    return err({ _tag: 'InvalidState', message: 'OAuth state signature verification failed.' })

  const payloadBytes = decodeBase64Url(parts[1])
  if (!payloadBytes)
    return err({ _tag: 'InvalidState', message: 'Invalid OAuth state payload encoding.' })
  let payload: unknown
  try {
    payload = JSON.parse(dec.decode(payloadBytes)) as unknown
  }
  catch {
    return err({ _tag: 'InvalidState', message: 'OAuth state payload is not valid JSON.' })
  }
  if (!isPlainObject(payload) || payload.v !== 1)
    return err({ _tag: 'InvalidState', message: 'OAuth state payload version is invalid.' })

  const port = typeof payload.port === 'number' && Number.isSafeInteger(payload.port) && payload.port >= 1024 && payload.port <= 65_535 ? payload.port : null
  const clientState = typeof payload.clientState === 'string' && CLIENT_STATE_RE.test(payload.clientState) ? payload.clientState : null
  const pool = typeof payload.pool === 'string' && POOL_RE.test(payload.pool) ? payload.pool : null
  const cookieNonce = typeof payload.cookieNonce === 'string' && COOKIE_NONCE_RE.test(payload.cookieNonce) ? payload.cookieNonce.toLowerCase() : null
  if (port === null || clientState === null || pool === null || cookieNonce === null)
    return err({ _tag: 'InvalidState', message: 'OAuth state claims are invalid.' })
  if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat) || typeof payload.exp !== 'number' || !Number.isFinite(payload.exp))
    return err({ _tag: 'InvalidState', message: 'OAuth state timestamps are invalid.' })

  const nowSec = Math.floor(nowMs() / 1000)
  if (payload.iat > nowSec + CLOCK_SKEW_SECONDS)
    return err({ _tag: 'InvalidState', message: 'OAuth state issued-at timestamp is in the future.' })
  if (nowSec >= payload.exp)
    return err({ _tag: 'ExpiredState', message: 'OAuth login state has expired. Start "pulld login" again.' })

  return ok({ v: 1, port, clientState, pool, cookieNonce, iat: payload.iat, exp: payload.exp })
}

function renderLocalCallbackConfirmHtml(opts: { port: number, token: string, state: string, login: string, ownerId: string, pool: string }): string {
  const action = `http://127.0.0.1:${opts.port}/callback`
  const css = 'body{background:#0d1117;color:#e6edf3;font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0}main{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:24px 28px;max-width:460px}h1{font-size:18px;margin:0 0 10px}p{font-size:14px;color:#8b949e;margin:0 0 14px;line-height:1.5}dl{display:grid;grid-template-columns:96px 1fr;gap:6px 10px;font-size:13px;margin:0 0 18px;background:#0d1117;border:1px solid #30363d;border-radius:6px;padding:12px}dt{color:#8b949e}dd{margin:0;font-family:ui-monospace,monospace}button{width:100%;background:#238636;color:#fff;border:0;border-radius:6px;padding:10px 16px;font-size:14px;font-weight:600;cursor:pointer}button:hover{background:#2ea043}'
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Authorize Pulld Daemon</title><style>${css}</style></head><body><main><h1>Confirm local Pulld daemon login</h1><p>Click below to send your signed tenant daemon token to your local Pulld CLI. Close this tab if you did not start <code>pulld login</code>.</p><dl><dt>GitHub user</dt><dd>@${escapeHtml(opts.login)}</dd><dt>Pool</dt><dd>${escapeHtml(opts.pool)}</dd><dt>Target</dt><dd>127.0.0.1:${opts.port}</dd></dl><form id="pulld-login-form" method="POST" action="${escapeHtml(action)}"><input type="hidden" name="token" value="${escapeHtml(opts.token)}"><input type="hidden" name="state" value="${escapeHtml(opts.state)}"><input type="hidden" name="login" value="${escapeHtml(opts.login)}"><input type="hidden" name="ownerId" value="${escapeHtml(opts.ownerId)}"><input type="hidden" name="pool" value="${escapeHtml(opts.pool)}"><button type="submit">Authorize local daemon on 127.0.0.1:${opts.port}</button></form></main></body></html>`
}

export async function handleGitHubOAuthStart(
  request: Request,
  env: GitHubOAuthEnv,
  options: GitHubOAuthHandlerOptions = {},
): Promise<Response> {
  if (!isGitHubOAuthLoginEnabled(env))
    return jsonError(404, 'not_found', 'Not found.')
  if (request.method !== 'GET')
    return jsonError(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' })

  const url = new URL(request.url)
  const port = parseCallbackPort(url.searchParams.get('port'))
  if (port === null)
    return jsonError(400, 'invalid_request_error', 'Query parameter "port" must be an integer between 1024 and 65535.')
  const rawState = url.searchParams.get('state')?.trim() ?? ''
  if (!CLIENT_STATE_RE.test(rawState))
    return jsonError(400, 'invalid_request_error', 'Query parameter "state" must be 16 to 128 hex characters.')
  const pool = parseOAuthPool(url.searchParams.get('pool'))
  if (pool === null)
    return jsonError(400, 'invalid_request_error', 'Query parameter "pool" is invalid.')

  const nowSec = Math.floor((options.nowMs ?? Date.now)() / 1000)
  const cookieNonce = randomHex(16)
  const signedState = await signOAuthState(
    { port, clientState: rawState, pool, cookieNonce, iat: nowSec, exp: nowSec + OAUTH_STATE_TTL_SECONDS },
    env.PULLD_TENANT_SIGNING_SECRET!.trim(),
  )

  const authorizeUrl = new URL(env.PULLD_GITHUB_OAUTH_AUTHORIZE_URL?.trim() || DEFAULT_GITHUB_OAUTH_AUTHORIZE_URL)
  authorizeUrl.searchParams.set('client_id', env.PULLD_GITHUB_OAUTH_CLIENT_ID!.trim())
  authorizeUrl.searchParams.set('redirect_uri', `${url.origin}/auth/github/callback`)
  authorizeUrl.searchParams.set('state', signedState)
  authorizeUrl.searchParams.set('scope', 'read:user')

  return new Response(null, {
    status: 302,
    headers: {
      'location': authorizeUrl.toString(),
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'set-cookie': buildOAuthNonceCookie(cookieNonce, OAUTH_STATE_TTL_SECONDS, url.protocol === 'https:'),
    },
  })
}

export async function handleGitHubOAuthCallback(
  request: Request,
  env: GitHubOAuthEnv,
  options: GitHubOAuthHandlerOptions = {},
): Promise<Response> {
  if (!isGitHubOAuthLoginEnabled(env))
    return jsonError(404, 'not_found', 'Not found.')
  if (request.method !== 'GET')
    return jsonError(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' })

  const url = new URL(request.url)
  const clearCookie = buildOAuthNonceCookie('', 0, url.protocol === 'https:')
  const clearHdr = { 'set-cookie': clearCookie }

  const oauthError = url.searchParams.get('error')?.trim()
  if (oauthError)
    return jsonError(400, 'oauth_error', `GitHub authorization was cancelled or denied (${oauthError}).`, clearHdr)

  const code = url.searchParams.get('code')?.trim() ?? ''
  const rawState = url.searchParams.get('state')?.trim() ?? ''
  if (!code || code.length > 512)
    return jsonError(400, 'invalid_request_error', 'Missing or invalid OAuth "code" parameter.', clearHdr)
  if (!rawState)
    return jsonError(400, 'invalid_request_error', 'Missing OAuth "state" parameter.', clearHdr)

  const nowMs = options.nowMs ?? Date.now
  const signingSecret = env.PULLD_TENANT_SIGNING_SECRET!.trim()
  const verifiedState = await verifyOAuthState(rawState, signingSecret, nowMs)
  if (verifiedState._tag === 'Err')
    return jsonError(400, 'invalid_request_error', verifiedState.error.message, clearHdr)

  const cookieNonce = readCookieValue(request.headers.get('cookie'), OAUTH_NONCE_COOKIE_NAME)
  if (!cookieNonce || !constantTimeStringEqual(cookieNonce.toLowerCase(), verifiedState.value.cookieNonce))
    return jsonError(403, 'authorization_error', 'OAuth login session cookie is missing or mismatched. Start "pulld login" again.', clearHdr)

  const fetchImpl = options.fetch ?? globalThis.fetch
  let tokenRes: Response
  try {
    tokenRes = await fetchImpl(env.PULLD_GITHUB_OAUTH_TOKEN_URL?.trim() || DEFAULT_GITHUB_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'accept': 'application/json', 'content-type': 'application/json', 'user-agent': 'pulld-relay' },
      body: JSON.stringify({
        client_id: env.PULLD_GITHUB_OAUTH_CLIENT_ID!.trim(),
        client_secret: env.PULLD_GITHUB_OAUTH_CLIENT_SECRET!.trim(),
        code,
        redirect_uri: `${url.origin}/auth/github/callback`,
      }),
    })
  }
  catch {
    return jsonError(502, 'upstream_error', 'Failed to reach GitHub OAuth token endpoint.', clearHdr)
  }
  if (!tokenRes.ok)
    return jsonError(502, 'upstream_error', `GitHub OAuth token exchange failed with HTTP ${tokenRes.status}.`, clearHdr)

  const tokenBody = await tokenRes.json().catch(() => null)
  const accessToken = isPlainObject(tokenBody) && typeof tokenBody.access_token === 'string' ? tokenBody.access_token.trim() : ''
  if (!accessToken)
    return jsonError(401, 'authentication_error', 'GitHub OAuth code exchange did not return an access token.', clearHdr)

  const githubApiBase = (env.PULLD_GITHUB_API_URL?.trim() || DEFAULT_GITHUB_API_URL).replace(/\/+$/, '')
  let userRes: Response
  try {
    userRes = await fetchImpl(`${githubApiBase}/user`, {
      method: 'GET',
      headers: { 'accept': 'application/vnd.github+json', 'authorization': `Bearer ${accessToken}`, 'user-agent': 'pulld-relay' },
    })
  }
  catch {
    return jsonError(502, 'upstream_error', 'Failed to fetch GitHub user profile.', clearHdr)
  }
  if (!userRes.ok)
    return jsonError(502, 'upstream_error', `GitHub user lookup failed with HTTP ${userRes.status}.`, clearHdr)

  const userBody = await userRes.json().catch(() => null)
  const rawId = isPlainObject(userBody) ? userBody.id : undefined
  const rawLogin = isPlainObject(userBody) && typeof userBody.login === 'string' ? userBody.login.trim() : ''
  const ownerId = typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0 ? String(rawId) : null
  if (!ownerId || !LOGIN_RE.test(rawLogin))
    return jsonError(502, 'upstream_error', 'GitHub user profile is missing a valid numeric id or login.', clearHdr)

  const allowedOwners = parseAllowedOAuthOwners(env)
  if (allowedOwners !== null && !allowedOwners.has(rawLogin.toLowerCase()) && !allowedOwners.has(ownerId.toLowerCase()))
    return jsonError(403, 'authorization_error', `GitHub account "@${rawLogin}" is not authorized for this relay.`, clearHdr)

  const nowSec = Math.floor(nowMs() / 1000)
  const daemonToken = await signTenantDaemonToken(
    { ownerId, ownerLogin: rawLogin.toLowerCase(), pool: verifiedState.value.pool, iat: nowSec, exp: nowSec + OAUTH_DAEMON_TOKEN_TTL_SECONDS, jti: crypto.randomUUID() },
    signingSecret,
  )

  return new Response(
    renderLocalCallbackConfirmHtml({ port: verifiedState.value.port, token: daemonToken, state: verifiedState.value.clientState, login: rawLogin, ownerId, pool: verifiedState.value.pool }),
    {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-frame-options': 'DENY',
        'x-content-type-options': 'nosniff',
        'set-cookie': clearCookie,
        'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; form-action http://127.0.0.1:${verifiedState.value.port}`,
      },
    },
  )
}
