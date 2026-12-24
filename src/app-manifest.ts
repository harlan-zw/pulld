import type { AddressInfo } from 'node:net'
import type { AgentDriver } from './drivers/types.ts'
import type { OnboardExecFn } from './onboard.ts'
import type { OwnRelease } from './own-release.ts'
import type { DaemonProfile } from './profile.ts'
import type { DaemonDriverStatus } from './protocol.ts'
import type { ServiceFs } from './service.ts'
import type { Result, TaskFailure } from './types.ts'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { githubId, githubObject } from './github-auth.ts'
import { describeOwnCommands, describePlace } from './installed-copy.ts'
import { detectLocalSandbox, localProfilePath, ownEditsAccess, probeLocalReview } from './local-readiness.ts'
import { describeOwnCopy } from './own-release.ts'
import { loadDaemonProfile } from './profile.ts'
import { describeUnknownSettings, loadRepoPulldConfig } from './repo-policy.ts'
import { alwaysHasShell } from './sandbox.ts'
import { findServiceProblem, resolveDefaultPulldBin } from './service.ts'
import { err, isPlainObject, ok } from './types.ts'

const MAX_APP_NAME_CHARS = 34
const MAX_URL_CHARS = 2048
const DEFAULT_CALLBACK_TIMEOUT_MS = 5 * 60 * 1000
const WRANGLER_EXEC_TIMEOUT_MS = 30_000
const MAX_EXEC_CAPTURE_CHARS = 64 * 1024
const MIN_NODE_MAJOR = 24

export interface GitHubAppManifest {
  name: string
  url: string
  hook_attributes: {
    url: string
    active: true
  }
  redirect_url: string
  public: false
  default_events: string[]
  default_permissions: Record<string, 'read' | 'write'>
}

export interface BuildGitHubAppManifestOptions {
  relayUrl: string
  redirectUrl: string
  name?: string
  allowPatches?: boolean
}

export interface GitHubAppConversion {
  id: number
  slug: string
  name: string
  pem: string
  webhookSecret: string
  htmlUrl: string
  installUrl: string
}

export interface AppCreateReadyInfo {
  localUrl: string
  port: number
  state: string
  actionUrl: string
  manifest: GitHubAppManifest
}

export interface RunAppCreateOptions {
  relayUrl: string
  org?: string
  name?: string
  allowPatches?: boolean
  port?: number
  noOpen?: boolean
  /** Skip checking whether the target relay supports Plane 1 POST /webhooks/github (for pre-deploy setup). */
  skipRelayCheck?: boolean
  wranglerDir?: string
  secretsDir?: string
  timeoutMs?: number
  githubServerUrl?: string
  githubApiUrl?: string
  env?: NodeJS.ProcessEnv
  cwd?: string
  fetch?: typeof globalThis.fetch
  exec?: OnboardExecFn
  openUrl?: (url: string) => void
  onReady?: (info: AppCreateReadyInfo) => void
  onLog?: (line: string) => void
}

export type RelayWebhookReadiness = 'supported' | 'unsupported' | 'unverified' | 'unreachable'

export interface AppCreateResult {
  appId: number
  slug: string
  name: string
  htmlUrl: string
  installUrl: string
  relayUrl: string
  allowPatches: boolean
  wranglerConfigured: boolean
  webhookReadiness: RelayWebhookReadiness
  webhookReadinessNote?: string
  secretFiles?: {
    privateKeyPath: string
    webhookSecretPath: string
  }
  commands: string[]
}

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail' | 'skip'

export interface DoctorCheck {
  id: 'version' | 'node' | 'drivers' | 'sandbox' | 'service' | 'settings' | 'relay'
  label: string
  status: DoctorCheckStatus
  detail: string
  remedy?: string
}

export interface DoctorReport {
  ok: boolean
  checks: DoctorCheck[]
  drivers: DaemonDriverStatus[]
}

export interface RunDoctorOptions {
  relayUrl?: string
  profilePath?: string
  env?: NodeJS.ProcessEnv
  nodeVersion?: string
  platform?: NodeJS.Platform
  drivers?: readonly AgentDriver[]
  checkSandbox?: () => { status: DoctorCheckStatus, detail: string, remedy?: string }
  fs?: ServiceFs
  /** Our own file, to name a command that works. */
  program?: string
  /** The path that the person started. */
  startedFrom?: string
  release?: OwnRelease
  cwd?: string
  fetch?: typeof globalThis.fetch
  /** Gets a line when a check needs long. */
  onProgress?: (line: string) => void
}

function validateHttpsRelayUrl(raw: string): Result<string, TaskFailure> {
  const trimmed = raw.trim()
  // eslint-disable-next-line no-control-regex
  if (!trimmed.startsWith('https://') || trimmed.length > MAX_URL_CHARS || /[\u0000-\u001F\u007F\s()[\]<>]/.test(trimmed))
    return err({ _tag: 'Configuration', message: '--relay must be a valid https:// URL without whitespace or credentials.' })
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    return err({ _tag: 'Configuration', message: '--relay must be a valid https:// URL without whitespace or credentials.' })
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.length === 0 || parsed.username.length > 0 || parsed.password.length > 0)
    return err({ _tag: 'Configuration', message: '--relay must be a valid https:// URL without whitespace or credentials.' })
  return ok(trimmed.replace(/\/+$/, ''))
}

function validateOrgSlug(raw: string | undefined): Result<string | undefined, TaskFailure> {
  if (raw === undefined)
    return ok(undefined)
  const trimmed = raw.trim()
  if (!/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(trimmed))
    return err({ _tag: 'Configuration', message: '--org must be a valid GitHub organization login.' })
  return ok(trimmed)
}

function validateAppName(raw: string | undefined): Result<string, TaskFailure> {
  const name = (raw ?? 'pulld').trim()
  // eslint-disable-next-line no-control-regex
  if (name.length === 0 || name.length > MAX_APP_NAME_CHARS || /[\u0000-\u001F\u007F<>]/.test(name))
    return err({ _tag: 'Configuration', message: `--name must be 1 to ${MAX_APP_NAME_CHARS} printable characters.` })
  return ok(name)
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#39;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

function scrubSecretText(text: string, secrets: readonly string[]): string {
  let scrubbed = text
  for (const secret of secrets) {
    if (!secret)
      continue
    scrubbed = scrubbed.replaceAll(secret, '[REDACTED]')
    for (const line of secret.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed.length >= 8 && !trimmed.startsWith('-----'))
        scrubbed = scrubbed.replaceAll(trimmed, '[REDACTED]')
    }
  }
  return scrubbed
}

function constantTimeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  if (a.length !== b.length)
    return false
  return timingSafeEqual(a, b)
}

/** Builds the least-privilege private GitHub App Manifest JSON pointing webhooks to `<relay>/webhooks/github`. */
export function buildGitHubAppManifest(options: BuildGitHubAppManifestOptions): Result<GitHubAppManifest, TaskFailure> {
  const relayRes = validateHttpsRelayUrl(options.relayUrl)
  if (relayRes._tag === 'Err')
    return relayRes

  const nameRes = validateAppName(options.name)
  if (nameRes._tag === 'Err')
    return nameRes

  let parsedRedirect: URL
  try {
    parsedRedirect = new URL(options.redirectUrl)
  }
  catch {
    return err({ _tag: 'Configuration', message: 'Invalid redirect URL for GitHub App Manifest.' })
  }
  if (parsedRedirect.protocol !== 'http:' || parsedRedirect.hostname !== '127.0.0.1')
    return err({ _tag: 'Configuration', message: 'Manifest callback redirect URL must use http://127.0.0.1.' })

  const allowPatches = options.allowPatches === true
  const permissions: Record<string, 'read' | 'write'> = allowPatches
    ? {
        contents: 'write',
        pull_requests: 'write',
        issues: 'write',
        checks: 'write',
        statuses: 'read',
        actions: 'write',
        metadata: 'read',
      }
    : {
        contents: 'read',
        pull_requests: 'write',
        issues: 'write',
        checks: 'write',
        statuses: 'read',
        metadata: 'read',
      }

  return ok({
    name: nameRes.value,
    url: 'https://pulld.dev',
    hook_attributes: {
      url: `${relayRes.value}/webhooks/github`,
      active: true,
    },
    redirect_url: options.redirectUrl,
    public: false,
    default_events: [
      'pull_request',
      'issue_comment',
      'pull_request_review_comment',
      'issues',
      'check_run',
      'check_suite',
    ],
    default_permissions: permissions,
  })
}

/** Builds the GitHub App Manifest submission URL for a personal account or GitHub organization. */
export function buildGitHubAppManifestActionUrl(options: {
  org?: string
  state: string
  githubServerUrl?: string
}): string {
  const base = (options.githubServerUrl ?? 'https://github.com').trim().replace(/\/+$/, '')
  const path = options.org
    ? `/organizations/${encodeURIComponent(options.org)}/settings/apps/new`
    : '/settings/apps/new'
  return `${base}${path}?state=${encodeURIComponent(options.state)}`
}

/** Renders the local auto-submitting HTML form that posts the GitHub App Manifest JSON to GitHub. */
export function renderAppManifestFormHtml(options: {
  actionUrl: string
  manifest: GitHubAppManifest
}): string {
  const safeAction = escapeHtmlAttribute(options.actionUrl)
  const safeManifest = escapeHtmlAttribute(JSON.stringify(options.manifest))
  const safeName = escapeHtmlAttribute(options.manifest.name)
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Create ${safeName} GitHub App</title>
  <style>body{font-family:system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;line-height:1.5}</style>
</head>
<body>
  <p>Redirecting to GitHub to create private app <strong>${safeName}</strong>.</p>
  <form id="manifest-form" action="${safeAction}" method="post">
    <input type="hidden" name="manifest" value="${safeManifest}">
    <noscript><button type="submit">Continue to GitHub</button></noscript>
  </form>
  <script>document.getElementById('manifest-form').submit();</script>
</body>
</html>`
}

/** Exchanges GitHub's temporary App Manifest conversion code for permanent App credentials. */
export async function exchangeAppManifestCode(options: {
  code: string
  fetch?: typeof globalThis.fetch
  githubApiUrl?: string
}): Promise<Result<GitHubAppConversion, TaskFailure>> {
  const code = options.code.trim()
  if (!code || !/^[\w.-]{4,256}$/.test(code))
    return err({ _tag: 'Configuration', message: 'Invalid GitHub App Manifest conversion code.' })

  const apiBase = (options.githubApiUrl ?? 'https://api.github.com').trim().replace(/\/+$/, '')
  const fetchFn = options.fetch ?? globalThis.fetch
  const endpoint = `${apiBase}/app-manifests/${encodeURIComponent(code)}/conversions`

  const response = await Promise.resolve().then(() => fetchFn(endpoint, {
    method: 'POST',
    headers: {
      'accept': 'application/vnd.github+json',
      'user-agent': 'pulld',
      'x-github-api-version': '2022-11-28',
    },
    signal: AbortSignal.timeout(20_000),
  })).then(ok, () => err<TaskFailure>({
    _tag: 'Transient',
    message: 'Failed to reach GitHub App Manifest conversion endpoint.',
  }))
  if (response._tag === 'Err')
    return response

  if (!response.value.ok) {
    return err({
      _tag: 'Permanent',
      message: `GitHub App Manifest conversion returned HTTP ${response.value.status}.`,
    })
  }

  const parsed = await response.value.json().then(ok, () => err<TaskFailure>({
    _tag: 'Permanent',
    message: 'GitHub App Manifest conversion returned invalid JSON.',
  }))
  if (parsed._tag === 'Err')
    return parsed

  const obj = githubObject(parsed.value)
  const id = obj?.id
  const slug = typeof obj?.slug === 'string' ? obj.slug.trim() : ''
  const name = typeof obj?.name === 'string' ? obj.name.trim() : ''
  const pem = typeof obj?.pem === 'string' ? obj.pem.trim() : ''
  const webhookSecret = typeof obj?.webhook_secret === 'string' ? obj.webhook_secret.trim() : ''
  const htmlUrl = typeof obj?.html_url === 'string' && obj.html_url.trim().length > 0
    ? obj.html_url.trim()
    : (slug ? `https://github.com/apps/${encodeURIComponent(slug)}` : '')

  if (!githubId(id) || !slug || !pem || !webhookSecret) {
    return err({
      _tag: 'Permanent',
      message: 'GitHub App Manifest conversion response is missing required credentials (id, slug, pem, or webhook_secret).',
    })
  }

  const installUrl = `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`
  return ok({
    id,
    slug,
    name: name || slug,
    pem,
    webhookSecret,
    htmlUrl,
    installUrl,
  })
}

async function defaultWranglerExec(
  command: string,
  args: readonly string[],
  options: { input?: string, cwd?: string } = {},
): Promise<{ exitCode: number, stdout: string, stderr: string }> {
  return new Promise((resolveExec, rejectExec) => {
    const child = spawn(command, [...args], {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false

    const timer = setTimeout(() => {
      if (settled)
        return
      settled = true
      child.kill('SIGTERM')
      rejectExec(new Error(`Command "${command}" timed out after ${WRANGLER_EXEC_TIMEOUT_MS}ms.`))
    }, WRANGLER_EXEC_TIMEOUT_MS)

    const finishResolve = (res: { exitCode: number, stdout: string, stderr: string }) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      resolveExec(res)
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < MAX_EXEC_CAPTURE_CHARS)
        stdout += chunk.slice(0, MAX_EXEC_CAPTURE_CHARS - stdout.length)
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < MAX_EXEC_CAPTURE_CHARS)
        stderr += chunk.slice(0, MAX_EXEC_CAPTURE_CHARS - stderr.length)
    })
    child.stdin.on('error', () => {
      // Ignore EPIPE if child exits before consuming stdin.
    })
    child.on('error', (error) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      rejectExec(error)
    })
    child.on('close', (code) => {
      finishResolve({ exitCode: code ?? 1, stdout, stderr })
    })
    if (options.input !== undefined)
      child.stdin.write(options.input)
    child.stdin.end()
  })
}

function defaultOpenBrowser(url: string): void {
  const platform = process.platform
  const cmd = platform === 'darwin'
    ? 'open'
    : platform === 'win32'
      ? 'cmd'
      : 'xdg-open'
  const args = platform === 'win32' ? ['/c', 'start', '', url] : [url]
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true })
    child.on('error', () => {
      // Browser auto-open is best-effort; caller always prints the URL.
    })
    child.unref()
  }
  catch {
    // Browser auto-open is best-effort; caller always prints the URL.
  }
}

/**
 * Probes `<relay>/health` and `POST <relay>/webhooks/github` to verify whether the target relay
 * supports Plane 1 webhook delivery before registering a GitHub App.
 */
export async function probeRelayWebhookReadiness(
  relayUrl: string,
  fetchFn: typeof globalThis.fetch = globalThis.fetch,
): Promise<{ status: RelayWebhookReadiness, note?: string }> {
  const base = relayUrl.replace(/\/+$/, '')
  const healthUrl = `${base}/health`
  const healthRes = await Promise.resolve().then(() => fetchFn(healthUrl, {
    method: 'GET',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(5_000),
  })).then(ok, () => err<TaskFailure>({ _tag: 'Transient', message: 'unreachable' }))
  if (healthRes._tag === 'Err' || !healthRes.value.ok) {
    return {
      status: 'unreachable',
      note: `Cannot reach ${healthUrl}. Deploy a Plane 1 relay first, or pass --skip-relay-check.`,
    }
  }
  const json = await healthRes.value.json().catch(() => null)
  if (!isPlainObject(json) || json.ok !== true) {
    return {
      status: 'unsupported',
      note: `${healthUrl} did not return a valid Pulld health response. Deploy a Plane 1 relay, or pass --skip-relay-check.`,
    }
  }
  const features = isPlainObject(json.features) ? json.features : undefined
  const explicitlySupported = json.webhooksEnabled === true
    || json.webhooks === true
    || json.plane1 === true
    || features?.webhooks === true
  if (explicitlySupported)
    return { status: 'supported' }

  // Probe POST /webhooks/github directly: a webhook-capable relay rejects unsigned probes with 400/401/403/503, never 404/405.
  const webhookUrl = `${base}/webhooks/github`
  const webhookRes = await Promise.resolve().then(() => fetchFn(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(5_000),
  })).then(ok, () => err<TaskFailure>({ _tag: 'Transient', message: 'unreachable' }))
  if (webhookRes._tag === 'Err') {
    return {
      status: 'unreachable',
      note: `Cannot reach ${webhookUrl}. Deploy a Plane 1 relay first, or pass --skip-relay-check.`,
    }
  }
  if (webhookRes.value.status === 404 || webhookRes.value.status === 405) {
    return {
      status: 'unsupported',
      note: `Relay returned HTTP ${webhookRes.value.status} for POST /webhooks/github (Plane 1 webhooks not enabled). Upgrade the relay, or pass --skip-relay-check.`,
    }
  }
  if (webhookRes.value.status === 400 || webhookRes.value.status === 401 || webhookRes.value.status === 403 || webhookRes.value.status === 503)
    return { status: 'supported' }

  return {
    status: 'unverified',
    note: `Relay returned HTTP ${webhookRes.value.status} for POST /webhooks/github. Verify Plane 1 webhook support, or pass --skip-relay-check.`,
  }
}

/** Resolves project-local `<relayDir>/node_modules/.bin/wrangler` before falling back to `wrangler` on PATH. */
export function resolveWranglerCommand(wranglerCwd: string, platform: NodeJS.Platform = process.platform): string {
  const binaryName = platform === 'win32' ? 'wrangler.cmd' : 'wrangler'
  const localPath = join(wranglerCwd, 'node_modules', '.bin', binaryName)
  return existsSync(localPath) ? localPath : 'wrangler'
}

/**
 * Runs the 60-second localhost GitHub App Manifest creation flow:
 * starts a loopback server, redirects to GitHub's manifest creation page, exchanges `?code=`,
 * configures or exports Wrangler secrets, and returns the App installation URL.
 */
export async function runGitHubAppCreate(options: RunAppCreateOptions): Promise<Result<AppCreateResult, TaskFailure>> {
  const relayRes = validateHttpsRelayUrl(options.relayUrl)
  if (relayRes._tag === 'Err')
    return relayRes

  const orgRes = validateOrgSlug(options.org)
  if (orgRes._tag === 'Err')
    return orgRes

  const nameRes = validateAppName(options.name)
  if (nameRes._tag === 'Err')
    return nameRes

  const port = options.port ?? 0
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535)
    return err({ _tag: 'Configuration', message: '--port must be an integer between 0 and 65535.' })

  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const execFn = options.exec ?? defaultWranglerExec
  let wranglerCwd: string | undefined
  let wranglerCommand: string | undefined
  if (options.wranglerDir) {
    wranglerCwd = resolve(cwd, options.wranglerDir)
    wranglerCommand = resolveWranglerCommand(wranglerCwd)
    const preflight = await Promise.resolve().then(() => execFn(
      wranglerCommand!,
      ['--version'],
      { cwd: wranglerCwd! },
    )).then(ok, (error: unknown) => err<TaskFailure>({
      _tag: 'Configuration',
      message: `Wrangler CLI is not available in ${wranglerCwd} (${error instanceof Error ? error.message : String(error)}). Install dependencies in the relay directory or install wrangler on PATH.`,
    }))
    if (preflight._tag === 'Err')
      return preflight
    if (preflight.value.exitCode !== 0) {
      const detail = (preflight.value.stderr || preflight.value.stdout).trim() || `exit code ${preflight.value.exitCode}`
      return err({
        _tag: 'Configuration',
        message: `Wrangler CLI check failed in ${wranglerCwd}: ${detail}. Install dependencies in the relay directory or install wrangler on PATH.`,
      })
    }
  }

  const state = randomBytes(16).toString('hex')
  const actionUrl = buildGitHubAppManifestActionUrl({
    ...(orgRes.value ? { org: orgRes.value } : {}),
    state,
    ...(options.githubServerUrl ? { githubServerUrl: options.githubServerUrl } : {}),
  })

  const timeoutMs = options.timeoutMs ?? DEFAULT_CALLBACK_TIMEOUT_MS
  const webhookProbe: { status: RelayWebhookReadiness, note?: string } = options.skipRelayCheck === true
    ? {
        status: 'unverified',
        note: 'Skipped relay webhook check (--skip-relay-check). Confirm the relay supports POST /webhooks/github before installing the app.',
      }
    : await probeRelayWebhookReadiness(relayRes.value, options.fetch ?? globalThis.fetch)

  if (options.skipRelayCheck !== true && webhookProbe.status !== 'supported') {
    return err({
      _tag: 'Configuration',
      message: webhookProbe.note ?? `Relay ${relayRes.value} does not support POST /webhooks/github. Deploy a Plane 1 relay, or pass --skip-relay-check.`,
    })
  }
  if (webhookProbe.note)
    options.onLog?.(`Note: ${webhookProbe.note}`)

  let manifest: GitHubAppManifest | undefined
  let conversionResult: Result<GitHubAppConversion, TaskFailure> | undefined

  const conversion = await new Promise<Result<GitHubAppConversion, TaskFailure>>((resolveFlow) => {
    let settled = false
    const server = createServer((req, res) => {
      const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (parsedUrl.pathname === '/' && req.method === 'GET') {
        if (!manifest) {
          res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('Manifest not initialized.')
          return
        }
        const html = renderAppManifestFormHtml({ actionUrl, manifest })
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(html)
        return
      }

      if (parsedUrl.pathname === '/callback' && req.method === 'GET') {
        const receivedState = parsedUrl.searchParams.get('state') ?? ''
        const code = parsedUrl.searchParams.get('code') ?? ''
        if (!constantTimeEquals(receivedState, state)) {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('State mismatch. Run "npx pulldemon app create" again.')
          return
        }
        if (!code) {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('GitHub did not return a conversion code. Run "npx pulldemon app create" again.')
          return
        }

        void exchangeAppManifestCode({
          code,
          ...(options.fetch ? { fetch: options.fetch } : {}),
          ...(options.githubApiUrl ? { githubApiUrl: options.githubApiUrl } : {}),
        }).then((result) => {
          conversionResult = result
          if (result._tag === 'Ok') {
            const safeInstall = escapeHtmlAttribute(result.value.installUrl)
            const safeAppName = escapeHtmlAttribute(result.value.name)
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
            res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${safeAppName} created</title><style>body{font-family:system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;line-height:1.5}</style></head><body><h2>Created ${safeAppName}</h2><p>Return to your terminal to finish setup, then install the app on your repositories:</p><p><a href="${safeInstall}">${safeInstall}</a></p></body></html>`)
          }
          else {
            res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
            res.end(result.error.message)
          }
          finish(result)
        })
        return
      }

      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('Not found.')
    })

    const timer = setTimeout(() => {
      finish(err({ _tag: 'Transient', message: 'Timed out waiting for GitHub callback. Run "npx pulldemon app create" again.' }))
    }, timeoutMs)
    timer.unref?.()

    const finish = (result: Result<GitHubAppConversion, TaskFailure>) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      server.close(() => {
        resolveFlow(result)
      })
    }

    server.on('error', (error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error)
      finish(err({ _tag: 'Configuration', message: `Failed to start localhost callback server on 127.0.0.1:${port}: ${detail}` }))
    })

    server.listen(port, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo | null
      if (!addr) {
        finish(err({ _tag: 'Permanent', message: 'Localhost callback server did not bind to a port.' }))
        return
      }
      const boundPort = addr.port
      const redirectUrl = `http://127.0.0.1:${boundPort}/callback`
      const manifestRes = buildGitHubAppManifest({
        relayUrl: relayRes.value,
        redirectUrl,
        name: nameRes.value,
        ...(options.allowPatches ? { allowPatches: true } : {}),
      })
      if (manifestRes._tag === 'Err') {
        finish(manifestRes)
        return
      }
      manifest = manifestRes.value
      const localUrl = `http://127.0.0.1:${boundPort}/`
      options.onLog?.(`Open ${localUrl} to create your private GitHub App.`)
      options.onReady?.({
        localUrl,
        port: boundPort,
        state,
        actionUrl,
        manifest,
      })
      if (!options.noOpen) {
        const opener = options.openUrl ?? defaultOpenBrowser
        opener(localUrl)
      }
    })
  })

  if (conversion._tag === 'Err')
    return conversion
  const app = conversionResult?._tag === 'Ok' ? conversionResult.value : conversion.value

  if (wranglerCwd && wranglerCommand) {
    const secretPairs: Array<[string, string]> = [
      ['PULLD_APP_ID', String(app.id)],
      ['PULLD_APP_PRIVATE_KEY', app.pem],
      ['PULLD_WEBHOOK_SECRET', app.webhookSecret],
    ]
    const secretValues = [app.pem, app.webhookSecret]
    for (const [secretName, secretValue] of secretPairs) {
      const runRes = await Promise.resolve().then(() => execFn(
        wranglerCommand,
        ['secret', 'put', secretName],
        { cwd: wranglerCwd, input: secretValue },
      )).then(ok, (error: unknown) => err<TaskFailure>({
        _tag: 'Transient',
        message: `Failed to run wrangler secret put ${secretName}: ${scrubSecretText(error instanceof Error ? error.message : String(error), secretValues)}`,
      }))
      if (runRes._tag === 'Err')
        return runRes
      if (runRes.value.exitCode !== 0) {
        const detail = scrubSecretText((runRes.value.stderr || runRes.value.stdout).trim() || `exit code ${runRes.value.exitCode}`, secretValues)
        return err({ _tag: 'Permanent', message: `wrangler secret put ${secretName} failed: ${detail}` })
      }
    }

    if (!options.noOpen) {
      const opener = options.openUrl ?? defaultOpenBrowser
      opener(app.installUrl)
    }

    return ok({
      appId: app.id,
      slug: app.slug,
      name: app.name,
      htmlUrl: app.htmlUrl,
      installUrl: app.installUrl,
      relayUrl: relayRes.value,
      allowPatches: options.allowPatches === true,
      wranglerConfigured: true,
      webhookReadiness: webhookProbe.status,
      ...(webhookProbe.note ? { webhookReadinessNote: webhookProbe.note } : {}),
      commands: [
        `wrangler secret put PULLD_APP_ID # configured (${app.id})`,
        'wrangler secret put PULLD_APP_PRIVATE_KEY # configured',
        'wrangler secret put PULLD_WEBHOOK_SECRET # configured',
      ],
    })
  }

  const baseConfigDir = env.XDG_CONFIG_HOME?.trim()
    ? join(env.XDG_CONFIG_HOME.trim(), 'pulld')
    : join(env.HOME?.trim() || homedir(), '.config', 'pulld')
  const targetSecretsDir = options.secretsDir
    ? resolve(cwd, options.secretsDir)
    : join(baseConfigDir, 'apps', app.slug)

  await mkdir(targetSecretsDir, { recursive: true, mode: 0o700 })
  const privateKeyPath = join(targetSecretsDir, 'private-key.pem')
  const webhookSecretPath = join(targetSecretsDir, 'webhook-secret.txt')
  await writeFile(privateKeyPath, `${app.pem}\n`, { encoding: 'utf8', mode: 0o600 })
  await chmod(privateKeyPath, 0o600).catch(() => {
    // Best-effort chmod on platforms that ignore POSIX file modes.
  })
  await writeFile(webhookSecretPath, app.webhookSecret, { encoding: 'utf8', mode: 0o600 })
  await chmod(webhookSecretPath, 0o600).catch(() => {
    // Best-effort chmod on platforms that ignore POSIX file modes.
  })

  const commands = [
    `printf '%s' '${app.id}' | pnpm exec wrangler secret put PULLD_APP_ID`,
    `pnpm exec wrangler secret put PULLD_APP_PRIVATE_KEY < "${privateKeyPath}"`,
    `pnpm exec wrangler secret put PULLD_WEBHOOK_SECRET < "${webhookSecretPath}"`,
  ]

  if (!options.noOpen) {
    const opener = options.openUrl ?? defaultOpenBrowser
    opener(app.installUrl)
  }

  return ok({
    appId: app.id,
    slug: app.slug,
    name: app.name,
    htmlUrl: app.htmlUrl,
    installUrl: app.installUrl,
    relayUrl: relayRes.value,
    allowPatches: options.allowPatches === true,
    wranglerConfigured: false,
    webhookReadiness: webhookProbe.status,
    ...(webhookProbe.note ? { webhookReadinessNote: webhookProbe.note } : {}),
    secretFiles: {
      privateKeyPath,
      webhookSecretPath,
    },
    commands,
  })
}

export function formatAppCreateTextOutput(result: AppCreateResult): string {
  const lines: string[] = [
    `Created private GitHub App "${result.name}" (ID ${result.appId}, slug ${result.slug}).`,
    `Webhook URL: ${result.relayUrl}/webhooks/github`,
    `Permissions: ${result.allowPatches ? 'reviews and verified patches' : 'reviews only (least privilege)'}`,
    ...(result.webhookReadinessNote ? [`Note: ${result.webhookReadinessNote}`] : []),
    '',
  ]

  if (result.wranglerConfigured) {
    lines.push('Configured Worker secrets via Wrangler: PULLD_APP_ID, PULLD_APP_PRIVATE_KEY, PULLD_WEBHOOK_SECRET.')
  }
  else {
    lines.push('Run these commands in your relay directory to set Cloudflare Worker secrets:')
    for (const cmd of result.commands)
      lines.push(`  ${cmd}`)
    if (result.secretFiles) {
      lines.push('')
      lines.push('Saved local secret files (mode 0600):')
      lines.push(`  ${result.secretFiles.privateKeyPath}`)
      lines.push(`  ${result.secretFiles.webhookSecretPath}`)
      lines.push('Delete these local secret files after setting Wrangler secrets.')
    }
  }

  lines.push('')
  lines.push(`Install the app on your repositories: ${result.installUrl}`)
  return `${lines.join('\n')}\n`
}

/**
 * Checks whether a daemon profile file explicitly mentions `agy` (as defaultAgent, driverOrder, or models.agy).
 * Returns false when the file does not exist or leaves driver defaults implicit.
 */
export async function isAgyExplicitlyConfiguredInProfile(profilePath: string): Promise<boolean> {
  const raw = await readFile(resolve(profilePath), 'utf8').catch(() => '')
  if (!raw)
    return false
  return /\bagy\b/.test(raw)
}

/**
 * Filters driver statuses for OSS user-facing commands (`pulld auth`, `pulld init`, `pulld doctor`).
 * Hides internal `agy` unless it is ready on PATH or explicitly configured in `profile.yaml`.
 */
export function filterVisibleDriverStatuses(
  statuses: readonly DaemonDriverStatus[],
  options: { agyExplicitlyConfigured?: boolean, profile?: Pick<DaemonProfile, 'defaultAgent' | 'models'> } = {},
): DaemonDriverStatus[] {
  const showAgy = options.agyExplicitlyConfigured === true
    || options.profile?.defaultAgent === 'agy'
    || options.profile?.models?.agy !== undefined
  return statuses.filter(driver => driver.kind !== 'agy' || driver.ready || showAgy)
}

const MAC_LOGIN_NOTE = 'On a Mac, we have tested this with a test login only. If a real review works, or fails, please tell us: https://github.com/harlan-zw/pulld/issues'

function defaultCheckSandbox(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): Pick<DoctorCheck, 'status' | 'detail' | 'remedy'> {
  const sandbox = detectLocalSandbox({ platform, env })
  if (sandbox._tag === 'Err')
    return { status: 'fail', detail: sandbox.error.detail, remedy: sandbox.error.remedy }
  const name = sandbox.value === 'seatbelt' ? 'macOS Seatbelt (sandbox-exec)' : 'Bubblewrap (bwrap)'
  return { status: 'pass', detail: `${name} is ready.` }
}

function describeRelayHealth(url: string, health: Record<string, unknown>, pulldemon: string): DoctorCheck {
  const info = { id: 'relay', label: 'Relay health' } as const
  const { connectedWorkers, activeJobs } = health
  if (typeof connectedWorkers !== 'number' || !Number.isSafeInteger(connectedWorkers) || connectedWorkers < 0) {
    return {
      ...info,
      status: 'warn',
      detail: `${url} is healthy. Daemon status is unknown.`,
      remedy: `Run "${pulldemon} status" on the machine that runs your daemon.`,
    }
  }
  if (connectedWorkers === 0) {
    return {
      ...info,
      status: 'warn',
      detail: `${url} is healthy, with 0 daemons connected.`,
      remedy: `Start your local daemon: ${pulldemon} start --relay ${url}`,
    }
  }
  const daemonCount = `${connectedWorkers} ${connectedWorkers === 1 ? 'daemon' : 'daemons'}`
  const jobCount = typeof activeJobs === 'number' && Number.isSafeInteger(activeJobs) && activeJobs >= 0
    ? `, ${activeJobs} active ${activeJobs === 1 ? 'job' : 'jobs'}`
    : ''
  return { ...info, status: 'pass', detail: `${url} is healthy (${daemonCount} connected${jobCount}).` }
}

function parseNodeMajor(version: string): number {
  const cleaned = version.trim().replace(/^v/i, '')
  const major = Number.parseInt(cleaned.split('.')[0] ?? '', 10)
  return Number.isFinite(major) ? major : 0
}

/** Runs local environment, driver, sandbox, and optional relay health diagnostics. */
export async function runDoctor(options: RunDoctorOptions = {}): Promise<DoctorReport> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const nodeVersion = options.nodeVersion ?? process.versions.node
  const fetchFn = options.fetch ?? globalThis.fetch
  const checks: DoctorCheck[] = []
  const program = options.program ?? resolveDefaultPulldBin()
  if (options.release)
    checks.push({ id: 'version', label: 'Pulldemon', status: 'pass', detail: describeOwnCopy(options.release, describePlace(program, env, options.startedFrom)) })

  // 1. Node.js version check
  const major = parseNodeMajor(nodeVersion)
  if (major >= MIN_NODE_MAJOR) {
    checks.push({
      id: 'node',
      label: 'Node.js',
      status: 'pass',
      detail: `v${nodeVersion.replace(/^v/i, '')} (requires >=${MIN_NODE_MAJOR}).`,
    })
  }
  else {
    checks.push({
      id: 'node',
      label: 'Node.js',
      status: 'fail',
      detail: `v${nodeVersion.replace(/^v/i, '')} is older than Node.js ${MIN_NODE_MAJOR}.`,
      remedy: `Install Node.js ${MIN_NODE_MAJOR} or newer from https://nodejs.org.`,
    })
  }

  const sandboxResult = options.checkSandbox?.() ?? defaultCheckSandbox(platform, env)
  const profilePath = options.profilePath ?? localProfilePath(env)
  const profile = await loadDaemonProfile(profilePath)
  let visibleDrivers: DaemonDriverStatus[] = []
  if (profile._tag === 'Err') {
    checks.push({
      id: 'drivers',
      label: 'Agent providers',
      status: 'fail',
      detail: profile.error.message,
      remedy: `Correct the daemon profile at ${profilePath}.`,
    })
  }
  else {
    const { statuses, selection, notice } = await probeLocalReview({
      env,
      profile: profile.value,
      sandboxed: true,
      needsOwnReview: true,
      access: ownEditsAccess(env, platform),
      platform,
      probeAll: true,
      onProgress: options.onProgress,
      ...(options.drivers ? { drivers: options.drivers } : {}),
    })
    visibleDrivers = filterVisibleDriverStatuses(statuses, {
      agyExplicitlyConfigured: await isAgyExplicitlyConfiguredInProfile(profilePath),
    })
    checks.push({
      id: 'drivers',
      label: 'Agent providers',
      ...(selection._tag === 'Ok'
        ? { status: 'pass', detail: `Local review will use ${selection.value.id}.${selection.value.id === 'claude' && platform === 'darwin' ? ` ${MAC_LOGIN_NOTE}` : ''}${notice ? ` ${notice}` : ''}` }
        : { status: 'fail', detail: selection.error.detail, remedy: selection.error.remedy }),
    })
  }

  checks.push({
    id: 'sandbox',
    label: 'OS sandbox',
    status: sandboxResult.status,
    detail: sandboxResult.detail,
    ...(sandboxResult.remedy ? { remedy: sandboxResult.remedy } : {}),
  })

  const service = await findServiceProblem({ platform, env, pulldBin: program, ...(options.cwd ? { cwd: options.cwd } : {}), ...(options.fs ? { fs: options.fs } : {}) })
  if (service) {
    checks.push({
      id: 'service',
      label: 'Background service',
      // The other problems leave a service that still works.
      status: service.kind === 'project' || service.kind === 'gone' ? 'fail' : 'warn',
      detail: service.detail,
      remedy: service.remedy,
    })
  }

  const settings = options.cwd ? await loadRepoPulldConfig(options.cwd) : undefined
  const settingsProblem = settings?._tag === 'Err' ? settings.error.message : describeUnknownSettings(settings?.value.unknownSettings)
  if (settingsProblem) {
    checks.push({
      id: 'settings',
      label: 'Review settings',
      status: 'warn',
      detail: settingsProblem,
      remedy: 'Correct .pulld.yaml. Every setting is in https://github.com/harlan-zw/pulld/blob/main/docs/guides/workflows.md',
    })
  }

  // 4. Optional relay /health check
  const rawRelay = (options.relayUrl ?? env.PULLD_RELAY_URL ?? '').trim().replace(/\/+$/, '')
  if (!rawRelay) {
    checks.push({
      id: 'relay',
      label: 'Relay health',
      status: 'skip',
      detail: 'No relay URL set. Not required for local "npx pulldemon review".',
      remedy: 'To check your relay, pass --relay <url> or set PULLD_RELAY_URL.',
    })
  }
  else {
    let validUrl = true
    try {
      const parsed = new URL(rawRelay)
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
        validUrl = false
    }
    catch {
      validUrl = false
    }

    if (!validUrl) {
      checks.push({
        id: 'relay',
        label: 'Relay health',
        status: 'fail',
        detail: `Invalid relay URL "${rawRelay}".`,
        remedy: 'Pass a valid https:// relay URL with --relay <url>.',
      })
    }
    else {
      const healthUrl = `${rawRelay}/health`
      const res = await Promise.resolve().then(() => fetchFn(healthUrl, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      })).then(ok, () => err<TaskFailure>({
        _tag: 'Transient',
        message: `Cannot reach ${healthUrl}.`,
      }))

      if (res._tag === 'Err') {
        checks.push({
          id: 'relay',
          label: 'Relay health',
          status: 'fail',
          detail: res.error.message,
          remedy: 'Check the relay URL, or deploy the Worker with "cd relay && pnpm deploy".',
        })
      }
      else if (!res.value.ok) {
        checks.push({
          id: 'relay',
          label: 'Relay health',
          status: 'fail',
          detail: `${healthUrl} returned HTTP ${res.value.status}.`,
          remedy: 'Check Cloudflare Worker logs and confirm the relay deployment is healthy.',
        })
      }
      else {
        const json = await res.value.json().catch(() => null)
        if (!isPlainObject(json) || json.ok !== true) {
          checks.push({
            id: 'relay',
            label: 'Relay health',
            status: 'fail',
            detail: `${healthUrl} returned an unexpected response.`,
            remedy: 'Confirm the URL points to a Pulld Cloudflare Relay Worker.',
          })
        }
        else {
          checks.push(describeRelayHealth(rawRelay, json, describeOwnCommands(program, env).pulldemon))
        }
      }
    }
  }

  return {
    ok: !checks.some(c => c.status === 'fail'),
    checks,
    drivers: visibleDrivers,
  }
}

export function formatDoctorReport(report: DoctorReport): string {
  const badge: Record<DoctorCheckStatus, string> = {
    pass: 'PASS',
    warn: 'WARN',
    fail: 'FAIL',
    skip: 'SKIP',
  }
  const lines: string[] = ['Pulld Doctor', '']
  for (const check of report.checks) {
    lines.push(`[${badge[check.status]}] ${check.label}: ${check.detail}`)
    if (check.remedy && check.status !== 'pass')
      lines.push(`       Fix: ${check.remedy}`.replaceAll(/\n(?=.)/g, '\n       '))
  }
  if (report.drivers.length > 0) {
    lines.push('')
    lines.push('Agent providers:')
    for (const driver of report.drivers) {
      const state = driver.ready ? 'ready' : 'unavailable'
      lines.push(`  ${driver.kind.padEnd(9)}  ${state.padEnd(7)}  ${driver.detail ?? ''}`.trimEnd())
      if (driver.ready && alwaysHasShell(driver.kind))
        lines.push(`${' '.repeat(22)}The background service does not use it for reviews, because it always has a shell.`)
    }
  }
  return `${lines.join('\n')}\n`
}
