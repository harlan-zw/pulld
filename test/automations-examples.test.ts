import type { StateIssueContext } from '../src/action.ts'
import type { AutomationProcessRunner } from '../src/automation.ts'
import { Buffer } from 'node:buffer'
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseScriptEnvInput, runActionFromEnv } from '../src/action.ts'
import { loadRepoToolModule, runAutomationModule } from '../src/automation.ts'
import { createPulldToolRegistry } from '../src/tools.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const tempDirs: string[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function makeStateIssue(stateKey: string, body = 'Tracking open issues.'): StateIssueContext {
  return {
    stateKey,
    number: 101,
    title: `${stateKey} tracker`,
    state: 'open',
    url: 'https://github.com/acme/site/issues/101',
    updatedAt: '2026-12-09T00:00:00Z',
    labels: ['pulld'],
    body,
    comments: [],
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function requestUrl(input: string | URL | Request): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
}

describe('parseScriptEnvInput', () => {
  it('parses multiline KEY=VALUE and JSON non-secret script settings', () => {
    const multiline = parseScriptEnvInput(`
      # Site settings
      NUXTSEO_ORIGIN=https://example.com
      EXCLUDE_VITALS="true"
      CLOUDFLARE_ACCOUNT_ID=acc_123
    `)
    expect(multiline).toEqual({
      _tag: 'Ok',
      value: {
        NUXTSEO_ORIGIN: 'https://example.com',
        EXCLUDE_VITALS: 'true',
        CLOUDFLARE_ACCOUNT_ID: 'acc_123',
      },
    })

    const json = parseScriptEnvInput('{"SENTRY_PROJECTS":"web,worker","VITALS_MIN_VIEWS":"250"}')
    expect(json).toEqual({
      _tag: 'Ok',
      value: {
        SENTRY_PROJECTS: 'web,worker',
        VITALS_MIN_VIEWS: '250',
      },
    })
  })

  it('rejects secret-like keys and reserved runtime variables', () => {
    for (const bad of [
      'NUXTSEO_TOKEN=abc',
      'API_SECRET=abc',
      'PATH=/tmp/evil',
      'NODE_OPTIONS=--require=evil.js',
      'LD_AUDIT=/tmp/evil.so',
      'GH_CONFIG_DIR=/tmp/gh',
      'GITHUB_TOKEN=ghp_1234',
      'INPUT_RELAY_URL=https://evil.example',
    ]) {
      const res = parseScriptEnvInput(bad)
      expect(res._tag).toBe('Err')
      if (res._tag === 'Err')
        expect(res.error._tag).toBe('Authorization')
    }
  })

  it('forwards INPUT_SCRIPT_ENV through runActionFromEnv into automation ctx.env', async () => {
    const wsDir = await createTempDir('pulld-script-env-')
    await writeFile(
      join(wsDir, 'env-check.ts'),
      `export default async function (ctx: { env?: Readonly<Record<string, string>> }) {
  if (ctx.env?.NUXTSEO_ORIGIN !== 'https://example.com' || ctx.env?.EXCLUDE_VITALS !== 'true')
    throw new Error('Missing expected script-env values')
  return null
}
`,
      'utf8',
    )

    const res = await runActionFromEnv({
      INPUT_RELAY_URL: 'https://relay.pulld.dev',
      GITHUB_REPOSITORY: 'acme/site',
      GITHUB_SHA: 'abcdef1234567890abcdef1234567890abcdef12',
      GITHUB_WORKSPACE: wsDir,
      INPUT_AUTOMATION_SCRIPT: 'env-check.ts',
      INPUT_SCRIPT_ENV: 'NUXTSEO_ORIGIN=https://example.com\nEXCLUDE_VITALS=true',
      INPUT_SKIP_SNAPSHOT: 'true',
      PULLD_CLIENT_TOKEN: 'static-client-token',
    }, {
      onLog: () => {},
    })

    expect(res._tag).toBe('Ok')
    if (res._tag === 'Ok')
      expect(res.value.status).toBe('neutral')
  })

  it('keeps scriptEnv on ctx.env without leaking it into gh subprocess environments', async () => {
    const wsDir = await createTempDir('pulld-script-env-iso-')
    await writeFile(
      join(wsDir, 'gh-iso.ts'),
      `export default async function (ctx: { env?: Readonly<Record<string, string>>, gh: { json: <T>(args: readonly string[]) => Promise<T> } }) {
  if (ctx.env?.CUSTOM_SCRIPT_SETTING !== 'visible-in-ctx')
    throw new Error('Expected scriptEnv on ctx.env')
  await ctx.gh.json(['run', 'list', '--limit', '1'])
  return null
}
`,
      'utf8',
    )

    let observedGhEnv: Record<string, string> | undefined
    const res = await runAutomationModule({
      scriptPath: 'gh-iso.ts',
      workspaceDir: wsDir,
      repository: 'acme/site',
      headSha: 'abc1234',
      githubToken: 'ghp_test_token_123456',
      scriptEnv: { CUSTOM_SCRIPT_SETTING: 'visible-in-ctx' },
      spawnProcess: async (req) => {
        observedGhEnv = req.env
        return { exitCode: 0, stdout: '[]', stderr: '', stdoutTruncated: false, stderrTruncated: false }
      },
    })

    expect(res._tag).toBe('Ok')
    expect(observedGhEnv).toBeDefined()
    expect(observedGhEnv?.CUSTOM_SCRIPT_SETTING).toBeUndefined()
  })
})

describe('examples/automations/sentry.ts', () => {
  const secret = 'sntrys_multi_project_secret_token_987654321'

  it('scans comma-separated SENTRY_PROJECTS, returns InvokeAgent, and closes state issue when all projects are empty', async () => {
    const requestedUrls: string[] = []
    let emptyAll = false

    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = requestUrl(input)
      requestedUrls.push(url)
      if (emptyAll)
        return jsonResponse([])
      if (url.includes('/projects/acme/web/issues/'))
        return jsonResponse([{ id: '1001', title: `Web crash ${secret}`, count: '14', culprit: 'app/page.vue' }])
      if (url.includes('/projects/acme/worker/issues/'))
        return jsonResponse([{ id: '2002', title: 'Worker timeout', count: '9', culprit: 'server/api.ts' }])
      return jsonResponse([])
    }

    const active = await runAutomationModule({
      scriptPath: 'examples/automations/sentry.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      env: { PATH: process.env.PATH, SENTRY_ORG: 'acme', SENTRY_PROJECTS: 'web, worker, web' },
      toolSecrets: { SENTRY_AUTH_TOKEN: secret },
      fetch: mockFetch,
    })

    expect(active._tag).toBe('Ok')
    if (active._tag === 'Ok') {
      expect(active.value.secrets).toEqual(['SENTRY_AUTH_TOKEN'])
      expect(active.value.tools.map(t => t.name)).toEqual(['sentry-issue'])
      expect(active.value.decision._tag).toBe('InvokeAgent')
      if (active.value.decision._tag === 'InvokeAgent') {
        expect(active.value.decision.allowedTools).toEqual(['sentry-issue'])
        expect(active.value.decision.allowedOutputs).toEqual(['propose_patch', 'upsert_issue', 'comment'])
        expect(active.value.decision.context?.projects).toEqual(['web', 'worker'])
        expect(Array.isArray(active.value.decision.context?.issues)).toBe(true)
        expect((active.value.decision.context?.issues as unknown[]).length).toBe(2)
        expect(JSON.stringify(active.value.decision.context)).not.toContain(secret)
      }
    }
    expect(requestedUrls.some(u => u.includes('/projects/acme/web/issues/'))).toBe(true)
    expect(requestedUrls.some(u => u.includes('/projects/acme/worker/issues/'))).toBe(true)

    emptyAll = true
    const closed = await runAutomationModule({
      scriptPath: 'examples/automations/sentry.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('sentry'),
      env: { PATH: process.env.PATH, SENTRY_ORG: 'acme', SENTRY_PROJECTS: 'web,worker' },
      toolSecrets: { SENTRY_AUTH_TOKEN: secret },
      fetch: mockFetch,
    })

    expect(closed._tag).toBe('Ok')
    if (closed._tag === 'Ok') {
      expect(closed.value.decision._tag).toBe('CloseStateIssue')
    }
  })

  it('does not leak SENTRY_AUTH_TOKEN on HTTP failure', async () => {
    const failed = await runAutomationModule({
      scriptPath: 'examples/automations/sentry.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      env: { PATH: process.env.PATH, SENTRY_PROJECT: 'web' },
      toolSecrets: { SENTRY_AUTH_TOKEN: secret },
      fetch: async () => new Response(`Unauthorized ${secret}`, { status: 401 }),
    })

    expect(failed._tag).toBe('Err')
    if (failed._tag === 'Err')
      expect(failed.error.message).not.toContain(secret)
  })
})

describe('examples/automations/seo-review.ts', () => {
  const token = 'nseo_secret_token_alpha_99999'

  it('validates exported tool metadata via loadRepoToolModule', async () => {
    const loaded = await loadRepoToolModule({
      scriptPath: 'examples/automations/seo-review.ts',
      workspaceDir: REPO_ROOT,
    })
    expect(loaded._tag).toBe('Ok')
    if (loaded._tag === 'Ok') {
      expect(loaded.value.secrets).toEqual(['NUXTSEO_TOKEN'])
      expect(loaded.value.tools.map(t => t.name)).toEqual(['nuxtseo-action-show'])
    }
  })

  it('filters vitals actions when EXCLUDE_VITALS=true, runs zero-token skip/close, and brokers nuxtseo-action-show', async () => {
    let actionRows = [
      { id: 'act_cwv', findingType: 'cwv-poor', label: 'Fix poor LCP', diagnosis: 'Slow hero', effort: 'M' },
      { id: 'act_404', findingType: 'broken-internal-link', label: 'Fix 404s', diagnosis: `Dead links ${token}`, effort: 'S' },
    ]

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = requestUrl(input)
      const auth = new Headers(init?.headers).get('authorization')
      expect(auth).toBe(`Bearer ${token}`)
      if (url.endsWith('/api/v1/sites')) {
        return jsonResponse({
          data: { rows: [{ id: 'site_123', url: 'https://example.com/' }] },
        })
      }
      if (url.includes('/api/v1/sites/site_123/actions/act_404')) {
        return jsonResponse({
          data: {
            id: 'act_404',
            workPrompt: `Fix broken links without leaking ${token}`,
            evidenceGroups: [{ items: [{ url: 'https://example.com/old' }] }],
          },
        })
      }
      if (url.includes('/api/v1/sites/site_123/actions')) {
        return jsonResponse({
          data: { rows: actionRows, page: { total: actionRows.length } },
        })
      }
      return jsonResponse({ error: 'not found' }, 404)
    }

    const invokeRes = await runAutomationModule({
      scriptPath: 'examples/automations/seo-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      env: { PATH: process.env.PATH, NUXTSEO_ORIGIN: 'https://example.com', EXCLUDE_VITALS: 'true' },
      toolSecrets: { NUXTSEO_TOKEN: token },
      fetch: mockFetch,
    })

    expect(invokeRes._tag).toBe('Ok')
    if (invokeRes._tag === 'Ok') {
      expect(invokeRes.value.decision._tag).toBe('InvokeAgent')
      if (invokeRes.value.decision._tag === 'InvokeAgent') {
        expect(invokeRes.value.decision.allowedTools).toEqual(['nuxtseo-action-show'])
        expect(invokeRes.value.decision.allowedOutputs).toEqual(['propose_patch', 'upsert_issue', 'comment'])
        expect(invokeRes.value.decision.context?.excludedVitalsCount).toBe(1)
        const actions = invokeRes.value.decision.context?.actions as Array<{ id: string }>
        expect(actions.map(a => a.id)).toEqual(['act_404'])
        expect(JSON.stringify(invokeRes.value.decision.context)).not.toContain(token)
      }

      const registry = createPulldToolRegistry(invokeRes.value.tools)
      const toolOut = await registry.execute('nuxtseo-action-show', { 'action-id': 'act_404' }, {
        repository: 'acme/site',
        workspaceDir: REPO_ROOT,
        env: { PATH: process.env.PATH, NUXTSEO_ORIGIN: 'https://example.com' },
        toolSecrets: { NUXTSEO_TOKEN: token },
        fetch: mockFetch,
      })
      expect(toolOut.ok).toBe(true)
      if (toolOut.ok) {
        expect(toolOut.output).toContain('act_404')
        expect(toolOut.output).not.toContain(token)
      }

      // Rejects undeclared cross-site override argument
      const crossSite = await registry.execute('nuxtseo-action-show', { 'action-id': 'act_404', 'site-id': 'site_other' }, {
        repository: 'acme/site',
        workspaceDir: REPO_ROOT,
        env: { PATH: process.env.PATH, NUXTSEO_ORIGIN: 'https://example.com' },
        toolSecrets: { NUXTSEO_TOKEN: token },
        fetch: mockFetch,
      })
      expect(crossSite.ok).toBe(false)
    }

    // Paging past a page of excluded CWV actions finds page-2 SEO actions instead of closing the issue
    const pagedRes = await runAutomationModule({
      scriptPath: 'examples/automations/seo-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('seo-review'),
      env: { PATH: process.env.PATH, NUXTSEO_SITE_ID: 'site_123', EXCLUDE_VITALS: 'true' },
      toolSecrets: { NUXTSEO_TOKEN: token },
      fetch: async (input) => {
        const url = requestUrl(input)
        if (url.includes('offset=0')) {
          return jsonResponse({
            data: {
              rows: [{ id: 'act_cwv_only', findingType: 'cwv-poor', label: 'CWV' }],
              page: { total: 2, hasMore: true },
            },
          })
        }
        return jsonResponse({
          data: {
            rows: [{ id: 'act_page2_seo', findingType: 'missing-canonical', label: 'Fix canonical' }],
            page: { total: 2, hasMore: false },
          },
        })
      },
    })
    expect(pagedRes._tag).toBe('Ok')
    if (pagedRes._tag === 'Ok') {
      expect(pagedRes.value.decision._tag).toBe('InvokeAgent')
      if (pagedRes.value.decision._tag === 'InvokeAgent') {
        const actions = pagedRes.value.decision.context?.actions as Array<{ id: string }>
        expect(actions.map(a => a.id)).toEqual(['act_page2_seo'])
      }
    }

    // Only CWV actions left while EXCLUDE_VITALS=true -> zero-token Skip or CloseStateIssue
    actionRows = [{ id: 'act_cwv', findingType: 'cwv-poor', label: 'Fix poor LCP', diagnosis: 'Slow hero', effort: 'M' }]
    const skipRes = await runAutomationModule({
      scriptPath: 'examples/automations/seo-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      env: { PATH: process.env.PATH, NUXTSEO_ORIGIN: 'https://example.com', EXCLUDE_VITALS: 'true' },
      toolSecrets: { NUXTSEO_TOKEN: token },
      fetch: mockFetch,
    })
    expect(skipRes._tag).toBe('Ok')
    if (skipRes._tag === 'Ok')
      expect(skipRes.value.decision).toEqual({ _tag: 'Skip' })

    const closeRes = await runAutomationModule({
      scriptPath: 'examples/automations/seo-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('seo-review'),
      env: { PATH: process.env.PATH, NUXTSEO_ORIGIN: 'https://example.com', EXCLUDE_VITALS: 'true' },
      toolSecrets: { NUXTSEO_TOKEN: token },
      fetch: mockFetch,
    })
    expect(closeRes._tag).toBe('Ok')
    if (closeRes._tag === 'Ok')
      expect(closeRes.value.decision._tag).toBe('CloseStateIssue')
  })

  it('scrubs secrets on NuxtSEO API error', async () => {
    const errRes = await runAutomationModule({
      scriptPath: 'examples/automations/seo-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      env: { PATH: process.env.PATH, NUXTSEO_SITE_ID: 'site_123' },
      toolSecrets: { NUXTSEO_TOKEN: token },
      fetch: async () => new Response(`denied ${token}`, { status: 403 }),
    })
    expect(errRes._tag).toBe('Err')
    if (errRes._tag === 'Err')
      expect(errRes.error.message).not.toContain(token)
  })
})

describe('examples/automations/vitals-review.ts', () => {
  const token = 'nseo_vitals_secret_token_54321'

  it('skips healthy or low-traffic/noisy series with 0 tokens, and invokes on poor field views or persistent lab drop', async () => {
    let fieldFindings: unknown[] = [
      // Below default 200 views threshold -> ignored
      { metric: 'lcp', severity: 'poor', p75: 4500, route: '/rare', selector: 'img.hero', estimatedViews: 50 },
      // Needs improvement, not poor -> ignored
      { metric: 'cls', severity: 'needs-improvement', p75: 0.15, route: '/', selector: 'header', estimatedViews: 2000 },
    ]
    let scans: unknown[] = [
      // Single mobile spike (Suspect, not persistent) + desktop fast (never mixed!)
      { id: 's1', url: 'https://example.com/', strategy: 'mobile', status: 'complete', lighthouseVersion: '12.0.0', lcp: 2100, tbt: 120, cls: 0.02, completedAt: '2026-12-01T00:00:00Z' },
      { id: 's2', url: 'https://example.com/', strategy: 'mobile', status: 'complete', lighthouseVersion: '12.0.0', lcp: 2200, tbt: 110, cls: 0.02, completedAt: '2026-12-02T00:00:00Z' },
      { id: 's3', url: 'https://example.com/', strategy: 'mobile', status: 'complete', lighthouseVersion: '12.0.0', lcp: 4800, tbt: 130, cls: 0.02, completedAt: '2026-12-03T00:00:00Z' },
      { id: 's4', url: 'https://example.com/', strategy: 'desktop', status: 'complete', lighthouseVersion: '12.0.0', lcp: 900, tbt: 50, cls: 0.01, completedAt: '2026-12-04T00:00:00Z' },
    ]

    let ghCalls = 0
    const mockSpawn: AutomationProcessRunner = async (req) => {
      ghCalls++
      expect(req.command).toBe('gh')
      return {
        exitCode: 0,
        stdout: JSON.stringify([
          { databaseId: 77, workflowName: 'Deploy', headSha: 'deadbeef1234', createdAt: '2026-12-03T01:00:00Z', url: 'https://github.com/acme/site/actions/runs/77' },
        ]),
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
      }
    }

    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = requestUrl(input)
      if (url.includes('/vitals/findings'))
        return jsonResponse({ data: { source: 'cloudflare', findings: fieldFindings } })
      if (url.includes('/performance/scans/s4_poor'))
        return jsonResponse({ data: { id: 's4_poor', lcpElement: `img.hero ${token}` } })
      if (url.includes('/performance/scans'))
        return jsonResponse({ data: { scans } })
      return jsonResponse({ error: 'not found' }, 404)
    }

    const healthy = await runAutomationModule({
      scriptPath: 'examples/automations/vitals-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      githubToken: 'ghp_test_token_123456',
      env: { PATH: process.env.PATH, NUXTSEO_SITE_ID: 'site_123' },
      toolSecrets: { NUXTSEO_TOKEN: token },
      fetch: mockFetch,
      spawnProcess: mockSpawn,
    })
    expect(healthy._tag).toBe('Ok')
    if (healthy._tag === 'Ok')
      expect(healthy.value.decision).toEqual({ _tag: 'Skip' })
    expect(ghCalls).toBe(0)

    const closed = await runAutomationModule({
      scriptPath: 'examples/automations/vitals-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('vitals-review'),
      env: { PATH: process.env.PATH, NUXTSEO_SITE_ID: 'site_123' },
      toolSecrets: { NUXTSEO_TOKEN: token },
      fetch: mockFetch,
      spawnProcess: mockSpawn,
    })
    expect(closed._tag).toBe('Ok')
    if (closed._tag === 'Ok')
      expect(closed.value.decision._tag).toBe('CloseStateIssue')

    // Now add high-traffic Poor field finding + 2 consecutive Poor lab scans -> InvokeAgent
    fieldFindings = [
      { metric: 'lcp', severity: 'poor', p75: 4300, route: '/blog', selector: 'main > img.hero', estimatedViews: 420 },
    ]
    scans = [
      { id: 's1', url: 'https://example.com/', strategy: 'mobile', status: 'complete', lighthouseVersion: '12.0.0', lcp: 2000, tbt: 100, cls: 0.01, completedAt: '2026-12-01T00:00:00Z' },
      { id: 's2', url: 'https://example.com/', strategy: 'mobile', status: 'complete', lighthouseVersion: '12.0.0', lcp: 2100, tbt: 100, cls: 0.01, completedAt: '2026-12-02T00:00:00Z' },
      { id: 's3_poor', url: 'https://example.com/', strategy: 'mobile', status: 'complete', lighthouseVersion: '12.0.0', lcp: 4400, tbt: 110, cls: 0.01, completedAt: '2026-12-03T00:00:00Z' },
      { id: 's4_poor', url: 'https://example.com/', strategy: 'mobile', status: 'complete', lighthouseVersion: '12.0.0', lcp: 4600, tbt: 120, cls: 0.01, completedAt: '2026-12-04T00:00:00Z' },
    ]

    const invoke = await runAutomationModule({
      scriptPath: 'examples/automations/vitals-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      githubToken: 'ghp_test_token_123456',
      env: { PATH: process.env.PATH, NUXTSEO_SITE_ID: 'site_123' },
      toolSecrets: { NUXTSEO_TOKEN: token },
      fetch: mockFetch,
      spawnProcess: mockSpawn,
    })

    expect(invoke._tag).toBe('Ok')
    if (invoke._tag === 'Ok') {
      expect(invoke.value.secrets).toEqual(['NUXTSEO_TOKEN'])
      expect(invoke.value.tools.map(t => t.name)).toEqual(['nuxtseo-scan-show'])
      expect(invoke.value.decision._tag).toBe('InvokeAgent')
      if (invoke.value.decision._tag === 'InvokeAgent') {
        expect(invoke.value.decision.allowedTools).toEqual(['nuxtseo-scan-show'])
        expect(invoke.value.decision.allowedOutputs).toEqual(['propose_patch', 'upsert_issue', 'comment'])
        expect((invoke.value.decision.context?.fieldFindings as unknown[]).length).toBe(1)
        expect((invoke.value.decision.context?.labFindings as unknown[]).length).toBe(1)
        expect((invoke.value.decision.context?.recentDeploys as unknown[]).length).toBe(1)
      }

      const registry = createPulldToolRegistry(invoke.value.tools)
      const toolOut = await registry.execute('nuxtseo-scan-show', { 'scan-id': 's4_poor' }, {
        repository: 'acme/site',
        workspaceDir: REPO_ROOT,
        env: { PATH: process.env.PATH, NUXTSEO_SITE_ID: 'site_123' },
        toolSecrets: { NUXTSEO_TOKEN: token },
        fetch: mockFetch,
      })
      expect(toolOut.ok).toBe(true)
      if (toolOut.ok) {
        expect(toolOut.output).toContain('s4_poor')
        expect(toolOut.output).not.toContain(token)
      }
    }
    expect(ghCalls).toBe(1)
  })

  it('detects persistent lab-drop below Poor threshold and scrubs secrets on API error', async () => {
    const scans = [
      { id: 's1', url: 'https://example.com/docs', strategy: 'mobile', status: 'complete', lighthouseVersion: '12.0.0', lcp: 1500, tbt: 80, cls: 0.01, completedAt: '2026-12-01T00:00:00Z' },
      { id: 's2', url: 'https://example.com/docs', strategy: 'mobile', status: 'complete', lighthouseVersion: '12.0.0', lcp: 1550, tbt: 85, cls: 0.01, completedAt: '2026-12-02T00:00:00Z' },
      { id: 's3', url: 'https://example.com/docs', strategy: 'mobile', status: 'complete', lighthouseVersion: '12.0.0', lcp: 2600, tbt: 90, cls: 0.01, completedAt: '2026-12-03T00:00:00Z' },
      { id: 's4', url: 'https://example.com/docs', strategy: 'mobile', status: 'complete', lighthouseVersion: '12.0.0', lcp: 2700, tbt: 95, cls: 0.01, completedAt: '2026-12-04T00:00:00Z' },
    ]

    const dropRes = await runAutomationModule({
      scriptPath: 'examples/automations/vitals-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      env: { PATH: process.env.PATH, NUXTSEO_SITE_ID: 'site_123' },
      toolSecrets: { NUXTSEO_TOKEN: token },
      fetch: async (input) => {
        const url = requestUrl(input)
        if (url.includes('/vitals/findings'))
          return jsonResponse({ data: { source: 'cloudflare', findings: [] } })
        return jsonResponse({ data: { scans } })
      },
    })
    expect(dropRes._tag).toBe('Ok')
    if (dropRes._tag === 'Ok' && dropRes.value.decision._tag === 'InvokeAgent') {
      const lab = dropRes.value.decision.context?.labFindings as Array<{ kind: string, page: string, metric: string }>
      expect(lab.length).toBe(1)
      expect(lab[0]?.kind).toBe('lab-drop')
      expect(lab[0]?.page).toBe('/docs')
      expect(lab[0]?.metric).toBe('lcp')
    }

    const errRes = await runAutomationModule({
      scriptPath: 'examples/automations/vitals-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      env: { PATH: process.env.PATH, NUXTSEO_SITE_ID: 'site_123' },
      toolSecrets: { NUXTSEO_TOKEN: token },
      fetch: async () => new Response(`fail ${token}`, { status: 500 }),
    })
    expect(errRes._tag).toBe('Err')
    if (errRes._tag === 'Err')
      expect(errRes.error.message).not.toContain(token)
  })
})

describe('examples/automations/d1-query-review.ts', () => {
  const cfToken = 'cf_secret_d1_api_token_abcdef123456'

  it('compares 7d vs prior 7d aggregates via HTTP with uint64 limit, strips SQL literals and comments, enforces database scope, and exposes cf-d1-query-summary', async () => {
    let currentRowsRead = 12_000
    const priorRowsRead = 11_000
    let writeViolation = false
    const observedGraphqlQueries: string[] = []

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = requestUrl(input)
      if (url.includes('/d1/database')) {
        return jsonResponse({
          success: true,
          result: [
            { uuid: 'db-prod-1', name: 'app-prod' },
            { uuid: 'db-preview-1', name: 'app-preview' },
          ],
          result_info: { total_pages: 1 },
        })
      }
      if (url.endsWith('/graphql')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { query?: string, variables?: { dateStart?: string, databaseId?: string } }
        const queryText = parsed.query ?? ''
        observedGraphqlQueries.push(queryText)
        expect(queryText).toContain('$limit: uint64!')
        expect(queryText).not.toContain('$limit: Int!')
        expect(parsed.variables?.databaseId).toBe('db-prod-1')
        const isCurrent = parsed.variables?.dateStart === '2026-12-03'
        if (writeViolation && queryText.includes('sum_rowsWritten_DESC')) {
          return jsonResponse({
            data: {
              viewer: {
                accounts: [{
                  d1QueriesAdaptiveGroups: [{
                    dimensions: {
                      databaseId: 'db-prod-1',
                      query: `INSERT INTO audit_log /* customer-note-secret */ VALUES ('bob@example.com', 99) -- inline-pii`,
                    },
                    count: 500,
                    sum: {
                      rowsRead: 100,
                      rowsWritten: isCurrent ? 250_000 : 1_000,
                      queryDurationMs: 500,
                    },
                  }],
                }],
              },
            },
          })
        }
        return jsonResponse({
          data: {
            viewer: {
              accounts: [{
                d1QueriesAdaptiveGroups: [{
                  dimensions: {
                    databaseId: 'db-prod-1',
                    query: `SELECT * FROM users /* pii-comment */ WHERE email = 'alice@example.com' AND tenant_id = 42 AND balance = 1_000_000 AND hash = X'DEADBEEF' -- tail-secret`,
                  },
                  count: 250,
                  sum: {
                    rowsRead: isCurrent ? currentRowsRead : priorRowsRead,
                    rowsWritten: 50,
                    queryDurationMs: isCurrent ? 900 : 850,
                  },
                }],
              }],
            },
          },
        })
      }
      return jsonResponse({ error: 'unexpected' }, 404)
    }

    const baseEnv = {
      PATH: process.env.PATH,
      CLOUDFLARE_ACCOUNT_ID: 'acc_123',
      D1_AS_OF_DATE: '2026-12-10',
    }

    const healthy = await runAutomationModule({
      scriptPath: 'examples/automations/d1-query-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      env: baseEnv,
      toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken },
      fetch: mockFetch,
    })
    expect(healthy._tag).toBe('Ok')
    if (healthy._tag === 'Ok')
      expect(healthy.value.decision).toEqual({ _tag: 'Skip' })

    const closed = await runAutomationModule({
      scriptPath: 'examples/automations/d1-query-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('d1-query-review'),
      env: baseEnv,
      toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken },
      fetch: mockFetch,
    })
    expect(closed._tag).toBe('Ok')
    if (closed._tag === 'Ok')
      expect(closed.value.decision._tag).toBe('CloseStateIssue')

    // Simulate a 3x rowsRead regression + write-ranking-only violation -> InvokeAgent with SQL literals & comments stripped
    currentRowsRead = 35_000
    writeViolation = true
    const regressed = await runAutomationModule({
      scriptPath: 'examples/automations/d1-query-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      env: baseEnv,
      toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken },
      fetch: mockFetch,
    })
    expect(regressed._tag).toBe('Ok')
    if (regressed._tag === 'Ok') {
      expect(regressed.value.secrets).toEqual(['CLOUDFLARE_API_TOKEN'])
      expect(regressed.value.tools.map(t => t.name)).toEqual(['cf-d1-query-summary'])
      expect(regressed.value.decision._tag).toBe('InvokeAgent')
      if (regressed.value.decision._tag === 'InvokeAgent') {
        expect(regressed.value.decision.allowedTools).toEqual(['cf-d1-query-summary'])
        const serialized = JSON.stringify(regressed.value.decision.context)
        expect(serialized).not.toContain('alice@example.com')
        expect(serialized).not.toContain('bob@example.com')
        expect(serialized).not.toContain('pii-comment')
        expect(serialized).not.toContain('tail-secret')
        expect(serialized).not.toContain('customer-note-secret')
        expect(serialized).not.toContain('inline-pii')
        expect(serialized).not.toContain('DEADBEEF')
        expect(serialized).not.toContain('1_000_000')
        expect(serialized).not.toContain('000_000')
        expect(serialized).not.toContain(cfToken)
        expect(serialized).toContain('email = \'?\'')
        expect(serialized).toContain('tenant_id = ?')
        expect(serialized).toContain('high-rows-written')
        expect(serialized).not.toContain('db-preview-1')
      }

      const registry = createPulldToolRegistry(regressed.value.tools)
      const toolOut = await registry.execute('cf-d1-query-summary', { 'database-id': 'db-prod-1', 'days': 7 }, {
        repository: 'acme/site',
        workspaceDir: REPO_ROOT,
        env: baseEnv,
        toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken },
        fetch: mockFetch,
      })
      expect(toolOut.ok).toBe(true)
      if (toolOut.ok) {
        expect(toolOut.output).toContain('db-prod-1')
        expect(toolOut.output).not.toContain('alice@example.com')
        expect(toolOut.output).not.toContain('pii-comment')
        expect(toolOut.output).not.toContain(cfToken)
      }

      // Rejects out-of-scope preview database in brokered tool
      const outOfScope = await registry.execute('cf-d1-query-summary', { 'database-id': 'db-preview-1', 'days': 7 }, {
        repository: 'acme/site',
        workspaceDir: REPO_ROOT,
        env: baseEnv,
        toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken },
        fetch: mockFetch,
      })
      expect(outOfScope.ok).toBe(false)
    }
    expect(observedGraphqlQueries.some(q => q.includes('sum_rowsWritten_DESC'))).toBe(true)
    expect(observedGraphqlQueries.some(q => q.includes('sum_queryDurationMs_DESC'))).toBe(true)
  })

  it('fails without leaking CLOUDFLARE_API_TOKEN when API returns an error', async () => {
    const failed = await runAutomationModule({
      scriptPath: 'examples/automations/d1-query-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      env: { PATH: process.env.PATH, CLOUDFLARE_ACCOUNT_ID: 'acc_123' },
      toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken },
      fetch: async () => new Response(`bad token ${cfToken}`, { status: 401 }),
    })
    expect(failed._tag).toBe('Err')
    if (failed._tag === 'Err')
      expect(failed.error.message).not.toContain(cfToken)
  })
})

describe('examples/automations/perf-review.ts', () => {
  interface PerfSampleInput {
    headMin: number
    parentMin: number
    deltaPercent: number
    controlPercent: number
    verified?: boolean
    kind?: string
    commit?: string
    parentCommit?: string | null
    gitParentCommit?: string | null
    rawPayload?: string | Record<string, unknown>
    extraBenchmarks?: Array<Record<string, unknown>>
  }

  interface PerfMockOptions {
    missingNotesRef?: boolean
    trailingUnmeasuredCommits?: Array<{ sha: string, parentSha: string }>
    compareResponses?: Record<string, { status: string, files?: Array<{ filename?: string, previous_filename?: string }> } | 'error'>
  }

  function shaForIndex(idx: number): string {
    return (idx + 1).toString(16).padStart(40, '0')
  }

  function buildPerfMockSpawn(
    samples: PerfSampleInput[],
    options: PerfMockOptions = {},
  ): AutomationProcessRunner {
    const commits = samples.map((sample, idx) => {
      const defaultParent = idx > 0 ? shaForIndex(idx - 1) : '0'.repeat(40)
      const gitParent = sample.gitParentCommit !== undefined
        ? sample.gitParentCommit
        : (sample.parentCommit === undefined ? defaultParent : sample.parentCommit)
      return {
        sha: shaForIndex(idx),
        parents: gitParent ? [{ sha: gitParent }] : [],
      }
    })
    const allCommits = [
      ...commits,
      ...(options.trailingUnmeasuredCommits ?? []).map(item => ({
        sha: item.sha,
        parents: [{ sha: item.parentSha }],
      })),
    ]
    // GitHub commits API returns newest first
    const newestFirst = [...allCommits].reverse()
    const treeEntries = commits.map((c, idx) => ({
      path: `${c.sha.slice(0, 2)}/${c.sha.slice(2)}`,
      type: 'blob',
      sha: `blob${idx}`.padEnd(40, 'a'),
    }))
    const blobContentBySha = new Map<string, string>()
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i]!
      let serialized: string
      if (typeof sample.rawPayload === 'string') {
        serialized = sample.rawPayload
      }
      else if (sample.rawPayload) {
        serialized = JSON.stringify(sample.rawPayload)
      }
      else {
        const defaultParent = i > 0 ? commits[i - 1]!.sha : '0'.repeat(40)
        const payload = {
          harness: 1,
          commit: sample.commit ?? commits[i]!.sha,
          parentCommit: sample.parentCommit === undefined ? defaultParent : sample.parentCommit,
          measuredAt: `2026-12-${String(i + 1).padStart(2, '0')}T00:00:00Z`,
          benchmarks: [
            {
              id: 'engine/decode-parquet',
              kind: sample.kind ?? 'time',
              unit: sample.kind === 'count' ? 'count' : 'ms',
              head: { min: sample.headMin, median: sample.headMin },
              parent: { min: sample.parentMin, median: sample.parentMin },
              control: { min: sample.headMin, median: sample.headMin },
              deltaPercent: sample.deltaPercent,
              controlPercent: sample.controlPercent,
              verified: sample.verified ?? true,
            },
            ...(sample.extraBenchmarks ?? []),
          ],
        }
        serialized = JSON.stringify(payload)
      }
      blobContentBySha.set(
        treeEntries[i]!.sha,
        Buffer.from(serialized, 'utf8').toString('base64'),
      )
    }

    return async (req) => {
      const endpoint = req.args[1] ?? ''
      if (endpoint.endsWith('/git/ref/notes/perf')) {
        if (options.missingNotesRef) {
          return { exitCode: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)', stdoutTruncated: false, stderrTruncated: false }
        }
        return { exitCode: 0, stdout: JSON.stringify({ object: { sha: 'c'.repeat(40) } }), stderr: '', stdoutTruncated: false, stderrTruncated: false }
      }
      if (endpoint.includes('/git/commits/')) {
        return { exitCode: 0, stdout: JSON.stringify({ tree: { sha: 'd'.repeat(40) } }), stderr: '', stdoutTruncated: false, stderrTruncated: false }
      }
      if (endpoint.includes('/git/trees/')) {
        return { exitCode: 0, stdout: JSON.stringify({ tree: treeEntries }), stderr: '', stdoutTruncated: false, stderrTruncated: false }
      }
      if (endpoint.includes('/commits?per_page=')) {
        return { exitCode: 0, stdout: JSON.stringify(newestFirst), stderr: '', stdoutTruncated: false, stderrTruncated: false }
      }
      if (endpoint.includes('/git/blobs/')) {
        const blobSha = endpoint.split('/git/blobs/')[1] ?? ''
        return {
          exitCode: 0,
          stdout: JSON.stringify({ encoding: 'base64', content: blobContentBySha.get(blobSha) ?? '' }),
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
        }
      }
      if (endpoint.includes('/compare/')) {
        const range = endpoint.split('/compare/')[1] ?? ''
        const response = options.compareResponses?.[range]
        if (!response || response === 'error') {
          return { exitCode: 1, stdout: '', stderr: `compare failed for ${range}`, stdoutTruncated: false, stderrTruncated: false }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify(response),
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
        }
      }
      return { exitCode: 1, stdout: '', stderr: `unexpected endpoint ${endpoint}`, stdoutTruncated: false, stderrTruncated: false }
    }
  }

  it('skips missing notes ref, short series, noisy series, and steady series with 0 tokens', async () => {
    const missing = await runAutomationModule({
      scriptPath: 'examples/automations/perf-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: 'abc1234',
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn([], { missingNotesRef: true }),
    })
    expect(missing._tag).toBe('Ok')
    if (missing._tag === 'Ok') {
      expect(missing.value.secrets).toEqual([])
      expect(missing.value.decision).toEqual({ _tag: 'Skip' })
    }

    // Short series (< 10 measurements) -> Skip without closing an open stateIssue
    const shortSamples = Array.from({ length: 6 }, () => ({ headMin: 120, parentMin: 100, deltaPercent: 20, controlPercent: 1 }))
    const shortRes = await runAutomationModule({
      scriptPath: 'examples/automations/perf-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('perf-review'),
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn(shortSamples),
    })
    expect(shortRes._tag).toBe('Ok')
    if (shortRes._tag === 'Ok')
      expect(shortRes.value.decision).toEqual({ _tag: 'Skip' })

    // Noisy oscillating series (|deltaPercent| <= 2 * controlPercent = 12% and zero net drift) -> CloseStateIssue when stateIssue open
    const noisySamples = Array.from({ length: 10 }, (_, idx) => ({
      headMin: idx % 2 === 0 ? 108 : 100,
      parentMin: idx % 2 === 0 ? 100 : 108,
      deltaPercent: idx % 2 === 0 ? 8 : -7.4,
      controlPercent: 6,
    }))
    const noisyRes = await runAutomationModule({
      scriptPath: 'examples/automations/perf-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('perf-review'),
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn(noisySamples),
    })
    expect(noisyRes._tag).toBe('Ok')
    if (noisyRes._tag === 'Ok')
      expect(noisyRes.value.decision._tag).toBe('CloseStateIssue')
  })

  it('detects confirmed >= 3 consecutive regression on >= 10 usable measurements and forbids mutating perf/**', async () => {
    const samples = [
      ...Array.from({ length: 7 }, () => ({ headMin: 100, parentMin: 100, deltaPercent: 0.2, controlPercent: 1.0 })),
      { headMin: 118, parentMin: 100, deltaPercent: 18, controlPercent: 1.0 },
      { headMin: 119, parentMin: 118, deltaPercent: 0.8, controlPercent: 1.0 },
      { headMin: 117, parentMin: 119, deltaPercent: -1.6, controlPercent: 1.0 },
    ]

    const res = await runAutomationModule({
      scriptPath: 'examples/automations/perf-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: 'abc1234',
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn(samples),
    })

    expect(res._tag).toBe('Ok')
    if (res._tag === 'Ok') {
      expect(res.value.decision._tag).toBe('InvokeAgent')
      if (res.value.decision._tag === 'InvokeAgent') {
        expect(res.value.decision.prompt).toContain('perf/**')
        expect(res.value.decision.prompt).toContain('scripts/perf/**')
        expect(res.value.decision.allowedOutputs).toEqual(['propose_patch', 'upsert_issue', 'comment'])
        const regressions = res.value.decision.context?.regressions as Array<{ benchmarkId: string, consecutiveCount: number, deltaPercent: number }>
        expect(regressions.length).toBe(1)
        expect(regressions[0]?.benchmarkId).toBe('engine/decode-parquet')
        expect(regressions[0]?.consecutiveCount).toBe(3)
        expect(regressions[0]?.deltaPercent).toBe(18)
      }
    }
  })

  it('compounds paired deltas across runner speed changes for persistence, recovery, and drift', async () => {
    // Regression persists on a faster runner (raw headMin 80 < onset parentMin 100, paired deltaPercent 0%) -> InvokeAgent
    const persistentOnFasterRunner = [
      ...Array.from({ length: 7 }, () => ({ headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1 })),
      { headMin: 120, parentMin: 100, deltaPercent: 20, controlPercent: 1 },
      { headMin: 80, parentMin: 80, deltaPercent: 0, controlPercent: 1 },
      { headMin: 82, parentMin: 82, deltaPercent: 0, controlPercent: 1 },
    ]
    const fasterRunnerRes = await runAutomationModule({
      scriptPath: 'examples/automations/perf-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: 'abc1234',
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn(persistentOnFasterRunner),
    })
    expect(fasterRunnerRes._tag).toBe('Ok')
    if (fasterRunnerRes._tag === 'Ok') {
      expect(fasterRunnerRes.value.decision._tag).toBe('InvokeAgent')
      if (fasterRunnerRes.value.decision._tag === 'InvokeAgent') {
        const regressions = fasterRunnerRes.value.decision.context?.regressions as Array<{ attributedCommit: string, consecutiveCount: number }>
        expect(regressions).toHaveLength(1)
        expect(regressions[0]?.attributedCommit).toBe(shaForIndex(7))
        expect(regressions[0]?.consecutiveCount).toBe(3)
      }
    }

    // Recovery on a slower runner (raw headMin 120 > onset parentMin 100, paired deltaPercent -20% brings cumulative delta to -4%) -> Skip
    const recoveredOnSlowerRunner = [
      ...Array.from({ length: 7 }, () => ({ headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1 })),
      { headMin: 120, parentMin: 100, deltaPercent: 20, controlPercent: 1 },
      { headMin: 120, parentMin: 150, deltaPercent: -20, controlPercent: 1 },
      { headMin: 125, parentMin: 125, deltaPercent: 0, controlPercent: 1 },
    ]
    const slowerRunnerRes = await runAutomationModule({
      scriptPath: 'examples/automations/perf-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: 'abc1234',
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn(recoveredOnSlowerRunner),
    })
    expect(slowerRunnerRes._tag).toBe('Ok')
    if (slowerRunnerRes._tag === 'Ok')
      expect(slowerRunnerRes.value.decision).toEqual({ _tag: 'Skip' })

    // Regressed for 3 commits then recovered -> Skip
    const recoveredSamples = [
      ...Array.from({ length: 4 }, () => ({ headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1 })),
      { headMin: 120, parentMin: 100, deltaPercent: 20, controlPercent: 1 },
      { headMin: 120, parentMin: 120, deltaPercent: 0, controlPercent: 1 },
      { headMin: 120, parentMin: 120, deltaPercent: 0, controlPercent: 1 },
      { headMin: 100, parentMin: 120, deltaPercent: -16.7, controlPercent: 1 },
      { headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1 },
      { headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1 },
    ]
    const recovered = await runAutomationModule({
      scriptPath: 'examples/automations/perf-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: 'abc1234',
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn(recoveredSamples),
    })
    expect(recovered._tag).toBe('Ok')
    if (recovered._tag === 'Ok')
      expect(recovered.value.decision).toEqual({ _tag: 'Skip' })

    // Gradual 2% paired drift per commit even when raw runner timings drop from 100ms to 60ms -> Opportunity
    const driftSamples = Array.from({ length: 10 }, (_, idx) => {
      const scale = idx >= 5 ? 0.6 : 1
      return {
        headMin: Math.round(102 * scale),
        parentMin: Math.round(100 * scale),
        deltaPercent: 2,
        controlPercent: 0.5,
      }
    })
    const drift = await runAutomationModule({
      scriptPath: 'examples/automations/perf-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: 'abc1234',
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn(driftSamples),
    })
    expect(drift._tag).toBe('Ok')
    if (drift._tag === 'Ok' && drift.value.decision._tag === 'InvokeAgent') {
      expect(drift.value.decision.context?.regressions).toEqual([])
      const opp = drift.value.decision.context?.opportunity as { benchmarkId: string, driftPercent: number } | null
      expect(opp?.benchmarkId).toBe('engine/decode-parquet')
      expect(opp && opp.driftPercent >= 19).toBe(true)
    }

    // Raw runner timings rise from 100ms to 150ms with 0% paired delta -> no fabricated drift
    const runnerShiftOnly = Array.from({ length: 10 }, (_, idx) => {
      const timing = idx < 5 ? 100 : 150
      return { headMin: timing, parentMin: timing, deltaPercent: 0, controlPercent: 0.5 }
    })
    const runnerShiftRes = await runAutomationModule({
      scriptPath: 'examples/automations/perf-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: 'abc1234',
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn(runnerShiftOnly),
    })
    expect(runnerShiftRes._tag).toBe('Ok')
    if (runnerShiftRes._tag === 'Ok')
      expect(runnerShiftRes.value.decision).toEqual({ _tag: 'Skip' })
  })

  it('bridges verified docs/LICENSE gaps and refuses unverified or code-changing gaps', async () => {
    const gapParent = 'f'.repeat(40)
    const gapSamples: PerfSampleInput[] = [
      ...Array.from({ length: 7 }, () => ({ headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1 })),
      { headMin: 118, parentMin: 100, deltaPercent: 18, controlPercent: 1 },
      { headMin: 118, parentMin: 118, deltaPercent: 0, controlPercent: 1, parentCommit: gapParent },
      { headMin: 118, parentMin: 118, deltaPercent: 0, controlPercent: 1 },
    ]
    const compareRange = `${shaForIndex(7)}...${gapParent}`

    // Verified docs + LICENSE gap -> bridges continuity and confirms regression
    const docsBridged = await runAutomationModule({
      scriptPath: 'examples/automations/perf-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: 'abc1234',
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn(gapSamples, {
        compareResponses: {
          [compareRange]: {
            status: 'ahead',
            files: [{ filename: 'README.md' }, { filename: 'docs/guide.md' }, { filename: 'LICENSE' }],
          },
        },
      }),
    })
    expect(docsBridged._tag).toBe('Ok')
    if (docsBridged._tag === 'Ok') {
      expect(docsBridged.value.decision._tag).toBe('InvokeAgent')
      if (docsBridged.value.decision._tag === 'InvokeAgent') {
        const regressions = docsBridged.value.decision.context?.regressions as Array<{ attributedCommit: string }>
        expect(regressions).toHaveLength(1)
        expect(regressions[0]?.attributedCommit).toBe(shaForIndex(7))
      }
    }

    // Code-changing gap (or rename out of src/) -> breaks chain, does NOT fabricate persistence, does NOT close stateIssue
    const codeGap = await runAutomationModule({
      scriptPath: 'examples/automations/perf-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('perf-review'),
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn(gapSamples, {
        compareResponses: {
          [compareRange]: {
            status: 'ahead',
            files: [{ filename: 'docs/notes.md', previous_filename: 'src/hot-path.ts' }],
          },
        },
      }),
    })
    expect(codeGap._tag).toBe('Ok')
    if (codeGap._tag === 'Ok')
      expect(codeGap.value.decision).toEqual({ _tag: 'Skip' })

    // Regression before an unmeasured code gap followed by 10 consecutive 0% deltas must NOT close an open stateIssue
    const postGapSteadySamples: PerfSampleInput[] = [
      { headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1 },
      { headMin: 120, parentMin: 100, deltaPercent: 20, controlPercent: 1 },
      { headMin: 120, parentMin: 120, deltaPercent: 0, controlPercent: 1, parentCommit: gapParent },
      ...Array.from({ length: 9 }, () => ({ headMin: 120, parentMin: 120, deltaPercent: 0, controlPercent: 1 })),
    ]
    const postGapRes = await runAutomationModule({
      scriptPath: 'examples/automations/perf-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('perf-review'),
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn(postGapSteadySamples, {
        compareResponses: {
          [`${shaForIndex(1)}...${gapParent}`]: {
            status: 'ahead',
            files: [{ filename: 'src/engine.ts' }],
          },
        },
      }),
    })
    expect(postGapRes._tag).toBe('Ok')
    if (postGapRes._tag === 'Ok')
      expect(postGapRes.value.decision).toEqual({ _tag: 'Skip' })

    // Unmeasured code commit at HEAD (after latestMeasuredCommit) must NOT close an open stateIssue
    const headCodeCommit = 'e'.repeat(40)
    const steadySamples = Array.from({ length: 10 }, () => ({ headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1 }))
    const unmeasuredHeadRes = await runAutomationModule({
      scriptPath: 'examples/automations/perf-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: headCodeCommit,
      stateIssue: makeStateIssue('perf-review'),
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn(steadySamples, {
        trailingUnmeasuredCommits: [{ sha: headCodeCommit, parentSha: shaForIndex(9) }],
        compareResponses: {
          [`${shaForIndex(9)}...${headCodeCommit}`]: {
            status: 'ahead',
            files: [{ filename: 'src/query.ts' }],
          },
        },
      }),
    })
    expect(unmeasuredHeadRes._tag).toBe('Ok')
    if (unmeasuredHeadRes._tag === 'Ok')
      expect(unmeasuredHeadRes.value.decision).toEqual({ _tag: 'Skip' })
  })

  it('rejects invalid delta factors and forged note commit/parent SHAs against Git history', async () => {
    // Corrupted deltaPercent <= -100 produces an invalid factor and must NOT close an open stateIssue
    const invalidFactorSamples: PerfSampleInput[] = [
      ...Array.from({ length: 5 }, () => ({ headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1 })),
      { headMin: 0, parentMin: 100, deltaPercent: -100, controlPercent: 1 },
      ...Array.from({ length: 4 }, () => ({ headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1 })),
    ]
    const invalidFactorRes = await runAutomationModule({
      scriptPath: 'examples/automations/perf-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('perf-review'),
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn(invalidFactorSamples),
    })
    expect(invalidFactorRes._tag).toBe('Ok')
    if (invalidFactorRes._tag === 'Ok')
      expect(invalidFactorRes.value.decision).toEqual({ _tag: 'Skip' })

    // Note forging parentCommit to match prev commit while Git's real parent differs must NOT bridge continuity
    const forgedParentSamples: PerfSampleInput[] = [
      ...Array.from({ length: 7 }, () => ({ headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1 })),
      { headMin: 120, parentMin: 100, deltaPercent: 20, controlPercent: 1 },
      { headMin: 120, parentMin: 120, deltaPercent: 0, controlPercent: 1, parentCommit: shaForIndex(7), gitParentCommit: 'f'.repeat(40) },
      { headMin: 120, parentMin: 120, deltaPercent: 0, controlPercent: 1 },
    ]
    const forgedParentRes = await runAutomationModule({
      scriptPath: 'examples/automations/perf-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('perf-review'),
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn(forgedParentSamples),
    })
    expect(forgedParentRes._tag).toBe('Ok')
    if (forgedParentRes._tag === 'Ok')
      expect(forgedParentRes.value.decision).toEqual({ _tag: 'Skip' })

    // Note whose payload commit SHA disagrees with the Git note target commit is discarded
    const mismatchedCommitSamples: PerfSampleInput[] = [
      ...Array.from({ length: 9 }, () => ({ headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1 })),
      { headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1, commit: 'a'.repeat(40) },
    ]
    const mismatchedCommitRes = await runAutomationModule({
      scriptPath: 'examples/automations/perf-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('perf-review'),
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn(mismatchedCommitSamples),
    })
    expect(mismatchedCommitRes._tag).toBe('Ok')
    if (mismatchedCommitRes._tag === 'Ok')
      expect(mismatchedCommitRes.value.decision).toEqual({ _tag: 'Skip' })
  })

  it('discards malformed notes or duplicate benchmark IDs and avoids premature stateIssue closure', async () => {
    // Malformed note JSON and duplicate benchmark IDs are discarded; missing latest verified sample prevents closing stateIssue
    const malformedAndDuplicate: PerfSampleInput[] = [
      ...Array.from({ length: 10 }, () => ({ headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1 })),
      { headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1, rawPayload: 'not-json{' },
    ]
    const missingLatestRes = await runAutomationModule({
      scriptPath: 'examples/automations/perf-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('perf-review'),
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn(malformedAndDuplicate),
    })
    expect(missingLatestRes._tag).toBe('Ok')
    if (missingLatestRes._tag === 'Ok')
      expect(missingLatestRes.value.decision).toEqual({ _tag: 'Skip' })

    // Duplicate benchmark ID on the latest commit discards both entries and prevents closing stateIssue
    const duplicateLatest: PerfSampleInput[] = [
      ...Array.from({ length: 10 }, () => ({ headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1 })),
      {
        headMin: 100,
        parentMin: 100,
        deltaPercent: 0,
        controlPercent: 1,
        extraBenchmarks: [{
          id: 'engine/decode-parquet',
          kind: 'time',
          unit: 'ms',
          head: { min: 100, median: 100 },
          parent: { min: 100, median: 100 },
          deltaPercent: 0,
          controlPercent: 1,
          verified: true,
        }],
      },
    ]
    const duplicateRes = await runAutomationModule({
      scriptPath: 'examples/automations/perf-review.ts',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('perf-review'),
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn(duplicateLatest),
    })
    expect(duplicateRes._tag).toBe('Ok')
    if (duplicateRes._tag === 'Ok')
      expect(duplicateRes.value.decision).toEqual({ _tag: 'Skip' })

    // Checked-in manifest declaring an unmeasured benchmark prevents premature stateIssue closure
    const manifestDir = await createTempDir('pulld-perf-manifest-')
    await mkdir(join(manifestDir, 'examples', 'automations'), { recursive: true })
    await mkdir(join(manifestDir, 'perf'), { recursive: true })
    await copyFile(
      join(REPO_ROOT, 'examples', 'automations', 'perf-review.ts'),
      join(manifestDir, 'examples', 'automations', 'perf-review.ts'),
    )
    await writeFile(
      join(manifestDir, 'perf', 'benchmarks.json'),
      JSON.stringify({
        harness: 1,
        benchmarks: [
          { id: 'engine/decode-parquet', kind: 'time' },
          { id: 'engine/missing-bench', kind: 'time' },
        ],
      }),
      'utf8',
    )
    const steadySamples = Array.from({ length: 10 }, () => ({ headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1 }))
    const incompleteManifestRes = await runAutomationModule({
      scriptPath: 'examples/automations/perf-review.ts',
      workspaceDir: manifestDir,
      repository: 'acme/pkg',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('perf-review'),
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn(steadySamples),
    })
    expect(incompleteManifestRes._tag).toBe('Ok')
    if (incompleteManifestRes._tag === 'Ok')
      expect(incompleteManifestRes.value.decision).toEqual({ _tag: 'Skip' })
  })
})

describe('examples/automations/daily-checkin.ts', () => {
  async function createCheckinWorkspace(report: unknown): Promise<string> {
    const dir = await createTempDir('pulld-daily-checkin-')
    await mkdir(join(dir, 'examples', 'automations'), { recursive: true })
    await copyFile(
      join(REPO_ROOT, 'examples', 'automations', 'daily-checkin.ts'),
      join(dir, 'examples', 'automations', 'daily-checkin.ts'),
    )
    if (report !== undefined)
      await writeFile(join(dir, '.checkin.json'), JSON.stringify(report), 'utf8')
    return dir
  }

  it('skips or closes state issue on GREEN complete check-in, and skips unchanged headSha in when: changed mode', async () => {
    const greenDir = await createCheckinWorkspace({
      observedAt: '2026-12-10T00:00:00Z',
      severity: 'green',
      exitCode: 0,
      coverage: { complete: true },
      results: [{ id: 'uptime', status: 'pass' }],
    })

    const skipRes = await runAutomationModule({
      scriptPath: 'examples/automations/daily-checkin.ts',
      workspaceDir: greenDir,
      repository: 'acme/site',
      headSha: '1111111abcdef',
    })
    expect(skipRes._tag).toBe('Ok')
    if (skipRes._tag === 'Ok') {
      expect(skipRes.value.secrets).toEqual([])
      expect(skipRes.value.decision).toEqual({ _tag: 'Skip' })
    }

    const closeRes = await runAutomationModule({
      scriptPath: 'examples/automations/daily-checkin.ts',
      workspaceDir: greenDir,
      repository: 'acme/site',
      headSha: '1111111abcdef',
      stateIssue: makeStateIssue('daily-checkin'),
    })
    expect(closeRes._tag).toBe('Ok')
    if (closeRes._tag === 'Ok')
      expect(closeRes.value.decision._tag).toBe('CloseStateIssue')

    const redDir = await createCheckinWorkspace({
      observedAt: '2026-12-10T00:00:00Z',
      severity: 'red',
      exitCode: 1,
      coverage: { complete: true },
      results: [{ id: 'sentry', status: 'fail', reason: '3 new unhandled errors' }],
    })

    // Same headSha already recorded in open stateIssue + CHECKIN_WHEN=changed -> zero-token Skip
    const unchangedSkip = await runAutomationModule({
      scriptPath: 'examples/automations/daily-checkin.ts',
      workspaceDir: redDir,
      repository: 'acme/site',
      headSha: '2222222abcdef',
      stateIssue: makeStateIssue('daily-checkin', 'Open report\n<!-- pulld:checkin-sha:2222222abcdef -->'),
      env: { PATH: process.env.PATH, CHECKIN_WHEN: 'changed' },
    })
    expect(unchangedSkip._tag).toBe('Ok')
    if (unchangedSkip._tag === 'Ok')
      expect(unchangedSkip.value.decision).toEqual({ _tag: 'Skip' })

    // New headSha -> InvokeAgent
    const changedInvoke = await runAutomationModule({
      scriptPath: 'examples/automations/daily-checkin.ts',
      workspaceDir: redDir,
      repository: 'acme/site',
      headSha: '3333333abcdef',
      stateIssue: makeStateIssue('daily-checkin', 'Open report\n<!-- pulld:checkin-sha:2222222abcdef -->'),
      env: { PATH: process.env.PATH, CHECKIN_WHEN: 'changed' },
    })
    expect(changedInvoke._tag).toBe('Ok')
    if (changedInvoke._tag === 'Ok') {
      expect(changedInvoke.value.decision._tag).toBe('InvokeAgent')
      if (changedInvoke.value.decision._tag === 'InvokeAgent') {
        expect(changedInvoke.value.decision.allowedOutputs).toEqual(['propose_patch', 'upsert_issue', 'comment'])
        expect((changedInvoke.value.decision.context?.failingResults as unknown[]).length).toBe(1)
      }
    }
  })

  it('rejects CHECKIN_REPORT_PATH traversal and symlink escapes', async () => {
    const dir = await createCheckinWorkspace(undefined)
    const outside = await createTempDir('pulld-outside-')
    const outsideFile = join(outside, 'leak.json')
    await writeFile(outsideFile, JSON.stringify({ severity: 'green' }), 'utf8')
    await symlink(outsideFile, join(dir, 'link.json'))

    const traversal = await runAutomationModule({
      scriptPath: 'examples/automations/daily-checkin.ts',
      workspaceDir: dir,
      repository: 'acme/site',
      headSha: 'abc1234',
      env: { PATH: process.env.PATH, CHECKIN_REPORT_PATH: '../leak.json' },
    })
    expect(traversal._tag).toBe('Err')

    const symlinkEscape = await runAutomationModule({
      scriptPath: 'examples/automations/daily-checkin.ts',
      workspaceDir: dir,
      repository: 'acme/site',
      headSha: 'abc1234',
      env: { PATH: process.env.PATH, CHECKIN_REPORT_PATH: 'link.json' },
    })
    expect(symlinkEscape._tag).toBe('Err')
  })

  it('invokes agent when coverage is incomplete or report is empty even if state issue is open', async () => {
    const dir = await createCheckinWorkspace({
      observedAt: '2026-12-10T00:00:00Z',
      severity: 'green',
      exitCode: 2,
      coverage: { complete: false, missing: ['sentry'] },
      results: [{ id: 'uptime', status: 'pass' }],
    })

    const res = await runAutomationModule({
      scriptPath: 'examples/automations/daily-checkin.ts',
      workspaceDir: dir,
      repository: 'acme/site',
      headSha: 'abc1234',
    })
    expect(res._tag).toBe('Ok')
    if (res._tag === 'Ok') {
      expect(res.value.decision._tag).toBe('InvokeAgent')
      if (res.value.decision._tag === 'InvokeAgent')
        expect(res.value.decision.context?.incompleteCoverage).toBe(true)
    }

    const emptyDir = await createCheckinWorkspace({})
    const emptyRes = await runAutomationModule({
      scriptPath: 'examples/automations/daily-checkin.ts',
      workspaceDir: emptyDir,
      repository: 'acme/site',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('daily-checkin'),
    })
    expect(emptyRes._tag).toBe('Ok')
    if (emptyRes._tag === 'Ok') {
      expect(emptyRes.value.decision._tag).toBe('InvokeAgent')
      if (emptyRes.value.decision._tag === 'InvokeAgent')
        expect(emptyRes.value.decision.context?.incompleteCoverage).toBe(true)
    }

    const conflictingDir = await createCheckinWorkspace({
      severity: 'green',
      exitCode: 0,
      coverage: { complete: true, status: 'partial' },
      results: [{ id: 'uptime', status: 'pass' }],
    })
    const conflictingRes = await runAutomationModule({
      scriptPath: 'examples/automations/daily-checkin.ts',
      workspaceDir: conflictingDir,
      repository: 'acme/site',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('daily-checkin'),
    })
    expect(conflictingRes._tag).toBe('Ok')
    if (conflictingRes._tag === 'Ok')
      expect(conflictingRes.value.decision._tag).toBe('InvokeAgent')
  })
})
