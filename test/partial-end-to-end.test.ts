import { describe, expect, it } from 'vitest'
import { parseProposalsFromText } from '../src/drivers/proposals.ts'
import { withoutActions } from '../src/partial-review.ts'
import { extractReviewedSha } from '../src/review-format.ts'
import { finding, reviewPullRequest, TWO_PASSES } from './fixtures/pull-request.ts'

const slow = { ...finding('Slow query'), severity: 'medium', confidence: 70 }

/** From the text that an agent writes to the comment and check that a person sees. */
async function publish(review: Record<string, unknown>, policy?: string) {
  const proposal = { type: 'post_review', prNumber: 7, event: 'APPROVE', body: '', comments: [], findings: [slow], ...review }
  const answer = `Done.\n\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [proposal, { type: 'enable_auto_merge', prNumber: 7 }] })}\n\`\`\``
  const read = parseProposalsFromText(answer, ['post_review', 'enable_auto_merge'], { allowPartialReview: true })
  if (read._tag !== 'Extracted')
    throw new Error(`The answer was refused: ${JSON.stringify(read)}`)
  const seen = await reviewPullRequest({ ...(policy ? { policy } : {}), jobs: [[...withoutActions(read.proposals).map(proposal => ({ type: 'job.proposal' as const, round: 1, proposal })), { type: 'job.completed', status: 'succeeded' }]] })
  // Without this in the job, the daemon refuses the answer.
  expect(seen.readsPartialReview).toBe(true)
  return seen
}

it.each<[string, Record<string, unknown>, string]>([
  ['a broken finding', { findings: [slow, { ...finding('Auth is bypassed'), severity: 'urgent' }] }, '1 problem could not be read in full: "Auth is bypassed".'],
  ['an unknown field', { findings: [{ ...slow, blocking: true }] }, 'In "Slow query", this could not be read: blocking: true.'],
  ['a classification that we cannot read', { classification: { risk: 'low' } }, 'could not be read: classification: {"risk":"low"}.'],
])('shows the good findings beside %s, and is never Ready', async (_name, review, reason) => {
  const seen = await publish(review)
  expect(seen).toMatchObject({ check: 'failure', jobFails: true, labels: ['pulld:needs-review'], autoMerge: false })
  expect(seen.comment).toContain(reason)
  expect(seen.comment).toContain('Slow query')
  // The next run on this commit reviews it again.
  expect(extractReviewedSha(seen.comment)).toBeUndefined()
})

it('is Ready when the same review has no fault', async () => {
  expect(await publish({})).toMatchObject({ check: 'success', jobFails: false })
})

describe('a repository that requires a view of the risk', () => {
  const enforce = 'preset: balanced\nclassifierMode: enforce\n'
  const classification = {
    risk: { level: 'low', reason: 'A small fix.' },
    architecture: { status: 'preserved', reason: 'The same API.' },
    decisions: { needsHuman: false, hasUnverifiedAssumptions: false },
  }

  // On 24 December 2026, two finished reviews were thrown away because of this list.
  it.each([
    ['beside its place', { ...classification, invariantsChecked: ['Rules come from the base'] }],
    ['in its old place', { ...classification, architecture: { ...classification.architecture, invariantsChecked: ['Rules come from the base'] } }],
    ['in the wrong form', { ...classification, invariantsChecked: { rules: true } }],
  ])('accepts a list of invariants %s', async (_name, value) => {
    expect(await publish({ classification: value }, enforce)).toMatchObject({ check: 'success', jobFails: false })
  })

  it.each<[string, unknown, string]>([
    ['cannot be read', { ...classification, risk: 'low' }, 'could not be read: classification: {"risk":"low"'],
    ['has a part that we do not know', { ...classification, blocking: 'yes' }, 'could not be read: classification.blocking: yes.'],
    ['is missing', undefined, 'The reviewer did not say how risky this change is, and this repository requires that.'],
  ])('shows the findings when that view %s, and is never Ready', async (_name, value, reason) => {
    const seen = await publish({ classification: value }, enforce)
    expect(seen).toMatchObject({ check: 'failure', jobFails: true, labels: ['pulld:needs-review'], autoMerge: false })
    expect(seen.comment).toContain('Slow query')
    expect(seen.comment).toContain(reason)
    expect(seen.comment).not.toContain('Not reviewed')
    expect(extractReviewedSha(seen.comment)).toBeUndefined()
  })

  it('pays for no security pass then, and says so', async () => {
    const seen = await publish({}, `${TWO_PASSES}classifierMode: enforce\n`)
    expect(seen).toMatchObject({ started: 1, check: 'failure' })
    expect(seen.comment).toContain('The separate security check did not run. It runs with the next review.')
    expect((await publish({ classification }, `${TWO_PASSES}classifierMode: enforce\n`)).started).toBe(2)
  })

  it('still blocks on a serious problem without that view', async () => {
    const seen = await publish({ findings: [finding('Login check is skipped')] }, enforce)
    expect(seen).toMatchObject({ check: 'failure', labels: ['pulld:blocked'] })
    expect(seen.comment).toContain('Fix 1 problem before you merge.')
  })
})

it('says that a text was cut, also after a long summary', async () => {
  const seen = await publish({ body: 'The change is small. '.repeat(20), findings: [{ ...slow, proof: 'word '.repeat(420) }] })
  expect(seen.comment).toContain('Pulldemon could not show all of this review. It cut or left out a long proof.')
})
