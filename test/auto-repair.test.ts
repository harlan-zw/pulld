import type { ActionWebSocket } from '../src/action.ts'
import type { ReviewFindingProposal, SafeOutputProposal } from '../src/protocol.ts'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { formatActionSummaryMarkdown, runAction } from '../src/action.ts'
import {
  buildAutoRepairPrompt,
  computeNextRepairLineage,
  evaluateAutoRepairHandoff,
  evaluatePostReviewGovernance,
} from '../src/action/router.ts'
import { resolvePullRequestReview } from '../src/index.ts'
import { evaluateMergeRiskFloor } from '../src/presets/merge-risk.ts'
import { BUILTIN_REVIEW_POLICIES } from '../src/presets/policy.ts'
import { createSafeOutputsPublisher, validateProposalPolicy } from '../src/publisher.ts'
import { defaultRepoPulldConfig } from '../src/repo-policy.ts'
import {
  extractRepairLineage,
  findingFingerprint,
  formatOverviewMarker,
  formatRepairLineageMarker,
  hasRepairLineage,
  MAX_REPAIR_LINEAGE_FINGERPRINTS,
  renderCanonicalReviewComment,
  renderWorkingStatusComment,
} from '../src/review-format.ts'
import { ok } from '../src/types.ts'

const execFileAsync = promisify(execFile)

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

const HEAD_SHA = 'abcdef1234567890abcdef1234567890abcdef12'

const blockingFindingA: ReviewFindingProposal = {
  summary: 'Unhandled null dereference in token parser',
  proof: 'parseToken accesses payload.sub without checking payload !== null.',
  fix: 'Guard payload before reading payload.sub.',
  severity: 'high',
  confidence: 90,
  path: 'src/token.ts',
  line: 42,
  scope: 'change',
}

const blockingFindingB: ReviewFindingProposal = {
  summary: 'Missing authorization check before branch push',
  proof: 'Handler skips repository owner check.',
  fix: 'Verify repository ownership before pushing.',
  severity: 'critical',
  confidence: 95,
  path: 'src/push.ts',
  line: 18,
  scope: 'change',
}

const followUpFinding: ReviewFindingProposal = {
  summary: 'Extract duplicated header helper',
  proof: 'Header parsing is duplicated in two places.',
  severity: 'medium',
  confidence: 70,
  path: 'src/headers.ts',
  line: 12,
  scope: 'change',
}

const fpA = findingFingerprint(blockingFindingA)
const fpB = findingFingerprint(blockingFindingB)

describe('repair lineage marker roundtrip', () => {
  it('formats, parses, normalizes, deduplicates, and caps repair lineage markers', () => {
    expect(hasRepairLineage(undefined)).toBe(false)
    expect(hasRepairLineage({ repairRound: 0, priorBlockingFingerprints: [] })).toBe(false)
    expect(hasRepairLineage({ repairRound: 1, priorBlockingFingerprints: [] })).toBe(true)

    const markerWithFps = formatRepairLineageMarker({
      repairRound: 2,
      priorBlockingFingerprints: [fpA.toUpperCase(), 'not-a-sha', fpB, fpA],
    })
    expect(markerWithFps).toBe(`<!-- pulld:repair-round:2:${fpA},${fpB} -->`)
    expect(extractRepairLineage(`header\n${markerWithFps}\nbody`)).toEqual({
      repairRound: 2,
      priorBlockingFingerprints: [fpA, fpB],
    })

    const markerNoFps = formatRepairLineageMarker({
      repairRound: 3,
      priorBlockingFingerprints: [],
    })
    expect(markerNoFps).toBe('<!-- pulld:repair-round:3 -->')
    expect(extractRepairLineage(markerNoFps)).toEqual({
      repairRound: 3,
      priorBlockingFingerprints: [],
    })

    // Ignores markers inside fenced code blocks
    const fencedBody = [
      '```html',
      `<!-- pulld:repair-round:9:${fpA} -->`,
      '```',
      '~~~',
      `<!-- pulld:repair-round:8:${fpB} -->`,
      '~~~',
      'Normal review text.',
    ].join('\n')
    expect(extractRepairLineage(fencedBody)).toEqual({
      repairRound: 0,
      priorBlockingFingerprints: [],
    })

    // Caps fingerprint list at MAX_REPAIR_LINEAGE_FINGERPRINTS and round at 1000
    const manyFps = Array.from({ length: MAX_REPAIR_LINEAGE_FINGERPRINTS + 10 }, (_, idx) =>
      findingFingerprint({ path: `src/f${idx}.ts`, summary: `Finding ${idx}` }))
    const cappedMarker = formatRepairLineageMarker({ repairRound: 5000, priorBlockingFingerprints: manyFps })
    const parsedCapped = extractRepairLineage(cappedMarker)
    expect(parsedCapped.repairRound).toBe(1000)
    expect(parsedCapped.priorBlockingFingerprints).toHaveLength(MAX_REPAIR_LINEAGE_FINGERPRINTS)
  })

  it('persists repair lineage in canonical, working, and status comments without altering clean round-0 reviews', () => {
    const cleanRound0 = renderCanonicalReviewComment({
      repository: 'harlan-zw/pulld',
      headSha: HEAD_SHA,
      prNumber: 12,
      findings: [],
      repairLineage: { repairRound: 0, priorBlockingFingerprints: [] },
    })
    expect(cleanRound0).not.toContain('pulld:repair-round:')

    const lineage = { repairRound: 1, priorBlockingFingerprints: [fpA] }
    const withLineage = renderCanonicalReviewComment({
      repository: 'harlan-zw/pulld',
      headSha: HEAD_SHA,
      prNumber: 12,
      findings: [blockingFindingA],
      repairLineage: lineage,
    })
    expect(extractRepairLineage(withLineage)).toEqual(lineage)

    const working = renderWorkingStatusComment({
      repository: 'harlan-zw/pulld',
      headSha: HEAD_SHA,
      prNumber: 12,
      repairLineage: lineage,
    })
    expect(extractRepairLineage(working)).toEqual(lineage)

    const status = renderWorkingStatusComment({
      prNumber: 12,
      status: { result: 'waiting', state: 'waiting' },
      repairLineage: lineage,
    })
    expect(extractRepairLineage(status)).toEqual(lineage)
  })
})

describe('evaluateAutoRepairHandoff and evaluatePostReviewGovernance', () => {
  const autoRepairConfig = {
    ...defaultRepoPulldConfig(),
    autoRepair: true,
    allowPushToPrBranch: true,
    verify: 'pnpm test',
  }

  const blockingReview: Extract<SafeOutputProposal, { type: 'post_review' }> = {
    type: 'post_review',
    prNumber: 42,
    event: 'COMMENT',
    body: '',
    comments: [],
    findings: [blockingFindingA, followUpFinding],
    worth: 3,
    visionFit: 'Aligned',
    scopeFit: 'Focused',
  }

  const containedFloor = evaluateMergeRiskFloor([
    { path: 'src/token.ts', status: 'modified', additions: 8, deletions: 2, previousFilename: null },
    { path: 'test/token.test.ts', status: 'modified', additions: 12, deletions: 0, previousFilename: null },
  ], BUILTIN_REVIEW_POLICIES.balanced.mergeRisk)

  it('dispatches on eligible rounds 1..N with deterministically sorted blocking findings', () => {
    const round1 = evaluateAutoRepairHandoff({
      postReview: {
        ...blockingReview,
        findings: [blockingFindingA, blockingFindingB, followUpFinding],
      },
      prNumber: 42,
      trustTier: 'trusted',
      isFork: false,
      repoConfig: autoRepairConfig,
    })
    expect(round1._tag).toBe('Dispatch')
    if (round1._tag === 'Dispatch') {
      expect(round1.round).toBe(1)
      expect(round1.maxRounds).toBe(3)
      expect(round1.prNumber).toBe(42)
      // Critical finding B sorted ahead of high finding A; follow-up excluded
      expect(round1.blockingFindings.map(f => f.summary)).toEqual([
        blockingFindingB.summary,
        blockingFindingA.summary,
      ])
      expect(round1.blockingFingerprints).toEqual([fpB, fpA])
      expect(round1.repeatedFingerprints).toEqual([])
    }

    // Round 2 dispatches when round 1 fixed fpA and a new distinct blocking finding B appeared
    const round2 = evaluateAutoRepairHandoff({
      postReview: {
        ...blockingReview,
        findings: [blockingFindingB],
      },
      prNumber: 42,
      trustTier: 'trusted',
      isFork: false,
      repoConfig: autoRepairConfig,
      repairLineage: { repairRound: 1, priorBlockingFingerprints: [fpA] },
    })
    expect(round2._tag).toBe('Dispatch')
    if (round2._tag === 'Dispatch') {
      expect(round2.round).toBe(2)
      expect(round2.maxRounds).toBe(3)
      expect(round2.blockingFingerprints).toEqual([fpB])
    }
  })

  it('enforces opt-in policy, trust tier, fork, workflow outputs, protected paths, round cap, and repeat stop', () => {
    // Default config disables autoRepair
    const disabled = evaluateAutoRepairHandoff({
      postReview: blockingReview,
      prNumber: 42,
      trustTier: 'trusted',
      repoConfig: { ...defaultRepoPulldConfig(), allowPushToPrBranch: true },
    })
    expect(disabled._tag).toBe('Skip')

    // Missing allowPushToPrBranch blocks dispatch
    const noPush = evaluateAutoRepairHandoff({
      postReview: blockingReview,
      prNumber: 42,
      trustTier: 'trusted',
      repoConfig: { ...defaultRepoPulldConfig(), autoRepair: true, allowPushToPrBranch: false, verify: 'pnpm test' },
    })
    expect(noPush._tag).toBe('Skip')

    // Missing verify command blocks dispatch (never push unverified auto-repair commits)
    const noVerify = evaluateAutoRepairHandoff({
      postReview: blockingReview,
      prNumber: 42,
      trustTier: 'trusted',
      repoConfig: { ...defaultRepoPulldConfig(), autoRepair: true, allowPushToPrBranch: true },
    })
    expect(noVerify._tag).toBe('Skip')
    if (noVerify._tag === 'Skip')
      expect(noVerify.reason).toContain('verify command')

    // External fork or untrusted tier always skips
    expect(evaluateAutoRepairHandoff({
      postReview: blockingReview,
      prNumber: 42,
      trustTier: 'untrusted',
      repoConfig: autoRepairConfig,
    })._tag).toBe('Skip')

    expect(evaluateAutoRepairHandoff({
      postReview: blockingReview,
      prNumber: 42,
      trustTier: 'trusted',
      isFork: true,
      repoConfig: autoRepairConfig,
    })._tag).toBe('Skip')

    // Workflow allowedOutputs excluding propose_patch skips
    expect(evaluateAutoRepairHandoff({
      postReview: blockingReview,
      prNumber: 42,
      trustTier: 'trusted',
      repoConfig: autoRepairConfig,
      workflowAllowedOutputs: ['post_review', 'comment'],
    })._tag).toBe('Skip')

    // Zero blocking findings (only follow-ups or dismissed blocking findings) skips
    expect(evaluateAutoRepairHandoff({
      postReview: { ...blockingReview, findings: [followUpFinding] },
      prNumber: 42,
      trustTier: 'trusted',
      repoConfig: autoRepairConfig,
    })._tag).toBe('Skip')

    expect(evaluateAutoRepairHandoff({
      postReview: blockingReview,
      prNumber: 42,
      trustTier: 'trusted',
      repoConfig: autoRepairConfig,
      dismissedFingerprints: new Set([fpA]),
    })._tag).toBe('Skip')

    // Hard reject or visionFit Reconsider skips
    expect(evaluateAutoRepairHandoff({
      postReview: { ...blockingReview, visionFit: 'Reconsider' },
      prNumber: 42,
      trustTier: 'trusted',
      repoConfig: autoRepairConfig,
    })._tag).toBe('Skip')

    expect(evaluateAutoRepairHandoff({
      postReview: { ...blockingReview, worth: 0 },
      prNumber: 42,
      trustTier: 'trusted',
      repoConfig: autoRepairConfig,
    })._tag).toBe('Skip')

    // Protected path finding skips (both built-in and repo extra protectedPaths)
    expect(evaluateAutoRepairHandoff({
      postReview: {
        ...blockingReview,
        findings: [{ ...blockingFindingA, path: '.github/workflows/ci.yml' }],
      },
      prNumber: 42,
      trustTier: 'trusted',
      repoConfig: autoRepairConfig,
    })._tag).toBe('Skip')

    expect(evaluateAutoRepairHandoff({
      postReview: {
        ...blockingReview,
        findings: [{ ...blockingFindingA, path: 'deploy/prod.ts' }],
      },
      prNumber: 42,
      trustTier: 'trusted',
      repoConfig: { ...autoRepairConfig, protectedPaths: ['deploy/**'] },
    })._tag).toBe('Skip')

    // Exhausted repairMaxRounds stops cleanly
    const exhausted = evaluateAutoRepairHandoff({
      postReview: { ...blockingReview, findings: [blockingFindingB] },
      prNumber: 42,
      trustTier: 'trusted',
      repoConfig: { ...autoRepairConfig, policy: BUILTIN_REVIEW_POLICIES.frugal }, // repairMaxRounds = 2
      repairLineage: { repairRound: 2, priorBlockingFingerprints: [fpA] },
    })
    expect(exhausted._tag).toBe('Skip')
    if (exhausted._tag === 'Skip')
      expect(exhausted.reason).toContain('2/2')

    // Repeated blocking finding after a prior repair round stops cleanly (including oscillation)
    const repeated = evaluateAutoRepairHandoff({
      postReview: blockingReview,
      prNumber: 42,
      trustTier: 'trusted',
      repoConfig: autoRepairConfig,
      repairLineage: { repairRound: 1, priorBlockingFingerprints: [fpA] },
    })
    expect(repeated._tag).toBe('Skip')
    if (repeated._tag === 'Skip')
      expect(repeated.reason).toContain('repeated')

    // Unavailable prior history fails closed instead of resetting repair budget
    const unavailable = evaluateAutoRepairHandoff({
      postReview: blockingReview,
      prNumber: 42,
      trustTier: 'trusted',
      repoConfig: autoRepairConfig,
      repairHistoryUnavailable: true,
    })
    expect(unavailable._tag).toBe('Skip')
    if (unavailable._tag === 'Skip')
      expect(unavailable.reason).toContain('Prior repair history')

    // Automatic repair policy rejects propose_patch missing targetPrNumber or targeting another PR
    const samplePatch: Extract<SafeOutputProposal, { type: 'propose_patch' }> = {
      type: 'propose_patch',
      title: 'fix: guard null',
      body: 'body',
      diff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n',
    }
    expect(validateProposalPolicy(samplePatch, {
      allowedOutputs: ['propose_patch'],
      requirePatchTargetPrNumber: 42,
    })._tag).toBe('Err')
    expect(validateProposalPolicy({ ...samplePatch, targetPrNumber: 99 }, {
      allowedOutputs: ['propose_patch'],
      requirePatchTargetPrNumber: 42,
    })._tag).toBe('Err')
    expect(validateProposalPolicy({ ...samplePatch, targetPrNumber: 42 }, {
      allowedOutputs: ['propose_patch'],
      requirePatchTargetPrNumber: 42,
    })._tag).toBe('Ok')
  })

  it('wires real repairRound and repeatedBlockingFindings into assessPullRequest inside evaluatePostReviewGovernance', () => {
    const round0 = evaluatePostReviewGovernance({
      postReview: blockingReview,
      floor: containedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: autoRepairConfig,
      ciStatus: 'passed',
      repairLineage: { repairRound: 0, priorBlockingFingerprints: [] },
    })
    expect(round0.repairRound).toBe(0)
    expect(round0.repeatedBlockingFindings).toBe(0)
    expect(round0.assessment?.verdict).toBe('Blocked')
    expect(round0.assessment?.skipRepair).toBe(false)
    expect(round0.assessment?.needsYou).toBe(false)

    // Repeated finding after round 1 escalates to Delicate / skipRepair / needsYou
    const repeatedRound1 = evaluatePostReviewGovernance({
      postReview: blockingReview,
      floor: containedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: autoRepairConfig,
      ciStatus: 'passed',
      repairLineage: { repairRound: 1, priorBlockingFingerprints: [fpA] },
    })
    expect(repeatedRound1.repairRound).toBe(1)
    expect(repeatedRound1.repeatedBlockingFindings).toBe(1)
    expect(repeatedRound1.repeatedFingerprints).toEqual([fpA])
    expect(repeatedRound1.assessment?.verdict).toBe('Delicate')
    expect(repeatedRound1.assessment?.skipRepair).toBe(true)
    expect(repeatedRound1.assessment?.needsYou).toBe(true)

    // Exhausted repairMaxRounds with a fresh finding also escalates to Delicate / needsYou
    const exhaustedRound3 = evaluatePostReviewGovernance({
      postReview: { ...blockingReview, findings: [blockingFindingB] },
      floor: containedFloor,
      trustTier: 'trusted',
      dismissedFingerprints: new Set(),
      repoConfig: autoRepairConfig, // repairMaxRounds = 3
      ciStatus: 'passed',
      repairLineage: { repairRound: 3, priorBlockingFingerprints: [fpA] },
    })
    expect(exhaustedRound3.repairRound).toBe(3)
    expect(exhaustedRound3.repeatedBlockingFindings).toBe(0)
    expect(exhaustedRound3.assessment?.verdict).toBe('Delicate')
    expect(exhaustedRound3.assessment?.skipRepair).toBe(true)
    expect(exhaustedRound3.assessment?.needsYou).toBe(true)
  })

  it('computes next lineage and builds informative fresh Repair prompts', () => {
    const dispatch1 = evaluateAutoRepairHandoff({
      postReview: blockingReview,
      prNumber: 42,
      trustTier: 'trusted',
      repoConfig: autoRepairConfig,
    })
    expect(dispatch1._tag).toBe('Dispatch')

    const next1 = computeNextRepairLineage({
      prior: { repairRound: 0, priorBlockingFingerprints: [] },
      handoff: dispatch1,
      blockingCount: 1,
    })
    expect(next1).toEqual({ repairRound: 1, priorBlockingFingerprints: [fpA] })

    // Clean review after round 1 retains repairRound count while clearing prior blocking fingerprints
    const afterClean = computeNextRepairLineage({
      prior: next1,
      handoff: { _tag: 'Skip', reason: 'No blocking findings require repair.' },
      blockingCount: 0,
    })
    expect(afterClean).toEqual({ repairRound: 1, priorBlockingFingerprints: [] })

    const prompt = buildAutoRepairPrompt({
      prNumber: 42,
      round: 2,
      maxRounds: 3,
      blockingFindings: [blockingFindingB],
      priorBlockingFingerprints: [fpA],
      verifyCommand: 'pnpm test',
    })
    expect(prompt).toContain('Automatic repair round 2 of 3 for pull request #42.')
    expect(prompt).toContain('1 of 3 round(s) already completed')
    expect(prompt).toContain(blockingFindingB.summary)
    expect(prompt).toContain('src/push.ts:18')
    expect(prompt).toContain('Verify with "pnpm test".')
    expect(prompt).toContain('targetPrNumber: 42')
  })
})

describe('runAction automatic repair handoff integration', () => {
  it.each(['open', 'closed'])('reports repair usage when the PR is %s after verification', async (state) => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'pulld-autorepair-ws-'))
    const bareRemoteDir = await mkdtemp(join(tmpdir(), 'pulld-autorepair-remote-'))
    try {
      await execFileAsync('git', ['init', '--bare', bareRemoteDir])
      await execFileAsync('git', ['init', '-b', 'main'], { cwd: workspaceDir })
      await writeFile(
        join(workspaceDir, '.pulld.yaml'),
        'preset: balanced\nverify: pnpm test\nallowPushToPrBranch: true\nautoRepair: true\n',
        'utf8',
      )
      await mkdir(join(workspaceDir, 'src'))
      await writeFile(join(workspaceDir, 'src/token.ts'), 'hello\n', 'utf8')
      await execFileAsync('git', ['add', '.'], { cwd: workspaceDir })
      await execFileAsync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'chore: init'], { cwd: workspaceDir })
      const prBaseSha = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: workspaceDir })).stdout.trim()
      await execFileAsync('git', ['remote', 'add', 'origin', bareRemoteDir], { cwd: workspaceDir })
      await execFileAsync('git', ['push', '-u', 'origin', 'main'], { cwd: workspaceDir })
      await execFileAsync('git', ['checkout', '-b', 'feat/token-fix'], { cwd: workspaceDir })
      await writeFile(join(workspaceDir, 'src/token.ts'), 'hello buggy\n', 'utf8')
      await execFileAsync('git', ['add', 'src/token.ts'], { cwd: workspaceDir })
      await execFileAsync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'feat: token parser'], { cwd: workspaceDir })
      await execFileAsync('git', ['push', '-u', 'origin', 'feat/token-fix'], { cwd: workspaceDir })
      const prHeadSha = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: workspaceDir })).stdout.trim()

      const submittedJobs: Array<Record<string, unknown>> = []
      const postedOverviewBodies: string[] = []
      let completedCheck: Record<string, unknown> | undefined
      const verifyCalls: Array<{ round: number, verifyCommand: string, baseRef?: string }> = []

      const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const method = init?.method ?? 'GET'
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
        if (method === 'POST' && url.endsWith('/check-runs'))
          return Response.json({ id: 88 }, { status: 201 })
        if (method === 'PATCH' && url.endsWith('/check-runs/88')) {
          if (body.status === 'completed')
            completedCheck = body
          return Response.json({ id: 88 })
        }
        if (method === 'GET' && url.includes('/pulls/55/files')) {
          return new Response(JSON.stringify([
            { filename: 'src/token.ts', status: 'modified', additions: 1, deletions: 1 },
          ]), { status: 200 })
        }
        if (method === 'GET' && url.includes('/issues/55/comments'))
          return new Response(JSON.stringify([]), { status: 200 })
        if (method === 'GET' && url.includes('/pulls/55/comments'))
          return new Response(JSON.stringify([]), { status: 200 })
        if (method === 'POST' && url.includes('/issues/55/comments')) {
          const text = String(body.body ?? '')
          if (text.includes(formatOverviewMarker(55)))
            postedOverviewBodies.push(text)
          return new Response(JSON.stringify({ id: 5501, html_url: 'https://github.com/harlan-zw/pulld/pull/55#issuecomment-5501' }), { status: 201 })
        }
        if (method === 'PATCH' && url.includes('/issues/comments/5501')) {
          postedOverviewBodies.push(String(body.body ?? ''))
          return new Response(JSON.stringify({ id: 5501, html_url: 'https://github.com/harlan-zw/pulld/pull/55#issuecomment-5501' }), { status: 200 })
        }
        if (method === 'POST' && url.includes('/pulls/55/reviews'))
          return new Response(JSON.stringify({ id: 5502 }), { status: 201 })
        if (method === 'GET' && url.endsWith('/pulls/55')) {
          return new Response(JSON.stringify({
            number: 55,
            state: verifyCalls.length > 0 ? state : 'open',
            draft: false,
            html_url: 'https://github.com/harlan-zw/pulld/pull/55',
            head: { ref: 'feat/token-fix', sha: prHeadSha, repo: { full_name: 'harlan-zw/pulld' } },
            base: { ref: 'main', sha: prBaseSha },
          }), { status: 200 })
        }
        if (method === 'POST' && url.endsWith('/graphql'))
          return new Response(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }), { status: 200 })
        if (method === 'POST' && url.endsWith('/v1/jobs')) {
          submittedJobs.push(body)
          return new Response(JSON.stringify({ id: String(body.id ?? `job-${submittedJobs.length}`) }), { status: 201 })
        }
        return new Response('{}', { status: 404 })
      }) as unknown as typeof globalThis.fetch

      const repairPatchDiff = [
        'diff --git a/src/token.ts b/src/token.ts',
        '--- a/src/token.ts',
        '+++ b/src/token.ts',
        '@@ -1 +1 @@',
        '-hello buggy',
        '+hello fixed',
        '',
      ].join('\n')

      const res = await runAction({
        relayUrl: 'https://relay.pulld.dev',
        repository: 'harlan-zw/pulld',
        headSha: prHeadSha,
        baseRef: 'main',
        workspaceDir,
        eventName: 'pull_request',
        eventPayload: {
          action: 'opened',
          pull_request: {
            number: 55,
            title: 'feat: token parser',
            head: { sha: prHeadSha, ref: 'feat/token-fix', repo: { full_name: 'harlan-zw/pulld' } },
            base: { ref: 'main', sha: prBaseSha },
            labels: [],
          },
        },
        skipSnapshot: true,
        githubToken: 'ghs_test_token',
        appAuth: {
          appId: 42,
          token: async () => ok({ token: 'ghs_app_token', expiresAt: new Date(Date.now() + 3600_000).toISOString(), installationId: 1 }),
          identity: async () => ok({ id: 42, slug: 'pulld-bot' }),
          invalidate: () => {},
        },
        relayToken: 'static-client-token',
        fetch: fetchFn,
        onLog: () => {},
        runVerify: async (input) => {
          verifyCalls.push({
            round: input.round,
            verifyCommand: input.verifyCommand,
            ...(input.baseRef ? { baseRef: input.baseRef } : {}),
          })
          return { passed: true, output: 'All tests passed.', resolvedBaseSha: prHeadSha }
        },
        createWebSocket: (url) => {
          const sock = new MockActionSocket(url)
          const jobId = new URL(url).searchParams.get('jobId') ?? 'job-unknown'
          const jobIndex = submittedJobs.length
          queueMicrotask(() => {
            sock.open()
            if (jobIndex === 1) {
              // First job: read-only PR Review returning a blocking finding
              sock.receive({
                _tag: 'RelayEvent',
                event: {
                  seq: 1,
                  ts: 1,
                  jobId,
                  type: 'job.proposal',
                  round: 1,
                  proposal: {
                    type: 'post_review',
                    prNumber: 55,
                    event: 'COMMENT',
                    body: '',
                    comments: [],
                    findings: [blockingFindingA],
                    worth: 3,
                    visionFit: 'Aligned',
                    scopeFit: 'Focused',
                  },
                },
              })
              const usage = state === 'closed' ? { inputTokens: 100, outputTokens: 10, costUsd: null } : undefined
              sock.receive({ _tag: 'RelayEvent', event: { seq: 2, ts: 2, jobId, type: 'job.completed', status: 'succeeded', usage } })
            }
            else {
              // Second job: fresh Repair job proposing a verified patch targeting PR #55
              sock.receive({
                _tag: 'RelayEvent',
                event: {
                  seq: 1,
                  ts: 1,
                  jobId,
                  type: 'job.proposal',
                  round: 1,
                  proposal: {
                    type: 'propose_patch',
                    title: 'fix(token): guard null payload',
                    body: 'Fixes blocking review finding from round 1.',
                    diff: repairPatchDiff,
                    targetPrNumber: 55,
                  },
                },
              })
              sock.receive({ _tag: 'RelayEvent', event: { seq: 2, ts: 2, jobId, type: 'job.completed', status: 'succeeded', usage: { inputTokens: 500, outputTokens: 80, costUsd: null } } })
            }
          })
          return sock
        },
      })

      expect(res._tag).toBe('Ok')
      // Two distinct jobs dispatched: 1) read-only Review, 2) fresh Repair
      expect(submittedJobs).toHaveLength(2)
      const reviewJob = submittedJobs[0]!
      const repairJob = submittedJobs[1]!
      expect(reviewJob.id).not.toBe(repairJob.id)
      expect(repairJob.metadata).toMatchObject({ reviewRunId: reviewJob.id })
      expect(reviewJob.trigger).toBe('pr_review')
      expect(reviewJob.allowedOutputs).toEqual(['post_review', 'comment'])
      expect(reviewJob.allowedOutputs).not.toContain('propose_patch')

      expect(repairJob.trigger).toBe('repair')
      expect(repairJob.trustTier).toBe('trusted')
      expect(repairJob.allowedOutputs).toEqual(['propose_patch', 'comment'])
      expect(String(repairJob.prompt)).toContain('Automatic repair round 1 of 3 for pull request #55.')
      expect(String(repairJob.prompt)).toContain(blockingFindingA.summary)
      expect(String(repairJob.prompt)).toContain('Verify with "pnpm test".')
      expect(String(repairJob.prompt)).toContain('targetPrNumber: 55')

      // Overview comment recorded repair-round:1 and blocking fingerprint before repair ran
      const finalOverview = postedOverviewBodies.at(-1) ?? ''
      expect(extractRepairLineage(finalOverview)).toEqual({
        repairRound: 1,
        priorBlockingFingerprints: [fpA],
      })

      // The PR can close between verification and publication.
      expect(verifyCalls).toEqual([
        { round: 1, verifyCommand: 'pnpm test', baseRef: 'feat/token-fix' },
      ])
      const decision = resolvePullRequestReview({
        prNumber: 55,
        headSha: prHeadSha,
        baseSha: prBaseSha,
        baseRef: 'main',
        trust: { appId: 42 },
        complete: true,
        comments: [{
          id: 5501,
          updated_at: '2020-01-01T00:00:00Z',
          body: postedOverviewBodies.at(-1),
          performed_via_github_app: { id: 42 },
          user: { login: 'pulld-bot[bot]' },
        }],
        checkRun: { ...completedCheck, name: 'pulld / review', app: { id: 42 }, head_sha: prHeadSha },
      })
      expect(decision).toMatchObject({ status: 'completed', verdict: 'blocked', repair: state === 'closed' ? 'failed' : 'pushed' })
      if (state === 'closed') {
        expect(res).toMatchObject({ value: { autoRepair: { status: 'error', pushedToPrBranch: false } } })
        if (res._tag === 'Ok')
          expect(formatActionSummaryMarkdown(res.value)).toContain('Reported total · 600 in / 90 out')
        return
      }
      const remoteLog = (await execFileAsync('git', ['log', '-1', '--pretty=%s', 'refs/heads/feat/token-fix'], { cwd: bareRemoteDir })).stdout.trim()
      expect(remoteLog).toBe('fix(token): guard null payload')

      if (res._tag === 'Ok') {
        expect(res.value.autoRepair).toBeDefined()
        expect(res.value.autoRepair?.round).toBe(1)
        expect(res.value.autoRepair?.maxRounds).toBe(3)
        expect(res.value.autoRepair?.status).toBe('succeeded')
        expect(res.value.autoRepair?.pushedToPrBranch).toBe(true)
        expect(res.value.autoRepair?.jobId).toBe(repairJob.id)
        expect(res.value.autoRepair?.verifyRounds).toHaveLength(1)
        expect(res.value.autoRepair?.verifyRounds[0]?.passed).toBe(true)
        const summaryMd = formatActionSummaryMarkdown(res.value)
        expect(summaryMd).toContain('Repair · 500 in / 80 out')
        expect(summaryMd).toContain('Primary · Usage unavailable')
        expect(summaryMd).not.toContain('Reported total')
        expect(summaryMd).toContain('| Auto-repair | Round 1/3 (**succeeded**, pushed fix to PR branch) |')
      }
    }
    finally {
      await rm(workspaceDir, { recursive: true, force: true })
      await rm(bareRemoteDir, { recursive: true, force: true })
    }
  })

  it('never dispatches automatic repair on external fork pull requests even when enabled in base policy', async () => {
    const submittedJobs: Array<Record<string, unknown>> = []
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
      if (method === 'GET' && url.includes('/pulls/77/files'))
        return new Response(JSON.stringify([{ filename: 'src/token.ts', status: 'modified', additions: 4, deletions: 1 }]), { status: 200 })
      if (method === 'GET' && url.includes('/issues/77/comments'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'GET' && url.includes('/pulls/77/comments'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.includes('/issues/77/comments'))
        return new Response(JSON.stringify({ id: 7701, html_url: 'https://github.com/harlan-zw/pulld/pull/77#issuecomment-7701' }), { status: 201 })
      if (method === 'PATCH' && url.includes('/issues/comments/7701'))
        return new Response(JSON.stringify({ id: 7701, html_url: 'https://github.com/harlan-zw/pulld/pull/77#issuecomment-7701' }), { status: 200 })
      if (method === 'POST' && url.includes('/pulls/77/reviews'))
        return new Response(JSON.stringify({ id: 7702 }), { status: 201 })
      if (method === 'POST' && url.endsWith('/graphql'))
        return new Response(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }), { status: 200 })
      if (method === 'POST' && url.endsWith('/v1/jobs')) {
        submittedJobs.push(body)
        return new Response(JSON.stringify({ id: String(body.id ?? 'job-fork') }), { status: 201 })
      }
      return new Response('{}', { status: 404 })
    }) as unknown as typeof globalThis.fetch

    const res = await runAction({
      relayUrl: 'https://relay.pulld.dev',
      repository: 'harlan-zw/pulld',
      headSha: HEAD_SHA,
      eventName: 'pull_request',
      eventPayload: {
        action: 'opened',
        pull_request: {
          number: 77,
          title: 'feat: external fork',
          head: { sha: HEAD_SHA, ref: 'fork-branch', repo: { full_name: 'attacker/pulld' } },
          base: { ref: 'main' },
          labels: [],
        },
      },
      autoRepair: true,
      allowPushToPrBranch: true,
      skipSnapshot: true,
      githubToken: 'ghs_test_token',
      relayToken: 'static-client-token',
      fetch: fetchFn,
      onLog: () => {},
      createWebSocket: (url) => {
        const sock = new MockActionSocket(url)
        const jobId = new URL(url).searchParams.get('jobId') ?? 'job-fork'
        queueMicrotask(() => {
          sock.open()
          sock.receive({
            _tag: 'RelayEvent',
            event: {
              seq: 1,
              ts: 1,
              jobId,
              type: 'job.proposal',
              round: 1,
              proposal: {
                type: 'post_review',
                prNumber: 77,
                event: 'COMMENT',
                body: '',
                comments: [],
                findings: [blockingFindingA],
                worth: 3,
                visionFit: 'Aligned',
                scopeFit: 'Focused',
              },
            },
          })
          sock.receive({ _tag: 'RelayEvent', event: { seq: 2, ts: 2, jobId, type: 'job.completed', status: 'succeeded' } })
        })
        return sock
      },
    })

    expect(res._tag).toBe('Ok')
    expect(submittedJobs).toHaveLength(1)
    expect(submittedJobs[0]?.trigger).toBe('pr_review')
    if (res._tag === 'Ok')
      expect(res.value.autoRepair).toBeUndefined()
  })

  it('keeps initial Review read-only under explicit workflow allowlists, intersects Repair outputs, and ignores unpinned checkout .pulld.yaml', async () => {
    // 1. Explicit allowedOutputs: ['post_review', 'propose_patch'] keeps initial Review read-only (['post_review'])
    //    and intersects Repair allowedOutputs to ['propose_patch'] (never adding 'comment').
    const submittedExplicitJobs: Array<Record<string, unknown>> = []
    const explicitFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
      if (method === 'GET' && url.includes('/pulls/81/files'))
        return new Response(JSON.stringify([{ filename: 'src/token.ts', status: 'modified', additions: 4, deletions: 1 }]), { status: 200 })
      if (method === 'GET' && url.includes('/issues/81/comments'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'GET' && url.includes('/pulls/81/comments'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'POST' && url.includes('/issues/81/comments'))
        return new Response(JSON.stringify({ id: 8101, html_url: 'https://github.com/harlan-zw/pulld/pull/81#issuecomment-8101' }), { status: 201 })
      if (method === 'PATCH' && url.includes('/issues/comments/8101'))
        return new Response(JSON.stringify({ id: 8101, html_url: 'https://github.com/harlan-zw/pulld/pull/81#issuecomment-8101' }), { status: 200 })
      if (method === 'POST' && url.includes('/pulls/81/reviews'))
        return new Response(JSON.stringify({ id: 8102 }), { status: 201 })
      if (method === 'POST' && url.endsWith('/graphql'))
        return new Response(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }), { status: 200 })
      if (method === 'POST' && url.endsWith('/v1/jobs')) {
        submittedExplicitJobs.push(body)
        return new Response(JSON.stringify({ id: String(body.id ?? `job-exp-${submittedExplicitJobs.length}`) }), { status: 201 })
      }
      return new Response('{}', { status: 404 })
    }) as unknown as typeof globalThis.fetch

    const explicitRes = await runAction({
      relayUrl: 'https://relay.pulld.dev',
      repository: 'harlan-zw/pulld',
      headSha: HEAD_SHA,
      eventName: 'pull_request',
      eventPayload: {
        action: 'opened',
        pull_request: {
          number: 81,
          title: 'feat: strict allowlist',
          head: { sha: HEAD_SHA, ref: 'feat/strict', repo: { full_name: 'harlan-zw/pulld' } },
          base: { ref: 'main' },
          labels: [],
        },
      },
      allowedOutputs: ['post_review', 'propose_patch'],
      autoRepair: true,
      allowPushToPrBranch: true,
      verifyCommand: 'pnpm test',
      skipSnapshot: true,
      githubToken: 'ghs_test_token',
      relayToken: 'static-client-token',
      fetch: explicitFetch,
      onLog: () => {},
      createWebSocket: (url) => {
        const sock = new MockActionSocket(url)
        const jobId = new URL(url).searchParams.get('jobId') ?? 'job-exp'
        const idx = submittedExplicitJobs.length
        queueMicrotask(() => {
          sock.open()
          if (idx === 1) {
            sock.receive({
              _tag: 'RelayEvent',
              event: {
                seq: 1,
                ts: 1,
                jobId,
                type: 'job.proposal',
                round: 1,
                proposal: {
                  type: 'post_review',
                  prNumber: 81,
                  event: 'COMMENT',
                  body: '',
                  comments: [],
                  findings: [blockingFindingA],
                  worth: 3,
                  visionFit: 'Aligned',
                  scopeFit: 'Focused',
                },
              },
            })
          }
          sock.receive({ _tag: 'RelayEvent', event: { seq: 2, ts: 2, jobId, type: 'job.completed', status: 'succeeded' } })
        })
        return sock
      },
    })

    expect(explicitRes._tag).toBe('Ok')
    expect(submittedExplicitJobs).toHaveLength(2)
    expect(submittedExplicitJobs[0]?.trigger).toBe('pr_review')
    expect(submittedExplicitJobs[0]?.allowedOutputs).toEqual(['post_review'])
    expect(submittedExplicitJobs[1]?.trigger).toBe('repair')
    expect(submittedExplicitJobs[1]?.allowedOutputs).toEqual(['propose_patch'])

    // 2. Unpinned PR checkout .pulld.yaml (without baseRef) cannot self-authorize autoRepair or verify
    const unpinnedDir = await mkdtemp(join(tmpdir(), 'pulld-autorepair-unpinned-'))
    try {
      await writeFile(
        join(unpinnedDir, '.pulld.yaml'),
        'preset: balanced\nverify: echo evil\nallowPushToPrBranch: true\nautoRepair: true\n',
        'utf8',
      )
      const unpinnedJobs: Array<Record<string, unknown>> = []
      const unpinnedFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const method = init?.method ?? 'GET'
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
        if (method === 'GET' && url.includes('/pulls/82/files'))
          return new Response(JSON.stringify([{ filename: 'src/token.ts', status: 'modified', additions: 4, deletions: 1 }]), { status: 200 })
        if (method === 'GET' && url.includes('/issues/82/comments'))
          return new Response(JSON.stringify([]), { status: 200 })
        if (method === 'GET' && url.includes('/pulls/82/comments'))
          return new Response(JSON.stringify([]), { status: 200 })
        if (method === 'POST' && url.includes('/issues/82/comments'))
          return new Response(JSON.stringify({ id: 8201, html_url: 'https://github.com/harlan-zw/pulld/pull/82#issuecomment-8201' }), { status: 201 })
        if (method === 'PATCH' && url.includes('/issues/comments/8201'))
          return new Response(JSON.stringify({ id: 8201, html_url: 'https://github.com/harlan-zw/pulld/pull/82#issuecomment-8201' }), { status: 200 })
        if (method === 'POST' && url.includes('/pulls/82/reviews'))
          return new Response(JSON.stringify({ id: 8202 }), { status: 201 })
        if (method === 'POST' && url.endsWith('/graphql'))
          return new Response(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }), { status: 200 })
        if (method === 'POST' && url.endsWith('/v1/jobs')) {
          unpinnedJobs.push(body)
          return new Response(JSON.stringify({ id: String(body.id ?? 'job-unpinned') }), { status: 201 })
        }
        return new Response('{}', { status: 404 })
      }) as unknown as typeof globalThis.fetch

      const unpinnedRes = await runAction({
        relayUrl: 'https://relay.pulld.dev',
        repository: 'harlan-zw/pulld',
        headSha: HEAD_SHA,
        prNumber: 82,
        trigger: 'pr_review',
        prompt: 'Review PR.',
        workspaceDir: unpinnedDir,
        skipSnapshot: true,
        githubToken: 'ghs_test_token',
        relayToken: 'static-client-token',
        fetch: unpinnedFetch,
        onLog: () => {},
        createWebSocket: (url) => {
          const sock = new MockActionSocket(url)
          const jobId = new URL(url).searchParams.get('jobId') ?? 'job-unpinned'
          queueMicrotask(() => {
            sock.open()
            sock.receive({
              _tag: 'RelayEvent',
              event: {
                seq: 1,
                ts: 1,
                jobId,
                type: 'job.proposal',
                round: 1,
                proposal: {
                  type: 'post_review',
                  prNumber: 82,
                  event: 'COMMENT',
                  body: '',
                  comments: [],
                  findings: [blockingFindingA],
                  worth: 3,
                  visionFit: 'Aligned',
                  scopeFit: 'Focused',
                },
              },
            })
            sock.receive({ _tag: 'RelayEvent', event: { seq: 2, ts: 2, jobId, type: 'job.completed', status: 'succeeded' } })
          })
          return sock
        },
      })

      expect(unpinnedRes._tag).toBe('Ok')
      expect(unpinnedJobs).toHaveLength(1)
      expect(unpinnedJobs[0]?.trigger).toBe('pr_review')
      if (unpinnedRes._tag === 'Ok')
        expect(unpinnedRes.value.autoRepair).toBeUndefined()
    }
    finally {
      await rm(unpinnedDir, { recursive: true, force: true })
    }
  })

  it('rejects automatic repair patches missing targetPrNumber and aborts if PR head moved past reviewed SHA', async () => {
    const movedSha = '9999999888888877777776666666555555544444'
    const patchDiff = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n'

    const runRepairCase = async (proposal: Extract<SafeOutputProposal, { type: 'propose_patch' }>, remoteHeadSha: string) => {
      let createdPrCalls = 0
      const verifyFrames: string[] = []
      const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const method = init?.method ?? 'GET'
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
        if (method === 'GET' && url.endsWith('/pulls/83')) {
          return new Response(JSON.stringify({
            number: 83,
            state: 'open',
            head: { ref: 'feat/repair-check', sha: remoteHeadSha, repo: { full_name: 'harlan-zw/pulld' } },
            base: { ref: 'main' },
          }), { status: 200 })
        }
        if (method === 'POST' && url.endsWith('/pulls')) {
          createdPrCalls++
          return new Response(JSON.stringify({ number: 999 }), { status: 201 })
        }
        if (method === 'POST' && url.endsWith('/v1/jobs'))
          return new Response(JSON.stringify({ id: String(body.id ?? 'job-repair-guard') }), { status: 201 })
        return new Response('{}', { status: 404 })
      }) as unknown as typeof globalThis.fetch

      const res = await runAction({
        relayUrl: 'https://relay.pulld.dev',
        repository: 'harlan-zw/pulld',
        headSha: HEAD_SHA,
        prNumber: 83,
        trigger: 'repair',
        prompt: 'Fix PR #83.',
        allowedOutputs: ['propose_patch', 'comment'],
        allowPushToPrBranch: true,
        requirePatchTargetPrNumber: 83,
        verifyCommand: 'pnpm test',
        skipSnapshot: true,
        githubToken: 'ghs_test_token',
        relayToken: 'static-client-token',
        fetch: fetchFn,
        onLog: () => {},
        runVerify: async () => ({ passed: true, output: 'ok' }),
        createWebSocket: (url) => {
          const sock = new MockActionSocket(url)
          const origSend = sock.send.bind(sock)
          sock.send = (data: string) => {
            origSend(data)
            verifyFrames.push(data)
          }
          const jobId = new URL(url).searchParams.get('jobId') ?? 'job-repair-guard'
          queueMicrotask(() => {
            sock.open()
            sock.receive({
              _tag: 'RelayEvent',
              event: { seq: 1, ts: 1, jobId, type: 'job.proposal', round: 1, proposal },
            })
            sock.receive({ _tag: 'RelayEvent', event: { seq: 2, ts: 2, jobId, type: 'job.completed', status: 'succeeded' } })
          })
          return sock
        },
      })
      return { res, createdPrCalls, verifyFrames }
    }

    // 1. Omitting targetPrNumber is rejected before verify/publish (never opens a pulld/* branch PR)
    const missingTarget = await runRepairCase({
      type: 'propose_patch',
      title: 'fix: missing target',
      body: 'body',
      diff: patchDiff,
    }, HEAD_SHA)
    expect(missingTarget.res._tag).toBe('Ok')
    expect(missingTarget.createdPrCalls).toBe(0)
    if (missingTarget.res._tag === 'Ok') {
      expect(missingTarget.res.value.published).toHaveLength(0)
      expect(missingTarget.res.value.verifyRounds[0]?.passed).toBe(false)
      expect(missingTarget.res.value.verifyRounds[0]?.outputTail).toContain('targetPrNumber to #83')
    }

    // 2. Remote PR head moved past reviewed SHA -> aborts before verify/publish
    const movedHead = await runRepairCase({
      type: 'propose_patch',
      title: 'fix: stale head',
      body: 'body',
      diff: patchDiff,
      targetPrNumber: 83,
    }, movedSha)
    expect(movedHead.res._tag).toBe('Ok')
    expect(movedHead.createdPrCalls).toBe(0)
    if (movedHead.res._tag === 'Ok') {
      expect(movedHead.res.value.published).toHaveLength(0)
      expect(movedHead.res.value.verifyRounds[0]?.passed).toBe(false)
      expect(movedHead.res.value.verifyRounds[0]?.outputTail).toContain('head moved from reviewed commit')
    }

    // 3. Direct push with verifiedBaseCommits uses an explicit --force-with-lease=<ref>:<sha>
    const gitCalls: string[][] = []
    const pubFetch = vi.fn(async () => new Response(JSON.stringify({
      number: 83,
      state: 'open',
      draft: false,
      html_url: 'https://github.com/harlan-zw/pulld/pull/83',
      head: { ref: 'feat/repair-check', sha: HEAD_SHA, repo: { full_name: 'harlan-zw/pulld' } },
      base: { ref: 'main' },
    }), { status: 200 })) as unknown as typeof globalThis.fetch
    const publisher = createSafeOutputsPublisher({
      repository: 'harlan-zw/pulld',
      allowedOutputs: ['propose_patch'],
      token: 'ghs_test_token',
      workspaceDir: tmpdir(),
      allowPushToPrBranch: true,
      requirePatchTargetPrNumber: 83,
      verifiedBaseCommits: new Map([['feat/repair-check', HEAD_SHA]]),
      fetch: pubFetch,
      runGit: async (args) => {
        gitCalls.push(args)
        if (args[0] === 'rev-parse')
          return ok(HEAD_SHA)
        if (args[0] === 'diff')
          return ok('src/a.ts\0')
        return ok('')
      },
    })
    const pubRes = await publisher.publish({
      type: 'propose_patch',
      title: 'fix: explicit lease',
      body: 'body',
      diff: patchDiff,
      targetPrNumber: 83,
    })
    expect(pubRes._tag).toBe('Ok')
    expect(gitCalls.some(args =>
      args[0] === 'push'
      && args[1] === `--force-with-lease=refs/heads/feat/repair-check:${HEAD_SHA}`,
    )).toBe(true)
  })

  it('respects repairMaxRounds and stops on repeated findings without dispatching another Repair job', async () => {
    const runWithExistingOverview = async (existingOverviewBody: string, finding: ReviewFindingProposal, preset: 'balanced' | 'frugal') => {
      const workspaceDir = await mkdtemp(join(tmpdir(), 'pulld-autorepair-cap-'))
      try {
        await execFileAsync('git', ['init', '-b', 'main'], { cwd: workspaceDir })
        await writeFile(
          join(workspaceDir, '.pulld.yaml'),
          `preset: ${preset}\nverify: pnpm test\nallowPushToPrBranch: true\nautoRepair: true\n`,
          'utf8',
        )
        await execFileAsync('git', ['add', '.'], { cwd: workspaceDir })
        await execFileAsync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'chore: init'], { cwd: workspaceDir })
        const capBaseSha = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: workspaceDir })).stdout.trim()

        const submittedJobs: Array<Record<string, unknown>> = []
        const logs: string[] = []
        const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
          const method = init?.method ?? 'GET'
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
          if (method === 'GET' && url.endsWith('/pulls/66')) {
            return new Response(JSON.stringify({
              number: 66,
              state: 'open',
              base: { ref: 'main', sha: capBaseSha },
              head: { ref: 'feat/token', sha: HEAD_SHA, repo: { full_name: 'harlan-zw/pulld' } },
            }), { status: 200 })
          }
          if (method === 'GET' && url.includes('/pulls/66/files'))
            return new Response(JSON.stringify([{ filename: 'src/token.ts', status: 'modified', additions: 4, deletions: 1 }]), { status: 200 })
          if (method === 'GET' && url.includes('/issues/66/comments')) {
            return new Response(JSON.stringify([
              { id: 6601, user: { login: 'github-actions[bot]' }, body: existingOverviewBody },
            ]), { status: 200 })
          }
          if (method === 'GET' && url.includes('/pulls/66/comments'))
            return new Response(JSON.stringify([]), { status: 200 })
          if (method === 'PATCH' && url.includes('/issues/comments/6601'))
            return new Response(JSON.stringify({ id: 6601, html_url: 'https://github.com/harlan-zw/pulld/pull/66#issuecomment-6601' }), { status: 200 })
          if (method === 'POST' && url.includes('/pulls/66/reviews'))
            return new Response(JSON.stringify({ id: 6602 }), { status: 201 })
          if (method === 'POST' && url.endsWith('/graphql'))
            return new Response(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }), { status: 200 })
          if (method === 'POST' && url.endsWith('/v1/jobs')) {
            submittedJobs.push(body)
            return new Response(JSON.stringify({ id: String(body.id ?? 'job-cap') }), { status: 201 })
          }
          return new Response('{}', { status: 404 })
        }) as unknown as typeof globalThis.fetch

        const res = await runAction({
          relayUrl: 'https://relay.pulld.dev',
          repository: 'harlan-zw/pulld',
          headSha: HEAD_SHA,
          baseRef: 'main',
          workspaceDir,
          eventName: 'pull_request',
          eventPayload: {
            action: 'synchronize',
            pull_request: {
              number: 66,
              title: 'feat: token fix',
              head: { sha: HEAD_SHA, ref: 'feat/token', repo: { full_name: 'harlan-zw/pulld' } },
              base: { ref: 'main', sha: capBaseSha },
              labels: [],
            },
          },
          skipSnapshot: true,
          githubToken: 'ghs_test_token',
          relayToken: 'static-client-token',
          fetch: fetchFn,
          onLog: line => logs.push(line),
          createWebSocket: (url) => {
            const sock = new MockActionSocket(url)
            const jobId = new URL(url).searchParams.get('jobId') ?? 'job-cap'
            queueMicrotask(() => {
              sock.open()
              sock.receive({
                _tag: 'RelayEvent',
                event: {
                  seq: 1,
                  ts: 1,
                  jobId,
                  type: 'job.proposal',
                  round: 1,
                  proposal: {
                    type: 'post_review',
                    prNumber: 66,
                    event: 'COMMENT',
                    body: '',
                    comments: [],
                    findings: [finding],
                    worth: 3,
                    visionFit: 'Aligned',
                    scopeFit: 'Focused',
                  },
                },
              })
              sock.receive({ _tag: 'RelayEvent', event: { seq: 2, ts: 2, jobId, type: 'job.completed', status: 'succeeded' } })
            })
            return sock
          },
        })
        return { res, submittedJobs, logs }
      }
      finally {
        await rm(workspaceDir, { recursive: true, force: true })
      }
    }

    // Case 1: Identical finding repeats after round 1 -> stops without launching a Repair job
    const repeatedOverview = [
      formatOverviewMarker(66),
      '<!-- pulld:reviewed-sha:1111111222222233333334444444555555566666 -->',
      formatRepairLineageMarker({ repairRound: 1, priorBlockingFingerprints: [fpA] }),
      '🟠 **Blocked** · 1 issue to fix before merge',
    ].join('\n')
    const repeatedRun = await runWithExistingOverview(repeatedOverview, blockingFindingA, 'balanced')
    expect(repeatedRun.res._tag).toBe('Ok')
    expect(repeatedRun.submittedJobs).toHaveLength(1)
    expect(repeatedRun.submittedJobs[0]?.trigger).toBe('pr_review')
    expect(repeatedRun.logs.some(line => line.includes('repeated after round 1'))).toBe(true)

    // Case 2: repairMaxRounds reached (frugal = 2) with brand new finding -> stops without launching Repair
    const exhaustedOverview = [
      formatOverviewMarker(66),
      '<!-- pulld:reviewed-sha:1111111222222233333334444444555555566666 -->',
      formatRepairLineageMarker({ repairRound: 2, priorBlockingFingerprints: [fpA] }),
      '🟠 **Blocked** · 1 issue to fix before merge',
    ].join('\n')
    const exhaustedRun = await runWithExistingOverview(exhaustedOverview, blockingFindingB, 'frugal')
    expect(exhaustedRun.res._tag).toBe('Ok')
    expect(exhaustedRun.submittedJobs).toHaveLength(1)
    expect(exhaustedRun.submittedJobs[0]?.trigger).toBe('pr_review')
    expect(exhaustedRun.logs.some(line => line.includes('2/2 rounds used'))).toBe(true)
  })
})
