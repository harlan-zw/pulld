import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleGitHubOAuthCallback, handleGitHubOAuthStart, signOAuthState } from '../relay/src/oauth.ts'
import { verifyTenantDaemonToken } from '../relay/src/oidc.ts'
import {
  DEFAULT_PUBLIC_RELAY_URL,
  formatPulldLoginTextOutput,
  runPulldLogin,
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

  it('returns 404 for OAuth routes unless multi_tenant + OAuth env vars are all configured', async () => {
    const req = new Request('https://relay.pulld.dev/auth/github/start?port=45123&state=0123456789abcdef')
    expect((await handleGitHubOAuthStart(req, {})).status).toBe(404)
    expect((await handleGitHubOAuthStart(req, { ...BASE_ENV, PULLD_RELAY_MODE: 'single_tenant' })).status).toBe(404)
    expect((await handleGitHubOAuthStart(req, { ...BASE_ENV, PULLD_GITHUB_OAUTH_CLIENT_SECRET: '' })).status).toBe(404)

    const cbReq = new Request('https://relay.pulld.dev/auth/github/callback?code=abc&state=xyz')
    expect((await handleGitHubOAuthCallback(cbReq, {})).status).toBe(404)
  })

  it('runs the full relay start -> signed state -> callback POST -> pulld login 0o600 persistence flow with zero secret output', async () => {
    const dir = await makeTempDir()
    const daemonEnvPath = join(dir, 'config', 'daemon.env')
    const e2eeKeyPath = join(dir, 'config', 'e2ee.key')
    const openedUrls: string[] = []
    const logs: string[] = []
    let capturedDaemonToken = ''

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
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
        return new Response(JSON.stringify({ id: 532636, login: 'harlan-zw' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error(`Unexpected fetch URL: ${target}`)
    }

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

        // 1. Relay /auth/github/start validates params and redirects to GitHub with scope=read:user ONLY.
        const startResponse = await handleGitHubOAuthStart(new Request(startUrl), BASE_ENV)
        expect(startResponse.status).toBe(302)
        const location = startResponse.headers.get('location') ?? ''
        const authUrl = new URL(location)
        expect(authUrl.origin).toBe('https://github.example')
        expect(authUrl.searchParams.get('scope')).toBe('read:user')
        expect(authUrl.searchParams.get('redirect_uri')).toBe(`${DEFAULT_PUBLIC_RELAY_URL}/auth/github/callback`)
        const signedState = authUrl.searchParams.get('state') ?? ''
        expect(signedState.startsWith('pos1.')).toBe(true)

        // 2. Relay /auth/github/callback exchanges code, discards GitHub token, mints tenant token,
        //    and returns a CSP-locked self-submitting POST form targeting strictly http://127.0.0.1:<port>/callback.
        const cbUrl = `${DEFAULT_PUBLIC_RELAY_URL}/auth/github/callback?code=gh-oauth-code-999&state=${encodeURIComponent(signedState)}`
        const cbResponse = await handleGitHubOAuthCallback(new Request(cbUrl), BASE_ENV, { fetch: mockFetch })
        expect(cbResponse.status).toBe(200)
        expect(cbResponse.headers.get('x-frame-options')).toBe('DENY')
        expect(cbResponse.headers.get('cache-control')).toBe('no-store')
        const csp = cbResponse.headers.get('content-security-policy') ?? ''
        expect(csp).toContain(`form-action http://127.0.0.1:${port}`)

        const html = await cbResponse.text()
        expect(html).not.toContain('gho_ephemeral_discard_me')
        expect(html).toContain(`action="http://127.0.0.1:${port}/callback"`)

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

        // Verify the minted token validates under the exact existing multi-tenant verifier.
        const verified = await verifyTenantDaemonToken(mintedToken, SIGNING_SECRET)
        expect(verified._tag).toBe('Ok')
        if (verified._tag === 'Ok') {
          expect(verified.value.ownerId).toBe('532636')
          expect(verified.value.ownerLogin).toBe('harlan-zw')
          expect(verified.value.pool).toBe('reviewers')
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

        // 3. Submit the valid auto-posted form to local CLI callback server.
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
    const updatedEnvContent = await readFile(daemonEnvPath, 'utf8')
    expect(updatedEnvContent).toContain('PULLD_POOL=default')
    expect(updatedEnvContent).not.toContain('PULLD_POOL=reviewers')

    const keyJson = JSON.parse(await readFile(e2eeKeyPath, 'utf8')) as { publicKey: string, privateKey: string }
    expect(keyJson.publicKey).toBe(loginRes.value.publicKey)

    // Confirm ZERO secret output in JSON result, formatted CLI text, or logs!
    const jsonOutput = JSON.stringify(loginRes.value)
    const textOutput = formatPulldLoginTextOutput(loginRes.value)
    const allLogs = logs.join('\n')
    for (const surface of [jsonOutput, textOutput, allLogs]) {
      expect(surface).not.toContain(capturedDaemonToken)
      expect(surface).not.toContain(keyJson.privateKey)
      expect(surface).not.toContain('pulld_sk_v1.')
    }
    expect(textOutput).toContain(`PULLD_PUBLIC_KEY=${loginRes.value.publicKey}`)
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
      { port: 45000, clientState: '0123456789abcdef', pool: 'default', iat: nowSec, exp: nowSec + 600 },
      'wrong-signing-secret',
    )
    const forgedRes = await handleGitHubOAuthCallback(
      new Request(`https://relay.pulld.dev/auth/github/callback?code=abc&state=${encodeURIComponent(forgedState)}`),
      BASE_ENV,
    )
    expect(forgedRes.status).toBe(400)

    // Expired state.
    const expiredState = await signOAuthState(
      { port: 45000, clientState: '0123456789abcdef', pool: 'default', iat: nowSec - 1200, exp: nowSec - 600 },
      SIGNING_SECRET,
    )
    const expiredRes = await handleGitHubOAuthCallback(
      new Request(`https://relay.pulld.dev/auth/github/callback?code=abc&state=${encodeURIComponent(expiredState)}`),
      BASE_ENV,
    )
    expect(expiredRes.status).toBe(400)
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

    // Enabled -> redirects 302 with signed state and scope=read:user.
    const enabledRes = await relayWorker.fetch(
      new Request('https://relay.pulld.dev/auth/github/start?port=45123&state=0123456789abcdef'),
      fakeEnv,
    )
    expect(enabledRes.status).toBe(302)
    const loc = new URL(enabledRes.headers.get('location') ?? '')
    expect(loc.searchParams.get('scope')).toBe('read:user')
    expect(loc.searchParams.get('state')?.startsWith('pos1.')).toBe(true)
  })
})
