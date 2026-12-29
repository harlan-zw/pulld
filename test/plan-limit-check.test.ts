import type { JobEventPayload } from '../src/protocol.ts'
import type { Scenario } from './fixtures/pull-request.ts'
import { expect, it } from 'vitest'
import { readFinishedReview, renderCanonicalReviewComment } from '../src/review-format.ts'
import { resultOf } from './fixtures/comment-result.ts'
import { HEAD, reviewed, reviewPullRequest, TWO_PASSES } from './fixtures/pull-request.ts'
import { rewordVisibleText } from './fixtures/reworded.ts'

function limit(confirmed = true): JobEventPayload[] {
  return [{ type: 'job.completed', status: 'failed', failureReason: 'provider_capacity', retryAt: '2099-12-28T13:00:00.000Z', ...(confirmed ? { limitConfirmed: true } : {}) }]
}

/** Runs one review that ends at a plan limit. */
async function reviewAtLimit(scenario: Partial<Scenario>) {
  const seen = await reviewPullRequest({ jobs: [limit()], ...scenario })
  // The result stays machine readable, so a team can still block on it.
  expect(seen.outputs).toMatchObject({ 'review-status': 'incomplete', 'review-reason': 'provider_capacity', 'review-verdict': '' })
  expect(seen.labels).not.toContain('pulld:ready')
  return seen
}

const bot = { login: 'pulld-bot[bot]', type: 'Bot' }

/** A later review that did not read everything, so it left the earlier blocker in place. */
function followedByPartialReview(comment: string): string {
  return renderCanonicalReviewComment({
    repository: 'acme/app',
    prNumber: 7,
    headSha: '2'.repeat(40),
    baseRef: 'main',
    findings: [],
    partial: { reason: 'The change is too large', previousBlocked: 'Blocked · 1 issue to fix before merge', previousReview: readFinishedReview(comment)! },
  })
}

it.each<[string, Partial<Scenario>]>([
  ['there is no earlier review', {}],
  ['the earlier review was ready', { earlier: { commit: '1'.repeat(40), blocks: false } }],
  ['a person turned on auto-merge', { autoMergeBy: { login: 'teammate', type: 'User' } }],
])('ends grey with a green job when %s', async (_name, scenario) => {
  const seen = await reviewAtLimit(scenario)
  expect(seen).toMatchObject({ check: 'neutral', jobFails: false, autoMerge: scenario.autoMergeBy !== undefined })
  expect(seen.comment).toContain('⚪ **Not reviewed. The plan that runs reviews here reached its limit.**')
  expect(seen.comment).toContain('The limit resets on 28 December at 13:00 UTC. This review will not block your merge.')
})

it('posts the finished first pass as partial and ends grey when only the security pass reaches the limit', async () => {
  const seen = await reviewAtLimit({ jobs: [reviewed([]), limit()], policy: TWO_PASSES })
  expect(seen).toMatchObject({ check: 'neutral', jobFails: false, labels: ['pulld:needs-review'] })
  // The reviewer read the whole change. Only the separate check is missing.
  expect(seen.comment).toContain('🟡 **Please run the review again. The security check did not finish.**\n\nThe plan that runs reviews here reached its limit.')
  expect(seen.comment).toContain('No problems found in the rest.')
  expect(seen.comment).not.toMatch(/only a part of it|read the rest yourself|review check fails/)
  expect(seen.comment).toContain('This review will not block your merge.')
  expect(resultOf(seen.comment).result).not.toBe('ready')
})

it.each([undefined, 'Acme Reviewer'])('turns off its own auto-merge, also when the bot name is %s', async (botName) => {
  expect(await reviewAtLimit({ autoMergeBy: bot, ...(botName ? { botName } : {}) })).toMatchObject({ check: 'neutral', jobFails: false, autoMerge: false })
})

it.each<[string, Partial<Scenario>, string]>([
  ['the provider did not confirm the limit', { jobs: [limit(false)] }, 'did not confirm the limit'],
  ['the policy enforces a finished review', { policy: 'preset: balanced\nclassifierMode: enforce\n' }, 'requires a finished review'],
  ['the earlier review cannot be read', { commentsFail: true }, 'The earlier review could not be read'],
  ['another bot turned on auto-merge', { autoMergeBy: { login: 'renovate[bot]', type: 'Bot' } }, 'Turn it off before you merge.'],
])('stays red when %s', async (_name, scenario, reason) => {
  const seen = await reviewAtLimit(scenario)
  expect(seen).toMatchObject({ check: 'failure', jobFails: true })
  expect(seen.comment).toContain(reason)
  expect(seen.comment).not.toContain('will not block')
})

it.each([
  ['its words changed', rewordVisibleText],
  ['a partial review came after it', followedByPartialReview],
  ['a partial review came after it and its words changed', (comment: string) => rewordVisibleText(followedByPartialReview(comment))],
])('stays red behind an earlier blocker when %s', async (_name, edit) => {
  const seen = await reviewAtLimit({ earlier: { commit: '1'.repeat(40), blocks: true }, edit })
  expect(seen).toMatchObject({ check: 'failure', jobFails: true, labels: ['pulld:blocked'] })
})

it('keeps the blocker through a partial review of its own', async () => {
  const seen = await reviewAtLimit({
    jobs: [reviewed([]), limit()],
    policy: TWO_PASSES,
    earlier: { commit: '1'.repeat(40), blocks: true },
    edit: rewordVisibleText,
  })
  expect(seen).toMatchObject({ check: 'failure', jobFails: true, labels: ['pulld:blocked'] })
  expect(seen.comment).toContain('🟡 **Please check 1 earlier problem. The security check did not finish.**')
  expect(readFinishedReview(seen.comment)?.problems.map(problem => problem.summary)).toEqual(['Login check is skipped'])
})

it('stays red when the last review was silent about an earlier blocker', async () => {
  // Its result is "review", but the blocker is still unchecked.
  const seen = await reviewAtLimit({
    earlier: { commit: '1'.repeat(40), blocks: true },
    edit: comment => renderCanonicalReviewComment({ repository: 'acme/app', prNumber: 7, headSha: '2'.repeat(40), baseRef: 'main', findings: [], closedProblems: readFinishedReview(comment)!.problems.map(problem => ({ ...problem, state: 'not checked' })) }),
  })
  expect(seen).toMatchObject({ check: 'failure', jobFails: true })
})

it('keeps the blocked label when the earlier review cannot be read', async () => {
  const seen = await reviewAtLimit({ commentsFail: true, label: 'pulld:blocked' })
  expect(seen).toMatchObject({ check: 'failure', jobFails: true, labels: ['pulld:blocked'] })
})

it.each([HEAD, '1'.repeat(40)])('keeps an earlier blocker, its problem and its label (reviewed commit %s)', async (commit) => {
  const seen = await reviewAtLimit({ earlier: { commit, blocks: true } })
  expect(seen).toMatchObject({ check: 'failure', jobFails: true, labels: ['pulld:blocked'] })
  expect(resultOf(seen.comment)).toMatchObject({ result: 'blocked' })
  expect(seen.comment).toContain('Login check is skipped')
  expect(seen.comment).toContain('The newest review stopped, because the plan that runs reviews here reached its limit. This is the last finished one.')
})
