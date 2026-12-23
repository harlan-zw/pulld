import type { Scenario } from './fixtures/pull-request.ts'
import { expect, it } from 'vitest'
import { extractReviewedSha, readFinishedReview, renderCanonicalReviewComment } from '../src/review-format.ts'
import { finding, HEAD, reviewed, reviewPullRequest, TWO_PASSES } from './fixtures/pull-request.ts'

const unread = '1 finding could not be read: "Auth is bypassed".'

it.each<[string, Scenario]>([
  ['the first review', { jobs: [reviewed([], { unread })] }],
  ['the first review, beside a real finding', { jobs: [reviewed([{ ...finding('Slow query'), severity: 'low' }], { unread })] }],
  ['the security review', { jobs: [reviewed([]), reviewed([], { unread })], policy: TWO_PASSES }],
  ['both reviews', { jobs: [reviewed([], { unread }), reviewed([], { unread: 'A part of the review could not be read: classification.' })], policy: TWO_PASSES }],
])('never calls a review Ready when part of %s could not be read', async (name, scenario) => {
  const seen = await reviewPullRequest(scenario)
  expect(seen).toMatchObject({ check: 'failure', jobFails: true, labels: ['pulld:needs-review'], started: scenario.jobs.length })
  expect(seen.comment).toContain('🟡 **Please run the review again. Part of its answer was lost.**')
  expect(seen.comment).toContain('1 finding could not be read: "Auth is bypassed".\n')
  // The notice is about the review, not about the code, so nobody can dismiss it.
  expect(seen.comment).not.toContain('Part of this review could not be read')
  expect(seen.outputs).toMatchObject({ 'review-status': 'incomplete', 'review-reason': 'partial_review', 'review-verdict': '' })
  if (name === 'both reviews')
    expect(seen.comment).toContain('could not be read: classification.')
  // Without a reviewed commit, the next run on the same commit reviews again.
  expect(extractReviewedSha(seen.comment)).toBeUndefined()
})

it('still blocks on the findings that could be read', async () => {
  const seen = await reviewPullRequest({ jobs: [reviewed([finding('Login check is skipped')], { unread })] })
  expect(seen).toMatchObject({ check: 'failure', labels: ['pulld:blocked'] })
  expect(seen.comment).toContain('🔴 **Fix 1 problem before you merge.**')
  expect(seen.comment).toContain('Part of the answer was lost, so run the review again. 1 finding could not be read')
  expect(seen.comment).toContain('Login check is skipped')
})

it('still blocks when the reviewer asked for changes', async () => {
  const [other] = reviewed([], { veto: true })
  for (const job of [reviewed([], { unread, veto: true }), [other!, ...reviewed([], { unread })]]) {
    const seen = await reviewPullRequest({ jobs: [job] })
    expect(seen).toMatchObject({ check: 'failure', labels: ['pulld:blocked'] })
    expect(seen.comment).toContain('1 finding could not be read')
  }
})

it('keeps a problem that an agent names like the notice', async () => {
  const seen = await reviewPullRequest({ jobs: [reviewed([{ ...finding('Part of this review could not be read'), severity: 'critical' }], { veto: true })] })
  expect(seen).toMatchObject({ check: 'failure', labels: ['pulld:blocked'] })
  expect(seen.comment).not.toContain('answer was lost')
})

it('shows each missing part on its own line, and none of it as a mention or a link', async () => {
  const long = 'long text '.repeat(30)
  const parts = Array.from({ length: 12 }, (_, i) => `Part ${i + 1} could not be read: ${i === 0 ? long : ''}@octocat fixes #1.`)
  const { comment } = await reviewPullRequest({ jobs: [reviewed([], { unread: parts.join('\n') })] })
  expect(comment).toContain('**Please run the review again. Part of its answer was lost.**')
  const lines = comment.split('\n').filter(line => /^- Part \d+ could not be read/.test(line))
  expect(lines).toHaveLength(10)
  expect(comment).toContain('\n- 2 more parts are not shown.\n')
  expect(lines[0]).toContain(long)
  for (const line of lines)
    expect(line).not.toMatch(/@octocat|fixes #1/)
})

it('keeps a key out of the list of missing parts', async () => {
  const text = 'A part could not be read: -----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----\nAnother part could not be read.'
  const { comment } = await reviewPullRequest({ jobs: [reviewed([], { unread: text })] })
  expect(comment).not.toContain('MIIEvAIBADANBgkqhkiG9w0BAQEFAASC')
  expect(comment).toContain('\n- A part could not be read: [REDACTED_PRIVATE_KEY].\n- Another part could not be read.\n')
})

it('stays red when the next review of the same commit reaches a plan limit', async () => {
  const limit = [{ type: 'job.completed', status: 'failed', failureReason: 'provider_capacity', limitConfirmed: true }] as const
  let { comment } = await reviewPullRequest({ jobs: [reviewed([{ ...finding('Slow query'), severity: 'low' }], { unread })] })
  // The second time, the comment also has the note from the first time.
  for (const jobs of [[[...limit]], [[...limit]], [reviewed([]), [...limit]], [[...limit]]]) {
    const seen = await reviewPullRequest({ jobs, policy: jobs.length > 1 ? TWO_PASSES : 'preset: balanced\n', earlier: { commit: HEAD, blocks: false }, edit: () => comment })
    expect(seen).toMatchObject({ check: 'failure', jobFails: true, labels: ['pulld:needs-review'] })
    expect(seen.comment).toContain('The last review of this commit was only partial, so the review check fails until a review finishes.')
    expect(seen.comment).toMatch(jobs.length > 1 ? /The security check did not finish\./ : /Part of its answer was lost\.|The security check did not finish\./)
    comment = seen.comment
  }
  // The limit says nothing about a new commit.
  const other = '1'.repeat(40)
  const partial = { reason: 'Part of the answer could not be read', failedCommit: other }
  const next = await reviewPullRequest({ jobs: [[...limit]], earlier: { commit: other, blocks: false }, edit: () => renderCanonicalReviewComment({ repository: 'acme/app', prNumber: 7, headSha: other, baseRef: 'main', findings: [], partial }) })
  expect(next).toMatchObject({ check: 'neutral', jobFails: false })
})

it('does not clear an earlier blocker', async () => {
  const seen = await reviewPullRequest({ jobs: [reviewed([], { unread })], earlier: { commit: '1'.repeat(40), blocks: true } })
  expect(seen).toMatchObject({ check: 'failure', labels: ['pulld:blocked'] })
  expect(readFinishedReview(seen.comment)?.problems.map(problem => problem.summary)).toEqual(['Login check is skipped'])
})

it('stays red when a plan limit then stops the security review', async () => {
  const limit = [{ type: 'job.completed', status: 'failed', failureReason: 'provider_capacity', limitConfirmed: true }] as const
  const seen = await reviewPullRequest({ jobs: [reviewed([], { unread }), [...limit]], policy: TWO_PASSES })
  expect(seen).toMatchObject({ check: 'failure', jobFails: true })
  expect(seen.comment).toContain('1 finding could not be read')
  expect(seen.comment).not.toContain('does not block your merge')
})
