import type { StateIssueContext } from '../src/action.ts'
import type { AutomationContext } from '../src/automation.ts'
import { describe, expect, it } from 'vitest'
import { resolveBuiltinAutomation } from '../src/automations/index.ts'
import securityAudit, {
  computeSecurityAlertsFingerprint,
  normalizeCodeScanningAlerts,
  normalizeDependabotAlerts,
  normalizeSecretScanningAlerts,
  tools as securityAuditTools,
} from '../src/automations/security-audit.ts'

function makeStateIssue(body: string, updatedAt = new Date().toISOString()): StateIssueContext {
  return {
    stateKey: 'security-audit',
    number: 42,
    title: 'Security audit',
    state: 'open',
    url: 'https://github.com/acme/app/issues/42',
    updatedAt,
    labels: ['pulld'],
    body,
    comments: [],
  }
}

function makeCtx(overrides: {
  stateIssue?: StateIssueContext | null
  env?: Readonly<Record<string, string>>
  allowedTools?: readonly string[]
  ghJson: (args: readonly string[]) => Promise<unknown>
  ghText?: (args: readonly string[]) => Promise<string>
}): AutomationContext {
  return {
    repository: 'acme/app',
    headSha: 'a'.repeat(40),
    workspaceDir: '/tmp',
    stateIssue: overrides.stateIssue ?? null,
    ...(overrides.env ? { env: overrides.env } : {}),
    ...(overrides.allowedTools !== undefined ? { allowedTools: overrides.allowedTools } : {}),
    exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    gh: {
      text: overrides.ghText ?? (async (args) => {
        const endpoint = args[args.length - 1] ?? ''
        const payload = await overrides.ghJson(['api', endpoint])
        return `HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(payload)}`
      }),
      json: overrides.ghJson as AutomationContext['gh']['json'],
    },
    log: () => {},
  }
}

describe('security-audit built-in automation', () => {
  it('resolves via resolveBuiltinAutomation and returns null at 0 tokens when no high/critical alerts exist', async () => {
    const mod = resolveBuiltinAutomation('security-audit')
    expect(mod?.name).toBe('security-audit')

    const res = await securityAudit(makeCtx({
      ghJson: async (args) => {
        const endpoint = args[1] ?? ''
        if (endpoint === 'repos/acme/app')
          return { private: true }
        if (endpoint.includes('/dependabot/alerts')) {
          return [{
            number: 1,
            state: 'open',
            security_advisory: { severity: 'low', ghsa_id: 'GHSA-1111-2222-3333', summary: 'Low advisory' },
          }]
        }
        if (endpoint.includes('/code-scanning/alerts'))
          return []
        throw new Error('HTTP 404: Secret scanning is disabled for this repository')
      },
    }))

    expect(res).toBeNull()
  })

  it('closes an open state issue only when private repository coverage is complete', async () => {
    const clean = await securityAudit(makeCtx({
      stateIssue: makeStateIssue('Previous alerts.'),
      ghJson: async (args) => {
        if (args[1] === 'repos/acme/app')
          return { private: true }
        return []
      },
    }))

    expect(clean).toMatchObject({
      closeStateIssue: true,
      title: 'Security audit: clean',
    })

    // Partial permission denial must NOT close the tracking issue and must surface incomplete coverage.
    const partialDenied = await securityAudit(makeCtx({
      stateIssue: makeStateIssue('<!-- pulld:state-data:security-fingerprint:1111222233334444 -->\nPrevious alerts.'),
      ghJson: async (args) => {
        const endpoint = args[1] ?? ''
        if (endpoint === 'repos/acme/app')
          return { private: true }
        if (endpoint.includes('/dependabot/alerts'))
          return []
        throw new Error('HTTP 403: Resource not accessible by integration')
      },
    }))
    expect(partialDenied).toMatchObject({
      upsertStateIssue: true,
      title: 'Security audit: incomplete coverage',
    })
    if (!partialDenied || typeof partialDenied !== 'object' || !('body' in partialDenied) || typeof partialDenied.body !== 'string')
      throw new Error('Expected upsertStateIssue surfacing denied sources')
    expect(partialDenied.body).toContain('<!-- pulld:state-data:security-fingerprint:1111222233334444 -->')
    expect(partialDenied.body).toContain('Previous alerts.')
    expect(partialDenied.body).toContain('`code-scanning` (denied)')
  })

  it('wakes on high/critical alerts on private repos, strips leaked secrets, fingerprints past 20 alerts, and respects cooldown', async () => {
    const rawDependabot = Array.from({ length: 21 }, (_, idx) => ({
      number: idx + 1,
      state: 'open',
      created_at: '2026-12-10T00:00:00Z',
      updated_at: '2026-12-11T00:00:00Z',
      html_url: `https://github.com/acme/app/security/dependabot/${idx + 1}`,
      dependency: { package: { name: `pkg-${idx + 1}` }, manifest_path: 'pnpm-lock.yaml' },
      security_advisory: { severity: 'high', cve_id: `CVE-2026-${1000 + idx}`, ghsa_id: `GHSA-aaaa-bbbb-${String(idx + 1).padStart(4, '0')}`, summary: `Advisory ${idx + 1}` },
      security_vulnerability: { first_patched_version: { identifier: '2.0.0' } },
    }))
    const rawSecrets = [{
      number: 3,
      state: 'open',
      secret_type: 'stripe_live_secret_key',
      secret_type_display_name: 'Stripe Live Secret Key',
      secret: 'sk_live_MUST_NEVER_LEAK_123456',
      html_url: 'https://github.com/acme/app/security/secret-scanning/3',
      created_at: '2026-12-12T00:00:00Z',
      updated_at: '2026-12-12T00:00:00Z',
    }]

    const ghJson = async (args: readonly string[]) => {
      const endpoint = args[1] ?? ''
      if (endpoint === 'repos/acme/app')
        return { private: true }
      if (endpoint.includes('/dependabot/alerts'))
        return rawDependabot
      if (endpoint.includes('/code-scanning/alerts'))
        return []
      return rawSecrets
    }

    const first = await securityAudit(makeCtx({ ghJson }))
    expect(first).not.toBeNull()
    if (!first || typeof first !== 'object' || !('prompt' in first))
      throw new Error('Expected active wake result')

    expect(JSON.stringify(first)).not.toContain('sk_live_MUST_NEVER_LEAK_123456')
    expect(first.allowedTools).toContain('gh-security-alert')
    expect(first.allowedOutputs).toEqual(['propose_patch', 'upsert_issue'])

    // Fingerprint covers ALL 22 actionable alerts, not just the 20 sent in context.
    const fullActionable = [
      ...normalizeDependabotAlerts(rawDependabot),
      ...normalizeSecretScanningAlerts(rawSecrets),
    ]
    const expectedFp = computeSecurityAlertsFingerprint(fullActionable)
    const truncatedFp = computeSecurityAlertsFingerprint(fullActionable.slice(0, 20))
    expect(expectedFp).not.toBe(truncatedFp)
    expect(first.prompt).toContain(`<!-- pulld:state-data:security-fingerprint:${expectedFp} -->`)
    expect(first.prompt).toContain('NEVER write restricted CodeQL rule IDs')

    // Repeat run with matching full fingerprint inside cooldown skips at 0 tokens when coverage is clean.
    const second = await securityAudit(makeCtx({
      stateIssue: makeStateIssue(`<!-- pulld:state-data:security-fingerprint:${expectedFp} -->\nTracking alerts.`),
      ghJson,
    }))
    expect(second).toBeNull()

    // A newly failing source breaks cooldown even when the alert fingerprint matches.
    const degraded = await securityAudit(makeCtx({
      stateIssue: makeStateIssue(`<!-- pulld:state-data:security-fingerprint:${expectedFp} -->\nTracking alerts.`),
      ghJson: async (args) => {
        const endpoint = args[1] ?? ''
        if (endpoint === 'repos/acme/app')
          return { private: true }
        if (endpoint.includes('/dependabot/alerts'))
          return rawDependabot
        if (endpoint.includes('/code-scanning/alerts'))
          throw new Error('HTTP 503: Service Unavailable')
        return rawSecrets
      },
    }))
    expect(degraded).not.toBeNull()
    if (!degraded || typeof degraded !== 'object' || !('prompt' in degraded))
      throw new Error('Expected wake when source coverage degrades during cooldown')
  })

  it('never writes restricted CodeQL or secret-scanning alerts to public issues on public repositories', async () => {
    const publicOnlyCodeql = await securityAudit(makeCtx({
      ghJson: async (args) => {
        const endpoint = args[1] ?? ''
        if (endpoint === 'repos/acme/app')
          return { private: false }
        if (endpoint.includes('/code-scanning/alerts')) {
          return [{
            number: 9,
            state: 'open',
            rule: { id: 'js/ssrf', security_severity_level: 'critical', description: 'SSRF' },
          }]
        }
        return []
      },
    }))
    expect(publicOnlyCodeql).toBeNull()

    const publicDependabot = await securityAudit(makeCtx({
      allowedTools: [],
      ghJson: async (args) => {
        const endpoint = args[1] ?? ''
        if (endpoint === 'repos/acme/app')
          return { private: false }
        if (endpoint.includes('/dependabot/alerts')) {
          return [{
            number: 4,
            state: 'open',
            security_advisory: { severity: 'high', ghsa_id: 'GHSA-xxxx-yyyy-zzzz', summary: 'Public dep vuln' },
          }]
        }
        return []
      },
    }))
    expect(publicDependabot).not.toBeNull()
    if (!publicDependabot || typeof publicDependabot !== 'object' || !('prompt' in publicDependabot))
      throw new Error('Expected public Dependabot wake')
    expect(publicDependabot.allowedOutputs).toEqual(['propose_patch'])
    expect(publicDependabot.allowedTools).toEqual([])
    expect(publicDependabot.prompt).not.toContain('pulld tool gh-security-alert')
  })

  it('fails loudly when every configured source is denied or hits a transient error', async () => {
    await expect(securityAudit(makeCtx({
      ghJson: async (args) => {
        if (args[1] === 'repos/acme/app')
          return { private: true }
        throw new Error('HTTP 403: Resource not accessible by integration')
      },
    }))).rejects.toThrow(/Security audit failed across all configured sources/)
  })

  it('normalizes CodeQL severity levels and fetches via brokered ctx.gh while stripping secrets', async () => {
    const alerts = normalizeCodeScanningAlerts([{
      number: 11,
      state: 'open',
      rule: { id: 'js/sql-injection', severity: 'error', security_severity_level: 'critical', description: 'SQL injection' },
      most_recent_instance: { location: { path: 'src/db.ts', start_line: 44 } },
      html_url: 'https://github.com/acme/app/security/code-scanning/11',
    }])
    expect(alerts).toEqual([
      expect.objectContaining({
        source: 'code-scanning',
        number: 11,
        severity: 'critical',
        identifier: 'js/sql-injection',
        packageOrPath: 'src/db.ts:44',
      }),
    ])

    const toolOutput = await securityAuditTools['gh-security-alert'].run(
      { source: 'secret-scanning', alertNumber: 3 },
      {
        repository: 'acme/app',
        gh: {
          text: async () => '',
          json: async (args) => {
            if (args[1] === 'repos/acme/app')
              return { private: true } as never
            return {
              number: 3,
              state: 'open',
              secret_type: 'github_pat',
              secret_type_display_name: 'GitHub PAT',
              secret: 'ghp_TOP_SECRET_VALUE',
              validity: 'active',
              publicly_leaked: true,
            } as never
          },
        },
      },
    )
    expect(JSON.stringify(toolOutput)).not.toContain('ghp_TOP_SECRET_VALUE')
    expect(toolOutput).toMatchObject({
      source: 'secret-scanning',
      number: 3,
      severity: 'critical',
      validity: 'active',
      publiclyLeaked: true,
    })

    // On public or unverified repositories, brokered tool blocks code-scanning and secret-scanning reads.
    await expect(securityAuditTools['gh-security-alert'].run(
      { source: 'code-scanning', alertNumber: 11 },
      {
        repository: 'acme/app',
        gh: {
          text: async () => '',
          json: async () => ({ private: false }) as never,
        },
      },
    )).rejects.toThrow(/verified private repository/)

    // Dependabot reads still work on public repositories.
    const publicDep = await securityAuditTools['gh-security-alert'].run(
      { source: 'dependabot', alertNumber: 4 },
      {
        repository: 'acme/app',
        gh: {
          text: async () => '',
          json: async () => ({
            number: 4,
            state: 'open',
            security_advisory: { severity: 'high', ghsa_id: 'GHSA-1111-2222-3333', summary: 'Public dep' },
          }) as never,
        },
      },
    )
    expect(publicDep).toMatchObject({ source: 'dependabot', number: 4 })
  })

  it('uses cursor Link rel=next pagination for Dependabot alerts without sending deprecated page parameters', async () => {
    const requestedEndpoints: string[] = []
    const res = await securityAudit(makeCtx({
      env: { SECURITY_SOURCES: 'dependabot' },
      ghJson: async (args) => {
        if (args[1] === 'repos/acme/app')
          return { private: true }
        return []
      },
      ghText: async (args) => {
        const endpoint = args[args.length - 1] ?? ''
        requestedEndpoints.push(endpoint)
        expect(new URL(endpoint, 'https://api.github.com').searchParams.has('page')).toBe(false)
        if (!endpoint.includes('after=')) {
          return [
            'HTTP/2.0 200 OK',
            'Link: <https://api.github.com/repositories/12345/dependabot/alerts?state=open&per_page=10&after=cursor_page_2>; rel="next"',
            '',
            JSON.stringify([{
              number: 1,
              state: 'open',
              security_advisory: { severity: 'low', ghsa_id: 'GHSA-0000-0000-0001', summary: 'Low page 1' },
            }]),
          ].join('\r\n')
        }
        return [
          'HTTP/2.0 200 OK',
          '',
          JSON.stringify([{
            number: 2,
            state: 'open',
            security_advisory: { severity: 'critical', ghsa_id: 'GHSA-0000-0000-0002', summary: 'Critical page 2' },
          }]),
        ].join('\r\n')
      },
    }))

    expect(requestedEndpoints).toEqual([
      'repos/acme/app/dependabot/alerts?state=open&per_page=10',
      'repos/acme/app/dependabot/alerts?state=open&per_page=10&after=cursor_page_2',
    ])
    expect(res).not.toBeNull()
    if (!res || typeof res !== 'object' || !('prompt' in res))
      throw new Error('Expected wake from second cursor page')
    expect((res.context as { totalActionable?: number }).totalActionable).toBe(1)
  })

  it('shrinks per_page when a response exceeds output limits and persists/resumes unfinished cursors across runs', async () => {
    const seenEndpoints: string[] = []
    const ghJson = async (args: readonly string[]) => {
      if (args[1] === 'repos/acme/app')
        return { private: true }
      return []
    }

    const ghText = async (args: readonly string[]) => {
      const endpoint = args[args.length - 1] ?? ''
      seenEndpoints.push(endpoint)
      const url = new URL(endpoint, 'https://api.github.com')
      const perPage = Number(url.searchParams.get('per_page') ?? '10')
      const after = url.searchParams.get('after') ?? 'p1'

      // Simulate 64 KiB runner truncation suffix when per_page=10 on page 1 -> routine must retry with per_page=5.
      if (after === 'p1' && perPage >= 10)
        return 'HTTP/2.0 200 OK\r\n\r\n[{"number":1}]...[truncated]'

      if (after === 'p6') {
        return [
          'HTTP/2.0 200 OK',
          '',
          JSON.stringify([{
            number: 60,
            state: 'open',
            security_advisory: { severity: 'critical', ghsa_id: 'GHSA-9999-9999-9999', summary: 'Page 6 critical' },
          }]),
        ].join('\r\n')
      }

      const pageNum = Number(after.slice(1))
      const nextAfter = `p${pageNum + 1}`
      return [
        'HTTP/2.0 200 OK',
        `Link: <https://api.github.com/repositories/12345/dependabot/alerts?state=open&per_page=${perPage}&after=${nextAfter}>; rel="next"`,
        '',
        JSON.stringify([{
          number: pageNum,
          state: 'open',
          security_advisory: { severity: 'low', ghsa_id: `GHSA-0000-0000-000${pageNum}`, summary: `Low page ${pageNum}` },
        }]),
      ].join('\r\n')
    }

    // Run 1 hits MAX_ALERT_PAGES (5) with only low alerts -> persists page-6 cursor while preserving existing body & fingerprint.
    const existingBody = '<!-- pulld:state-data:security-fingerprint:abcdef0123456789 -->\nExisting Dependabot summary.'
    const run1 = await securityAudit(makeCtx({
      env: { SECURITY_SOURCES: 'dependabot' },
      stateIssue: makeStateIssue(existingBody),
      ghJson,
      ghText,
    }))
    expect(seenEndpoints.some(ep => ep.includes('per_page=10'))).toBe(true)
    expect(seenEndpoints.some(ep => ep.includes('per_page=5'))).toBe(true)
    expect(run1).toMatchObject({
      upsertStateIssue: true,
      title: 'Security audit: scan in progress',
    })
    if (!run1 || typeof run1 !== 'object' || !('body' in run1) || typeof run1.body !== 'string')
      throw new Error('Expected upsertStateIssue with saved cursor')
    expect(run1.body).toContain('<!-- pulld:state-data:security-cursor-dependabot:state=open&per_page=5&after=p6 -->')
    expect(run1.body).toContain('<!-- pulld:state-data:security-fingerprint:abcdef0123456789 -->')
    expect(run1.body).toContain('Existing Dependabot summary.')

    // Run 2 resumes from the saved cursor (even when query params are reordered) and catches the critical alert on page 6.
    const run2 = await securityAudit(makeCtx({
      env: { SECURITY_SOURCES: 'dependabot' },
      stateIssue: makeStateIssue(run1.body),
      ghJson,
      ghText,
    }))
    expect(run2).not.toBeNull()
    if (!run2 || typeof run2 !== 'object' || !('prompt' in run2))
      throw new Error('Expected wake from resumed page 6 cursor')
    expect((run2.context as { totalActionable?: number }).totalActionable).toBe(1)

    // Public repo clears saved Dependabot cursor (including base64 = and / chars) when resumed pass finishes clean.
    const publicResumed = await securityAudit(makeCtx({
      env: { SECURITY_SOURCES: 'dependabot' },
      stateIssue: makeStateIssue('<!-- pulld:state-data:security-cursor-dependabot:after=Y3Vyc29yL3A2==&state=open&per_page=5 --> inline text'),
      ghJson: async (args) => {
        if (args[1] === 'repos/acme/app')
          return { private: false }
        return []
      },
      ghText: async () => 'HTTP/2.0 200 OK\r\n\r\n[]',
    }))
    expect(publicResumed).toMatchObject({
      upsertStateIssue: true,
      title: 'Security audit: cursor pass complete',
    })
    if (publicResumed && typeof publicResumed === 'object' && 'body' in publicResumed && typeof publicResumed.body === 'string') {
      expect(publicResumed.body).not.toContain('security-cursor-dependabot')
      expect(publicResumed.body).toContain('<!-- pulld:state-data:security-status:start -->')
      expect(publicResumed.body).toContain('inline text')
    }

    // Resumed pass matching existing fingerprint during cooldown clears the saved cursor instead of returning null.
    const page6Alert = normalizeDependabotAlerts([{
      number: 60,
      state: 'open',
      security_advisory: { severity: 'critical', ghsa_id: 'GHSA-9999-9999-9999', summary: 'Page 6 critical' },
    }])
    const page6Fp = computeSecurityAlertsFingerprint(page6Alert)
    const resumedCooldown = await securityAudit(makeCtx({
      env: { SECURITY_SOURCES: 'dependabot' },
      stateIssue: makeStateIssue([
        `<!-- pulld:state-data:security-fingerprint:${page6Fp} -->`,
        '<!-- pulld:state-data:security-cursor-dependabot:state=open&per_page=5&after=p6 -->',
        'Tracked page 6 alert.',
      ].join('\n')),
      ghJson,
      ghText,
    }))
    expect(resumedCooldown).toMatchObject({
      upsertStateIssue: true,
      title: 'Security audit: cursor pass complete',
    })
    if (resumedCooldown && typeof resumedCooldown === 'object' && 'body' in resumedCooldown && typeof resumedCooldown.body === 'string') {
      expect(resumedCooldown.body).not.toContain('security-cursor-dependabot')
      expect(resumedCooldown.body).toContain(`<!-- pulld:state-data:security-fingerprint:${page6Fp} -->`)
      expect(resumedCooldown.body).toContain('Tracked page 6 alert.')
    }

    // Resumed cursor already at per_page=1 must fail on truncation without ever expanding per_page.
    const perPageOneCalls: string[] = []
    await expect(securityAudit(makeCtx({
      env: { SECURITY_SOURCES: 'dependabot' },
      stateIssue: makeStateIssue('<!-- pulld:state-data:security-cursor-dependabot:state=open&per_page=1&after=p6 -->'),
      ghJson,
      ghText: async (args) => {
        perPageOneCalls.push(args[args.length - 1] ?? '')
        return 'HTTP/2.0 200 OK\r\n\r\n[{"number":1}]...[truncated]'
      },
    }))).rejects.toThrow(/Security audit failed across all configured sources/)
    expect(perPageOneCalls).toEqual(['repos/acme/app/dependabot/alerts?state=open&per_page=1&after=p6'])

    // Public repo closes an open state issue once Dependabot alerts are clean on a full scan.
    const publicClean = await securityAudit(makeCtx({
      stateIssue: makeStateIssue('Previous Dependabot cursor issue.'),
      ghJson: async (args) => {
        if (args[1] === 'repos/acme/app')
          return { private: false }
        return []
      },
      ghText: async () => 'HTTP/2.0 200 OK\r\n\r\n[]',
    }))
    expect(publicClean).toMatchObject({
      closeStateIssue: true,
      title: 'Security audit: clean',
    })

    // When repository visibility cannot be verified, restricted sources are recorded as errors so open issues never close prematurely.
    const unverifiedVisibility = await securityAudit(makeCtx({
      stateIssue: makeStateIssue('Previous private tracking issue.'),
      ghJson: async (args) => {
        if (args[1] === 'repos/acme/app')
          throw new Error('HTTP 503: Service Unavailable')
        return []
      },
      ghText: async () => 'HTTP/2.0 200 OK\r\n\r\n[]',
    }))
    expect(unverifiedVisibility).toMatchObject({
      upsertStateIssue: true,
      title: 'Security audit: incomplete coverage',
    })
  })
})
