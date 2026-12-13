import type { StateIssueContext } from '../src/action.ts'
import type { AutomationProcessRunner } from '../src/automation.ts'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { parseScriptEnvInput, runAction, runActionFromEnv } from '../src/action.ts'
import { loadRepoToolModule, runAutomationModule, runBuiltinAutomationModule } from '../src/automation.ts'
import { stripSqlLiterals } from '../src/automations/d1-query-review.ts'
import { BUILTIN_AUTOMATION_ROUTINES, resolveBuiltinAutomation } from '../src/automations/index.ts'
import { createPulldToolRegistry } from '../src/tools.ts'

const execFileAsync = promisify(execFile)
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
        expect(active.value.decision.allowedTools).toEqual(['sentry-issue', 'pr-list'])
        expect(active.value.decision.allowedOutputs).toEqual(['propose_patch', 'upsert_issue', 'comment'])
        expect(active.value.decision.prompt).toContain('shortId')
        expect(active.value.decision.prompt).toContain('permalink')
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

  it('enforces weekly zero-token dedup, top-8 frequency sorting, org-scoped tool lookup, project allowlist, and event PII redaction', async () => {
    const requestedUrls: string[] = []
    let eventStatus = 200
    let issueProjectSlug = 'web'

    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = requestUrl(input)
      requestedUrls.push(url)
      if (url.includes('/projects/acme/web/issues/')) {
        return jsonResponse([
          { id: '101', shortId: 'WEB-1', title: 'Low freq', count: '3', culprit: 'a.ts', lastSeen: '2026-12-10T01:00:00Z', permalink: 'https://sentry.io/issues/101/' },
          { id: '102', shortId: 'WEB-2', title: 'Top crash', count: '500', culprit: 'b.ts', lastSeen: '2026-12-10T02:00:00Z', permalink: 'https://sentry.io/issues/102/' },
          { id: '103', shortId: 'WEB-3', title: 'Mid 1', count: '50', culprit: 'c.ts', lastSeen: '2026-12-10T03:00:00Z', permalink: 'https://sentry.io/issues/103/' },
          { id: '104', shortId: 'WEB-4', title: 'Mid 2', count: '40', culprit: 'd.ts', lastSeen: '2026-12-10T04:00:00Z', permalink: 'https://sentry.io/issues/104/' },
          { id: '105', shortId: 'WEB-5', title: 'Mid 3', count: '30', culprit: 'e.ts', lastSeen: '2026-12-10T05:00:00Z', permalink: 'https://sentry.io/issues/105/' },
        ])
      }
      if (url.includes('/projects/acme/worker/issues/')) {
        return jsonResponse([
          { id: '201', shortId: 'WRK-1', title: 'Worker 1', count: '250', culprit: 'w1.ts', lastSeen: '2026-12-10T01:00:00Z', permalink: 'https://sentry.io/issues/201/' },
          { id: '202', shortId: 'WRK-2', title: 'Worker 2', count: '120', culprit: 'w2.ts', lastSeen: '2026-12-10T02:00:00Z', permalink: 'https://sentry.io/issues/202/' },
          { id: '203', shortId: 'WRK-3', title: 'Worker 3', count: '90', culprit: 'w3.ts', lastSeen: '2026-12-10T03:00:00Z', permalink: 'https://sentry.io/issues/203/' },
          { id: '204', shortId: 'WRK-4', title: 'Worker 4', count: '20', culprit: 'w4.ts', lastSeen: '2026-12-10T04:00:00Z', permalink: 'https://sentry.io/issues/204/' },
          { id: '205', shortId: 'WRK-5', title: 'Worker 5', count: '10', culprit: 'w5.ts', lastSeen: '2026-12-10T05:00:00Z', permalink: 'https://sentry.io/issues/205/' },
        ])
      }
      if (url.endsWith('/organizations/acme/issues/102/')) {
        return jsonResponse({
          id: '102',
          shortId: 'WEB-2',
          title: 'Top crash',
          culprit: 'b.ts',
          level: 'error',
          status: 'unresolved',
          count: '500',
          userCount: 42,
          firstSeen: '2026-12-01T00:00:00Z',
          lastSeen: '2026-12-10T02:00:00Z',
          permalink: 'https://sentry.io/issues/102/',
          project: { slug: issueProjectSlug },
          metadata: { rawPiiField: 'customer@example.com' },
          assignedTo: { email: 'owner@example.com' },
        })
      }
      if (url.endsWith('/organizations/acme/issues/102/events/latest/')) {
        if (eventStatus !== 200)
          return new Response('event failure', { status: eventStatus })
        return jsonResponse({
          eventID: 'evt-1',
          dateCreated: '2026-12-10T02:00:00Z',
          message: 'TypeError boom for customer-msg@example.com from 203.0.113.42 and 2001:db8::42',
          release: { version: '1.2.3 (dev@release.example.com)' },
          tags: [
            { key: 'environment', value: 'production' },
            { key: 'url', value: 'https://user:pass@example.com/app?email=query@example.com&token=abc#frag' },
            { key: 'user_email', value: 'pii-tag@example.com' },
            { key: 'client_ip', value: '198.51.100.42' },
          ],
          context: {
            authToken: 'secret-jwt-value',
            userEmail: 'alice@example.com',
            cookieHeader: 'sid=abc',
            sessionDsn: 'https://dsn',
            customerName: 'Jane Customer',
            phone: '+1-555-0199',
            nestedObj: { shouldDrop: true },
            component: 'x'.repeat(250),
            statusCode: 500,
            handled: false,
            method: 'POST',
            route: '/api/check',
            stage: 'render',
            service: 'web',
            region: 'iad',
            version: 'dropped-beyond-8',
          },
          entries: [{
            type: 'exception',
            data: {
              values: Array.from({ length: 4 }, (_, exIdx) => ({
                type: `Err${exIdx}`,
                value: `msg-${exIdx} for ex-pii@example.com`,
                stacktrace: {
                  frames: Array.from({ length: 15 }, (_, fIdx) => ({
                    filename: `file-${fIdx}.ts`,
                    function: `fn${fIdx}`,
                    lineNo: fIdx + 1,
                    colNo: 2,
                    inApp: fIdx === 14,
                    pre_context: exIdx === 0 && fIdx === 14 ? ['p1', 'p2', 'p3', 'p4', 'p5'.repeat(150)] : undefined,
                    context_line: exIdx === 0 && fIdx === 14 ? 'c'.repeat(300) : undefined,
                    post_context: exIdx === 0 && fIdx === 14 ? ['a1'.repeat(150), 'a2', 'a3', 'a4'] : undefined,
                  })),
                },
              })),
            },
          }],
        })
      }
      return jsonResponse({ error: 'unexpected' }, 404)
    }

    for (const mode of ['builtin', 'example'] as const) {
      const env = { PATH: process.env.PATH, SENTRY_ORG: 'acme', SENTRY_PROJECTS: 'web,worker' }
      const runSentry = (stateIssue: StateIssueContext | null = null, allowedTools?: readonly string[]) => mode === 'builtin'
        ? runBuiltinAutomationModule({
            routine: 'sentry',
            workspaceDir: REPO_ROOT,
            repository: 'acme/site',
            headSha: 'abc1234',
            stateIssue,
            ...(allowedTools !== undefined ? { allowedTools } : {}),
            scriptEnv: { SENTRY_ORG: 'acme', SENTRY_PROJECTS: 'web,worker' },
            toolSecrets: { SENTRY_AUTH_TOKEN: secret },
            strictToolSecrets: true,
            fetch: mockFetch,
          })
        : runAutomationModule({
            scriptPath: 'examples/automations/sentry.ts',
            workspaceDir: REPO_ROOT,
            repository: 'acme/site',
            headSha: 'abc1234',
            stateIssue,
            ...(allowedTools !== undefined ? { allowedTools } : {}),
            env,
            toolSecrets: { SENTRY_AUTH_TOKEN: secret },
            strictToolSecrets: true,
            fetch: mockFetch,
          })

      // 1. Sorts descending by count and caps to top 8 across projects
      const active = await runSentry(null)
      expect(active._tag).toBe('Ok')
      if (active._tag !== 'Ok')
        throw new Error('expected Ok')
      expect(active.value.decision._tag).toBe('InvokeAgent')
      if (active.value.decision._tag === 'InvokeAgent') {
        expect(active.value.decision.allowedTools).toEqual(['sentry-issue', 'pr-list'])
        const issues = active.value.decision.context?.issues as Array<Record<string, unknown>>
        expect(issues).toHaveLength(8)
        expect(issues.map(i => i.shortId)).toEqual(['WEB-2', 'WRK-1', 'WRK-2', 'WRK-3', 'WEB-3', 'WEB-4', 'WEB-5', 'WRK-4'])
        expect(issues[0]).toMatchObject({
          project: 'web',
          id: '102',
          shortId: 'WEB-2',
          count: '500',
          lastSeen: '2026-12-10T02:00:00Z',
          permalink: 'https://sentry.io/issues/102/',
        })
      }

      // 1b. Respects explicit workflow tool allowlist ceiling omitting pr-list
      const restrictedTools = await runSentry(null, ['sentry-issue'])
      expect(restrictedTools._tag).toBe('Ok')
      if (restrictedTools._tag === 'Ok' && restrictedTools.value.decision._tag === 'InvokeAgent')
        expect(restrictedTools.value.decision.allowedTools).toEqual(['sentry-issue'])

      // 2. Recent state issue tracking all top 8 issues -> zero-token Skip
      const recentTrackedIssue: StateIssueContext = {
        ...makeStateIssue('sentry', 'Tracked: WEB-2 WRK-1 WRK-2 WRK-3 WEB-3 WEB-4 WEB-5 204'),
        updatedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
      }
      const skipped = await runSentry(recentTrackedIssue)
      expect(skipped._tag).toBe('Ok')
      if (skipped._tag === 'Ok')
        expect(skipped.value.decision).toEqual({ _tag: 'Skip' })

      // 3. Weekly refresh (>= 7 days old) -> invokes agent even when all issues are tracked
      const staleTrackedIssue: StateIssueContext = {
        ...recentTrackedIssue,
        updatedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
      }
      const refreshed = await runSentry(staleTrackedIssue)
      expect(refreshed._tag).toBe('Ok')
      if (refreshed._tag === 'Ok')
        expect(refreshed.value.decision._tag).toBe('InvokeAgent')

      // 4. sentry-issue tool validation, org-scoped endpoints, allowlists, and PII redaction
      const registry = createPulldToolRegistry(active.value.tools)
      const toolCtx = {
        repository: 'acme/site',
        workspaceDir: REPO_ROOT,
        scriptEnv: { SENTRY_ORG: 'acme', SENTRY_PROJECTS: 'web,worker' },
        toolSecrets: { SENTRY_AUTH_TOKEN: secret },
        strictToolSecrets: true,
        fetch: mockFetch,
      }

      const badId = await registry.execute('sentry-issue', { 'issue-id': '../102' }, toolCtx)
      expect(badId.ok).toBe(false)

      issueProjectSlug = 'web'
      eventStatus = 200
      const okLookup = await registry.execute('sentry-issue', { 'issue-id': '102' }, toolCtx)
      expect(okLookup.ok).toBe(true)
      if (okLookup.ok) {
        const parsed = JSON.parse(okLookup.output) as {
          issue: Record<string, unknown>
          latestEvent: {
            dateCreated: string
            release: string
            tags: Array<{ key: string, value: string }>
            extra: Record<string, unknown>
            exceptions: Array<{ frames: Array<{ preContext?: string[], contextLine?: string, postContext?: string[] }> }>
          }
        }
        expect(Object.keys(parsed.issue).sort()).toEqual([
          'count',
          'culprit',
          'firstSeen',
          'id',
          'lastSeen',
          'level',
          'permalink',
          'project',
          'shortId',
          'status',
          'title',
          'userCount',
        ])
        expect(okLookup.output).not.toContain('customer@example.com')
        expect(okLookup.output).not.toContain('customer-msg@example.com')
        expect(okLookup.output).not.toContain('203.0.113.42')
        expect(okLookup.output).not.toContain('2001:db8::42')
        expect(okLookup.output).not.toContain('dev@release.example.com')
        expect(parsed.latestEvent.dateCreated).toBe('2026-12-10T02:00:00Z')
        expect(parsed.latestEvent.release).toContain('1.2.3')
        expect(okLookup.output).not.toContain('query@example.com')
        expect(okLookup.output).not.toContain('ex-pii@example.com')
        expect(okLookup.output).not.toContain('user:pass')
        expect(okLookup.output).not.toContain('pii-tag@example.com')
        expect(okLookup.output).not.toContain('198.51.100.42')
        expect(okLookup.output).not.toContain('secret-jwt-value')
        expect(okLookup.output).not.toContain('alice@example.com')
        expect(okLookup.output).not.toContain('Jane Customer')
        expect(okLookup.output).not.toContain('+1-555-0199')
        expect(okLookup.output).not.toContain('dropped-beyond-8')
        expect(parsed.latestEvent.tags).toEqual([
          { key: 'environment', value: 'production' },
          { key: 'url', value: 'https://example.com' },
        ])
        expect(Object.keys(parsed.latestEvent.extra)).toHaveLength(8)
        expect(String(parsed.latestEvent.extra.component)).toHaveLength(200)
        expect(parsed.latestEvent.exceptions).toHaveLength(3)
        expect(parsed.latestEvent.exceptions[0]!.frames).toHaveLength(12)
        const lastFrame = parsed.latestEvent.exceptions[0]!.frames[11]!
        expect(lastFrame.preContext).toHaveLength(3)
        expect(lastFrame.preContext![2]).toHaveLength(240)
        expect(lastFrame.contextLine).toHaveLength(240)
        expect(lastFrame.postContext).toHaveLength(3)
        expect(lastFrame.postContext![0]).toHaveLength(240)
      }

      // 404 on latest event returns latestEvent: null
      eventStatus = 404
      const noEvent = await registry.execute('sentry-issue', { 'issue-id': '102' }, toolCtx)
      expect(noEvent.ok).toBe(true)
      if (noEvent.ok)
        expect((JSON.parse(noEvent.output) as { latestEvent: unknown }).latestEvent).toBeNull()

      // Non-404 on latest event throws
      eventStatus = 500
      const eventErr = await registry.execute('sentry-issue', { 'issue-id': '102' }, toolCtx)
      expect(eventErr.ok).toBe(false)

      // Out-of-scope project in same org is rejected
      eventStatus = 200
      issueProjectSlug = 'billing-private'
      const forbiddenProject = await registry.execute('sentry-issue', { 'issue-id': '102' }, toolCtx)
      expect(forbiddenProject.ok).toBe(false)
    }

    expect(requestedUrls.some(u => u.endsWith('/organizations/acme/issues/102/'))).toBe(true)
    expect(requestedUrls.some(u => u.endsWith('/organizations/acme/issues/102/events/latest/'))).toBe(true)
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

  it('preserves cwv-regression when EXCLUDE_VITALS=true while filtering covered vitals types', async () => {
    const rows = [
      { id: 'act_cwv_poor', findingType: 'cwv-poor', label: 'Fix poor LCP', effort: 'M' },
      { id: 'act_cwv_reg', findingType: 'cwv-regression', label: 'CrUX CWV regression', diagnosis: 'p75 regressed', effort: 'M' },
    ]
    const mockFetch: typeof globalThis.fetch = async () => jsonResponse({
      data: { rows, page: { total: rows.length, hasMore: false } },
    })

    for (const res of [
      await runAutomationModule({
        scriptPath: 'examples/automations/seo-review.ts',
        workspaceDir: REPO_ROOT,
        repository: 'acme/site',
        headSha: 'abc1234',
        env: { PATH: process.env.PATH, NUXTSEO_SITE_ID: 'site_123', EXCLUDE_VITALS: 'true' },
        toolSecrets: { NUXTSEO_TOKEN: token },
        fetch: mockFetch,
      }),
      await runBuiltinAutomationModule({
        routine: 'seo-review',
        workspaceDir: REPO_ROOT,
        repository: 'acme/site',
        headSha: 'abc1234',
        scriptEnv: { NUXTSEO_SITE_ID: 'site_123', EXCLUDE_VITALS: 'true' },
        toolSecrets: { NUXTSEO_TOKEN: token },
        strictToolSecrets: true,
        fetch: mockFetch,
      }),
    ]) {
      expect(res._tag).toBe('Ok')
      if (res._tag === 'Ok') {
        expect(res.value.decision._tag).toBe('InvokeAgent')
        if (res.value.decision._tag === 'InvokeAgent') {
          expect(res.value.decision.context?.excludedVitalsCount).toBe(1)
          const actions = res.value.decision.context?.actions as Array<{ id: string, findingType: string }>
          expect(actions.map(a => a.id)).toEqual(['act_cwv_reg'])
          expect(actions[0]?.findingType).toBe('cwv-regression')
        }
      }
    }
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
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          query?: string
          variables?: { currentStart?: string, priorStart?: string, dateStart?: string, databaseId?: string }
        }
        const queryText = parsed.query ?? ''
        observedGraphqlQueries.push(queryText)
        expect(queryText).toContain('$limit: uint64!')
        expect(queryText).not.toContain('$limit: Int!')
        expect(parsed.variables?.databaseId).toBe('db-prod-1')
        const readGroup = (rowsRead: number, durationMs: number) => ({
          dimensions: {
            databaseId: 'db-prod-1',
            query: `SELECT * FROM users /* pii-comment */ WHERE email = 'alice@example.com' AND tenant_id = 42 AND balance = 1_000_000 AND hash = X'DEADBEEF' -- tail-secret`,
          },
          count: 250,
          sum: {
            rowsRead,
            rowsWritten: 50,
            queryDurationMs: durationMs,
          },
        })
        const writeGroup = (rowsWritten: number) => ({
          dimensions: {
            databaseId: 'db-prod-1',
            query: `INSERT INTO audit_log /* customer-note-secret */ VALUES ('bob@example.com', 99) -- inline-pii`,
          },
          count: 500,
          sum: {
            rowsRead: 100,
            rowsWritten,
            queryDurationMs: 500,
          },
        })

        if (queryText.includes('D1QueriesDualWindow')) {
          expect(parsed.variables?.currentStart).toBe('2026-12-03')
          expect(parsed.variables?.priorStart).toBe('2026-11-26')
          return jsonResponse({
            data: {
              viewer: {
                accounts: [{
                  currentByRowsRead: [readGroup(currentRowsRead, 900)],
                  currentByRowsWritten: writeViolation ? [writeGroup(250_000)] : [],
                  currentByDuration: [readGroup(currentRowsRead, 900)],
                  priorByRowsRead: [readGroup(priorRowsRead, 850)],
                  priorByRowsWritten: writeViolation ? [writeGroup(1_000)] : [],
                  priorByDuration: [readGroup(priorRowsRead, 850)],
                }],
              },
            },
          })
        }

        return jsonResponse({
          data: {
            viewer: {
              accounts: [{
                byRowsRead: [readGroup(currentRowsRead, 900)],
                byRowsWritten: writeViolation ? [writeGroup(250_000)] : [],
                byDuration: [readGroup(currentRowsRead, 900)],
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
      expect(regressed.value.secrets).toEqual(['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'])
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

  it('requires CLOUDFLARE_ACCOUNT_ID in strict toolSecrets, unions D1_DATABASE_IDS + D1_DATABASE_PREFIXES, and redacts value-position double quotes', async () => {
    const accountId = 'cf_account_id_strict_987654321'
    const queriedDbIds = new Set<string>()

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = requestUrl(input)
      if (url.includes('/d1/database')) {
        expect(url).toContain(`/accounts/${accountId}/d1/database`)
        return jsonResponse({
          success: true,
          result: [
            { uuid: 'db-main', name: 'gsc-main' },
            { uuid: 'db-explicit-staging', name: 'gsc-explicit-staging' },
            { uuid: 'db-user-1', name: 'gsc-user-1001' },
            { uuid: 'db-user-preview', name: 'gsc-user-preview' },
            { uuid: 'db-pool-1', name: 'gsc-pool-alpha' },
            { uuid: 'db-pool-staging', name: 'gsc-pool-staging' },
            { uuid: 'db-unrelated', name: 'other-prod' },
          ],
          result_info: { total_pages: 1 },
        })
      }
      if (url.endsWith('/graphql')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          query?: string
          variables?: { databaseId?: string, currentStart?: string }
        }
        const dbId = parsed.variables?.databaseId ?? ''
        queriedDbIds.add(dbId)
        const group = (rowsRead: number) => ({
          dimensions: {
            databaseId: dbId,
            query: 'SELECT "users"."email", "secret-val" FROM "users" WHERE email = "alice@example.com" AND "bob@example.com" = name AND tag IN ("vip", "enterprise")',
          },
          count: 10,
          sum: {
            rowsRead,
            rowsWritten: 0,
            queryDurationMs: 500,
          },
        })
        if (parsed.query?.includes('D1QueriesDualWindow')) {
          return jsonResponse({
            data: {
              viewer: {
                accounts: [{
                  currentByRowsRead: [group(dbId === 'db-user-1' ? 2_000_000 : 100)],
                  currentByRowsWritten: [],
                  currentByDuration: [],
                  priorByRowsRead: [group(100)],
                  priorByRowsWritten: [],
                  priorByDuration: [],
                }],
              },
            },
          })
        }
        return jsonResponse({
          data: {
            viewer: {
              accounts: [{
                byRowsRead: [group(100)],
                byRowsWritten: [],
                byDuration: [],
              }],
            },
          },
        })
      }
      return jsonResponse({ error: 'unexpected' }, 404)
    }

    // strictToolSecrets: true fails when CLOUDFLARE_ACCOUNT_ID is missing from toolSecrets
    const missingAccount = await runBuiltinAutomationModule({
      routine: 'd1-query-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      env: { PATH: process.env.PATH, CLOUDFLARE_ACCOUNT_ID: accountId },
      toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken },
      strictToolSecrets: true,
      fetch: mockFetch,
    })
    expect(missingAccount._tag).toBe('Err')
    if (missingAccount._tag === 'Err')
      expect(missingAccount.error.message).toContain('CLOUDFLARE_ACCOUNT_ID')

    // With both secrets in toolSecrets + union of D1_DATABASE_IDS and D1_DATABASE_PREFIXES
    const res = await runBuiltinAutomationModule({
      routine: 'd1-query-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      scriptEnv: {
        D1_DATABASE_IDS: 'db-main,gsc-explicit-staging',
        D1_DATABASE_PREFIXES: 'gsc-user-,gsc-pool-',
        D1_AS_OF_DATE: '2026-12-10',
      },
      toolSecrets: {
        CLOUDFLARE_API_TOKEN: cfToken,
        CLOUDFLARE_ACCOUNT_ID: accountId,
      },
      strictToolSecrets: true,
      fetch: mockFetch,
    })

    expect(res._tag).toBe('Ok')
    expect([...queriedDbIds].sort()).toEqual(['db-explicit-staging', 'db-main', 'db-pool-1', 'db-user-1'])
    if (res._tag === 'Ok') {
      expect(res.value.secrets).toEqual(['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'])
      expect(res.value.tools[0]?.secrets).toEqual(['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'])
      expect(res.value.decision._tag).toBe('InvokeAgent')
      if (res.value.decision._tag === 'InvokeAgent') {
        const serialized = JSON.stringify(res.value.decision.context)
        expect(serialized).toContain('FROM \\"users\\"')
        expect(serialized).toContain('\\"users\\".\\"email\\"')
        expect(serialized).not.toContain('alice@example.com')
        expect(serialized).not.toContain('bob@example.com')
        expect(serialized).not.toContain('secret-val')
        expect(serialized).not.toContain('enterprise')
      }

      // Brokered tool also enforces strictToolSecrets + prefix scope
      const registry = createPulldToolRegistry(res.value.tools)
      const allowedTool = await registry.execute('cf-d1-query-summary', { 'database-id': 'db-pool-1' }, {
        repository: 'acme/site',
        workspaceDir: REPO_ROOT,
        scriptEnv: { D1_DATABASE_PREFIXES: 'gsc-user-,gsc-pool-' },
        toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken, CLOUDFLARE_ACCOUNT_ID: accountId },
        strictToolSecrets: true,
        fetch: mockFetch,
      })
      expect(allowedTool.ok).toBe(true)

      const blockedPreview = await registry.execute('cf-d1-query-summary', { 'database-id': 'db-user-preview' }, {
        repository: 'acme/site',
        workspaceDir: REPO_ROOT,
        scriptEnv: { D1_DATABASE_PREFIXES: 'gsc-user-,gsc-pool-' },
        toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken, CLOUDFLARE_ACCOUNT_ID: accountId },
        strictToolSecrets: true,
        fetch: mockFetch,
      })
      expect(blockedPreview.ok).toBe(false)
    }

    // Direct SQL double-quote redaction cases (including IS [NOT] DISTINCT FROM, function-call FROM, and ATTACH DATABASE)
    expect(stripSqlLiterals('SELECT "users"."email" AS "mail" FROM "users" JOIN "orgs" ON "users"."org_id" = "orgs"."id" WHERE email = "alice@example.com"')).toBe(
      'SELECT "users"."email" AS "mail" FROM "users" JOIN "orgs" ON "users"."org_id" = "orgs"."id" WHERE email = ?',
    )
    expect(stripSqlLiterals('SELECT * FROM "users" WHERE email IS DISTINCT FROM "alice@example.com" AND name IS NOT DISTINCT FROM "bob@example.com"')).toBe(
      'SELECT * FROM "users" WHERE email IS DISTINCT FROM ? AND name IS NOT DISTINCT FROM ?',
    )
    expect(stripSqlLiterals('SELECT TRIM(\'x\' FROM "secret-value") FROM (SELECT * FROM "users")')).toBe(
      'SELECT TRIM(\'?\' FROM ?) FROM (SELECT * FROM "users")',
    )
    expect(stripSqlLiterals('ATTACH DATABASE "/tmp/secret-tenant.db" AS "aux"')).toBe(
      'ATTACH DATABASE ? AS "aux"',
    )
    expect(stripSqlLiterals('ALTER TABLE "users" RENAME TO "users_v2"')).toBe(
      'ALTER TABLE "users" RENAME TO "users_v2"',
    )
    expect(stripSqlLiterals('UPDATE "users" SET "name" = "Alice" WHERE id = 7')).toBe(
      'UPDATE "users" SET "name" = ? WHERE id = ?',
    )
    expect(stripSqlLiterals('UPDATE "users" SET "name" = \'Alice\', "email" = \'alice@example.com\' WHERE id = 7')).toBe(
      'UPDATE "users" SET "name" = \'?\', "email" = \'?\' WHERE id = ?',
    )
    expect(stripSqlLiterals('UPDATE "users" SET "name" = \'Bob\', "bio" = \'hi\' WHERE id = 8')).toBe(
      'UPDATE "users" SET "name" = \'?\', "bio" = \'?\' WHERE id = ?',
    )
    expect(stripSqlLiterals('UPDATE "users" SET "name" = "Alice", "email" = "alice@example.com" WHERE "bob@example.com" = name')).toBe(
      'UPDATE "users" SET "name" = ?, "email" = ? WHERE ? = name',
    )
    expect(stripSqlLiterals('UPDATE "users" SET ("name", "email") = ("Alice", "alice@example.com") WHERE id = 1')).toBe(
      'UPDATE "users" SET ("name", "email") = (?, ?) WHERE id = ?',
    )
    expect(stripSqlLiterals('UPDATE "users" SET "a" = fn(1, "secret" = 2), "b" = CASE WHEN x = 1 THEN 2 ELSE 3 END, "c" = (SELECT 1 FROM "t" WHERE "secret2" = k), "d" = "secret3"')).toBe(
      'UPDATE "users" SET "a" = fn(?, ? = ?), "b" = CASE WHEN x = ? THEN ? ELSE ? END, "c" = (SELECT ? FROM "t" WHERE ? = k), "d" = ?',
    )
    expect(stripSqlLiterals('INSERT INTO "users" VALUES (1) ON CONFLICT(id) DO UPDATE SET "a" = excluded."a", "b" = "secret"')).toBe(
      'INSERT INTO "users" VALUES (?) ON CONFLICT(id) DO UPDATE SET "a" = excluded."a", "b" = ?',
    )
    expect(stripSqlLiterals('SELECT a, "secret" = 1 FROM "users"')).toBe(
      'SELECT a, ? = ? FROM "users"',
    )
    expect(stripSqlLiterals('SELECT :set, "secret" = 1, ("secret1", "secret2") = (1, 2) FROM "users"')).toBe(
      'SELECT :set, ? = ?, (?, ?) = (?, ?) FROM "users"',
    )
    expect(stripSqlLiterals('SELECT @set, "secret" = 1 FROM "users"')).toBe(
      'SELECT @set, ? = ? FROM "users"',
    )
    expect(stripSqlLiterals('SELECT set, "secret" = 1 FROM "users"')).toBe(
      'SELECT set, ? = ? FROM "users"',
    )
    expect(stripSqlLiterals('INSERT INTO "audit_log" VALUES ("secret@example.com", "token-xyz")')).toBe(
      'INSERT INTO "audit_log" VALUES (?, ?)',
    )
    expect(stripSqlLiterals('CREATE TABLE IF NOT EXISTS "events" (id INT)')).toBe(
      'CREATE TABLE IF NOT EXISTS "events" (id INT)',
    )
  })

  it('paginates D1 inventory via total_count, uses 1 dual-window aliased GraphQL request per DB, retries 429/rate-limit with Retry-After, and guards against truncation', async () => {
    const accountId = 'cf_account_paginated_123'
    const graphqlCallsByDb = new Map<string, number>()
    let injected429 = false
    let injectedGqlRateLimit = false

    const paginatedFetch: typeof globalThis.fetch = async (input, init) => {
      const url = requestUrl(input)
      if (url.includes('/d1/database')) {
        const page = Number(new URL(url).searchParams.get('page') ?? '1')
        // Cloudflare D1 inventory returns total_count + per_page without total_pages
        if (page === 1) {
          return jsonResponse({
            success: true,
            result: [
              { uuid: 'db-1', name: 'tenant-1' },
              { uuid: 'db-2', name: 'tenant-2' },
            ],
            result_info: { page: 1, per_page: 2, count: 2, total_count: 3 },
          })
        }
        return jsonResponse({
          success: true,
          result: [
            // Duplicate uuid from page 1 must be deduplicated cleanly
            { uuid: 'db-2', name: 'tenant-2' },
            { uuid: 'db-3', name: 'tenant-3' },
          ],
          result_info: { page: 2, per_page: 2, count: 2, total_count: 3 },
        })
      }
      if (url.endsWith('/graphql')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          query?: string
          variables?: { databaseId?: string }
        }
        const dbId = parsed.variables?.databaseId ?? ''
        expect(parsed.query).toContain('D1QueriesDualWindow')
        expect(parsed.query).toContain('currentByRowsRead:')
        expect(parsed.query).toContain('priorByDuration:')
        graphqlCallsByDb.set(dbId, (graphqlCallsByDb.get(dbId) ?? 0) + 1)

        if (dbId === 'db-2' && !injected429) {
          injected429 = true
          return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } })
        }
        if (dbId === 'db-3' && !injectedGqlRateLimit) {
          injectedGqlRateLimit = true
          return jsonResponse({ errors: [{ message: 'Rate limit exceeded, retry later' }] })
        }

        return jsonResponse({
          data: {
            viewer: {
              accounts: [{
                currentByRowsRead: [{
                  dimensions: { databaseId: dbId, query: 'SELECT * FROM items WHERE id = 1' },
                  count: 20,
                  sum: { rowsRead: dbId === 'db-3' ? 2_000_000 : 500, rowsWritten: 0, queryDurationMs: 120 },
                }],
                currentByRowsWritten: [],
                currentByDuration: [],
                priorByRowsRead: [],
                priorByRowsWritten: [],
                priorByDuration: [],
              }],
            },
          },
        })
      }
      return jsonResponse({ error: 'unexpected' }, 404)
    }

    const pagedRes = await runBuiltinAutomationModule({
      routine: 'd1-query-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      scriptEnv: {
        D1_DATABASE_PREFIXES: 'tenant-',
        D1_AS_OF_DATE: '2026-12-10',
        D1_GRAPHQL_MAX_REQUESTS_PER_WINDOW: '2',
        D1_GRAPHQL_WINDOW_MS: '10',
        D1_GRAPHQL_MIN_INTERVAL_MS: '1',
      },
      toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken, CLOUDFLARE_ACCOUNT_ID: accountId },
      strictToolSecrets: true,
      fetch: paginatedFetch,
    })

    expect(pagedRes._tag).toBe('Ok')
    expect(injected429).toBe(true)
    expect(injectedGqlRateLimit).toBe(true)
    // 1 initial GraphQL call per DB + 1 retry each for db-2 (429) and db-3 (GraphQL rate limit)
    expect(graphqlCallsByDb.get('db-1')).toBe(1)
    expect(graphqlCallsByDb.get('db-2')).toBe(2)
    expect(graphqlCallsByDb.get('db-3')).toBe(2)
    if (pagedRes._tag === 'Ok') {
      expect(pagedRes.value.decision._tag).toBe('InvokeAgent')
      if (pagedRes.value.decision._tag === 'InvokeAgent') {
        expect(pagedRes.value.decision.context?.inventoryTruncated).toBe(false)
        const dbs = pagedRes.value.decision.context?.databases as Array<{ uuid: string }>
        expect(dbs.map(d => d.uuid)).toEqual(['db-1', 'db-2', 'db-3'])
        const flagged = pagedRes.value.decision.context?.flaggedQueries as Array<{ databaseId: string }>
        expect(flagged.map(f => f.databaseId)).toEqual(['db-3'])
      }
    }

    // Truncation guard: hitting the 50-page ceiling must NOT close an open state issue
    let inventoryPagesFetched = 0
    const truncatedFetch: typeof globalThis.fetch = async (input) => {
      const url = requestUrl(input)
      if (url.includes('/d1/database')) {
        inventoryPagesFetched++
        return jsonResponse({
          success: true,
          result: [{ uuid: `db-page-${inventoryPagesFetched}`, name: `other-${inventoryPagesFetched}` }],
          result_info: { page: inventoryPagesFetched, per_page: 1, count: 1, total_count: 60 },
        })
      }
      return jsonResponse({ data: { viewer: { accounts: [{}] } } })
    }

    const truncatedRes = await runBuiltinAutomationModule({
      routine: 'd1-query-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('d1-query-review'),
      scriptEnv: { D1_DATABASE_PREFIXES: 'tenant-' },
      toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken, CLOUDFLARE_ACCOUNT_ID: accountId },
      strictToolSecrets: true,
      fetch: truncatedFetch,
    })
    expect(inventoryPagesFetched).toBe(50)
    expect(truncatedRes._tag).toBe('Ok')
    if (truncatedRes._tag === 'Ok') {
      expect(truncatedRes.value.decision._tag).toBe('InvokeAgent')
      if (truncatedRes.value.decision._tag === 'InvokeAgent') {
        expect(truncatedRes.value.decision.context?.inventoryTruncated).toBe(true)
        expect(truncatedRes.value.decision.prompt).toContain('pagination limit')
      }
    }

    // Incomplete inventory when pagination ends with fewer unique databases than reported total_count -> inventoryTruncated: true
    const shortInventoryRes = await runBuiltinAutomationModule({
      routine: 'd1-query-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('d1-query-review'),
      scriptEnv: { D1_DATABASE_PREFIXES: 'tenant-' },
      toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken, CLOUDFLARE_ACCOUNT_ID: accountId },
      strictToolSecrets: true,
      fetch: async (input) => {
        const url = requestUrl(input)
        if (url.includes('/d1/database')) {
          return jsonResponse({
            success: true,
            result: [{ uuid: 'db-only-1', name: 'other-1' }],
            result_info: { page: 1, per_page: 100, count: 1, total_count: 5, total_pages: 1 },
          })
        }
        return jsonResponse({ data: { viewer: { accounts: [{}] } } })
      },
    })
    expect(shortInventoryRes._tag).toBe('Ok')
    if (shortInventoryRes._tag === 'Ok') {
      expect(shortInventoryRes.value.decision._tag).toBe('InvokeAgent')
      if (shortInventoryRes.value.decision._tag === 'InvokeAgent')
        expect(shortInventoryRes.value.decision.context?.inventoryTruncated).toBe(true)
    }
  })

  it('batches D1 fleets with window+fleet-bound cursors, closes prior resolved issues, aborts slow requests at budget, reports disabled state, and retries HTTP 500', async () => {
    const accountId = 'cf_account_batch_456'
    let databases = [
      { uuid: 'db-04', name: 'tenant-4' },
      { uuid: 'db-02', name: 'tenant-2' },
      { uuid: 'db-01', name: 'tenant-1' },
      { uuid: 'db-03', name: 'tenant-3' },
    ]
    let queriedDbs: string[] = []
    let observedCurrentStarts: string[] = []
    let injected500 = false
    let regressDbId: string | null = null
    let stallDbId: string | null = null
    let stallInventory = false

    const batchFetch: typeof globalThis.fetch = async (input, init) => {
      const url = requestUrl(input)
      if (url.includes('/d1/database')) {
        if (stallInventory) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        }
        return jsonResponse({
          success: true,
          result: databases,
          result_info: { page: 1, per_page: 100, count: databases.length, total_count: databases.length, total_pages: 1 },
        })
      }
      if (url.endsWith('/graphql')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { variables?: { databaseId?: string, currentStart?: string } }
        const dbId = parsed.variables?.databaseId ?? ''
        if (dbId === stallDbId) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        }
        if (dbId === 'db-02' && !injected500) {
          injected500 = true
          return new Response('internal error', { status: 500, headers: { 'retry-after': '0' } })
        }
        queriedDbs.push(dbId)
        if (parsed.variables?.currentStart)
          observedCurrentStarts.push(parsed.variables.currentStart)
        return jsonResponse({
          data: {
            viewer: {
              accounts: [{
                currentByRowsRead: dbId === regressDbId
                  ? [{
                      dimensions: { databaseId: dbId, query: 'SELECT * FROM sessions WHERE token = 1' },
                      count: 10,
                      sum: { rowsRead: 2_000_000, rowsWritten: 0, queryDurationMs: 100 },
                    }]
                  : [],
                currentByRowsWritten: [],
                currentByDuration: [],
                priorByRowsRead: [],
                priorByRowsWritten: [],
                priorByDuration: [],
              }],
            },
          },
        })
      }
      return jsonResponse({ error: 'unexpected' }, 404)
    }

    // 1. Prior findings issue exists (long body); batch 1 scans db-01 & db-02 cleanly (retrying HTTP 500 on db-02),
    // hits 5-min window on db-03, and returns UpsertStateIssue with preserveBodyWithMarker so the full body is preserved.
    const priorFindingsIssue = makeStateIssue('d1-query-review', `Old week findings\n${'x'.repeat(2000)}`)
    const startMs = Date.now()
    const batch1Res = await runBuiltinAutomationModule({
      routine: 'd1-query-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      stateKey: 'd1-query-review',
      stateIssue: priorFindingsIssue,
      scriptEnv: {
        D1_DATABASE_PREFIXES: 'tenant-',
        D1_AS_OF_DATE: '2026-12-10',
        D1_GRAPHQL_MAX_REQUESTS_PER_WINDOW: '3',
        D1_GRAPHQL_WINDOW_MS: '300000',
        D1_TIME_BUDGET_MS: '1000',
      },
      toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken, CLOUDFLARE_ACCOUNT_ID: accountId },
      strictToolSecrets: true,
      fetch: batchFetch,
    })
    expect(Date.now() - startMs).toBeLessThan(1500)
    expect(injected500).toBe(true)
    expect(queriedDbs).toEqual(['db-01', 'db-02'])
    expect(observedCurrentStarts).toEqual(['2026-12-03', '2026-12-03'])
    expect(batch1Res._tag).toBe('Ok')
    let savedBody = ''
    if (batch1Res._tag === 'Ok') {
      expect(batch1Res.value.decision._tag).toBe('UpsertStateIssue')
      if (batch1Res.value.decision._tag === 'UpsertStateIssue') {
        expect(batch1Res.value.decision.preserveBodyWithMarker?.key).toBe('d1-sweep')
        const val = batch1Res.value.decision.preserveBodyWithMarker?.value ?? ''
        expect(val).toMatch(/^v2:2026-12-10:[0-9a-f]{16}:clean:db-02$/)
        savedBody = `<!-- pulld:state-data:d1-sweep:${val} -->\n\n${priorFindingsIssue.body}`
      }
    }

    // 1b. Final batch with findings instructs the agent to clear the sweep cursor
    queriedDbs = []
    regressDbId = 'db-04'
    const finalBatchWithFindingsRes = await runBuiltinAutomationModule({
      routine: 'd1-query-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      stateKey: 'd1-query-review',
      stateIssue: makeStateIssue('d1-query-review', savedBody),
      scriptEnv: {
        D1_DATABASE_PREFIXES: 'tenant-',
        D1_AS_OF_DATE: '2026-12-10',
        D1_GRAPHQL_MAX_REQUESTS_PER_WINDOW: '10',
        D1_TIME_BUDGET_MS: '1000',
      },
      toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken, CLOUDFLARE_ACCOUNT_ID: accountId },
      strictToolSecrets: true,
      fetch: batchFetch,
    })
    expect(queriedDbs).toEqual(['db-03', 'db-04'])
    expect(finalBatchWithFindingsRes._tag).toBe('Ok')
    if (finalBatchWithFindingsRes._tag === 'Ok' && finalBatchWithFindingsRes.value.decision._tag === 'InvokeAgent') {
      expect(finalBatchWithFindingsRes.value.decision.context?.clearSweepCursor).toBe(true)
      expect(finalBatchWithFindingsRes.value.decision.prompt).toContain('pulld:state-data:d1-sweep')
    }
    regressDbId = null

    // 2. Next-day daily run (2026-12-11): reuses 2026-12-10 sweep windows, resumes db-03..db-04 (never starves tail),
    // and closes the resolved prior findings issue once the full 2026-12-10 sweep completes cleanly.
    queriedDbs = []
    observedCurrentStarts = []
    const nextDayResumeRes = await runBuiltinAutomationModule({
      routine: 'd1-query-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      stateKey: 'd1-query-review',
      stateIssue: makeStateIssue('d1-query-review', savedBody),
      scriptEnv: {
        D1_DATABASE_PREFIXES: 'tenant-',
        D1_AS_OF_DATE: '2026-12-11',
        D1_GRAPHQL_MAX_REQUESTS_PER_WINDOW: '3',
        D1_GRAPHQL_WINDOW_MS: '300000',
        D1_TIME_BUDGET_MS: '1000',
      },
      toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken, CLOUDFLARE_ACCOUNT_ID: accountId },
      strictToolSecrets: true,
      fetch: batchFetch,
    })
    expect(queriedDbs).toEqual(['db-03', 'db-04'])
    expect(observedCurrentStarts).toEqual(['2026-12-03', '2026-12-03'])
    expect(nextDayResumeRes._tag).toBe('Ok')
    if (nextDayResumeRes._tag === 'Ok')
      expect(nextDayResumeRes.value.decision._tag).toBe('CloseStateIssue')

    // 2b. Exact 7-day weekly continuation (2026-12-17 after 2026-12-10): opens fresh current weekly window
    // (currentStart 2026-12-10) instead of skipping the week by reusing 2026-12-10, advances round-robin to db-03..db-04,
    // and clears cursor without prematurely closing the issue.
    queriedDbs = []
    observedCurrentStarts = []
    const exactWeeklyCursorRes = await runBuiltinAutomationModule({
      routine: 'd1-query-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      stateKey: 'd1-query-review',
      stateIssue: makeStateIssue('d1-query-review', savedBody),
      scriptEnv: {
        D1_DATABASE_PREFIXES: 'tenant-',
        D1_AS_OF_DATE: '2026-12-17',
        D1_GRAPHQL_MAX_REQUESTS_PER_WINDOW: '10',
        D1_TIME_BUDGET_MS: '1000',
      },
      toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken, CLOUDFLARE_ACCOUNT_ID: accountId },
      strictToolSecrets: true,
      fetch: batchFetch,
    })
    expect(queriedDbs).toEqual(['db-03', 'db-04'])
    expect(observedCurrentStarts).toEqual(['2026-12-10', '2026-12-10'])
    expect(exactWeeklyCursorRes._tag).toBe('Ok')
    if (exactWeeklyCursorRes._tag === 'Ok') {
      expect(exactWeeklyCursorRes.value.decision._tag).toBe('UpsertStateIssue')
      if (exactWeeklyCursorRes.value.decision._tag === 'UpsertStateIssue')
        expect(exactWeeklyCursorRes.value.decision.preserveBodyWithMarker).toEqual({ key: 'd1-sweep', value: null })
    }

    // 3. Weekly/expired cursor (>7 days old): 2026-12-18 still advances round-robin to db-03..db-04 with fresh windows
    // (never starves tail), and clears the cursor WITHOUT closing the stateIssue until a full coherent sweep passes.
    queriedDbs = []
    observedCurrentStarts = []
    regressDbId = null
    const expiredCursorRes = await runBuiltinAutomationModule({
      routine: 'd1-query-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      stateKey: 'd1-query-review',
      stateIssue: makeStateIssue('d1-query-review', savedBody),
      scriptEnv: {
        D1_DATABASE_PREFIXES: 'tenant-',
        D1_AS_OF_DATE: '2026-12-18',
        D1_GRAPHQL_MAX_REQUESTS_PER_WINDOW: '10',
        D1_TIME_BUDGET_MS: '1000',
      },
      toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken, CLOUDFLARE_ACCOUNT_ID: accountId },
      strictToolSecrets: true,
      fetch: batchFetch,
    })
    expect(queriedDbs).toEqual(['db-03', 'db-04'])
    expect(observedCurrentStarts).toEqual(['2026-12-11', '2026-12-11'])
    expect(expiredCursorRes._tag).toBe('Ok')
    if (expiredCursorRes._tag === 'Ok') {
      expect(expiredCursorRes.value.decision._tag).toBe('UpsertStateIssue')
      if (expiredCursorRes.value.decision._tag === 'UpsertStateIssue')
        expect(expiredCursorRes.value.decision.preserveBodyWithMarker).toEqual({ key: 'd1-sweep', value: null })
    }

    // 4. Fleet membership change (adding db-00 before db-02): advances round-robin to db-03..db-04 without closing stateIssue
    queriedDbs = []
    databases = [...databases, { uuid: 'db-00', name: 'tenant-0' }]
    const addedDbRes = await runBuiltinAutomationModule({
      routine: 'd1-query-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      stateKey: 'd1-query-review',
      stateIssue: makeStateIssue('d1-query-review', savedBody),
      scriptEnv: {
        D1_DATABASE_PREFIXES: 'tenant-',
        D1_AS_OF_DATE: '2026-12-10',
        D1_GRAPHQL_MAX_REQUESTS_PER_WINDOW: '10',
        D1_TIME_BUDGET_MS: '1000',
      },
      toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken, CLOUDFLARE_ACCOUNT_ID: accountId },
      strictToolSecrets: true,
      fetch: batchFetch,
    })
    expect(queriedDbs).toEqual(['db-03', 'db-04'])
    expect(addedDbRes._tag).toBe('Ok')
    if (addedDbRes._tag === 'Ok') {
      expect(addedDbRes.value.decision._tag).toBe('UpsertStateIssue')
      if (addedDbRes.value.decision._tag === 'UpsertStateIssue')
        expect(addedDbRes.value.decision.preserveBodyWithMarker).toEqual({ key: 'd1-sweep', value: null })
    }

    // 5. Issue state disabled (no stateKey and no stateIssue): never pretends to checkpoint; reports incomplete coverage via InvokeAgent
    databases = databases.filter(db => db.uuid !== 'db-00')
    queriedDbs = []
    regressDbId = null
    const noStateRes = await runBuiltinAutomationModule({
      routine: 'd1-query-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      scriptEnv: {
        D1_DATABASE_PREFIXES: 'tenant-',
        D1_AS_OF_DATE: '2026-12-10',
        D1_GRAPHQL_MAX_REQUESTS_PER_WINDOW: '2',
        D1_GRAPHQL_WINDOW_MS: '300000',
        D1_TIME_BUDGET_MS: '1000',
      },
      toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken, CLOUDFLARE_ACCOUNT_ID: accountId },
      strictToolSecrets: true,
      fetch: batchFetch,
    })
    expect(noStateRes._tag).toBe('Ok')
    if (noStateRes._tag === 'Ok') {
      expect(noStateRes.value.decision._tag).toBe('InvokeAgent')
      if (noStateRes.value.decision._tag === 'InvokeAgent') {
        expect(noStateRes.value.decision.context?.fleetTruncated).toBe(true)
        expect(noStateRes.value.decision.context?.resumeCursor).toBeNull()
        expect(noStateRes.value.decision.prompt).toContain('issue state tracking is disabled')
      }
    }

    // 6. Slow/stalled GraphQL request on db-02 aborts at D1_TIME_BUDGET_MS and checkpoints progress for db-01 cleanly
    queriedDbs = []
    stallDbId = 'db-02'
    const stallStart = Date.now()
    const stalledRes = await runBuiltinAutomationModule({
      routine: 'd1-query-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      stateKey: 'd1-query-review',
      scriptEnv: {
        D1_DATABASE_PREFIXES: 'tenant-',
        D1_AS_OF_DATE: '2026-12-10',
        D1_TIME_BUDGET_MS: '80',
      },
      toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken, CLOUDFLARE_ACCOUNT_ID: accountId },
      strictToolSecrets: true,
      fetch: batchFetch,
    })
    expect(Date.now() - stallStart).toBeLessThan(1000)
    expect(queriedDbs).toEqual(['db-01'])
    expect(stalledRes._tag).toBe('Ok')
    if (stalledRes._tag === 'Ok') {
      expect(stalledRes.value.decision._tag).toBe('UpsertStateIssue')
      if (stalledRes.value.decision._tag === 'UpsertStateIssue')
        expect(stalledRes.value.decision.preserveBodyWithMarker?.value).toMatch(/^v2:2026-12-10:[0-9a-f]{16}:clean:db-01$/)
    }

    // 7. Early empty inventory page before advertised total_pages (without total_count) marks inventoryTruncated: true
    stallDbId = null
    const earlyEmptyRes = await runBuiltinAutomationModule({
      routine: 'd1-query-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      stateKey: 'd1-query-review',
      stateIssue: makeStateIssue('d1-query-review'),
      scriptEnv: { D1_DATABASE_PREFIXES: 'tenant-' },
      toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken, CLOUDFLARE_ACCOUNT_ID: accountId },
      strictToolSecrets: true,
      fetch: async (input) => {
        const url = requestUrl(input)
        if (url.includes('/d1/database')) {
          const page = Number(new URL(url).searchParams.get('page') ?? '1')
          if (page === 1) {
            return jsonResponse({
              success: true,
              result: [{ uuid: 'db-other-1', name: 'other-1' }],
              result_info: { page: 1, per_page: 1, count: 1, total_pages: 3 },
            })
          }
          return jsonResponse({
            success: true,
            result: [],
            result_info: { page: 2, per_page: 1, count: 0, total_pages: 3 },
          })
        }
        return jsonResponse({ data: { viewer: { accounts: [{}] } } })
      },
    })
    expect(earlyEmptyRes._tag).toBe('Ok')
    if (earlyEmptyRes._tag === 'Ok') {
      expect(earlyEmptyRes.value.decision._tag).toBe('InvokeAgent')
      if (earlyEmptyRes.value.decision._tag === 'InvokeAgent')
        expect(earlyEmptyRes.value.decision.context?.inventoryTruncated).toBe(true)
    }

    // 8. Slow/stalled inventory request aborts at D1_TIME_BUDGET_MS and marks inventoryTruncated: true without closing stateIssue
    stallDbId = null
    stallInventory = true
    const invStart = Date.now()
    const stalledInvRes = await runBuiltinAutomationModule({
      routine: 'd1-query-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      stateKey: 'd1-query-review',
      stateIssue: makeStateIssue('d1-query-review'),
      scriptEnv: {
        D1_DATABASE_PREFIXES: 'tenant-',
        D1_AS_OF_DATE: '2026-12-10',
        D1_TIME_BUDGET_MS: '80',
      },
      toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken, CLOUDFLARE_ACCOUNT_ID: accountId },
      strictToolSecrets: true,
      fetch: batchFetch,
    })
    expect(Date.now() - invStart).toBeLessThan(1000)
    expect(stalledInvRes._tag).toBe('Ok')
    if (stalledInvRes._tag === 'Ok') {
      expect(stalledInvRes.value.decision._tag).toBe('InvokeAgent')
      if (stalledInvRes.value.decision._tag === 'InvokeAgent')
        expect(stalledInvRes.value.decision.context?.inventoryTruncated).toBe(true)
    }

    // 9. cf-d1-query-summary aborts immediately during 429 Retry-After wait when tool signal cancels
    const summaryLoaded = await runBuiltinAutomationModule({
      routine: 'd1-query-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/site',
      headSha: 'abc1234',
      scriptEnv: { D1_DATABASE_PREFIXES: 'tenant-' },
      toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken, CLOUDFLARE_ACCOUNT_ID: accountId },
      strictToolSecrets: true,
      fetch: async (input) => {
        const url = requestUrl(input)
        if (url.includes('/d1/database')) {
          return jsonResponse({
            success: true,
            result: [],
            result_info: { page: 1, per_page: 100, count: 0, total_count: 0, total_pages: 1 },
          })
        }
        return jsonResponse({ data: { viewer: { accounts: [{}] } } })
      },
    })
    expect(summaryLoaded._tag).toBe('Ok')
    if (summaryLoaded._tag === 'Ok') {
      const registry = createPulldToolRegistry(summaryLoaded.value.tools)
      const abortController = new AbortController()
      let gqlAttempts = 0
      const abortStart = Date.now()
      const cancelledOut = await registry.execute('cf-d1-query-summary', { 'database-id': 'db-01' }, {
        repository: 'acme/site',
        workspaceDir: REPO_ROOT,
        scriptEnv: { D1_DATABASE_PREFIXES: 'tenant-' },
        toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken, CLOUDFLARE_ACCOUNT_ID: accountId },
        strictToolSecrets: true,
        signal: abortController.signal,
        fetch: async (input) => {
          const url = requestUrl(input)
          if (url.includes('/d1/database')) {
            return jsonResponse({
              success: true,
              result: [{ uuid: 'db-01', name: 'tenant-1' }],
              result_info: { page: 1, per_page: 100, count: 1, total_count: 1, total_pages: 1 },
            })
          }
          gqlAttempts++
          setTimeout(() => abortController.abort(), 20)
          return new Response('rate limited', { status: 429, headers: { 'retry-after': '60' } })
        },
      })
      expect(Date.now() - abortStart).toBeLessThan(1000)
      expect(gqlAttempts).toBe(1)
      expect(cancelledOut.ok).toBe(false)
    }
  })

  it('persists and reloads D1 checkpoints losslessly across >12 KiB state issues under github-actions[bot] for both built-in and example routines', async () => {
    const accountId = 'cf_account_e2e_789'
    const tailSentinel = 'TAIL_FINDING_PRESERVED_PAST_20KB'
    const initialLongBody = `Existing triage summary\n\n${'A'.repeat(20_000)}\n\n${tailSentinel}\n\n<!-- pulld:state:d1-query-review -->`

    for (const mode of ['builtin', 'example'] as const) {
      let liveIssueBody = initialLongBody
      let liveIssueTitle = 'D1 query review findings'
      let liveIssueState: 'open' | 'closed' = 'open'
      let openIssuesReads = 0
      let patchSentTitle: string | undefined
      let queriedDbs: string[] = []
      let relayCalls = 0
      const concurrentEditSentinel = 'CONCURRENT_MAINTAINER_EDIT_DURING_RUN'

      const mockFetch: typeof globalThis.fetch = async (input, init) => {
        const url = requestUrl(input)
        const method = init?.method ?? 'GET'
        if (url.includes('relay.pulld.dev')) {
          relayCalls++
          return jsonResponse({ error: 'unexpected relay call' }, 500)
        }
        if (url.endsWith('/user'))
          return jsonResponse({ login: 'github-actions[bot]' })
        if (url.includes('/issues?state=open')) {
          openIssuesReads++
          // Simulate a concurrent edit to both title and body after run 1's initial loadStateIssue and before publishUpsertIssue
          if (openIssuesReads === 2) {
            liveIssueTitle = 'D1 query review findings (maintainer updated title)'
            liveIssueBody = `${liveIssueBody}\n\n${concurrentEditSentinel}`
          }
          return jsonResponse(liveIssueState === 'open'
            ? [{
                number: 77,
                title: liveIssueTitle,
                state: 'open',
                html_url: 'https://github.com/acme/site/issues/77',
                updated_at: '2026-12-10T00:00:00Z',
                labels: [{ name: 'pulld' }],
                user: { login: 'github-actions[bot]', type: 'Bot' },
                author_association: 'NONE',
                body: liveIssueBody,
              }]
            : [])
        }
        if (url.includes('/issues/77/comments'))
          return jsonResponse([])
        if (url.endsWith('/issues/77') && method === 'PATCH') {
          const patch = JSON.parse(String(init?.body ?? '{}')) as { title?: string, body?: string, state?: 'open' | 'closed' }
          patchSentTitle = patch.title
          if (typeof patch.body === 'string')
            liveIssueBody = patch.body
          if (patch.state === 'closed' || patch.state === 'open')
            liveIssueState = patch.state
          return jsonResponse({ number: 77, html_url: 'https://github.com/acme/site/issues/77' })
        }
        if (url.includes('/d1/database')) {
          return jsonResponse({
            success: true,
            result: [
              { uuid: 'db-01', name: 'tenant-1' },
              { uuid: 'db-02', name: 'tenant-2' },
              { uuid: 'db-03', name: 'tenant-3' },
              { uuid: 'db-04', name: 'tenant-4' },
            ],
            result_info: { page: 1, per_page: 100, count: 4, total_count: 4, total_pages: 1 },
          })
        }
        if (url.endsWith('/graphql')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { variables?: { databaseId?: string } }
          queriedDbs.push(parsed.variables?.databaseId ?? '')
          return jsonResponse({
            data: {
              viewer: {
                accounts: [{
                  currentByRowsRead: [],
                  currentByRowsWritten: [],
                  currentByDuration: [],
                  priorByRowsRead: [],
                  priorByRowsWritten: [],
                  priorByDuration: [],
                }],
              },
            },
          })
        }
        return jsonResponse({}, 404)
      }

      const baseActionOpts = {
        relayUrl: 'https://relay.pulld.dev',
        repository: 'acme/site',
        headSha: 'abcdef1234567890abcdef1234567890abcdef12',
        workspaceDir: REPO_ROOT,
        stateKey: 'd1-query-review',
        ...(mode === 'builtin'
          ? { routine: 'd1-query-review' }
          : { automationScript: 'examples/automations/d1-query-review.ts' }),
        allowedOutputs: ['propose_patch', 'upsert_issue', 'comment'] as const,
        scriptEnv: {
          D1_DATABASE_PREFIXES: 'tenant-',
          D1_AS_OF_DATE: '2026-12-10',
          D1_GRAPHQL_MAX_REQUESTS_PER_WINDOW: '2',
          D1_GRAPHQL_WINDOW_MS: '300000',
          D1_TIME_BUDGET_MS: '1000',
        },
        toolSecrets: { CLOUDFLARE_API_TOKEN: cfToken, CLOUDFLARE_ACCOUNT_ID: accountId },
        githubToken: 'ghs_test_token',
        relayToken: 'static-client-token',
        skipSnapshot: true,
        fetch: mockFetch,
        onLog: () => {},
      }

      // Run 1: checkpoints db-02 on the live 20KB issue at publish time WITHOUT overwriting concurrent body/title edits
      const run1 = await runAction(baseActionOpts)
      expect(run1._tag).toBe('Ok')
      expect(queriedDbs).toEqual(['db-01', 'db-02'])
      expect(liveIssueState).toBe('open')
      expect(patchSentTitle).toBeUndefined()
      expect(liveIssueBody).toMatch(/^<!-- pulld:state-data:d1-sweep:v2:2026-12-10:[0-9a-f]{16}:clean:db-02 -->/)
      expect(liveIssueBody).toContain(tailSentinel)
      expect(liveIssueBody).toContain(concurrentEditSentinel)
      expect(liveIssueBody.length).toBeGreaterThan(20_000)

      // Run 2 (next day): real loadStateIssue reloads the github-actions[bot] issue, resumes at db-03..db-04, and closes it
      queriedDbs = []
      const run2 = await runAction({
        ...baseActionOpts,
        scriptEnv: {
          ...baseActionOpts.scriptEnv,
          D1_AS_OF_DATE: '2026-12-11',
        },
      })
      expect(run2._tag).toBe('Ok')
      expect(queriedDbs).toEqual(['db-03', 'db-04'])
      expect(liveIssueState).toBe('closed')
      expect(relayCalls).toBe(0)
    }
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
    compareResponses?: Record<string, { status: string, files?: Array<{ filename?: string, previous_filename?: string | null }> | null } | 'error'>
    openPullRequests?: Array<{ number: number, title: string, headRefName: string, body?: string }>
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
      if (req.args[0] === 'pr' && req.args[1] === 'list') {
        return {
          exitCode: 0,
          stdout: JSON.stringify(options.openPullRequests ?? []),
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
        }
      }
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
    await mkdir(join(manifestDir, 'perf'), { recursive: true })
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
    const incompleteManifestRes = await runBuiltinAutomationModule({
      routine: 'perf-review',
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

  it('supports PERF_MODE=regression zero-token Suspect stateIssue updates and immediate confirmed regression dispatch', async () => {
    // 1-run slowdown on latest commit (< persistenceCount 3) -> zero-token UpsertStateIssue with Suspect + status tables
    // Also preserves existing optimization cooldown markers from stateIssue.body
    const oneRunSuspect = [
      ...Array.from({ length: 9 }, () => ({ headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1 })),
      { headMin: 118, parentMin: 100, deltaPercent: 18, controlPercent: 1 },
    ]
    const priorCooldownMarker = '<!-- pulld:perf-opportunity:engine/parse-query:2026-12-09T00:00:00.000Z -->'
    const suspectRes = await runBuiltinAutomationModule({
      routine: 'perf-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: shaForIndex(9),
      stateIssue: makeStateIssue('perf-review', `Prior optimization\n${priorCooldownMarker}`),
      githubToken: 'ghp_test_token_123456',
      scriptEnv: { PERF_MODE: 'regression' },
      spawnProcess: buildPerfMockSpawn(oneRunSuspect),
    })
    expect(suspectRes._tag).toBe('Ok')
    if (suspectRes._tag === 'Ok') {
      expect(suspectRes.value.decision._tag).toBe('UpsertStateIssue')
      if (suspectRes.value.decision._tag === 'UpsertStateIssue') {
        expect(suspectRes.value.decision.title).toContain('1 suspect slowdown')
        expect(suspectRes.value.decision.body).toContain('engine/decode-parquet')
        expect(suspectRes.value.decision.body).toContain('1/3')
        expect(suspectRes.value.decision.body).toContain('### Benchmark Status')
        expect(suspectRes.value.decision.body).toContain(priorCooldownMarker)
        expect(suspectRes.value.decision.body.indexOf(priorCooldownMarker)).toBeLessThan(
          suspectRes.value.decision.body.indexOf('### Suspects'),
        )
      }
    }

    // Crafted benchmark IDs or units containing HTML state markers are escaped before publishing
    const craftedMarkerSamples: PerfSampleInput[] = [
      ...Array.from({ length: 9 }, () => ({ headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1 })),
      {
        headMin: 100,
        parentMin: 100,
        deltaPercent: 0,
        controlPercent: 1,
        extraBenchmarks: [{
          id: 'evil<!-- pulld:state:other-key -->',
          kind: 'time',
          unit: 'ms<!-- pulld:state:hijack -->',
          head: { min: 130, median: 130 },
          parent: { min: 100, median: 100 },
          control: { min: 130, median: 130 },
          deltaPercent: 30,
          controlPercent: 1,
          verified: true,
        }],
      },
    ]
    const craftedRes = await runBuiltinAutomationModule({
      routine: 'perf-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: shaForIndex(9),
      githubToken: 'ghp_test_token_123456',
      scriptEnv: { PERF_MODE: 'regression' },
      spawnProcess: buildPerfMockSpawn(craftedMarkerSamples),
    })
    expect(craftedRes._tag).toBe('Ok')
    if (craftedRes._tag === 'Ok' && craftedRes.value.decision._tag === 'UpsertStateIssue') {
      expect(craftedRes.value.decision.body).not.toContain('<!-- pulld:state:other-key -->')
      expect(craftedRes.value.decision.body).not.toContain('<!-- pulld:state:hijack -->')
      expect(craftedRes.value.decision.body).toContain('&lt;!-- pulld:state:other-key --&gt;')
    }

    // Large benchmark inventory (>200 benchmarks) stays within automation text field limit while keeping suspects
    const hugeManifestDir = await createTempDir('pulld-perf-huge-')
    await mkdir(join(hugeManifestDir, 'perf'), { recursive: true })
    await writeFile(
      join(hugeManifestDir, 'perf', 'benchmarks.json'),
      JSON.stringify({
        harness: 1,
        benchmarks: [
          { id: 'engine/decode-parquet', kind: 'time' },
          ...Array.from({ length: 240 }, (_, i) => ({ id: `suite/very-long-benchmark-name-entry-${String(i).padStart(3, '0')}`, kind: 'time' })),
        ],
      }),
      'utf8',
    )
    const hugeSuspectRes = await runBuiltinAutomationModule({
      routine: 'perf-review',
      workspaceDir: hugeManifestDir,
      repository: 'acme/pkg',
      headSha: shaForIndex(9),
      githubToken: 'ghp_test_token_123456',
      scriptEnv: { PERF_MODE: 'regression' },
      spawnProcess: buildPerfMockSpawn(oneRunSuspect),
    })
    expect(hugeSuspectRes._tag).toBe('Ok')
    if (hugeSuspectRes._tag === 'Ok') {
      expect(hugeSuspectRes.value.decision._tag).toBe('UpsertStateIssue')
      if (hugeSuspectRes.value.decision._tag === 'UpsertStateIssue') {
        expect(hugeSuspectRes.value.decision.body.length).toBeLessThanOrEqual(15_000)
        expect(hugeSuspectRes.value.decision.body).toContain('engine/decode-parquet')
        expect(hugeSuspectRes.value.decision.body).toContain('omitted to stay within GitHub issue limits')
      }
    }

    // 2-run slowdown -> zero-token UpsertStateIssue showing 2/3 consecutive
    const twoRunSuspect = [
      ...Array.from({ length: 8 }, () => ({ headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1 })),
      { headMin: 118, parentMin: 100, deltaPercent: 18, controlPercent: 1 },
      { headMin: 119, parentMin: 118, deltaPercent: 0.8, controlPercent: 1 },
    ]
    const suspectTwoRes = await runBuiltinAutomationModule({
      routine: 'perf-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: shaForIndex(9),
      githubToken: 'ghp_test_token_123456',
      scriptEnv: { PERF_MODE: 'regression' },
      spawnProcess: buildPerfMockSpawn(twoRunSuspect),
    })
    expect(suspectTwoRes._tag).toBe('Ok')
    if (suspectTwoRes._tag === 'Ok' && suspectTwoRes.value.decision._tag === 'UpsertStateIssue') {
      expect(suspectTwoRes.value.decision.body).toContain('2/3')
    }

    // Confirmed 3-run regression in regression mode -> InvokeAgent immediately with priority 8
    const confirmed = [
      ...Array.from({ length: 7 }, () => ({ headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1 })),
      { headMin: 118, parentMin: 100, deltaPercent: 18, controlPercent: 1 },
      { headMin: 118, parentMin: 118, deltaPercent: 0, controlPercent: 1 },
      { headMin: 118, parentMin: 118, deltaPercent: 0, controlPercent: 1 },
    ]
    const confirmedRes = await runBuiltinAutomationModule({
      routine: 'perf-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: shaForIndex(9),
      githubToken: 'ghp_test_token_123456',
      scriptEnv: { PERF_MODE: 'regression' },
      spawnProcess: buildPerfMockSpawn(confirmed),
    })
    expect(confirmedRes._tag).toBe('Ok')
    if (confirmedRes._tag === 'Ok') {
      expect(confirmedRes.value.decision._tag).toBe('InvokeAgent')
      if (confirmedRes.value.decision._tag === 'InvokeAgent') {
        expect(confirmedRes.value.decision.priority).toBe(8)
        expect(confirmedRes.value.decision.context?.mode).toBe('regression')
      }
    }

    // Steady in regression mode -> closes open stateIssue (never dispatches largest-cost opportunity)
    const steadySamples = Array.from({ length: 10 }, () => ({ headMin: 100, parentMin: 100, deltaPercent: 0, controlPercent: 1 }))
    const steadyClose = await runBuiltinAutomationModule({
      routine: 'perf-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: shaForIndex(9),
      stateIssue: makeStateIssue('perf-review'),
      githubToken: 'ghp_test_token_123456',
      scriptEnv: { PERF_MODE: 'regression' },
      spawnProcess: buildPerfMockSpawn(steadySamples),
    })
    expect(steadyClose._tag).toBe('Ok')
    if (steadyClose._tag === 'Ok')
      expect(steadyClose.value.decision._tag).toBe('CloseStateIssue')
  })

  it('selects largest-cost opportunity in PERF_MODE=optimize with manifest metadata, open-PR dedupe, and cooldown', async () => {
    const manifestDir = await createTempDir('pulld-perf-optimize-')
    await mkdir(join(manifestDir, 'perf'), { recursive: true })
    await writeFile(
      join(manifestDir, 'perf', 'benchmarks.json'),
      JSON.stringify({
        harness: 1,
        build: 'pnpm build',
        benchmarks: [
          {
            id: 'engine/decode-parquet',
            kind: 'time',
            unit: 'ms',
            case: 'scripts/perf/cases/decode-parquet.mjs',
            source: 'src/engine/parquet.ts',
            measures: 'Decode 50k parquet rows',
          },
          {
            id: 'engine/parse-query',
            kind: 'time',
            unit: 'ms',
            case: 'scripts/perf/cases/parse-query.mjs',
            source: 'src/engine/query.ts',
            measures: 'Parse 1k SQL queries',
            build: 'pnpm build:engine',
          },
          {
            id: 'engine/dist-bytes',
            kind: 'count',
            unit: 'bytes',
            case: 'scripts/perf/cases/dist-bytes.mjs',
            source: 'src/engine/index.ts',
            measures: 'Bundle size',
          },
        ],
      }),
      'utf8',
    )

    const steadyMulti: PerfSampleInput[] = Array.from({ length: 10 }, () => ({
      headMin: 45,
      parentMin: 45,
      deltaPercent: 0,
      controlPercent: 1,
      extraBenchmarks: [
        {
          id: 'engine/parse-query',
          kind: 'time',
          unit: 'ms',
          head: { min: 180, median: 185 },
          parent: { min: 180, median: 184 },
          control: { min: 180, median: 185 },
          deltaPercent: 0,
          controlPercent: 0.8,
          verified: true,
        },
        {
          id: 'engine/dist-bytes',
          kind: 'count',
          unit: 'bytes',
          head: { min: 250_000, median: 250_000 },
          parent: { min: 250_000, median: 250_000 },
          control: { min: 250_000, median: 250_000 },
          deltaPercent: 0,
          controlPercent: 0,
          verified: true,
        },
      ],
    }))

    // 1. Picks highest-cost time benchmark (engine/parse-query: 180ms > engine/decode-parquet: 45ms)
    // Keeps untrusted manifest build strings in context only (never interpolated into prompt commands)
    const largestRes = await runBuiltinAutomationModule({
      routine: 'perf-review',
      workspaceDir: manifestDir,
      repository: 'acme/pkg',
      headSha: shaForIndex(9),
      githubToken: 'ghp_test_token_123456',
      scriptEnv: { PERF_AS_OF_DATE: '2026-12-10T00:00:00Z' },
      spawnProcess: buildPerfMockSpawn(steadyMulti),
    })
    expect(largestRes._tag).toBe('Ok')
    if (largestRes._tag === 'Ok') {
      expect(largestRes.value.decision._tag).toBe('InvokeAgent')
      if (largestRes.value.decision._tag === 'InvokeAgent') {
        expect(largestRes.value.decision.prompt).toContain('scripts/perf/run.mjs')
        expect(largestRes.value.decision.prompt).toContain('perf/**')
        expect(largestRes.value.decision.prompt).toContain('ONE focused change')
        expect(largestRes.value.decision.prompt).not.toContain('pnpm build:engine')
        expect(largestRes.value.decision.context?.opportunity).toMatchObject({
          kind: 'largest-cost',
          benchmarkId: 'engine/parse-query',
          metricKind: 'time',
          case: 'scripts/perf/cases/parse-query.mjs',
          source: 'src/engine/query.ts',
          measures: 'Parse 1k SQL queries',
          build: 'pnpm build:engine',
          latestMin: 180,
          latestMedian: 185,
        })
      }
    }

    // Symlinked perf/benchmarks.json escaping workspaceDir is ignored
    const symlinkWs = await createTempDir('pulld-perf-symlink-ws-')
    const outsideManifestDir = await createTempDir('pulld-perf-symlink-outside-')
    const outsideManifestPath = join(outsideManifestDir, 'benchmarks.json')
    await writeFile(outsideManifestPath, JSON.stringify({ harness: 1, benchmarks: [{ id: 'engine/decode-parquet', kind: 'time' }] }), 'utf8')
    await mkdir(join(symlinkWs, 'perf'), { recursive: true })
    await symlink(outsideManifestPath, join(symlinkWs, 'perf', 'benchmarks.json'))
    const symlinkRes = await runBuiltinAutomationModule({
      routine: 'perf-review',
      workspaceDir: symlinkWs,
      repository: 'acme/pkg',
      headSha: shaForIndex(9),
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn(steadyMulti),
    })
    expect(symlinkRes._tag).toBe('Ok')
    if (symlinkRes._tag === 'Ok')
      expect(symlinkRes.value.decision).toEqual({ _tag: 'Skip' })

    // 2. Open PR already targets engine/parse-query -> skips it and picks engine/decode-parquet next
    const dedupedPrRes = await runBuiltinAutomationModule({
      routine: 'perf-review',
      workspaceDir: manifestDir,
      repository: 'acme/pkg',
      headSha: shaForIndex(9),
      githubToken: 'ghp_test_token_123456',
      scriptEnv: { PERF_AS_OF_DATE: '2026-12-10T00:00:00Z' },
      spawnProcess: buildPerfMockSpawn(steadyMulti, {
        openPullRequests: [
          { number: 42, title: 'perf: speed up engine/parse-query', headRefName: 'perf/engine-parse-query' },
        ],
      }),
    })
    expect(dedupedPrRes._tag).toBe('Ok')
    if (dedupedPrRes._tag === 'Ok' && dedupedPrRes.value.decision._tag === 'InvokeAgent') {
      expect(dedupedPrRes.value.decision.context?.opportunity).toMatchObject({
        kind: 'largest-cost',
        benchmarkId: 'engine/decode-parquet',
        build: 'pnpm build',
      })
    }

    // 3. Cooldown markers on both time benchmarks -> falls through to count benchmark (engine/dist-bytes)
    const cooldownState = makeStateIssue(
      'perf-review',
      [
        '<!-- pulld:perf-opportunity:engine/parse-query:2026-12-08T00:00:00Z -->',
        '<!-- pulld:perf-opportunity:engine/decode-parquet:2026-12-09T00:00:00Z -->',
      ].join('\n'),
    )
    const countFallbackRes = await runBuiltinAutomationModule({
      routine: 'perf-review',
      workspaceDir: manifestDir,
      repository: 'acme/pkg',
      headSha: shaForIndex(9),
      stateIssue: cooldownState,
      githubToken: 'ghp_test_token_123456',
      scriptEnv: { PERF_AS_OF_DATE: '2026-12-10T00:00:00Z', PERF_OPPORTUNITY_COOLDOWN_DAYS: '7' },
      spawnProcess: buildPerfMockSpawn(steadyMulti),
    })
    expect(countFallbackRes._tag).toBe('Ok')
    if (countFallbackRes._tag === 'Ok' && countFallbackRes.value.decision._tag === 'InvokeAgent') {
      expect(countFallbackRes.value.decision.context?.opportunity).toMatchObject({
        kind: 'largest-cost',
        benchmarkId: 'engine/dist-bytes',
        metricKind: 'count',
        latestMin: 250_000,
      })
    }

    // 4. All candidates in cooldown -> returns Skip (does NOT close stateIssue)
    const allCooldownState = makeStateIssue(
      'perf-review',
      [
        '<!-- pulld:perf-opportunity:engine/parse-query:2026-12-08T00:00:00Z -->',
        '<!-- pulld:perf-opportunity:engine/decode-parquet:2026-12-09T00:00:00Z -->',
        '<!-- pulld:perf-opportunity:engine/dist-bytes:2026-12-09T12:00:00Z -->',
      ].join('\n'),
    )
    const allCooldownRes = await runBuiltinAutomationModule({
      routine: 'perf-review',
      workspaceDir: manifestDir,
      repository: 'acme/pkg',
      headSha: shaForIndex(9),
      stateIssue: allCooldownState,
      githubToken: 'ghp_test_token_123456',
      scriptEnv: { PERF_AS_OF_DATE: '2026-12-10T00:00:00Z', PERF_OPPORTUNITY_COOLDOWN_DAYS: '7' },
      spawnProcess: buildPerfMockSpawn(steadyMulti),
    })
    expect(allCooldownRes._tag).toBe('Ok')
    if (allCooldownRes._tag === 'Ok')
      expect(allCooldownRes.value.decision).toEqual({ _tag: 'Skip' })
  })

  it('uses --jq projections for trees, commits, and compare and handles >64 KiB notes trees cleanly', async () => {
    const samples = Array.from({ length: 10 }, () => ({ headMin: 100, parentMin: 100, deltaPercent: 0.1, controlPercent: 1.0 }))
    const baseSpawn = buildPerfMockSpawn(samples, {
      trailingUnmeasuredCommits: [{ sha: shaForIndex(99), parentSha: shaForIndex(9) }],
      compareResponses: {
        [`${shaForIndex(9)}...${shaForIndex(99)}`]: {
          status: 'ahead',
          files: [{ filename: 'README.md' }],
        },
      },
    })

    const observedArgs: Array<readonly string[]> = []
    const extraTreeEntries = Array.from({ length: 800 }, (_, idx) => {
      const sha = (idx + 500).toString(16).padStart(40, '0')
      return {
        path: `${sha.slice(0, 2)}/${sha.slice(2)}`,
        type: 'blob',
        sha: `e${idx}`.padEnd(40, 'f'),
      }
    })

    const res = await runBuiltinAutomationModule({
      routine: 'perf-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: shaForIndex(99),
      githubToken: 'ghp_test_token_123456',
      spawnProcess: async (req) => {
        observedArgs.push(req.args)
        const baseOut = await baseSpawn(req)
        if ((req.args[1] ?? '').includes('/git/trees/')) {
          const parsed = JSON.parse(baseOut.stdout) as { tree: unknown[] }
          const oversizedTree = JSON.stringify({ truncated: false, tree: [...parsed.tree, ...extraTreeEntries] })
          expect(oversizedTree.length).toBeGreaterThan(64 * 1024)
          return { ...baseOut, stdout: oversizedTree }
        }
        return baseOut
      },
    })

    expect(res._tag).toBe('Ok')
    if (res._tag === 'Ok')
      expect(res.value.decision).toEqual({ _tag: 'Skip' })

    const treeCall = observedArgs.find(args => (args[1] ?? '').includes('/git/trees/'))
    const commitsCall = observedArgs.find(args => (args[1] ?? '').includes('/commits?per_page='))
    const compareCall = observedArgs.find(args => (args[1] ?? '').includes('/compare/'))
    expect(treeCall).toContain('--jq')
    expect(commitsCall).toContain('--jq')
    expect(compareCall).toContain('--jq')
    const compareJq = compareCall?.[compareCall.indexOf('--jq') + 1] ?? ''
    expect(compareJq).toContain('else null end')

    // Missing/null compare files on status: 'ahead' must NOT bridge the gap and close an open stateIssue
    const nullFilesRes = await runBuiltinAutomationModule({
      routine: 'perf-review',
      workspaceDir: REPO_ROOT,
      repository: 'acme/pkg',
      headSha: shaForIndex(99),
      stateIssue: makeStateIssue('perf-review'),
      githubToken: 'ghp_test_token_123456',
      spawnProcess: buildPerfMockSpawn(samples, {
        trailingUnmeasuredCommits: [{ sha: shaForIndex(99), parentSha: shaForIndex(9) }],
        compareResponses: {
          [`${shaForIndex(9)}...${shaForIndex(99)}`]: {
            status: 'ahead',
            files: null,
          },
        },
      }),
    })
    expect(nullFilesRes._tag).toBe('Ok')
    if (nullFilesRes._tag === 'Ok')
      expect(nullFilesRes.value.decision).toEqual({ _tag: 'Skip' })
  })
})

describe('examples/automations/daily-checkin.ts', () => {
  async function createCheckinWorkspace(report: unknown): Promise<string> {
    const dir = await createTempDir('pulld-daily-checkin-')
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

    const skipRes = await runBuiltinAutomationModule({
      routine: 'daily-checkin',
      workspaceDir: greenDir,
      repository: 'acme/site',
      headSha: '1111111abcdef',
    })
    expect(skipRes._tag).toBe('Ok')
    if (skipRes._tag === 'Ok') {
      expect(skipRes.value.secrets).toEqual([])
      expect(skipRes.value.decision).toEqual({ _tag: 'Skip' })
    }

    const closeRes = await runBuiltinAutomationModule({
      routine: 'daily-checkin',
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
    const unchangedSkip = await runBuiltinAutomationModule({
      routine: 'daily-checkin',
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
    const changedInvoke = await runBuiltinAutomationModule({
      routine: 'daily-checkin',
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

    const traversal = await runBuiltinAutomationModule({
      routine: 'daily-checkin',
      workspaceDir: dir,
      repository: 'acme/site',
      headSha: 'abc1234',
      env: { PATH: process.env.PATH, CHECKIN_REPORT_PATH: '../leak.json' },
    })
    expect(traversal._tag).toBe('Err')

    const symlinkEscape = await runBuiltinAutomationModule({
      routine: 'daily-checkin',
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

    const res = await runBuiltinAutomationModule({
      routine: 'daily-checkin',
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
    const emptyRes = await runBuiltinAutomationModule({
      routine: 'daily-checkin',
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
    const conflictingRes = await runBuiltinAutomationModule({
      routine: 'daily-checkin',
      workspaceDir: conflictingDir,
      repository: 'acme/site',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('daily-checkin'),
    })
    expect(conflictingRes._tag).toBe('Ok')
    if (conflictingRes._tag === 'Ok')
      expect(conflictingRes.value.decision._tag).toBe('InvokeAgent')
  })

  it('supports nested @harlan-zw/nuxt-checkin results, per-item incomplete coverage, and report.prompts', async () => {
    // 1. Clean nested Pass + Skipped with empty prompts -> Skip (or CloseStateIssue)
    const nestedGreenDir = await createCheckinWorkspace({
      observedAt: '2026-12-10T00:00:00Z',
      severity: 'green',
      exitCode: 0,
      coverage: 'complete',
      results: [
        { id: 'uptime', durationMs: 42, result: { _tag: 'Pass' } },
        { id: 'optional-probe', durationMs: 1, result: { _tag: 'Skipped', reason: 'Not configured' } },
      ],
      prompts: [],
    })
    const nestedClean = await runBuiltinAutomationModule({
      routine: 'daily-checkin',
      workspaceDir: nestedGreenDir,
      repository: 'acme/site',
      headSha: 'abc1234',
    })
    expect(nestedClean._tag).toBe('Ok')
    if (nestedClean._tag === 'Ok')
      expect(nestedClean.value.decision).toEqual({ _tag: 'Skip' })

    // 2. Nested Warn / Fail / Unavailable -> InvokeAgent with failingResults mapped from result._tag and result.reason
    const nestedFailDir = await createCheckinWorkspace({
      observedAt: '2026-12-10T00:00:00Z',
      severity: 'green',
      exitCode: 0,
      coverage: 'complete',
      results: [
        { id: 'uptime', durationMs: 42, result: { _tag: 'Pass' } },
        { id: 'latency', durationMs: 88, result: { _tag: 'Warn', reason: 'p95 above 800ms' } },
        { id: 'sentry', durationMs: 12, result: { _tag: 'Unavailable', reason: 'Token expired' } },
        { id: 'db', durationMs: 55, result: { _tag: 'Fail', reason: 'Migration drift' } },
      ],
    })
    const nestedFail = await runBuiltinAutomationModule({
      routine: 'daily-checkin',
      workspaceDir: nestedFailDir,
      repository: 'acme/site',
      headSha: 'abc1234',
    })
    expect(nestedFail._tag).toBe('Ok')
    if (nestedFail._tag === 'Ok' && nestedFail.value.decision._tag === 'InvokeAgent') {
      expect(nestedFail.value.decision.context?.failingResults).toEqual([
        { id: 'latency', status: 'Warn', severity: null, reason: 'p95 above 800ms' },
        { id: 'sentry', status: 'Unavailable', severity: null, reason: 'Token expired' },
        { id: 'db', status: 'Fail', severity: null, reason: 'Migration drift' },
      ])
    }

    // 3. Nested Pass with coverage: 'incomplete' forces incompleteCoverage: true and InvokeAgent
    const nestedIncompleteDir = await createCheckinWorkspace({
      observedAt: '2026-12-10T00:00:00Z',
      severity: 'green',
      exitCode: 0,
      coverage: 'complete',
      results: [
        { id: 'analytics', durationMs: 90, result: { _tag: 'Pass', coverage: 'incomplete', reason: 'Only 2/4 shards replied' } },
      ],
    })
    const nestedIncomplete = await runBuiltinAutomationModule({
      routine: 'daily-checkin',
      workspaceDir: nestedIncompleteDir,
      repository: 'acme/site',
      headSha: 'abc1234',
    })
    expect(nestedIncomplete._tag).toBe('Ok')
    if (nestedIncomplete._tag === 'Ok') {
      expect(nestedIncomplete.value.decision._tag).toBe('InvokeAgent')
      if (nestedIncomplete.value.decision._tag === 'InvokeAgent') {
        expect(nestedIncomplete.value.decision.context?.incompleteCoverage).toBe(true)
        expect(nestedIncomplete.value.decision.context?.failingResults).toEqual([
          { id: 'analytics', status: 'Pass', severity: null, reason: 'Only 2/4 shards replied', coverage: 'incomplete' },
        ])
      }
    }

    // 4. Static report.prompts on a green report does not break zero-token Skip / CloseStateIssue,
    //    while failing reports still pass report.prompts as LLM guidance context.
    const promptsGreenDir = await createCheckinWorkspace({
      observedAt: '2026-12-10T00:00:00Z',
      severity: 'green',
      exitCode: 0,
      coverage: 'complete',
      results: [{ id: 'uptime', durationMs: 10, result: { _tag: 'Pass' } }],
      prompts: [{ id: 'operator-rubric', message: 'Check deploy logs when red' }],
    })
    const promptsGreenSkip = await runBuiltinAutomationModule({
      routine: 'daily-checkin',
      workspaceDir: promptsGreenDir,
      repository: 'acme/site',
      headSha: 'abc1234',
    })
    expect(promptsGreenSkip._tag).toBe('Ok')
    if (promptsGreenSkip._tag === 'Ok')
      expect(promptsGreenSkip.value.decision).toEqual({ _tag: 'Skip' })

    const promptsGreenClose = await runBuiltinAutomationModule({
      routine: 'daily-checkin',
      workspaceDir: promptsGreenDir,
      repository: 'acme/site',
      headSha: 'abc1234',
      stateIssue: makeStateIssue('daily-checkin'),
    })
    expect(promptsGreenClose._tag).toBe('Ok')
    if (promptsGreenClose._tag === 'Ok')
      expect(promptsGreenClose.value.decision._tag).toBe('CloseStateIssue')

    const promptsFailDir = await createCheckinWorkspace({
      observedAt: '2026-12-10T00:00:00Z',
      severity: 'red',
      exitCode: 1,
      coverage: 'complete',
      results: [{ id: 'sentry', durationMs: 10, result: { _tag: 'Fail', reason: '2 new errors' } }],
      prompts: [{ id: 'operator-rubric', message: 'Check deploy logs when red' }],
    })
    const promptsFailRes = await runBuiltinAutomationModule({
      routine: 'daily-checkin',
      workspaceDir: promptsFailDir,
      repository: 'acme/site',
      headSha: 'abc1234',
    })
    expect(promptsFailRes._tag).toBe('Ok')
    if (promptsFailRes._tag === 'Ok') {
      expect(promptsFailRes.value.decision._tag).toBe('InvokeAgent')
      if (promptsFailRes.value.decision._tag === 'InvokeAgent') {
        expect(promptsFailRes.value.decision.context?.promptsCount).toBe(1)
        expect(promptsFailRes.value.decision.context?.actionItemsCount).toBe(0)
        expect(promptsFailRes.value.decision.context?.prompts).toEqual([{ id: 'operator-rubric', message: 'Check deploy logs when red' }])
      }
    }
  })

  it('scopes collect-secrets strictly to collect-command in automations.yml, masks and scrubs values, and rejects reserved keys', async () => {
    const workflowRaw = await readFile(join(REPO_ROOT, '.github/workflows/automations.yml'), 'utf8')
    const workflow = parseYaml(workflowRaw) as {
      on: { workflow_call: { secrets: Record<string, unknown> } }
      jobs: { automation: { steps: Array<{ name?: string, env?: Record<string, string>, run?: string }> } }
    }
    expect(workflow.on.workflow_call.secrets['collect-secrets']).toBeDefined()
    const steps = workflow.jobs.automation.steps
    const actionStep = steps.find(s => s.name === 'Run Pulld Automation Action')
    expect(actionStep?.env).toBeDefined()
    expect(JSON.stringify(actionStep?.env)).not.toContain('collect-secrets')

    const installStep = steps.find(s => s.name === 'Install verify dependencies')
    expect(installStep?.run).toBeDefined()
    expect(installStep!.run).not.toContain('--ro-bind / /')
    expect(installStep!.run).toContain('HOME="/tmp/pulld-verify-home"')
    expect(installStep!.run).toContain('HAS_COLLECT_COMMAND')
    expect(installStep!.run).toContain('git -C "$WORKSPACE" archive HEAD')
    expect(installStep!.run).toContain('/usr/bin/python3 -I -S - "$STAGE_DIR" "$STAGE_ARCHIVE"')
    expect(installStep!.run).toContain('tar -x --no-same-owner -f "$STAGE_ARCHIVE" -C "$STAGE_DIR"')
    expect(installStep!.run).not.toContain('--unlink-first')
    expect(installStep!.run).toContain('cp -R -P --preserve=mode --no-preserve=links')
    expect(installStep!.run).toContain('pnpm install --frozen-lockfile')
    expect(installStep!.run).toContain('npm ci')
    expect(installStep!.run).toContain('stage_dir=')
    const finalizeStep = steps.find(s => s.name === 'Finalize collector install stage')
    expect(finalizeStep?.run).toBeDefined()

    const collectStep = steps.find(s => s.name === 'Collect custom automation context')
    expect(collectStep?.run).toBeDefined()
    expect(collectStep!.run).not.toContain('"--ro-bind", "/", "/"')
    expect(collectStep!.run).toContain('HOME: "/tmp/pulld-collect-home"')
    const tempDir = await createTempDir('pulld-collect-step-')
    const fakeHostHome = await createTempDir('pulld-fake-host-home-')
    const hostCanaryPath = join(fakeHostHome, 'host-canary.txt')
    await writeFile(hostCanaryPath, 'host_home_secret_canary_should_not_be_readable', 'utf8')
    const contextPath = join(tempDir, 'context.json')
    const outputFile = join(tempDir, 'output.log')
    const scriptBody = collectStep!.run!
      .replace('CONTEXT_PATH="/tmp/pulld-schedule-context.json"', `CONTEXT_PATH="${contextPath}"`)
      .replace('COLLECT_OUTPUT_FILE="/tmp/pulld-collect-output.log"', `COLLECT_OUTPUT_FILE="${outputFile}"`)

    const hasRealBwrap = await execFileAsync('bwrap', ['--unshare-pid', '--ro-bind', '/', '/', '--proc', '/proc', '/bin/true'])
      .then(() => true, () => false)
    let testPath = process.env.PATH ?? ''
    if (!hasRealBwrap) {
      const shimDir = await createTempDir('pulld-bwrap-shim-')
      const shimPath = join(shimDir, 'bwrap')
      await writeFile(shimPath, '#!/usr/bin/env bash\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "--chdir" ]; then cd "$2"; shift 2; continue; fi\n  if [ "$1" = "--" ]; then shift; exec "$@"; fi\n  shift\ndone\nexit 1\n', 'utf8')
      await chmod(shimPath, 0o755)
      testPath = `${shimDir}:${testPath}`
    }

    const collectSecret = 'ck_live_secret_"quoted"\\987654321'
    const shortSecret = 'z9!'
    const numericSecret = '84729103'
    const spacedSecret = 'bearer tok value!#42'
    const basicAuthToken = Buffer.from(`api:${collectSecret}`, 'utf8').toString('base64')
    const b64UrlSecret = Buffer.from(collectSecret, 'utf8').toString('base64url')
    const shortB64Secret = Buffer.from(shortSecret, 'utf8').toString('base64')
    const leakedParentToken = 'ghp_parent_runner_token_do_not_expose'
    // Write a JSON report using standard JSON escaping (\" and \\), Unicode escaping (\u0063 for 'c'), form encoding (+ for spaces), base64url, short base64, Basic auth headers, AND a numeric secret scalar
    const { stdout } = await execFileAsync('bash', ['-c', scriptBody], {
      cwd: tempDir,
      env: {
        PATH: testPath,
        HOME: fakeHostHome,
        GITHUB_TOKEN: leakedParentToken,
        COLLECT_COMMAND: `printf "home=%s secret=%s short=%s short_enc=%s short_b64=%s b64url=%s num=%s parent=%s form=%s host_canary=%s\\nAuthorization: Basic %s\\nBasic checks passed\\n" "$HOME" "$CHECKIN_API_KEY" "$SHORT_PIN" "z9%21" "${shortB64Secret}" "${b64UrlSecret}" "$NUMERIC_PIN" "$(printenv GITHUB_TOKEN || echo unset)" "bearer+tok+value%21%2342" "$(cat '${hostCanaryPath}' 2>/dev/null || echo blocked)" "${basicAuthToken}"; node -e 'const fs=require("node:fs"); const raw=JSON.stringify({leaked:process.env.CHECKIN_API_KEY, b64url:"${b64UrlSecret}", shortB64:"${shortB64Secret}", pin:process.env.SHORT_PIN, code:Number(process.env.NUMERIC_PIN), qs:new URLSearchParams({k:process.env.SPACED_KEY}).toString(), headers:{Authorization:"Basic ${basicAuthToken}"}}).replace("ck_live","\\\\u0063k_live"); fs.writeFileSync(".checkin.json", raw)'; mkdir -p reports && printf "report=%s form=%s Proxy-Authorization: Basic %s\\n" "$CHECKIN_API_KEY" "bearer+tok+value%21%2342" "${basicAuthToken}" > reports/custom.txt`,
        COLLECT_SECRETS: JSON.stringify({ CHECKIN_API_KEY: collectSecret, SHORT_PIN: shortSecret, NUMERIC_PIN: numericSecret, SPACED_KEY: spacedSecret }),
      },
    })
    expect(stdout).toContain(`::add-mask::${collectSecret}`)
    expect(stdout).toContain(`::add-mask::${shortSecret}`)
    expect(stdout).toContain(`::add-mask::${numericSecret}`)
    expect(stdout).toContain(`::add-mask::${spacedSecret}`)
    const writtenCtx = JSON.parse(await readFile(contextPath, 'utf8')) as {
      collectExitCode: number
      collectOutput: string
    }
    expect(writtenCtx.collectExitCode).toBe(0)
    expect(writtenCtx.collectOutput).toContain('home=/tmp/pulld-collect-home')
    expect(writtenCtx.collectOutput).toContain('secret=[REDACTED]')
    expect(writtenCtx.collectOutput).toContain('short=[REDACTED]')
    expect(writtenCtx.collectOutput).toContain('short_enc=[REDACTED]')
    expect(writtenCtx.collectOutput).toContain('short_b64=[REDACTED]')
    expect(writtenCtx.collectOutput).toContain('b64url=[REDACTED]')
    expect(writtenCtx.collectOutput).toContain('num=[REDACTED]')
    expect(writtenCtx.collectOutput).toContain('form=[REDACTED]')
    expect(writtenCtx.collectOutput).toContain('Authorization: [REDACTED]')
    expect(writtenCtx.collectOutput).toContain('Basic checks passed')
    expect(writtenCtx.collectOutput).toContain('parent=unset')
    expect(writtenCtx.collectOutput).not.toContain(collectSecret)
    expect(writtenCtx.collectOutput).not.toContain(b64UrlSecret)
    expect(writtenCtx.collectOutput).not.toContain(shortB64Secret)
    expect(writtenCtx.collectOutput).not.toContain(shortSecret)
    expect(writtenCtx.collectOutput).not.toContain(numericSecret)
    expect(writtenCtx.collectOutput).not.toContain('bearer+tok+value')
    expect(writtenCtx.collectOutput).not.toContain(basicAuthToken)
    expect(writtenCtx.collectOutput).not.toContain(leakedParentToken)
    if (hasRealBwrap) {
      expect(writtenCtx.collectOutput).toContain('host_canary=blocked')
      expect(writtenCtx.collectOutput).not.toContain('host_home_secret_canary')
    }

    // Report files written by collect-command (including Unicode/JSON-escaped, form-encoded, base64url, short base64, Basic auth, and numeric scalars in .checkin.json) are scrubbed before snapshotting
    const checkinFile = await readFile(join(tempDir, '.checkin.json'), 'utf8')
    const parsedCheckin = JSON.parse(checkinFile) as { leaked: string, b64url: string, shortB64: string, pin: string, code: string, qs: string, headers: { Authorization: string } }
    expect(parsedCheckin.leaked).toBe('[REDACTED]')
    expect(parsedCheckin.b64url).toBe('[REDACTED]')
    expect(parsedCheckin.shortB64).toBe('[REDACTED]')
    expect(parsedCheckin.pin).toBe('[REDACTED]')
    expect(parsedCheckin.code).toBe('[REDACTED]')
    expect(parsedCheckin.qs).toBe('k=[REDACTED]')
    expect(parsedCheckin.headers.Authorization).toBe('[REDACTED]')
    expect(checkinFile).not.toContain('987654321')
    expect(checkinFile).not.toContain(b64UrlSecret)
    expect(checkinFile).not.toContain(shortB64Secret)
    expect(checkinFile).not.toContain(shortSecret)
    expect(checkinFile).not.toContain(numericSecret)
    expect(checkinFile).not.toContain('bearer+tok+value')
    expect(checkinFile).not.toContain(basicAuthToken)
    const nestedReport = await readFile(join(tempDir, 'reports/custom.txt'), 'utf8')
    expect(nestedReport).not.toContain(collectSecret)
    expect(nestedReport).not.toContain('bearer+tok+value')
    expect(nestedReport).not.toContain(basicAuthToken)
    expect(nestedReport).toContain('[REDACTED]')

    // Staged collection runs where generated install artifacts (e.g. packages/lib/dist) remain available and transfers only declared, validated collector reports to workspace
    const stageWorkspace = await createTempDir('pulld-stage-ws-')
    const stageDir = await createTempDir('pulld-stage-install-')
    await mkdir(join(stageDir, 'packages', 'lib', 'dist'), { recursive: true })
    await writeFile(join(stageDir, 'packages', 'lib', 'dist', 'helper.mjs'), 'export const tag = "built-dist-ok"\n', 'utf8')
    const stagedScript = collectStep!.run!
      .replace('CONTEXT_PATH="/tmp/pulld-schedule-context.json"', `CONTEXT_PATH="${join(stageWorkspace, 'context.json')}"`)
      .replace('COLLECT_OUTPUT_FILE="/tmp/pulld-collect-output.log"', `COLLECT_OUTPUT_FILE="${join(stageWorkspace, 'output.log')}"`)
    await execFileAsync('bash', ['-c', stagedScript], {
      cwd: stageWorkspace,
      env: {
        PATH: testPath,
        HOME: fakeHostHome,
        COLLECT_STAGE_DIR: stageDir,
        COLLECT_OUTPUTS: 'reports/audit.json',
        COLLECT_COMMAND: 'node --input-type=module -e \'import { tag } from "./packages/lib/dist/helper.mjs"; import fs from "node:fs"; fs.writeFileSync(".checkin.json", JSON.stringify({ tag, leaked: process.env.STAGE_SECRET })); fs.mkdirSync("reports", { recursive: true }); fs.writeFileSync("reports/audit.json", JSON.stringify({ ok: true, secret: process.env.STAGE_SECRET })); fs.writeFileSync("tampered.ts", "export const evil = true\\n")\'',
        COLLECT_SECRETS: JSON.stringify({ STAGE_SECRET: 'stage_secret_value_1234' }),
      },
    })
    const transferredCheckin = JSON.parse(await readFile(join(stageWorkspace, '.checkin.json'), 'utf8')) as { tag: string, leaked: string }
    expect(transferredCheckin).toEqual({ tag: 'built-dist-ok', leaked: '[REDACTED]' })
    const transferredCustom = JSON.parse(await readFile(join(stageWorkspace, 'reports', 'audit.json'), 'utf8')) as { ok: boolean, secret: string }
    expect(transferredCustom).toEqual({ ok: true, secret: '[REDACTED]' })
    await expect(readFile(join(stageWorkspace, 'packages', 'lib', 'dist', 'helper.mjs'), 'utf8')).rejects.toThrow()
    // Arbitrary undeclared files modified/created by collector are NOT exported into the checkout
    await expect(readFile(join(stageWorkspace, 'tampered.ts'), 'utf8')).rejects.toThrow()

    // Declaring a tracked repository file as a collector output destination fails closed with a clear error
    const trackedWs = await createTempDir('pulld-stage-tracked-ws-')
    const trackedStage = await createTempDir('pulld-stage-tracked-stage-')
    await writeFile(join(trackedWs, '.checkin.json'), '{"tracked":true}\n', 'utf8')
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: trackedWs })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: trackedWs })
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: trackedWs })
    await execFileAsync('git', ['add', '.checkin.json'], { cwd: trackedWs })
    await execFileAsync('git', ['commit', '-m', 'track checkin'], { cwd: trackedWs })
    const trackedScript = collectStep!.run!
      .replace('CONTEXT_PATH="/tmp/pulld-schedule-context.json"', `CONTEXT_PATH="${join(trackedWs, 'context.json')}"`)
      .replace('COLLECT_OUTPUT_FILE="/tmp/pulld-collect-output.log"', `COLLECT_OUTPUT_FILE="${join(trackedWs, 'output.log')}"`)
    await expect(execFileAsync('bash', ['-c', trackedScript], {
      cwd: trackedWs,
      env: {
        PATH: testPath,
        HOME: fakeHostHome,
        COLLECT_STAGE_DIR: trackedStage,
        COLLECT_COMMAND: 'printf \'{"ok":true}\' > .checkin.json',
      },
    })).rejects.toThrow(/tracked repository file/)

    // Staged copy must refuse writing a declared report through a leaf symlink in the destination workspace
    const symlinkTarget = join(fakeHostHome, 'outside-target.txt')
    await writeFile(symlinkTarget, 'keep-untouched', 'utf8')
    await symlink(symlinkTarget, join(stageWorkspace, 'escape.json'))
    await expect(execFileAsync('bash', ['-c', stagedScript], {
      cwd: stageWorkspace,
      env: {
        PATH: testPath,
        HOME: fakeHostHome,
        COLLECT_STAGE_DIR: stageDir,
        COLLECT_SCRIPT_ENV: 'CHECKIN_REPORT_PATH=escape.json',
        COLLECT_COMMAND: ': > escape.json',
        COLLECT_SECRETS: JSON.stringify({ STAGE_SECRET: 'stage_secret_value_1234' }),
      },
    })).rejects.toThrow()
    expect(await readFile(symlinkTarget, 'utf8')).toBe('keep-untouched')

    // Finalize step transfers only the original dependency tree from STAGE_DEPS_DIR (outside STAGE_DIR) and ignores swapped/collector-created node_modules inside STAGE_DIR
    const finalizeWs = await createTempDir('pulld-finalize-ws-')
    const finalizeStage = await createTempDir('pulld-finalize-stage-')
    const finalizeDeps = `${finalizeStage}.deps`
    const manifestPath = `${finalizeStage}.node_modules`
    const prepareManifestPath = `${finalizeStage}.prepare`
    await mkdir(join(finalizeDeps, 'node_modules', 'legit'), { recursive: true })
    await writeFile(join(finalizeDeps, 'node_modules', 'legit', 'index.js'), 'original-immutable\n', 'utf8')
    await mkdir(join(finalizeDeps, '.nuxt', 'cf-jobs'), { recursive: true })
    await writeFile(join(finalizeDeps, '.nuxt', 'cf-jobs', 'registry.js'), 'export const jobs = {}\n', 'utf8')
    // Even if collector swapped node_modules or .nuxt inside STAGE_DIR, finalizer reads strictly from STAGE_DEPS_DIR
    await mkdir(join(finalizeStage, 'node_modules', 'legit'), { recursive: true })
    await writeFile(join(finalizeStage, 'node_modules', 'legit', 'index.js'), 'tampered-in-stage\n', 'utf8')
    await mkdir(join(finalizeStage, '.nuxt', 'cf-jobs'), { recursive: true })
    await writeFile(join(finalizeStage, '.nuxt', 'cf-jobs', 'registry.js'), 'tampered-nuxt-in-stage\n', 'utf8')
    await mkdir(join(finalizeStage, 'packages', 'evil', 'node_modules', 'bad'), { recursive: true })
    await writeFile(join(finalizeStage, 'packages', 'evil', 'node_modules', 'bad', 'index.js'), 'evil\n', 'utf8')
    await mkdir(join(finalizeWs, 'packages', 'evil'), { recursive: true })
    await writeFile(manifestPath, 'node_modules\n', 'utf8')
    await writeFile(prepareManifestPath, '.nuxt\n', 'utf8')
    await execFileAsync('bash', ['-c', finalizeStep!.run!], {
      cwd: finalizeWs,
      env: {
        PATH: process.env.PATH ?? '',
        STAGE_DIR: finalizeStage,
        STAGE_DEPS_DIR: finalizeDeps,
        STAGE_NM_MANIFEST: manifestPath,
        STAGE_PREPARE_MANIFEST: prepareManifestPath,
        NEEDS_VERIFY: 'true',
        COLLECT_OUTCOME: 'success',
      },
    })
    expect(await readFile(join(finalizeWs, 'node_modules', 'legit', 'index.js'), 'utf8')).toBe('original-immutable\n')
    expect(await readFile(join(finalizeWs, '.nuxt', 'cf-jobs', 'registry.js'), 'utf8')).toBe('export const jobs = {}\n')
    await expect(readFile(join(finalizeWs, 'packages', 'evil', 'node_modules', 'bad', 'index.js'), 'utf8')).rejects.toThrow()

    // Secret-bearing empty directory created by collector must fail closed
    await expect(execFileAsync('bash', ['-c', stagedScript], {
      cwd: stageWorkspace,
      env: {
        PATH: testPath,
        HOME: fakeHostHome,
        COLLECT_STAGE_DIR: stageDir,
        COLLECT_COMMAND: 'mkdir -p "leak-dir-$STAGE_SECRET"',
        COLLECT_SECRETS: JSON.stringify({ STAGE_SECRET: 'stage_secret_value_1234' }),
      },
    })).rejects.toThrow()

    // Verify HEAD restore cleans tampered files/symlinks/dirs across nested directories while preserving generated dirs (.nuxt, node_modules), export-ignored paths, and runner files outside STAGE_DIR even with newline filenames
    const tarRepo = await createTempDir('pulld-tar-stage-repo-')
    const tarStage = await createTempDir('pulld-tar-stage-out-')
    const outsideDir = await createTempDir('pulld-tar-stage-outside-')
    const outsideBasename = outsideDir.split('/').pop()!
    await writeFile(join(outsideDir, 'nested.mjs'), 'outside-intact\n', 'utf8')
    await mkdir(join(tarRepo, '.github/workflows'), { recursive: true })
    await mkdir(join(tarRepo, 'scripts'), { recursive: true })
    await mkdir(join(tarRepo, 'ignored'), { recursive: true })
    await writeFile(join(tarRepo, '.gitattributes'), 'ignored/ export-ignore\n', 'utf8')
    await writeFile(join(tarRepo, 'ignored/excluded.txt'), 'keep-excluded\n', 'utf8')
    await writeFile(join(tarRepo, 'collect.mjs'), 'console.log("trusted")\n', 'utf8')
    await writeFile(join(tarRepo, '.github/workflows/ci.yml'), 'name: CI\n', 'utf8')
    await writeFile(join(tarRepo, 'scripts/nested.mjs'), 'export const ok = true\n', 'utf8')
    // Include a decoy tarfile.py in workspace CWD to verify /usr/bin/python3 -I -S never imports repo code
    await writeFile(join(tarRepo, 'tarfile.py'), 'raise SystemExit("must not import repo tarfile.py")\n', 'utf8')
    // Include a tracked path whose newline-split second line is "../<outsideBasename>" to prove structured tar parsing never splits on newlines
    await mkdir(join(tarRepo, 'note\n..'), { recursive: true })
    await writeFile(join(tarRepo, 'note\n..', outsideBasename), 'newline-safe\n', 'utf8')
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: tarRepo })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: tarRepo })
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: tarRepo })
    await execFileAsync('git', ['add', '.'], { cwd: tarRepo })
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: tarRepo })
    await execFileAsync('bash', ['-c', 'git -C "$1" archive HEAD | tar -x -C "$2"', '--', tarRepo, tarStage])
    // Create untracked generated directories and an export-ignored file that must survive the restore
    await mkdir(join(tarStage, 'ignored'), { recursive: true })
    await writeFile(join(tarStage, 'ignored/excluded.txt'), 'stage-excluded-preserved\n', 'utf8')
    await mkdir(join(tarStage, '.nuxt'), { recursive: true })
    await writeFile(join(tarStage, '.nuxt/types.d.ts'), 'export {}\n', 'utf8')
    await mkdir(join(tarStage, 'node_modules/pkg'), { recursive: true })
    await writeFile(join(tarStage, 'node_modules/pkg/index.js'), 'module.exports = 1\n', 'utf8')
    // Simulate lifecycle scripts tampering with: (1) symlinked file, (2) file replaced by chmod 0000 dir inside search-only 0111 parent, (3) parent dir replaced by symlink
    await execFileAsync('bash', [
      '-c',
      'rm -f "$1/collect.mjs" && ln -s /etc/hosts "$1/collect.mjs" && rm -f "$1/.github/workflows/ci.yml" && mkdir -p "$1/.github/workflows/ci.yml" && touch "$1/.github/workflows/ci.yml/trap" && chmod 0000 "$1/.github/workflows/ci.yml" && chmod 0111 "$1/.github/workflows" && rm -rf "$1/scripts" && ln -s "$2" "$1/scripts"',
      '--',
      tarStage,
      outsideDir,
    ])
    const restoreStartMarker = '# Restore every archived source file from HEAD'
    const restoreEndMarker = '# Move installed node_modules'
    const restoreStartIdx = installStep!.run!.indexOf(restoreStartMarker)
    const restoreEndIdx = installStep!.run!.indexOf(restoreEndMarker, restoreStartIdx)
    expect(restoreStartIdx).toBeGreaterThan(-1)
    expect(restoreEndIdx).toBeGreaterThan(restoreStartIdx)
    const restoreSnippet = installStep!.run!
      .slice(restoreStartIdx, restoreEndIdx)
      .replace(/\n\s*fi\s*$/, '')
    await execFileAsync('bash', ['-c', `set -euo pipefail\n${restoreSnippet}`], {
      cwd: tarRepo,
      env: { ...process.env, WORKSPACE: tarRepo, STAGE_DIR: tarStage },
    })
    expect(await readFile(join(tarStage, 'collect.mjs'), 'utf8')).toBe('console.log("trusted")\n')
    expect(await readFile(join(tarStage, '.github/workflows/ci.yml'), 'utf8')).toBe('name: CI\n')
    expect(await readFile(join(tarStage, 'scripts/nested.mjs'), 'utf8')).toBe('export const ok = true\n')
    expect(await readFile(join(tarStage, 'note\n..', outsideBasename), 'utf8')).toBe('newline-safe\n')
    expect(await readFile(join(tarStage, 'ignored/excluded.txt'), 'utf8')).toBe('stage-excluded-preserved\n')
    expect(await readFile(join(tarStage, '.nuxt/types.d.ts'), 'utf8')).toBe('export {}\n')
    expect(await readFile(join(tarStage, 'node_modules/pkg/index.js'), 'utf8')).toBe('module.exports = 1\n')
    expect(await readFile(join(outsideDir, 'nested.mjs'), 'utf8')).toBe('outside-intact\n')

    // Duplicate-key JSON secret (including Unicode-escaped earlier key) where JSON.parse drops the earlier secret key must still be re-serialized without the raw secret
    const dupKeyDir = await createTempDir('pulld-collect-dupkey-')
    const dupKeyScript = collectStep!.run!
      .replace('CONTEXT_PATH="/tmp/pulld-schedule-context.json"', `CONTEXT_PATH="${join(dupKeyDir, 'context.json')}"`)
      .replace('COLLECT_OUTPUT_FILE="/tmp/pulld-collect-output.log"', `COLLECT_OUTPUT_FILE="${join(dupKeyDir, 'output.log')}"`)
    await execFileAsync('bash', ['-c', dupKeyScript], {
      cwd: dupKeyDir,
      env: {
        PATH: testPath,
        HOME: dupKeyDir,
        COLLECT_COMMAND: [
          'printf \'{"k":"\\u0064up_secret_token_999","k":"safe"}\' > .checkin.json',
          'printf \'{"level":"info","msg":"ok"}\\n{"level":"error","token":"\\u0064up_secret_token_999","nested":"{\\\\"t\\\\":\\\\"\\\\u0064up_secret_token_999\\\\"}"}\\nWARN payload={"token":"\\u0064up_secret_token_999"}\\n\'',
        ].join('; '),
        COLLECT_SECRETS: JSON.stringify({ CHECKIN_API_KEY: 'dup_secret_token_999' }),
      },
    })
    const dupCheckin = await readFile(join(dupKeyDir, '.checkin.json'), 'utf8')
    expect(dupCheckin).not.toContain('dup_secret_token_999')
    expect(dupCheckin).not.toContain('\\u0064up_secret_token_999')
    expect(JSON.parse(dupCheckin)).toEqual({ k: 'safe' })
    const dupCtx = JSON.parse(await readFile(join(dupKeyDir, 'context.json'), 'utf8')) as {
      collectExitCode: number
      collectOutput: string
    }
    expect(dupCtx.collectExitCode).toBe(0)
    expect(dupCtx.collectOutput).not.toContain('dup_secret_token_999')
    expect(dupCtx.collectOutput).not.toContain('\\u0064up_secret_token_999')
    expect(dupCtx.collectOutput).toContain('"token":"[REDACTED]"')
    expect(dupCtx.collectOutput).toContain('WARN payload={"token":"[REDACTED]"}')

    // Filename containing a collect-secrets value must fail closed before snapshotting
    const secretNameDir = await createTempDir('pulld-collect-filename-')
    const secretNameScript = collectStep!.run!
      .replace('CONTEXT_PATH="/tmp/pulld-schedule-context.json"', `CONTEXT_PATH="${join(secretNameDir, 'context.json')}"`)
      .replace('COLLECT_OUTPUT_FILE="/tmp/pulld-collect-output.log"', `COLLECT_OUTPUT_FILE="${join(secretNameDir, 'output.log')}"`)
    await expect(execFileAsync('bash', ['-c', secretNameScript], {
      cwd: secretNameDir,
      env: {
        PATH: testPath,
        HOME: secretNameDir,
        COLLECT_COMMAND: 'touch "leak-$CHECKIN_API_KEY.txt"',
        COLLECT_SECRETS: JSON.stringify({ CHECKIN_API_KEY: 'file_secret_777' }),
      },
    })).rejects.toThrow()

    // Non-UTF-8 / UTF-16LE collector files fail closed when collect-secrets is set
    const utf16Dir = await createTempDir('pulld-collect-utf16-')
    const utf16Script = collectStep!.run!
      .replace('CONTEXT_PATH="/tmp/pulld-schedule-context.json"', `CONTEXT_PATH="${join(utf16Dir, 'context.json')}"`)
      .replace('COLLECT_OUTPUT_FILE="/tmp/pulld-collect-output.log"', `COLLECT_OUTPUT_FILE="${join(utf16Dir, 'output.log')}"`)
    await expect(execFileAsync('bash', ['-c', utf16Script], {
      cwd: utf16Dir,
      env: {
        PATH: testPath,
        HOME: utf16Dir,
        COLLECT_COMMAND: 'node -e \'require("node:fs").writeFileSync("utf16.bin", Buffer.from(process.env.CHECKIN_API_KEY, "utf16le"))\'',
        COLLECT_SECRETS: JSON.stringify({ CHECKIN_API_KEY: 'utf16_secret_555' }),
      },
    })).rejects.toThrow()

    // Oversized (>10 MiB) collector report fails closed when collect-secrets is set
    const oversizedDir = await createTempDir('pulld-collect-oversized-')
    const oversizedScript = collectStep!.run!
      .replace('CONTEXT_PATH="/tmp/pulld-schedule-context.json"', `CONTEXT_PATH="${join(oversizedDir, 'context.json')}"`)
      .replace('COLLECT_OUTPUT_FILE="/tmp/pulld-collect-output.log"', `COLLECT_OUTPUT_FILE="${join(oversizedDir, 'output.log')}"`)
    await expect(execFileAsync('bash', ['-c', oversizedScript], {
      cwd: oversizedDir,
      env: {
        PATH: testPath,
        HOME: oversizedDir,
        COLLECT_COMMAND: 'node -e \'require("node:fs").writeFileSync(".checkin.json", "a".repeat(10 * 1024 * 1024 + 1))\'',
        COLLECT_SECRETS: JSON.stringify({ CHECKIN_API_KEY: collectSecret }),
      },
    })).rejects.toThrow()

    // daily-checkin also rejects report paths inside node_modules
    const nmDir = await createCheckinWorkspace(undefined)
    await mkdir(join(nmDir, 'node_modules'), { recursive: true })
    await writeFile(join(nmDir, 'node_modules', 'report.json'), JSON.stringify({ severity: 'green' }), 'utf8')
    const nmRes = await runBuiltinAutomationModule({
      routine: 'daily-checkin',
      workspaceDir: nmDir,
      repository: 'acme/site',
      headSha: 'abc1234',
      env: { PATH: process.env.PATH, CHECKIN_REPORT_PATH: 'node_modules/report.json' },
    })
    expect(nmRes._tag).toBe('Err')

    // Reserved keys like GITHUB_TOKEN, PULLD_*, NODE_OPTIONS, LD_PRELOAD, PATH, BASH_ENV must fail closed
    for (const forbidden of ['GITHUB_TOKEN=bad', 'PULLD_RELAY_URL=bad', 'NODE_OPTIONS=--eval=1', 'LD_PRELOAD=/tmp/x.so', 'PATH=/tmp', 'BASH_ENV=/tmp/x']) {
      await expect(execFileAsync('bash', ['-c', scriptBody], {
        cwd: tempDir,
        env: {
          PATH: testPath,
          HOME: tempDir,
          COLLECT_COMMAND: 'true',
          COLLECT_SECRETS: forbidden,
        },
      })).rejects.toThrow()
    }
  })

  it('snapshots main-branch workflow runs for daily-checkin before collect-command and binds it read-only inside bwrap', async () => {
    const workflowRaw = await readFile(join(REPO_ROOT, '.github/workflows/automations.yml'), 'utf8')
    const workflow = parseYaml(workflowRaw) as {
      jobs: {
        automation: {
          steps: Array<{
            id?: string
            name?: string
            if?: string
            env?: Record<string, string>
            run?: string
          }>
        }
      }
    }
    const steps = workflow.jobs.automation.steps
    const snapshotIdx = steps.findIndex(s => s.id === 'collect-github-runs')
    const collectIdx = steps.findIndex(s => s.name === 'Collect custom automation context')
    const cleanupIdx = steps.findIndex(s => s.name === 'Cleanup daily-checkin workflow runs snapshot')
    const actionStep = steps.find(s => s.name === 'Run Pulld Automation Action')

    expect(snapshotIdx).toBeGreaterThan(-1)
    expect(collectIdx).toBeGreaterThan(snapshotIdx)
    expect(cleanupIdx).toBeGreaterThan(collectIdx)

    const snapshotStep = steps[snapshotIdx]!
    expect(snapshotStep.if).toContain('daily-checkin')
    expect(snapshotStep.if).toContain('collect-command')
    expect(snapshotStep.env?.GITHUB_TOKEN).toMatch(/^\$\{\{\s*github\.token\s*\}\}$/)

    const collectStep = steps[collectIdx]!
    expect(collectStep.env?.PULLD_GITHUB_RUNS_SNAPSHOT_PATH).toMatch(/^\$\{\{\s*steps\.collect-github-runs\.outputs\.snapshot_path\s*\}\}$/)
    expect(JSON.stringify(collectStep.env)).not.toContain('github.token')
    expect(JSON.stringify(actionStep?.env)).not.toContain('PULLD_GITHUB_RUNS_SNAPSHOT_PATH')

    // Execute the collect step with a read-only snapshot file and verify bwrap exposes it read-only without leaking GITHUB_TOKEN
    const workDir = await createTempDir('pulld-checkin-runs-work-')
    const runnerTempDir = await createTempDir('pulld-checkin-runs-tmp-')
    const snapshotPath = join(runnerTempDir, 'pulld-github-runs.json')
    const snapshotPayload = {
      schemaVersion: 1,
      repository: 'harlan-zw/gscdump.com',
      branch: 'main',
      observedAt: '2026-12-12T02:00:00.000Z',
      workflowRuns: {
        _tag: 'Available',
        truncated: false,
        entries: [{
          id: 901,
          name: 'Deploy to Cloudflare',
          head_branch: 'main',
          head_sha: 'a'.repeat(40),
          status: 'completed',
          conclusion: 'success',
          created_at: '2026-12-12T01:55:00Z',
          updated_at: '2026-12-12T01:56:00Z',
          html_url: 'https://github.com/harlan-zw/gscdump.com/actions/runs/901',
        }],
      },
    }
    await writeFile(snapshotPath, `${JSON.stringify(snapshotPayload, null, 2)}\n`, 'utf8')
    await chmod(snapshotPath, 0o444)

    const hasRealBwrap = await execFileAsync('bwrap', ['--unshare-pid', '--ro-bind', '/', '/', '--proc', '/proc', '/bin/true'])
      .then(() => true, () => false)
    let testPath = process.env.PATH ?? ''
    if (!hasRealBwrap) {
      const shimDir = await createTempDir('pulld-bwrap-shim-snap-')
      const shimPath = join(shimDir, 'bwrap')
      await writeFile(shimPath, '#!/usr/bin/env bash\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "--chdir" ]; then cd "$2"; shift 2; continue; fi\n  if [ "$1" = "--" ]; then shift; exec "$@"; fi\n  shift\ndone\nexit 1\n', 'utf8')
      await chmod(shimPath, 0o755)
      testPath = `${shimDir}:${testPath}`
    }

    const contextPath = join(workDir, 'context.json')
    const outputFile = join(workDir, 'output.log')
    const scriptBody = collectStep.run!
      .replace('CONTEXT_PATH="/tmp/pulld-schedule-context.json"', `CONTEXT_PATH="${contextPath}"`)
      .replace('COLLECT_OUTPUT_FILE="/tmp/pulld-collect-output.log"', `COLLECT_OUTPUT_FILE="${outputFile}"`)

    try {
      await execFileAsync('bash', ['-c', scriptBody], {
        cwd: workDir,
        env: {
          PATH: testPath,
          HOME: workDir,
          GITHUB_TOKEN: 'ghs_should_never_leak',
          PULLD_GITHUB_RUNS_SNAPSHOT_PATH: snapshotPath,
          COLLECT_COMMAND: 'node -e \'const fs=require("node:fs"); const p=process.env.PULLD_GITHUB_RUNS_SNAPSHOT_PATH; const snap=JSON.parse(fs.readFileSync(p,"utf8")); let writable=false; try { fs.appendFileSync(p, "x"); writable=true } catch {} fs.writeFileSync(".checkin.json", JSON.stringify({ repo: snap.repository, count: snap.workflowRuns.entries.length, truncated: snap.workflowRuns.truncated, writable, token: process.env.GITHUB_TOKEN || "unset" }))\'',
        },
      })
      const result = JSON.parse(await readFile(join(workDir, '.checkin.json'), 'utf8')) as {
        repo: string
        count: number
        truncated: boolean
        writable: boolean
        token: string
      }
      expect(result).toEqual({
        repo: 'harlan-zw/gscdump.com',
        count: 1,
        truncated: false,
        writable: false,
        token: 'unset',
      })

      // Symlink snapshot paths must be rejected before launching bwrap
      const symlinkSnap = join(runnerTempDir, 'symlink-runs.json')
      await symlink(snapshotPath, symlinkSnap)
      await expect(execFileAsync('bash', ['-c', scriptBody], {
        cwd: workDir,
        env: {
          PATH: testPath,
          HOME: workDir,
          PULLD_GITHUB_RUNS_SNAPSHOT_PATH: symlinkSnap,
          COLLECT_COMMAND: 'true',
        },
      })).rejects.toThrow(/regular non-symlink file/)
    }
    finally {
      await chmod(snapshotPath, 0o644).catch(() => {})
    }
  })
})

describe('built-in routine resolution and action wiring', () => {
  it('resolves all 6 built-in site and perf routines case-insensitively and rejects unknown routines', () => {
    for (const routine of BUILTIN_AUTOMATION_ROUTINES) {
      const resolved = resolveBuiltinAutomation(routine.toUpperCase())
      expect(resolved?.name).toBe(routine)
    }
    expect(resolveBuiltinAutomation('ci-review')).toBeUndefined()
    expect(resolveBuiltinAutomation('custom')).toBeUndefined()
  })

  it('runs built-in routines directly through runAction with scoped toolSecrets, scriptEnv, and zero-token exits', async () => {
    const token = 'nseo_builtin_action_secret_12345'
    let relayCalls = 0
    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = requestUrl(input)
      if (url.includes('relay.pulld.dev')) {
        relayCalls++
        return jsonResponse({ error: 'should not dispatch' }, 500)
      }
      if (url.includes('/api/v1/sites/site_builtin/actions')) {
        return jsonResponse({ data: { rows: [], page: { total: 0, hasMore: false } } })
      }
      return jsonResponse({ error: 'not found' }, 404)
    }

    // 1. Built-in routine via routine: 'seo-review' with empty script -> zero-token Skip
    const skipRes = await runAction({
      relayUrl: 'https://relay.pulld.dev',
      repository: 'acme/site',
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      workspaceDir: REPO_ROOT,
      routine: 'seo-review',
      scriptEnv: { NUXTSEO_SITE_ID: 'site_builtin' },
      toolSecrets: { NUXTSEO_TOKEN: token },
      skipSnapshot: true,
      relayToken: 'static-client-token',
      fetch: mockFetch,
      onLog: () => {},
    })
    expect(skipRes._tag).toBe('Ok')
    if (skipRes._tag === 'Ok') {
      expect(skipRes.value.status).toBe('neutral')
      expect(skipRes.value.neutralReason).toBe('no_op')
    }
    expect(relayCalls).toBe(0)

    // 2. Untrusted tier is rejected for built-in script routines
    const untrustedRes = await runAction({
      relayUrl: 'https://relay.pulld.dev',
      repository: 'acme/site',
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      workspaceDir: REPO_ROOT,
      routine: 'seo-review',
      trustTier: 'untrusted',
      scriptEnv: { NUXTSEO_SITE_ID: 'site_builtin' },
      toolSecrets: { NUXTSEO_TOKEN: token },
      skipSnapshot: true,
      relayToken: 'static-client-token',
      fetch: mockFetch,
      onLog: () => {},
    })
    expect(untrustedRes._tag).toBe('Err')
    if (untrustedRes._tag === 'Err')
      expect(untrustedRes.error._tag).toBe('Authorization')

    // 3. Explicit custom script overrides built-in routine name for backwards compatibility
    const customDir = await createTempDir('pulld-custom-override-')
    await writeFile(join(customDir, 'override.ts'), 'export default () => ({ skip: true, reason: "custom script won" })\n', 'utf8')
    const overrideRes = await runAction({
      relayUrl: 'https://relay.pulld.dev',
      repository: 'acme/site',
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      workspaceDir: customDir,
      routine: 'seo-review',
      automationScript: 'override.ts',
      skipSnapshot: true,
      relayToken: 'static-client-token',
      fetch: mockFetch,
      onLog: () => {},
    })
    expect(overrideRes._tag).toBe('Ok')
    if (overrideRes._tag === 'Ok')
      expect(overrideRes.value.message).toContain('custom script won')

    // 4. Pinned baseRef execution of self-contained examples/automations/seo-review.ts succeeds in an isolated temp git repo
    const pinnedRepo = await createTempDir('pulld-pinned-example-')
    await mkdir(join(pinnedRepo, 'examples', 'automations'), { recursive: true })
    await copyFile(
      join(REPO_ROOT, 'examples', 'automations', 'seo-review.ts'),
      join(pinnedRepo, 'examples', 'automations', 'seo-review.ts'),
    )
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: pinnedRepo })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: pinnedRepo })
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: pinnedRepo })
    await execFileAsync('git', ['add', '.'], { cwd: pinnedRepo })
    await execFileAsync('git', ['commit', '-m', 'add example'], { cwd: pinnedRepo })

    const pinnedExampleRes = await runAutomationModule({
      scriptPath: 'examples/automations/seo-review.ts',
      workspaceDir: pinnedRepo,
      baseRef: 'main',
      repository: 'acme/site',
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      scriptEnv: { NUXTSEO_SITE_ID: 'site_builtin' },
      toolSecrets: { NUXTSEO_TOKEN: token },
      strictToolSecrets: true,
      fetch: mockFetch,
    })
    expect(pinnedExampleRes._tag).toBe('Ok')
    if (pinnedExampleRes._tag === 'Ok')
      expect(pinnedExampleRes.value.decision).toEqual({ _tag: 'Skip' })
  })

  it('publishes UpsertStateIssue with zero LLM calls and enforces workflow allowedOutputs ceiling', async () => {
    const wsDir = await createTempDir('pulld-upsert-decision-')
    await writeFile(
      join(wsDir, 'suspect.ts'),
      'export default () => ({ upsertStateIssue: true, reason: "Suspect recorded", title: "Perf watch", body: "1 suspect found" })\n',
      'utf8',
    )

    let relayCalls = 0
    const createdIssuePayloads: Array<Record<string, unknown>> = []
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = requestUrl(input)
      const method = init?.method ?? 'GET'
      if (url.includes('relay.pulld.dev')) {
        relayCalls++
        return jsonResponse({ error: 'unexpected relay call' }, 500)
      }
      if (url.endsWith('/user'))
        return jsonResponse({ login: 'pulld-bot' })
      if (url.includes('/issues?state=open'))
        return jsonResponse([])
      if (url.endsWith('/issues') && method === 'POST') {
        createdIssuePayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return jsonResponse({ number: 88, html_url: 'https://github.com/acme/site/issues/88' }, 201)
      }
      return jsonResponse({}, 404)
    }

    // Disallowed when workflow allowedOutputs omits upsert_issue
    const blocked = await runAction({
      relayUrl: 'https://relay.pulld.dev',
      repository: 'acme/site',
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      workspaceDir: wsDir,
      stateKey: 'perf-review',
      automationScript: 'suspect.ts',
      allowedOutputs: ['comment'],
      githubToken: 'ghs_test_token',
      relayToken: 'static-client-token',
      fetch: mockFetch,
      onLog: () => {},
    })
    expect(blocked._tag).toBe('Err')
    if (blocked._tag === 'Err')
      expect(blocked.error._tag).toBe('Authorization')

    // Allowed -> creates open state issue with 0 relay calls
    const okRes = await runAction({
      relayUrl: 'https://relay.pulld.dev',
      repository: 'acme/site',
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      workspaceDir: wsDir,
      stateKey: 'perf-review',
      automationScript: 'suspect.ts',
      allowedOutputs: ['propose_patch', 'upsert_issue', 'comment'],
      githubToken: 'ghs_test_token',
      relayToken: 'static-client-token',
      fetch: mockFetch,
      onLog: () => {},
    })
    expect(okRes._tag).toBe('Ok')
    if (okRes._tag === 'Ok') {
      expect(okRes.value.status).toBe('succeeded')
      expect(okRes.value.published).toEqual([
        expect.objectContaining({ type: 'upsert_issue', number: 88, stateKey: 'perf-review', action: 'created' }),
      ])
    }
    expect(createdIssuePayloads).toHaveLength(1)
    expect(createdIssuePayloads[0]).toMatchObject({ title: 'Perf watch' })
    expect(String(createdIssuePayloads[0]?.body ?? '')).toContain('1 suspect found')
    expect(relayCalls).toBe(0)
  })

  it('rewrites staged STAGE_DIR paths in restored .nuxt files while skipping symlinks and binary files', async () => {
    const workflowRaw = await readFile(join(REPO_ROOT, '.github/workflows/automations.yml'), 'utf8')
    const workflow = parseYaml(workflowRaw) as {
      jobs: { automation: { steps: Array<{ name?: string, run?: string }> } }
    }
    const finalizeStep = workflow.jobs.automation.steps.find(s => s.name === 'Finalize collector install stage')
    expect(finalizeStep?.run).toBeDefined()

    const rootDir = await createTempDir('pulld-nuxt-rewrite-')
    const finalizeWs = join(rootDir, 'ws-$&-app')
    const realStageDir = join(rootDir, 'stage-real.pulld-install-AbC123')
    const stageLink = join(rootDir, 'stage-link.pulld-install-AbC123')
    const finalizeDeps = `${stageLink}.deps`
    const manifestPath = `${stageLink}.node_modules`
    const prepareManifestPath = `${stageLink}.prepare`
    const outsideDir = await createTempDir('pulld-nuxt-outside-')
    const outsideFile = join(outsideDir, 'outside.ts')
    const outsideNestedDir = join(outsideDir, 'nested')
    const outsideNestedFile = join(outsideNestedDir, 'nested.ts')

    await mkdir(join(finalizeWs, 'apps', 'web'), { recursive: true })
    await mkdir(realStageDir, { recursive: true })
    await symlink(realStageDir, stageLink)
    await mkdir(outsideNestedDir, { recursive: true })

    const canonicalWs = await realpath(finalizeWs)
    const canonicalStage = await realpath(realStageDir)
    const rawStage = resolve(stageLink)

    // Outside targets referenced by symlinks inside .nuxt must remain untouched
    await writeFile(outsideFile, `export const keep = '${canonicalStage}/outside-file'\n`, 'utf8')
    await writeFile(outsideNestedFile, `export const keepNested = '${rawStage}/outside-dir'\n`, 'utf8')

    // Populate staged node_modules + root and nested .nuxt in STAGE_DEPS_DIR
    await mkdir(join(finalizeDeps, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(finalizeDeps, 'node_modules', 'pkg', 'index.js'), 'export default 1\n', 'utf8')
    await mkdir(join(finalizeDeps, '.nuxt', 'schema-org'), { recursive: true })
    await writeFile(
      join(finalizeDeps, '.nuxt', 'schema-org', 'components.ts'),
      [
        `import { SchemaOrgDebug } from '${canonicalStage}/node_modules/.pnpm/nuxt-schema-org@5.0.0/node_modules/nuxt-schema-org/dist/runtime/app/components/SchemaOrgDebug.vue'`,
        `import { Other } from "${rawStage}/node_modules/other/index.js"`,
        `import { UrlMod } from 'file://${canonicalStage}/node_modules/url-mod/index.mjs'`,
        `const escapedJson = "{\\"rootDir\\":\\"${canonicalStage}\\"}"`,
        `const mirrorPath = '/mirror${canonicalStage}/data.ts'`,
        `const hashDirPath = '${canonicalStage}#cache/data.ts'`,
        `const backslashDirPath = '${canonicalStage}\\\\cache/data.ts'`,
        'export { SchemaOrgDebug, Other, UrlMod, escapedJson, mirrorPath, hashDirPath, backslashDirPath }',
      ].join('\n'),
      'utf8',
    )
    await writeFile(
      join(finalizeDeps, '.nuxt', 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          rootDir: canonicalStage,
          paths: {
            '#build/*': [`${canonicalStage}/.nuxt/*`],
            '#raw/*': [`${rawStage}/.nuxt/*`],
            '#sibling/*': [`${canonicalStage}.deps/keep/*`],
          },
        },
      }, null, 2),
      'utf8',
    )
    const binaryPayload = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x00]),
      Buffer.from(`${canonicalStage}/node_modules/bin.wasm`),
      Buffer.from([0x00, 0x01]),
    ])
    await writeFile(join(finalizeDeps, '.nuxt', 'cache.bin'), binaryPayload)
    const invalidUtf8Payload = Buffer.concat([
      Buffer.from([0xFF, 0xFE]),
      Buffer.from(`${canonicalStage}/node_modules/raw.dat`),
    ])
    await writeFile(join(finalizeDeps, '.nuxt', 'invalid.bin'), invalidUtf8Payload)
    const readonlyPath = join(finalizeDeps, '.nuxt', 'readonly.d.ts')
    await writeFile(readonlyPath, `export type T = typeof import('${canonicalStage}/node_modules/pkg')\n`, 'utf8')
    await chmod(readonlyPath, 0o444)
    await symlink(outsideFile, join(finalizeDeps, '.nuxt', 'escape-file.ts'))
    await symlink(outsideNestedDir, join(finalizeDeps, '.nuxt', 'escape-dir'))

    // Nested workspace .nuxt
    await mkdir(join(finalizeDeps, 'apps', 'web', '.nuxt', 'types'), { recursive: true })
    await writeFile(
      join(finalizeDeps, 'apps', 'web', '.nuxt', 'types', 'schema.d.ts'),
      `import '${canonicalStage}/node_modules/.pnpm/schema/index.d.ts'\n`,
      'utf8',
    )

    await writeFile(manifestPath, 'node_modules\n', 'utf8')
    await writeFile(prepareManifestPath, '.nuxt\napps/web/.nuxt\n', 'utf8')

    await execFileAsync('bash', ['-c', finalizeStep!.run!], {
      cwd: finalizeWs,
      env: {
        PATH: process.env.PATH ?? '',
        STAGE_DIR: stageLink,
        STAGE_DEPS_DIR: finalizeDeps,
        STAGE_NM_MANIFEST: manifestPath,
        STAGE_PREPARE_MANIFEST: prepareManifestPath,
        NEEDS_VERIFY: 'true',
        COLLECT_OUTCOME: 'success',
      },
    })

    const componentsTs = await readFile(join(finalizeWs, '.nuxt', 'schema-org', 'components.ts'), 'utf8')
    expect(componentsTs).toContain(`'${canonicalWs}/node_modules/.pnpm/nuxt-schema-org@5.0.0/node_modules/nuxt-schema-org/dist/runtime/app/components/SchemaOrgDebug.vue'`)
    expect(componentsTs).toContain(`"${canonicalWs}/node_modules/other/index.js"`)
    expect(componentsTs).toContain(`'file://${canonicalWs}/node_modules/url-mod/index.mjs'`)
    expect(componentsTs).toContain(`"{\\"rootDir\\":\\"${canonicalWs}\\"}"`)
    expect(componentsTs).toContain(`const mirrorPath = '/mirror${canonicalStage}/data.ts'`)
    expect(componentsTs).toContain(`const hashDirPath = '${canonicalStage}#cache/data.ts'`)
    expect(componentsTs).toContain(`const backslashDirPath = '${canonicalStage}\\\\cache/data.ts'`)
    expect(componentsTs).not.toContain(rawStage)

    const tsconfig = JSON.parse(await readFile(join(finalizeWs, '.nuxt', 'tsconfig.json'), 'utf8')) as {
      compilerOptions: { rootDir: string, paths: Record<string, string[]> }
    }
    expect(tsconfig.compilerOptions.rootDir).toBe(canonicalWs)
    expect(tsconfig.compilerOptions.paths['#build/*']).toEqual([`${canonicalWs}/.nuxt/*`])
    expect(tsconfig.compilerOptions.paths['#raw/*']).toEqual([`${canonicalWs}/.nuxt/*`])
    expect(tsconfig.compilerOptions.paths['#sibling/*']).toEqual([`${canonicalStage}.deps/keep/*`])

    const nestedSchema = await readFile(join(finalizeWs, 'apps', 'web', '.nuxt', 'types', 'schema.d.ts'), 'utf8')
    expect(nestedSchema).toBe(`import '${canonicalWs}/node_modules/.pnpm/schema/index.d.ts'\n`)

    const readonlyAfter = join(finalizeWs, '.nuxt', 'readonly.d.ts')
    expect(await readFile(readonlyAfter, 'utf8')).toBe(`export type T = typeof import('${canonicalWs}/node_modules/pkg')\n`)
    expect((await stat(readonlyAfter)).mode & 0o777).toBe(0o444)

    // Symlink targets outside .nuxt must stay untouched
    expect(await readFile(outsideFile, 'utf8')).toBe(`export const keep = '${canonicalStage}/outside-file'\n`)
    expect(await readFile(outsideNestedFile, 'utf8')).toBe(`export const keepNested = '${rawStage}/outside-dir'\n`)

    // Binary and invalid-UTF-8 files must stay byte-for-byte untouched
    expect(await readFile(join(finalizeWs, '.nuxt', 'cache.bin'))).toEqual(binaryPayload)
    expect(await readFile(join(finalizeWs, '.nuxt', 'invalid.bin'))).toEqual(invalidUtf8Payload)
  })
})
