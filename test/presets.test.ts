import type { MergeRiskFloorResult, PullRequestAssessmentInput, PullRequestFile } from '../src/presets/index.ts'
import { describe, expect, it } from 'vitest'
import {
  assessPullRequest,
  BUILTIN_REVIEW_POLICIES,
  BUILTIN_SENSITIVE_PATHS,
  detectImplementationDrift,
  evaluateClassifierPolicy,
  evaluateIssueIntake,
  evaluateIssueScore,
  evaluateMergeRiskFloor,
  hasAdvisoryFindingRisk,
  isBlockingFinding,
  isPresetBucket,
  parsePresetSelectionConfig,
  parseReviewPolicyYaml,
  rankIssues,
  rankNeedsYouPullRequests,
  resolvePullRequestValue,
  resolveReviewPolicy,
  sanitizeConfidence,
  sanitizeValue,
  selectEffectiveModelTier,
  shouldRunDedicatedSecurityPass,
  sortReviewFindings,
  valueBand,
  valueToWorth,
  worthToValue,
} from '../src/presets/index.ts'
import { matchesGlob } from '../src/profile.ts'

function prFile(path: string, overrides: Partial<PullRequestFile> = {}): PullRequestFile {
  return { additions: 5, deletions: 2, path, previousFilename: null, status: 'modified', ...overrides }
}

function floor(overrides: Partial<MergeRiskFloorResult> = {}): MergeRiskFloorResult {
  return {
    risk: { _tag: 'Contained' },
    easeFloor: 5,
    hasProtectedPaths: false,
    hasSensitivePaths: false,
    prodFiles: 1,
    prodLines: 20,
    testFiles: 1,
    lockFiles: 0,
    isProseOnly: false,
    reasons: [],
    ...overrides,
  }
}

function assess(overrides: Partial<PullRequestAssessmentInput> = {}) {
  return assessPullRequest({
    worth: 3,
    floor: floor(),
    ciStatus: 'passing',
    hasTargetedTest: true,
    mergeProofEligible: true,
    ...overrides,
  })
}

describe('pulld/presets policy resolution and model tier selection', () => {
  it('resolves all four built-in presets and rejects unknown presets', () => {
    expect(isPresetBucket('strict')).toBe(true)
    expect(isPresetBucket('balanced')).toBe(true)
    expect(isPresetBucket('frugal')).toBe(true)
    expect(isPresetBucket('rapid')).toBe(true)
    expect(isPresetBucket('custom')).toBe(false)

    expect(BUILTIN_REVIEW_POLICIES.strict.reviewers).toEqual(['correctness', 'security', 'regression'])
    expect(BUILTIN_REVIEW_POLICIES.balanced.reviewers).toEqual(['correctness'])
    expect(BUILTIN_REVIEW_POLICIES.frugal.reviewers).toEqual(['correctness'])
    expect(BUILTIN_REVIEW_POLICIES.rapid.reviewers).toEqual(['correctness'])

    for (const preset of ['strict', 'balanced', 'frugal', 'rapid'] as const) {
      const parsed = parseReviewPolicyYaml(`preset: ${preset}\n`)
      expect(parsed._tag).toBe('Ok')
      if (parsed._tag === 'Ok') {
        expect(parsed.value).toEqual(BUILTIN_REVIEW_POLICIES[preset])
      }
    }

    expect(parseReviewPolicyYaml('preset: unknown-preset\n')._tag).toBe('Err')
    expect(parseReviewPolicyYaml('preset: constructor\n')._tag).toBe('Err')
  })

  it('parses legacy v1 .pulld.yaml review keys and top-level ignorePaths/sensitivePaths while keeping built-in sensitive paths immutable', () => {
    const legacyYaml = [
      'preset: balanced',
      'review:',
      '  roles:',
      '    - correctness',
      '    - security',
      '  ignorePaths:',
      '    - "**/dist/**"',
      '    - "**/*.snap"',
      '  mergeRisk:',
      '    sensitivePaths:',
      '      - "**/payments/**"',
      'ignorePaths:',
      '  - "**/generated/**"',
      'sensitivePaths:',
      '  - "**/webhooks/**"',
      'labels:',
      '  ready: bot:ready',
      '  spec: bot:spec',
      '  needsInfo: bot:needs-info',
    ].join('\n')

    const parsed = parseReviewPolicyYaml(legacyYaml)
    expect(parsed._tag).toBe('Ok')
    if (parsed._tag === 'Ok') {
      expect(parsed.value.preset).toBe('balanced')
      expect(parsed.value.reviewers).toEqual(['correctness', 'security'])
      expect(parsed.value.mergeRisk.ignorePaths).toEqual(['**/dist/**', '**/*.snap', '**/generated/**'])
      expect(parsed.value.mergeRisk.sensitivePaths).toContain('**/payments/**')
      expect(parsed.value.mergeRisk.sensitivePaths).toContain('**/webhooks/**')
      for (const builtinPath of BUILTIN_SENSITIVE_PATHS)
        expect(parsed.value.mergeRisk.sensitivePaths).toContain(builtinPath)
      expect(parsed.value.labels).toEqual({
        ready: 'bot:ready',
        spec: 'bot:spec',
        needsInfo: 'bot:needs-info',
      })
    }

    // Explicit reviewers.set overrides legacy review.roles, and reviewers.add appends.
    const precedenceYaml = [
      'preset: frugal',
      'review:',
      '  roles: [perf]',
      'reviewers:',
      '  set: [correctness]',
      '  add: [regression]',
      'policy:',
      '  ignorePaths:',
      '    - "**/*.gen.ts"',
      '  sensitivePaths:',
      '    add:',
      '      - "**/crypto/**"',
    ].join('\n')
    const precedence = parseReviewPolicyYaml(precedenceYaml)
    expect(precedence._tag).toBe('Ok')
    if (precedence._tag === 'Ok') {
      expect(precedence.value.reviewers).toEqual(['correctness', 'regression'])
      expect(precedence.value.mergeRisk.ignorePaths).toEqual(['**/*.gen.ts'])
      expect(precedence.value.mergeRisk.sensitivePaths).toContain('**/crypto/**')
    }

    // Rejects invalid shapes on legacy and new fields.
    expect(parsePresetSelectionConfig({ review: 'invalid' })._tag).toBe('Err')
    expect(parsePresetSelectionConfig({ review: { roles: ['unknown'] } })._tag).toBe('Err')
    expect(parsePresetSelectionConfig({ review: { ignorePaths: [123] } })._tag).toBe('Err')
    expect(parsePresetSelectionConfig({ ignorePaths: 'not-an-array' })._tag).toBe('Err')
    expect(parsePresetSelectionConfig({ sensitivePaths: [42] })._tag).toBe('Err')
    expect(resolveReviewPolicy({ preset: 'balanced', ignorePaths: ['**/dist/**'] })._tag).toBe('Ok')
  })

  it('keeps untrusted reviews on the elevated tier', () => {
    expect(selectEffectiveModelTier(BUILTIN_REVIEW_POLICIES.rapid, { ease: 5, worth: 2, hasProtectedPaths: false, trustTier: 'untrusted' })).toBe('flagship')
  })

  const reasonsFor = (paths: string[], more: { isExternalFork?: boolean, isOutsideAuthor?: boolean, protectedPaths?: string[] } = {}) => {
    const files = paths.map(path => prFile(path))
    const decision = shouldRunDedicatedSecurityPass({
      reviewers: ['security'],
      files,
      floor: evaluateMergeRiskFloor(files, BUILTIN_REVIEW_POLICIES.balanced.mergeRisk, { extraProtectedPaths: more.protectedPaths ?? [] }),
      isAutoMergeCandidate: false,
      ...more,
    })
    return decision._tag === 'Run' ? decision.reasons.join('; ') : ''
  }

  it.each([
    [['src/math.ts']],
    // The rule for public words changes with most features, and no program reads it.
    [['src/math.ts', 'COPY.md']],
    [['src/math.ts', 'website/COPY.md']],
    [['app/pages/tools/schema-validator.vue', 'app/components/schema-validator/Guide.vue', 'src/schema-org.ts']],
  ])('starts no second pass for %j', (paths) => {
    expect(reasonsFor(paths)).toBe('')
  })

  it.each<[string[], Parameters<typeof reasonsFor>[1], RegExp]>([
    [['src/math.ts'], { isExternalFork: true }, /^external fork pull request$/],
    [['src/math.ts'], { isOutsideAuthor: true }, /^author outside the repository$/],
    [['src/math.ts', 'COPY.md'], { isOutsideAuthor: true }, /^author outside the repository$/],
    [['COPY.md', 'AGENTS.md'], {}, /^touches protected paths$/],
    [['COPY.md', '.github/workflows/ci.yml'], {}, /^touches protected paths$/],
    [['src/math.ts', 'COPY.md'], { protectedPaths: ['src/**'] }, /^touches protected paths$/],
    [['src/math.ts', 'COPY.md'], { protectedPaths: ['COPY.md'] }, /^touches protected paths$/],
    [['server/schema.ts'], {}, /security boundary/],
    [['src/db/schema/users.ts'], {}, /security boundary/],
    [['src/schemas/user.ts'], {}, /security boundary/],
    [['src/webhook-verify.ts'], {}, /security boundary/],
  ])('starts a second pass for %j with %j', (paths, more, reasons) => {
    expect(reasonsFor(paths, more)).toMatch(reasons)
  })

  it('selects effective model tier with risk elevation, trivial downgrade, and stage1 behavior', () => {
    const { strict, balanced, frugal, rapid } = BUILTIN_REVIEW_POLICIES

    // High-risk elevation always returns flagship, even on rapid/frugal or when isTrivial is true.
    expect(selectEffectiveModelTier(frugal, { ease: 5, worth: 2, hasProtectedPaths: true, isTrivial: true })).toBe('flagship')
    expect(selectEffectiveModelTier(rapid, { ease: 5, worth: 1, hasProtectedPaths: false, hasSensitivePaths: true, isTrivial: true })).toBe('flagship')
    expect(selectEffectiveModelTier(rapid, { ease: 5, worth: 1, hasProtectedPaths: false, isExternalFork: true, isTrivial: true })).toBe('flagship')
    expect(selectEffectiveModelTier(rapid, { ease: 2, worth: 3, hasProtectedPaths: false })).toBe('flagship')
    expect(selectEffectiveModelTier(rapid, { ease: 5, worth: 5, hasProtectedPaths: false })).toBe('flagship')

    // Trivial diffs (when not elevated) use stage1 tier.
    expect(selectEffectiveModelTier(strict, { ease: 5, worth: 1, hasProtectedPaths: false, isTrivial: true })).toBe('flagship')
    expect(selectEffectiveModelTier(balanced, { ease: 5, worth: 1, hasProtectedPaths: false, isTrivial: true })).toBe('standard')
    expect(selectEffectiveModelTier(frugal, { ease: 5, worth: 1, hasProtectedPaths: false, isTrivial: true })).toBe('fast')
    expect(selectEffectiveModelTier(rapid, { ease: 5, worth: 1, hasProtectedPaths: false, isTrivial: true })).toBe('fast')

    // Explicit stage 1 uses stage1 tier; normal non-trivial uses default tier.
    expect(selectEffectiveModelTier(balanced, { ease: 4, worth: 3, hasProtectedPaths: false, stage: 1 })).toBe('standard')
    expect(selectEffectiveModelTier(balanced, { ease: 4, worth: 3, hasProtectedPaths: false, stage: 2 })).toBe('flagship')
    expect(selectEffectiveModelTier(frugal, { ease: 5, worth: 2, hasProtectedPaths: false })).toBe('standard')
    expect(selectEffectiveModelTier(frugal, { ease: 5, worth: 2, hasProtectedPaths: false, stage: 1 })).toBe('fast')
    // A review by this preset can start a merge, so no preset gives code to the smallest model.
    expect(selectEffectiveModelTier(rapid, { ease: 4, worth: 3, hasProtectedPaths: false })).toBe('standard')
  })
})

describe('pulld/presets merge-risk floor and W · C · E scoring', () => {
  const policy = BUILTIN_REVIEW_POLICIES.balanced.mergeRisk

  it('excludes pure tests and lockfiles while catching protected paths, renames, and test deletions', () => {
    const contained = evaluateMergeRiskFloor([
      prFile('src/app.ts', { additions: 30, deletions: 5 }),
      prFile('test/app.test.ts', { additions: 400, deletions: 10 }),
      prFile('pnpm-lock.yaml', { additions: 900, deletions: 400 }),
    ], policy)
    expect(contained.risk._tag).toBe('Contained')
    expect(contained.prodFiles).toBe(1)
    expect(contained.prodLines).toBe(35)

    const renameProdToTest = evaluateMergeRiskFloor([
      prFile('test/auth.test.ts', { previousFilename: 'src/auth.ts', status: 'renamed' }),
    ], policy)
    expect(renameProdToTest.risk._tag).toBe('Sensitive')

    const renameProtected = evaluateMergeRiskFloor([
      prFile('NOTES.md', { previousFilename: 'CLAUDE.md', status: 'renamed' }),
    ], policy)
    expect(renameProtected.risk._tag).toBe('Sensitive')
    expect(renameProtected.hasProtectedPaths).toBe(true)

    const prose = evaluateMergeRiskFloor([prFile('README.md'), prFile('docs/guide.md')], policy)
    expect(prose.risk._tag).toBe('Contained')
    expect(prose.isProseOnly).toBe(true)

    const deletedTests = evaluateMergeRiskFloor([prFile('test/old.test.ts', { status: 'removed', additions: 0, deletions: 30 })], policy)
    expect(deletedTests.risk._tag).toBe('Reviewable')
  })

  it('applies ignorePaths AFTER protectedPaths and sensitivePaths so generated files do not inflate limits', () => {
    // Generated dist/snap files are excluded from file/line counts via policy.ignorePaths and options.ignorePaths.
    const withIgnored = evaluateMergeRiskFloor(
      [
        prFile('src/app.ts', { additions: 10, deletions: 2 }),
        prFile('test/app.test.ts', { additions: 15, deletions: 0 }),
        prFile('dist/bundle.mjs', { additions: 2500, deletions: 1200 }),
        prFile('test/__snapshots__/app.test.ts.snap', { additions: 800, deletions: 300 }),
      ],
      { ...policy, ignorePaths: ['**/dist/**'] },
      { ignorePaths: ['**/*.snap'] },
    )
    expect(withIgnored.risk._tag).toBe('Contained')
    expect(withIgnored.prodFiles).toBe(1)
    expect(withIgnored.prodLines).toBe(12)
    expect(withIgnored.easeFloor).toBe(5)

    // Protected and sensitive paths are NEVER ignored even when ignorePaths matches them.
    const sensitiveNotIgnored = evaluateMergeRiskFloor(
      [
        prFile('src/auth/session.ts', { additions: 20, deletions: 5 }),
      ],
      { ...policy, ignorePaths: ['**/auth/**', '**/*.ts'] },
    )
    expect(sensitiveNotIgnored.risk._tag).toBe('Sensitive')
    expect(sensitiveNotIgnored.hasSensitivePaths).toBe(true)
    expect(sensitiveNotIgnored.prodFiles).toBe(1)
    expect(sensitiveNotIgnored.prodLines).toBe(25)
    expect(sensitiveNotIgnored.easeFloor).toBe(2)

    const protectedNotIgnored = evaluateMergeRiskFloor(
      [
        prFile('CLAUDE.md', { additions: 10, deletions: 2 }),
      ],
      policy,
      { ignorePaths: ['**/*.md'] },
    )
    expect(protectedNotIgnored.risk._tag).toBe('Sensitive')
    expect(protectedNotIgnored.hasProtectedPaths).toBe(true)
    expect(protectedNotIgnored.prodFiles).toBe(1)

    // Renaming a non-ignored source file into an ignored path is NOT ignored.
    const renameIntoIgnored = evaluateMergeRiskFloor(
      [
        prFile('dist/app.js', { previousFilename: 'src/app.ts', status: 'renamed', additions: 5, deletions: 5 }),
      ],
      { ...policy, ignorePaths: ['**/dist/**'] },
    )
    expect(renameIntoIgnored.risk._tag).toBe('Reviewable')
    expect(renameIntoIgnored.prodFiles).toBe(1)

    // Prose + ignored generated files remains isProseOnly.
    const proseWithIgnored = evaluateMergeRiskFloor(
      [
        prFile('README.md', { additions: 4, deletions: 1 }),
        prFile('dist/index.mjs', { additions: 500, deletions: 100 }),
      ],
      { ...policy, ignorePaths: ['**/dist/**'] },
    )
    expect(proseWithIgnored.risk._tag).toBe('Contained')
    expect(proseWithIgnored.isProseOnly).toBe(true)
    expect(proseWithIgnored.prodFiles).toBe(1)
    expect(proseWithIgnored.prodLines).toBe(5)
  })

  it('parses documented .pulld.yaml with reviewers array and top-level mergeRisk block', () => {
    const parsed = parseReviewPolicyYaml([
      'preset: balanced',
      'reviewers:',
      '  - correctness',
      '  - security',
      'mergeRisk:',
      '  ignorePaths:',
      '    - "**/dist/**"',
      '    - "**/*.snap"',
      '  sensitivePaths:',
      '    - "relay/**"',
      '    - "src/*auth*"',
      '  containedPaths:',
      '    - "src/**"',
    ].join('\n'))
    expect(parsed._tag).toBe('Ok')
    if (parsed._tag === 'Ok') {
      expect(parsed.value.reviewers).toEqual(['correctness', 'security'])
      expect(parsed.value.mergeRisk.ignorePaths).toEqual(['**/dist/**', '**/*.snap'])
      expect(parsed.value.mergeRisk.sensitivePaths).toContain('relay/**')
      expect(parsed.value.mergeRisk.sensitivePaths).toContain('src/*auth*')
      expect(parsed.value.mergeRisk.containedPaths).toEqual(['src/**'])
    }
  })

  it('enforces 20-step Value grid, red-team guardrails, issue routes, drift, and ranking', () => {
    expect(worthToValue(5, 'Reconsider')).toBe(60)
    expect(sanitizeConfidence(Number.NaN)).toBe(0)
    expect(isBlockingFinding({ severity: 'critical', confidence: 75 })).toBe(true)
    expect(hasAdvisoryFindingRisk([{ severity: 'high', confidence: 79 }])).toBe(true)

    expect(assess({ worth: 3 }).face).toBe('Fast · V60')
    expect(assess({ worth: 5 }).verdict).toBe('Delicate')
    expect(assess({ worth: 4, scopeFit: 'WrongPremise' }).face).toBe('Reject · V0')
    expect(assess({ worth: 4, visionFit: 'Misaligned', citedVisionDoc: null }).verdict).toBe('Review')
    expect(assess({ worth: 4, visionFit: 'Misaligned', citedVisionDoc: 'VISION.md' }).verdict).toBe('Reject')
    expect(assess({ isFork: true, worth: 3 }).needsYou).toBe(true)
    expect(assess({ ciStatus: 'pending', requiredChecksPending: true, findings: [{ severity: 'high', confidence: 85 }] }).verdict).toBe('Blocked')

    const sorted = sortReviewFindings([
      { severity: 'low', confidence: 90, path: 'a.ts', line: 1 },
      { severity: 'critical', confidence: 80, path: 'b.ts', line: 2 },
    ])
    expect(sorted[0]?.severity).toBe('critical')

    expect(evaluateIssueIntake({ kind: 'feature', worth: 4, hasSufficientContext: true })._tag).toBe('ProceedToTriage')
    expect(evaluateIssueScore({ kind: 'bug', worth: 4, hasSufficientContext: true, confidence: 85, ease: 4 }).route).toBe('READY_TO_IMPLEMENT')
    expect(detectImplementationDrift({ linkedIssueEase: 4, diffEaseFloor: 2 })._tag).toBe('DemoteToSpec')

    const ranked = rankNeedsYouPullRequests([
      { id: 'rapid', assessment: assess({ worth: 3, floor: floor({ easeFloor: 3 }) }), fleetPriority: 1 },
      { id: 'balanced', assessment: assess({ worth: 3, floor: floor({ easeFloor: 3 }) }), fleetPriority: 4 },
    ])
    expect(ranked.map(x => x.id)).toEqual(['balanced', 'rapid'])
    expect(rankIssues([
      { id: 'b', fleetPriority: 4, score: evaluateIssueScore({ kind: 'chore', worth: 0, hasSufficientContext: true, confidence: 90, ease: 4 }) },
      { id: 'a', fleetPriority: 2, score: evaluateIssueScore({ kind: 'bug', worth: 4, hasSufficientContext: true, confidence: 90, ease: 4 }) },
    ]).map(x => x.id)).toEqual(['a', 'b'])
  })

  it('fixes review edge cases: rapid respects Reviewable floor, test deletion fails requireTestChange, repoHasNoCi reaches Review, strict config parsing, and matchesGlob', () => {
    // Rapid must never Fast-merge a Reviewable floor (e.g. removed file or outside containedPaths).
    const rapidReviewable = assess({
      policy: BUILTIN_REVIEW_POLICIES.rapid,
      floor: floor({ risk: { _tag: 'Reviewable', reason: 'File removed' }, easeFloor: 3 }),
    })
    expect(rapidReviewable.verdict).toBe('Review')
    expect(rapidReviewable.fastEligible).toBe(false)

    // Deleting a test alongside prod edits must NOT satisfy requireTestChange.
    const prodPlusRemovedTest = evaluateMergeRiskFloor([
      prFile('src/app.ts', { additions: 5, deletions: 1 }),
      prFile('test/app.test.ts', { status: 'removed', additions: 0, deletions: 20 }),
    ], policy)
    expect(prodPlusRemovedTest.risk._tag).toBe('Reviewable')

    // docs/*.ts config files are not pure prose.
    expect(evaluateMergeRiskFloor([prFile('docs/nuxt.config.ts')], policy).isProseOnly).toBe(false)

    // repoHasNoCi routes cleanly to Review instead of dead-coding into Unproven.
    const noCi = assess({ ciStatus: 'missing', repoHasNoCi: true, hasTargetedTest: true })
    expect(noCi.verdict).toBe('Review')
    expect(noCi.needsYou).toBe(true)

    // Config validation rejects string booleans, invalid minEase, and prototype keys.
    expect(parseReviewPolicyYaml('preset: balanced\npolicy:\n  fastMerge:\n    allowSanityProof: "false"\n')._tag).toBe('Err')
    expect(parseReviewPolicyYaml('preset: balanced\npolicy:\n  fastMerge:\n    minEase: 0\n')._tag).toBe('Err')
    expect(parseReviewPolicyYaml('preset: constructor\n')._tag).toBe('Err')

    // Directory-level sensitive patterns work (src/auth/session.ts, docker-compose.yaml).
    expect(evaluateMergeRiskFloor([prFile('src/auth/session.ts')], policy).risk._tag).toBe('Sensitive')
    expect(evaluateMergeRiskFloor([prFile('docker-compose.prod.yaml')], policy).risk._tag).toBe('Sensitive')

    // Direct matchesGlob contract checks.
    expect(matchesGlob('src/auth/session.ts', '**/auth/**')).toBe(true)
    expect(matchesGlob('auth/session.ts', '**/auth/**')).toBe(true)
    expect(matchesGlob('a/b/c.ts', 'a/**')).toBe(true)
    expect(matchesGlob('a/b/c.ts', 'b/**')).toBe(false)
    expect(matchesGlob('a/b/c.ts', 'a/b/**')).toBe(true)
    expect(matchesGlob('file.ts', '**/*.ts')).toBe(true)
    expect(matchesGlob('src/a1.ts', 'src/a?.ts')).toBe(true)
    expect(matchesGlob('src/a12.ts', 'src/a?.ts')).toBe(false)
    expect(matchesGlob('src/a+b.ts', 'src/a+b.ts')).toBe(true)
    expect(matchesGlob('src/indexXts', 'src/index.ts')).toBe(false)

    // Parity guards: lockfile removal, containedPaths rename source, non-prose .txt, critical 60..74 advisory.
    expect(evaluateMergeRiskFloor([prFile('pnpm-lock.yaml', { status: 'removed', additions: 0, deletions: 100 })], policy).risk._tag).toBe('Reviewable')
    const renamedTestOutside = evaluateMergeRiskFloor(
      [prFile('src/a.test.ts', { previousFilename: 'scripts/a.test.ts', status: 'renamed' })],
      { ...policy, containedPaths: ['src/**'] },
    )
    expect(renamedTestOutside.risk).toEqual({
      _tag: 'Reviewable',
      reason: '`scripts/a.test.ts` is outside the paths this repository lets auto-merge cover.',
    })
    expect(evaluateMergeRiskFloor([prFile('requirements.txt')], policy).isProseOnly).toBe(false)
    expect(evaluateMergeRiskFloor([prFile('CMakeLists.txt')], policy).isProseOnly).toBe(false)
    expect(hasAdvisoryFindingRisk([{ severity: 'critical', confidence: 70 }])).toBe(true)
    expect(worthToValue(3)).toBe(60)
  })

  it('resolves continuous 0..100 PR value with guardrails and decouples high value from Delicate while preserving legacy worth behavior', () => {
    // sanitizeValue & valueToWorth & valueBand boundary table
    expect(sanitizeValue(Number.NaN)).toBe(0)
    expect(sanitizeValue(Number.POSITIVE_INFINITY)).toBe(0)
    expect(sanitizeValue(-12)).toBe(0)
    expect(sanitizeValue(142)).toBe(100)
    expect(sanitizeValue(83.6)).toBe(84)

    expect(valueToWorth(0)).toBe(0)
    expect(valueToWorth(1)).toBe(1)
    expect(valueToWorth(29)).toBe(1)
    expect(valueToWorth(30)).toBe(2)
    expect(valueToWorth(49)).toBe(2)
    expect(valueToWorth(50)).toBe(3)
    expect(valueToWorth(69)).toBe(3)
    expect(valueToWorth(70)).toBe(4)
    expect(valueToWorth(89)).toBe(4)
    expect(valueToWorth(90)).toBe(5)
    expect(valueToWorth(100)).toBe(5)

    expect(valueBand(0)).toBe('reject')
    expect(valueBand(25)).toBe('low')
    expect(valueBand(39)).toBe('low')
    expect(valueBand(40)).toBe('mixed')
    expect(valueBand(69)).toBe('mixed')
    expect(valueBand(70)).toBe('solid')
    expect(valueBand(89)).toBe('solid')
    expect(valueBand(90)).toBe('exceptional')
    expect(valueBand(100)).toBe('exceptional')

    // Weighted valueSignals derivation: 0.45*impact + 0.35*craft + 0.20*proof
    const fromSignals = resolvePullRequestValue({
      valueSignals: { impact: 88, craft: 82, proof: 80 },
    })
    expect(fromSignals).toEqual({
      value: 84,
      rawValue: 84,
      band: 'solid',
      adjustments: [],
    })

    // Hard rejects -> 0
    expect(resolvePullRequestValue({ value: 88, visionFit: 'Misaligned' }).value).toBe(0)
    expect(resolvePullRequestValue({ value: 88, scopeFit: 'WrongPremise' }).value).toBe(0)
    expect(resolvePullRequestValue({ value: 88, worth: 0 }).value).toBe(0)
    expect(resolvePullRequestValue({ value: 0 }).value).toBe(0)
    expect(resolvePullRequestValue({ valueSignals: { impact: 0, craft: 0, proof: 0 } }).value).toBe(0)

    // Deterministic caps on continuous path
    expect(resolvePullRequestValue({ value: 92, visionFit: 'Reconsider' })).toMatchObject({
      value: 60,
      rawValue: 92,
      band: 'mixed',
      adjustments: ['vision Reconsider'],
    })
    expect(resolvePullRequestValue({ value: 92, scopeFit: 'ScopeCreep' })).toMatchObject({
      value: 68,
      rawValue: 92,
      band: 'mixed',
      adjustments: ['scope creep'],
    })
    expect(resolvePullRequestValue({ value: 92, blockingFindings: 1 })).toMatchObject({
      value: 69,
      rawValue: 92,
      adjustments: ['1 blocking finding'],
    })
    expect(resolvePullRequestValue({ value: 92, blockingFindings: 2 })).toMatchObject({
      value: 59,
      rawValue: 92,
      adjustments: ['2 blocking findings'],
    })
    expect(resolvePullRequestValue({ value: 92, blockingFindings: 10 }).value).toBe(25)
    expect(resolvePullRequestValue({ value: 92, advisoryRisk: true })).toMatchObject({
      value: 84,
      rawValue: 92,
      band: 'solid',
      adjustments: ['advisory finding risk'],
    })
    expect(resolvePullRequestValue({ value: 92, isProseOnly: true })).toMatchObject({
      value: 85,
      rawValue: 92,
      band: 'solid',
      adjustments: ['prose-only diff'],
    })
    // Good docs at V78 are NOT crushed to V40 on continuous path
    expect(resolvePullRequestValue({ value: 78, isProseOnly: true })).toEqual({
      value: 78,
      rawValue: 78,
      band: 'solid',
      adjustments: [],
    })
    // Legacy worth-only path preserves V80 with blocking findings and V40 prose cap
    expect(resolvePullRequestValue({ worth: 4, blockingFindings: 2 }).value).toBe(80)
    expect(resolvePullRequestValue({ worth: 4, isProseOnly: true }).value).toBe(40)

    // Decoupled assessPullRequest: continuous V94 on Contained PR is Fast (NOT Delicate)
    const highValueContained = assess({ value: 94, valueSignals: { impact: 96, craft: 92, proof: 94 } })
    expect(highValueContained.verdict).toBe('Fast')
    expect(highValueContained.face).toBe('Fast · V94')
    expect(highValueContained.fastEligible).toBe(true)
    expect(highValueContained.worth).toBe(5)

    // Legacy worth: 5 remains Delicate for 100% backwards compatibility
    const legacyWorth5 = assess({ worth: 5 })
    expect(legacyWorth5.verdict).toBe('Delicate')
    expect(legacyWorth5.face).toBe('Delicate · V100')
    expect(legacyWorth5.fastEligible).toBe(false)

    // Continuous low value < 30 with low ease -> Reject; < 35 blocks Fast
    expect(assess({ value: 25, floor: floor({ easeFloor: 2 }) }).verdict).toBe('Reject')
    const lowValueHighEase = assess({ value: 32 })
    expect(lowValueHighEase.verdict).toBe('Review')
    expect(lowValueHighEase.fastEligible).toBe(false)

    // Continuous prose-only PR caps at V85 and stays Fast
    const proseHigh = assess({ value: 92, isProseOnly: true })
    expect(proseHigh.verdict).toBe('Fast')
    expect(proseHigh.value).toBe(85)
    expect(proseHigh.valueAdjustments).toEqual(['prose-only diff'])

    // Misaligned without citedVisionDoc downgrades to Reconsider (cap <= 60) even on continuous path
    const unverifiedMisaligned = assess({ value: 91, visionFit: 'Misaligned', citedVisionDoc: null })
    expect(unverifiedMisaligned.verdict).toBe('Review')
    expect(unverifiedMisaligned.value).toBe(60)
    const verifiedMisaligned = assess({ value: 91, visionFit: 'Misaligned', citedVisionDoc: 'VISION.md' })
    expect(verifiedMisaligned.verdict).toBe('Reject')
    expect(verifiedMisaligned.value).toBe(0)
  })
})

describe('pulld/presets 4-axis classifier monotonicity and relaxation guards', () => {
  const policy = BUILTIN_REVIEW_POLICIES.balanced.mergeRisk

  it('never downgrades Sensitive paths, protected paths, conflicts, or binary diffs below Sensitive', () => {
    const sensitiveCases = [
      prFile('db/migrations/001_init.sql'),
      prFile('src/auth/session.ts'),
      prFile('layers/admin/users.ts'),
      prFile('package.json'),
    ]

    for (const file of sensitiveCases) {
      const sensitiveFloor = evaluateMergeRiskFloor([file], policy)
      expect(sensitiveFloor.risk._tag).toBe('Sensitive')
      expect(sensitiveFloor.hasSensitivePaths).toBe(true)

      for (const classification of [
        { risk: { level: 'medium' as const, reason: 'Moderate blast radius.' }, architecture: { status: 'preserved' as const, reason: 'Clean.' }, decisions: { needsHuman: false } },
        { risk: { level: 'low' as const, reason: 'Small change.' }, architecture: { status: 'concern' as const, reason: 'Minor coupling.' }, decisions: { needsHuman: false } },
        { risk: { level: 'low' as const, reason: 'Small change.' }, architecture: { status: 'preserved' as const, reason: 'Clean.' }, decisions: { needsHuman: true, question: 'Confirm migration?' } },
        { risk: { level: 'low' as const, reason: 'Small change.' }, architecture: { status: 'preserved' as const, reason: 'Clean.' }, decisions: { needsHuman: false } },
      ]) {
        const observed = evaluateClassifierPolicy({ floor: sensitiveFloor, classification, mode: 'observe', mergeRiskPolicy: policy })
        expect(observed.shadowRisk._tag).toBe('Sensitive')
        expect(observed.effectiveRisk._tag).toBe('Sensitive')
        expect(observed.wouldChangeGate).toBe(false)

        const enforced = evaluateClassifierPolicy({ floor: sensitiveFloor, classification, mode: 'enforce', mergeRiskPolicy: policy })
        expect(enforced.shadowRisk._tag).toBe('Sensitive')
        expect(enforced.effectiveRisk._tag).toBe('Sensitive')
        expect(enforced.wouldChangeGate).toBe(false)
      }
    }

    const containedFloor = evaluateMergeRiskFloor([
      prFile('src/util.ts', { additions: 5, deletions: 2 }),
      prFile('test/util.test.ts', { additions: 10, deletions: 0 }),
    ], policy)
    const lowClean = {
      risk: { level: 'low' as const, reason: 'Isolated helper.' },
      architecture: { status: 'preserved' as const, reason: 'Clean.' },
      decisions: { needsHuman: false },
    }
    const conflictDecision = evaluateClassifierPolicy({
      floor: containedFloor,
      classification: lowClean,
      mode: 'enforce',
      hasMergeConflicts: true,
      mergeRiskPolicy: policy,
    })
    expect(conflictDecision.effectiveRisk._tag).toBe('Sensitive')

    const binaryDecision = evaluateClassifierPolicy({
      floor: containedFloor,
      classification: lowClean,
      mode: 'enforce',
      hasBinaryFiles: true,
      mergeRiskPolicy: policy,
    })
    expect(binaryDecision.effectiveRisk._tag).toBe('Sensitive')
  })

  it('gates Reviewable -> Contained relaxation on findings, 2x size cap, unverified assumptions, and soft-floor reasons', () => {
    const lowClean = {
      risk: { level: 'low' as const, reason: 'Isolated UI update.' },
      architecture: { status: 'preserved' as const, reason: 'Invariants preserved.' },
      decisions: { needsHuman: false, hasUnverifiedAssumptions: false },
    }

    // Soft-floor 1: missing test change relaxes to Contained when clean with 0 findings.
    const missingTestFloor = evaluateMergeRiskFloor([prFile('src/ui.ts', { additions: 8, deletions: 2 })], policy)
    expect(missingTestFloor.risk._tag).toBe('Reviewable')
    expect(evaluateClassifierPolicy({
      floor: missingTestFloor,
      classification: lowClean,
      mode: 'enforce',
      findings: [],
      mergeRiskPolicy: policy,
    }).effectiveRisk._tag).toBe('Contained')

    // Soft-floor 2: modest size overshoot within 2x (14 files <= 24, 98 lines <= 600) relaxes to Contained.
    const modestFiles = [
      ...Array.from({ length: 14 }, (_, i) => prFile(`src/ui/item-${i}.ts`, { additions: 5, deletions: 2 })),
      prFile('test/ui.test.ts', { additions: 10, deletions: 0 }),
    ]
    const modestFloor = evaluateMergeRiskFloor(modestFiles, policy)
    expect(modestFloor.risk._tag).toBe('Reviewable')
    expect(evaluateClassifierPolicy({
      floor: modestFloor,
      classification: lowClean,
      mode: 'enforce',
      findings: [],
      mergeRiskPolicy: policy,
    }).effectiveRisk._tag).toBe('Contained')

    // Blocked by blockingCount > 0 (explicit or via findings).
    expect(evaluateClassifierPolicy({
      floor: missingTestFloor,
      classification: lowClean,
      mode: 'enforce',
      blockingCount: 1,
      mergeRiskPolicy: policy,
    }).effectiveRisk._tag).toBe('Reviewable')

    expect(evaluateClassifierPolicy({
      floor: missingTestFloor,
      classification: lowClean,
      mode: 'enforce',
      findings: [{ severity: 'high', confidence: 85 }],
      mergeRiskPolicy: policy,
    }).effectiveRisk._tag).toBe('Reviewable')

    // Blocked by advisory finding risk (high @ 70%, or 2x medium @ 85%).
    expect(evaluateClassifierPolicy({
      floor: missingTestFloor,
      classification: lowClean,
      mode: 'enforce',
      findings: [{ severity: 'high', confidence: 70 }],
      mergeRiskPolicy: policy,
    }).effectiveRisk._tag).toBe('Reviewable')

    expect(evaluateClassifierPolicy({
      floor: missingTestFloor,
      classification: lowClean,
      mode: 'enforce',
      findings: [
        { severity: 'medium', confidence: 85 },
        { severity: 'medium', confidence: 82 },
      ],
      mergeRiskPolicy: policy,
    }).effectiveRisk._tag).toBe('Reviewable')

    // Blocked by > 2x file ceiling (25 > 12 * 2) and > 2x line ceiling (601 > 300 * 2).
    const tooManyFilesFloor = evaluateMergeRiskFloor(
      Array.from({ length: 25 }, (_, i) => prFile(`src/ui/f-${i}.ts`, { additions: 2, deletions: 0 })),
      policy,
    )
    expect(evaluateClassifierPolicy({
      floor: tooManyFilesFloor,
      classification: lowClean,
      mode: 'enforce',
      mergeRiskPolicy: policy,
    }).effectiveRisk._tag).toBe('Reviewable')

    const tooManyLinesFloor = evaluateMergeRiskFloor(
      [prFile('src/big.ts', { additions: 601, deletions: 0 }), prFile('test/big.test.ts', { additions: 10, deletions: 0 })],
      policy,
    )
    expect(evaluateClassifierPolicy({
      floor: tooManyLinesFloor,
      classification: lowClean,
      mode: 'enforce',
      mergeRiskPolicy: policy,
    }).effectiveRisk._tag).toBe('Reviewable')

    // Synthetic floor without hardFloorReasons still enforces explicit maximumChangedLines * 2 ceiling.
    expect(evaluateClassifierPolicy({
      floor: floor({ risk: { _tag: 'Reviewable', reason: 'Large diff' }, easeFloor: 3, prodFiles: 2, prodLines: 601 }),
      classification: lowClean,
      mode: 'enforce',
      maximumChangedFiles: 12,
      maximumChangedLines: 300,
    }).effectiveRisk._tag).toBe('Reviewable')

    // Blocked by decisions.hasUnverifiedAssumptions === true (and escalates Contained -> Reviewable).
    const unverifiedClassification = {
      ...lowClean,
      decisions: { needsHuman: false, hasUnverifiedAssumptions: true },
    }
    expect(evaluateClassifierPolicy({
      floor: missingTestFloor,
      classification: unverifiedClassification,
      mode: 'enforce',
      mergeRiskPolicy: policy,
    }).effectiveRisk._tag).toBe('Reviewable')

    expect(evaluateClassifierPolicy({
      floor: floor(),
      classification: unverifiedClassification,
      mode: 'enforce',
      mergeRiskPolicy: policy,
    }).effectiveRisk._tag).toBe('Reviewable')

    // Blocked for non-soft structural Reviewable reasons (test deletion, removed prod file, outside containedPaths).
    const deletedTestsFloor = evaluateMergeRiskFloor([
      prFile('src/ui.ts', { additions: 2, deletions: 0 }),
      prFile('test/old.test.ts', { status: 'removed', additions: 0, deletions: 25 }),
    ], policy)
    expect(evaluateClassifierPolicy({
      floor: deletedTestsFloor,
      classification: lowClean,
      mode: 'enforce',
      mergeRiskPolicy: policy,
    }).effectiveRisk._tag).toBe('Reviewable')

    const outsideContainedFloor = evaluateMergeRiskFloor(
      [prFile('scripts/tool.ts', { additions: 5, deletions: 1 })],
      { ...policy, containedPaths: ['src/**'] },
    )
    expect(evaluateClassifierPolicy({
      floor: outsideContainedFloor,
      classification: lowClean,
      mode: 'enforce',
      mergeRiskPolicy: policy,
    }).effectiveRisk._tag).toBe('Reviewable')

    // Modified lockfile alongside a Reviewable change (no tests) cannot relax to Contained, even if ignorePaths matches the lockfile.
    const lockfilePlusProdFloor = evaluateMergeRiskFloor([
      prFile('src/ui.ts', { additions: 4, deletions: 1 }),
      prFile('pnpm-lock.yaml', { additions: 20, deletions: 10 }),
    ], { ...policy, ignorePaths: ['**/*.yaml'] })
    expect(lockfilePlusProdFloor.risk._tag).toBe('Reviewable')
    expect(lockfilePlusProdFloor.hasLockfiles).toBe(true)
    expect(evaluateClassifierPolicy({
      floor: lockfilePlusProdFloor,
      classification: lowClean,
      mode: 'enforce',
      mergeRiskPolicy: policy,
    }).effectiveRisk._tag).toBe('Reviewable')

    // Unknown binary status blocks Reviewable -> Contained relaxation.
    expect(evaluateClassifierPolicy({
      floor: missingTestFloor,
      classification: lowClean,
      mode: 'enforce',
      binaryStatusUnknown: true,
      mergeRiskPolicy: policy,
    }).effectiveRisk._tag).toBe('Reviewable')
  })
})
