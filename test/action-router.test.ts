import type { ActionWebSocket } from '../src/action.ts'
import type { SafeOutputProposal } from '../src/protocol.ts'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { formatActionSummaryMarkdown, runAction } from '../src/action.ts'
import {
  capWorthForNonProductionFloor,
  computeHeadCiStatus,
  DEFAULT_AUTO_MERGE_LABEL,
  evaluateAutoRepairHandoff,
  evaluatePostReviewGovernance,
  extractEventMetadata,
  hasBlockingReviewOutcome,
  routeCheckRunEvent,
  ZERO_TOUCH_EVENTS,
} from '../src/action/router.ts'
import { evaluateMergeRiskFloor } from '../src/presets/merge-risk.ts'
import { BUILTIN_REVIEW_POLICIES } from '../src/presets/policy.ts'
import { defaultRepoPulldConfig, resolveZeroTouchDefaults } from '../src/repo-policy.ts'
import { ok } from '../src/types.ts'
import { resultOf } from './fixtures/comment-result.ts'

class MockActionSocket implements ActionWebSocket {
  readyState = 1
  sent: string[] = []
  private listeners = new Map<string, Array<(event: unknown) => void>>()

  constructor(public readonly url: string) {}

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    this.readyState = 3
    this.emit('close', {})
  }

  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  open(): void {
    this.emit('open', {})
  }

  receive(frame: unknown): void {
    this.emit('message', { data: JSON.stringify(frame) })
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? [])
      listener(event)
  }
}

it('requires a known mismatch before calling a restricted review a fork', () => {
  const repository = { full_name: 'owner/repo', id: 100 }
  const unknown = extractEventMetadata({ repository, pull_request: { number: 1, head: { repo: null } } })
  expect(unknown.isFork).toBeUndefined()
  expect(unknown.requiresUntrustedTier).toBe(true)
  const different = extractEventMetadata({ repository, pull_request: { number: 1, head: { repo: { id: 101 } } } })
  expect(different.isFork).toBe(true)
  expect(different.requiresUntrustedTier).toBe(true)
})

describe('check_run.rerequested routing', () => {
  it('routes rerequested pulld check runs and ignores non-pulld or non-rerequested events', () => {
    expect(ZERO_TOUCH_EVENTS.has('check_run')).toBe(true)

    const matched = routeCheckRunEvent({
      action: 'rerequested',
      check_run: {
        name: 'pulld / review',
        head_sha: '1111111222222233333334444444555555566666',
        pull_requests: [{ number: 42 }],
      },
    })
    expect(matched).toEqual({
      _tag: 'Review',
      checkRunName: 'pulld / review',
      prNumber: 42,
      headSha: '1111111222222233333334444444555555566666',
    })

    const noPrInPayload = routeCheckRunEvent({
      action: 'rerequested',
      check_run: {
        name: 'Pulld Review',
        head_sha: 'abcdef1234567890abcdef1234567890abcdef12',
        pull_requests: [],
      },
    })
    expect(noPrInPayload).toEqual({
      _tag: 'Review',
      checkRunName: 'Pulld Review',
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
    })

    expect(routeCheckRunEvent({
      action: 'rerequested',
      check_run: { name: 'CI / unit-tests', head_sha: 'abcdef1234567890abcdef1234567890abcdef12' },
    })._tag).toBe('Ignore')

    expect(routeCheckRunEvent({
      action: 'completed',
      check_run: { name: 'pulld / review', head_sha: 'abcdef1234567890abcdef1234567890abcdef12' },
    })._tag).toBe('Ignore')

    const meta = extractEventMetadata({
      action: 'rerequested',
      repository: { full_name: 'harlan-zw/pulld', id: 100 },
      check_run: {
        name: 'pulld / review',
        head_sha: 'abcdef1234567890abcdef1234567890abcdef12',
        pull_requests: [{
          number: 77,
          base: { ref: 'main' },
          head: { repo: { id: 100 } },
        }],
      },
    })
    expect(meta).toMatchObject({
      prNumber: 77,
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      baseRef: 'main',
    })
    expect(meta.isFork).toBeUndefined()

    const defaults = resolveZeroTouchDefaults({
      eventName: 'check_run',
      eventAction: 'rerequested',
      config: defaultRepoPulldConfig(),
    })
    expect(defaults?.trigger).toBe('pr_review')
    expect(resolveZeroTouchDefaults({
      eventName: 'check_run',
      eventAction: 'completed',
      config: defaultRepoPulldConfig(),
    })).toBeNull()
  })

  it('resolves open PR by check_run.head_sha and forces a fresh review even when head was already reviewed', async () => {
    const headSha = 'abcdef1234567890abcdef1234567890abcdef12'
    let submittedJob: Record<string, unknown> | null = null

    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
      if (method === 'GET' && url.includes(`/commits/${headSha}/pulls`)) {
        return new Response(JSON.stringify([
          {
            number: 88,
            state: 'open',
            body: 'Fixes #81',
            head: { sha: headSha, repo: { full_name: 'harlan-zw/pulld' } },
            base: { ref: 'main' },
            labels: [],
          },
        ]), { status: 200 })
      }
      if (method === 'GET' && url.endsWith('/issues/81'))
        return Response.json({ number: 81, title: 'Original report', state: 'open' })
      if (method === 'GET' && url.includes('/pulls/88/files'))
        return new Response(JSON.stringify([{ filename: 'src/util.ts', status: 'modified', additions: 4, deletions: 1 }]), { status: 200 })
      if (method === 'GET' && url.includes('/issues/88/comments')) {
        return new Response(JSON.stringify([
          {
            id: 1,
            user: { login: 'github-actions[bot]' },
            body: `<!-- pulld:overview:pr-88 -->\n<!-- pulld:reviewed-sha:${headSha} -->\n🟢 **Ready**`,
          },
        ]), { status: 200 })
      }
      if (method === 'GET' && url.includes('/pulls/88/comments'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'PATCH' && url.includes('/issues/comments/1'))
        return new Response(JSON.stringify({ id: 1, html_url: 'https://github.com/harlan-zw/pulld/pull/88#issuecomment-1' }), { status: 200 })
      if (method === 'POST' && url.endsWith('/graphql'))
        return new Response(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }), { status: 200 })
      if (method === 'POST' && url.endsWith('/v1/jobs')) {
        submittedJob = body
        return new Response(JSON.stringify({ id: String(body.id ?? 'job-rereq') }), { status: 201 })
      }
      return new Response('{}', { status: 404 })
    }) as unknown as typeof globalThis.fetch

    const res = await runAction({
      relayUrl: 'https://relay.pulld.dev',
      repository: 'harlan-zw/pulld',
      headSha,
      eventName: 'check_run',
      eventPayload: {
        action: 'rerequested',
        check_run: {
          name: 'pulld / review',
          head_sha: headSha,
          pull_requests: [],
        },
      },
      skipSnapshot: true,
      githubToken: 'ghs_test_token',
      relayToken: 'static-client-token',
      fetch: fetchFn,
      onLog: () => {},
      createWebSocket: (url) => {
        const sock = new MockActionSocket(url)
        queueMicrotask(() => {
          sock.open()
          const jobId = new URL(url).searchParams.get('jobId') ?? 'job-rereq'
          sock.receive({
            _tag: 'RelayEvent',
            event: {
              seq: 1,
              ts: 1,
              jobId,
              type: 'job.proposal',
              round: 1,
              proposal: { type: 'post_review', prNumber: 88, event: 'COMMENT', body: '', comments: [], findings: [], worth: 3 },
            },
          })
          sock.receive({ _tag: 'RelayEvent', event: { seq: 2, ts: 2, jobId, type: 'job.completed', status: 'succeeded' } })
        })
        return sock
      },
    })

    expect(res._tag).toBe('Ok')
    if (res._tag === 'Ok')
      expect(res.value.status).toBe('succeeded')
    expect(submittedJob).toMatchObject({
      trigger: 'pr_review',
      repo: { prNumber: 88 },
      metadata: { prContext: { relatedWork: [{ number: 81, kind: 'issue', state: 'open' }] } },
    })

    // Non-pulld check run exits neutrally with zero job submission
    const ignoredRes = await runAction({
      relayUrl: 'https://relay.pulld.dev',
      repository: 'harlan-zw/pulld',
      headSha,
      eventName: 'check_run',
      eventPayload: {
        action: 'rerequested',
        check_run: { name: 'Check / test', head_sha: headSha, pull_requests: [{ number: 88 }] },
      },
      skipSnapshot: true,
      relayToken: 'static-client-token',
      fetch: fetchFn,
      onLog: () => {},
    })
    expect(ignoredRes._tag).toBe('Ok')
    if (ignoredRes._tag === 'Ok') {
      expect(ignoredRes.value.status).toBe('neutral')
      expect(ignoredRes.value.neutralReason).toBe('no_op')
    }
  })
})

describe('real CI status and pulld:auto-merge governance', () => {
  const containedFloor = evaluateMergeRiskFloor([
    { path: 'src/util.ts', status: 'modified', additions: 8, deletions: 2, previousFilename: null },
    { path: 'test/util.test.ts', status: 'modified', additions: 12, deletions: 0, previousFilename: null },
  ], BUILTIN_REVIEW_POLICIES.balanced.mergeRisk)

  const sensitiveFloor = evaluateMergeRiskFloor([
    { path: 'src/auth/session.ts', status: 'modified', additions: 6, deletions: 1, previousFilename: null },
    { path: 'test/session.test.ts', status: 'modified', additions: 8, deletions: 0, previousFilename: null },
  ], BUILTIN_REVIEW_POLICIES.balanced.mergeRisk)

  const protectedFloor = evaluateMergeRiskFloor([
    { path: '.github/workflows/ci.yml', status: 'modified', additions: 4, deletions: 1, previousFilename: null },
  ], BUILTIN_REVIEW_POLICIES.balanced.mergeRisk)

  const cleanReview: Extract<SafeOutputProposal, { type: 'post_review' }> = {
    type: 'post_review',
    prNumber: 42,
    event: 'COMMENT',
    body: '',
    comments: [],
    findings: [],
    worth: 3,
    visionFit: 'Aligned',
    scopeFit: 'Focused',
  }

  it('computes real head CI status while ignoring Pulld check runs', () => {
    const requiredContexts = { _tag: 'Known' as const, contexts: [] }
    expect(computeHeadCiStatus({
      checkRuns: [
        { name: 'pulld / review', status: 'in_progress', conclusion: null },
        { name: 'Check / test', status: 'completed', conclusion: 'success' },
      ],
      requiredContexts,
    })).toBe('passed')

    expect(computeHeadCiStatus({
      checkRuns: [
        { name: 'pulld / review', status: 'completed', conclusion: 'failure' },
        { name: 'Check / test', status: 'completed', conclusion: 'success' },
      ],
      requiredContexts,
    })).toBe('passed')

    expect(computeHeadCiStatus({
      checkRuns: [
        { name: 'Check / test', status: 'completed', conclusion: 'failure' },
        { name: 'Check / lint', status: 'completed', conclusion: 'success' },
      ],
      requiredContexts,
    })).toBe('failed')

    expect(computeHeadCiStatus({
      checkRuns: [{ name: 'Check / test', status: 'in_progress', conclusion: null }],
      requiredContexts,
    })).toBe('pending')

    expect(computeHeadCiStatus({
      checkRuns: [{ name: 'pulld / review', status: 'completed', conclusion: 'success' }],
      requiredContexts,
    })).toBe('pending')

    expect(computeHeadCiStatus({
      checkRuns: [{ name: 'Check / test', status: 'completed', conclusion: 'success' }],
      commitStatuses: [{ context: 'vercel', state: 'failure' }],
      requiredContexts,
    })).toBe('failed')
  })

  it('reads missing CI as pending, never passed', () => {
    const required = { _tag: 'Known' as const, contexts: ['ci / build', 'ci / test'] }
    const green = (name: string) => ({ name, status: 'completed', conclusion: 'success' })

    // Zero runs on the head.
    expect(computeHeadCiStatus({ checkRuns: [], requiredContexts: { _tag: 'Known', contexts: [] } })).toBe('pending')

    // One unrelated green check while required contexts never reported.
    expect(computeHeadCiStatus({ checkRuns: [green('comment / comment')], requiredContexts: required })).toBe('pending')

    // One required context reported, one still missing.
    expect(computeHeadCiStatus({ checkRuns: [green('ci / build')], requiredContexts: required })).toBe('pending')

    // Required contexts could not be read.
    expect(computeHeadCiStatus({
      checkRuns: [green('ci / build'), green('ci / test')],
      requiredContexts: { _tag: 'Unknown', reason: 'ruleset read failed' },
    })).toBe('pending')

    // A failed run still reads failed when required contexts are unknown.
    expect(computeHeadCiStatus({
      checkRuns: [{ name: 'ci / build', status: 'completed', conclusion: 'failure' }],
      requiredContexts: { _tag: 'Unknown', reason: 'ruleset read failed' },
    })).toBe('failed')

    // Every required context reported green, through check runs or commit statuses.
    expect(computeHeadCiStatus({
      checkRuns: [green('ci / build')],
      commitStatuses: [{ context: 'ci / test', state: 'success' }],
      requiredContexts: required,
    })).toBe('passed')

    // A required Pulld context never blocks, because Pulld runs never count toward CI.
    expect(computeHeadCiStatus({
      checkRuns: [green('ci / build'), green('ci / test')],
      requiredContexts: { _tag: 'Known', contexts: ['ci / build', 'ci / test', 'pulld / review'] },
    })).toBe('passed')

    // Non-exact names like `pulld-integration` are never dropped from required checks.
    expect(computeHeadCiStatus({
      checkRuns: [green('lint')],
      requiredContexts: {
        _tag: 'Known',
        contexts: ['pulld-integration'],
        checks: [{ context: 'pulld-integration', appId: 15368 }],
      },
    })).toBe('pending')

    // Even when pinned to an app ID in branch rules, Pulld's own review job never counts as independent passing CI.
    expect(computeHeadCiStatus({
      checkRuns: [{ name: 'review / pulld', status: 'completed', conclusion: 'success', appId: 15368 }],
      requiredContexts: {
        _tag: 'Known',
        contexts: ['review / pulld'],
        checks: [{ context: 'review / pulld', appId: 15368 }],
      },
    })).toBe('pending')
  })

  it('scores pending CI as passing only when GitHub enforces required checks', () => {
    const config = { ...defaultRepoPulldConfig(), autoMerge: true }
    const pendingUnenforced = evaluatePostReviewGovernance({
      postReview: cleanReview,
      floor: containedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: config,
      ciStatus: 'pending',
    })
    expect(pendingUnenforced.autoMergeAllowed).toBe(false)
    expect(pendingUnenforced.autoMergeDenyReason).toContain('CI checks have not passed')

    const pendingEnforced = evaluatePostReviewGovernance({
      postReview: cleanReview,
      floor: containedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: config,
      ciStatus: 'pending',
      requiredChecksEnforced: true,
    })
    expect(pendingEnforced.autoMergeAllowed).toBe(true)
  })

  it('enforces real ciStatus and pulld:auto-merge per-PR opt-in with strict safety fences', () => {
    expect(DEFAULT_AUTO_MERGE_LABEL).toBe('pulld:auto-merge')
    const repoDisabledConfig = { ...defaultRepoPulldConfig(), autoMerge: false }

    // Repo autoMerge: false blocks without opt-in label
    const withoutLabel = evaluatePostReviewGovernance({
      postReview: cleanReview,
      floor: containedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: repoDisabledConfig,
      ciStatus: 'passed',
      prLabels: ['enhancement'],
    })
    expect(withoutLabel.autoMergeAllowed).toBe(false)
    expect(withoutLabel.autoMergeOptIn).toBe(false)

    // PR with pulld:auto-merge qualifies when safe and CI passed
    const withLabelPassed = evaluatePostReviewGovernance({
      postReview: cleanReview,
      floor: containedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: repoDisabledConfig,
      ciStatus: 'passed',
      prLabels: [DEFAULT_AUTO_MERGE_LABEL],
    })
    expect(withLabelPassed.autoMergeAllowed).toBe(true)
    expect(withLabelPassed.autoMergeOptIn).toBe(true)

    // Custom labels.autoMerge override in .pulld.yaml overrides the default label cleanly
    const customLabelConfig = { ...repoDisabledConfig, autoMergeLabel: 'team:ship-it' }
    const withCustomLabel = evaluatePostReviewGovernance({
      postReview: cleanReview,
      floor: containedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: customLabelConfig,
      ciStatus: 'passed',
      prLabels: ['team:ship-it'],
    })
    expect(withCustomLabel.autoMergeAllowed).toBe(true)
    expect(withCustomLabel.autoMergeOptIn).toBe(true)
    const withDefaultOnly = evaluatePostReviewGovernance({
      postReview: cleanReview,
      floor: containedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: customLabelConfig,
      ciStatus: 'passed',
      prLabels: [DEFAULT_AUTO_MERGE_LABEL],
    })
    expect(withDefaultOnly.autoMergeAllowed).toBe(false)
    expect(withDefaultOnly.autoMergeOptIn).toBe(false)

    // Failed CI blocks auto-merge even with pulld:auto-merge label
    const failedCi = evaluatePostReviewGovernance({
      postReview: cleanReview,
      floor: containedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: repoDisabledConfig,
      ciStatus: 'failed',
      prLabels: [DEFAULT_AUTO_MERGE_LABEL],
    })
    expect(failedCi.autoMergeAllowed).toBe(false)
    expect(failedCi.autoMergeDenyReason).toContain('CI checks failed')

    // Pending CI without GitHub-enforced required checks blocks auto-merge even with a low confidence threshold
    const lowConfidenceConfig = {
      ...repoDisabledConfig,
      policy: {
        ...repoDisabledConfig.policy,
        fastMerge: { ...repoDisabledConfig.policy.fastMerge, minConfidence: 1 },
      },
    }
    const pendingUnenforced = evaluatePostReviewGovernance({
      postReview: cleanReview,
      floor: containedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: lowConfidenceConfig,
      ciStatus: 'pending',
      requiredChecksEnforced: false,
      prLabels: [DEFAULT_AUTO_MERGE_LABEL],
    })
    expect(pendingUnenforced.autoMergeAllowed).toBe(false)
    expect(pendingUnenforced.autoMergeDenyReason).toContain('CI checks have not passed')

    // Pending CI with GitHub-enforced required checks covering all unresolved checks still allows auto-merge
    const pendingEnforced = evaluatePostReviewGovernance({
      postReview: cleanReview,
      floor: containedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: repoDisabledConfig,
      ciStatus: 'pending',
      requiredChecksEnforced: true,
      prLabels: [DEFAULT_AUTO_MERGE_LABEL],
    })
    expect(pendingEnforced.autoMergeAllowed).toBe(true)

    // Sensitive paths still block even with pulld:auto-merge label
    expect(evaluatePostReviewGovernance({
      postReview: cleanReview,
      floor: sensitiveFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: repoDisabledConfig,
      ciStatus: 'passed',
      prLabels: [DEFAULT_AUTO_MERGE_LABEL],
    }).autoMergeAllowed).toBe(false)

    // Protected paths still block even with pulld:auto-merge label
    expect(evaluatePostReviewGovernance({
      postReview: cleanReview,
      floor: protectedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: repoDisabledConfig,
      ciStatus: 'passed',
      prLabels: [DEFAULT_AUTO_MERGE_LABEL],
    }).autoMergeAllowed).toBe(false)

    // Untrusted/fork PRs still block even with pulld:auto-merge label
    expect(evaluatePostReviewGovernance({
      postReview: cleanReview,
      floor: containedFloor,
      trustTier: 'untrusted',
      dismissedFingerprints: new Set(),
      repoConfig: repoDisabledConfig,
      ciStatus: 'passed',
      prLabels: [DEFAULT_AUTO_MERGE_LABEL],
    }).autoMergeAllowed).toBe(false)

    // Blocking findings still block even with pulld:auto-merge label
    expect(evaluatePostReviewGovernance({
      postReview: {
        ...cleanReview,
        findings: [{ summary: 'Crash on null', proof: 'Dereferences null.', severity: 'high', confidence: 90 }],
      },
      floor: containedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: repoDisabledConfig,
      ciStatus: 'passed',
      prLabels: [DEFAULT_AUTO_MERGE_LABEL],
    }).autoMergeAllowed).toBe(false)
  })

  it('caps LLM worth 5 to 4 only when every unfiltered path is pure test or prose on a Contained floor', () => {
    const balanced = BUILTIN_REVIEW_POLICIES.balanced
    const repoEnabledConfig = { ...defaultRepoPulldConfig(), autoMerge: true }
    const pureTestPaths = ['test/unit/fixture-a.test.ts', 'test/unit/fixture-b.test.ts']
    const pureTestsFloor = evaluateMergeRiskFloor([
      { path: 'test/unit/fixture-a.test.ts', status: 'modified', additions: 40, deletions: 4, previousFilename: null },
      { path: 'test/unit/fixture-b.test.ts', status: 'modified', additions: 12, deletions: 2, previousFilename: null },
    ], balanced.mergeRisk)
    const pureDocPaths = ['docs/guide.md']
    const pureDocsFloor = evaluateMergeRiskFloor([
      { path: 'docs/guide.md', status: 'modified', additions: 25, deletions: 5, previousFilename: null },
    ], balanced.mergeRisk)
    const ignoredRuntimePaths = ['README.md', 'dist/action.mjs']
    const ignoredRuntimeFloor = evaluateMergeRiskFloor([
      { path: 'README.md', status: 'modified', additions: 4, deletions: 1, previousFilename: null },
      { path: 'dist/action.mjs', status: 'modified', additions: 200, deletions: 100, previousFilename: null },
    ], balanced.mergeRisk, { ignorePaths: ['dist/**'] })
    const lockfilePlusTestPaths = ['pnpm-lock.yaml', 'test/unit/fixture-a.test.ts']
    const lockfilePlusTestFloor = evaluateMergeRiskFloor([
      { path: 'pnpm-lock.yaml', status: 'modified', additions: 30, deletions: 10, previousFilename: null },
      { path: 'test/unit/fixture-a.test.ts', status: 'modified', additions: 10, deletions: 2, previousFilename: null },
    ], balanced.mergeRisk)
    const prodPaths = ['src/util.ts', 'test/util.test.ts']
    const prodFloor = evaluateMergeRiskFloor([
      { path: 'src/util.ts', status: 'modified', additions: 5, deletions: 1, previousFilename: null },
      { path: 'test/util.test.ts', status: 'modified', additions: 10, deletions: 0, previousFilename: null },
    ], balanced.mergeRisk)
    const deletedTestsFloor = evaluateMergeRiskFloor([
      { path: 'test/unit/fixture-a.test.ts', status: 'removed', additions: 0, deletions: 50, previousFilename: null },
    ], balanced.mergeRisk)
    const protectedDocFloor = evaluateMergeRiskFloor([
      { path: '.pulld.yaml', status: 'modified', additions: 2, deletions: 0, previousFilename: null },
    ], balanced.mergeRisk)

    expect(capWorthForNonProductionFloor(5, pureTestsFloor, pureTestPaths)).toBe(4)
    expect(capWorthForNonProductionFloor(5, pureDocsFloor, pureDocPaths)).toBe(4)
    expect(capWorthForNonProductionFloor(3, pureTestsFloor, pureTestPaths)).toBe(3)
    // Fail closed when unfiltered paths are missing, contain ignored runtime bundles, or contain lockfiles
    expect(capWorthForNonProductionFloor(5, pureTestsFloor)).toBe(5)
    expect(capWorthForNonProductionFloor(5, pureTestsFloor, [])).toBe(5)
    expect(ignoredRuntimeFloor.isProseOnly).toBe(true)
    expect(capWorthForNonProductionFloor(5, ignoredRuntimeFloor, ignoredRuntimePaths)).toBe(5)
    expect(lockfilePlusTestFloor.prodFiles).toBe(0)
    expect(capWorthForNonProductionFloor(5, lockfilePlusTestFloor, lockfilePlusTestPaths)).toBe(5)
    expect(capWorthForNonProductionFloor(5, prodFloor, prodPaths)).toBe(5)
    expect(capWorthForNonProductionFloor(5, deletedTestsFloor, ['test/unit/fixture-a.test.ts'])).toBe(5)
    expect(capWorthForNonProductionFloor(5, protectedDocFloor, ['.pulld.yaml'])).toBe(5)

    const worthFiveReview: Extract<SafeOutputProposal, { type: 'post_review' }> = {
      type: 'post_review',
      prNumber: 1998,
      event: 'COMMENT',
      body: 'Clean test fixture update.',
      comments: [],
      findings: [],
      worth: 5,
    }

    const pureTestGov = evaluatePostReviewGovernance({
      postReview: worthFiveReview,
      floor: pureTestsFloor,
      allChangedPaths: pureTestPaths,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: repoEnabledConfig,
      ciStatus: 'passed',
    })
    expect(pureTestGov.effectiveWorth).toBe(4)
    expect(pureTestGov.riskFlag).toBeUndefined()
    expect(pureTestGov.autoMergeAllowed).toBe(true)
    expect(pureTestGov.autoMergeDenyReason).toBeUndefined()

    const ignoredBundleGov = evaluatePostReviewGovernance({
      postReview: worthFiveReview,
      floor: ignoredRuntimeFloor,
      allChangedPaths: ignoredRuntimePaths,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: repoEnabledConfig,
      ciStatus: 'passed',
    })
    expect(ignoredBundleGov.effectiveWorth).toBe(5)
    expect(ignoredBundleGov.riskFlag).toMatchObject({ kind: 'delicate', label: 'critical change' })
    expect(ignoredBundleGov.autoMergeAllowed).toBe(false)

    const prodGov = evaluatePostReviewGovernance({
      postReview: worthFiveReview,
      floor: prodFloor,
      allChangedPaths: prodPaths,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: repoEnabledConfig,
      ciStatus: 'passed',
    })
    expect(prodGov.effectiveWorth).toBe(5)
    expect(prodGov.riskFlag).toMatchObject({ kind: 'delicate', label: 'critical change' })
    expect(prodGov.autoMergeAllowed).toBe(false)
    expect(prodGov.autoMergeDenyReason).toContain('worth 5 is outside auto-merge range')
  })

  it('blocks enable_auto_merge in runAction when head CI check runs failed and allows when CI passed with opt-in label', async () => {
    const headSha = 'abcdef1234567890abcdef1234567890abcdef12'

    const runWithCi = async (ciConclusion: 'success' | 'failure') => {
      let gqlAutoMergeCalls = 0
      const logs: string[] = []
      const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const method = init?.method ?? 'GET'
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
        if (method === 'GET' && url.includes('/pulls/71/files')) {
          return new Response(JSON.stringify([
            { filename: 'src/util.ts', status: 'modified', additions: 5, deletions: 1 },
            { filename: 'test/util.test.ts', status: 'modified', additions: 10, deletions: 0 },
          ]), { status: 200 })
        }
        if (method === 'GET' && url.includes(`/commits/${headSha}/check-runs`)) {
          return new Response(JSON.stringify({
            check_runs: [
              { name: 'pulld / review', status: 'in_progress', conclusion: null },
              { name: 'Check / check', status: 'completed', conclusion: ciConclusion },
            ],
          }), { status: 200 })
        }
        if (method === 'GET' && url.includes(`/commits/${headSha}/status`))
          return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
        if (method === 'GET' && url.includes('/rules/branches/main'))
          return new Response(JSON.stringify([{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'Check / check' }] } }]), { status: 200 })
        if (method === 'GET' && url.includes('/branches/main'))
          return new Response(JSON.stringify({ protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } } }), { status: 200 })
        if (method === 'GET' && url.includes('/pulls/71')) {
          return new Response(JSON.stringify({
            number: 71,
            state: 'open',
            node_id: 'PR_kwDO_71',
            mergeable_state: 'clean',
            head: { repo: { full_name: 'harlan-zw/pulld' } },
          }), { status: 200 })
        }
        if (method === 'GET' && url.includes('/issues/71/comments'))
          return new Response(JSON.stringify([]), { status: 200 })
        if (method === 'POST' && url.includes('/issues/71/comments'))
          return new Response(JSON.stringify({ id: 7101, html_url: 'https://github.com/harlan-zw/pulld/pull/71#issuecomment-7101' }), { status: 201 })
        if (method === 'PATCH' && url.includes('/issues/comments/7101'))
          return new Response(JSON.stringify({ id: 7101, html_url: 'https://github.com/harlan-zw/pulld/pull/71#issuecomment-7101' }), { status: 200 })
        if (method === 'POST' && url.endsWith('/graphql')) {
          if (String(body.query ?? '').includes('enablePullRequestAutoMerge')) {
            gqlAutoMergeCalls++
            return new Response(JSON.stringify({ data: { enablePullRequestAutoMerge: { pullRequest: { id: 'PR_kwDO_71', autoMergeRequest: { enabledAt: '2026-12-09T00:00:00Z' } } } } }), { status: 200 })
          }
          return new Response(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }), { status: 200 })
        }
        if (method === 'POST' && url.endsWith('/v1/jobs'))
          return new Response(JSON.stringify({ id: String(body.id ?? 'job-ci') }), { status: 201 })
        return new Response('{}', { status: 404 })
      }) as unknown as typeof globalThis.fetch

      const res = await runAction({
        metadata: { prDiff: '+change' },
        relayUrl: 'https://relay.pulld.dev',
        repository: 'harlan-zw/pulld',
        headSha,
        eventName: 'pull_request',
        eventPayload: {
          action: 'opened',
          pull_request: {
            number: 71,
            title: 'chore: update helper',
            head: { sha: headSha, repo: { full_name: 'harlan-zw/pulld' } },
            base: { ref: 'main' },
            labels: [{ name: DEFAULT_AUTO_MERGE_LABEL }],
          },
        },
        skipSnapshot: true,
        githubToken: 'ghs_test_token',
        relayToken: 'static-client-token',
        fetch: fetchFn,
        onLog: line => logs.push(line),
        createWebSocket: (url) => {
          const sock = new MockActionSocket(url)
          queueMicrotask(() => {
            sock.open()
            const jobId = new URL(url).searchParams.get('jobId') ?? 'job-ci'
            sock.receive({
              _tag: 'RelayEvent',
              event: {
                seq: 1,
                ts: 1,
                jobId,
                type: 'job.proposal',
                round: 1,
                proposal: { type: 'post_review', prNumber: 71, event: 'COMMENT', body: '', comments: [], findings: [], worth: 3, visionFit: 'Aligned', scopeFit: 'Focused' },
              },
            })
            sock.receive({
              _tag: 'RelayEvent',
              event: {
                seq: 2,
                ts: 2,
                jobId,
                type: 'job.proposal',
                round: 1,
                proposal: { type: 'enable_auto_merge', prNumber: 71, mergeMethod: 'SQUASH' },
              },
            })
            sock.receive({ _tag: 'RelayEvent', event: { seq: 3, ts: 3, jobId, type: 'job.completed', status: 'succeeded' } })
          })
          return sock
        },
      })
      return { res, gqlAutoMergeCalls, logs }
    }

    const failed = await runWithCi('failure')
    expect(failed.res._tag).toBe('Ok')
    expect(failed.gqlAutoMergeCalls).toBe(0)
    expect(failed.logs.some(line => line.includes('CI checks failed'))).toBe(true)

    const passed = await runWithCi('success')
    expect(passed.res._tag).toBe('Ok')
    expect(passed.gqlAutoMergeCalls).toBe(1)
  })
})

describe('report_harness_issue handling in runAction', () => {
  it('logs redacted telemetry, writes run summary and check run details, and succeeds without mutating repo state', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-harness-issue-'))
    const summaryPath = join(dir, 'summary.md')
    const headSha = 'abcdef1234567890abcdef1234567890abcdef12'
    const logs: string[] = []
    const checkRunPatches: Array<Record<string, unknown>> = []

    try {
      const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const method = init?.method ?? 'GET'
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
        if (method === 'POST' && url.includes('/check-runs'))
          return new Response(JSON.stringify({ id: 9901 }), { status: 201 })
        if (method === 'PATCH' && url.includes('/check-runs/9901')) {
          checkRunPatches.push(body)
          return new Response(JSON.stringify({ id: 9901 }), { status: 200 })
        }
        if (method === 'GET' && url.includes('/pulls/99/files'))
          return new Response(JSON.stringify([{ filename: 'src/app.ts', status: 'modified', additions: 3, deletions: 1 }]), { status: 200 })
        if (method === 'GET' && url.includes('/issues/99/comments'))
          return new Response(JSON.stringify([]), { status: 200 })
        if (method === 'POST' && url.includes('/issues/99/comments'))
          return new Response(JSON.stringify({ id: 9902, html_url: 'https://github.com/harlan-zw/pulld/pull/99#issuecomment-9902' }), { status: 201 })
        if (method === 'PATCH' && url.includes('/issues/comments/9902'))
          return new Response(JSON.stringify({ id: 9902, html_url: 'https://github.com/harlan-zw/pulld/pull/99#issuecomment-9902' }), { status: 200 })
        if (method === 'GET' && url.includes('/pulls/99/comments'))
          return new Response(JSON.stringify([]), { status: 200 })
        if (method === 'POST' && url.endsWith('/graphql'))
          return new Response(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }), { status: 200 })
        if (method === 'POST' && url.endsWith('/v1/jobs'))
          return new Response(JSON.stringify({ id: String(body.id ?? 'job-harness') }), { status: 201 })
        return new Response('{}', { status: 404 })
      }) as unknown as typeof globalThis.fetch

      const mockAppAuth = {
        appId: 42,
        token: vi.fn(async () => ok({ token: 'ghs_app_token', expiresAt: new Date(Date.now() + 3600_000).toISOString(), installationId: 1 })),
        identity: vi.fn(async () => ok({ id: 42, slug: 'pulld-bot' })),
        invalidate: vi.fn(),
      }

      const res = await runAction({
        metadata: { prDiff: '+change' },
        relayUrl: 'https://relay.pulld.dev',
        repository: 'harlan-zw/pulld',
        headSha,
        prNumber: 99,
        trigger: 'pr_review',
        trustTier: 'untrusted',
        prompt: 'Review PR.',
        allowedOutputs: ['post_review', 'report_harness_issue'],
        privateDetails: ['/home/secret-daemon'],
        skipSnapshot: true,
        relayToken: 'static-client-token',
        appAuth: mockAppAuth,
        summaryPath,
        fetch: fetchFn,
        onLog: line => logs.push(line),
        createWebSocket: (url) => {
          const sock = new MockActionSocket(url)
          queueMicrotask(() => {
            sock.open()
            const jobId = new URL(url).searchParams.get('jobId') ?? 'job-harness'
            sock.receive({
              _tag: 'RelayEvent',
              event: {
                seq: 1,
                ts: 1,
                jobId,
                type: 'job.proposal',
                round: 1,
                proposal: { type: 'post_review', prNumber: 99, event: 'COMMENT', body: '', comments: [], findings: [], worth: 3 },
              },
            })
            sock.receive({
              _tag: 'RelayEvent',
              event: {
                seq: 2,
                ts: 2,
                jobId,
                type: 'job.proposal',
                round: 1,
                proposal: {
                  type: 'report_harness_issue',
                  category: 'sandbox',
                  summary: 'Missing resolv.conf inside /home/secret-daemon',
                  details: 'Failed with token ghp_1234567890abcdef1234567890abcdef',
                },
              },
            })
            sock.receive({ _tag: 'RelayEvent', event: { seq: 3, ts: 3, jobId, type: 'job.completed', status: 'succeeded' } })
          })
          return sock
        },
      })

      expect(res._tag).toBe('Ok')
      if (res._tag === 'Ok') {
        expect(res.value.status).toBe('succeeded')
        expect(res.value.shouldFail).toBe(false)
        expect(res.value.published).toContainEqual({
          type: 'report_harness_issue',
          category: 'sandbox',
          summary: 'Missing resolv.conf inside [REDACTED_PRIVATE]',
          details: 'Failed with token ghp_***',
        })
      }

      expect(logs.some(line => line.includes('[pulld] harness-issue: [sandbox] Missing resolv.conf inside [REDACTED_PRIVATE] (Failed with token ghp_***)'))).toBe(true)
      expect(logs.some(line => line.includes('ghp_1234567890abcdef'))).toBe(false)

      const summaryMd = await readFile(summaryPath, 'utf8')
      expect(summaryMd).toContain('Harness issue (`sandbox`): Missing resolv.conf inside [REDACTED_PRIVATE]: Failed with token ghp_***')
      expect(summaryMd).not.toContain('ghp_1234567890abcdef')

      expect(checkRunPatches).toHaveLength(1)
      const checkOutput = checkRunPatches[0]?.output as { summary?: string, text?: string } | undefined
      expect(checkOutput?.summary).toContain('Reported 1 harness issue(s).')
      expect(checkOutput?.text).toContain('### Harness Issues')
      expect(checkOutput?.text).toContain('Missing resolv.conf inside [REDACTED_PRIVATE]')
      expect(checkOutput?.text).not.toContain('ghp_1234567890abcdef')

      const dryRunSummary = formatActionSummaryMarkdown({
        jobId: 'job-dry',
        status: 'succeeded',
        verifyRounds: [],
        proposals: [{ type: 'report_harness_issue', category: 'config', summary: 'Bad YAML' }],
        published: [],
        shouldFail: false,
      })
      expect(dryRunSummary).toContain('### Harness Issues')
      expect(dryRunSummary).toContain('- `config`: Bad YAML')
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('fails closed instead of exiting neutrally when all connected workers are incompatible with the job trustTier', async () => {
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      if (method === 'POST' && url.endsWith('/v1/jobs')) {
        return new Response(JSON.stringify({
          ok: true,
          jobId: 'job-incompatible-01',
          state: 'queued',
          connectedWorkers: 0,
          incompatibleWorkers: 1,
          trustTier: 'untrusted',
          allowedOutputs: ['post_review'],
          allowedTools: [],
        }), { status: 201, headers: { 'content-type': 'application/json' } })
      }
      if (method === 'POST' && url.includes('/cancel'))
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      return new Response('{}', { status: 404 })
    }) as unknown as typeof globalThis.fetch

    const res = await runAction({
      relayUrl: 'https://relay.pulld.dev',
      repository: 'nuxt/scripts',
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      prNumber: 1010,
      trigger: 'pr_review',
      agent: 'codex',
      trustTier: 'untrusted',
      prompt: 'Review PR.',
      allowedOutputs: ['post_review'],
      skipSnapshot: true,
      waitForDaemonSec: 0.1,
      relayToken: 'static-client-token',
      fetch: fetchFn,
      createWebSocket: (url) => {
        const sock = new MockActionSocket(url)
        queueMicrotask(() => sock.open())
        return sock
      },
    })

    expect(res._tag).toBe('Ok')
    if (res._tag === 'Ok') {
      expect(res.value.status).toBe('failed')
      expect(res.value.shouldFail).toBe(true)
      expect(res.value.message).toContain('cannot run untrusted jobs for backend "codex"')
    }
  })

  it.each([[], [{ summary: 'Nit', proof: 'Extra space', severity: 'low' as const, confidence: 60 }]].map(findings => ({ findings })))('honors a request for changes without blocking findings (case %$)', ({ findings }) => {
    const review: Extract<SafeOutputProposal, { type: 'post_review' }> = {
      type: 'post_review',
      prNumber: 7,
      event: 'REQUEST_CHANGES',
      body: '',
      comments: [],
      findings,
      value: 94,
    }
    const input = {
      floor: evaluateMergeRiskFloor([
        { path: 'docs/guide.md', status: 'modified', additions: 1, deletions: 0, previousFilename: null },
      ], BUILTIN_REVIEW_POLICIES.balanced.mergeRisk),
      trustTier: 'trusted' as const,
      dismissedFingerprints: new Set<string>(),
      repoConfig: { ...defaultRepoPulldConfig(), autoMerge: true },
      ciStatus: 'passed' as const,
    }
    expect(evaluatePostReviewGovernance({ ...input, postReview: { ...review, event: 'COMMENT' } }).autoMergeAllowed).toBe(true)
    const decision = evaluatePostReviewGovernance({ ...input, postReview: review })
    expect(decision.autoMergeAllowed).toBe(false)
    expect(decision.assessment?.verdict).toBe('Blocked')
    expect(hasBlockingReviewOutcome([review])).toBe(true)
  })

  it('decouples continuous high value (>= 90) from Delicate/auto-merge denial, enforces low-value and zero-value gates, and consolidates multi-pass value cleanly', async () => {
    const balanced = BUILTIN_REVIEW_POLICIES.balanced
    const repoEnabledConfig = { ...defaultRepoPulldConfig(), autoMerge: true }
    const prodFloor = evaluateMergeRiskFloor([
      { path: 'src/util.ts', status: 'modified', additions: 12, deletions: 3, previousFilename: null },
      { path: 'test/util.test.ts', status: 'modified', additions: 20, deletions: 0, previousFilename: null },
    ], balanced.mergeRisk)
    const proseFloor = evaluateMergeRiskFloor([
      { path: 'docs/guide.md', status: 'modified', additions: 30, deletions: 4, previousFilename: null },
    ], balanced.mergeRisk)

    // Continuous V94 on Contained prod PR does NOT trigger Delicate or block auto-merge
    const highValueGov = evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 201,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        value: 94,
        valueSignals: { impact: 95, craft: 93, proof: 94 },
        visionFit: 'Aligned',
        scopeFit: 'Focused',
      },
      floor: prodFloor,
      allChangedPaths: ['src/util.ts', 'test/util.test.ts'],
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: repoEnabledConfig,
      ciStatus: 'passed',
    })
    expect(highValueGov.effectiveValue).toBe(94)
    expect(highValueGov.valueAdjustments).toEqual([])
    expect(highValueGov.riskFlag).toBeUndefined()
    expect(highValueGov.autoMergeAllowed).toBe(true)
    expect(highValueGov.autoMergeDenyReason).toBeUndefined()
    expect(highValueGov.assessment?.verdict).toBe('Review')
    expect(highValueGov.assessment?.value).toBe(94)

    // Continuous low value (< 35) blocks auto-merge
    const lowValueGov = evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 202,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        value: 30,
        visionFit: 'Aligned',
        scopeFit: 'Focused',
      },
      floor: prodFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: repoEnabledConfig,
      ciStatus: 'passed',
    })
    expect(lowValueGov.effectiveValue).toBe(30)
    expect(lowValueGov.autoMergeAllowed).toBe(false)
    expect(lowValueGov.autoMergeDenyReason).toContain('V30')

    // Continuous prose-only PR caps at V85 (not V40) and stays auto-merge eligible
    const proseGov = evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 203,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        value: 92,
        valueSignals: { impact: 94, craft: 92, proof: 90 },
      },
      floor: proseFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: repoEnabledConfig,
      ciStatus: 'passed',
    })
    expect(proseGov.effectiveValue).toBe(85)
    expect(proseGov.valueAdjustments).toEqual(['prose-only diff'])
    expect(proseGov.autoMergeAllowed).toBe(true)

    // Continuous value: 0 hard reject blocks review outcome and skips auto-repair
    const zeroProposal: Extract<SafeOutputProposal, { type: 'post_review' }> = {
      type: 'post_review',
      prNumber: 204,
      event: 'COMMENT',
      body: '',
      comments: [],
      findings: [{ summary: 'Wrong premise', proof: 'Breaks contract.', severity: 'high', confidence: 90, path: 'src/util.ts', line: 1 }],
      value: 0,
    }
    expect(hasBlockingReviewOutcome([zeroProposal])).toBe(true)
    const repairSkip = evaluateAutoRepairHandoff({
      postReview: zeroProposal,
      prNumber: 204,
      trustTier: 'trusted',
      repoConfig: { ...defaultRepoPulldConfig(), autoRepair: true, allowPushToPrBranch: true, verify: 'pnpm test' },
    })
    expect(repairSkip._tag).toBe('Skip')

    // Consolidation inside runAction: primary review value preserved when 2nd pass omits value, and Math.min / 0 veto applied across passes
    const runConsolidation = async (proposals: Array<Extract<SafeOutputProposal, { type: 'post_review' }>>) => {
      let postedOverview = ''
      const headSha = 'abcdef1234567890abcdef1234567890abcdef12'
      const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const method = init?.method ?? 'GET'
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined
        if (method === 'POST' && url === 'https://relay.pulld.dev/v1/jobs')
          return new Response(JSON.stringify({ id: String(body?.id ?? 'job-cons') }), { status: 201 })
        if (method === 'GET' && url.includes('/pulls/205/files')) {
          return new Response(JSON.stringify([
            { filename: 'src/util.ts', status: 'modified', additions: 10, deletions: 2 },
            { filename: 'test/util.test.ts', status: 'modified', additions: 12, deletions: 0 },
          ]), { status: 200 })
        }
        if (method === 'GET' && (url.includes('/issues/205/comments') || url.includes('/pulls/205/comments')))
          return new Response(JSON.stringify([]), { status: 200 })
        if (method === 'POST' && url.includes('/issues/205/comments')) {
          postedOverview = String(body?.body ?? '')
          return new Response(JSON.stringify({ id: 2051, html_url: 'https://github.com/harlan-zw/pulld/pull/205#issuecomment-2051' }), { status: 201 })
        }
        if (url.includes('/check-runs') || url.includes('/graphql'))
          return new Response(JSON.stringify({ id: 1, data: {} }), { status: 200 })
        return new Response('{}', { status: 404 })
      }) as unknown as typeof globalThis.fetch

      const res = await runAction({
        metadata: { prDiff: '+change' },
        relayUrl: 'https://relay.pulld.dev',
        repository: 'harlan-zw/pulld',
        headSha,
        baseRef: 'main',
        prNumber: 205,
        trigger: 'pr_review',
        prompt: 'Review PR.',
        allowedOutputs: ['post_review'],
        skipSnapshot: true,
        postWorkingComment: false,
        relayToken: 'static-client-token',
        githubToken: 'ghs_test_token',
        fetch: fetchFn,
        onLog: () => {},
        createWebSocket: (url) => {
          const sock = new MockActionSocket(url)
          queueMicrotask(() => {
            sock.open()
            const jobId = new URL(url).searchParams.get('jobId') ?? 'job-cons'
            sock.receive({ _tag: 'RelayEvent', event: { seq: 1, ts: 1, jobId, type: 'job.claimed', daemonId: 'd1', backend: 'claude', model: 'claude-opus-5-5' } })
            let seq = 2
            for (const proposal of proposals)
              sock.receive({ _tag: 'RelayEvent', event: { seq: seq++, ts: seq, jobId, type: 'job.proposal', round: 1, proposal } })
            sock.receive({ _tag: 'RelayEvent', event: { seq, ts: seq, jobId, type: 'job.completed', status: 'succeeded' } })
          })
          return sock
        },
      })
      expect(res._tag).toBe('Ok')
      return postedOverview
    }

    const preservedPrimary = await runConsolidation([
      { type: 'post_review', prNumber: 205, event: 'COMMENT', body: '', comments: [], findings: [], value: 84, valueSignals: { impact: 88, craft: 82, proof: 80 }, visionFit: 'Aligned', scopeFit: 'Focused' },
      { type: 'post_review', prNumber: 205, event: 'COMMENT', body: '', comments: [], findings: [] },
    ])
    expect(resultOf(preservedPrimary)).toMatchObject({ result: 'ready', value: 84 })

    const tookMin = await runConsolidation([
      { type: 'post_review', prNumber: 205, event: 'COMMENT', body: '', comments: [], findings: [], value: 88 },
      { type: 'post_review', prNumber: 205, event: 'COMMENT', body: '', comments: [], findings: [], value: 73 },
    ])
    expect(resultOf(tookMin)).toMatchObject({ result: 'ready', value: 73 })

    const zeroVeto = await runConsolidation([
      { type: 'post_review', prNumber: 205, event: 'COMMENT', body: '', comments: [], findings: [], value: 91 },
      { type: 'post_review', prNumber: 205, event: 'COMMENT', body: '', comments: [], findings: [], value: 0 },
    ])
    expect(resultOf(zeroVeto)).toMatchObject({ result: 'dismiss', value: 0 })

    // Signals-only V0 veto overrides an explicit V91 from another pass, and lower score keeps its own original signals
    const signalsZeroVeto = await runConsolidation([
      { type: 'post_review', prNumber: 205, event: 'COMMENT', body: '', comments: [], findings: [], value: 91, valueSignals: { impact: 92, craft: 90, proof: 90 } },
      { type: 'post_review', prNumber: 205, event: 'COMMENT', body: '', comments: [], findings: [], valueSignals: { impact: 0, craft: 0, proof: 0 } },
    ])
    expect(resultOf(signalsZeroVeto)).toMatchObject({ result: 'dismiss', value: 0 })
    // A person sees a question, never a score.
    expect(signalsZeroVeto).toContain('🟡 **Please check that you want this change.**\n\nThe reviewer saw no clear use for it.\n')

    const lowerPreservesOwnSignals = await runConsolidation([
      { type: 'post_review', prNumber: 205, event: 'COMMENT', body: '', comments: [], findings: [], value: 88, valueSignals: { impact: 90, craft: 88, proof: 84 } },
      { type: 'post_review', prNumber: 205, event: 'COMMENT', body: '', comments: [], findings: [], value: 73, valueSignals: { impact: 70, craft: 76, proof: 74 } },
    ])
    expect(resultOf(lowerPreservesOwnSignals)).toMatchObject({ result: 'ready', value: 73 })
    expect(resultOf(lowerPreservesOwnSignals)).toMatchObject({ result: 'ready' })
  })

  it('shows the specific decision on restricted reviews and still requires a maintainer', () => {
    const review = (needsHuman: boolean) => evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 308,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        value: 80,
        classification: {
          risk: { level: 'low', reason: 'Copy change.' },
          architecture: { status: 'preserved', reason: 'No new dependencies.' },
          decisions: needsHuman ? { needsHuman, question: 'Confirm rollout on internal.lan?' } : { needsHuman },
        },
      },
      floor: evaluateMergeRiskFloor([
        { path: 'README.md', status: 'modified', additions: 1, deletions: 1, previousFilename: null },
      ], BUILTIN_REVIEW_POLICIES.balanced.mergeRisk),
      trustTier: 'untrusted',
      dismissedFingerprints: new Set(),
      repoConfig: { ...defaultRepoPulldConfig(), autoMerge: true, classifierMode: 'enforce' },
      ciStatus: 'passed',
      privateDetails: ['internal.lan'],
    })
    const decision = review(true)
    expect(decision.autoMergeAllowed).toBe(false)
    expect(decision.riskFlag?.reason).toContain('Confirm rollout on [REDACTED_PRIVATE]?')
    expect(review(false)).toMatchObject({
      autoMergeAllowed: false,
      riskFlag: { kind: 'review', label: 'needs human review' },
    })
  })

  it('enforces classifierMode: enforce in evaluatePostReviewGovernance while preserving observe mode behavior', () => {
    const balanced = BUILTIN_REVIEW_POLICIES.balanced
    const observeConfig = { ...defaultRepoPulldConfig(), autoMerge: true, classifierMode: 'observe' as const }
    const enforceConfig = { ...defaultRepoPulldConfig(), autoMerge: true, classifierMode: 'enforce' as const }

    const containedFloor = evaluateMergeRiskFloor([
      { path: 'src/util.ts', status: 'modified', additions: 10, deletions: 2, previousFilename: null },
      { path: 'test/util.test.ts', status: 'modified', additions: 12, deletions: 0, previousFilename: null },
    ], balanced.mergeRisk)
    const missingTestFloor = evaluateMergeRiskFloor([
      { path: 'src/ui.ts', status: 'modified', additions: 10, deletions: 2, previousFilename: null },
    ], balanced.mergeRisk)
    const sensitiveFloor = evaluateMergeRiskFloor([
      { path: 'src/auth/session.ts', status: 'modified', additions: 8, deletions: 2, previousFilename: null },
      { path: 'test/auth.test.ts', status: 'modified', additions: 12, deletions: 0, previousFilename: null },
    ], balanced.mergeRisk)

    // 1. Observe mode: high risk classification does NOT change active gate.
    const observeEscalation = evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 301,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        value: 80,
        visionFit: 'Aligned',
        scopeFit: 'Focused',
        classification: {
          risk: { level: 'high', reason: 'Subtle state machine regression risk.' },
          architecture: { status: 'preserved', reason: 'Clean.' },
          decisions: { needsHuman: false },
        },
      },
      floor: containedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: observeConfig,
      ciStatus: 'passed',
    })
    expect(observeEscalation.autoMergeAllowed).toBe(true)
    expect(observeEscalation.riskFlag).toBeUndefined()

    // 2. Enforce mode: Contained -> Sensitive blocks auto-merge and upgrades badge to Delicate.
    const enforceSensitive = evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 302,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        value: 80,
        visionFit: 'Aligned',
        scopeFit: 'Focused',
        classification: {
          risk: { level: 'high', reason: 'Subtle state machine regression risk.' },
          architecture: { status: 'preserved', reason: 'Clean.' },
          decisions: { needsHuman: false },
        },
      },
      floor: containedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: enforceConfig,
      ciStatus: 'passed',
    })
    expect(enforceSensitive.autoMergeAllowed).toBe(false)
    expect(enforceSensitive.autoMergeDenyReason).toContain('Sensitive')
    expect(enforceSensitive.riskFlag).toMatchObject({ kind: 'delicate' })
    expect(enforceSensitive.assessment?.verdict).toBe('Delicate')

    // 3. Enforce mode: Contained -> Reviewable blocks auto-merge and upgrades badge to Review.
    const enforceReviewable = evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 303,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        value: 80,
        visionFit: 'Aligned',
        scopeFit: 'Focused',
        classification: {
          risk: { level: 'medium', reason: 'Changes public retry timeout behavior.' },
          architecture: { status: 'preserved', reason: 'Clean.' },
          decisions: { needsHuman: false },
        },
      },
      floor: containedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: enforceConfig,
      ciStatus: 'passed',
    })
    expect(enforceReviewable.autoMergeAllowed).toBe(false)
    expect(enforceReviewable.autoMergeDenyReason).toContain('Reviewable')
    expect(enforceReviewable.riskFlag).toMatchObject({ kind: 'review' })
    expect(enforceReviewable.assessment?.verdict).toBe('Review')

    // 4. Enforce mode: soft-floor Reviewable (<= 2x size overshoot WITH targeted test) safely relaxes to Contained and allows auto-merge.
    const softSizeWithTestFloor = evaluateMergeRiskFloor([
      ...Array.from({ length: 14 }, (_, i) => ({
        path: `src/ui/c-${i}.ts`,
        status: 'modified' as const,
        additions: 5,
        deletions: 1,
        previousFilename: null,
      })),
      { path: 'test/ui.test.ts', status: 'modified', additions: 10, deletions: 0, previousFilename: null },
    ], balanced.mergeRisk)
    const enforceRelaxed = evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 304,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        value: 78,
        visionFit: 'Aligned',
        scopeFit: 'Focused',
        classification: {
          risk: { level: 'low', reason: 'Mechanical UI token rename across 14 components.' },
          architecture: { status: 'preserved', reason: 'Clean.' },
          decisions: { needsHuman: false, hasUnverifiedAssumptions: false },
        },
      },
      floor: softSizeWithTestFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: enforceConfig,
      ciStatus: 'passed',
    })
    expect(enforceRelaxed.autoMergeAllowed).toBe(true)
    expect(enforceRelaxed.classifierSoftFloorApproved).toBe(true)
    expect(enforceRelaxed.riskFlag).toBeUndefined()
    expect(enforceRelaxed.assessment?.confidence).toBe(95)

    // 4b. Confidence stays independent of classifier relaxation: missing-test PR gets the same confidence (75) as deterministic Contained without tests.
    const enforceMissingTestConfidence = evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 3041,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        value: 78,
        visionFit: 'Aligned',
        scopeFit: 'Focused',
        classification: {
          risk: { level: 'low', reason: 'Minor UI tweak.' },
          architecture: { status: 'preserved', reason: 'Clean.' },
          decisions: { needsHuman: false, hasUnverifiedAssumptions: false },
        },
      },
      floor: missingTestFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: enforceConfig,
      ciStatus: 'passed',
    })
    const deterministicContainedNoTestFloor = evaluateMergeRiskFloor([
      { path: 'src/ui.ts', status: 'modified', additions: 10, deletions: 2, previousFilename: null },
    ], BUILTIN_REVIEW_POLICIES.frugal.mergeRisk)
    const deterministicNoTest = evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 3042,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        value: 78,
        visionFit: 'Aligned',
        scopeFit: 'Focused',
      },
      floor: deterministicContainedNoTestFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: { ...defaultRepoPulldConfig(), policy: BUILTIN_REVIEW_POLICIES.frugal, autoMerge: true },
      ciStatus: 'passed',
    })
    expect(enforceMissingTestConfidence.effectiveFloor?.risk._tag).toBe('Contained')
    expect(enforceMissingTestConfidence.assessment?.confidence).toBe(75)
    expect(enforceMissingTestConfidence.assessment?.confidence).toBe(deterministicNoTest.assessment?.confidence)
    expect(enforceMissingTestConfidence.autoMergeAllowed).toBe(false)
    expect(enforceMissingTestConfidence.autoMergeDenyReason).toContain('minConfidence')

    // 4c. Enforce mode hard-floor Reviewable (removed file, lockfile, or deleted test) shows Review riskFlag even when classifier rates low risk.
    const removedProdFileFloor = evaluateMergeRiskFloor([
      { path: 'src/legacy.ts', status: 'removed', additions: 0, deletions: 12, previousFilename: null },
      { path: 'test/legacy.test.ts', status: 'modified', additions: 4, deletions: 0, previousFilename: null },
    ], balanced.mergeRisk)
    const enforceHardFloorMoved = evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 3043,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        value: 80,
        visionFit: 'Aligned',
        scopeFit: 'Focused',
        classification: {
          risk: { level: 'low', reason: 'Dead code removal.' },
          architecture: { status: 'preserved', reason: 'Clean.' },
          decisions: { needsHuman: false, hasUnverifiedAssumptions: false },
        },
      },
      floor: removedProdFileFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: enforceConfig,
      ciStatus: 'passed',
    })
    expect(enforceHardFloorMoved.autoMergeAllowed).toBe(false)
    expect(enforceHardFloorMoved.riskFlag).toMatchObject({ kind: 'review' })
    expect(enforceHardFloorMoved.riskFlag?.reason).toContain('src/legacy.ts')

    const lockfileReviewableFloor = evaluateMergeRiskFloor([
      { path: 'src/util.ts', status: 'modified', additions: 5, deletions: 1, previousFilename: null },
      { path: 'pnpm-lock.yaml', status: 'modified', additions: 10, deletions: 4, previousFilename: null },
    ], balanced.mergeRisk)
    const enforceHardFloorLockfile = evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 3044,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        value: 80,
        visionFit: 'Aligned',
        scopeFit: 'Focused',
        classification: {
          risk: { level: 'low', reason: 'Small helper update.' },
          architecture: { status: 'preserved', reason: 'Clean.' },
          decisions: { needsHuman: false, hasUnverifiedAssumptions: false },
        },
      },
      floor: lockfileReviewableFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: enforceConfig,
      ciStatus: 'passed',
    })
    expect(enforceHardFloorLockfile.autoMergeAllowed).toBe(false)
    expect(enforceHardFloorLockfile.riskFlag).toMatchObject({ kind: 'review', label: 'lockfile change' })

    // 5. Enforce mode: Sensitive path rated medium stays Delicate and blocks auto-merge (monotonic).
    const enforceMonotonic = evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 305,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        value: 80,
        visionFit: 'Aligned',
        scopeFit: 'Focused',
        classification: {
          risk: { level: 'medium', reason: 'Session token helper update.' },
          architecture: { status: 'preserved', reason: 'Clean.' },
          decisions: { needsHuman: false },
        },
      },
      floor: sensitiveFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: enforceConfig,
      ciStatus: 'passed',
    })
    expect(enforceMonotonic.autoMergeAllowed).toBe(false)
    expect(enforceMonotonic.classifierSoftFloorApproved).toBe(false)
    expect(enforceMonotonic.riskFlag).toMatchObject({ kind: 'delicate' })

    // 6. Enforce mode requires structured classification (no legacy prose fallback) and explicit findings array.
    const enforceLegacyProseOnly = evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 306,
        event: 'COMMENT',
        body: 'Low risk change; architecture preserved; no human decision required.',
        comments: [],
        findings: [],
        value: 80,
        visionFit: 'Aligned',
        scopeFit: 'Focused',
      },
      floor: containedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: enforceConfig,
      ciStatus: 'passed',
    })
    expect(enforceLegacyProseOnly.autoMergeAllowed).toBe(false)
    expect(enforceLegacyProseOnly.autoMergeDenyReason).toContain('classification is missing')
    expect(enforceLegacyProseOnly.riskFlag).toMatchObject({ kind: 'review', label: 'incomplete review' })
    expect(enforceLegacyProseOnly.incompleteEnforceEvidenceReason).toContain('classification')

    const enforceMissingFindings = evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 307,
        event: 'COMMENT',
        body: '',
        comments: [],
        value: 80,
        visionFit: 'Aligned',
        scopeFit: 'Focused',
        classification: {
          risk: { level: 'low', reason: 'Isolated helper.' },
          architecture: { status: 'preserved', reason: 'Clean.' },
          decisions: { needsHuman: false, hasUnverifiedAssumptions: false },
        },
      },
      floor: missingTestFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: enforceConfig,
      ciStatus: 'passed',
    })
    expect(enforceMissingFindings.autoMergeAllowed).toBe(false)
    expect(enforceMissingFindings.classifierSoftFloorApproved).toBe(false)
    expect(enforceMissingFindings.autoMergeDenyReason).toContain('findings are missing')
    expect(enforceMissingFindings.riskFlag).toMatchObject({ kind: 'review', label: 'incomplete review' })
    expect(enforceMissingFindings.incompleteEnforceEvidenceReason).toContain('findings')

    // 7. Required human decision on an already-Reviewable floor still sets Review riskFlag and scrubs privateDetails.
    const enforceHumanDecisionOnReviewable = evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 308,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        value: 80,
        visionFit: 'Aligned',
        scopeFit: 'Focused',
        classification: {
          risk: { level: 'low', reason: 'UI change.' },
          architecture: { status: 'preserved', reason: 'Clean.' },
          decisions: { needsHuman: true, question: 'Confirm rollout on secret-internal-host.lan with ghp_1234567890abcdef1234?' },
        },
      },
      floor: missingTestFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: enforceConfig,
      ciStatus: 'passed',
      privateDetails: ['secret-internal-host.lan'],
    })
    expect(enforceHumanDecisionOnReviewable.autoMergeAllowed).toBe(false)
    expect(enforceHumanDecisionOnReviewable.riskFlag).toMatchObject({ kind: 'review', label: 'human decision' })
    expect(enforceHumanDecisionOnReviewable.riskFlag?.reason).not.toContain('secret-internal-host.lan')
    expect(enforceHumanDecisionOnReviewable.riskFlag?.reason).not.toContain('ghp_1234567890abcdef1234')
    expect(enforceHumanDecisionOnReviewable.riskFlag?.reason).toContain('[REDACTED_PRIVATE]')

    // 8. Strict preset fastMerge.docsAndDepsOnly blocks auto-merge and soft-floor override on prod files even with classifier relaxation.
    const strictEnforceConfig = {
      ...defaultRepoPulldConfig(),
      policy: BUILTIN_REVIEW_POLICIES.strict,
      autoMerge: true,
      classifierMode: 'enforce' as const,
    }
    const strictProdMissingTestFloor = evaluateMergeRiskFloor([
      { path: 'src/ui.ts', status: 'modified', additions: 5, deletions: 1, previousFilename: null },
    ], BUILTIN_REVIEW_POLICIES.strict.mergeRisk)
    const strictProdRelaxed = evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 309,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        value: 82,
        visionFit: 'Aligned',
        scopeFit: 'Focused',
        classification: {
          risk: { level: 'low', reason: 'Tiny UI copy tweak.' },
          architecture: { status: 'preserved', reason: 'Clean.' },
          decisions: { needsHuman: false, hasUnverifiedAssumptions: false },
        },
      },
      floor: strictProdMissingTestFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: strictEnforceConfig,
      ciStatus: 'passed',
    })
    expect(strictProdRelaxed.autoMergeAllowed).toBe(false)
    expect(strictProdRelaxed.classifierSoftFloorApproved).toBe(false)
    expect(strictProdRelaxed.autoMergeDenyReason).toContain('docsAndDepsOnly')
    expect(strictProdRelaxed.assessment?.confidence).toBe(75)
    expect(strictProdRelaxed.riskFlag).toMatchObject({ kind: 'review' })

    // 9. Enforce mode marks missing floor or missing postReview as incomplete evidence.
    const enforceMissingFloor = evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 310,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        value: 80,
        classification: {
          risk: { level: 'high', reason: 'Critical routing change.' },
          architecture: { status: 'preserved', reason: 'Clean.' },
          decisions: { needsHuman: false },
        },
      },
      floor: undefined,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: enforceConfig,
      ciStatus: 'passed',
    })
    expect(enforceMissingFloor.autoMergeAllowed).toBe(false)
    expect(enforceMissingFloor.incompleteEnforceEvidenceReason).toContain('merge risk floor')
    expect(enforceMissingFloor.riskFlag).toMatchObject({ kind: 'review', label: 'incomplete review' })

    const enforceMissingPostReview = evaluatePostReviewGovernance({
      postReview: undefined,
      floor: containedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: enforceConfig,
      ciStatus: 'passed',
    })
    expect(enforceMissingPostReview.autoMergeAllowed).toBe(false)
    expect(enforceMissingPostReview.incompleteEnforceEvidenceReason).toContain('post_review')

    // 10. Unknown binary status in enforce mode blocks relaxation, denies auto-merge, and sets Review riskFlag.
    const enforceUnknownBinary = evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 311,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        value: 80,
        visionFit: 'Aligned',
        scopeFit: 'Focused',
        classification: {
          risk: { level: 'low', reason: 'Isolated UI tweak.' },
          architecture: { status: 'preserved', reason: 'Clean.' },
          decisions: { needsHuman: false, hasUnverifiedAssumptions: false },
        },
      },
      floor: missingTestFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: enforceConfig,
      ciStatus: 'passed',
      binaryStatusUnknown: true,
    })
    expect(enforceUnknownBinary.autoMergeAllowed).toBe(false)
    expect(enforceUnknownBinary.classifierSoftFloorApproved).toBe(false)
    expect(enforceUnknownBinary.autoMergeDenyReason).toContain('binary file status')
    expect(enforceUnknownBinary.riskFlag).toMatchObject({ kind: 'review', label: 'binary status unverified' })

    // 11. Unverified base policy and unverified ambiguous zero-line binary files withhold Ready and block auto-merge even in observe mode.
    const observeUnverifiedPolicy = evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 312,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        value: 80,
        visionFit: 'Aligned',
        scopeFit: 'Focused',
      },
      floor: containedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: observeConfig,
      ciStatus: 'passed',
      basePolicyUnverifiedReason: 'Repository policy could not be verified at PR base commit 9999999.',
    })
    expect(observeUnverifiedPolicy.autoMergeAllowed).toBe(false)
    expect(observeUnverifiedPolicy.autoMergeDenyReason).toContain('9999999')
    expect(observeUnverifiedPolicy.riskFlag).toMatchObject({ kind: 'review', label: 'policy unverified' })

    const observeUnverifiedBinary = evaluatePostReviewGovernance({
      postReview: {
        type: 'post_review',
        prNumber: 313,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        value: 80,
        visionFit: 'Aligned',
        scopeFit: 'Focused',
      },
      floor: containedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: observeConfig,
      ciStatus: 'passed',
      binaryStatusUnknown: true,
      ambiguousBinaryUnverified: true,
    })
    expect(observeUnverifiedBinary.autoMergeAllowed).toBe(false)
    expect(observeUnverifiedBinary.autoMergeDenyReason).toContain('binary file status')
    expect(observeUnverifiedBinary.riskFlag).toMatchObject({ kind: 'review', label: 'binary status unverified' })
  })
})
