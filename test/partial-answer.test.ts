import type { Scenario } from './fixtures/pull-request.ts'
import { expect, it } from 'vitest'
import { partialNotice } from '../src/partial-review.ts'
import { extractReviewedSha } from '../src/review-format.ts'
import { finding, reviewed, reviewPullRequest, TWO_PASSES } from './fixtures/pull-request.ts'

const notice = partialNotice('One finding was cut off.')

it.each<[string, Scenario]>([
  ['the first review', { jobs: [reviewed([notice])] }],
  ['the first review, beside a real finding', { jobs: [reviewed([notice, { ...finding('Slow query'), severity: 'low' }])] }],
  ['the security review', { jobs: [reviewed([]), reviewed([notice])], policy: TWO_PASSES }],
  ['both reviews', { jobs: [reviewed([notice]), reviewed([partialNotice('A second answer was cut off.')])], policy: TWO_PASSES }],
])('never calls a review Ready when part of %s could not be read', async (_name, scenario) => {
  const seen = await reviewPullRequest(scenario)
  expect(seen).toMatchObject({ check: 'failure', jobFails: true, labels: ['pulld:needs-review'], started: scenario.jobs.length })
  expect(seen.comment).toContain('**Partial review.** Part of the answer could not be read. One finding was cut off.')
  expect(seen.comment).toContain('Run the review again.')
  // The notice is about the review, not about the code, so nobody can dismiss it.
  expect(seen.comment).not.toContain('Part of this review could not be read')
  expect(seen.outputs).toMatchObject({ 'review-status': 'incomplete', 'review-reason': 'partial_review', 'review-verdict': '' })
  // Without a reviewed commit, the next run on the same commit reviews again.
  expect(extractReviewedSha(seen.comment)).toBeUndefined()
})

it('still blocks on the findings that could be read', async () => {
  const seen = await reviewPullRequest({ jobs: [reviewed([notice, finding('Login check is skipped')])] })
  expect(seen).toMatchObject({ check: 'failure', labels: ['pulld:blocked'] })
  expect(seen.comment).toContain('🟠 **Blocked** · 1 issue to fix before merge')
  expect(seen.comment).toContain('Login check is skipped')
})

it('stays red when a plan limit then stops the security review', async () => {
  const limit = [{ type: 'job.completed', status: 'failed', failureReason: 'provider_capacity', limitConfirmed: true }] as const
  const seen = await reviewPullRequest({ jobs: [reviewed([notice]), [...limit]], policy: TWO_PASSES })
  expect(seen).toMatchObject({ check: 'failure', jobFails: true })
  expect(seen.comment).toContain('Part of the answer could not be read.')
  expect(seen.comment).not.toContain('does not block your merge')
})
