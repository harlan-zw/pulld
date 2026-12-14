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
const PORT_PATTERN = /^\d{4,5}$/
const CLIENT_STATE_PATTERN = /^[0-9a-f]{16,128}$/i
const COOKIE_NONCE_PATTERN = /^[0-9a-f]{32}$/i
const POOL_PATTERN = /^[\w.-]{1,64}$/
const GITHUB_LOGIN_PATTERN = /^[a-z0-9][a-z0-9-]{0,38}$/i

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })

export interface GitHubOAuthEnv {
  PULLD_RELAY_MODE?: string
  PULLD_TENANT_SIGNING_SECRET?: string
  PULLD_OIDC_ALLOWED_OWNERS?: string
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
  let binary = ''
  for (let i = 0; i < bytes.length; i++)
    binary += String.fromCharCode(bytes[i]!)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function decodeBase64Url(segment: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[\w-]+$/.test(segment))
    return null
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/')
  const padLength = (4 - (padded.length % 4)) % 4
  const base64 = `${padded}${'='.repeat(padLength)}`
  try {
    const binary = atob(base64)
    const buffer = new ArrayBuffer(binary.length)
    const bytes = new Uint8Array(buffer)
    for (let i = 0; i < binary.length; i++)
      bytes[i] = binary.charCodeAt(i)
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
  return constantTimeBytesEqual(textEncoder.encode(a), textEncoder.encode(b))
}

function generateRandomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

function buildOAuthNonceCookie(value: string, maxAgeSeconds: number, secure: boolean): string {
  return `${OAUTH_NONCE_COOKIE_NAME}=${value}; HttpOnly; SameSite=Lax; Path=/auth/github/callback; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`
}

function readCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader)
    return null
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=')
    if (eqIdx < 0)
      continue
    const key = part.slice(0, eqIdx).trim()
    if (key === name)
      return part.slice(eqIdx + 1).trim()
  }
  return null
}

function parseAllowedOwnersSet(raw: string | undefined): Set<string> | null {
  const trimmed = raw?.trim()
  if (!trimmed)
    return null
  const set = new Set(
    trimmed
      .split(',')
      .map(entry => entry.trim().toLowerCase())
      .filter(Boolean),
  )
  return set.size > 0 ? set : null
}

async function computeStateHmac(signingInput: string, secret: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, textEncoder.encode(signingInput))
  return new Uint8Array(sig)
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function jsonErrorResponse(status: number, code: string, message: string, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...(extraHeaders ?? {}),
    },
  })
}

export function isGitHubOAuthLoginEnabled(env: GitHubOAuthEnv): boolean {
  return env.PULLD_RELAY_MODE?.trim().toLowerCase() === 'multi_tenant'
    && Boolean(env.PULLD_GITHUB_OAUTH_CLIENT_ID?.trim())
    && Boolean(env.PULLD_GITHUB_OAUTH_CLIENT_SECRET?.trim())
    && Boolean(env.PULLD_TENANT_SIGNING_SECRET?.trim())
}

function parseCallbackPort(raw: string | null): number | null {
  if (raw === null)
    return null
  const trimmed = raw.trim()
  if (!PORT_PATTERN.test(trimmed))
    return null
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 1024 || parsed > 65_535)
    return null
  return parsed
}

function parseClientState(raw: string | null): string | null {
  if (raw === null)
    return null
  const trimmed = raw.trim()
  return CLIENT_STATE_PATTERN.test(trimmed) ? trimmed : null
}

function parseOAuthPool(raw: string | null): string | null {
  if (raw === null)
    return 'default'
  const trimmed = raw.trim()
  if (!trimmed)
    return 'default'
  return POOL_PATTERN.test(trimmed) ? trimmed : null
}

/**
 * Signs a short-lived HMAC-SHA256 OAuth state token binding `port`, `clientState`, `pool`, and `cookieNonce`.
 */
export async function signOAuthState(
  claims: Omit<SignedOAuthStateClaims, 'v'>,
  secret: string,
): Promise<string> {
  if (!secret.trim())
    throw new Error('Tenant signing secret is required.')
  if (!Number.isSafeInteger(claims.port) || claims.port < 1024 || claims.port > 65_535)
    throw new Error('OAuth callback port must be an integer between 1024 and 65535.')
  if (!CLIENT_STATE_PATTERN.test(claims.clientState))
    throw new Error('OAuth clientState must be 16..128 hex characters.')
  if (!POOL_PATTERN.test(claims.pool))
    throw new Error('OAuth pool name is invalid.')
  if (!COOKIE_NONCE_PATTERN.test(claims.cookieNonce))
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
  const payloadSeg = encodeBase64Url(textEncoder.encode(JSON.stringify(normalized)))
  const signingInput = `${OAUTH_STATE_PREFIX}.${payloadSeg}`
  const mac = await computeStateHmac(signingInput, secret)
  return `${signingInput}.${encodeBase64Url(mac)}`
}

/**
 * Verifies an HMAC-SHA256 signed OAuth state token and enforces its short-lived expiry.
 */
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

  const expectedMac = await computeStateHmac(`${parts[0]}.${parts[1]}`, secret)
  if (!constantTimeBytesEqual(expectedMac, sigBytes))
    return err({ _tag: 'InvalidState', message: 'OAuth state signature verification failed.' })

  const payloadBytes = decodeBase64Url(parts[1])
  if (!payloadBytes)
    return err({ _tag: 'InvalidState', message: 'Invalid OAuth state payload encoding.' })

  let payload: unknown
  try {
    payload = JSON.parse(textDecoder.decode(payloadBytes)) as unknown
  }
  catch {
    return err({ _tag: 'InvalidState', message: 'OAuth state payload is not valid JSON.' })
  }
  if (!isPlainObject(payload) || payload.v !== 1)
    return err({ _tag: 'InvalidState', message: 'OAuth state payload version is invalid.' })

  const port = typeof payload.port === 'number' && Number.isSafeInteger(payload.port) && payload.port >= 1024 && payload.port <= 65_535
    ? payload.port
    : null
  const clientState = typeof payload.clientState === 'string' && CLIENT_STATE_PATTERN.test(payload.clientState)
    ? payload.clientState
    : null
  const pool = typeof payload.pool === 'string' && POOL_PATTERN.test(payload.pool)
    ? payload.pool
    : null
  const cookieNonce = typeof payload.cookieNonce === 'string' && COOKIE_NONCE_PATTERN.test(payload.cookieNonce)
    ? payload.cookieNonce.toLowerCase()
    : null
  if (port === null || clientState === null || pool === null || cookieNonce === null)
    return err({ _tag: 'InvalidState', message: 'OAuth state claims are invalid.' })
  if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat) || typeof payload.exp !== 'number' || !Number.isFinite(payload.exp))
    return err({ _tag: 'InvalidState', message: 'OAuth state timestamps are invalid.' })

  const nowSec = Math.floor(nowMs() / 1000)
  if (payload.iat > nowSec + CLOCK_SKEW_SECONDS)
    return err({ _tag: 'InvalidState', message: 'OAuth state issued-at timestamp is in the future.' })
  if (nowSec >= payload.exp)
    return err({ _tag: 'ExpiredState', message: 'OAuth login state has expired. Start "pulld login" again.' })

  return ok({
    v: 1,
    port,
    clientState,
    pool,
    cookieNonce,
    iat: payload.iat,
    exp: payload.exp,
  })
}

function renderLocalCallbackConfirmHtml(options: {
  port: number
  token: string
  state: string
  login: string
  ownerId: string
  pool: string
}): string {
  const action = `http://127.0.0.1:${options.port}/callback`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Authorize Pulld Daemon</title>
<style>
  body { background: #0d1117; color: #e6edf3; font-family: system-ui, -apple-system, sans-serif; display: grid; place-items: center; min-height: 100vh; margin: 0; }
  main { background: #161b22; border: 1px solid #30363d; border-radius: 10px; padding: 24px 28px; max-width: 460px; }
  h1 { font-size: 18px; margin: 0 0 10px; }
  p { font-size: 14px; color: #8b949e; margin: 0 0 14px; line-height: 1.5; }
  dl { display: grid; grid-template-columns: 96px 1fr; gap: 6px 10px; font-size: 13px; margin: 0 0 18px; background: #0d1117; border: 1px solid #30363d; border-radius: 6px; padding: 12px; }
  dt { color: #8b949e; }
  dd { margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  button { width: 100%; background: #238636; color: #ffffff; border: 0; border-radius: 6px; padding: 10px 16px; font-size: 14px; font-weight: 600; cursor: pointer; }
  button:hover { background: #2ea043; }
</style>
</head>
<body>
<main>
  <h1>Confirm local Pulld daemon login</h1>
  <p>Click below to send your signed tenant daemon token to your local Pulld CLI. Close this tab if you did not start <code>pulld login</code>.</p>
  <dl>
    <dt>GitHub user</dt><dd>@${escapeHtml(options.login)}</dd>
    <dt>Pool</dt><dd>${escapeHtml(options.pool)}</dd>
    <dt>Target</dt><dd>127.0.0.1:${options.port}</dd>
  </dl>
  <form id="pulld-login-form" method="POST" action="${escapeHtml(action)}">
    <input type="hidden" name="token" value="${escapeHtml(options.token)}">
    <input type="hidden" name="state" value="${escapeHtml(options.state)}">
    <input type="hidden" name="login" value="${escapeHtml(options.login)}">
    <input type="hidden" name="ownerId" value="${escapeHtml(options.ownerId)}">
    <input type="hidden" name="pool" value="${escapeHtml(options.pool)}">
    <button type="submit">Authorize local daemon on 127.0.0.1:${options.port}</button>
  </form>
</main>
</body>
</html>`
}

/**
 * Handles `GET /auth/github/start` for opt-in multi-tenant GitHub OAuth daemon login.
 */
export async function handleGitHubOAuthStart(
  request: Request,
  env: GitHubOAuthEnv,
  options: GitHubOAuthHandlerOptions = {},
): Promise<Response> {
  if (!isGitHubOAuthLoginEnabled(env))
    return jsonErrorResponse(404, 'not_found', 'Not found.')
  if (request.method !== 'GET')
    return jsonErrorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' })

  const url = new URL(request.url)
  const port = parseCallbackPort(url.searchParams.get('port'))
  if (port === null)
    return jsonErrorResponse(400, 'invalid_request_error', 'Query parameter "port" must be an integer between 1024 and 65535.')

  const clientState = parseClientState(url.searchParams.get('state'))
  if (clientState === null)
    return jsonErrorResponse(400, 'invalid_request_error', 'Query parameter "state" must be 16 to 128 hex characters.')

  const pool = parseOAuthPool(url.searchParams.get('pool'))
  if (pool === null)
    return jsonErrorResponse(400, 'invalid_request_error', 'Query parameter "pool" is invalid.')

  const nowSec = Math.floor((options.nowMs ?? Date.now)() / 1000)
  const cookieNonce = generateRandomHex(16)
  const signedState = await signOAuthState(
    {
      port,
      clientState,
      pool,
      cookieNonce,
      iat: nowSec,
      exp: nowSec + OAUTH_STATE_TTL_SECONDS,
    },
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

/**
 * Handles `GET /auth/github/callback`: verifies signed state and HttpOnly CSRF cookie,
 * exchanges GitHub OAuth code, verifies allowlist when configured, discards the OAuth access token,
 * mints a bounded-expiry tenant daemon token, and renders an explicit user-confirmed POST form.
 */
export async function handleGitHubOAuthCallback(
  request: Request,
  env: GitHubOAuthEnv,
  options: GitHubOAuthHandlerOptions = {},
): Promise<Response> {
  if (!isGitHubOAuthLoginEnabled(env))
    return jsonErrorResponse(404, 'not_found', 'Not found.')
  if (request.method !== 'GET')
    return jsonErrorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' })

  const url = new URL(request.url)
  const clearCookie = buildOAuthNonceCookie('', 0, url.protocol === 'https:')
  const clearCookieHeaders = { 'set-cookie': clearCookie }

  const oauthError = url.searchParams.get('error')?.trim()
  if (oauthError)
    return jsonErrorResponse(400, 'oauth_error', `GitHub authorization was cancelled or denied (${oauthError}).`, clearCookieHeaders)

  const code = url.searchParams.get('code')?.trim() ?? ''
  const rawState = url.searchParams.get('state')?.trim() ?? ''
  if (!code || code.length > 512)
    return jsonErrorResponse(400, 'invalid_request_error', 'Missing or invalid OAuth "code" parameter.', clearCookieHeaders)
  if (!rawState)
    return jsonErrorResponse(400, 'invalid_request_error', 'Missing OAuth "state" parameter.', clearCookieHeaders)

  const nowMs = options.nowMs ?? Date.now
  const signingSecret = env.PULLD_TENANT_SIGNING_SECRET!.trim()
  const verifiedState = await verifyOAuthState(rawState, signingSecret, nowMs)
  if (verifiedState._tag === 'Err')
    return jsonErrorResponse(400, 'invalid_request_error', verifiedState.error.message, clearCookieHeaders)

  const cookieNonce = readCookieValue(request.headers.get('cookie'), OAUTH_NONCE_COOKIE_NAME)
  if (!cookieNonce || !constantTimeStringEqual(cookieNonce.toLowerCase(), verifiedState.value.cookieNonce)) {
    return jsonErrorResponse(
      403,
      'authorization_error',
      'OAuth login session cookie is missing or mismatched. Start "pulld login" again.',
      clearCookieHeaders,
    )
  }

  const fetchImpl = options.fetch ?? globalThis.fetch
  const tokenUrl = env.PULLD_GITHUB_OAUTH_TOKEN_URL?.trim() || DEFAULT_GITHUB_OAUTH_TOKEN_URL
  const redirectUri = `${url.origin}/auth/github/callback`

  let tokenResponse: Response
  try {
    tokenResponse = await fetchImpl(tokenUrl, {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'content-type': 'application/json',
        'user-agent': 'pulld-relay',
      },
      body: JSON.stringify({
        client_id: env.PULLD_GITHUB_OAUTH_CLIENT_ID!.trim(),
        client_secret: env.PULLD_GITHUB_OAUTH_CLIENT_SECRET!.trim(),
        code,
        redirect_uri: redirectUri,
      }),
    })
  }
  catch {
    return jsonErrorResponse(502, 'upstream_error', 'Failed to reach GitHub OAuth token endpoint.', clearCookieHeaders)
  }

  if (!tokenResponse.ok)
    return jsonErrorResponse(502, 'upstream_error', `GitHub OAuth token exchange failed with HTTP ${tokenResponse.status}.`, clearCookieHeaders)

  let tokenBody: unknown
  try {
    tokenBody = await tokenResponse.json()
  }
  catch {
    return jsonErrorResponse(502, 'upstream_error', 'GitHub OAuth token endpoint returned invalid JSON.', clearCookieHeaders)
  }
  const accessToken = isPlainObject(tokenBody) && typeof tokenBody.access_token === 'string'
    ? tokenBody.access_token.trim()
    : ''
  if (!accessToken)
    return jsonErrorResponse(401, 'authentication_error', 'GitHub OAuth code exchange did not return an access token.', clearCookieHeaders)

  const githubApiBase = (env.PULLD_GITHUB_API_URL?.trim() || DEFAULT_GITHUB_API_URL).replace(/\/+$/, '')
  let userResponse: Response
  try {
    userResponse = await fetchImpl(`${githubApiBase}/user`, {
      method: 'GET',
      headers: {
        'accept': 'application/vnd.github+json',
        'authorization': `Bearer ${accessToken}`,
        'user-agent': 'pulld-relay',
      },
    })
  }
  catch {
    return jsonErrorResponse(502, 'upstream_error', 'Failed to fetch GitHub user profile.', clearCookieHeaders)
  }

  if (!userResponse.ok)
    return jsonErrorResponse(502, 'upstream_error', `GitHub user lookup failed with HTTP ${userResponse.status}.`, clearCookieHeaders)

  let userBody: unknown
  try {
    userBody = await userResponse.json()
  }
  catch {
    return jsonErrorResponse(502, 'upstream_error', 'GitHub user endpoint returned invalid JSON.', clearCookieHeaders)
  }

  const rawId = isPlainObject(userBody) ? userBody.id : undefined
  const rawLogin = isPlainObject(userBody) && typeof userBody.login === 'string' ? userBody.login.trim() : ''
  const ownerId = typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0
    ? String(rawId)
    : null
  if (!ownerId || !GITHUB_LOGIN_PATTERN.test(rawLogin))
    return jsonErrorResponse(502, 'upstream_error', 'GitHub user profile is missing a valid numeric id or login.', clearCookieHeaders)

  const allowedOwners = parseAllowedOwnersSet(env.PULLD_OIDC_ALLOWED_OWNERS)
  if (allowedOwners !== null && !allowedOwners.has(rawLogin.toLowerCase()) && !allowedOwners.has(ownerId.toLowerCase())) {
    return jsonErrorResponse(
      403,
      'authorization_error',
      `GitHub account "@${rawLogin}" is not in PULLD_OIDC_ALLOWED_OWNERS for this relay.`,
      clearCookieHeaders,
    )
  }

  const nowSec = Math.floor(nowMs() / 1000)
  const daemonToken = await signTenantDaemonToken(
    {
      ownerId,
      ownerLogin: rawLogin.toLowerCase(),
      pool: verifiedState.value.pool,
      iat: nowSec,
      exp: nowSec + OAUTH_DAEMON_TOKEN_TTL_SECONDS,
      jti: crypto.randomUUID(),
    },
    signingSecret,
  )

  const html = renderLocalCallbackConfirmHtml({
    port: verifiedState.value.port,
    token: daemonToken,
    state: verifiedState.value.clientState,
    login: rawLogin,
    ownerId,
    pool: verifiedState.value.pool,
  })

  return new Response(html, {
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
  })
}
