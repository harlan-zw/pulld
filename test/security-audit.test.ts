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
  ghJson: (args: readonly string[]) => Promise<unknown>
}): AutomationContext {
  return {
    repository: 'acme/app',
    headSha: 'a'.repeat(40),
    workspaceDir: '/tmp',
    stateIssue: overrides.stateIssue ?? null,
    ...(overrides.env ? { env: overrides.env } : {}),
    exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    gh: {
      text: async () => '',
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

  it('closes an open state issue when all actionable alerts are resolved', async () => {
    const res = await securityAudit(makeCtx({
      stateIssue: makeStateIssue('Previous alerts.'),
      ghJson: async () => [],
    }))

    expect(res).toMatchObject({
      closeStateIssue: true,
      title: 'Security audit: clean',
    })
  })

  it('wakes the agent on high/critical alerts, strips raw leaked secrets, and skips unchanged runs within cooldown', async () => {
    const rawDependabot = [{
      number: 7,
      state: 'open',
      created_at: '2026-12-10T00:00:00Z',
      updated_at: '2026-12-11T00:00:00Z',
      html_url: 'https://github.com/acme/app/security/dependabot/7',
      dependency: { package: { name: 'tar' }, manifest_path: 'pnpm-lock.yaml' },
      security_advisory: { severity: 'high', cve_id: 'CVE-2026-1234', ghsa_id: 'GHSA-aaaa-bbbb-cccc', summary: 'Path traversal in tar' },
      security_vulnerability: { first_patched_version: { identifier: '7.5.0' } },
    }]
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

    const expectedFp = computeSecurityAlertsFingerprint([
      ...normalizeDependabotAlerts(rawDependabot),
      ...normalizeSecretScanningAlerts(rawSecrets),
    ])
    expect(first.prompt).toContain(`<!-- pulld:state-data:security-fingerprint:${expectedFp} -->`)
    expect((first.context as { fingerprint?: string } | undefined)?.fingerprint).toBe(expectedFp)

    // Repeat run with matching marker inside cooldown skips at 0 tokens.
    const second = await securityAudit(makeCtx({
      stateIssue: makeStateIssue(`<!-- pulld:state-data:security-fingerprint:${expectedFp} -->\nTracking alerts.`),
      ghJson,
    }))
    expect(second).toBeNull()
  })

  it('fails loudly instead of reporting clean when every configured source hits a transient error', async () => {
    await expect(securityAudit(makeCtx({
      ghJson: async () => {
        throw new Error('HTTP 502 Bad Gateway')
      },
    }))).rejects.toThrow(/Security audit failed across all configured sources/)
  })

  it('normalizes CodeQL severity levels and strips secret values in the gh-security-alert tool', async () => {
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
        githubToken: 'ghs_test_token',
        fetch: async () => new Response(JSON.stringify({
          number: 3,
          state: 'open',
          secret_type: 'github_pat',
          secret_type_display_name: 'GitHub PAT',
          secret: 'ghp_TOP_SECRET_VALUE',
          validity: 'active',
          publicly_leaked: true,
        }), { status: 200 }),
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
  })
})
