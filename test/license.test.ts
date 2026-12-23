import type { GitHubAppAuth } from '../src/github-auth.ts'
import { createPublicKey } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { publishWebhookJobOutputs } from '../relay/src/webhook.ts'
import {
  DEFAULT_PULLD_LICENSE_PUBLIC_KEY_PEM,
  generatePulldLicenseKeyPair,
  PULLD_LICENSE_PREFIX,
  resolvePulldLicense,
  reviewBranding,
  signPulldLicense,
  verifyPulldLicense,
} from '../src/license.ts'
import { parseDaemonProfile } from '../src/profile.ts'
import { parseRepoPulldConfigYaml } from '../src/repo-policy.ts'
import {
  DEFAULT_ATTRIBUTION_FOOTER,
  formatAttributionFooter,
  renderCanonicalReviewComment,
  renderInlineFindingComment,
  renderLegacyReviewComment,
  renderWorkingStatusComment,
} from '../src/review-format.ts'
import { ok } from '../src/types.ts'

describe('offline Ed25519 license verification', () => {
  it('ships the real production Ed25519 default public key and supports envPublicKeyPem overrides + escaped newlines', () => {
    expect(DEFAULT_PULLD_LICENSE_PUBLIC_KEY_PEM).toBe([
      '-----BEGIN PUBLIC KEY-----',
      'MCowBQYDK2VwAyEAbIukDzqvhdA7y+fX5WjA2jdton1HS00ntBPZycdLQbM=',
      '-----END PUBLIC KEY-----',
    ].join('\n'))
    const parsedDefaultKey = createPublicKey(DEFAULT_PULLD_LICENSE_PUBLIC_KEY_PEM)
    expect(parsedDefaultKey.asymmetricKeyType).toBe('ed25519')

    const customKeys = generatePulldLicenseKeyPair()
    const escapedPrivatePem = customKeys.privateKeyPem.trim().replaceAll('\n', '\\n')
    const escapedPublicPem = customKeys.publicKeyPem.trim().replaceAll('\n', '\\n')
    const signed = signPulldLicense({
      tier: 'pro',
      sub: 'custom-issuer',
      hideBranding: true,
    }, escapedPrivatePem)
    expect(signed._tag).toBe('Ok')
    if (signed._tag !== 'Ok')
      return

    // Verifying against the default key must reach Ed25519 signature verification (never invalid_public_key).
    expect(verifyPulldLicense(signed.value)).toMatchObject({
      _tag: 'Err',
      error: { _tag: 'InvalidLicense', reason: 'invalid_signature' },
    })

    // Passing envPublicKeyPem (PULLD_LICENSE_PUBLIC_KEY, including single-line \n escaped PEM) verifies cleanly.
    expect(resolvePulldLicense({
      envKey: signed.value,
      envPublicKeyPem: escapedPublicPem,
    })).toMatchObject({
      valid: true,
      source: 'env',
      payload: { tier: 'pro', sub: 'custom-issuer', hideBranding: true },
    })
  })

  it('signs and verifies pro and team licenses offline without network calls', () => {
    const keys = generatePulldLicenseKeyPair()
    const signed = signPulldLicense({
      tier: 'team',
      sub: 'acme-corp',
      exp: 2_000_000_000,
      hideBranding: true,
      customFooter: 'Reviewed by Acme Engineering',
    }, keys.privateKeyPem)

    expect(signed._tag).toBe('Ok')
    if (signed._tag !== 'Ok')
      return
    expect(signed.value.startsWith(`${PULLD_LICENSE_PREFIX}.`)).toBe(true)

    const verified = verifyPulldLicense(signed.value, keys.publicKeyPem, 1_900_000_000)
    expect(verified).toEqual({
      _tag: 'Ok',
      value: {
        tier: 'team',
        sub: 'acme-corp',
        exp: 2_000_000_000,
        hideBranding: true,
        customFooter: 'Reviewed by Acme Engineering',
      },
    })
  })

  it('rejects tampered payloads, wrong keys, expired tokens, and malformed tokens', () => {
    const keys = generatePulldLicenseKeyPair()
    const otherKeys = generatePulldLicenseKeyPair()
    const signed = signPulldLicense({
      tier: 'pro',
      sub: 'dev@example.com',
      exp: 1_700_000_000,
      hideBranding: true,
    }, keys.privateKeyPem)
    expect(signed._tag).toBe('Ok')
    if (signed._tag !== 'Ok')
      return

    const parts = signed.value.split('.')
    const tamperedPayload = Buffer.from(JSON.stringify({
      tier: 'team',
      sub: 'attacker',
      hideBranding: true,
    })).toString('base64url')
    const tampered = `${parts[0]}.${tamperedPayload}.${parts[2]}`

    expect(verifyPulldLicense(tampered, keys.publicKeyPem, 1_600_000_000)).toMatchObject({
      _tag: 'Err',
      error: { _tag: 'InvalidLicense', reason: 'invalid_signature' },
    })

    expect(verifyPulldLicense(signed.value, otherKeys.publicKeyPem, 1_600_000_000)).toMatchObject({
      _tag: 'Err',
      error: { _tag: 'InvalidLicense', reason: 'invalid_signature' },
    })

    expect(verifyPulldLicense(signed.value, keys.publicKeyPem, 1_700_000_000)).toMatchObject({
      _tag: 'Err',
      error: { _tag: 'InvalidLicense', reason: 'expired' },
    })

    expect(verifyPulldLicense('not-a-license-token', keys.publicKeyPem)).toMatchObject({
      _tag: 'Err',
      error: { _tag: 'InvalidLicense', reason: 'malformed' },
    })

    expect(verifyPulldLicense('', keys.publicKeyPem)).toMatchObject({
      _tag: 'Err',
      error: { _tag: 'InvalidLicense', reason: 'missing' },
    })

    expect(verifyPulldLicense(signed.value, 'invalid-pem')).toMatchObject({
      _tag: 'Err',
      error: { _tag: 'InvalidLicense', reason: 'invalid_public_key' },
    })
  })

  it('resolves precedence env > repo > profile and falls through if an earlier key is invalid', () => {
    const keys = generatePulldLicenseKeyPair()
    const envToken = signPulldLicense({ tier: 'team', sub: 'env-org', hideBranding: true }, keys.privateKeyPem)
    const repoToken = signPulldLicense({ tier: 'pro', sub: 'repo-org', hideBranding: true }, keys.privateKeyPem)
    expect(envToken._tag).toBe('Ok')
    expect(repoToken._tag).toBe('Ok')
    if (envToken._tag !== 'Ok' || repoToken._tag !== 'Ok')
      return

    const fromEnv = resolvePulldLicense({
      envKey: envToken.value,
      repoConfigKey: repoToken.value,
      publicKeyPem: keys.publicKeyPem,
    })
    expect(fromEnv).toMatchObject({ valid: true, source: 'env', payload: { sub: 'env-org' } })

    const fallbackToRepo = resolvePulldLicense({
      envKey: 'pulld_lic_v1.bad.sig',
      repoConfigKey: repoToken.value,
      publicKeyPem: keys.publicKeyPem,
    })
    expect(fallbackToRepo).toMatchObject({ valid: true, source: 'repo', payload: { sub: 'repo-org' } })
  })

  it('parses licenseKey and labels.autoMerge in .pulld.yaml and licenseKey in daemon profile', () => {
    const repoParsed = parseRepoPulldConfigYaml([
      'preset: balanced',
      'licenseKey: pulld_lic_v1.payload.sig',
      'labels:',
      '  autoMerge: ship-it',
    ].join('\n'))
    expect(repoParsed._tag).toBe('Ok')
    if (repoParsed._tag === 'Ok') {
      expect(repoParsed.value.licenseKey).toBe('pulld_lic_v1.payload.sig')
      expect(repoParsed.value.autoMergeLabel).toBe('ship-it')
    }

    const profileParsed = parseDaemonProfile({ licenseKey: 'pulld_lic_v1.payload.sig' })
    expect(profileParsed._tag).toBe('Ok')
    if (profileParsed._tag === 'Ok')
      expect(profileParsed.value.licenseKey).toBe('pulld_lic_v1.payload.sig')
  })
})

describe('review summary attribution footer', () => {
  const brand = { name: 'Acme & Co', logoUrl: 'https://acme.test/agent.svg', url: 'https://acme.test/review?a=1&b=2' }

  it('uses one signed name, logo and link across all review states', () => {
    const keys = generatePulldLicenseKeyPair()
    const token = signPulldLicense({ tier: 'team', sub: 'acme', hideBranding: true, reviewBrand: brand }, keys.privateKeyPem)
    expect(token._tag).toBe('Ok')
    if (token._tag !== 'Ok')
      return
    const branding = reviewBranding(resolvePulldLicense({ envKey: token.value, publicKeyPem: keys.publicKeyPem }))
    for (const body of [
      renderWorkingStatusComment({ prNumber: 12, headSha: 'a'.repeat(40), ...branding }),
      renderWorkingStatusComment({ prNumber: 12, status: { result: 'waiting', state: 'waiting' }, ...branding }),
    ]) {
      expect(body.match(/<a href=/g)).toHaveLength(1)
      expect(body).toContain('Automated review by <a href="https://acme.test/review?a=1&amp;b=2"><img src="https://acme.test/agent.svg"')
      expect(body).toContain('Acme &amp; Co</a>')
      expect(body).not.toContain('start Pulldemon')
      expect(body).not.toContain('pulld.dev')
      expect(body).not.toContain('Pulldemon')
    }
    for (const body of [
      renderCanonicalReviewComment({ prNumber: 12, findings: [], ...branding }),
      renderLegacyReviewComment({ prNumber: 12, event: 'COMMENT', body: 'Ready.', ...branding }),
    ]) {
      expect(body.match(/<a href=/g)).toHaveLength(1)
      expect(body).toContain('href="https://acme.test/review?a=1&amp;b=2"><img src="https://acme.test/agent.svg"')
      expect(body).toContain('<strong>Acme &amp; Co</strong></a> <sub>·</sub> <sub>Automated review')
      expect(body).not.toContain('pulld.dev')
      expect(body).not.toContain('Pulldemon')
    }
  })

  it.each([
    { reviewBrand: { ...brand, logoUrl: '' } },
    { reviewBrand: { ...brand, name: ' ' } },
    { reviewBrand: { ...brand, name: '<b>Example</b>' } },
    { reviewBrand: { ...brand, name: '[Acme](https://other.test)' } },
    { reviewBrand: { ...brand, url: 'https://name@acme.test' } },
    { reviewBrand: { ...brand, url: 'http://acme.test' } },
    { reviewBrand: { ...brand, logoUrl: 'https://acme.test/image" alt="other' } },
    { reviewBrand: brand, customFooter: 'Other company' },
  ])('rejects incomplete, unsafe or mixed review branding (%#)', (fields) => {
    const signed = signPulldLicense({ tier: 'team', sub: 'acme', hideBranding: true, ...fields }, generatePulldLicenseKeyPair().privateKeyPem)
    expect(signed).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration' } })
  })

  it('signs each free summary once, without advertising in inline findings', () => {
    for (const status of [undefined, { result: 'waiting' as const, state: 'waiting' as const }]) {
      const body = renderWorkingStatusComment({ prNumber: 12, headSha: 'b'.repeat(40), ...(status ? { status } : {}) })
      expect(body.match(/href="https:\/\/pulld\.dev"/g)).toHaveLength(1)
      expect(body.split('\n').at(-1)).toMatch(/^<sub>Automated review by .*mark-color\.svg.* Pulldemon<\/a><\/sub>$/)
    }
    const reviews = [
      renderCanonicalReviewComment({ prNumber: 12, findings: [] }),
      renderLegacyReviewComment({ prNumber: 12, event: 'COMMENT', body: 'Ready.' }),
    ]
    for (const body of reviews) {
      expect(body.match(/href="https:\/\/pulld\.dev"/g)).toHaveLength(1)
      expect(body.split('\n').at(-1)).toMatch(/mark-color\.svg.*<strong>Pulldemon<\/strong>.*Automated review/)
    }
    const inline = renderInlineFindingComment({ summary: 'Check units', proof: 'Expected cents.', severity: 'high', confidence: 90 })
    expect(inline).not.toContain('pulld.dev')
    expect(inline).not.toContain('Pulldemon')
    expect(inline).toContain('<sub>Automated review</sub>')
  })

  it('keeps licensed summaries free of promotion while a review is running', () => {
    const body = renderWorkingStatusComment({ prNumber: 12, headSha: 'a'.repeat(40), hideBranding: true })
    expect(body).not.toContain('pulld.dev')
    expect(body).not.toContain('Pulldemon')
    expect(body).toContain('Automated review')
  })

  it('renders default attribution footer unless suppressed or replaced by a white-label license', () => {
    expect(formatAttributionFooter()).toBe(DEFAULT_ATTRIBUTION_FOOTER)
    expect(formatAttributionFooter({ hideBranding: true })).toBe('')
    expect(formatAttributionFooter({ hideBranding: true, customFooter: 'Acme Internal Review' })).toBe(
      '<sub>Acme Internal Review</sub>',
    )
    expect(formatAttributionFooter({ disclosure: 'Reviewed locally via pulldemon' })).toBe('')

    const defaultRendered = renderCanonicalReviewComment({
      prNumber: 12,
      findings: [],
      backend: 'claude',
    })
    expect(defaultRendered).toContain(DEFAULT_ATTRIBUTION_FOOTER)
    expect(defaultRendered).not.toContain('Reviewed locally via')

    const suppressedRendered = renderCanonicalReviewComment({
      prNumber: 12,
      findings: [],
      backend: 'claude',
      hideBranding: true,
    })
    expect(suppressedRendered).not.toContain('pulld.dev')

    const customRendered = renderLegacyReviewComment({
      prNumber: 12,
      event: 'COMMENT',
      body: 'Looks clean.',
      backend: 'codex',
      hideBranding: true,
      customFooter: 'Internal Security Bot',
    })
    expect(customRendered).not.toContain('pulld.dev')
    expect(customRendered.endsWith('<sub>Internal Security Bot</sub>')).toBe(true)
  })

  it('wires Worker secret or base-pinned .pulld.yaml licenseKey into Plane 1 webhook review publishing', async () => {
    const keys = generatePulldLicenseKeyPair()
    const envSigned = signPulldLicense({
      tier: 'team',
      sub: 'acme-worker',
      hideBranding: true,
      customFooter: 'Reviewed by Acme Bot',
    }, keys.privateKeyPem)
    const repoSigned = signPulldLicense({
      tier: 'pro',
      sub: 'acme-repo',
      hideBranding: true,
    }, keys.privateKeyPem)
    expect(envSigned._tag).toBe('Ok')
    expect(repoSigned._tag).toBe('Ok')
    if (envSigned._tag !== 'Ok' || repoSigned._tag !== 'Ok')
      return

    const runPlane1Publish = async (opts: {
      licenseKey?: string
      trustedPolicyYaml?: string
      licensePublicKeyPem?: string
    }): Promise<string> => {
      const postedComments: string[] = []
      const headSha = 'a'.repeat(40)
      const baseSha = 'b'.repeat(40)
      const appAuth: GitHubAppAuth = {
        appId: 4242,
        token: async () => ok({ token: 'ghs_test_token', expiresAt: '2099-01-01T00:00:00Z', installationId: 1 }),
        identity: async () => ok({ id: 4242, slug: 'pulld-test' }),
        invalidate: () => {},
      }
      const mockFetch: typeof globalThis.fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
        const method = (init?.method ?? 'GET').toUpperCase()
        if (method === 'GET' && url.pathname.endsWith('/pulls/12')) {
          return new Response(JSON.stringify({
            number: 12,
            state: 'open',
            head: { sha: headSha },
            base: { ref: 'main', sha: baseSha },
            labels: [],
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (method === 'GET' && url.pathname.includes('/branches/main/protection'))
          return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404, headers: { 'content-type': 'application/json' } })
        if (method === 'GET' && url.pathname.includes('/rules/branches/main'))
          return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } })
        if (method === 'GET' && url.pathname.includes('/check-runs'))
          return new Response(JSON.stringify({ check_runs: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
        if (method === 'GET' && url.pathname.endsWith('/status'))
          return new Response(JSON.stringify({ statuses: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
        if (method === 'GET' && url.pathname.endsWith('/issues/12/comments'))
          return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } })
        if (method === 'GET' && url.pathname.endsWith('/pulls/12/comments'))
          return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } })
        if (method === 'POST' && url.pathname.endsWith('/issues/12/comments')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { body?: string }
          postedComments.push(parsed.body ?? '')
          return new Response(JSON.stringify({ id: 9001, html_url: 'https://github.com/acme/repo/pull/12#issuecomment-9001' }), { status: 201, headers: { 'content-type': 'application/json' } })
        }
        if (method === 'POST' && url.pathname.endsWith('/pulls/12/reviews')) {
          return new Response(JSON.stringify({ id: 9002, html_url: 'https://github.com/acme/repo/pull/12#pullrequestreview-9002' }), { status: 201, headers: { 'content-type': 'application/json' } })
        }
        if (method === 'POST' && url.pathname.endsWith('/issues/12/labels'))
          return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } })
        if (method === 'POST' && url.pathname.endsWith('/labels'))
          return new Response(JSON.stringify({ name: 'pulld:needs-review' }), { status: 201, headers: { 'content-type': 'application/json' } })
        return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
      }

      const res = await publishWebhookJobOutputs({
        record: {
          jobId: 'job_wh_lic_1',
          ruleFiles: ['AGENTS.md', 'COPY.md'],
          changedFiles: [{ path: 'docs/api.md', previousFilename: 'src/api.ts', additions: 0, deletions: 0, status: 'renamed' }],
          repo: 'acme/repo',
          prNumber: 12,
          headSha,
          baseRef: 'main',
          baseSha,
          ...(opts.trustedPolicyYaml !== undefined ? { trustedPolicyYaml: opts.trustedPolicyYaml } : {}),
          isFork: false,
          allowedOutputs: ['post_review', 'comment'],
        },
        proposals: [{
          type: 'post_review',
          prNumber: 12,
          event: 'COMMENT',
          body: 'Looks good.',
          comments: [],
          findings: [],
        }],
        status: 'succeeded',
        appAuth,
        autoMergePaused: false,
        ...(opts.licenseKey !== undefined ? { licenseKey: opts.licenseKey } : {}),
        ...(opts.licensePublicKeyPem !== undefined ? { licensePublicKeyPem: opts.licensePublicKeyPem } : {}),
        fetch: mockFetch,
      })
      expect(res._tag).toBe('Ok')
      return postedComments.join('\n')
    }

    // 1. Worker secret license suppresses default pulld.dev branding and renders customFooter.
    const withEnvLicense = await runPlane1Publish({
      licenseKey: envSigned.value,
      licensePublicKeyPem: keys.publicKeyPem,
    })
    expect(withEnvLicense).not.toContain('pulld.dev')
    expect(withEnvLicense).toMatch(/<sub>Automated review(?: with \S+)? · Reviewed by Acme Bot<\/sub>/)

    const custom = signPulldLicense({ tier: 'team', sub: 'acme', hideBranding: true, reviewBrand: brand }, keys.privateKeyPem)
    expect(custom._tag).toBe('Ok')
    if (custom._tag === 'Ok') {
      const summary = await runPlane1Publish({ licenseKey: custom.value, licensePublicKeyPem: keys.publicKeyPem })
      expect(summary).toContain('> Acme &amp; Co</a>')
      expect(summary).not.toContain('pulld.dev')
    }

    // 2. Base-pinned .pulld.yaml licenseKey suppresses default branding when Worker secret is unset.
    const withRepoLicense = await runPlane1Publish({
      trustedPolicyYaml: `preset: balanced\nlicenseKey: ${repoSigned.value}\n`,
      licensePublicKeyPem: keys.publicKeyPem,
    })
    expect(withRepoLicense).not.toContain('pulld.dev')

    // 3. Without a valid license, default attribution footer is preserved.
    const withoutLicense = await runPlane1Publish({
      licensePublicKeyPem: keys.publicKeyPem,
    })
    expect(withoutLicense).toContain('> Pulldemon</a>')
  })
})
