import { createPublicKey } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PULLD_LICENSE_PUBLIC_KEY_PEM,
  generatePulldLicenseKeyPair,
  PULLD_LICENSE_PREFIX,
  resolvePulldLicense,
  signPulldLicense,
  verifyPulldLicense,
} from '../src/license.ts'
import { parseDaemonProfile } from '../src/profile.ts'
import { parseRepoPulldConfigYaml } from '../src/repo-policy.ts'
import {
  DEFAULT_ATTRIBUTION_FOOTER,
  formatAttributionFooter,
  renderCanonicalReviewComment,
  renderLegacyReviewComment,
} from '../src/review-format.ts'

describe('offline Ed25519 license verification', () => {
  it('ships a valid Ed25519 default public key and supports envPublicKeyPem overrides', () => {
    const parsedDefaultKey = createPublicKey(DEFAULT_PULLD_LICENSE_PUBLIC_KEY_PEM)
    expect(parsedDefaultKey.asymmetricKeyType).toBe('ed25519')

    const customKeys = generatePulldLicenseKeyPair()
    const signed = signPulldLicense({
      tier: 'pro',
      sub: 'custom-issuer',
      hideBranding: true,
    }, customKeys.privateKeyPem)
    expect(signed._tag).toBe('Ok')
    if (signed._tag !== 'Ok')
      return

    // Verifying against the default key must reach Ed25519 signature verification (never invalid_public_key).
    expect(verifyPulldLicense(signed.value)).toMatchObject({
      _tag: 'Err',
      error: { _tag: 'InvalidLicense', reason: 'invalid_signature' },
    })

    // Passing envPublicKeyPem (PULLD_LICENSE_PUBLIC_KEY) verifies the real signed fixture cleanly.
    expect(resolvePulldLicense({
      envKey: signed.value,
      envPublicKeyPem: customKeys.publicKeyPem,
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
    expect(defaultRendered.endsWith(DEFAULT_ATTRIBUTION_FOOTER)).toBe(true)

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
})
