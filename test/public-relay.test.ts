import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  handleGitHubOAuthCallback,
  handleGitHubOAuthStart,
  OAUTH_DAEMON_TOKEN_TTL_SECONDS,
  OAUTH_NONCE_COOKIE_NAME,
  signOAuthState,
} from '../relay/src/oauth.ts'
import { signTenantDaemonToken, verifyTenantDaemonToken } from '../relay/src/oidc.ts'
import {
  DEFAULT_PUBLIC_RELAY_URL,
  formatPulldLoginTextOutput,
  runPulldLogin,
  upsertDaemonEnvFile,
} from '../src/public-relay.ts'

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    ctx: unknown
    env: unknown
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx
      this.env = env
    }
  },
}))

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pulld-public-relay-test-'))
  tempDirs.push(dir)
  return dir
}

function extractHiddenInput(html: string, name: string): string | null {
  const re = new RegExp(`<input[^>]+name="${name}"[^>]+value="([^"]*)"`, 'i')
  const match = re.exec(html)
  if (!match?.[1])
    return null
  return match[1]
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, '\'')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function extractNonceCookiePair(setCookieHeader: string | null): string | null {
  if (!setCookieHeader)
    return null
  const match = new RegExp(`(?:^|,\\s*)${OAUTH_NONCE_COOKIE_NAME}=([^;]+)`).exec(setCookieHeader)
  return match?.[1] ? `${OAUTH_NONCE_COOKIE_NAME}=${match[1]}` : null
}

function createSqlStorageAdapter(db: DatabaseSync) {
  return {
    exec(query: string, ...bindings: unknown[]) {
      const normalized = bindings.map(arg => arg instanceof ArrayBuffer ? new Uint8Array(arg) : arg)
      const stmt = db.prepare(query)
      const rows = stmt.all(...(normalized as never[])).map((row) => {
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(row as Record<string, unknown>))
          out[k] = v instanceof Uint8Array ? v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) : v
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

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('public relay GitHub OAuth endpoints and pulld login flow', () => {
  const SIGNING_SECRET = 'test-multi-tenant-signing-secret-0123456789'
  const BASE_ENV = {
    PULLD_RELAY_MODE: 'multi_tenant',
    PULLD_TENANT_SIGNING_SECRET: SIGNING_SECRET,
    PULLD_GITHUB_OAUTH_CLIENT_ID: 'Iv1.testclientid',
    PULLD_GITHUB_OAUTH_CLIENT_SECRET: 'test-oauth-client-secret',
    PULLD_GITHUB_OAUTH_AUTHORIZE_URL: 'https://github.example/login/oauth/authorize',
    PULLD_GITHUB_OAUTH_TOKEN_URL: 'https://github.example/login/oauth/access_token',
    PULLD_GITHUB_API_URL: 'https://api.github.example',
  }

  function makeGitHubMockFetch(user: { id: number, login: string }): typeof globalThis.fetch {
    return async (input, init) => {
      const target = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (target === BASE_ENV.PULLD_GITHUB_OAUTH_TOKEN_URL) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        expect(body.code).toBe('gh-oauth-code-999')
        expect(body.client_id).toBe(BASE_ENV.PULLD_GITHUB_OAUTH_CLIENT_ID)
        return new Response(JSON.stringify({ access_token: 'gho_ephemeral_discard_me' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (target === `${BASE_ENV.PULLD_GITHUB_API_URL}/user`) {
        const headers = new Headers(init?.headers)
        expect(headers.get('authorization')).toBe('Bearer gho_ephemeral_discard_me')
        return new Response(JSON.stringify(user), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error(`Unexpected fetch URL: ${target}`)
    }
  }

  it('returns 404 for OAuth routes unless multi_tenant + OAuth env vars are all configured', async () => {
    const req = new Request('https://relay.pulld.dev/auth/github/start?port=45123&state=0123456789abcdef')
    expect((await handleGitHubOAuthStart(req, {})).status).toBe(404)
    expect((await handleGitHubOAuthStart(req, { ...BASE_ENV, PULLD_RELAY_MODE: 'single_tenant' })).status).toBe(404)
    expect((await handleGitHubOAuthStart(req, { ...BASE_ENV, PULLD_GITHUB_OAUTH_CLIENT_SECRET: '' })).status).toBe(404)

    const cbReq = new Request('https://relay.pulld.dev/auth/github/callback?code=abc&state=xyz')
    expect((await handleGitHubOAuthCallback(cbReq, {})).status).toBe(404)
  })

  it('runs the full relay start -> CSRF cookie -> explicit confirm POST -> pulld login 0o600 flow with bounded exp and zero secret output', async () => {
    const dir = await makeTempDir()
    const daemonEnvPath = join(dir, 'config', 'daemon.env')
    const e2eeKeyPath = join(dir, 'config', 'e2ee.key')
    const openedUrls: string[] = []
    const logs: string[] = []
    let capturedDaemonToken = ''

    const mockFetch = makeGitHubMockFetch({ id: 532636, login: 'harlan-zw' })

    const loginRes = await runPulldLogin({
      noOpen: false,
      timeoutSec: 15,
      daemonEnvPath,
      e2eeKeyPath,
      pool: 'reviewers',
      openUrl: (url) => {
        openedUrls.push(url)
      },
      onLog: (line) => {
        logs.push(line)
      },
      onReady: async ({ startUrl, callbackUrl, port, state }) => {
        expect(startUrl.startsWith(`${DEFAULT_PUBLIC_RELAY_URL}/auth/github/start?`)).toBe(true)

        // 1. Relay /auth/github/start validates params, sets HttpOnly CSRF cookie, and redirects with scope=read:user ONLY.
        const startResponse = await handleGitHubOAuthStart(new Request(startUrl), BASE_ENV)
        expect(startResponse.status).toBe(302)
        const setCookie = startResponse.headers.get('set-cookie') ?? ''
        expect(setCookie).toContain(`${OAUTH_NONCE_COOKIE_NAME}=`)
        expect(setCookie).toContain('HttpOnly')
        expect(setCookie).toContain('SameSite=Lax')
        expect(setCookie).toContain('Path=/auth/github/callback')
        expect(setCookie).toContain('Max-Age=600')
        expect(setCookie).toContain('Secure')

        const cookieHeader = extractNonceCookiePair(setCookie)
        expect(cookieHeader).not.toBeNull()

        const location = startResponse.headers.get('location') ?? ''
        const authUrl = new URL(location)
        expect(authUrl.origin).toBe('https://github.example')
        expect(authUrl.searchParams.get('scope')).toBe('read:user')
        expect(authUrl.searchParams.get('redirect_uri')).toBe(`${DEFAULT_PUBLIC_RELAY_URL}/auth/github/callback`)
        const signedState = authUrl.searchParams.get('state') ?? ''
        expect(signedState.startsWith('pos1.')).toBe(true)

        const cbUrl = `${DEFAULT_PUBLIC_RELAY_URL}/auth/github/callback?code=gh-oauth-code-999&state=${encodeURIComponent(signedState)}`

        // 2a. Missing or mismatched CSRF cookie MUST return 403 and clear cookie.
        const missingCookieRes = await handleGitHubOAuthCallback(new Request(cbUrl), BASE_ENV, { fetch: mockFetch })
        expect(missingCookieRes.status).toBe(403)
        expect(missingCookieRes.headers.get('set-cookie')).toContain('Max-Age=0')

        const wrongCookieRes = await handleGitHubOAuthCallback(
          new Request(cbUrl, { headers: { cookie: `${OAUTH_NONCE_COOKIE_NAME}=${'0'.repeat(32)}` } }),
          BASE_ENV,
          { fetch: mockFetch },
        )
        expect(wrongCookieRes.status).toBe(403)

        // 2b. Valid CSRF cookie exchanges code, discards GitHub token, mints bounded-exp tenant token,
        //     clears cookie, and renders an EXPLICIT confirmation submit button (zero auto-submit script!).
        const cbResponse = await handleGitHubOAuthCallback(
          new Request(cbUrl, { headers: { cookie: cookieHeader! } }),
          BASE_ENV,
          { fetch: mockFetch },
        )
        expect(cbResponse.status).toBe(200)
        expect(cbResponse.headers.get('x-frame-options')).toBe('DENY')
        expect(cbResponse.headers.get('cache-control')).toBe('no-store')
        expect(cbResponse.headers.get('set-cookie')).toContain('Max-Age=0')
        const csp = cbResponse.headers.get('content-security-policy') ?? ''
        expect(csp).toContain(`form-action http://127.0.0.1:${port}`)
        expect(csp).not.toContain('script-src')

        const html = await cbResponse.text()
        expect(html).not.toContain('gho_ephemeral_discard_me')
        expect(html).not.toContain('<script')
        expect(html).not.toContain('.submit(')
        expect(html).toContain(`action="http://127.0.0.1:${port}/callback"`)
        expect(html).toContain(`Authorize local daemon on 127.0.0.1:${port}`)

        const mintedToken = extractHiddenInput(html, 'token') ?? ''
        const returnedState = extractHiddenInput(html, 'state') ?? ''
        const login = extractHiddenInput(html, 'login') ?? ''
        const ownerId = extractHiddenInput(html, 'ownerId') ?? ''
        const pool = extractHiddenInput(html, 'pool') ?? ''
        capturedDaemonToken = mintedToken

        expect(returnedState).toBe(state)
        expect(login).toBe('harlan-zw')
        expect(ownerId).toBe('532636')
        expect(pool).toBe('reviewers')

        // Verify the minted token validates under the exact existing multi-tenant verifier AND has bounded 90-day exp!
        const verified = await verifyTenantDaemonToken(mintedToken, SIGNING_SECRET)
        expect(verified._tag).toBe('Ok')
        if (verified._tag === 'Ok') {
          expect(verified.value.ownerId).toBe('532636')
          expect(verified.value.ownerLogin).toBe('harlan-zw')
          expect(verified.value.pool).toBe('reviewers')
          expect(verified.value.exp).toBe(verified.value.iat + OAUTH_DAEMON_TOKEN_TTL_SECONDS)
        }

        // Verify GET /callback is rejected (tokens must never pass in URL query strings).
        const getAttempt = await fetch(`${callbackUrl}?token=${encodeURIComponent(mintedToken)}&state=${state}`)
        expect(getAttempt.status).toBe(405)

        // Verify malformed request URL returns HTTP 400 cleanly without crashing the callback server.
        const malformedStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
          const req = httpRequest(
            {
              host: '127.0.0.1',
              port,
              method: 'GET',
              path: 'http://[invalid',
            },
            (res) => {
              res.resume()
              resolveStatus(res.statusCode ?? 0)
            },
          )
          req.on('error', rejectStatus)
          req.end()
        })
        expect(malformedStatus).toBe(400)

        // Verify mismatched CSRF state is rejected with 403 and server keeps waiting for valid callback.
        const badStateRes = await fetch(callbackUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: mintedToken, state: '0'.repeat(64), login, ownerId, pool }),
        })
        expect(badStateRes.status).toBe(403)

        // 3. User clicks explicit confirm button -> submits POST form to local CLI callback server.
        const postRes = await fetch(callbackUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: mintedToken, state: returnedState, login, ownerId, pool }),
        })
        expect(postRes.status).toBe(200)
        const postHtml = await postRes.text()
        expect(postHtml).toContain('@harlan-zw')
        expect(postHtml).not.toContain(mintedToken)
      },
    })

    expect(loginRes._tag).toBe('Ok')
    if (loginRes._tag !== 'Ok')
      return

    expect(openedUrls.length).toBe(1)
    expect(loginRes.value.relayUrl).toBe(DEFAULT_PUBLIC_RELAY_URL)
    expect(loginRes.value.pool).toBe('reviewers')
    expect(loginRes.value.login).toBe('harlan-zw')
    expect(loginRes.value.ownerId).toBe('532636')
    expect(loginRes.value.publicKey.startsWith('pulld_pk_v1.')).toBe(true)
    expect(loginRes.value.keyCreated).toBe(true)

    // Verify 0o600 permissions and persisted values on daemon.env and e2ee.key.
    const envStat = await stat(daemonEnvPath)
    const keyStat = await stat(e2eeKeyPath)
    expect(envStat.mode & 0o777).toBe(0o600)
    expect(keyStat.mode & 0o777).toBe(0o600)

    const envContent = await readFile(daemonEnvPath, 'utf8')
    expect(envContent).toContain(`PULLD_RELAY_URL=${DEFAULT_PUBLIC_RELAY_URL}`)
    expect(envContent).toContain(`PULLD_DAEMON_TOKEN=${capturedDaemonToken}`)
    expect(envContent).toContain('PULLD_POOL=reviewers')

    // Re-running login with default pool must overwrite stale PULLD_POOL=reviewers with PULLD_POOL=default.
    const defaultPoolRes = await runPulldLogin({
      noOpen: true,
      timeoutSec: 15,
      daemonEnvPath,
      e2eeKeyPath,
      onReady: async ({ callbackUrl, state }) => {
        const res = await fetch(callbackUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: capturedDaemonToken, state, login: 'harlan-zw', ownerId: '532636', pool: 'default' }),
        })
        expect(res.status).toBe(200)
      },
    })
    expect(defaultPoolRes._tag).toBe('Ok')
    if (defaultPoolRes._tag === 'Ok')
      expect(formatPulldLoginTextOutput(defaultPoolRes.value)).toContain('npx pulldemon onboard harlan-zw/REPO --review-only --dir . --dry-run')
    const updatedEnvContent = await readFile(daemonEnvPath, 'utf8')
    expect(updatedEnvContent).toContain('PULLD_POOL=default')
    expect(updatedEnvContent).not.toContain('PULLD_POOL=reviewers')

    const keyJson = JSON.parse(await readFile(e2eeKeyPath, 'utf8')) as { publicKey: string, privateKey: string }
    expect(keyJson.publicKey).toBe(loginRes.value.publicKey)

    // Confirm ZERO secret output in JSON result, formatted CLI text, or logs!
    const jsonOutput = JSON.stringify(loginRes.value)
    const textOutput = formatPulldLoginTextOutput(loginRes.value)
    expect(textOutput).not.toContain('--review-only')
    const allLogs = logs.join('\n')
    for (const surface of [jsonOutput, textOutput, allLogs]) {
      expect(surface).not.toContain(capturedDaemonToken)
      expect(surface).not.toContain(keyJson.privateKey)
      expect(surface).not.toContain('pulld_sk_v1.')
    }
    expect(textOutput).toContain(`PULLD_PUBLIC_KEY=${loginRes.value.publicKey}`)
  })

  it('enforces PULLD_OIDC_ALLOWED_OWNERS before minting a tenant token in /auth/github/callback', async () => {
    const envWithAllowlist = {
      ...BASE_ENV,
      PULLD_OIDC_ALLOWED_OWNERS: 'harlan-zw, 999888',
    }

    const startRes = await handleGitHubOAuthStart(
      new Request('https://relay.pulld.dev/auth/github/start?port=45123&state=0123456789abcdef'),
      envWithAllowlist,
    )
    expect(startRes.status).toBe(302)
    const cookieHeader = extractNonceCookiePair(startRes.headers.get('set-cookie'))!
    const signedState = new URL(startRes.headers.get('location')!).searchParams.get('state')!
    const cbUrl = `https://relay.pulld.dev/auth/github/callback?code=gh-oauth-code-999&state=${encodeURIComponent(signedState)}`

    // Non-allowlisted user is rejected with 403 BEFORE minting any token.
    const denied = await handleGitHubOAuthCallback(
      new Request(cbUrl, { headers: { cookie: cookieHeader } }),
      envWithAllowlist,
      { fetch: makeGitHubMockFetch({ id: 12345, login: 'stranger-user' }) },
    )
    expect(denied.status).toBe(403)
    expect(denied.headers.get('set-cookie')).toContain('Max-Age=0')
    expect(await denied.text()).not.toContain('pt1.')

    // Allowlisted login (case-insensitive) succeeds.
    const allowedByLogin = await handleGitHubOAuthCallback(
      new Request(cbUrl, { headers: { cookie: cookieHeader } }),
      envWithAllowlist,
      { fetch: makeGitHubMockFetch({ id: 532636, login: 'Harlan-ZW' }) },
    )
    expect(allowedByLogin.status).toBe(200)

    // Allowlisted numeric ownerId succeeds.
    const allowedById = await handleGitHubOAuthCallback(
      new Request(cbUrl, { headers: { cookie: cookieHeader } }),
      envWithAllowlist,
      { fetch: makeGitHubMockFetch({ id: 999888, login: 'renamed-account' }) },
    )
    expect(allowedById.status).toBe(200)

    // When PULLD_OIDC_ALLOWED_OWNERS is unset, PULLD_OIDC_ALLOWED_REPOS still restricts OAuth callback minting.
    const envWithRepoAllowlist = { ...BASE_ENV, PULLD_OIDC_ALLOWED_REPOS: 'Acme-Org/app, harlan-zw/pulld' }
    const repoDenied = await handleGitHubOAuthCallback(
      new Request(cbUrl, { headers: { cookie: cookieHeader } }),
      envWithRepoAllowlist,
      { fetch: makeGitHubMockFetch({ id: 77777, login: 'unlisted-user' }) },
    )
    expect(repoDenied.status).toBe(403)
    expect(repoDenied.headers.get('set-cookie')).toContain('Max-Age=0')

    const repoAllowed = await handleGitHubOAuthCallback(
      new Request(cbUrl, { headers: { cookie: cookieHeader } }),
      envWithRepoAllowlist,
      { fetch: makeGitHubMockFetch({ id: 88888, login: 'acme-org' }) },
    )
    expect(repoAllowed.status).toBe(200)
  })

  it('rejects forged, tampered, and expired relay OAuth state tokens and invalid start params', async () => {
    const badPort = await handleGitHubOAuthStart(
      new Request('https://relay.pulld.dev/auth/github/start?port=80&state=0123456789abcdef'),
      BASE_ENV,
    )
    expect(badPort.status).toBe(400)

    const badStateParam = await handleGitHubOAuthStart(
      new Request('https://relay.pulld.dev/auth/github/start?port=45000&state=not-hex'),
      BASE_ENV,
    )
    expect(badStateParam.status).toBe(400)

    // Forged state signed with wrong secret.
    const nowSec = Math.floor(Date.now() / 1000)
    const forgedState = await signOAuthState(
      { port: 45000, clientState: '0123456789abcdef', pool: 'default', cookieNonce: 'a'.repeat(32), iat: nowSec, exp: nowSec + 600 },
      'wrong-signing-secret',
    )
    const forgedRes = await handleGitHubOAuthCallback(
      new Request(`https://relay.pulld.dev/auth/github/callback?code=abc&state=${encodeURIComponent(forgedState)}`),
      BASE_ENV,
    )
    expect(forgedRes.status).toBe(400)

    // Expired state.
    const expiredState = await signOAuthState(
      { port: 45000, clientState: '0123456789abcdef', pool: 'default', cookieNonce: 'a'.repeat(32), iat: nowSec - 1200, exp: nowSec - 600 },
      SIGNING_SECRET,
    )
    const expiredRes = await handleGitHubOAuthCallback(
      new Request(`https://relay.pulld.dev/auth/github/callback?code=abc&state=${encodeURIComponent(expiredState)}`),
      BASE_ENV,
    )
    expect(expiredRes.status).toBe(400)
  })

  it('prevents multi-tenant operator fallback spoofing via unverified spec.repo.owner and enforces TenantToken repo ownership', async () => {
    const relayModulePath: string = '../relay/src/index.ts'
    const relayMod = await import(relayModulePath) as {
      BridgeRelay: new (ctx: unknown, env: unknown) => {
        fetch: (request: Request) => Promise<Response>
        canUseOperatorFallback: (verifiedOwner: { ownerId: string | null, ownerLogin: string | null }) => Promise<boolean>
      }
    }

    const db = new DatabaseSync(':memory:')
    const ctx = {
      storage: {
        sql: createSqlStorageAdapter(db),
        setAlarm: vi.fn(async () => {}),
      },
      blockConcurrencyWhile: async (fn: () => Promise<void> | void) => {
        await fn()
      },
      getWebSockets: () => [],
      acceptWebSocket: vi.fn(),
      waitUntil: vi.fn(),
    }
    const env = {
      ...BASE_ENV,
      PULLD_FALLBACK_API_KEY: 'sk-fallback-test',
      PULLD_FALLBACK_ALLOWED_OWNERS: 'harlan-zw,532636',
      PULLD_FALLBACK_BUDGET_PER_HOUR: '5',
    }
    const relay = new relayMod.BridgeRelay(ctx, env)
    // Trigger lazy SQLite schema initialization via /health before exercising fallback quota checks.
    expect((await relay.fetch(new Request('https://relay.pulld.dev/health'))).status).toBe(200)

    // Non-allowlisted tenant cannot use operator fallback even if they try to submit a spec claiming repo.owner="harlan-zw".
    expect(await relay.canUseOperatorFallback({ ownerId: '999999', ownerLogin: 'attacker' })).toBe(false)
    expect(await relay.canUseOperatorFallback({ ownerId: null, ownerLogin: null })).toBe(false)

    // Verified allowlisted owner succeeds within budget.
    expect(await relay.canUseOperatorFallback({ ownerId: '532636', ownerLogin: 'harlan-zw' })).toBe(true)

    // TenantToken cannot submit a job in multi-tenant mode (403) nor spoof another owner's repo.
    const nowSec = Math.floor(Date.now() / 1000)
    const attackerToken = await signTenantDaemonToken(
      { ownerId: '999999', ownerLogin: 'attacker', pool: 'default', iat: nowSec, exp: nowSec + 3600 },
      SIGNING_SECRET,
    )
    const spoofedRes = await relay.fetch(new Request('https://relay.pulld.dev/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${attackerToken}`,
        'content-type': 'application/json',
        'x-pulld-internal-tenant-owner': '999999',
        'x-pulld-internal-tenant-pool': 'default',
      },
      body: JSON.stringify({
        id: 'job_spoof_1',
        repo: { owner: 'harlan-zw', name: 'pulld', headSha: 'a'.repeat(40), prNumber: 1 },
        trigger: 'pr_review',
        trustTier: 'untrusted',
        prompt: 'Review PR.',
        backend: 'auto',
        allowedOutputs: ['post_review'],
        limits: { timeoutSec: 120 },
      }),
    }))
    expect(spoofedRes.status).toBe(403)
  })

  it('deduplicates trailing duplicate managed keys in upsertDaemonEnvFile', async () => {
    const dir = await makeTempDir()
    const envPath = join(dir, 'daemon.env')
    await writeFile(
      envPath,
      [
        'UNRELATED_KEY=keep-me',
        'PULLD_POOL=old-first',
        'PULLD_RELAY_URL=https://old.example',
        'PULLD_POOL=old-duplicate',
        'export PULLD_POOL=old-export-duplicate',
      ].join('\n'),
      { mode: 0o600 },
    )

    const res = await upsertDaemonEnvFile(envPath, {
      PULLD_RELAY_URL: 'https://relay.pulld.dev',
      PULLD_POOL: 'default',
    })
    expect(res._tag).toBe('Ok')

    const lines = (await readFile(envPath, 'utf8')).trim().split('\n')
    expect(lines).toEqual([
      'UNRELATED_KEY=keep-me',
      'PULLD_POOL=default',
      'PULLD_RELAY_URL=https://relay.pulld.dev',
    ])
  })

  it('routes /auth/github/start and /auth/github/callback through the relay Worker fetch handler', async () => {
    const relayModulePath: string = '../relay/src/index.ts'
    const relayMod = await import(relayModulePath) as { default: { fetch: (req: Request, env: unknown) => Promise<Response> } }
    const relayWorker = relayMod.default
    const fakeEnv = {
      BRIDGE_RELAY: {
        getByName: () => {
          throw new Error('OAuth routes must not hit Durable Objects.')
        },
      },
      ...BASE_ENV,
    }

    // Disabled when multi_tenant or OAuth secrets are absent -> 404 without touching DO.
    const disabledRes = await relayWorker.fetch(
      new Request('https://relay.pulld.dev/auth/github/start?port=45123&state=0123456789abcdef'),
      { BRIDGE_RELAY: fakeEnv.BRIDGE_RELAY },
    )
    expect(disabledRes.status).toBe(404)

    // Enabled -> redirects 302 with signed state, HttpOnly CSRF cookie, and scope=read:user.
    const enabledRes = await relayWorker.fetch(
      new Request('https://relay.pulld.dev/auth/github/start?port=45123&state=0123456789abcdef'),
      fakeEnv,
    )
    expect(enabledRes.status).toBe(302)
    expect(enabledRes.headers.get('set-cookie')).toContain(`${OAUTH_NONCE_COOKIE_NAME}=`)
    const loc = new URL(enabledRes.headers.get('location') ?? '')
    expect(loc.searchParams.get('scope')).toBe('read:user')
    expect(loc.searchParams.get('state')?.startsWith('pos1.')).toBe(true)
  })
})
