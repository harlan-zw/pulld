import type { ReviewFindingProposal } from '../src/protocol.ts'
import type { Scenario } from './fixtures/pull-request.ts'
import { expect, it } from 'vitest'
import { findingFingerprint } from '../src/review-format.ts'
import { diffOf } from './fixtures/diff.ts'
import { contradictions, firstLine } from './fixtures/one-answer.ts'
import { finding, reviewed, reviewPullRequest, TWO_PASSES } from './fixtures/pull-request.ts'

const passed = [{ name: 'test', status: 'completed', conclusion: 'success' }]
const note = (summary: string, more: Partial<ReviewFindingProposal> = {}): ReviewFindingProposal => ({ ...finding(summary), severity: 'medium', confidence: 70, ...more })
const blocker = finding('Login check is skipped')
const earlier = { commit: '1'.repeat(40), blocks: true }
const asks = { asksEarlier: true } as const
const says = (answer: 'gone' | 'still there' | 'cannot tell'): Scenario => ({ earlier, claim: asks, jobs: [reviewed([], { priorChecks: [{ id: findingFingerprint(blocker), answer }] })] })
const stopped = [{ type: 'job.completed', status: 'failed', message: 'The agent stopped.' }] as const
const limited = [{ type: 'job.completed', status: 'failed', message: 'Limit.', failureReason: 'provider_capacity', limitConfirmed: true }] as const

/** Each state of a finished review: the first line, the label and the conclusion of our check. */
const states: [string, Scenario, string, string, string][] = [
  ['nothing found', { jobs: [reviewed([])] }, '🟢 No problems found.', 'pulld:ready', 'success'],
  ['one note', { jobs: [reviewed([note('No test')])] }, '🟢 No blocking problems found. 1 smaller problem.', 'pulld:ready', 'success'],
  ['two notes that the reviewer is sure about', { jobs: [reviewed([note('No test', { confidence: 85 }), note('Slow query', { confidence: 85 })])] }, '🟡 Please look at the smaller problems below. No blocking problems found.', 'pulld:needs-review', 'success'],
  ['a problem that the reviewer could not confirm', { jobs: [reviewed([{ ...blocker, confidence: 70 }])] }, '🟡 Please check 1 possible problem.', 'pulld:needs-review', 'success'],
  ['a problem', { jobs: [reviewed([blocker])] }, '🔴 Fix 1 problem before you merge.', 'pulld:blocked', 'failure'],
  ['a sensitive path', { policy: 'preset: balanced\nmergeRisk:\n  sensitivePaths: [src/a.ts]\n', jobs: [reviewed([])] }, '🟡 Please read a.ts yourself. No problems found.', 'pulld:needs-review', 'success'],
  ['a protected path', { policy: 'preset: balanced\nprotectedPaths: [src/a.ts]\n', jobs: [reviewed([])] }, '🟡 Please read a.ts yourself. No problems found.', 'pulld:needs-review', 'success'],
  ['a file that a person must read', { path: 'src/login.ts', jobs: [reviewed([])] }, '🟡 Please read login.ts yourself. No problems found.', 'pulld:needs-review', 'success'],
  ['a pull request with checks that we cannot read', { checks: [], unreadableChecks: true, jobs: [reviewed([])] }, '🟡 No problems found, but we could not read your checks.', 'pulld:needs-review', 'success'],
  ['words of the reviewer that say more', { jobs: [reviewed([], { body: 'I could not open `src/big.ts`, so I did not review it.' })] }, '🟡 Please read what the reviewer wrote. It listed no problem.', 'pulld:needs-review', 'success'],
  ['a doubt about the change', { jobs: [reviewed([], { scopeFit: 'WrongPremise' })] }, '🔴 Please check that you want this change.', 'pulld:blocked', 'failure'],
  ['more than its title says', { jobs: [reviewed([], { scopeFit: 'ScopeCreep' })] }, '🟡 Please read this change yourself. No problems found.', 'pulld:needs-review', 'success'],
  ['a request for changes without a problem', { jobs: [reviewed([], { veto: true })] }, '🔴 Please check that you want this change.', 'pulld:blocked', 'failure'],
  ['a part of the answer is missing', { jobs: [reviewed([], { unread: '1 problem could not be read in full: "Fees".' })] }, '🟡 Please run the review again. A part of it is missing.', 'pulld:needs-review', 'failure'],
  ['the security check stopped', { policy: TWO_PASSES, jobs: [reviewed([]), [...stopped]] }, '🟡 Please run the review again. The security check did not finish.', 'pulld:needs-review', 'failure'],
  ['the security check met a plan limit', { policy: TWO_PASSES, jobs: [reviewed([]), [...limited]] }, '🟡 Please run the review again. The security check did not finish.', 'pulld:needs-review', 'neutral'],
  ['a check failed', { checks: [{ name: 'test', status: 'completed', conclusion: 'failure' }], jobs: [reviewed([])] }, '🟡 No problems found, but a check failed.', 'pulld:blocked', 'success'],
  ['every check was skipped', { checks: [{ name: 'test', status: 'completed', conclusion: 'skipped' }], jobs: [reviewed([])] }, '🟢 No problems found.', 'pulld:ready', 'success'],
  ['no check', { checks: [], jobs: [reviewed([])] }, '🟡 No problems found, but no test ran.', 'pulld:needs-review', 'success'],
  ['an earlier problem is fixed', says('gone'), '🟢 Fixed. No problems left.', 'pulld:ready', 'success'],
  ['an earlier problem is still there', says('still there'), '🔴 Fix 1 problem before you merge.', 'pulld:blocked', 'failure'],
  ['the reviewer cannot tell if it is fixed', says('cannot tell'), '🔴 Fix 1 problem before you merge.', 'pulld:blocked', 'failure'],
  ['the reviewer is silent about it', { earlier, claim: asks, jobs: [reviewed([])] }, '🟡 Please check 1 earlier problem.', 'pulld:needs-review', 'neutral'],
  ['an older daemon is silent about it', { earlier, jobs: [reviewed([])] }, '🟡 Please check 1 earlier problem.', 'pulld:needs-review', 'neutral'],
]

it.each(states)('%s: the first line, the check and the label say the same', async (_name, scenario, line, label, conclusion) => {
  const seen = await reviewPullRequest({ checks: passed, ...scenario })
  expect(firstLine(seen.comment)).toBe(line)
  expect(seen).toMatchObject({ labels: [label], check: conclusion, jobFails: conclusion === 'failure' })
  expect(contradictions({ ...seen, title: seen.checkText.split('\n')[0]! })).toEqual([])
})

it('says that our own check fails, when it does', async () => {
  for (const [, scenario,,, conclusion] of states.filter(([name]) => /missing|stopped|limit/.test(name))) {
    const { comment } = await reviewPullRequest({ checks: passed, ...scenario })
    expect(comment.includes('The review check fails until a review finishes.')).toBe(conclusion === 'failure')
    // The reviewer read all of the change in each of these.
    expect(comment).not.toMatch(/only a part of it|read the rest yourself/)
  }
})

it('never merges by itself what a person must read first', async () => {
  const merge = { policy: 'preset: rapid\nautoMerge: true\n', wantsAutoMerge: true, jobs: [reviewed([], { autoMerge: true })] }
  const diff = (path: string) => ({ path, diff: diffOf(path) })
  expect(await reviewPullRequest({ ...merge, ...diff('docs/a.md') })).toMatchObject({ autoMerge: true })
  expect(await reviewPullRequest({ ...merge, ...diff('src/login.ts') })).toMatchObject({ autoMerge: false })
})
