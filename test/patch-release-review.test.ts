import type { SafeOutputProposal } from '../src/protocol.ts'
import type { RepoPulldConfig } from '../src/repo-policy.ts'
import { describe, expect, it } from 'vitest'
import { evaluatePostReviewGovernance } from '../src/action/router.ts'
import { mapGitHubPullRequestFiles } from '../src/github.ts'
import { evaluateMergeRiskFloor } from '../src/presets/merge-risk.ts'
import { parseRepoPulldConfigYaml } from '../src/repo-policy.ts'

function manifest(name: string) {
  return {
    filename: `packages/${name}/package.json`,
    status: 'modified',
    additions: 1,
    deletions: 1,
    changes: 2,
    patch: `@@ -1,7 +1,7 @@
 {
   "name": "@demo/${name}",
   "type": "module",
-  "version": "8.8.1",
+  "version": "8.8.2",
   "main": "./index.js",
   "private": true
 }`,
  }
}

function policy(extra = ''): RepoPulldConfig {
  const config = parseRepoPulldConfigYaml(`preset: strict\nautoMerge: true\n${extra}`)
  if (config._tag === 'Err')
    throw new Error(config.error.message)
  return config.value
}

type PostReview = Extract<SafeOutputProposal, { type: 'post_review' }>

function review(files: unknown[], repoConfig = policy(), overrides: Partial<PostReview> = {}, untrusted = false) {
  const floor = evaluateMergeRiskFloor(mapGitHubPullRequestFiles(files), repoConfig.policy.mergeRisk, {
    extraProtectedPaths: repoConfig.protectedPaths ?? [],
  })
  return evaluatePostReviewGovernance({
    postReview: { type: 'post_review', prNumber: 42, event: 'COMMENT', comments: [], findings: [], body: '', value: 74, ...overrides },
    floor,
    trustTier: untrusted ? 'untrusted' : 'trusted',
    dismissedFingerprints: new Set(),
    repoConfig,
    ciStatus: 'passed',
  })
}

describe('patch release review', () => {
  const cli = manifest('cli')
  const sdk = manifest('sdk')

  it('asks for a release check without lifting merge or security restrictions', () => {
    const result = review(Array.from({ length: 12 }, (_, index) => manifest(`lib-${index}`)))
    expect(result.riskFlag).toMatchObject({ kind: 'review', reason: expect.stringContaining('8.8.2') })
    expect(result.autoMergeAllowed).toBe(false)
    expect(result.assessment).toMatchObject({ fastEligible: false, needsYou: true })
    expect(result.effectiveFloor).toMatchObject({ hasSensitivePaths: true, risk: { _tag: 'Sensitive' } })
  })

  it.each([
    { ...sdk, patch: undefined },
    { ...sdk, truncated: true },
    { ...sdk, patch: sdk.patch.slice(0, -3) },
    { ...sdk, binary: true },
    { ...sdk, patch: sdk.patch.replace('8.8.2', '8.9.0') },
    { ...sdk, patch: sdk.patch.replaceAll('8.8.', '8.7.') },
    { ...sdk, patch: sdk.patch.replace('"type": "module",', '"dependencies": {') },
    { ...sdk, patch: sdk.patch.replace('"version": "8.8.2"', '"version": "8.8.2", "scripts": {}') },
    { ...sdk, additions: 2 },
    { ...sdk, previous_filename: '.github/workflows/build.yml' },
    { ...sdk, filename: 'packages/sdk/index.ts' },
    manifest('payments'),
  ])('keeps mixed or unverified release files Delicate %#', (file) => {
    expect(review([cli, file]).riskFlag?.kind).toBe('delicate')
  })

  it('preserves explicit policy, trust and size restrictions', () => {
    expect(review([cli, sdk], policy('protectedPaths: ["packages/cli/**"]')).riskFlag?.kind).toBe('delicate')
    expect(review([cli, sdk], policy('sensitivePaths: ["**/package.json"]')).riskFlag?.kind).toBe('delicate')
    expect(review([cli, sdk], policy('sensitivePaths: ["packages/sdk/**"]')).riskFlag?.kind).toBe('delicate')
    expect(review([cli, sdk], policy(), {}, true).riskFlag?.kind).toBe('delicate')
    expect(review(Array.from({ length: 13 }, (_, index) => manifest(`lib-${index}`))).riskFlag?.kind).toBe('delicate')
  })

  it('keeps maintainer decisions and findings visible', () => {
    const files = [cli, sdk]
    const decision = review(files, policy(), {
      classification: {
        risk: { level: 'low', reason: 'Patch only.' },
        architecture: { status: 'preserved', reason: 'No new dependencies.' },
        decisions: { needsHuman: true, question: 'Is this the intended package set?' },
      },
    })
    expect(decision.riskFlag?.kind).toBe('delicate')
    const finding = { summary: 'Missing package', proof: 'The CLI depends on a newer library.', confidence: 96 }
    expect(review(files, policy(), { findings: [{ ...finding, severity: 'medium' }] }).riskFlag?.kind).toBe('delicate')
    expect(review(files, policy(), { findings: [{ ...finding, severity: 'high' }] }).assessment?.verdict).toBe('Blocked')
  })
})
