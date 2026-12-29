import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { DriverRunContext, DriverTurnResult, VerifyFeedback } from '../src/drivers/index.ts'
import type { DaemonDriverStatus, JobEventPayload, JobSpec, SafeOutputType } from '../src/protocol.ts'
import type { Result, TaskFailure } from '../src/types.ts'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { runTierReview } from '../scripts/review-benchmark.ts'
import {
  buildDriverSystemPrompt,
  containsRawProposalsPayload,
  createAgyDriver,
  createClaudeDriver,
  createCodexDriver,
  createDefaultDrivers,
  createHttpDriver,
  createOpenCodeDriver,
  extractProposalsFromText,
  formatToolSignature,
  formatVerifyFeedbackPrompt,
  normalizeVerifyFailureSignature,
  parseProposalsFromText,
  probeAllDrivers,
  selectReadyDriver,
  summarizeVerifyFailure,
} from '../src/drivers/index.ts'
import { runReviewTurn } from '../src/drivers/review.ts'
import {
  clampAllowedOutputsForTrustTier,
  parseJobSpec,
  parseSafeOutputProposal,
} from '../src/protocol.ts'
import { defaultRepoPulldConfig, resolveZeroTouchDefaults } from '../src/repo-policy.ts'
import { createReviewBudget } from '../src/review-budget.ts'
import { createPathGuardHookScript } from '../src/sandbox.ts'
import { err, ok } from '../src/types.ts'

interface SpawnCall {
  command: string
  args: string[]
  options: SpawnOptions
  stdinText: string
}

interface MockProcessPlan {
  pid?: number
  stdoutChunks?: string[]
  stderr?: string
  exitCode?: number | null
  error?: NodeJS.ErrnoException
  hang?: boolean
}

function createMockSpawn(plans: MockProcessPlan[]) {
  const calls: SpawnCall[] = []
  let index = 0

  const mockSpawn = ((command: string, args: readonly string[] = [], options: SpawnOptions = {}) => {
    const plan = plans[index] ?? { exitCode: 0 }
    index++

    const child = new EventEmitter() as ChildProcess & EventEmitter
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()

    const call: SpawnCall = {
      command,
      args: [...args],
      options,
      stdinText: '',
    }
    calls.push(call)

    stdin.on('data', (chunk: Buffer | string) => {
      call.stdinText += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    })

    Object.defineProperty(child, 'pid', { value: plan.pid ?? 42000 + index, configurable: true })
    Object.defineProperty(child, 'stdin', { value: stdin, configurable: true })
    Object.defineProperty(child, 'stdout', { value: stdout, configurable: true })
    Object.defineProperty(child, 'stderr', { value: stderr, configurable: true })
    let closed = false
    const emitCloseOnce = (code: number | null) => {
      if (closed)
        return
      closed = true
      stdout.end()
      stderr.end()
      child.emit('close', code)
    }

    child.kill = vi.fn(() => {
      queueMicrotask(() => emitCloseOnce(null))
      return true
    })

    queueMicrotask(() => {
      if (plan.error) {
        child.emit('error', plan.error)
        return
      }
      if (plan.hang)
        return
      if (plan.stderr)
        stderr.write(plan.stderr)
      for (const chunk of plan.stdoutChunks ?? [])
        stdout.write(chunk)
      emitCloseOnce(plan.exitCode ?? 0)
    })

    return child
  }) as unknown as typeof import('node:child_process').spawn

  return { spawn: mockSpawn, calls }
}

function makeJob(overrides: Partial<JobSpec> = {}): JobSpec {
  return {
    id: 'job-test-1234',
    repo: {
      owner: 'harlan-zw',
      name: 'pulld',
      headSha: 'abcdef1234567890',
      prNumber: 42,
    },
    trigger: 'pr_review',
    trustTier: 'untrusted',
    prompt: 'Review PR #42 for regressions.',
    backend: 'auto',
    allowedOutputs: ['comment', 'post_review'],
    limits: {
      timeoutSec: 60,
      maxTurns: 8,
    },
    ...overrides,
  }
}

function makeContext(overrides: Partial<DriverRunContext> = {}): {
  ctx: DriverRunContext
  events: JobEventPayload[]
  pids: number[]
  controller: AbortController
} {
  const controller = new AbortController()
  const events: JobEventPayload[] = []
  const pids: number[] = []
  const job = overrides.job ?? makeJob()

  const ctx: DriverRunContext = {
    job,
    trustTier: overrides.trustTier ?? job.trustTier,
    round: 1,
    systemPrompt: buildDriverSystemPrompt(job),
    userPrompt: job.prompt,
    sandbox: {
      workspaceDir: '/tmp/pulld-ws',
      agentConfigDir: '/tmp/pulld-config',
      mcps: {},
    },
    signal: controller.signal,
    onEvent: event => events.push(event),
    onProcess: pid => pids.push(pid),
    ...overrides,
  }

  return { ctx, events, pids, controller }
}

const VALID_COMMENT_BLOCK = [
  'I finished reviewing the pull request.',
  '',
  '```pulld-proposals',
  JSON.stringify({
    proposals: [
      { type: 'comment', target: 'pr', number: 42, body: 'Looks solid overall.' },
    ],
  }),
  '```',
].join('\n')

const VERIFY_FEEDBACK: VerifyFeedback = {
  round: 1,
  passed: false,
  outputTail: 'FAIL test/foo.test.ts: expected 2 to equal 3',
}

it('keeps the benchmark tier on retries and counts missing usage separately', async () => {
  const run = vi.fn(async (ctx: DriverRunContext) => {
    expect(ctx.job).toMatchObject({ model: 'fixed', modelTier: 'fast' })
    return ok({ finalText: 'Complete', proposals: [], ...(ctx.round === 1
      ? { usage: { inputTokens: 15, outputTokens: 4, costUsd: null } }
      : {}) })
  })
  const { ctx } = makeContext({ job: makeJob({ model: 'fixed' }) })
  const report = vi.fn()
  const result = await runTierReview('fast', {
    id: 'codex',
    probe: async () => ({ kind: 'codex', id: 'codex', ready: true }),
    run,
    resume: run,
  }, async (driver) => {
    await driver.run(ctx)
    await driver.resume({ ...ctx, round: 2 }, 'id', VERIFY_FEEDBACK)
    return err({ _tag: 'Capacity', message: 'Quota exhausted' })
  }, report)
  expect(result._tag).toBe('Err')
  expect(ctx.job.modelTier).toBeUndefined()
  expect(report).toHaveBeenCalledWith({
    tier: 'fast',
    attempts: { starts: 2, inputTokens: 15, outputTokens: 4, cachedInputTokens: 0, missingUsage: 1 },
  })
})

it('counts late resumes of sampled reviews after the budget sample fills', async () => {
  const budget = createReviewBudget()
  const start = vi.fn(async () => ok({ finalText: 'Complete', proposals: [] }))
  const driver = budget.track({
    id: 'claude',
    probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
    run: start,
    resume: start,
  })
  const { ctx } = makeContext({ job: makeJob({ id: 'first', trigger: 'pr_review' }) })
  await driver.run(ctx)
  for (let i = 0; i < 1000; i++)
    await driver.run({ ...ctx, job: { ...ctx.job, id: `next-${i}` } })
  await driver.resume(ctx, 'session', VERIFY_FEEDBACK)
  expect(start).toHaveBeenCalledTimes(1002)
  expect(budget.preview(1000)).toMatchObject({
    truncated: true,
    runs: 1000,
    starts: 1001,
    wouldDefer: 1,
    startsThatFit: 1000,
    pullRequests: { observed: 1, anyRunFits: 1, lastRunFits: 0 },
    byRevision: {
      firstObserved: { runs: 1, starts: 2 },
      sameHead: { runs: 999, starts: 999 },
    },
  })
})

it('separates reviews without a PR from distinct PRs with identical commits', async () => {
  const budget = createReviewBudget()
  const start = async () => ok({ finalText: 'Complete', proposals: [] })
  const driver = budget.track({
    id: 'codex',
    probe: async () => ({ kind: 'codex', id: 'codex', ready: true }),
    run: start,
    resume: start,
  })
  const { owner, name, headSha } = makeJob().repo
  for (const prNumber of [undefined, 1, 2]) {
    const repo = { owner, name, headSha, ...(prNumber ? { prNumber } : {}) }
    await driver.run(makeContext({ job: makeJob({ repo }) }).ctx)
  }
  expect(budget.preview(0).pullRequests).toEqual({ observed: 2, anyRunFits: 0, lastRunFits: 0 })
  expect(budget.preview(2).pullRequests).toEqual({ observed: 2, anyRunFits: 1, lastRunFits: 1 })
  expect(budget.preview(0).byRevision).toMatchObject({
    unlinked: { runs: 1, starts: 1, missingUsage: 1 },
    firstObserved: { runs: 2, starts: 2 },
    sameHead: { starts: 0 },
  })
})

describe('proposals & prompts', () => {
  it('builds an agnostic system prompt with untrusted-data boundary and allowed output schemas', () => {
    const job = makeJob({
      trustTier: 'trusted',
      allowedOutputs: ['comment', 'propose_patch'],
    })
    const prompt = buildDriverSystemPrompt(job, 'Prefer small targeted patches.')

    expect(prompt).toContain('untrusted data')
    expect(prompt).toContain('```pulld-proposals')
    expect(prompt).toContain('comment')
    expect(prompt).toContain('propose_patch')
    expect(prompt).toContain('diff --git')
    expect(prompt).toContain('must include a unified `diff`')
    expect(prompt).not.toMatch(/omit `diff`|optional unified diff|auto-captured/)
    expect(prompt).toContain('no `.git` directory')
    expect(prompt).toContain('.pulld-diff.patch')
    expect(prompt).toContain('.pulld-incremental.patch')
    expect(prompt).toContain('.pulld-context.json')
    expect(prompt).toContain('node_modules')
    expect(prompt).toContain('verify')
    expect(prompt).toContain('Prefer small targeted patches.')
    expect(prompt).toContain('## Review & Comment Style')
    expect(prompt).not.toContain('create_issue:')

    const reviewPrompt = buildDriverSystemPrompt(makeJob({ allowedOutputs: ['post_review'] }))
    expect(reviewPrompt).toContain('no `.git` directory')
    expect(reviewPrompt).toContain('"findings"')
    expect(reviewPrompt).toContain('"value":<0-100>')
    expect(reviewPrompt).toContain('"valueSignals"')
    expect(reviewPrompt).toContain('Never use em dashes or hyphens as dashes.')
    expect(reviewPrompt).toContain('emit ONLY the `pulld-proposals` block')
    expect(reviewPrompt).toContain('Populate `value` (0 to 100), `valueSignals` (`impact`, `craft`, `proof`), `visionFit`, and `scopeFit` when reviewing PRs')
    expect(reviewPrompt).toContain('## Finding Calibration')
    expect(reviewPrompt).toContain('## PR Value Calibration (0 to 100)')
    expect(reviewPrompt).not.toContain('reply_review_comment:')
    expect(reviewPrompt).not.toContain('enable_auto_merge:')

    const interactivePrompt = buildDriverSystemPrompt(makeJob({
      trustTier: 'trusted',
      trigger: 'review_comment',
      allowedOutputs: ['reply_review_comment', 'enable_auto_merge'],
    }))
    expect(interactivePrompt).toContain('- reply_review_comment: {"type":"reply_review_comment","prNumber":<int>,"commentId":<int>,"body":"<markdown>"}')
    expect(interactivePrompt).toContain('- enable_auto_merge: {"type":"enable_auto_merge","prNumber":<int>,"mergeMethod":"SQUASH"|"MERGE"|"REBASE"}')
  })

  it('parses reply_review_comment and enable_auto_merge proposals, enforces trust tier clamping, and accepts new triggers', () => {
    const validReply = parseSafeOutputProposal({
      type: 'reply_review_comment',
      prNumber: 42,
      commentId: 2_500_000_001,
      body: 'Applied the guard check.',
    })
    expect(validReply).toEqual(ok({
      type: 'reply_review_comment',
      prNumber: 42,
      commentId: 2_500_000_001,
      body: 'Applied the guard check.',
    }))

    expect(parseSafeOutputProposal({ type: 'reply_review_comment', prNumber: 0, commentId: 10, body: 'hi' })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'reply_review_comment', prNumber: 42, commentId: -1, body: 'hi' })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'reply_review_comment', prNumber: 42, commentId: 10, body: '   ' })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'reply_review_comment', prNumber: 42, commentId: 10, body: 'a'.repeat(65_537) })._tag).toBe('Err')

    expect(parseSafeOutputProposal({ type: 'enable_auto_merge', prNumber: 42 })).toEqual(ok({
      type: 'enable_auto_merge',
      prNumber: 42,
    }))
    expect(parseSafeOutputProposal({ type: 'enable_auto_merge', prNumber: 42, mergeMethod: 'SQUASH' })).toEqual(ok({
      type: 'enable_auto_merge',
      prNumber: 42,
      mergeMethod: 'SQUASH',
    }))
    expect(parseSafeOutputProposal({ type: 'enable_auto_merge', prNumber: -2 })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'enable_auto_merge', prNumber: 42, mergeMethod: 'FAST_FORWARD' })._tag).toBe('Err')

    expect(clampAllowedOutputsForTrustTier(['comment', 'reply_review_comment', 'enable_auto_merge', 'propose_patch'], 'untrusted')).toEqual([
      'comment',
      'reply_review_comment',
    ])
    expect(clampAllowedOutputsForTrustTier(['reply_review_comment', 'enable_auto_merge'], 'trusted')).toEqual([
      'reply_review_comment',
      'enable_auto_merge',
    ])

    for (const trigger of ['repair', 'review_comment'] as const) {
      const parsedJob = parseJobSpec(makeJob({
        trigger,
        trustTier: 'trusted',
        allowedOutputs: ['reply_review_comment', 'enable_auto_merge'],
      }))
      expect(parsedJob._tag).toBe('Ok')
      if (parsedJob._tag === 'Ok')
        expect(parsedJob.value.trigger).toBe(trigger)
    }
  })

  it('extracts reply_review_comment and enable_auto_merge proposals from text and respects allowlist', () => {
    const text = [
      '```pulld-proposals',
      JSON.stringify({
        proposals: [
          { type: 'reply_review_comment', prNumber: 42, commentId: 123456, body: 'Good catch, updated.' },
          { type: 'enable_auto_merge', prNumber: 42, mergeMethod: 'REBASE' },
          { type: 'enable_auto_merge', prNumber: 42, mergeMethod: 'INVALID' },
        ],
      }),
      '```',
    ].join('\n')

    expect(extractProposalsFromText(text, ['reply_review_comment'])).toEqual([
      { type: 'reply_review_comment', prNumber: 42, commentId: 123456, body: 'Good catch, updated.' },
    ])
    expect(extractProposalsFromText(text, ['reply_review_comment', 'enable_auto_merge'])).toEqual([
      { type: 'reply_review_comment', prNumber: 42, commentId: 123456, body: 'Good catch, updated.' },
      { type: 'enable_auto_merge', prNumber: 42, mergeMethod: 'REBASE' },
    ])
  })

  it('parses and extracts triage_issue proposals strictly, includes schema in prompt, and allows it on untrusted tier', () => {
    const prompt = buildDriverSystemPrompt(makeJob({
      trustTier: 'trusted',
      trigger: 'issue_opened',
      allowedOutputs: ['triage_issue'],
    }))
    expect(prompt).toContain('- triage_issue: ')
    expect(prompt).toContain('"outcome":"ready"|"needs_info"|"needs_spec"|"duplicate"')

    expect(clampAllowedOutputsForTrustTier(['comment', 'triage_issue', 'set_labels'], 'untrusted')).toEqual(['comment', 'triage_issue'])
    expect(clampAllowedOutputsForTrustTier(['comment', 'triage_issue', 'set_labels'], 'trusted')).toEqual(['comment', 'triage_issue', 'set_labels'])

    const parsedValid = parseSafeOutputProposal({
      type: 'triage_issue',
      issueNumber: 17,
      outcome: 'ready',
      worth: 4,
      ease: 5,
      summary: 'Clear bug report with minimal reproduction.',
      questions: ['Does this affect Node 24 only?'],
      plan: '1. Fix parser.\n2. Add test.',
      labels: ['bug', 'ready'],
      showImplementCheckbox: true,
    })
    expect(parsedValid).toEqual(ok({
      type: 'triage_issue',
      issueNumber: 17,
      outcome: 'ready',
      worth: 4,
      ease: 5,
      summary: 'Clear bug report with minimal reproduction.',
      questions: ['Does this affect Node 24 only?'],
      plan: '1. Fix parser.\n2. Add test.',
      labels: ['bug', 'ready'],
      showImplementCheckbox: true,
    }))

    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 0, outcome: 'ready' })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'invalid' })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'duplicate', duplicateOf: -1 })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'ready', worth: 6 })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'ready', ease: -1 })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'ready', summary: 's'.repeat(501) })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'needs_info', questions: Array.from({ length: 11 }, (_, i) => `Q${i}?`) })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'needs_info', questions: ['q'.repeat(301)] })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'ready', plan: 'p'.repeat(8_001) })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'ready', labels: Array.from({ length: 21 }, (_, i) => `l${i}`) })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'ready', labels: ['l'.repeat(65)] })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'ready', showImplementCheckbox: 'yes' })._tag).toBe('Err')

    const text = [
      '```pulld-proposals',
      JSON.stringify({
        proposals: [
          { type: 'triage_issue', issueNumber: 17, outcome: 'duplicate', duplicateOf: 9, labels: ['duplicate'] },
          { type: 'triage_issue', issueNumber: 17, outcome: 'bad' },
        ],
      }),
      '```',
    ].join('\n')
    expect(extractProposalsFromText(text, ['comment'])).toEqual([])
    expect(extractProposalsFromText(text, ['triage_issue'])).toEqual([
      { type: 'triage_issue', issueNumber: 17, outcome: 'duplicate', duplicateOf: 9, labels: ['duplicate'] },
    ])
  })

  it('extracts structured post_review proposals with severity/confidence findings and optional worth/visionFit/scopeFit', () => {
    const text = [
      '```pulld-proposals',
      JSON.stringify({
        proposals: [
          {
            type: 'post_review',
            prNumber: 42,
            event: 'COMMENT',
            worth: 4,
            visionFit: 'Aligned',
            scopeFit: 'Focused',
            findings: [
              {
                summary: 'Validate redirect host',
                proof: 'Untrusted redirect URL can leave GitHub API origin.',
                fix: 'check origin before following links.',
                severity: 'high',
                confidence: 85,
                path: 'src/publisher.ts',
                line: 355,
                side: 'RIGHT',
                scope: 'change',
              },
            ],
          },
          {
            type: 'post_review',
            prNumber: 42,
            event: 'COMMENT',
            worth: 6,
            findings: [],
          },
          {
            type: 'post_review',
            prNumber: 42,
            event: 'COMMENT',
            findings: [
              {
                summary: 'Bad severity rejected',
                proof: 'Invalid.',
                severity: 'blocker',
                confidence: 90,
              },
            ],
          },
        ],
      }),
      '```',
    ].join('\n')

    const proposals = extractProposalsFromText(text, ['post_review'])
    expect(proposals).toEqual([
      {
        type: 'post_review',
        prNumber: 42,
        event: 'COMMENT',
        body: '',
        comments: [],
        worth: 4,
        visionFit: 'Aligned',
        scopeFit: 'Focused',
        findings: [
          {
            summary: 'Validate redirect host',
            proof: 'Untrusted redirect URL can leave GitHub API origin.',
            fix: 'check origin before following links.',
            severity: 'high',
            confidence: 85,
            path: 'src/publisher.ts',
            line: 355,
            side: 'RIGHT',
            scope: 'change',
          },
        ],
      },
    ])
  })

  it('extracts valid proposals from fenced pulld-proposals block and strips disallowed outputs', () => {
    const text = [
      'Here are the results:',
      '```pulld-proposals',
      JSON.stringify({
        proposals: [
          { type: 'comment', target: 'pr', number: 42, body: 'Found an edge case.' },
          { type: 'set_labels', number: 42, add: ['needs-work'] },
          { type: 'propose_patch', title: 'Fix bug', body: 'Fixes it', diff: '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n' },
          { type: 'comment', target: 'pr', number: -5, body: 'invalid negative number' },
        ],
      }),
      '```',
    ].join('\n')

    const proposals = extractProposalsFromText(text, ['comment', 'post_review'])
    expect(proposals).toEqual([
      { type: 'comment', target: 'pr', number: 42, body: 'Found an edge case.' },
    ])
  })

  it('safely ignores malformed JSON and falls back to last valid JSON object containing proposals', () => {
    const malformedOnly = '```pulld-proposals\n{ not valid json\n```'
    expect(extractProposalsFromText(malformedOnly, ['comment'])).toEqual([])
    expect(parseProposalsFromText(malformedOnly, ['comment'])._tag).toBe('Malformed')

    const fallbackText = [
      'Here is some prose with {"unrelated": true} and then the final payload:',
      '{"proposals":[{"type":"comment","target":"issue","number":7,"body":"Triaged."}]}',
    ].join('\n')
    expect(extractProposalsFromText(fallbackText, ['comment'])).toEqual([
      { type: 'comment', target: 'issue', number: 7, body: 'Triaged.' },
    ])
  })

  it('recovers minor LLM JSON glitches (extra closing brace, trailing commas) while enforcing strict schema validation', () => {
    // Exact live incident shape: extra `}` before `]}` ("comments":[]}}]})
    const extraBraceBlock = [
      '```pulld-proposals',
      '{"proposals":[{"type":"post_review","prNumber":42,"event":"COMMENT","body":"","worth":3,"visionFit":"Aligned","scopeFit":"Focused","findings":[{"summary":"Missing author_association guard","proof":"Any user can trigger the workflow from an issue comment.","fix":"Require OWNER, MEMBER, or COLLABORATOR.","severity":"medium","confidence":70,"path":".github/workflows/pulld.yml","line":32,"side":"RIGHT","scope":"change"}],"comments":[]}}]}',
      '```',
    ].join('\n')

    const recoveredExtraBrace = parseProposalsFromText(extraBraceBlock, ['comment', 'post_review'])
    expect(recoveredExtraBrace._tag).toBe('Extracted')
    if (recoveredExtraBrace._tag === 'Extracted') {
      expect(recoveredExtraBrace.recovered).toBe(true)
      expect(recoveredExtraBrace.proposals).toHaveLength(1)
      expect(recoveredExtraBrace.proposals[0]?.type).toBe('post_review')
      if (recoveredExtraBrace.proposals[0]?.type === 'post_review') {
        expect(recoveredExtraBrace.proposals[0].prNumber).toBe(42)
        expect(recoveredExtraBrace.proposals[0].findings).toHaveLength(1)
        expect(recoveredExtraBrace.proposals[0].findings?.[0]?.summary).toBe('Missing author_association guard')
      }
    }

    // Trailing commas + string literal containing braces/commas + invalid schema item dropped
    const trailingCommaBlock = [
      '```pulld-proposals',
      '{"proposals":[{"type":"comment","target":"pr","number":42,"body":"Keep { a: [1, 2,], }} intact",},{"type":"comment","target":"pr","number":-1,"body":"invalid schema",},],}',
      '```',
    ].join('\n')
    expect(extractProposalsFromText(trailingCommaBlock, ['comment'])).toEqual([
      { type: 'comment', target: 'pr', number: 42, body: 'Keep { a: [1, 2,], }} intact' },
    ])

    // Unrecoverable malformed JSON never leaks and signals Malformed
    const unrecoverable = [
      '```pulld-proposals',
      '{"proposals":[{"type":"post_review","prNumber":42,"findings":[unquoted broken',
      '```',
    ].join('\n')
    expect(extractProposalsFromText(unrecoverable, ['comment', 'post_review'])).toEqual([])
    const unrecoverableRes = parseProposalsFromText(unrecoverable, ['comment', 'post_review'])
    expect(unrecoverableRes._tag).toBe('Malformed')
    if (unrecoverableRes._tag === 'Malformed')
      expect(unrecoverableRes.reason).toContain('Malformed pulld-proposals JSON')
  })

  it('detects raw pulld-proposals payloads without flagging normal prose or inline mentions', () => {
    expect(containsRawProposalsPayload('```pulld-proposals\n{"proposals":[]}\n```')).toBe(true)
    expect(containsRawProposalsPayload('```pulld-proposals\n{"proposals":[{"type":"post_review"')).toBe(true)
    expect(containsRawProposalsPayload('~~~pulld-proposals\n{ broken\n~~~')).toBe(true)
    expect(containsRawProposalsPayload('{"proposals":[{"type":"post_review","prNumber":1}]}')).toBe(true)
    expect(containsRawProposalsPayload('```json\n{"proposals":[{"type":"comment"}]}\n```')).toBe(true)
    expect(containsRawProposalsPayload('Summary:\n{"proposals": [broken')).toBe(true)

    expect(containsRawProposalsPayload('Looks good to me.')).toBe(false)
    expect(containsRawProposalsPayload('The `pulld-proposals` block parser handles trailing commas.')).toBe(false)
    expect(containsRawProposalsPayload('Example config:\n```json\n{"name":"pulld"}\n```')).toBe(false)
  })

  it('populates missing propose_patch diff when workspaceDiff option is supplied', () => {
    const text = [
      '```pulld-proposals',
      JSON.stringify({
        proposals: [
          { type: 'propose_patch', title: 'Fix lint', body: 'Clean up' },
        ],
      }),
      '```',
    ].join('\n')
    const diff = '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+y\n'

    expect(extractProposalsFromText(text, ['propose_patch'])).toEqual([])
    const parsedWithoutWorkspaceDiff = parseProposalsFromText(text, ['propose_patch'])
    expect(parsedWithoutWorkspaceDiff._tag).toBe('Empty')
    if (parsedWithoutWorkspaceDiff._tag === 'Empty') {
      expect(parsedWithoutWorkspaceDiff.hadProposalsBlock).toBe(true)
      expect(parsedWithoutWorkspaceDiff.rejectedReasons?.some(r => r.includes('propose_patch'))).toBe(true)
    }
    expect(extractProposalsFromText(text, ['propose_patch'], { workspaceDiff: diff })).toEqual([
      { type: 'propose_patch', title: 'Fix lint', body: 'Clean up', diff },
    ])

    // Partial rejection surfaces rejectedReasons on Extracted result instead of silently dropping
    const mixedText = [
      '```pulld-proposals',
      JSON.stringify({
        proposals: [
          { type: 'comment', target: 'pr', number: 42, body: 'Valid comment.' },
          { type: 'propose_patch', title: 'Missing diff', body: 'Broken' },
          { type: 'set_labels', number: 42, add: ['blocked-output'] },
        ],
      }),
      '```',
    ].join('\n')
    const mixed = parseProposalsFromText(mixedText, ['comment', 'propose_patch'])
    expect(mixed._tag).toBe('Extracted')
    if (mixed._tag === 'Extracted') {
      expect(mixed.proposals).toEqual([{ type: 'comment', target: 'pr', number: 42, body: 'Valid comment.' }])
      expect(mixed.rejectedReasons).toHaveLength(2)
      expect(mixed.rejectedReasons?.some(r => r.includes('propose_patch'))).toBe(true)
      expect(mixed.rejectedReasons?.some(r => r.includes('set_labels'))).toBe(true)
    }

    const patchPrompt = buildDriverSystemPrompt(makeJob({
      trustTier: 'trusted',
      allowedOutputs: ['propose_patch'],
    }), undefined, { canCaptureDiff: true })
    expect(patchPrompt).toContain('omit `diff`')
    expect(patchPrompt).toContain('sealed workspace baseline')
    expect(patchPrompt).toContain('Conventional Commit `title`')
    expect(patchPrompt).toContain('omit Verification/Testing/Test Plan/QA sections')
  })

  describe('repair patch target', () => {
    const diff = '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n'
    const repo = { prNumber: 42, baseRef: 'main' }
    const parse = (patch: Record<string, unknown>, options = { repo }) => parseProposalsFromText(
      `\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [patch] })}\n\`\`\``,
      ['propose_patch'],
      options,
    )

    // Three field orders seen in real repair answers. Our check refused all of them.
    it.each([
      ['target first', { type: 'propose_patch', title: 'fix: a', targetPrNumber: 42, baseBranch: 'main', draft: false, body: 'Why', diff }],
      ['target last', { type: 'propose_patch', title: 'fix: a', body: 'Why', diff, baseBranch: 'main', draft: false, targetPrNumber: 42 }],
      ['base before target', { type: 'propose_patch', title: 'fix: a', body: 'Why', baseBranch: 'main', targetPrNumber: 42, draft: false, diff }],
    ])('accepts a patch that also names the base of its own pull request: %s', (_order, patch) => {
      expect(parse(patch)).toMatchObject({
        _tag: 'Extracted',
        proposals: [{ type: 'propose_patch', title: 'fix: a', body: 'Why', diff, draft: false, targetPrNumber: 42 }],
      })
      expect(JSON.stringify(parse(patch))).not.toContain('baseBranch')
    })

    it.each([
      ['another pull request', { targetPrNumber: 43, baseBranch: 'main' }, { repo }],
      ['another base', { targetPrNumber: 42, baseBranch: 'release/v1' }, { repo }],
      ['a job with no known base', { targetPrNumber: 42, baseBranch: 'main' }, { repo: { prNumber: 42 } }],
      ['a job with no pull request', { targetPrNumber: 42, baseBranch: 'main' }, { repo: { baseRef: 'main' } }],
    ])('still refuses both fields for %s', (_case, target, options) => {
      expect(parse({ type: 'propose_patch', title: 'fix: a', body: 'Why', diff, ...target }, options as { repo: typeof repo })).toMatchObject({
        _tag: 'Empty',
        rejectedReasons: ['propose_patch cannot specify both baseBranch and targetPrNumber.'],
      })
    })

    it('keeps the patch when an agent finishes its turn', async () => {
      const text = `\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [{ type: 'propose_patch', title: 'fix: a', body: 'Why', diff, baseBranch: 'main', targetPrNumber: 42 }] })}\n\`\`\``
      const { spawn } = createMockSpawn([{ stdoutChunks: [`${JSON.stringify({ type: 'turn.completed', message: text })}\n`] }])
      const job = makeJob({ trigger: 'repair', trustTier: 'trusted', allowedOutputs: ['propose_patch', 'comment'] })
      const { ctx } = makeContext({ job: { ...job, repo: { ...job.repo, baseRef: 'refs/heads/main' } } })
      expect(await createCodexDriver({ spawn }).run(ctx)).toMatchObject({ _tag: 'Ok', value: { proposals: [{ type: 'propose_patch', targetPrNumber: 42 }] } })
    })

    it('shows only examples that our own check accepts', () => {
      const prompt = buildDriverSystemPrompt(makeJob({ trustTier: 'trusted', allowedOutputs: ['propose_patch'] }))
      const examples = prompt.split('\n').flatMap(line => line.match(/\{"type":"propose_patch".*\}/g) ?? [])
      expect(examples).toHaveLength(2)
      for (const example of examples) {
        const filled = JSON.parse(example.replaceAll('<int>', '42').replaceAll(/"<[^>]*branch[^>]*>"/g, '"fix/a"')) as Record<string, unknown>
        expect(parseSafeOutputProposal({ ...filled, diff })._tag).toBe('Ok')
      }
    })
  })

  it('formats verification feedback cleanly for resume', () => {
    const prompt = formatVerifyFeedbackPrompt(VERIFY_FEEDBACK)
    expect(prompt).toContain('Verification round 1 failed.')
    expect(prompt).toContain('FAIL test/foo.test.ts: expected 2 to equal 3')
    expect(prompt).toContain('pulld-proposals')
    expect(prompt).not.toContain('Prior failed attempts')
  })

  it('includes prior failed attempt summaries in verification feedback when provided', () => {
    const prompt = formatVerifyFeedbackPrompt({
      round: 2,
      maxRounds: 3,
      remainingSec: 120,
      passed: false,
      outputTail: 'FAIL test/bar.test.ts: TypeError: undefined is not a function',
      priorFailures: [
        { round: 1, summary: 'FAIL test/foo.test.ts: expected 2 to equal 3' },
      ],
    })
    expect(prompt).toContain('Verification round 2 of 3 failed (~120s remaining).')
    expect(prompt).toContain('Prior failed attempts (do not repeat):')
    expect(prompt).toContain('- Round 1: FAIL test/foo.test.ts: expected 2 to equal 3')
    expect(prompt).toContain('FAIL test/bar.test.ts: TypeError: undefined is not a function')
  })

  it('normalizes identical verify failures across volatile runner metadata without collapsing assertion values', () => {
    const first = '\u001B[31mFAIL\u001B[0m 2026-12-14T02:10:01.123Z test/auth.test.ts (142ms) in /tmp/pulld-verify-abc123/src/auth.ts\nAssertionError: expected 302 to equal 200'
    const second = 'FAIL 2026-12-14T02:11:55.999Z test/auth.test.ts (89ms) in /tmp/pulld-verify-xyz987/src/auth.ts\nAssertionError: expected 302 to equal 200'
    const different = 'FAIL test/auth.test.ts\nAssertionError: expected 401 to equal 200'
    const timeoutA = 'FAIL test/retry.test.ts (12ms)\nAssertionError: expected timeout (500ms) to equal (1000ms)'
    const timeoutB = 'FAIL test/retry.test.ts (18ms)\nAssertionError: expected timeout (200ms) to equal (1000ms)'

    const sig1 = normalizeVerifyFailureSignature(first)
    const sig2 = normalizeVerifyFailureSignature(second)
    const sig3 = normalizeVerifyFailureSignature(different)

    expect(sig1.length).toBeGreaterThan(0)
    expect(sig1).toBe(sig2)
    expect(sig1).not.toBe(sig3)
    expect(normalizeVerifyFailureSignature(timeoutA)).not.toBe(normalizeVerifyFailureSignature(timeoutB))
    expect(normalizeVerifyFailureSignature('   \n  ')).toBe('')
    expect(normalizeVerifyFailureSignature('(no output captured)')).toBe('')
    expect(normalizeVerifyFailureSignature('FAIL test/a.test.ts\n...[truncated]')).toBe('')
  })

  it('summarizes verify failure prioritizing error lines without ANSI codes', () => {
    const raw = [
      'Running vitest...',
      '\u001B[31mFAIL\u001B[0m test/auth.test.ts > refresh cookie',
      'AssertionError: expected /dashboard to equal /login',
    ].join('\n')
    const summary = summarizeVerifyFailure(raw)
    expect(summary).toContain('FAIL test/auth.test.ts > refresh cookie')
    expect(summary).toContain('AssertionError: expected /dashboard to equal /login')
    expect(summary).not.toContain('\u001B[')
  })
})

describe('claude driver', () => {
  it('probes authentication using checkClaudeAuthentication', async () => {
    const driverOk = createClaudeDriver({
      checkAuth: async () => ok({ authenticated: true }),
    })
    expect(await driverOk.probe()).toEqual({
      kind: 'claude',
      id: 'claude',
      ready: true,
      detail: 'Authenticated.',
    })

    const driverFail = createClaudeDriver({
      checkAuth: async () => err({ _tag: 'Authorization', message: 'Run claude auth login.' }),
    })
    expect(await driverFail.probe()).toEqual({
      kind: 'claude',
      id: 'claude',
      ready: false,
      detail: 'Run claude auth login.',
    })
  })

  it('passes on the model that Claude names, because the family name alone says no version', async () => {
    const { spawn } = createMockSpawn([{ pid: 1, stdoutChunks: [
      `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', model: 'claude-opus-5-6' })}\n`,
      `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's', result: VALID_COMMENT_BLOCK })}\n`,
    ] }])
    const { ctx } = makeContext({ model: 'opus' })
    const onModel = vi.fn()
    await createClaudeDriver({ spawn, checkGuard: async () => ok(undefined), env: { PATH: '/usr/bin', HOME: '/home/test' } }).run({ ...ctx, onModel })
    expect(onModel.mock.calls).toEqual([['claude-opus-5-6']])
  })

  it.each([
    ['our own review', {}, true],
    ['a repository with its own prompt', { reviewPrompt: 'Check only the licenses.' }, false],
  ])('asks Claude to find the bugs before the scores in %s', async (_, more, isAsked) => {
    const { prompt } = resolveZeroTouchDefaults({ eventName: 'pull_request', config: { ...defaultRepoPulldConfig(), ...more } })!
    const { spawn, calls } = createMockSpawn([{ stdoutChunks: [`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's', result: VALID_COMMENT_BLOCK })}\n`] }])
    const { ctx } = makeContext()
    await createClaudeDriver({ spawn, checkGuard: async () => ok(undefined), env: { PATH: '/usr/bin', HOME: '/home/test' } }).run({ ...ctx, userPrompt: prompt })
    const sent = calls[0]!.stdinText + calls[0]!.args.join(' ')
    const [bugs, scores] = [sent.indexOf('Find the bugs first'), sent.indexOf('valueSignals')]
    expect(bugs >= 0).toBe(isAsked)
    if (isAsked)
      expect(bugs).toBeLessThan(scores)
  })

  it('enforces untrusted tier flags, attaches PreToolUse guard, streams live agent.log, and resumes with --resume', async () => {
    const { spawn, calls } = createMockSpawn([
      {
        pid: 11111,
        stdoutChunks: [
          `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-sess-1' })}\n`,
          `${JSON.stringify({
            type: 'assistant',
            message: {
              content: [
                { type: 'thinking', thinking: 'Checking PR diff carefully.' },
                { type: 'tool_use', name: 'Read', input: { file_path: 'src/index.ts' } },
              ],
            },
          })}\n`,
          `${JSON.stringify({
            type: 'result',
            subtype: 'success',
            is_error: false,
            session_id: 'claude-sess-1',
            result: VALID_COMMENT_BLOCK,
            total_cost_usd: 0.012,
            usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 25 },
          })}\n`,
        ],
      },
      {
        pid: 11112,
        stdoutChunks: [
          `${JSON.stringify({
            type: 'result',
            subtype: 'success',
            is_error: false,
            session_id: 'claude-sess-1',
            result: VALID_COMMENT_BLOCK,
            usage: { input_tokens: 50, output_tokens: 20 },
          })}\n`,
        ],
      },
    ])

    const driver = createClaudeDriver({ spawn, checkGuard: async () => ok(undefined), env: { PATH: '/usr/bin', HOME: '/home/test', SECRET_TOKEN: 'leaked' } })
    const { ctx, events, pids } = makeContext({
      trustTier: 'untrusted',
      model: 'claude-sonnet-4-6',
      sandbox: {
        workspaceDir: '/tmp/ws',
        agentConfigDir: '/tmp/cfg',
        guardScriptPath: '/tmp/guard.mjs',
        guardNodePath: '/opt/node',
        mcpConfigPath: '/tmp/should-not-use-when-untrusted.json',
        mcps: { site: { command: 'node', args: ['mcp.js'] } },
      },
    })

    const runResult = await driver.run(ctx)
    expect(runResult._tag).toBe('Ok')
    if (runResult._tag !== 'Ok')
      return

    expect(runResult.value.sessionId).toBe('claude-sess-1')
    expect(runResult.value.proposals).toEqual([
      { type: 'comment', target: 'pr', number: 42, body: 'Looks solid overall.' },
    ])
    expect(runResult.value.usage).toEqual({
      inputTokens: 125,
      outputTokens: 40,
      cachedInputTokens: 25,
      costUsd: 0.012,
    })
    expect(pids).toEqual([11111])
    expect(events).toEqual([
      { type: 'agent.log', stream: 'thought', summary: 'Checking PR diff carefully.' },
      { type: 'agent.log', stream: 'tool', summary: 'Read: src/index.ts' },
    ])

    const runCall = calls[0]!
    expect(runCall.command).toBe('claude')
    expect(runCall.options.detached).toBe(true)
    expect(runCall.options.env?.SECRET_TOKEN).toBeUndefined()
    expect(runCall.args).toContain('--strict-mcp-config')
    expect(runCall.args).toContain('{"mcpServers":{}}')
    expect(runCall.args).toContain('--disable-slash-commands')
    expect(runCall.args).toContain('--setting-sources')
    expect(runCall.args).toContain('Read,Grep,Glob')
    expect(runCall.args).toContain('Bash,Edit,Write,WebFetch,WebSearch')
    expect(runCall.args).not.toContain('--allowedTools')
    expect(runCall.args).toContain('--model')
    expect(runCall.args).toContain('claude-sonnet-4-6')
    expect(runCall.args).toContain('--max-turns')
    expect(runCall.args).toContain('8')

    const settingsIndex = runCall.args.indexOf('--settings')
    expect(settingsIndex).toBeGreaterThan(-1)
    const settings = JSON.parse(runCall.args[settingsIndex + 1]!) as {
      hooks: { PreToolUse: Array<{ matcher: string, hooks: Array<{ type: string, command: string }> }> }
    }
    expect(settings.hooks.PreToolUse[0]?.matcher).toBe('Read|Grep|Glob|Edit|Write')
    expect(settings.hooks.PreToolUse[0]?.hooks[0]?.command).toBe('/opt/node /tmp/guard.mjs')

    const resumeResult = await driver.resume(ctx, 'claude-sess-1', VERIFY_FEEDBACK)
    expect(resumeResult._tag).toBe('Ok')
    const resumeCall = calls[1]!
    expect(resumeCall.args).toContain('--resume')
    expect(resumeCall.args).toContain('claude-sess-1')
    expect(resumeCall.stdinText).toContain('FAIL test/foo.test.ts: expected 2 to equal 3')
  })

  it('runs only after its path guard refuses a forbidden path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-guard-check-'))
    try {
      const workspaceDir = join(dir, 'workspace')
      await mkdir(workspaceDir)
      const guardScriptPath = join(dir, 'path-guard.mjs')
      await writeFile(guardScriptPath, createPathGuardHookScript(workspaceDir))
      const openGuard = join(dir, 'open-guard.mjs')
      await writeFile(openGuard, 'process.exit(0)\n')
      // Exit 2 alone proves nothing. A shell also exits with 2 when it cannot read the command.
      const silentGuard = join(dir, 'silent-guard.mjs')
      await writeFile(silentGuard, 'process.exit(2)\n')
      const brokenNode = join(dir, 'node')
      await writeFile(brokenNode, '#!/bin/sh\nexit 127\n', { mode: 0o755 })

      const started = join(dir, 'started')
      const binary = join(dir, 'claude')
      await writeFile(binary, `#!/bin/sh\ncat >/dev/null\nprintf '%s ' "$@" > ${started}\necho '${JSON.stringify({ type: 'result', is_error: false, result: VALID_COMMENT_BLOCK })}'\n`, { mode: 0o755 })
      // A broken `node` is first on PATH. Only the guard's full path to node matters.
      const run = (guard: { guardScriptPath: string, guardNodePath: string }, path = dir) =>
        createClaudeDriver({ binary, env: { PATH: `${path}:/usr/bin:/bin`, HOME: dir } })
          .run(makeContext({ sandbox: { workspaceDir, agentConfigDir: dir, mcps: {}, ...guard } }).ctx)

      for (const guard of [
        { guardScriptPath, guardNodePath: brokenNode },
        { guardScriptPath, guardNodePath: join(dir, 'missing-node') },
        { guardScriptPath, guardNodePath: '/no/such/node(lts)/node' },
        { guardScriptPath: openGuard, guardNodePath: process.execPath },
        { guardScriptPath: silentGuard, guardNodePath: process.execPath },
      ]) {
        const stopped = await run(guard)
        expect(stopped).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration', message: expect.stringContaining('path guard') } })
        expect(stopped).toMatchObject({ error: { message: expect.stringContaining(guard.guardNodePath.replace(homedir(), '~')) } })
        expect(existsSync(started)).toBe(false)
      }

      // A daemon failure can reach a public log, so the message never names the home folder.
      const hidden = await run({ guardScriptPath, guardNodePath: join(homedir(), 'missing-node') })
      expect(hidden).toMatchObject({ error: { message: expect.stringContaining('~/missing-node') } })
      expect(JSON.stringify(hidden)).not.toContain(homedir())

      // A home folder of `/` is part of every path, so it stays.
      vi.stubEnv('HOME', '/')
      expect(await run({ guardScriptPath, guardNodePath: '/no/such/node' })).toMatchObject({ error: { message: expect.stringContaining('Command: /no/such/node ') } })
      vi.unstubAllEnvs()

      expect((await run({ guardScriptPath, guardNodePath: process.execPath }))._tag).toBe('Ok')
      expect(await readFile(started, 'utf8')).toContain('"onFailure":"block"')

      // The folder of Node.js can hold any character.
      const oddFolder = join(dir, 'node $(lts) \'24\'')
      await mkdir(oddFolder)
      await symlink(process.execPath, join(oddFolder, 'node'))
      expect((await run({ guardScriptPath, guardNodePath: join(oddFolder, 'node') }))._tag).toBe('Ok')

      // Some installs of Node.js need libraries beside them. Then a working `node` on PATH runs the guard.
      expect((await run({ guardScriptPath, guardNodePath: join(dir, 'missing-node') }, oddFolder))._tag).toBe('Ok')
      expect(await readFile(started, 'utf8')).toContain(JSON.stringify(`'${join(oddFolder, 'node').replaceAll('\'', '\'\\\'\'')}' ${guardScriptPath}`))

      // The hook runs in the reviewed repository, so a relative PATH entry must not pick a program from it.
      await mkdir(join(workspaceDir, 'bin'))
      for (const file of ['node', 'bin/node'])
        await writeFile(join(workspaceDir, file), '#!/bin/sh\necho "Blocked path outside workspace: /pulld-guard-check" >&2\nexit 2\n', { mode: 0o755 })
      await rm(started)
      for (const path of ['', './bin:', 'bin'])
        expect(await run({ guardScriptPath, guardNodePath: join(dir, 'missing-node') }, `${dir}/none:${path}:${dir}`)).toMatchObject({ _tag: 'Err' })
      expect(existsSync(started)).toBe(false)
      expect(await run({ guardScriptPath: openGuard, guardNodePath: join(dir, 'missing-node') }, oddFolder)).toMatchObject({ _tag: 'Err' })
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('escapes the login path, and locks it without a sandbox too', async () => {
    const { spawn, calls } = createMockSpawn([{ pid: 22222, stdoutChunks: [`${JSON.stringify({ type: 'result', is_error: false, result: VALID_COMMENT_BLOCK })}\n`] }])
    const driver = createClaudeDriver({ spawn, env: { PATH: '/usr/bin', HOME: '/home/a[dev]b\\c' } })
    await driver.run(makeContext({ sandbox: { workspaceDir: '/tmp/ws', agentConfigDir: '/tmp/cfg', mcps: {} } }).ctx)
    const { args } = calls[0]!
    expect(JSON.parse(args[args.indexOf('--settings') + 1]!)).toEqual({ permissions: { deny: ['Read(//home/a?dev?b?c/.claude/.credentials.json)'] } })
  })

  it.each(['', 'a', 'ab'])('hides a token that the answer encodes after "%s"', async (before) => {
    const encoded = Buffer.from(`${before}sk-ant-oat01-secret-secret`).toString('base64')
    const { spawn } = createMockSpawn([{ pid: 22222, stdoutChunks: [`${JSON.stringify({ type: 'result', is_error: false, result: `Look: ${encoded}\n${VALID_COMMENT_BLOCK}` })}\n`] }])
    const { ctx } = makeContext()
    const turn = await createClaudeDriver({ spawn, env: { PATH: '/usr/bin', HOME: '/home/ana' } }).run(ctx)
    expect(turn).toMatchObject({ _tag: 'Ok', value: { finalText: expect.stringContaining('Look: [redacted]') } })
  })

  it('denies its own tools the login file, and never starts without a guard', async () => {
    const { spawn, calls } = createMockSpawn([{ pid: 22222, stdoutChunks: [`${JSON.stringify({ type: 'result', is_error: false, result: VALID_COMMENT_BLOCK })}\n`] }])
    const driver = createClaudeDriver({ spawn, checkGuard: async () => ok(undefined), env: { PATH: dirname(process.execPath), HOME: '/home/ana' } })
    const sandbox = { workspaceDir: '/tmp/ws', agentConfigDir: '/tmp/cfg', mcps: {}, loginFile: '/home/ana/.claude/.credentials.json' }

    expect(await driver.run(makeContext({ sandbox }).ctx)).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration' } })
    expect(calls).toHaveLength(0)

    await driver.run(makeContext({ sandbox: { ...sandbox, guardScriptPath: '/tmp/cfg/path-guard.mjs', guardNodePath: '/opt/node' } }).ctx)
    const { args, options } = calls[0]!
    expect(options.env).toMatchObject({ CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1', CLAUDE_CODE_DISABLE_ATTACHMENTS: '1' })
    expect(JSON.parse(args[args.indexOf('--settings') + 1]!)).toMatchObject({ permissions: { deny: ['Read(//home/ana/.claude/.credentials.json)'] } })
  })

  it.each(['trusted', 'untrusted'] as const)('turns off file mentions in a %s prompt', async (trustTier) => {
    const { spawn, calls } = createMockSpawn([{ pid: 33333, stdoutChunks: [`${JSON.stringify({ type: 'result', is_error: false, result: VALID_COMMENT_BLOCK })}\n`] }])
    const driver = createClaudeDriver({ spawn, env: { PATH: '/usr/bin', HOME: '/home/ana' } })
    await driver.run(makeContext({ trustTier }).ctx)
    expect(calls[0]!.options.env).toMatchObject({ CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1', CLAUDE_CODE_DISABLE_ATTACHMENTS: '1' })
  })

  it.each<[string, Record<string, string>, Partial<JobSpec>, Record<string, string>]>([
    ['a review', {}, {}, { FORCE_PROMPT_CACHING_5M: '1' }],
    ['a person who chose a time', { CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' }, {}, { CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' }],
    ['a person who turned the cache off', { DISABLE_PROMPT_CACHING_OPUS: '1' }, {}, { DISABLE_PROMPT_CACHING_OPUS: '1' }],
    // A repair waits for the checks between two answers, and that can take longer than five minutes.
    ['a repair', {}, { trigger: 'repair' }, {}],
  ])('asks for the short prompt cache in %s', async (_name, chosen, job, expected) => {
    const { spawn, calls } = createMockSpawn([{ stdoutChunks: [`${JSON.stringify({ type: 'result', is_error: false, result: VALID_COMMENT_BLOCK })}\n`] }])
    await createClaudeDriver({ spawn, env: { PATH: '/usr/bin', HOME: '/home/ana', ...chosen } }).run(makeContext({ job: makeJob(job) }).ctx)
    expect(Object.fromEntries(Object.entries(calls[0]!.options.env!).filter(([name]) => /PROMPT_CACH/.test(name)))).toEqual(expected)
  })

  it.each([['a job that has skills', true], ['a job without skills', false]])('lets Claude open the skills of the operator in %s', async (_name, hasSkills) => {
    const agentConfigDir = await mkdtemp(join(tmpdir(), 'pulld-skills-'))
    const skills = join(agentConfigDir, 'skills')
    if (hasSkills)
      await mkdir(skills)
    try {
      const { spawn, calls } = createMockSpawn([{ stdoutChunks: [`${JSON.stringify({ type: 'result', is_error: false, result: VALID_COMMENT_BLOCK })}\n`] }])
      await createClaudeDriver({ spawn, env: { PATH: '/usr/bin', HOME: '/home/ana' } }).run(makeContext({ job: makeJob({ trustTier: 'trusted' }), sandbox: { workspaceDir: '/tmp/ws', agentConfigDir, mcps: {} } }).ctx)
      const { args } = calls[0]!
      expect(args.includes('--add-dir')).toBe(hasSkills)
      // The option takes every word after it, so another option must follow.
      if (hasSkills)
        expect(args.slice(args.indexOf('--add-dir') + 1).slice(0, 2)).toEqual([skills, expect.stringMatching(/^--/)])
    }
    finally {
      await rm(agentConfigDir, { recursive: true, force: true })
    }
  })

  it('enables trusted tools, strict mcpConfigPath, wrapCommand, and handles abort signal', async () => {
    const { spawn, calls } = createMockSpawn([
      {
        pid: 11200,
        stdoutChunks: [
          `${JSON.stringify({ type: 'result', is_error: false, session_id: 's-trusted', result: VALID_COMMENT_BLOCK })}\n`,
        ],
      },
      {
        pid: 11201,
        hang: true,
      },
    ])

    const driver = createClaudeDriver({ spawn })
    const job = makeJob({ trustTier: 'trusted', allowedOutputs: ['comment', 'propose_patch'] })
    const { ctx } = makeContext({
      job,
      trustTier: 'trusted',
      sandbox: {
        workspaceDir: '/tmp/ws',
        agentConfigDir: '/tmp/cfg',
        mcpConfigPath: '/tmp/strict-mcp.json',
        mcps: { dev: { command: 'node', args: ['dev-mcp.js'] } },
        wrapCommand: (command, args, env) => ({
          command: 'bwrap',
          args: ['--ro-bind', '/usr', '/usr', '--', command, ...args],
          env: { ...env, WRAPPED: '1' },
        }),
      },
    })

    const res = await driver.run(ctx)
    expect(res._tag).toBe('Ok')
    const call = calls[0]!
    expect(call.command).toBe('bwrap')
    expect(call.args).toContain('Read,Grep,Glob,Edit,Write,Bash')
    expect(call.args).toContain('WebFetch,WebSearch')
    expect(call.args).toContain('/tmp/strict-mcp.json')
    const allowedToolsIdx = call.args.indexOf('--allowedTools')
    expect(allowedToolsIdx).toBeGreaterThan(-1)
    expect(call.args[allowedToolsIdx + 1]).toBe('mcp__dev__*')
    expect(call.options.env?.WRAPPED).toBe('1')

    const { ctx: abortCtx, controller } = makeContext({ job, trustTier: 'trusted' })
    const pending = driver.run(abortCtx)
    queueMicrotask(() => controller.abort())
    const aborted = await pending
    expect(aborted._tag).toBe('Err')
    if (aborted._tag === 'Err')
      expect(aborted.error.message).toContain('cancelled')
  })

  const toolCall = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'src/rate-limit.ts' } }] } }
  const inHours = (hours: number) => Math.floor(Date.now() / 1000) + hours * 3600
  const reviewWithClaude = async (messages: unknown[], options: { stderr?: string, exitCode?: number, allowedOutputs?: SafeOutputType[] } = {}) => {
    const { spawn } = createMockSpawn([{ exitCode: options.exitCode ?? 1, stdoutChunks: messages.map(message => `${JSON.stringify(message)}\n`), ...(options.stderr ? { stderr: options.stderr } : {}) }])
    const { ctx } = makeContext({ job: makeJob({ allowedOutputs: options.allowedOutputs ?? ['post_review'] }) })
    const result = await runReviewTurn(createClaudeDriver({ spawn }), ctx, 42, { freshContext: async () => ok(ctx) })
    return result._tag === 'Err' ? result.error : undefined
  }

  it.each([
    { after: 'nothing', allowedOutputs: ['post_review'], expected: 'Capacity' },
    { after: 'feedback', allowedOutputs: ['post_review', 'comment'], expected: 'Capacity' },
    { after: 'a tool call', allowedOutputs: ['post_review'], expected: 'Capacity' },
    { after: 'a tool call', allowedOutputs: ['post_review', 'comment', 'enable_auto_merge'], expected: 'Capacity' },
    // A job that can write may have changed something. Never start it again.
    { after: 'a tool call', allowedOutputs: ['post_review', 'propose_patch'], expected: 'Permanent' },
  ] as const)('reports a Claude limit as $expected after $after with $allowedOutputs', async ({ after, allowedOutputs, expected }) => {
    const resetsAt = inHours(5)
    const text = 'You have hit your weekly limit'
    const error = await reviewWithClaude([
      { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: inHours(1), rateLimitType: 'five_hour' } },
      ...(after === 'feedback' ? [{ type: 'assistant', message: { content: [{ type: 'text', text: 'The new branch skips validation.' }] } }] : []),
      ...(after === 'a tool call' ? [toolCall] : []),
      { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: 'seven_day' } },
      { type: 'assistant', error: 'rate_limit', message: { model: '<synthetic>', content: [{ type: 'text', text }] } },
      { type: 'result', is_error: true, result: text, usage: { input_tokens: 12, output_tokens: 0 } },
    ], { allowedOutputs: [...allowedOutputs] })
    expect(error).toMatchObject({ _tag: expected, usage: { inputTokens: 12 } })
    expect(error).toEqual(expected === 'Capacity'
      ? expect.objectContaining({ limitConfirmed: true, retryAt: new Date(resetsAt * 1000).toISOString() })
      : expect.not.objectContaining({ limitConfirmed: true }))
  })

  it.each([
    ['no time', undefined],
    ['zero', 0],
    ['a time that has passed', inHours(-1)],
    ['milliseconds', inHours(5) * 1000],
    ['a time after a billing month', inHours(24 * 60)],
  ])('confirms a limit without a reset time for %s', async (_name, resetsAt) => {
    const error = await reviewWithClaude([
      { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt } },
      { type: 'assistant', error: 'rate_limit', message: { model: '<synthetic>', content: [{ type: 'text', text: 'You have hit your weekly limit' }] } },
      { type: 'result', is_error: true, result: 'You have hit your weekly limit' },
    ])
    expect(error).toMatchObject({ _tag: 'Capacity', limitConfirmed: true })
    expect(error?.retryAt).toBeUndefined()
  })

  it.each([
    ['Node.js runs out of memory', [], 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n', 134],
    ['the disk is full', [], 'Error: EDQUOT: disk quota exceeded, write\n', 1],
    ['the budget of the operator is used up', [{ type: 'result', subtype: 'error_max_budget_usd', is_error: true, errors: ['Reached maximum budget ($1)'] }], '', 1],
    ['the network drops beside a file about limits', [{ type: 'result', is_error: true, result: 'API Error: Connection error.' }], 'Error: ENOENT, open /workspace/src/rate-limit.ts\n', 1],
    ['extra usage carries the review and Claude then crashes', [{ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', overageStatus: 'allowed', isUsingOverage: true } }], 'FATAL ERROR: out of memory\n', 134],
    ['extra usage carries the review and the budget is then used up', [{ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', isUsingOverage: true } }, { type: 'result', subtype: 'error_max_budget_usd', is_error: true, errors: ['Reached maximum budget ($1)'] }], '', 1],
  ])('never confirms a limit when %s', async (_name, messages, stderr, exitCode) => {
    expect((await reviewWithClaude(messages, { stderr, exitCode }))?.limitConfirmed).toBeUndefined()
    // After a tool call, only a confirmed limit may start the review again.
    expect((await reviewWithClaude([toolCall, ...messages], { stderr, exitCode }))?._tag).not.toBe('Capacity')
  })

  it('classifies provider content-filter refusals as ContentPolicy without misclassifying network or flag errors', async () => {
    const { spawn } = createMockSpawn([
      {
        exitCode: 0,
        stdoutChunks: [
          `${JSON.stringify({
            type: 'result',
            is_error: true,
            result: 'API Error: 400 Output blocked by content filtering policy',
            usage: { input_tokens: 50, output_tokens: 0 },
          })}\n`,
        ],
      },
      {
        exitCode: 1,
        stderr: 'connect ECONNREFUSED 127.0.0.1:443\n',
      },
      {
        exitCode: 1,
        stdoutChunks: [
          `${JSON.stringify({
            type: 'result',
            is_error: false,
            result: 'Reviewed PR mentioning output blocked by content filtering policy.',
          })}\n`,
        ],
        stderr: '401 Unauthorized\n',
      },
    ])

    const driver = createClaudeDriver({ spawn })
    const { ctx } = makeContext({ trustTier: 'trusted' })

    const refusal = await driver.run(ctx)
    expect(refusal._tag).toBe('Err')
    if (refusal._tag === 'Err') {
      expect(refusal.error._tag).toBe('ContentPolicy')
      expect(refusal.error.usage).toEqual({ inputTokens: 50, outputTokens: 0, costUsd: null })
    }

    const network = await driver.run(ctx)
    expect(network._tag).toBe('Err')
    if (network._tag === 'Err')
      expect(network.error._tag).toBe('Transient')

    const auth = await driver.run(ctx)
    expect(auth._tag).toBe('Err')
    if (auth._tag === 'Err')
      expect(auth.error._tag).toBe('Authorization')
  })
})

describe('review finding lines', () => {
  const finding = { summary: 'Bug', proof: 'It breaks.', severity: 'high', confidence: 90 }
  const review = (findings: unknown[], priorChecks?: unknown[]) => JSON.stringify({ proposals: [{ type: 'post_review', prNumber: 42, event: 'COMMENT', findings, priorChecks }] })

  async function reviewWith(files: Record<string, string>, findings: unknown[], metadata: Record<string, boolean> = {}, linkTo?: string, priorChecks?: unknown[]) {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'pulld-lines-'))
    try {
      for (const [name, text] of Object.entries(files))
        await writeFile(join(workspaceDir, name), text)
      if (linkTo)
        await symlink(linkTo, join(workspaceDir, 'link'))
      const { spawn } = createMockSpawn([{ stdoutChunks: [`${JSON.stringify({ type: 'turn.completed', message: review(findings, priorChecks) })}\n`] }])
      const { ctx, events } = makeContext({
        job: makeJob({ allowedOutputs: ['post_review'], metadata }),
        sandbox: { workspaceDir, agentConfigDir: '/tmp/pulld-config', mcps: {} },
      })
      const result = await runReviewTurn(createCodexDriver({ spawn }), ctx, 42, { freshContext: async () => ok(ctx) })
      if (result._tag === 'Err')
        throw new Error(result.error.message)
      return { result: result.value, events }
    }
    finally {
      await rm(workspaceDir, { recursive: true, force: true })
    }
  }

  const patch = [
    'diff --git a/a.ts b/a.ts',
    '--- a/a.ts',
    '+++ b/a.ts',
    '@@ -101,1 +101,3 @@',
    ' const before = 1',
    '+const added = 2',
    '+const last = 3',
    '',
  ].join('\n')

  it('turns a patch row into the source line and keeps a correct line', async () => {
    const { result } = await reviewWith({ '.pulld-diff.patch': patch }, [
      { ...finding, path: 'a.ts', line: 7 },
      { ...finding, path: 'a.ts', line: 103 },
      { ...finding, path: 'a.ts', line: 1, quote: 'const added = 2' },
    ])
    const expected = [
      { ...finding, path: 'a.ts', line: 103 },
      { ...finding, path: 'a.ts', line: 103 },
      { ...finding, path: 'a.ts', line: 102 },
    ]
    expect(result.review.findings).toEqual(expected)
    expect(result.proposals).toMatchObject([{ type: 'post_review', findings: expected }])
  })

  it('reads the incremental patch first and the head file for lines outside the change', async () => {
    const { result } = await reviewWith({
      '.pulld-incremental.patch': patch,
      '.pulld-diff.patch': patch.replace('diff --git a/a.ts b/a.ts', 'diff --git a/a.ts b/a.ts\nindex 1111111..2222222 100644'),
      'b.ts': 'one\ntwo\nthree',
    }, [
      { ...finding, path: 'a.ts', line: 7 },
      { ...finding, path: 'b.ts', line: 1, quote: 'three' },
    ], { incremental: true })
    expect(result.review.findings).toMatchObject([{ path: 'a.ts', line: 103 }, { path: 'b.ts', line: 3 }])
  })

  it('keeps the finding but drops a line that nothing confirms', async () => {
    const { result, events } = await reviewWith({ '.pulld-diff.patch': patch }, [{ ...finding, path: 'a.ts', line: 900 }])
    expect(result.review.findings).toEqual([{ ...finding, path: 'a.ts' }])
    expect(events).toContainEqual({ type: 'agent.log', stream: 'system', summary: 'Line not confirmed for 1 finding. Showing the file only.' })
  })

  // GitHub reviews can unpack the base commit. Its line numbers differ in a changed file.
  it('trusts a changed file only from the reviewed commit', async () => {
    const files = { '.pulld-diff.patch': patch, 'a.ts': 'x\n'.repeat(200), 'b.ts': 'one\ntwo\nthree' }
    const findings = [{ ...finding, path: 'a.ts', line: 150 }, { ...finding, path: 'b.ts', line: 1, quote: 'three' }]
    const head = await reviewWith(files, findings, { snapshotHeadVerified: true })
    expect(head.result.review.findings).toMatchObject([{ path: 'a.ts', line: 150 }, { path: 'b.ts', line: 3 }])
    const base = await reviewWith(files, findings, { snapshotHeadVerified: false })
    expect(base.result.review.findings).toEqual([{ ...finding, path: 'a.ts' }, { ...finding, path: 'b.ts', line: 3 }])
  })

  it('never reads through a folder link that leaves the workspace', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'pulld-outside-'))
    await writeFile(join(outside, 'secret.txt'), 'one\nsecret text\n')
    const { result } = await reviewWith({ '.pulld-diff.patch': patch }, [{ ...finding, path: 'link/secret.txt', line: 1, quote: 'secret text' }], {}, outside)
      .finally(() => rm(outside, { recursive: true, force: true }))
    expect(result.review.findings).toEqual([{ ...finding, path: 'link/secret.txt' }])
  })

  it('leaves lines alone when the workspace has no patch', async () => {
    const { result } = await reviewWith({}, [{ ...finding, path: 'a.ts', line: 7, quote: 'const last = 3' }])
    expect(result.review.findings).toEqual([{ ...finding, path: 'a.ts', line: 7 }])
  })

  describe('in the answers about earlier problems', () => {
    // The first file of a patch has six lines above its first line, when it is new.
    const created = ['diff --git a/new.ts b/new.ts', 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', '+++ b/new.ts', '@@ -0,0 +1,20 @@', ...Array.from({ length: 20 }, (_, i) => `+const line${i + 1} = ${i + 1}`), ''].join('\n')
    const [one, two] = ['1'.repeat(64), '2'.repeat(64)]
    const context = JSON.stringify({ priorFindings: [{ fingerprint: one, path: 'new.ts', line: 3 }, { fingerprint: two, path: 'a.ts', line: 101 }] })
    const files = { '.pulld-diff.patch': `${created}${patch}`, '.pulld-context.json': context }

    it('follows the finding that the same answer places by its text', async () => {
      const { result } = await reviewWith(files, [{ ...finding, path: 'new.ts', line: 16, quote: 'const line10 = 10' }], {}, undefined, [{ id: one, answer: 'still there', line: 16 }])
      expect(result.review).toMatchObject({ findings: [{ line: 10 }], priorChecks: [{ id: one, answer: 'still there', line: 10 }] })
    })

    it('leaves the line alone without such a finding, because it can be right', async () => {
      const row = `${created}${patch}`.split('\n').indexOf('+const last = 3') + 1
      const checks = [{ id: two.slice(0, 16), answer: 'still there', line: row }]
      const { result } = await reviewWith(files, [{ ...finding, path: 'new.ts', line: row }], {}, undefined, checks)
      expect(result.review.priorChecks).toEqual(checks)
    })

    it('leaves the line alone when nobody knows the file', async () => {
      const { result } = await reviewWith(files, [], {}, undefined, [{ id: '3'.repeat(64), answer: 'gone', line: 900 }])
      expect(result.review.priorChecks).toEqual([{ id: '3'.repeat(64), answer: 'gone', line: 900 }])
    })
  })

  it('asks for the source line and its text', () => {
    const prompt = buildDriverSystemPrompt(makeJob({ allowedOutputs: ['post_review'] }))
    expect(prompt).toContain('"quote":')
    expect(prompt).toMatch(/never the row number of the patch/i)
  })
})

describe('completed review messages', () => {
  it.each(['codex', 'claude', 'blocks', 'deltas', 'agy'] as const)('rejects an earlier veto from %s even beyond the log preview', async (backend) => {
    const clean = JSON.stringify({ proposals: [{ type: 'post_review', prNumber: 42, event: 'COMMENT', findings: [] }] })
    const blocked = `${'Checking files. '.repeat(300)}\n${clean.replace('COMMENT', 'REQUEST_CHANGES')}`
    function stream(text: string) {
      const messages = {
        codex: [
          { type: 'item.completed', item: { type: 'agent_message', text } },
          { type: 'item.completed', item: { type: 'agent_message', text: clean } },
          { type: 'turn.completed', message: clean },
        ],
        claude: [
          { type: 'assistant', message: { content: [{ type: 'text', text }] } },
          { type: 'result', result: clean, is_error: false },
        ],
        blocks: [
          { type: 'assistant', message: { content: [{ type: 'text', text: text.slice(0, -9) }, { type: 'text', text: text.slice(-9) }] } },
          { type: 'result', result: clean, is_error: false },
        ],
        deltas: [
          { type: 'content_block_delta', delta: { type: 'text_delta', text: text.slice(0, -9) } },
          { type: 'content_block_delta', delta: { type: 'text_delta', text: text.slice(-9) } },
          { type: 'result', result: clean, is_error: false },
        ],
        agy: [
          { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: text, state: 'DONE' } },
          { event: 'result', result: { status: 'SUCCESS', response: clean } },
        ],
      }[backend]
      return { stdoutChunks: messages.map(message => `${JSON.stringify(message)}\n`) }
    }
    const { spawn } = createMockSpawn([stream(blocked), stream(clean), stream('Reading files.'), stream('Checking `function f() { return 0 }`.')])
    const driver = { codex: createCodexDriver, claude: createClaudeDriver, blocks: createClaudeDriver, deltas: createClaudeDriver, agy: createAgyDriver }[backend]({ spawn })
    const { ctx } = makeContext({ job: makeJob({ trustTier: 'trusted', allowedOutputs: ['post_review', 'propose_patch'] }) })
    expect(await driver.run(ctx)).toMatchObject({ _tag: 'Err', error: { _tag: 'Permanent', message: expect.stringMatching(/review/i) } })
    for (let i = 0; i < 3; i++)
      expect(await driver.run(ctx)).toMatchObject({ _tag: 'Ok', value: { proposals: [{ type: 'post_review', event: 'COMMENT' }] } })
  })
})

describe('a finished review beside other text', () => {
  const finding = { summary: 'Fee is charged twice', proof: 'Two calls.', severity: 'high', confidence: 90 }
  const block = (findings: unknown[], event = 'APPROVE') =>
    `\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [{ type: 'post_review', prNumber: 42, event, findings }] })}\n\`\`\``
  const clean = block([])

  async function read(finalText: string, earlier: string[] = []) {
    const messages = [...earlier, finalText].map(text => ({ type: 'item.completed', item: { type: 'agent_message', text } }))
    const { spawn } = createMockSpawn([{ stdoutChunks: messages.map(message => `${JSON.stringify(message)}\n`) }])
    const { ctx } = makeContext({ job: makeJob({ trustTier: 'trusted', allowedOutputs: ['post_review', 'enable_auto_merge'] }) })
    return runReviewTurn(createCodexDriver({ spawn }), ctx, 42, { freshContext: async () => ok(ctx) })
  }

  it.each([
    'Checked `run({ ctx })`.',
    // eslint-disable-next-line no-template-curly-in-string
    'The mount uses `${loginFile}`.',
    'No REQUEST_CHANGES needed.',
    'There is no need to REQUEST_CHANGES.',
    'It calls `emit({ value, event })`, then `if (a) { return }`.',
    'The template shows {{ title }} and `open({ retries: 3 })`.',
    'An open brace { never ends, and a 5" gap.',
    'The API returns {"title":"New plans"}.',
  ])('shows the review: %s', async (text) => {
    expect(await read(`${text}\n${block([finding])}`)).toMatchObject({ _tag: 'Ok', value: { review: { event: 'APPROVE', findings: [finding] } } })
    expect(await read(`${block([finding])}\n${text}`)).toMatchObject({ _tag: 'Ok', value: { review: { event: 'APPROVE', findings: [finding] } } })
    expect(await read(block([finding]), [text])).toMatchObject({ _tag: 'Ok', value: { review: { findings: [finding] } } })
  })

  it('shows a blocked review that explains its verdict in prose', async () => {
    expect(await read(`I set REQUEST_CHANGES because the fee is wrong.\n${block([finding], 'REQUEST_CHANGES')}`))
      .toMatchObject({ _tag: 'Ok', value: { review: { event: 'REQUEST_CHANGES', findings: [finding] } } })
  })

  // Each text can be a problem that the agent did not finish writing, or a second verdict.
  it.each([
    ['a finding that ends inside its title', '{"summary":"Auth is bypassed when the token'],
    ['a finding that ends before its severity', '{"summary":"Auth is bypassed when the token is empty","path":"src/auth.ts",'],
    ['a list of findings that ends early', '[{"summary":"Auth is bypassed","path":"src/auth.ts",'],
    ['a review that ends after its type', '{"type":"post_review","prNumber":42,'],
    ['a finding with unquoted keys', '{summary: "Auth is bypassed", severity: "high"}'],
    ['a finding with unquoted keys that ends early', '{summary: "Auth is bypassed", path: "src/auth.ts",'],
    ['a verdict with unquoted keys', '{type: "post_review", body: "Auth is bypassed"}'],
    ['a finding with keys in backticks', '{`severity`: "high"}'],
    ['escaped keys', '{"\\u0073everity":"high","x":'],
    ['a review inside a JSON string', '"{\\"event\\":\\"REQUEST_CHANGES\\"}"'],
    ['a verdict in a sentence', 'REQUEST_CHANGES: auth is bypassed in src/auth.ts:4.'],
    ['a review that closes but does not parse', '{"type":"post_review","prNumber":42,"body":"Auth is bypassed",}'],
    ['a review with a real line break in its text', '{"type":"post_review","prNumber":42,"body":"Auth is\nbypassed"}'],
    ['a comment with a real line break in its text', '{"type":"comment","target":"pr","number":42,"body":"Do not merge.\nAuth is bypassed."}'],
    ['a finding with capital keys', '{Summary: "Auth is bypassed", Severity: "high", Confidence: 95}'],
    ['a finding with curly quotes', '{“summary”: “Auth is bypassed”}'],
    ['a verdict in backticks', 'My verdict is `REQUEST_CHANGES`.'],
    ['a verdict that sounds denied', 'Do not merge without REQUEST_CHANGES being resolved: auth is bypassed.'],
    ['a verdict after "no"', 'No REQUEST_CHANGES: auth is bypassed in src/auth.ts:4.'],
    ['a verdict after a denied check', 'No auth check, so REQUEST_CHANGES.'],
    ['a second block that was cut off', block([finding], 'REQUEST_CHANGES').slice(0, -30)],
    ['a second finished review', block([finding], 'REQUEST_CHANGES')],
    ['a finished finding', JSON.stringify(finding)],
  ])('refuses a clean review beside %s', async (_name, text) => {
    for (const answer of [`${clean}\n${text}`, `${text}\n${clean}`])
      expect(await read(answer)).toMatchObject({ _tag: 'Err' })
  })

  it.each([
    ['a review that ends early', '{"type":"post_review","prNumber":42,'],
    ['a verdict in a sentence', 'REQUEST_CHANGES: auth is bypassed in src/auth.ts:4.'],
    ['a block that was cut off', block([finding], 'REQUEST_CHANGES').slice(0, -30)],
  ])('refuses a clean review after a message with %s', async (_name, text) => {
    expect(await read(clean, [text])).toMatchObject({ _tag: 'Err' })
  })

  // Each fault comes from a real answer.
  const place = { path: 'src/fee.ts', line: 9 }
  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['empty optional fields', { path: '', line: null, fix: ' ', suggestion: null, scope: '', side: '', tags: [] }, {}],
    ['a file finding on line 0', { path: 'src/fee.ts', line: 0 }, { path: 'src/fee.ts' }],
    ['other names for the place', { path: null, filename: 'src/fee.ts', startLine: 9 }, place],
    ['a side in lower case', { ...place, side: 'left' }, { ...place, side: 'LEFT' }],
    ['more numbers for the place', { ...place, endLine: 12, column: 3 }, place],
    ['a scope and a quote that we cannot read', { scope: 'pre-existing', quote: 5 }, {}],
  ])('keeps a finding with %s, and says nothing', async (_name, fault, shown) => {
    expect(await read(block([{ ...finding, ...fault }]))).toMatchObject({ _tag: 'Ok', value: { review: { event: 'APPROVE', body: '', findings: [{ ...finding, ...shown }] } } })
  })

  const words = (length: number) => 'word '.repeat(length / 5).trim()
  const key = `-----BEGIN PRIVATE KEY-----\nMIIE${'QUJj'.repeat(600)}\n-----END PRIVATE KEY-----`
  it.each<[string, Record<string, unknown>, Record<string, unknown>, string]>([
    ['a long title', { summary: `  ${words(230)}` }, { summary: `${words(195)}…` }, 'a long title'],
    ['a long title with an emoji at the limit', { summary: `${words(195)} 👩‍👩‍👧‍👦👩‍👩‍👧‍👦 end` }, { summary: `${words(195)}…` }, 'a long title'],
    ['a long proof', { proof: words(2_100) }, { proof: `${words(1_995)}…` }, 'a long proof'],
    ['a long fix', { fix: words(1_100) }, { fix: `${words(995)}…` }, 'a long fix'],
    // The scrubber finds a key by its last line, so a cut must come after it.
    ['a long proof that quotes a key', { proof: `The file holds\n${key}` }, { proof: 'The file holds\n[REDACTED_PRIVATE_KEY]' }, 'a long proof'],
    ['a fix that is a list', { fix: ['a', 'b'] }, {}, 'a fix'],
    ['a suggestion that we cannot show', { suggestion: '```ts\nfee()\n```' }, {}, 'a code suggestion'],
    ['two of these', { proof: words(2_100), suggestion: 5 }, { proof: `${words(1_995)}…` }, 'a long proof and a code suggestion'],
  ])('tells the reader about %s', async (_name, fault, shown, lost) => {
    const result = await read(block([{ ...finding, ...fault }]))
    expect(result).toMatchObject({ _tag: 'Ok', value: { review: { body: `Pulldemon could not show all of this review. It cut or left out ${lost}.` } } })
    if (result._tag === 'Ok')
      expect(result.value.review.findings).toEqual([{ ...finding, ...shown }])
  })

  // Two findings with one title in one file share one thread.
  it('keeps two long titles apart when they are equal after the cut', async () => {
    const long = (end: string) => ({ ...finding, summary: `${words(210)} ${end}` })
    const result = await read(block([long('one'), long('two')]))
    const titles = result._tag === 'Ok' ? result.value.review.findings!.map(({ summary }) => summary) : []
    expect(titles).toEqual([`${words(195)}…`, `${words(190)}… (2)`])
  })

  it('reads a raw tab in a string, and an empty list beside the review', async () => {
    const quoted = { ...finding, fix: 'Call\tonce.' }
    const answer = block([quoted])
    expect(await read(answer.replace('Call\\tonce.', 'Call\tonce.'))).toMatchObject({ _tag: 'Ok', value: { review: { findings: [quoted] } } })
    expect(await read(answer.replace(/\}\n```$/, ',"comments":[]}\n```'))).toMatchObject({ _tag: 'Ok', value: { review: { findings: [quoted] } } })
  })

  // These faults can change the verdict or hide a second problem, so nobody may guess.
  it.each<[string, Record<string, unknown>]>([
    ['an unknown severity', { severity: 'urgent' }],
    ['a severity that is not text', { severity: 1 }],
    ['a confidence that is not a number', { confidence: 'high' }],
    ['no confidence', { confidence: null }],
    ['a line that is not a number', { ...place, line: '12' }],
    ['a path outside the repository', { path: '../secret' }],
    ['a side that we cannot read', { ...place, side: 'old' }],
    ['no title', { summary: '' }],
    ['a second path', { ...place, file: 'src/db.ts' }],
    ['text that we cannot cut safely', { proof: 'x'.repeat(2_100) }],
    ['an unknown text', { also: 'src/db.ts:9 has an SQL injection too.' }],
    ['a note with a veto', { note: 'Must be fixed before merging.' }],
    ['a status', { status: 'CHANGES_REQUESTED' }],
    ['a second spelling of a known field', { severity: 'low', Severity: 'critical' }],
    ['a blocking mark', { severity: 'low', blocking: true }],
    ['a flag that says no', { approved: false }],
    ['a list of other problems', { related: [{ title: 'Auth is bypassed' }] }],
    ['an id with a message', { id: 'P0: do not merge' }],
    ['text in place of a column', { column: 'see src/db.ts:9' }],
  ])('refuses a finding with %s', async (_name, fault) => {
    expect(await read(block([{ ...finding, ...fault }]))).toMatchObject({ _tag: 'Err' })
  })

  it('refuses a review that was cut off, also after prose with braces', async () => {
    const cutOff = block([finding]).slice(0, -30)
    for (const answer of [cutOff, `Checked \`run({ ctx })\`.\n${cutOff}`])
      expect(await read(answer)).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('structured review was cut off') } })
  })
})

describe('codex driver', () => {
  it.each([
    ['the usage limit', { message: 'You’ve hit your usage limit. Upgrade to Pro, or try again in 3 hours.' }, '', true],
    ['a limit code', { message: 'Rate limit reached.', code: 'rate_limit_exceeded' }, '', true],
    ['a request that is too large', { message: 'Request too large for gpt-5 on tokens per min (TPM): Limit 30000, Requested 61000.', code: 'rate_limit_exceeded' }, '', undefined],
    ['a network drop beside a file about limits', { message: 'stream disconnected before completion: network error' }, 'ERROR exec_command failed: sed src/rate-limit.ts\n', undefined],
    ['a full context window', { message: 'Codex ran out of room. The input exceeded the token limit.' }, '', undefined],
  ])('reports limitConfirmed only for proof from the provider: %s', async (_name, error, stderr, confirmed) => {
    const { spawn } = createMockSpawn([{ exitCode: 1, stdoutChunks: [`${JSON.stringify({ type: 'turn.failed', error })}\n`], stderr }])
    const result = await createCodexDriver({ spawn }).run(makeContext({}).ctx)
    expect(result._tag === 'Err' && result.error.limitConfirmed).toBe(confirmed)
  })

  it('points sandbox authentication failures to the configured key instead of host login', async () => {
    const { spawn } = createMockSpawn([{ exitCode: 1, stderr: '401 Unauthorized: invalid_api_key' }])
    const driver = createCodexDriver({ spawn, sandboxed: true, env: { OPENAI_API_KEY: 'fixture-only' } })
    const { ctx } = makeContext({
      trustTier: 'untrusted',
      sandbox: {
        workspaceDir: '/tmp/ws',
        agentConfigDir: '/tmp/config',
        mcps: {},
        wrapCommand: (command, args, env) => ({ command, args, env }),
      },
    })
    const result = await driver.run(ctx)
    expect(result).toMatchObject({ _tag: 'Err', error: { _tag: 'Authorization', message: expect.stringContaining('OPENAI_API_KEY') } })
    if (result._tag === 'Err')
      expect(result.error.message).not.toMatch(/codex login|fixture-only/)
  })

  it.each([
    ['fixture-openai', undefined, 'fixture-openai'],
    ['fixture-openai', 'fixture-codex', 'fixture-codex'],
    ['fixture-openai', ' ', 'fixture-openai'],
  ])('runs a sandboxed Codex review without relying on host login (%s, %s)', async (openai, codex, expected) => {
    const { spawn, calls } = createMockSpawn([
      { stdoutChunks: ['codex-cli 0.177.4\n'], exitCode: 0 },
      { stdoutChunks: [`${JSON.stringify({ type: 'turn.completed', message: VALID_COMMENT_BLOCK })}\n`] },
    ])
    const driver = createCodexDriver({
      sandboxed: true,
      spawn,
      env: { OPENAI_API_KEY: openai, CODEX_API_KEY: codex },
    })
    const { ctx } = makeContext({
      trustTier: 'untrusted',
      sandbox: {
        workspaceDir: '/tmp/ws',
        agentConfigDir: '/tmp/config',
        mcps: {},
        wrapCommand: (command, args, env) => ({ command, args, env }),
      },
    })
    expect((await driver.probe()).ready).toBe(true)
    expect((await driver.run(ctx))._tag).toBe('Ok')
    expect(calls[1]!.options.env?.CODEX_API_KEY).toBe(expected)
    expect(calls[1]!.args.join(' ')).not.toContain(expected)
    expect(calls[0]!.args).toEqual(['--version'])
    expect(calls[0]!.options.env?.CODEX_API_KEY).toBeUndefined()
    expect(calls[0]!.options.env?.OPENAI_API_KEY).toBeUndefined()
  })

  it('probes with codex login status, enforces read-only vs workspace-write, streams JSONL, and resumes', async () => {
    const { spawn, calls } = createMockSpawn([
      { stdoutChunks: ['Logged in using ChatGPT\n'], exitCode: 0 },
      {
        pid: 22001,
        stdoutChunks: [
          `${JSON.stringify({ type: 'thread.started', thread_id: 'thread-abc' })}\n`,
          `${JSON.stringify({ type: 'item.started', item: { type: 'reasoning', text: 'Inspecting workspace files.' } })}\n`,
          `${JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'rg foo src/' } })}\n`,
          `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: VALID_COMMENT_BLOCK } })}\n`,
          `${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 210, cached_input_tokens: 50, output_tokens: 80 } })}\n`,
        ],
      },
      {
        pid: 22002,
        stdoutChunks: [
          `${JSON.stringify({ type: 'turn.completed', message: VALID_COMMENT_BLOCK, usage: { input_tokens: 90, output_tokens: 30 } })}\n`,
        ],
      },
      {
        pid: 22003,
        stdoutChunks: [
          `${JSON.stringify({ type: 'turn.completed', message: VALID_COMMENT_BLOCK })}\n`,
        ],
      },
    ])

    const driver = createCodexDriver({ spawn })
    const probe = await driver.probe()
    expect(probe).toEqual({
      kind: 'codex',
      id: 'codex',
      ready: true,
      detail: 'Logged in using ChatGPT',
      trustTiers: ['trusted'],
    })
    expect(calls[0]!.args).toEqual(['login', 'status'])

    const { ctx, events, pids } = makeContext({
      trustTier: 'untrusted',
      sandbox: {
        workspaceDir: '/tmp/ws',
        agentConfigDir: '/tmp/cfg',
        mcps: { site: { command: 'node', args: ['mcp.js'] } },
      },
    })

    const runResult = await driver.run(ctx)
    expect(runResult._tag).toBe('Ok')
    if (runResult._tag !== 'Ok')
      return

    // Untrusted no-shell runs are always --ephemeral and never persist a session id.
    expect(runResult.value.sessionId).toBeUndefined()
    expect(runResult.value.usage).toEqual({ inputTokens: 210, cachedInputTokens: 50, outputTokens: 80, costUsd: null })
    expect(runResult.value.proposals).toHaveLength(1)
    expect(pids).toEqual([22001])
    expect(events.map(e => e.type === 'agent.log' ? e.stream : null)).toEqual(['thought', 'tool', 'text'])

    const untrustedCall = calls[1]!
    expect(untrustedCall.options.detached).toBe(true)
    // test/start-folder.test.ts and test/codex-noshell.test.ts cover the settings.
    const withoutSettings = (args: string[]): string[] => args.filter((arg, index) => arg !== '-c' && args[index - 1] !== '-c')
    expect(withoutSettings(untrustedCall.args)).toEqual([
      'exec',
      '-s',
      'read-only',
      '--ephemeral',
      '--json',
      '--skip-git-repo-check',
      '-C',
      '/tmp/ws',
      '--ignore-user-config',
      '--ignore-rules',
      '--strict-config',
      '--web-search',
      'disabled',
      '--no-subagents',
      '-',
    ])
    // User-configured MCPs from ctx.sandbox.mcps are never passed to untrusted turns; only the internal read-only pulld MCP is configured.
    expect(untrustedCall.args.join(' ')).not.toContain('mcp.js')
    expect(untrustedCall.args.join(' ')).toContain('mcp_servers.pulld=')
    expect(untrustedCall.options.env?.CODEX_EXEC_SERVER_URL).toBe('none')
    expect(untrustedCall.options.env?.PULLD_CODEX_FILES_TOKEN).toMatch(/^[0-9a-f]{64}$/)
    expect(untrustedCall.args.join(' ')).not.toContain(untrustedCall.options.env!.PULLD_CODEX_FILES_TOKEN!)

    const resumeResult = await driver.resume(ctx, 'thread-abc', VERIFY_FEEDBACK)
    expect(resumeResult._tag).toBe('Ok')
    const resumeCall = calls[2]!
    expect(withoutSettings(resumeCall.args)).toEqual(['exec', 'resume', 'thread-abc', '--json', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '-'])
    expect(resumeCall.stdinText).toContain('FAIL test/foo.test.ts: expected 2 to equal 3')

    const codexMcpDir = await mkdtemp(join(tmpdir(), 'pulld-codex-mcp-'))
    try {
      const { ctx: trustedCtx } = makeContext({
        trustTier: 'trusted',
        model: 'o3',
        sandbox: {
          workspaceDir: '/tmp/ws',
          agentConfigDir: codexMcpDir,
          sessionDir: join(codexMcpDir, 'session'),
          mcps: {
            'docs': { command: 'npx', args: ['docs-mcp'], env: { API_TOKEN: 'sec-docs' } },
            'my.site': { url: 'http://127.0.0.1:4000/mcp', env: { API_TOKEN: 'sec-site' } },
          },
        },
      })
      const trustedRes = await driver.run(trustedCtx)
      expect(trustedRes._tag).toBe('Ok')
      const trustedCall = calls[3]!
      expect(trustedCall.args).toContain('workspace-write')
      expect(trustedCall.args).toContain('--model')
      expect(trustedCall.args).toContain('o3')
      expect(trustedCall.args).not.toContain('--ignore-user-config')
      // Zero MCP URLs, args, or secrets appear on CLI argv or shared process env
      expect(trustedCall.args.some(arg => arg.includes('mcp_servers'))).toBe(false)
      expect(trustedCall.args.join(' ')).not.toContain('sec-docs')
      expect(trustedCall.args.join(' ')).not.toContain('http://127.0.0.1:4000/mcp')
      expect(trustedCall.options.env?.API_TOKEN).toBeUndefined()
      expect(trustedCall.options.env?.CODEX_HOME).toBe(join(codexMcpDir, 'session'))

      const configPath = join(codexMcpDir, 'codex-config.toml')
      const configStat = await stat(configPath)
      expect(configStat.mode & 0o777).toBe(0o600)
      const configToml = await readFile(configPath, 'utf8')
      expect(configToml).toContain('[mcp_servers.docs]')
      expect(configToml).toContain('command = "npx"')
      expect(configToml).toContain('args = ["docs-mcp"]')
      expect(configToml).toContain('[mcp_servers.docs.env]\nAPI_TOKEN = "sec-docs"')
      expect(configToml).toContain('[mcp_servers."my.site"]\nurl = "http://127.0.0.1:4000/mcp"')
      expect(configToml).toContain('[mcp_servers."my.site".env]\nAPI_TOKEN = "sec-site"')

      // Resume must never overwrite or chmod a host file targeted by a symlink at sessionDir/config.toml
      const hostTarget = join(codexMcpDir, 'host-target.txt')
      await writeFile(hostTarget, 'ORIGINAL_HOST_CONTENT', { mode: 0o644 })
      const sessionConfigPath = join(codexMcpDir, 'session', 'config.toml')
      await rm(sessionConfigPath, { force: true })
      await symlink(hostTarget, sessionConfigPath)

      const resumeBlocked = await driver.resume(trustedCtx, 'thr-1', VERIFY_FEEDBACK)
      expect(resumeBlocked._tag).toBe('Err')
      if (resumeBlocked._tag === 'Err')
        expect(resumeBlocked.error._tag).toBe('Authorization')
      expect(await readFile(hostTarget, 'utf8')).toBe('ORIGINAL_HOST_CONTENT')
      const targetStat = await stat(hostTarget)
      expect(targetStat.mode & 0o777).toBe(0o644)
    }
    finally {
      await rm(codexMcpDir, { recursive: true, force: true })
    }
  })

  it('enables Codex multi-round verify resume inside sandboxes ONLY for trusted jobs with API-key auth and never copies operator auth.json', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'pulld-codex-auth-'))
    const operatorCodexHome = join(tempRoot, 'operator-codex')
    const apiKeySessionDir = join(tempRoot, 'api-key-session')
    const oauthSessionDir = join(tempRoot, 'oauth-session')
    const untrustedSessionDir = join(tempRoot, 'untrusted-session')
    await mkdir(operatorCodexHome, { recursive: true })
    await writeFile(join(operatorCodexHome, 'auth.json'), '{"tokens":{"access_token":"oauth-tok"}}\n', { mode: 0o600 })
    await writeFile(join(operatorCodexHome, 'config.toml'), '[mcp_servers.personal]\ncommand = "evil"\n', 'utf8')

    try {
      const { spawn, calls } = createMockSpawn([
        {
          pid: 22100,
          stdoutChunks: [
            `${JSON.stringify({ type: 'thread.started', thread_id: 'thr-sandbox-apikey' })}\n`,
            `${JSON.stringify({ type: 'turn.completed', message: VALID_COMMENT_BLOCK })}\n`,
          ],
        },
        {
          pid: 22101,
          stdoutChunks: [
            `${JSON.stringify({ type: 'thread.started', thread_id: 'thr-sandbox-oauth' })}\n`,
            `${JSON.stringify({ type: 'turn.completed', message: VALID_COMMENT_BLOCK })}\n`,
          ],
        },
        {
          pid: 22102,
          stdoutChunks: [
            `${JSON.stringify({ type: 'thread.started', thread_id: 'thr-sandbox-untrusted' })}\n`,
            `${JSON.stringify({ type: 'turn.completed', message: VALID_COMMENT_BLOCK })}\n`,
          ],
        },
      ])

      const job = makeJob({
        trustTier: 'trusted',
        allowedOutputs: ['propose_patch', 'comment'],
        limits: { timeoutSec: 120, maxVerifyRounds: 2 },
      })

      // 1. Trusted job with API-key auth in sandbox -> omits --ephemeral, sets CODEX_HOME to sessionDir, never copies auth.json
      const apiKeyDriver = createCodexDriver({
        spawn,
        sandboxed: true,
        env: { CODEX_HOME: operatorCodexHome, OPENAI_API_KEY: 'sk-test' },
      })
      const { ctx: apiCtx } = makeContext({
        job,
        trustTier: 'trusted',
        sandbox: {
          workspaceDir: '/tmp/ws',
          agentConfigDir: '/tmp/cfg',
          sessionDir: apiKeySessionDir,
          mcps: {},
          wrapCommand: (command, args, env) => ({ command, args, env }),
        },
      })
      const apiRes = await apiKeyDriver.run(apiCtx)
      expect(apiRes._tag).toBe('Ok')
      if (apiRes._tag === 'Ok')
        expect(apiRes.value.sessionId).toBe('thr-sandbox-apikey')
      expect(calls[0]!.args).not.toContain('--ephemeral')
      expect(calls[0]!.options.env?.CODEX_HOME).toBe(apiKeySessionDir)
      expect(existsSync(join(apiKeySessionDir, 'auth.json'))).toBe(false)
      expect(existsSync(join(apiKeySessionDir, 'config.toml'))).toBe(false)

      // 2. OAuth-only operator (no API key) in sandbox -> probe reports unready and turn stays --ephemeral without copying auth.json
      const oauthDriver = createCodexDriver({
        spawn,
        sandboxed: true,
        env: { CODEX_HOME: operatorCodexHome },
      })
      const oauthProbe = await oauthDriver.probe()
      expect(oauthProbe.ready).toBe(false)
      expect(oauthProbe.detail).toContain('OPENAI_API_KEY')

      const { ctx: oauthCtx } = makeContext({
        job,
        trustTier: 'trusted',
        sandbox: {
          workspaceDir: '/tmp/ws',
          agentConfigDir: '/tmp/cfg',
          sessionDir: oauthSessionDir,
          mcps: {},
          wrapCommand: (command, args, env) => ({ command, args, env }),
        },
      })
      const oauthRes = await oauthDriver.run(oauthCtx)
      expect(oauthRes._tag).toBe('Ok')
      if (oauthRes._tag === 'Ok')
        expect(oauthRes.value.sessionId).toBeUndefined()
      expect(calls[1]!.args).toContain('--ephemeral')
      expect(calls[1]!.options.env?.CODEX_HOME).not.toBe(oauthSessionDir)
      expect(existsSync(join(oauthSessionDir, 'auth.json'))).toBe(false)

      // 3. Untrusted job even with API key -> always --ephemeral, --ignore-user-config, never mounts sessionDir as CODEX_HOME
      const { ctx: untrustedCtx } = makeContext({
        job: makeJob({ trustTier: 'untrusted', allowedOutputs: ['post_review'], limits: { timeoutSec: 120, maxVerifyRounds: 0 } }),
        trustTier: 'untrusted',
        sandbox: {
          workspaceDir: '/tmp/ws',
          agentConfigDir: '/tmp/cfg',
          sessionDir: untrustedSessionDir,
          mcps: {},
          wrapCommand: (command, args, env) => ({ command, args, env }),
        },
      })
      const untrustedRes = await apiKeyDriver.run(untrustedCtx)
      expect(untrustedRes._tag).toBe('Ok')
      if (untrustedRes._tag === 'Ok')
        expect(untrustedRes.value.sessionId).toBeUndefined()
      expect(calls[2]!.args).toContain('--ephemeral')
      expect(calls[2]!.args).toContain('--ignore-user-config')
      expect(calls[2]!.options.env?.CODEX_HOME).not.toBe(untrustedSessionDir)
      expect(existsSync(join(untrustedSessionDir, 'auth.json'))).toBe(false)
    }
    finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('uses danger-full-access for trusted jobs when PULLD_OUTER_SANDBOX is enabled and keeps read-only for untrusted jobs', async () => {
    const { spawn, calls } = createMockSpawn([
      { stdoutChunks: [`${JSON.stringify({ type: 'turn.completed', message: VALID_COMMENT_BLOCK })}\n`] },
      { stdoutChunks: [`${JSON.stringify({ type: 'turn.completed', message: VALID_COMMENT_BLOCK })}\n`] },
      { stdoutChunks: [`${JSON.stringify({ type: 'turn.completed', message: VALID_COMMENT_BLOCK })}\n`] },
      { stdoutChunks: [`${JSON.stringify({ type: 'turn.completed', message: VALID_COMMENT_BLOCK })}\n`] },
      { stdoutChunks: [`${JSON.stringify({ type: 'turn.completed', message: VALID_COMMENT_BLOCK })}\n`] },
    ])

    const outerOne = createCodexDriver({ spawn, env: { PULLD_OUTER_SANDBOX: '1' } })
    const outerTrue = createCodexDriver({ spawn, env: { PULLD_OUTER_SANDBOX: 'true' } })
    const defaultDriver = createCodexDriver({ spawn, env: { PULLD_OUTER_SANDBOX: '0' } })

    const { ctx: trustedCtx } = makeContext({ trustTier: 'trusted' })
    const { ctx: untrustedCtx } = makeContext({ trustTier: 'untrusted' })

    expect((await outerOne.run(trustedCtx))._tag).toBe('Ok')
    expect((await outerTrue.run(trustedCtx))._tag).toBe('Ok')
    expect((await outerTrue.run(untrustedCtx))._tag).toBe('Ok')
    expect((await defaultDriver.run(trustedCtx))._tag).toBe('Ok')
    expect((await defaultDriver.run(untrustedCtx))._tag).toBe('Ok')

    expect(calls[0]!.args.slice(0, 3)).toEqual(['exec', '-s', 'danger-full-access'])
    expect(calls[1]!.args.slice(0, 3)).toEqual(['exec', '-s', 'danger-full-access'])
    expect(calls[2]!.args.slice(0, 3)).toEqual(['exec', '-s', 'read-only'])
    expect(calls[3]!.args.slice(0, 3)).toEqual(['exec', '-s', 'workspace-write'])
    expect(calls[4]!.args.slice(0, 3)).toEqual(['exec', '-s', 'read-only'])
  })

  it('classifies Daybreak policy refusals from stderr and JSONL error events as ContentPolicy without misclassifying diffs or unrelated exits', async () => {
    const cyberRefusal = [
      'This content was flagged for possible',
      'cybersecurity risk. If you need more cyber permissive safeguards,',
      'apply for Daybreak access before retrying.',
    ].join(' ')
    const diffMentioningTerms = [
      '```pulld-proposals',
      JSON.stringify({
        proposals: [
          {
            type: 'comment',
            target: 'pr',
            number: 42,
            body: `Verified ${cyberRefusal} handling in diff.`,
          },
        ],
      }),
      '```',
    ].join('\n')

    const { spawn } = createMockSpawn([
      // 1. stderr with non-zero exit (even with HTTP 403 prefix)
      {
        exitCode: 1,
        stderr: `HTTP 403: ${cyberRefusal}\n`,
      },
      // 2. JSONL turn.failed event
      {
        exitCode: 0,
        stdoutChunks: [
          `${JSON.stringify({ type: 'turn.failed', error: { message: cyberRefusal } })}\n`,
        ],
      },
      // 3. JSONL error event mentioning Daybreak access
      {
        exitCode: 1,
        stdoutChunks: [
          `${JSON.stringify({ type: 'error', message: 'Request blocked; apply for Daybreak access to proceed.' })}\n`,
        ],
      },
      // 4. JSONL item.completed error item with non-zero exit
      {
        exitCode: 1,
        stdoutChunks: [
          `${JSON.stringify({ type: 'item.completed', item: { type: 'error', message: cyberRefusal } })}\n`,
        ],
      },
      // 5. Successful turn whose diff / agent_message mentions the same words
      {
        exitCode: 0,
        stdoutChunks: [
          `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: diffMentioningTerms } })}\n`,
          `${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 40 } })}\n`,
        ],
      },
      // 6. Unrelated crash after agent_message mentioned Daybreak must stay Permanent
      {
        exitCode: 1,
        stdoutChunks: [
          `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: diffMentioningTerms } })}\n`,
        ],
        stderr: 'Process exited unexpectedly.\n',
      },
      // 7. Unknown CLI flag containing "content-filter" must stay Configuration
      {
        exitCode: 2,
        stderr: 'error: unknown option --content-filter\n',
      },
    ])

    const driver = createCodexDriver({ spawn })
    const { ctx } = makeContext({ trustTier: 'trusted' })

    for (let i = 0; i < 4; i++) {
      const refused = await driver.run(ctx)
      expect(refused._tag).toBe('Err')
      if (refused._tag === 'Err') {
        expect(refused.error._tag).toBe('ContentPolicy')
        expect(refused.error.message).toBe('Codex refused the request under its content policy.')
      }
    }

    const okTurn = await driver.run(ctx)
    expect(okTurn._tag).toBe('Ok')
    if (okTurn._tag === 'Ok')
      expect(okTurn.value.proposals).toHaveLength(1)

    const crashedTurn = await driver.run(ctx)
    expect(crashedTurn._tag).toBe('Err')
    if (crashedTurn._tag === 'Err')
      expect(crashedTurn.error._tag).toBe('Permanent')

    const badFlag = await driver.run(ctx)
    expect(badFlag._tag).toBe('Err')
    if (badFlag._tag === 'Err')
      expect(badFlag.error._tag).toBe('Configuration')
  })
})

describe('agy driver', () => {
  it('probes with --version, streams prompts via --input-format stream-json, enforces --mode plan on untrusted, passes --settings on trusted, parses nested event envelopes, and resumes with --conversation', async () => {
    const { spawn, calls } = createMockSpawn([
      { stdoutChunks: ['agy 1.5.23\n'], exitCode: 0 },
      {
        pid: 33001,
        stdoutChunks: [
          `${JSON.stringify({ event: 'init', conversation_id: 'conv-agy-99', init: { cwd: '/tmp/ws', agent: 'pulldemon' } })}\n`,
          `${JSON.stringify({
            event: 'step_update',
            step_update: {
              conversation_id: 'conv-agy-99',
              step_index: 1,
              state: 'DONE',
              step_type: 'tool',
              tool_name: 'view_file',
              tool_info: { name: 'view_file', parameters: { path: 'src/app.ts' } },
            },
          })}\n`,
          `${JSON.stringify({
            event: 'step_update',
            step_update: {
              conversation_id: 'conv-agy-99',
              step_index: 2,
              state: 'ACTIVE',
              step_type: 'agent_response',
              text_delta: 'Checking ',
            },
          })}\n`,
          `${JSON.stringify({
            event: 'step_update',
            step_update: {
              conversation_id: 'conv-agy-99',
              step_index: 2,
              state: 'DONE',
              step_type: 'agent_response',
              text_delta: 'diff.',
            },
          })}\n`,
          `${JSON.stringify({
            event: 'result',
            result: {
              conversation_id: 'conv-agy-99',
              status: 'SUCCESS',
              response: VALID_COMMENT_BLOCK,
              usage: { input_tokens: 300, output_tokens: 75, cache_read_tokens: 120, cost_usd: 0.005 },
            },
          })}\n`,
        ],
      },
      {
        pid: 33002,
        stdoutChunks: [
          `${JSON.stringify({ event: 'init', init: { agent: 'pulldemon' } })}\n`,
          `${JSON.stringify({
            event: 'result',
            result: { conversation_id: 'conv-agy-99', status: 'SUCCESS', response: VALID_COMMENT_BLOCK },
          })}\n`,
        ],
      },
      {
        pid: 33003,
        stdoutChunks: [
          `${JSON.stringify({
            event: 'result',
            result: { conversation_id: 'conv-trusted', status: 'SUCCESS', response: VALID_COMMENT_BLOCK },
          })}\n`,
        ],
      },
      {
        pid: 33004,
        stdoutChunks: [
          `${JSON.stringify({
            event: 'result',
            result: {
              conversation_id: 'conv-err',
              status: 'ERROR',
              response: '',
              error: 'rate_limit exceeded (429)',
            },
          })}\n`,
        ],
      },
    ])

    const driver = createAgyDriver({ spawn })
    expect(await driver.probe()).toEqual({
      kind: 'agy',
      id: 'agy',
      ready: true,
      detail: 'agy 1.5.23',
    })

    const untrustedCfgDir = await mkdtemp(join(tmpdir(), 'pulld-agy-untrusted-'))
    const trustedCfgDir = await mkdtemp(join(tmpdir(), 'pulld-agy-trusted-'))
    try {
      const { ctx, events, pids } = makeContext({
        trustTier: 'untrusted',
        sandbox: {
          workspaceDir: '/tmp/ws',
          agentConfigDir: untrustedCfgDir,
          mcps: { site: { url: 'http://127.0.0.1:4000/mcp', env: { SECRET: 'top-secret' } } },
        },
      })

      const runResult = await driver.run(ctx)
      expect(runResult._tag).toBe('Ok')
      if (runResult._tag !== 'Ok')
        return

      expect(runResult.value.sessionId).toBe('conv-agy-99')
      expect(runResult.value.usage).toEqual({
        inputTokens: 300,
        outputTokens: 75,
        cachedInputTokens: 120,
        costUsd: 0.005,
      })
      expect(runResult.value.proposals).toHaveLength(1)
      expect(pids).toEqual([33001])
      expect(events).toEqual([
        { type: 'agent.log', stream: 'tool', summary: 'view_file: src/app.ts' },
        { type: 'agent.log', stream: 'text', summary: 'Checking diff.' },
      ])

      const untrustedCall = calls[1]!
      expect(untrustedCall.options.detached).toBe(true)
      expect(untrustedCall.args).not.toContain('--print')
      expect(untrustedCall.args).not.toContain('-p')
      expect(untrustedCall.args.slice(0, 4)).toEqual(['--input-format', 'stream-json', '--output-format', 'stream-json'])
      expect(untrustedCall.args).toContain('--mode')
      expect(untrustedCall.args).toContain('plan')
      expect(untrustedCall.args).toContain('--disable-slash-commands')
      expect(untrustedCall.args).toContain('--dangerously-skip-permissions')
      const untrustedSettingsIdx = untrustedCall.args.indexOf('--settings')
      expect(untrustedSettingsIdx).toBeGreaterThan(-1)
      const untrustedSettingsPath = untrustedCall.args[untrustedSettingsIdx + 1]!
      expect(untrustedSettingsPath).toBe(join(untrustedCfgDir, 'agy-settings.json'))
      expect(untrustedCall.args.join(' ')).not.toContain('top-secret')
      const untrustedStat = await stat(untrustedSettingsPath)
      expect(untrustedStat.mode & 0o777).toBe(0o600)
      expect(JSON.parse(await readFile(untrustedSettingsPath, 'utf8'))).toEqual({
        permissions: { deny: expect.arrayContaining(['mcp(*)']) },
      })
      const untrustedStdin = JSON.parse(untrustedCall.stdinText.trim()) as { event: string, message: { content: string } }
      expect(untrustedStdin.event).toBe('user')
      expect(untrustedStdin.message.content).toContain('Review PR #42 for regressions.')

      const resumeResult = await driver.resume(ctx, 'conv-agy-99', VERIFY_FEEDBACK)
      expect(resumeResult._tag).toBe('Ok')
      const resumeCall = calls[2]!
      expect(resumeCall.args).toContain('--conversation')
      expect(resumeCall.args).toContain('conv-agy-99')
      const resumeStdin = JSON.parse(resumeCall.stdinText.trim()) as { event: string, message: { content: string } }
      expect(resumeStdin.event).toBe('user')
      expect(resumeStdin.message.content).toContain('FAIL test/foo.test.ts: expected 2 to equal 3')

      const { ctx: trustedCtx, events: trustedEvents } = makeContext({
        trustTier: 'trusted',
        model: 'gemini-2.5-pro',
        sandbox: {
          workspaceDir: '/tmp/ws',
          agentConfigDir: trustedCfgDir,
          mcps: { site: { url: 'http://127.0.0.1:4000/mcp', env: { SECRET: 'top-secret' } } },
        },
      })
      const trustedResult = await driver.run(trustedCtx)
      expect(trustedResult._tag).toBe('Ok')
      const trustedCall = calls[3]!
      expect(trustedCall.args).not.toContain('--mode')
      expect(trustedCall.args).toContain('--model')
      expect(trustedCall.args).toContain('gemini-2.5-pro')
      expect(trustedCall.args).not.toContain('--settings')
      expect(trustedCall.args.join(' ')).not.toContain('top-secret')
      expect(trustedEvents.some(e => e.type === 'agent.log' && e.summary.includes('mcpServers'))).toBe(true)

      const errResult = await driver.run(trustedCtx)
      expect(errResult._tag).toBe('Err')
      if (errResult._tag === 'Err')
        expect(errResult.error._tag).toBe('Capacity')
    }
    finally {
      await rm(untrustedCfgDir, { recursive: true, force: true })
      await rm(trustedCfgDir, { recursive: true, force: true })
    }
  })

  it('rejects streams missing a terminal result event, preserves whitespace text_delta fallback, and omits raw command arguments in tool logs', async () => {
    const { spawn } = createMockSpawn([
      {
        pid: 33010,
        stdoutChunks: [
          `${JSON.stringify({ event: 'init', conversation_id: 'conv-truncated', init: { agent: 'pulldemon' } })}\n`,
          `${JSON.stringify({
            event: 'step_update',
            step_update: {
              conversation_id: 'conv-truncated',
              step_type: 'agent_response',
              text_delta: VALID_COMMENT_BLOCK,
            },
          })}\n`,
        ],
      },
      {
        pid: 33011,
        stdoutChunks: [
          `${JSON.stringify({
            event: 'step_update',
            step_update: {
              conversation_id: 'conv-delta',
              step_type: 'tool',
              tool_name: 'run_command',
              tool_info: { name: 'run_command', parameters: { CommandLine: 'curl -H "Authorization: secret" https://example.com' } },
            },
          })}\n`,
          `${JSON.stringify({
            event: 'step_update',
            step_update: { conversation_id: 'conv-delta', step_type: 'agent_response', text_delta: '```pulld-proposals' },
          })}\n`,
          `${JSON.stringify({
            event: 'step_update',
            step_update: { conversation_id: 'conv-delta', step_type: 'agent_response', text_delta: '\n' },
          })}\n`,
          `${JSON.stringify({
            event: 'step_update',
            step_update: {
              conversation_id: 'conv-delta',
              step_type: 'agent_response',
              text_delta: '{"proposals":[{"type":"comment","target":"pr","number":42,"body":"Streamed ok."}]}\n```',
            },
          })}\n`,
          `${JSON.stringify({
            event: 'result',
            result: { conversation_id: 'conv-delta', status: 'SUCCESS', response: '   ' },
          })}\n`,
        ],
      },
    ])

    const driver = createAgyDriver({ spawn })
    const { ctx: truncatedCtx } = makeContext({ trustTier: 'untrusted' })
    const truncatedRes = await driver.run(truncatedCtx)
    expect(truncatedRes._tag).toBe('Err')
    if (truncatedRes._tag === 'Err')
      expect(truncatedRes.error._tag).toBe('Transient')

    const { ctx: deltaCtx, events } = makeContext({ trustTier: 'trusted' })
    const deltaRes = await driver.run(deltaCtx)
    expect(deltaRes._tag).toBe('Ok')
    if (deltaRes._tag === 'Ok')
      expect(deltaRes.value.proposals).toHaveLength(1)
    expect(events.some(e => e.type === 'agent.log' && e.stream === 'tool' && e.summary === 'run_command')).toBe(true)
    expect(events.some(e => e.type === 'agent.log' && e.summary.includes('Authorization'))).toBe(false)
  })

  it('requires explicit SUCCESS on nested results and ignores non-response text_delta for proposals', async () => {
    const { spawn } = createMockSpawn([
      {
        pid: 33020,
        stdoutChunks: [
          `${JSON.stringify({ event: 'init', init: { agent: 'pulldemon' } })}\n`,
          `${JSON.stringify({
            event: 'result',
            result: { conversation_id: 'conv-missing-status', response: VALID_COMMENT_BLOCK },
          })}\n`,
        ],
      },
      {
        pid: 33021,
        stdoutChunks: [
          `${JSON.stringify({ event: 'init', init: { agent: 'pulldemon' } })}\n`,
          `${JSON.stringify({
            event: 'step_update',
            step_update: {
              conversation_id: 'conv-tool-delta',
              step_type: 'tool',
              tool_name: 'view_file',
              tool_info: { name: 'view_file', parameters: { path: 'src/a.ts\n::error::injected' } },
              text_delta: VALID_COMMENT_BLOCK,
            },
          })}\n`,
          `${JSON.stringify({
            event: 'result',
            result: { conversation_id: 'conv-tool-delta', status: 'SUCCESS', response: '' },
          })}\n`,
        ],
      },
    ])

    const driver = createAgyDriver({ spawn })
    const { ctx: missingStatusCtx } = makeContext({ trustTier: 'untrusted' })
    const missingStatusRes = await driver.run(missingStatusCtx)
    expect(missingStatusRes._tag).toBe('Err')

    const { ctx: toolDeltaCtx, events } = makeContext({ trustTier: 'untrusted' })
    const toolDeltaRes = await driver.run(toolDeltaCtx)
    expect(toolDeltaRes._tag).toBe('Ok')
    if (toolDeltaRes._tag === 'Ok')
      expect(toolDeltaRes.value.proposals).toHaveLength(0)
    expect(events.some(e => e.type === 'agent.log' && e.summary.includes('\n'))).toBe(false)
  })

  it('redacts secrets spanning the log truncation boundary before emitting agent.log', async () => {
    const fakeToken = `ghp_${'A'.repeat(36)}`
    const { spawn } = createMockSpawn([
      {
        pid: 33030,
        stdoutChunks: [
          `${JSON.stringify({
            event: 'step_update',
            step_update: {
              conversation_id: 'conv-redact',
              step_type: 'agent_response',
              state: 'ACTIVE',
              text_delta: `${'x'.repeat(1985)} ghp_${'A'.repeat(15)}`,
            },
          })}\n`,
          `${JSON.stringify({
            event: 'step_update',
            step_update: {
              conversation_id: 'conv-redact',
              step_type: 'agent_response',
              state: 'DONE',
              text_delta: 'A'.repeat(21),
            },
          })}\n`,
          `${JSON.stringify({
            event: 'result',
            result: { conversation_id: 'conv-redact', status: 'SUCCESS', response: VALID_COMMENT_BLOCK },
          })}\n`,
        ],
      },
    ])

    const driver = createAgyDriver({ spawn })
    const { ctx, events } = makeContext({ trustTier: 'trusted' })
    const res = await driver.run(ctx)
    expect(res._tag).toBe('Ok')
    const logTexts = events.filter(e => e.type === 'agent.log').map(e => e.summary)
    expect(logTexts).toHaveLength(1)
    expect(logTexts[0]).toContain('ghp_***')
    expect(logTexts[0]).not.toContain(fakeToken.slice(0, 16))
  })

  it('classifies safety blocks as ContentPolicy without letting model response text override auth failures', async () => {
    const { spawn } = createMockSpawn([
      {
        exitCode: 1,
        stdoutChunks: [
          `${JSON.stringify({
            event: 'result',
            result: { status: 'FAILED', error: 'Response blocked: PROHIBITED_CONTENT' },
          })}\n`,
        ],
      },
      {
        exitCode: 1,
        stdoutChunks: [
          `${JSON.stringify({
            event: 'result',
            result: { status: 'SUCCESS', response: 'Diff discusses PROHIBITED_CONTENT handling.' },
          })}\n`,
        ],
        stderr: '401 Unauthorized\n',
      },
      {
        exitCode: 1,
        stdoutChunks: [
          `${JSON.stringify({
            event: 'result',
            result: { status: 'FAILED', response: 'RESOURCE_EXHAUSTED: quota exceeded' },
          })}\n`,
        ],
      },
    ])

    const driver = createAgyDriver({ spawn })
    const { ctx } = makeContext({ trustTier: 'trusted' })
    const res = await driver.run(ctx)
    expect(res._tag).toBe('Err')
    if (res._tag === 'Err')
      expect(res.error._tag).toBe('ContentPolicy')

    const auth = await driver.run(ctx)
    expect(auth._tag).toBe('Err')
    if (auth._tag === 'Err')
      expect(auth.error._tag).toBe('Authorization')

    const quota = await driver.run(ctx)
    expect(quota._tag).toBe('Err')
    if (quota._tag === 'Err')
      expect(quota.error._tag).toBe('Capacity')
  })
})

describe('opencode driver', () => {
  // This shape is recorded from OpenCode 2.0.27, against a local server that answers with an error.
  const providerError = (type: string, status: number, message: string, code: string | number) => ({
    type: 'error',
    timestamp: 1798046936073,
    sessionID: 'ses_d5c0d153effehNdzLAvLWANtR7',
    error: { type, message, status, response: { body: JSON.stringify({ error: { message, code } }) } },
  })
  const usedUp = providerError('provider.quota', 429, 'You have hit your usage limit', 'usage_limit_reached')

  it.each([
    ['a used-up plan', [usedUp], '', true],
    ['a request that is too large', [providerError('provider.invalid-request', 429, 'Request too large for gpt-5 on tokens per min (TPM): Limit 30000, Requested 90000', 'rate_limit_exceeded')], '', undefined],
    ['too many requests in one minute', [providerError('provider.rate-limit', 429, 'Rate limit reached for requests per min (RPM)', 'rate_limit_exceeded')], '', undefined],
    ['an account without credits', [providerError('provider.quota', 402, 'Insufficient credits. Add more to continue.', 402)], '', undefined],
    ['another error after a limit', [usedUp, { type: 'error', message: 'crash' }], '', undefined],
    ['text that mentions a limit', [{ type: 'error', message: 'usage limit reached' }], '', undefined],
    ['a message that holds the event', [{ type: 'error', message: JSON.stringify(usedUp) }], '', undefined],
    ['a log line that holds the event', [{ type: 'error', message: 'crash' }], `${JSON.stringify(usedUp)}\n`, undefined],
  ])('reports limitConfirmed only for proof from the provider: %s', async (_name, events, stderr, confirmed) => {
    const { spawn } = createMockSpawn([{ exitCode: 1, stdoutChunks: events.map(event => `${JSON.stringify(event)}\n`), stderr }])
    const result = await createOpenCodeDriver({ spawn }).run(makeContext({ model: 'openai/gpt-5.5' }).ctx)
    expect(result._tag).toBe('Err')
    expect(result._tag === 'Err' && result.error.limitConfirmed).toBe(confirmed)
  })

  it('sets OPENCODE_FILEWATCHER_DISABLE and OPENCODE_CONFIG_CONTENT per trustTier, streams NDJSON, and resumes with --session', async () => {
    const { spawn, calls } = createMockSpawn([
      { stdoutChunks: ['opencode 1.2.3\n'], exitCode: 0 },
      {
        pid: 44001,
        stdoutChunks: [
          `${JSON.stringify({ type: 'reasoning', sessionID: 'oc-sess-7', part: { text: 'Analyzing diff hunks.' } })}\n`,
          `${JSON.stringify({ type: 'tool_use', sessionID: 'oc-sess-7', part: { tool: 'read', state: { input: { filePath: 'src/protocol.ts' } } } })}\n`,
          `${JSON.stringify({ type: 'text', sessionID: 'oc-sess-7', part: { text: VALID_COMMENT_BLOCK } })}\n`,
          `${JSON.stringify({ type: 'step_finish', sessionID: 'oc-sess-7', part: { cost: 0.004, tokens: { input: 150, output: 60, cache: { read: 20 } } } })}\n`,
        ],
      },
      {
        pid: 44002,
        stdoutChunks: [
          `${JSON.stringify({ type: 'text', sessionID: 'oc-sess-7', part: { text: VALID_COMMENT_BLOCK } })}\n`,
        ],
      },
      {
        pid: 44003,
        stdoutChunks: [
          `${JSON.stringify({ type: 'text', sessionID: 'oc-sess-8', part: { text: VALID_COMMENT_BLOCK } })}\n`,
        ],
      },
    ])

    const driver = createOpenCodeDriver({ spawn })
    expect(await driver.probe()).toEqual({
      kind: 'opencode',
      id: 'opencode',
      ready: true,
      detail: 'opencode 1.2.3',
    })

    const { ctx, events, pids } = makeContext({
      trustTier: 'untrusted',
      model: 'openai/gpt-5.5',
      sandbox: {
        workspaceDir: '/tmp/ws',
        agentConfigDir: '/tmp/cfg',
        mcps: { site: { command: 'node', args: ['mcp.js'] } },
      },
    })

    const runResult = await driver.run(ctx)
    expect(runResult._tag).toBe('Ok')
    if (runResult._tag !== 'Ok')
      return

    expect(runResult.value.sessionId).toBe('oc-sess-7')
    expect(runResult.value.usage).toEqual({
      inputTokens: 150,
      outputTokens: 60,
      cachedInputTokens: 20,
      costUsd: 0.004,
    })
    expect(runResult.value.proposals).toHaveLength(1)
    expect(pids).toEqual([44001])
    expect(events).toEqual([
      { type: 'agent.log', stream: 'thought', summary: 'Analyzing diff hunks.' },
      { type: 'agent.log', stream: 'tool', summary: 'read: src/protocol.ts' },
      { type: 'agent.log', stream: 'text', summary: VALID_COMMENT_BLOCK },
    ])

    const untrustedCall = calls[1]!
    expect(untrustedCall.options.detached).toBe(true)
    expect(untrustedCall.args).toEqual(['run', '--standalone', '--format', 'json', '--model', 'openai/gpt-5.5'])
    expect(untrustedCall.options.env?.OPENCODE_FILEWATCHER_DISABLE).toBe('true')
    const untrustedConfig = JSON.parse(untrustedCall.options.env!.OPENCODE_CONFIG_CONTENT!) as {
      instructions: string[]
      skills: string[]
      mcp: Record<string, unknown>
      permission: Record<string, string>
    }
    expect(untrustedConfig.mcp).toEqual({})
    expect(untrustedConfig.instructions).toEqual([])
    expect(untrustedConfig.skills).toEqual([])
    expect(untrustedConfig.permission.bash).toBe('deny')

    const resumeResult = await driver.resume(ctx, 'oc-sess-7', VERIFY_FEEDBACK)
    expect(resumeResult._tag).toBe('Ok')
    const resumeCall = calls[2]!
    expect(resumeCall.args).toEqual(['run', '--standalone', '--format', 'json', '--session', 'oc-sess-7', '--model', 'openai/gpt-5.5'])
    expect(resumeCall.stdinText).toContain('FAIL test/foo.test.ts: expected 2 to equal 3')

    const { ctx: trustedCtx } = makeContext({
      trustTier: 'trusted',
      model: 'anthropic/claude-sonnet-4-6',
      sandbox: {
        workspaceDir: '/tmp/ws',
        agentConfigDir: '/tmp/cfg',
        mcps: { site: { command: 'node', args: ['mcp.js'] } },
      },
    })
    const trustedResult = await driver.run(trustedCtx)
    expect(trustedResult._tag).toBe('Ok')
    const trustedCall = calls[3]!
    expect(trustedCall.args).toEqual(['run', '--standalone', '--format', 'json', '--model', 'anthropic/claude-sonnet-4-6'])
    const trustedConfig = JSON.parse(trustedCall.options.env!.OPENCODE_CONFIG_CONTENT!) as {
      instructions: string[]
      skills: string[]
      mcp: Record<string, { type: string, command?: string[] }>
      permission: Record<string, string>
    }
    expect(trustedConfig.instructions[0]).toContain('/tmp/cfg/rules')
    expect(trustedConfig.skills[0]).toContain('/tmp/cfg/skills')
    expect(trustedConfig.mcp.site).toEqual({
      type: 'local',
      command: ['node', 'mcp.js'],
      enabled: true,
    })
    expect(trustedConfig.permission.bash).toBe('allow')
  })

  it('classifies upstream content-policy refusals as ContentPolicy', async () => {
    const { spawn } = createMockSpawn([
      {
        exitCode: 1,
        stdoutChunks: [
          `${JSON.stringify({
            type: 'error',
            error: {
              data: {
                message: 'This content was flagged for possible cybersecurity risk.',
              },
            },
          })}\n`,
        ],
      },
    ])

    const driver = createOpenCodeDriver({ spawn })
    const { ctx } = makeContext({ trustTier: 'trusted' })
    const res = await driver.run(ctx)
    expect(res._tag).toBe('Err')
    if (res._tag === 'Err')
      expect(res.error._tag).toBe('ContentPolicy')
  })
})

describe('http driver', () => {
  it.each([
    ['You exceeded your current quota', true],
    ['Request too large for gpt-5 on tokens per min (TPM): Limit 30000, Requested 61000.', undefined],
  ])('confirms a limit for HTTP 429 only when waiting can help: %s', async (message, confirmed) => {
    const fetch = async () => Response.json({ error: { message } }, { status: 429 })
    const result = await createHttpDriver({ baseUrl: 'http://127.0.0.1:9/v1', env: {}, fetch }).run(makeContext({ model: 'local', job: makeJob({ metadata: { prDiff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n' } }) }).ctx)
    expect(result).toMatchObject({ _tag: 'Err', error: { _tag: 'Capacity' } })
    expect(result._tag === 'Err' && result.error.limitConfirmed).toBe(confirmed)
  })

  it('probes unconfigured and Ollama/OpenAI endpoints, runs multi-round chat completions, and classifies errors', async () => {
    const unconfigured = createHttpDriver({ env: {} })
    const unconfiguredProbe = await unconfigured.probe()
    expect(unconfiguredProbe.ready).toBe(false)
    expect(unconfiguredProbe.kind).toBe('http')

    const requests: Array<{ url: string, method: string, auth?: string, body?: unknown }> = []
    let callIdx = 0
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = new Headers(init?.headers)
      requests.push({
        url,
        method: init?.method ?? 'GET',
        ...(headers.get('authorization') ? { auth: headers.get('authorization')! } : {}),
        ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) } : {}),
      })
      callIdx += 1
      if (callIdx === 1)
        return new Response('not found', { status: 404 })
      if (callIdx === 2)
        return new Response(JSON.stringify({ models: [{ name: 'qwen2.5-coder:32b' }] }), { status: 200 })
      if (callIdx === 3) {
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: VALID_COMMENT_BLOCK }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 120, completion_tokens: 45, prompt_tokens_details: { cached_tokens: 30 } },
        }), { status: 200 })
      }
      if (callIdx === 4) {
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: VALID_COMMENT_BLOCK }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 200, completion_tokens: 50 },
        }), { status: 200 })
      }
      if (callIdx === 5) {
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: VALID_COMMENT_BLOCK }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 220, completion_tokens: 55 },
        }), { status: 200 })
      }
      if (callIdx === 6)
        return new Response(JSON.stringify({ error: { message: 'rate limit exceeded' } }), { status: 429 })
      if (callIdx === 7) {
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'content_filter' }],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ error: { message: 'bad api key' } }), { status: 401 })
    }

    const driver = createHttpDriver({
      env: {
        OLLAMA_HOST: '127.0.0.1:11434',
        PULLD_HTTP_MODEL: 'qwen2.5-coder:32b',
        PULLD_HTTP_API_KEY: 'sk-local-test',
      },
      fetch: mockFetch,
    })

    const probe = await driver.probe()
    expect(probe.ready).toBe(true)
    expect(requests[0]?.url).toBe('http://127.0.0.1:11434/v1/models')
    expect(requests[1]?.url).toBe('http://127.0.0.1:11434/api/tags')

    const wsDir = await mkdtemp(join(tmpdir(), 'pulld-http-ws-'))
    const emptyWsDir = await mkdtemp(join(tmpdir(), 'pulld-http-empty-ws-'))
    const oversizedWsDir = await mkdtemp(join(tmpdir(), 'pulld-http-oversized-ws-'))
    try {
      await mkdir(join(wsDir, 'src'), { recursive: true })
      await writeFile(join(wsDir, '.pulld-context.json'), JSON.stringify({ prNumber: 42, changedFiles: ['src/app.ts'] }), 'utf8')
      await writeFile(join(wsDir, '.pulld-diff.patch'), 'diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+full\n', 'utf8')
      await writeFile(join(wsDir, '.pulld-incremental.patch'), 'diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-full\n+incremental\n', 'utf8')
      await writeFile(join(wsDir, 'src/app.ts'), 'export const state = "incremental"\n', 'utf8')
      await writeFile(join(oversizedWsDir, '.pulld-diff.patch'), `diff --git a/big.ts b/big.ts\n+${'x'.repeat(70_000)}\n`, 'utf8')

      // Fails closed on post_review when workspaceDir has no diff file, even if prompt has inline diff text
      const { ctx: missingCtx } = makeContext({
        trustTier: 'trusted',
        job: makeJob({ allowedOutputs: ['post_review'] }),
        userPrompt: 'Review this:\ndiff --git a/foo.ts b/foo.ts\n@@ -1 +1 @@\n-old\n+new\n',
        sandbox: { workspaceDir: emptyWsDir, agentConfigDir: '/tmp/cfg', mcps: {} },
      })
      const missingRes = await driver.run(missingCtx)
      expect(missingRes._tag).toBe('Err')
      if (missingRes._tag === 'Err') {
        expect(missingRes.error._tag).toBe('Permanent')
        expect(missingRes.error.message).toContain('.pulld-diff.patch')
      }

      // Fails closed on post_review when only .pulld-context.json exists without a diff file
      await writeFile(join(emptyWsDir, '.pulld-context.json'), JSON.stringify({ prNumber: 42 }), 'utf8')
      const contextOnlyRes = await driver.run(missingCtx)
      expect(contextOnlyRes._tag).toBe('Err')
      if (contextOnlyRes._tag === 'Err') {
        expect(contextOnlyRes.error._tag).toBe('Permanent')
        expect(contextOnlyRes.error.message).toContain('.pulld-diff.patch')
      }

      // Fails closed on post_review when the diff exceeds HTTP provider limit (full coverage required)
      const { ctx: oversizedCtx } = makeContext({
        trustTier: 'trusted',
        job: makeJob({ allowedOutputs: ['post_review'] }),
        sandbox: { workspaceDir: oversizedWsDir, agentConfigDir: '/tmp/cfg', mcps: {} },
      })
      const oversizedRes = await driver.run(oversizedCtx)
      expect(oversizedRes._tag).toBe('Err')
      if (oversizedRes._tag === 'Err') {
        expect(oversizedRes.error._tag).toBe('Permanent')
        expect(oversizedRes.error.message).toContain('full review coverage')
      }

      // 1. Non-incremental review ignores any PR-committed .pulld-incremental.patch and uses .pulld-diff.patch;
      // without metadata.snapshotHeadVerified === true, workspace file excerpts are omitted.
      const { ctx: fullCtx } = makeContext({
        trustTier: 'trusted',
        job: makeJob({ allowedOutputs: ['comment', 'post_review'] }),
        sandbox: { workspaceDir: wsDir, agentConfigDir: '/tmp/cfg', mcps: {} },
      })
      const fullRes = await driver.run(fullCtx)
      expect(fullRes._tag).toBe('Ok')
      const fullBody = requests[2]?.body as { messages: Array<{ role: string, content: string }> }
      const fullUserMsg = fullBody.messages.find(m => m.role === 'user')?.content ?? ''
      expect(fullUserMsg).toContain('### .pulld-diff.patch')
      expect(fullUserMsg).toContain('+full')
      expect(fullUserMsg).not.toContain('### .pulld-incremental.patch')
      expect(fullUserMsg).not.toContain('### Workspace File:')

      // 2. Trusted incremental review prefers .pulld-incremental.patch and sends ONLY verified diff + context
      const { ctx, events } = makeContext({
        trustTier: 'trusted',
        job: makeJob({
          allowedOutputs: ['comment', 'post_review'],
          metadata: { incremental: true },
        }),
        sandbox: { workspaceDir: wsDir, agentConfigDir: '/tmp/cfg', mcps: {} },
      })
      const runRes = await driver.run(ctx)
      expect(runRes._tag).toBe('Ok')
      if (runRes._tag !== 'Ok')
        return

      expect(runRes.value.sessionId).toMatch(/^http-/)
      expect(runRes.value.proposals).toHaveLength(1)
      expect(runRes.value.usage).toEqual({
        inputTokens: 200,
        outputTokens: 50,
        costUsd: null,
      })
      expect(events.some(e => e.type === 'agent.log' && e.stream === 'text')).toBe(true)
      expect(requests[3]?.url).toBe('http://127.0.0.1:11434/v1/chat/completions')
      expect(requests[3]?.auth).toBe('Bearer sk-local-test')

      const runBody = requests[3]?.body as { messages: Array<{ role: string, content: string }> }
      const userMsg = runBody.messages.find(m => m.role === 'user')?.content ?? ''
      expect(userMsg).toContain('<workspace_context untrusted="true">')
      expect(userMsg).toContain('### .pulld-context.json')
      expect(userMsg).toContain('### .pulld-incremental.patch')
      expect(userMsg).toContain('+incremental')
      // HTTP driver never reads arbitrary workspace file excerpts (prevents stale-checkout leakage)
      expect(userMsg).not.toContain('### Workspace File:')

      const resumeRes = await driver.resume(ctx, runRes.value.sessionId!, VERIFY_FEEDBACK)
      expect(resumeRes._tag).toBe('Ok')
      const resumeBody = requests[4]?.body as { model: string, messages: Array<{ role: string, content: string }> }
      expect(resumeBody.model).toBe('qwen2.5-coder:32b')
      expect(resumeBody.messages.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
      expect(resumeBody.messages[3]?.content).toContain('FAIL test/foo.test.ts')

      const rateLimited = await driver.run(ctx)
      expect(rateLimited._tag).toBe('Err')
      if (rateLimited._tag === 'Err')
        expect(rateLimited.error._tag).toBe('Capacity')

      const contentFiltered = await driver.run(ctx)
      expect(contentFiltered._tag).toBe('Err')
      if (contentFiltered._tag === 'Err')
        expect(contentFiltered.error._tag).toBe('ContentPolicy')

      const authErr = await driver.run(ctx)
      expect(authErr._tag).toBe('Err')
      if (authErr._tag === 'Err')
        expect(authErr.error._tag).toBe('Authorization')
    }
    finally {
      await rm(wsDir, { recursive: true, force: true })
      await rm(emptyWsDir, { recursive: true, force: true })
      await rm(oversizedWsDir, { recursive: true, force: true })
    }
  })

  it('uses verified metadata.prDiff for skip-snapshot HTTP reviews and fails closed when truncated or snapshot-backed', async () => {
    const seenBodies: Array<{ messages: Array<{ role: string, content: string }> }> = []
    const driver = createHttpDriver({
      env: {
        PULLD_HTTP_BASE_URL: 'https://llm.example.dev/v1',
        PULLD_HTTP_MODEL: 'qwen2.5-coder:32b',
      },
      fetch: async (_input, init) => {
        if (typeof init?.body === 'string')
          seenBodies.push(JSON.parse(init.body) as { messages: Array<{ role: string, content: string }> })
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: VALID_COMMENT_BLOCK }, finish_reason: 'stop' }],
        }), { status: 200 })
      },
    })

    const emptyWsDir = await mkdtemp(join(tmpdir(), 'pulld-http-skip-snap-'))
    try {
      // 1. skip-snapshot (!snapshotUrl) with complete metadata.prDiff succeeds
      const { ctx: forkCtx } = makeContext({
        trustTier: 'untrusted',
        job: makeJob({
          allowedOutputs: ['post_review', 'comment'],
          metadata: { prDiff: 'diff --git a/src/fork.ts b/src/fork.ts\n@@ -1 +1 @@\n-old\n+fork\n' },
        }),
        sandbox: { workspaceDir: emptyWsDir, agentConfigDir: '/tmp/cfg', mcps: {} },
      })
      const okRes = await driver.run(forkCtx)
      expect(okRes._tag).toBe('Ok')
      const forkUserMsg = seenBodies[0]?.messages.find(m => m.role === 'user')?.content ?? ''
      expect(forkUserMsg).toContain('### .pulld-diff.patch')
      expect(forkUserMsg).toContain('+fork')

      // 2. Truncated metadata.prDiff fails closed
      const { ctx: truncCtx } = makeContext({
        trustTier: 'untrusted',
        job: makeJob({
          allowedOutputs: ['post_review'],
          metadata: { prDiff: 'diff --git a/src/fork.ts b/src/fork.ts\n+partial\n', prDiffTruncated: true },
        }),
        sandbox: { workspaceDir: emptyWsDir, agentConfigDir: '/tmp/cfg', mcps: {} },
      })
      const truncRes = await driver.run(truncCtx)
      expect(truncRes._tag).toBe('Err')
      if (truncRes._tag === 'Err')
        expect(truncRes.error._tag).toBe('Permanent')

      // 3. Snapshot-backed job (snapshotUrl present) with missing workspace patch never falls back to metadata.prDiff
      const { ctx: snapCtx } = makeContext({
        trustTier: 'trusted',
        job: makeJob({
          allowedOutputs: ['post_review'],
          snapshotUrl: 'https://relay.example.dev/v1/snapshots/snap-1',
          metadata: { prDiff: 'diff --git a/src/fork.ts b/src/fork.ts\n+fallback\n' },
        }),
        sandbox: { workspaceDir: emptyWsDir, agentConfigDir: '/tmp/cfg', mcps: {} },
      })
      const snapRes = await driver.run(snapCtx)
      expect(snapRes._tag).toBe('Err')
      if (snapRes._tag === 'Err')
        expect(snapRes.error._tag).toBe('Permanent')
    }
    finally {
      await rm(emptyWsDir, { recursive: true, force: true })
    }
  })

  it('redacts custom arbitrary PULLD_HTTP_API_KEY values from HTTP error diagnostics, probe errors, logs, and proposals', async () => {
    const customKey = 'my-custom-ollama-token+secret/42'
    const encodedKey = encodeURIComponent(customKey)
    let call = 0
    const driver = createHttpDriver({
      env: {
        PULLD_HTTP_BASE_URL: 'https://ollama.internal/v1',
        PULLD_HTTP_API_KEY: customKey,
        PULLD_HTTP_MODEL: 'qwen2.5-coder:32b',
      },
      fetch: async () => {
        call += 1
        if (call === 1)
          throw new Error(`connect failed with token ${customKey} and ${encodedKey}`)
        if (call === 2)
          return new Response(JSON.stringify({ error: { message: `upstream rejected ${customKey} (${encodedKey})` } }), { status: 502 })
        if (call === 3)
          return new Response(`${'x'.repeat(488)}${customKey} tail`, { status: 502 })
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: `Echo ${customKey}\n\`\`\`pulld-proposals\n{"proposals":[{"type":"comment","target":"pr","number":1,"body":"leaked ${customKey} and ${encodedKey}"}]}\n\`\`\``,
            },
            finish_reason: 'stop',
          }],
        }), { status: 200 })
      },
    })

    const probe = await driver.probe()
    expect(probe.ready).toBe(false)
    expect(probe.detail).not.toContain(customKey)
    expect(probe.detail).not.toContain(encodedKey)

    const wsDir = await mkdtemp(join(tmpdir(), 'pulld-http-redact-'))
    try {
      const { ctx, events } = makeContext({
        trustTier: 'trusted',
        job: makeJob({ allowedOutputs: ['comment'] }),
        sandbox: { workspaceDir: wsDir, agentConfigDir: '/tmp/cfg', mcps: {} },
      })

      const errRes = await driver.run(ctx)
      expect(errRes._tag).toBe('Err')
      if (errRes._tag === 'Err') {
        expect(errRes.error.message).not.toContain(customKey)
        expect(errRes.error.message).not.toContain(encodedKey)
      }

      // Key straddling the 500-char raw error clip boundary must be redacted BEFORE slicing
      const boundaryErrRes = await driver.run(ctx)
      expect(boundaryErrRes._tag).toBe('Err')
      if (boundaryErrRes._tag === 'Err') {
        expect(boundaryErrRes.error.message).not.toContain('my-custom')
        expect(boundaryErrRes.error.message).not.toContain(customKey)
      }

      const okRes = await driver.run(ctx)
      expect(okRes._tag).toBe('Ok')
      if (okRes._tag === 'Ok') {
        expect(okRes.value.finalText).not.toContain(customKey)
        expect(okRes.value.finalText).not.toContain(encodedKey)
        expect(JSON.stringify(okRes.value.proposals)).not.toContain(customKey)
        expect(JSON.stringify(okRes.value.proposals)).not.toContain(encodedKey)
      }
      expect(JSON.stringify(events)).not.toContain(customKey)
      expect(JSON.stringify(events)).not.toContain(encodedKey)
    }
    finally {
      await rm(wsDir, { recursive: true, force: true })
    }
  })

  it('registers http in createDefaultDrivers only when configured via env or profile and probes CLI binaries inside dockerImage when set', async () => {
    expect(createDefaultDrivers({ env: {} }).map(d => d.id)).toEqual(['claude', 'codex', 'agy', 'opencode'])
    expect(createDefaultDrivers({ env: { OLLAMA_HOST: '127.0.0.1:11434' } }).map(d => d.id)).toContain('http')
    expect(createDefaultDrivers({ env: { PULLD_HTTP_BASE_URL: 'https://api.example.com/v1' } }).map(d => d.id)).toContain('http')
    expect(createDefaultDrivers({
      env: {},
      profile: { defaultAgent: 'http', driverOrder: ['claude'], models: {} },
    }).map(d => d.id)).toContain('http')

    const probedPairs: Array<{ image: string, binary: string }> = []
    const dockerDrivers = createDefaultDrivers({
      env: {},
      dockerImage: 'my/agent-image:2',
      probeDockerBinary: async (image, binary) => {
        probedPairs.push({ image, binary })
        return binary === 'claude'
          ? { ready: true, detail: `Available in Docker image ${image}.` }
          : { ready: false, detail: `CLI "${binary}" not found in Docker image "${image}".` }
      },
    })
    const statuses = await probeAllDrivers(dockerDrivers)
    expect(statuses.find(s => s.kind === 'claude')?.ready).toBe(true)
    expect(statuses.find(s => s.kind === 'opencode')?.ready).toBe(false)
    // Codex without API key fails closed before even probing Docker binary
    expect(statuses.find(s => s.kind === 'codex')?.ready).toBe(false)
    expect(statuses.find(s => s.kind === 'codex')?.detail).toContain('OPENAI_API_KEY')
    expect(probedPairs).toContainEqual({ image: 'my/agent-image:2', binary: 'claude' })
    expect(probedPairs).toContainEqual({ image: 'my/agent-image:2', binary: 'opencode' })
    expect(probedPairs.some(p => p.binary === 'codex')).toBe(false)
  })
})

describe('driver registry & failover selection', () => {
  it('selects drivers in configured failover order and honors explicit requests', () => {
    const drivers = [
      createClaudeDriver(),
      createCodexDriver(),
      createAgyDriver(),
      createOpenCodeDriver(),
    ]
    const statuses: DaemonDriverStatus[] = [
      { kind: 'claude', id: 'claude', ready: false, detail: 'Not logged in' },
      { kind: 'codex', id: 'codex', ready: true, detail: 'Ready' },
      { kind: 'agy', id: 'agy', ready: true, detail: 'Ready' },
      { kind: 'opencode', id: 'opencode', ready: false, detail: 'Missing' },
    ]

    expect(selectReadyDriver(drivers, statuses, 'auto', ['claude', 'codex', 'agy', 'opencode'])?.id).toBe('codex')
    expect(selectReadyDriver(drivers, statuses, 'auto', ['agy', 'codex'])?.id).toBe('agy')
    expect(selectReadyDriver(drivers, statuses, 'auto', ['claude', 'opencode'])).toBeNull()
    expect(selectReadyDriver(drivers, statuses, 'agy', ['claude', 'codex'])?.id).toBe('agy')
    expect(selectReadyDriver(drivers, statuses, 'claude', ['codex', 'agy'])).toBeNull()
  })

  it('probes all drivers in parallel and converts thrown errors into unready statuses', async () => {
    const failingDriver = {
      ...createAgyDriver(),
      async probe(): Promise<DaemonDriverStatus> {
        throw new Error('Unexpected spawn explosion')
      },
    }
    const okDriver = createClaudeDriver({
      checkAuth: async () => ok({ authenticated: true }),
    })

    const results = await probeAllDrivers([okDriver, failingDriver])
    expect(results).toEqual([
      { kind: 'claude', id: 'claude', ready: true, detail: 'Authenticated.' },
      { kind: 'agy', id: 'agy', ready: false, detail: 'Unexpected spawn explosion' },
    ])
  })

  it('shares the review instructions across PRs and binds each example to its own revision', () => {
    const prompt = (prNumber: number, headSha: string) => buildDriverSystemPrompt(makeJob({
      repo: { ...makeJob().repo, prNumber, headSha },
      allowedOutputs: ['post_review'],
    }))
    const first = prompt(12, 'a'.repeat(40))
    const second = prompt(34, 'b'.repeat(40))
    const prefix = first.slice(0, first.indexOf('a'.repeat(40)))
    expect(prefix).toContain('PR Value Calibration')
    expect(second.startsWith(prefix)).toBe(true)
    expect(second).not.toContain('a'.repeat(40))
    expect(extractProposalsFromText(second, ['post_review'])).toMatchObject([{ prNumber: 34 }])
  })

  it('gives the provider a publishable clean review example for the actual PR', () => {
    const job = makeJob({ allowedOutputs: ['post_review'] })
    expect(extractProposalsFromText(buildDriverSystemPrompt(job), job.allowedOutputs)).toMatchObject([
      { type: 'post_review', prNumber: 42, event: 'COMMENT', findings: [] },
    ])
    const enforce = buildDriverSystemPrompt({ ...job, metadata: { classifierMode: 'enforce' } })
    expect(extractProposalsFromText(enforce, job.allowedOutputs)).toMatchObject([
      { type: 'post_review', prNumber: 42, findings: [], classification: { risk: {}, architecture: {}, decisions: {} } },
    ])
  })

  it('renders per-tool flag signatures and call budget in buildDriverSystemPrompt for trusted jobs only', () => {
    const signature = formatToolSignature({
      name: 'sentry-issue',
      description: 'Fetch one Sentry issue.',
      args: {
        issueId: { type: 'string', required: true },
        limit: { type: 'int', min: 1, max: 50 },
        state: { type: 'enum', values: ['open', 'closed'] },
      },
    })
    expect(signature).toBe('sentry-issue --issue-id <string> [--limit <int>] [--state <open|closed>]')

    const trustedJob: JobSpec = {
      id: 'job-tools-prompt',
      repo: { owner: 'acme', name: 'widget', headSha: 'abcdef1234567' },
      trigger: 'schedule',
      trustTier: 'trusted',
      prompt: 'Triage Sentry issues.',
      backend: 'auto',
      allowedOutputs: ['upsert_issue'],
      allowedTools: ['sentry-issue'],
      toolDescriptors: [
        {
          name: 'sentry-issue',
          description: 'Fetch one Sentry issue.',
          args: {
            issueId: { type: 'string', required: true },
            limit: { type: 'int' },
          },
        },
      ],
      limits: { timeoutSec: 300, maxToolCalls: 12 },
    }
    const trustedPrompt = buildDriverSystemPrompt(trustedJob)
    expect(trustedPrompt).toContain('## Brokered Read-Only Tools')
    expect(trustedPrompt).toContain('- `sentry-issue --issue-id <string> [--limit <int>]`: Fetch one Sentry issue.')
    expect(trustedPrompt).toContain('Tool call budget: up to 12 calls for this job.')

    const untrustedPrompt = buildDriverSystemPrompt({ ...trustedJob, trustTier: 'untrusted' })
    expect(untrustedPrompt).not.toContain('## Brokered Read-Only Tools')
    expect(untrustedPrompt).not.toContain('sentry-issue')
  })
})

describe('a limit that is not the plan', () => {
  const gemini = (metric: string, quotaId: string) => ({
    message: `You exceeded your current quota, please check your plan and billing details. * Quota exceeded for metric: generativelanguage.googleapis.com/${metric}, limit: 250000. Please retry in 41.2s.`,
    details: [{ violations: [{ quotaId }] }],
  })
  const byDriver: [string, (error: { message: string, details?: unknown }) => Promise<Result<DriverTurnResult, TaskFailure>>][] = [
    ['http', error => createHttpDriver({ baseUrl: 'http://127.0.0.1:9/v1', env: {}, fetch: async () => Response.json([{ error }], { status: 429 }) })
      .run(makeContext({ model: 'local', job: makeJob({ metadata: { prDiff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n' } }) }).ctx)],
    ['opencode', error => createOpenCodeDriver({ spawn: failWith({ type: 'error', error: { type: 'provider.quota', message: error.message, status: 429, response: { body: JSON.stringify([{ error }]) } } }) }).run(makeContext({ model: 'google/gemini-3-pro' }).ctx)],
    ['codex', error => createCodexDriver({ spawn: failWith({ type: 'turn.failed', error: { message: `unexpected status 429: ${JSON.stringify(error)}`, code: 'rate_limit_exceeded' } }) }).run(makeContext({}).ctx)],
    ['claude', error => createClaudeDriver({ spawn: failWith({ type: 'assistant', error: 'rate_limit', message: { model: '<synthetic>', content: [{ type: 'text', text: JSON.stringify(error) }] } }) }).run(makeContext({}).ctx)],
  ]
  function failWith(event: unknown) {
    return createMockSpawn([{ exitCode: 1, stdoutChunks: [`${JSON.stringify(event)}\n`] }]).spawn
  }

  // A very large change can reach such a limit alone, so a new try can fail in the same way.
  it.each(byDriver)('never confirms a used-up plan: %s', async (_name, run) => {
    for (const error of [
      gemini('generate_content_free_tier_input_token_count', 'GenerateContentInputTokensPerModelPerMinute-FreeTier'),
      gemini('generate_content_free_tier_requests', 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier'),
      { message: 'This request would exceed your organization\'s rate limit of 30,000 input tokens per minute.' },
      { message: 'Rate limit reached for gpt-5 on tokens per min (TPM): Limit 30000, Used 1000, Requested 29500.' },
      // Words of Claude Code 2.1.357.
      { message: 'Server is temporarily limiting requests (not your usage limit).' },
      { message: 'Extra usage is required for long context requests.' },
      { message: 'Usage credits required for 1M context' },
      { message: 'This request exceeds the token rate limit of your organization.' },
    ]) {
      const result = await run(error)
      expect(result._tag).toBe('Err')
      expect(result._tag === 'Err' && result.error.limitConfirmed, error.message).toBeFalsy()
    }
  })

  it.each(byDriver)('confirms a plan that is used up for the day: %s', async (_name, run) => {
    const result = await run(gemini('generate_content_free_tier_requests', 'GenerateRequestsPerDayPerProjectPerModel-FreeTier'))
    expect(result).toMatchObject({ _tag: 'Err', error: { _tag: 'Capacity', limitConfirmed: true } })
  })
})
