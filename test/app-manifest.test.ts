import type { AgentDriver } from '../src/drivers/types.ts'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildGitHubAppManifest,
  buildGitHubAppManifestActionUrl,
  filterVisibleDriverStatuses,
  formatAppCreateTextOutput,
  formatDoctorReport,
  probeRelayWebhookReadiness,
  renderAppManifestFormHtml,
  runDoctor,
  runGitHubAppCreate,
} from '../src/app-manifest.ts'
import { runCli } from '../src/cli.ts'
import { err } from '../src/types.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function stubDriver(id: AgentDriver['id'], ready: boolean, detail: string): AgentDriver {
  return {
    id,
    probe: async () => ({ kind: id, id, ready, detail }),
    run: async () => err({ _tag: 'Permanent', message: 'not used' }),
    resume: async () => err({ _tag: 'Permanent', message: 'not used' }),
  }
}

describe('github app manifest builder and localhost flow', () => {
  it('builds private least-privilege manifests for review-only vs allow-patches and rejects unsafe URLs', () => {
    const reviewOnly = buildGitHubAppManifest({
      relayUrl: 'https://relay.example.workers.dev/',
      redirectUrl: 'http://127.0.0.1:43210/callback',
      name: 'acme-pulld',
    })
    expect(reviewOnly._tag).toBe('Ok')
    if (reviewOnly._tag === 'Ok') {
      expect(reviewOnly.value.public).toBe(false)
      expect(reviewOnly.value.hook_attributes).toEqual({
        url: 'https://relay.example.workers.dev/webhooks/github',
        active: true,
      })
      expect(reviewOnly.value.default_events).toEqual([
        'pull_request',
        'issue_comment',
        'pull_request_review_comment',
        'issues',
        'check_run',
        'check_suite',
      ])
      expect(reviewOnly.value.default_permissions).toEqual({
        contents: 'read',
        pull_requests: 'write',
        issues: 'write',
        checks: 'write',
        statuses: 'read',
        metadata: 'read',
      })
    }

    const withPatches = buildGitHubAppManifest({
      relayUrl: 'https://relay.example.workers.dev',
      redirectUrl: 'http://127.0.0.1:43210/callback',
      allowPatches: true,
    })
    expect(withPatches._tag).toBe('Ok')
    if (withPatches._tag === 'Ok') {
      expect(withPatches.value.default_events).toContain('check_suite')
      expect(withPatches.value.default_permissions).toEqual({
        contents: 'write',
        pull_requests: 'write',
        issues: 'write',
        checks: 'write',
        statuses: 'read',
        actions: 'write',
        metadata: 'read',
      })
    }

    expect(buildGitHubAppManifest({
      relayUrl: 'http://insecure.example.com',
      redirectUrl: 'http://127.0.0.1:43210/callback',
    })._tag).toBe('Err')

    expect(buildGitHubAppManifest({
      relayUrl: 'https://relay.example.workers.dev',
      redirectUrl: 'https://evil.example.com/callback',
    })._tag).toBe('Err')

    expect(buildGitHubAppManifestActionUrl({ state: 'abc' })).toBe('https://github.com/settings/apps/new?state=abc')
    expect(buildGitHubAppManifestActionUrl({ org: 'acme-org', state: 'abc' })).toBe(
      'https://github.com/organizations/acme-org/settings/apps/new?state=abc',
    )
  })

  it('escapes HTML entities in rendered auto-submitting manifest forms', () => {
    const manifestRes = buildGitHubAppManifest({
      relayUrl: 'https://relay.example.workers.dev',
      redirectUrl: 'http://127.0.0.1:43210/callback',
      name: 'acme "pulld" & co',
    })
    expect(manifestRes._tag).toBe('Ok')
    if (manifestRes._tag !== 'Ok')
      return

    const html = renderAppManifestFormHtml({
      actionUrl: 'https://github.com/settings/apps/new?state=test',
      manifest: manifestRes.value,
    })
    expect(html).toContain('name="manifest"')
    expect(html).toContain('&quot;public&quot;:false')
    expect(html).toContain('acme &quot;pulld&quot; &amp; co')
    expect(html).toContain('document.getElementById(\'manifest-form\').submit()')
  })

  it('completes localhost callback conversion and pipes secrets into Wrangler when --wrangler-dir is set', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-app-create-'))
    tempDirs.push(dir)

    const wranglerCalls: Array<{ cmd: string, args: readonly string[], input?: string, cwd?: string }> = []
    const openedUrls: string[] = []
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/health'))
        return new Response(JSON.stringify({ ok: true, webhooks: true }), { status: 200 })
      if (url.endsWith('/app-manifests/conv_code_123/conversions') && init?.method === 'POST') {
        return new Response(JSON.stringify({
          id: 987654,
          slug: 'acme-pulld',
          name: 'Acme Pulld',
          pem: '-----BEGIN RSA PRIVATE KEY-----\nTESTKEY\n-----END RSA PRIVATE KEY-----',
          webhook_secret: 'whsec_test_secret_value',
          html_url: 'https://github.com/apps/acme-pulld',
        }), { status: 201, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    }

    const result = await runGitHubAppCreate({
      relayUrl: 'https://relay.example.workers.dev',
      org: 'acme-org',
      name: 'Acme Pulld',
      port: 0,
      timeoutMs: 250,
      wranglerDir: dir,
      fetch: mockFetch,
      openUrl: url => openedUrls.push(url),
      exec: async (cmd, args, opts) => {
        wranglerCalls.push({ cmd, args, ...(opts?.input !== undefined ? { input: opts.input } : {}), ...(opts?.cwd ? { cwd: opts.cwd } : {}) })
        return { exitCode: 0, stdout: 'ok', stderr: '' }
      },
      onReady: (info) => {
        void (async () => {
          const formRes = await globalThis.fetch(info.localUrl)
          expect(formRes.status).toBe(200)
          const formHtml = await formRes.text()
          expect(formHtml).toContain('organizations/acme-org/settings/apps/new')

          const badStateRes = await globalThis.fetch(`http://127.0.0.1:${info.port}/callback?code=conv_code_123&state=wrong`)
          expect(badStateRes.status).toBe(400)

          const cbRes = await globalThis.fetch(`http://127.0.0.1:${info.port}/callback?code=conv_code_123&state=${info.state}`)
          expect(cbRes.status).toBe(200)
        })()
      },
    })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return
    expect(result.value.appId).toBe(987654)
    expect(result.value.slug).toBe('acme-pulld')
    expect(result.value.installUrl).toBe('https://github.com/apps/acme-pulld/installations/new')
    expect(result.value.wranglerConfigured).toBe(true)
    expect(wranglerCalls).toEqual([
      { cmd: 'wrangler', args: ['--version'], cwd: dir },
      { cmd: 'wrangler', args: ['secret', 'put', 'PULLD_APP_ID'], input: '987654', cwd: dir },
      {
        cmd: 'wrangler',
        args: ['secret', 'put', 'PULLD_APP_PRIVATE_KEY'],
        input: '-----BEGIN RSA PRIVATE KEY-----\nTESTKEY\n-----END RSA PRIVATE KEY-----',
        cwd: dir,
      },
      { cmd: 'wrangler', args: ['secret', 'put', 'PULLD_WEBHOOK_SECRET'], input: 'whsec_test_secret_value', cwd: dir },
    ])
    expect(openedUrls.at(-1)).toBe('https://github.com/apps/acme-pulld/installations/new')
  })

  it('resolves project-local node_modules/.bin/wrangler and preflights before opening the browser', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-app-local-wrangler-'))
    tempDirs.push(dir)
    const binDir = join(dir, 'node_modules', '.bin')
    await mkdir(binDir, { recursive: true })
    const localWrangler = join(binDir, process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler')
    await writeFile(localWrangler, '#!/bin/sh\necho "wrangler 4.0.0"\n', { mode: 0o755 })

    // 1. Fails closed BEFORE opening the browser or starting the callback server if wrangler preflight fails.
    const openedOnFail: string[] = []
    let readyCalledOnFail = false
    const failedPreflight = await runGitHubAppCreate({
      relayUrl: 'https://relay.example.workers.dev',
      port: 0,
      timeoutMs: 250,
      wranglerDir: dir,
      skipRelayCheck: true,
      openUrl: url => openedOnFail.push(url),
      onReady: () => {
        readyCalledOnFail = true
      },
      exec: async () => ({ exitCode: 127, stdout: '', stderr: 'wrangler: not found' }),
    })
    expect(failedPreflight._tag).toBe('Err')
    if (failedPreflight._tag === 'Err')
      expect(failedPreflight.error._tag).toBe('Configuration')
    expect(openedOnFail).toEqual([])
    expect(readyCalledOnFail).toBe(false)

    // 2. Uses resolved project-local wrangler path for both --version preflight and secret put.
    const executedCmds: Array<{ cmd: string, args: readonly string[] }> = []
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/app-manifests/conv_local/conversions') && init?.method === 'POST') {
        return new Response(JSON.stringify({
          id: 112233,
          slug: 'local-wrangler-pulld',
          name: 'Local Wrangler Pulld',
          pem: '-----BEGIN RSA PRIVATE KEY-----\nKEY\n-----END RSA PRIVATE KEY-----',
          webhook_secret: 'whsec_local',
          html_url: 'https://github.com/apps/local-wrangler-pulld',
        }), { status: 201, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    }

    const okRes = await runGitHubAppCreate({
      relayUrl: 'https://relay.example.workers.dev',
      port: 0,
      timeoutMs: 250,
      wranglerDir: dir,
      skipRelayCheck: true,
      noOpen: true,
      fetch: mockFetch,
      exec: async (cmd, args) => {
        executedCmds.push({ cmd, args })
        return { exitCode: 0, stdout: 'ok', stderr: '' }
      },
      onReady: (info) => {
        void globalThis.fetch(`http://127.0.0.1:${info.port}/callback?code=conv_local&state=${info.state}`)
      },
    })
    expect(okRes._tag).toBe('Ok')
    expect(executedCmds[0]).toEqual({ cmd: localWrangler, args: ['--version'] })
    expect(executedCmds.slice(1).map(c => [c.cmd, c.args[2]])).toEqual([
      [localWrangler, 'PULLD_APP_ID'],
      [localWrangler, 'PULLD_APP_PRIVATE_KEY'],
      [localWrangler, 'PULLD_WEBHOOK_SECRET'],
    ])
  })

  it('fails closed before starting manifest server when relay lacks POST /webhooks/github unless --skip-relay-check is passed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-app-files-'))
    tempDirs.push(dir)

    let serverStarted = false
    const unsupportedRelayFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/health'))
        return new Response(JSON.stringify({ ok: true, connectedWorkers: 1 }), { status: 200 })
      if (url.endsWith('/webhooks/github') && init?.method === 'POST')
        return new Response('Not Found', { status: 404 })
      return new Response('{}', { status: 404 })
    }

    const rejected = await runGitHubAppCreate({
      relayUrl: 'https://old-relay.example.workers.dev',
      noOpen: true,
      secretsDir: dir,
      fetch: unsupportedRelayFetch,
      onReady: () => {
        serverStarted = true
      },
    })
    expect(rejected._tag).toBe('Err')
    if (rejected._tag === 'Err')
      expect(rejected.error.message).toContain('POST /webhooks/github')
    expect(serverStarted).toBe(false)

    // Probe detects webhook-capable relay when POST /webhooks/github returns 401 (signature check engaged).
    const probeByStatus = await probeRelayWebhookReadiness(
      'https://relay.example.workers.dev',
      async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/health'))
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        if (url.endsWith('/webhooks/github') && init?.method === 'POST')
          return new Response('Missing signature', { status: 401 })
        return new Response('{}', { status: 404 })
      },
    )
    expect(probeByStatus.status).toBe('supported')

    // With --skip-relay-check, pre-deploy setup writes 0600 secret files and prints copy-paste commands.
    const result = await runGitHubAppCreate({
      relayUrl: 'https://relay.example.workers.dev',
      noOpen: true,
      skipRelayCheck: true,
      secretsDir: dir,
      fetch: async () => new Response(JSON.stringify({
        id: 111222,
        slug: 'my-pulld',
        name: 'My Pulld',
        pem: '-----BEGIN RSA PRIVATE KEY-----\nSECRET_PEM\n-----END RSA PRIVATE KEY-----',
        webhook_secret: 'whsec_local_123',
        html_url: 'https://github.com/apps/my-pulld',
      }), { status: 201 }),
      onReady: (info) => {
        void globalThis.fetch(`http://127.0.0.1:${info.port}/callback?code=code_999&state=${info.state}`)
      },
    })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return
    expect(result.value.wranglerConfigured).toBe(false)
    expect(result.value.webhookReadiness).toBe('unverified')
    expect(formatAppCreateTextOutput(result.value)).toContain('POST /webhooks/github')
    expect(result.value.secretFiles).toBeDefined()
    expect(await readFile(result.value.secretFiles!.privateKeyPath, 'utf8')).toContain('SECRET_PEM')
    expect(await readFile(result.value.secretFiles!.webhookSecretPath, 'utf8')).toBe('whsec_local_123')
    expect(result.value.commands.join('\n')).toContain('wrangler secret put PULLD_APP_ID')
    expect(result.value.commands.join('\n')).toContain('wrangler secret put PULLD_APP_PRIVATE_KEY')
    expect(result.value.commands.join('\n')).toContain('wrangler secret put PULLD_WEBHOOK_SECRET')

    const supported = await probeRelayWebhookReadiness(
      'https://relay.example.workers.dev',
      async () => new Response(JSON.stringify({ ok: true, webhooksEnabled: true }), { status: 200 }),
    )
    expect(supported.status).toBe('supported')
    const unreachable = await probeRelayWebhookReadiness(
      'https://relay.example.workers.dev',
      async () => new Response('down', { status: 503 }),
    )
    expect(unreachable.status).toBe('unreachable')
    expect(unreachable.note).toContain('--skip-relay-check')
  })
})

describe('pulld doctor and agy visibility filtering', () => {
  it('hides agy unless detected ready or explicitly configured in profile.yaml', async () => {
    const statuses = [
      { kind: 'claude' as const, id: 'claude', ready: true, detail: 'Signed in' },
      { kind: 'codex' as const, id: 'codex', ready: false, detail: 'Not found' },
      { kind: 'agy' as const, id: 'agy', ready: false, detail: 'Not found' },
      { kind: 'opencode' as const, id: 'opencode', ready: false, detail: 'Not found' },
    ]
    expect(filterVisibleDriverStatuses(statuses).map(d => d.kind)).toEqual(['claude', 'codex', 'opencode'])
    expect(filterVisibleDriverStatuses(statuses, { agyExplicitlyConfigured: true }).map(d => d.kind)).toEqual([
      'claude',
      'codex',
      'agy',
      'opencode',
    ])

    const dir = await mkdtemp(join(tmpdir(), 'pulld-auth-agy-'))
    tempDirs.push(dir)
    const stdout: string[] = []
    const code = await runCli(['auth', '--json'], {
      env: { HOME: dir, XDG_CONFIG_HOME: dir },
      drivers: [
        stubDriver('claude', true, 'Ready'),
        stubDriver('codex', false, 'Missing'),
        stubDriver('agy', false, 'Missing'),
        stubDriver('opencode', false, 'Missing'),
      ],
      stdout: c => stdout.push(c),
      stderr: () => {},
    })
    expect(code).toBe(0)
    const parsed = JSON.parse(stdout.join('')) as { drivers: Array<{ kind: string }> }
    expect(parsed.drivers.map(d => d.kind)).toEqual(['claude', 'codex', 'opencode'])

    // When profile.yaml explicitly mentions agy, pulld auth surfaces it again.
    const profilePath = join(dir, 'profile.yaml')
    await writeFile(profilePath, 'defaultAgent: agy\n', 'utf8')
    const stdoutWithProfile: string[] = []
    await runCli(['auth', '--json'], {
      env: { HOME: dir, XDG_CONFIG_HOME: dir, PULLD_PROFILE: profilePath },
      drivers: [
        stubDriver('claude', true, 'Ready'),
        stubDriver('agy', false, 'Missing'),
      ],
      stdout: c => stdoutWithProfile.push(c),
      stderr: () => {},
    })
    const parsedWithProfile = JSON.parse(stdoutWithProfile.join('')) as { drivers: Array<{ kind: string }> }
    expect(parsedWithProfile.drivers.map(d => d.kind)).toEqual(['claude', 'agy'])
  })

  it('reports passing checks and concrete one-line remedies for failing checks in pulld doctor', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-doctor-'))
    tempDirs.push(dir)

    const passing = await runDoctor({
      relayUrl: 'https://relay.example.workers.dev',
      env: { HOME: dir, XDG_CONFIG_HOME: dir },
      nodeVersion: '24.2.0',
      drivers: [
        stubDriver('claude', true, 'Signed in'),
        {
          id: 'codex',
          probe: async () => ({ kind: 'codex', id: 'codex', ready: true, detail: 'Signed in', trustTiers: ['trusted'] }),
          run: async () => err({ _tag: 'Permanent', message: 'not implemented' }),
          resume: async () => err({ _tag: 'Permanent', message: 'not implemented' }),
        },
        stubDriver('agy', false, 'Missing'),
        stubDriver('opencode', false, 'Missing'),
      ],
      checkSandbox: () => ({ status: 'pass', detail: 'Bubblewrap ready.' }),
      fetch: async () => new Response(JSON.stringify({ ok: true, connectedWorkers: 1, activeJobs: 0 }), { status: 200 }),
    })
    expect(passing.ok).toBe(true)
    expect(formatDoctorReport(passing)).toMatch(/codex .*\n +The background service uses it for repairs only, not for reviews\./)
    // When Codex passes the no-shell self-probe (trustTiers includes 'untrusted'), doctor omits the repairs-only note.
    const reviewReadyReport = {
      ...passing,
      drivers: passing.drivers.map(d => d.kind === 'codex' ? { ...d, trustTiers: ['trusted', 'untrusted'] as Array<'trusted' | 'untrusted'> } : d),
    }
    expect(formatDoctorReport(reviewReadyReport)).not.toContain('repairs only')
    expect(passing.checks.every(c => c.status === 'pass')).toBe(true)
    expect(passing.drivers.map(d => d.kind)).toEqual(['claude', 'codex', 'opencode'])

    const out: string[] = []
    const failCode = await runCli(['doctor', '--relay', 'https://down.example.workers.dev'], {
      env: { HOME: dir, XDG_CONFIG_HOME: dir },
      nodeVersion: '20.11.0',
      drivers: [
        stubDriver('claude', false, 'Missing'),
        stubDriver('codex', false, 'Missing'),
        stubDriver('agy', false, 'Missing'),
        stubDriver('opencode', false, 'Missing'),
      ],
      checkSandbox: () => ({ status: 'warn', detail: 'bwrap unavailable', remedy: 'Install Bubblewrap.' }),
      fetch: async () => new Response('down', { status: 503 }),
      stdout: c => out.push(c),
      stderr: () => {},
    })
    expect(failCode).toBe(1)
    const rendered = out.join('')
    expect(rendered).toContain('[FAIL] Node.js:')
    expect(rendered).toContain('Fix: Install Node.js 24')
    expect(rendered).toContain('[FAIL] Agent providers:')
    expect(rendered).toContain('[WARN] OS sandbox:')
    expect(rendered).toContain('[FAIL] Relay health:')
    expect(rendered).not.toContain('agy')
  })
})
