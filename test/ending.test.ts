import type { AutoMergeOwner, Missing, PullRequestFacts, ReviewEnding, ReviewerFacts, Stop } from '../src/core/ending.ts'
import type { ReviewVerdict } from '../src/review-format.ts'
import { describe, expect, it } from 'vitest'
import { endReview } from '../src/core/ending.ts'
import { hasOpenBlocker } from '../src/core/settle.ts'
import { findingFingerprint, storedProblem } from '../src/review-format.ts'
import { finding } from './fixtures/pull-request.ts'

const both = [true, false]
const cause = 'Words.'
const stops: Stop[] = [
  ...(['busy', 'offline', 'paused', 'spent', 'put off'] as const).map(why => ({ why })),
  { why: 'waits for limit' },
  ...both.map(isConfirmed => ({ why: 'limit' as const, isConfirmed })),
  { why: 'not needed', cause },
  { why: 'unread', cause },
  { why: 'cancelled' },
  { why: 'no answer', cause },
  ...both.map(isRetried => ({ why: 'unreachable' as const, cause, isRetried })),
  { why: 'failed' },
]
const limited: Missing = { part: 'security check', why: cause, reason: 'provider_capacity', isConfirmed: true }
const gaps: Missing[] = [
  { part: 'change', why: cause },
  { part: 'settings', why: cause },
  { part: 'answer', why: cause },
  { part: 'comment', why: cause },
  { part: 'security check', why: cause },
  { part: 'security check', why: cause, reason: 'daemon_busy' },
  { ...limited, isConfirmed: false },
  limited,
]
const verdicts: (ReviewVerdict | undefined)[] = ['ready', 'review', 'delicate', 'blocked', 'dismiss', undefined]

const answers: Extract<ReviewerFacts, { reviewer: 'answered' }>[] = [[], ...gaps.map(gap => [gap]), [gaps[2]!, limited]].flatMap(missing => verdicts.flatMap(verdict =>
  both.flatMap(asksForChanges => both.flatMap(leavesBlocker => both.map(needsPerson => ({ reviewer: 'answered' as const, missing, verdict, asksForChanges, leavesBlocker, needsPerson }))))))
const skips: ReviewerFacts[] = [{ reviewer: 'was not asked', because: 'the author asked' }, { reviewer: 'was not asked', because: 'only docs' }]
const reused: ReviewerFacts = { reviewer: 'was not needed' }
/** A person closed or opened a problem after the review. */
const followed: ReviewerFacts = { reviewer: 'was not needed', needsPerson: true }
const everything: ReviewerFacts[] = [...answers, ...stops.map(stop => ({ reviewer: 'gave no answer' as const, stop })), ...skips, reused, followed]

const doubts = both.flatMap(isPartial => both.flatMap(isHistoryUnread => both.flatMap(isPolicyUnread => both.map(requiresReview => ({ isPartial, isHistoryUnread, isPolicyUnread, requiresReview })))))
const pulls: PullRequestFacts[] = both.flatMap(openBlocker => both.flatMap(hasCheck => (['nobody', 'a person', 'another bot', 'we', 'unknown'] satisfies AutoMergeOwner[]).flatMap(autoMerge =>
  doubts.map(atLimit => ({ openBlocker, hasCheck, autoMerge, atLimit })))))

/** Runs every run that can happen on every pull request that can exist. */
function each(facts: readonly ReviewerFacts[], check: (ending: ReviewEnding, facts: ReviewerFacts, pull: PullRequestFacts) => boolean): string[] {
  const broken = facts.flatMap(one => pulls.filter(pull => !check(endReview(one, pull), one, pull)).map(pull => JSON.stringify([one, pull, endReview(one, pull)])))
  return broken.slice(0, 3)
}

describe('the rules of every ending', () => {
  it('never says "not reviewed" when the reviewer gave an answer, and names each missing part', () => {
    expect(each(answers, (ending, facts) => facts.reviewer === 'answered' && (facts.missing.length > 0
      ? ending.is === 'partly reviewed' && ending.missing.length === facts.missing.length
      : ending.is === 'reviewed'))).toEqual([])
  })

  it('is green, or may merge, only after a complete review that is ready', () => {
    expect(each(everything, (ending, facts) => {
      const isComplete = facts.reviewer === 'answered' && facts.missing.length === 0
      const mayMerge = isComplete && facts.verdict === 'ready' && !facts.asksForChanges && !facts.leavesBlocker
      return (ending.check !== 'green' || isComplete) && (!ending.mayMerge || mayMerge || ending.is === 'reused')
    })).toEqual([])
  })

  it('never lets an auto-merge of our own run on without such a review', () => {
    expect(each(everything.filter(facts => facts !== reused), (ending, _facts, pull) => pull.autoMerge !== 'we' || ending.check === 'red')).toEqual([])
  })

  it('never leaves a green job as the only sign when a review is still due', () => {
    // The owner chose a plan, a budget and a pause. A closed pull request and a job without a review owe nobody anything.
    const owes = stops.filter(({ why }) => !['limit', 'waits for limit', 'paused', 'spent', 'not needed', 'no answer'].includes(why)).map(stop => ({ reviewer: 'gave no answer' as const, stop }))
    expect(each(owes, (ending, _facts, pull) => ending.job === 'red' || (pull.hasCheck && ending.check === 'grey'))).toEqual([])
  })

  it.each(['paused', 'spent'] as const)('fails no job for a choice of the owner: %s', (why) => {
    const calm: PullRequestFacts = { openBlocker: false, hasCheck: false, autoMerge: 'nobody' }
    expect(endReview({ reviewer: 'gave no answer', stop: { why } }, calm)).toMatchObject({ is: 'not reviewed', check: 'grey', job: 'green', mayMerge: false })
  })

  it('keeps an open blocker red and labelled until a complete review or a person clears it', () => {
    const others = everything.filter(facts => facts.reviewer !== 'answered' || facts.missing.length > 0)
    expect(each(others, (ending, _facts, pull) => !pull.openBlocker || (ending.check === 'red' && ending.job === 'red' && ending.label === 'pulld:blocked' && !ending.mayMerge))).toEqual([])
  })

  it('blocks no merge for a confirmed plan limit alone', () => {
    const calm: PullRequestFacts = { openBlocker: false, hasCheck: false, autoMerge: 'nobody' }
    expect(endReview({ reviewer: 'gave no answer', stop: { why: 'limit', isConfirmed: true } }, calm)).toMatchObject({ check: 'grey', job: 'green' })
    expect(endReview({ reviewer: 'answered', missing: [limited] }, calm)).toMatchObject({ is: 'partly reviewed', check: 'grey', job: 'green', label: 'pulld:needs-review' })
    expect(endReview({ reviewer: 'answered', missing: [limited, gaps[2]!] }, calm)).toMatchObject({ check: 'red', job: 'red' })
  })

  it('is red with a red job for a blocking verdict, whatever word the reviewer chose', () => {
    expect(each(answers, (ending, facts) => facts.reviewer !== 'answered' || !['blocked', 'dismiss'].includes(String(facts.verdict)) || facts.missing.length > 0 || (ending.check === 'red' && ending.job === 'red'))).toEqual([])
  })

  it('stays grey when only an older daemon is silent about an earlier blocker', () => {
    const calm: PullRequestFacts = { openBlocker: true, hasCheck: true, autoMerge: 'nobody' }
    expect(endReview({ reviewer: 'answered', missing: [], verdict: 'review', leavesBlocker: true }, calm)).toMatchObject({ check: 'grey', job: 'green', mayMerge: false })
  })

  it('says that a person can end a red check only when nothing else keeps it red', () => {
    expect(each(everything, (ending, facts, pull) => {
      // A rejection of the whole change is no problem that a person can close.
      const closed = facts.reviewer === 'answered' ? { ...facts, verdict: facts.verdict === 'blocked' ? 'review' as const : facts.verdict, asksForChanges: false } : facts
      const isLeft = endReview(closed, { ...pull, openBlocker: false }).check === 'red'
      return ending.untilClosed === true ? ending.check === 'red' && !isLeft : ending.check !== 'red' || isLeft
    })).toEqual([])
  })

  it('needs a new review when something beside the named problems holds the merge', () => {
    const calm: PullRequestFacts = { openBlocker: false, hasCheck: true, autoMerge: 'nobody' }
    const review = { reviewer: 'answered', missing: [], verdict: 'blocked' } as const
    expect(endReview(review, calm).untilClosed).toBe(true)
    expect(endReview({ ...review, needsReview: true }, calm).untilClosed).toBeUndefined()
  })

  it('has no red check over a green job', () => {
    expect(each(everything, ending => ending.check !== 'red' || ending.job === 'red')).toEqual([])
  })
})

it.each<[string, Partial<PullRequestFacts>, string | undefined]>([
  ['nothing', {}, undefined],
  ['a person who turned on auto-merge', { autoMerge: 'a person' }, undefined],
  ['an open blocker', { openBlocker: true, autoMerge: 'another bot' }, 'earlier_problem'],
  ['a partial review of the same commit', { atLimit: { isPartial: true, isHistoryUnread: true, isPolicyUnread: true, requiresReview: true } }, 'partial_review'],
  ['a history that nobody could read', { atLimit: { isPartial: false, isHistoryUnread: true, isPolicyUnread: true, requiresReview: true } }, 'unread_history'],
  ['settings that nobody could read', { atLimit: { isPartial: false, isHistoryUnread: false, isPolicyUnread: true, requiresReview: true } }, 'unread_policy'],
  ['settings that require a review', { atLimit: { isPartial: false, isHistoryUnread: false, isPolicyUnread: false, requiresReview: true } }, 'policy'],
  ['another bot that merges', { autoMerge: 'another bot' }, 'auto_merge'],
])('after a plan limit, %s decides', (_name, pull, hold) => {
  const ending = endReview({ reviewer: 'gave no answer', stop: { why: 'limit', isConfirmed: true } }, { openBlocker: false, hasCheck: true, autoMerge: 'nobody', ...pull })
  expect(ending.hold).toBe(hold)
  expect(ending.check).toBe(hold ? 'red' : 'grey')
})

it('does not stop another bot that merges a reviewed change, unless a person must look', () => {
  const pull: PullRequestFacts = { openBlocker: false, hasCheck: true, autoMerge: 'another bot' }
  const review = { reviewer: 'answered', missing: [], verdict: 'review' } as const
  expect(endReview(review, pull)).toMatchObject({ check: 'green', job: 'green' })
  expect(endReview({ ...review, needsPerson: true }, pull)).toMatchObject({ check: 'red', job: 'red', hold: 'auto_merge', label: 'pulld:needs-review' })
})

it('lets a person clear a blocker, and not a request for changes that names none', () => {
  const problem = storedProblem({ ...finding('Login check is skipped'), id: findingFingerprint(finding('Login check is skipped')) })
  const earlier = { review: { result: 'blocked' as const, problems: [problem] }, problems: [problem], lostBlockers: 0 }
  const closed = new Set([problem.id])
  expect(hasOpenBlocker({ ...earlier, dismissed: new Set() })).toBe(true)
  expect(hasOpenBlocker({ ...earlier, dismissed: closed })).toBe(false)
  expect(hasOpenBlocker({ ...earlier, dismissed: closed, lostBlockers: 1 })).toBe(true)
  expect(hasOpenBlocker({ ...earlier, review: { ...earlier.review, result: 'dismiss' }, dismissed: closed })).toBe(true)
  expect(hasOpenBlocker({ review: { result: 'blocked', problems: [] }, problems: [], lostBlockers: 0, dismissed: closed })).toBe(true)
})
