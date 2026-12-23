import type { PullRequestFile } from '../src/presets/index.ts'
import { describe, expect, it } from 'vitest'
import { classifyDeterministicIntentDelta } from '../src/intent-delta.ts'
import {
  assessPullRequest,
  BUILTIN_REVIEW_POLICIES,
  evaluateMergeRiskFloor,
  isProsePath,
  shouldRunDedicatedSecurityPass,
} from '../src/presets/index.ts'

function changed(path: string, overrides: Partial<PullRequestFile> = {}): PullRequestFile {
  return { path, status: 'modified', additions: 5, deletions: 2, previousFilename: null, ...overrides }
}

describe('which files count as text', () => {
  it.each([
    'README.md',
    'notes.txt',
    'LICENSE',
    'LICENCE',
    'LICENSE.md',
    'LICENSE.txt',
    'license.md',
    'LICENSE-MIT',
    'LICENSE-APACHE-2.0',
    'LICENSE_THIRD_PARTY',
    'LICENSE.MIT',
    'COPYING',
    'COPYING.LESSER',
    'CHANGELOG',
    'CHANGELOG.md',
    'CHANGELOG.rst',
    'CHANGELOG-v1.md',
    'packages/core/LICENSE',
    'packages/core/CHANGELOG.md',
  ])('%s is text', (path) => {
    expect(isProsePath(path)).toBe(true)
  })

  it.each([
    'docs/guide.mdx',
    'app/page.mdx',
    'CHANGELOG.mdx',
    'license.ts',
    'LICENSE.ts',
    'LICENSE.TS',
    'src/license.ts',
    'relay/src/license-checkout.ts',
    'packages/billing/src/license-webhook.ts',
    'license.d.ts',
    'LICENSE.md.js',
    'LICENSE-key.mjs',
    'src/License.vue',
    'license.py',
    'license_server.go',
    'license.zig',
    'copying.rs',
    'changelog.ts',
    'src/changelog.ts',
    'changelog.json',
    'CHANGELOG.json',
    'CHANGELOG.JSON',
    'changelog.config.cjs',
    'CHANGELOG.yml',
    'license.toml',
    'LICENSE.env',
    'LICENSE.html',
  ])('%s is not text, because its extension is code, config or unknown', (path) => {
    expect(isProsePath(path)).toBe(false)
  })

  it.each([
    'bin/license-check',
    'bin/LICENSE-check',
    'bin/LICENSE_server',
    'bin/CHANGELOG-gen',
    'scripts/changelog',
  ])('%s is not text, because it can be a script', (path) => {
    expect(isProsePath(path)).toBe(false)
  })

  it.each([
    'requirements.txt',
    'requirements-dev.txt',
    'dev-requirements.txt',
    'requirements/prod.txt',
    'services/api/requirements/base.txt',
    'pip-constraints.txt',
    'CMakeLists.txt',
    'meson_options.txt',
    'conanfile.txt',
    'libs/core/conanfile.txt',
  ])('%s is not text, because it is build config', (path) => {
    expect(isProsePath(path)).toBe(false)
  })
})

describe('a change to code with a license or changelog name', () => {
  const policy = BUILTIN_REVIEW_POLICIES.balanced

  it.each(['relay/src/license-checkout.ts', 'src/license.ts', 'src/changelog.ts', 'requirements/prod.txt'])('%s gets the rules for code', (path) => {
    const files = [changed(path)]
    const floor = evaluateMergeRiskFloor(files, policy.mergeRisk)
    expect(floor.isProseOnly).toBe(false)
    expect(floor.risk).toEqual({ _tag: 'Reviewable', reason: 'No test changed beside the change.' })
    expect(assessPullRequest({ worth: 4, floor, ciStatus: 'passing', mergeProofEligible: true, isProseOnly: floor.isProseOnly, policy }).verdict).not.toBe('Fast')
    expect(shouldRunDedicatedSecurityPass({ reviewers: ['security'], files, floor, isAutoMergeCandidate: true })._tag).toBe('Run')
  })

  it('counts a rename from code to text as code', () => {
    const files = [changed('LICENSE', { status: 'renamed', previousFilename: 'src/license.ts' })]
    expect(evaluateMergeRiskFloor(files, policy.mergeRisk).isProseOnly).toBe(false)
  })

  it('never reuses the last review after a small push', () => {
    const push = (path: string) => classifyDeterministicIntentDelta({
      incrementalDiff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-const price = 49\n+const price = 0\n`,
      priorVerdictReady: true,
      priorOpenFindingsCount: 0,
      hasHumanApprovalOrAutoMergeLabel: true,
    })._tag
    expect(push('LICENSE')).toBe('ShortCircuitReview')
    expect(push('relay/src/license-checkout.ts')).not.toBe('ShortCircuitReview')
  })

  it('still treats a license or changelog edit as text', () => {
    const floor = evaluateMergeRiskFloor([changed('LICENSE'), changed('CHANGELOG.md')], policy.mergeRisk)
    expect(floor).toMatchObject({ isProseOnly: true, risk: { _tag: 'Contained' } })
  })
})
