import type { JobEventPayload, JobSpec } from '../src/protocol.ts'
import type { Scenario } from './fixtures/pull-request.ts'
import { describe, expect, it } from 'vitest'
import { promptWithQuestion } from '../src/core/settle.ts'
import { findingFingerprint } from '../src/review-format.ts'
import { firstLine } from './fixtures/one-answer.ts'
import { finding, reviewed, reviewPullRequest } from './fixtures/pull-request.ts'

const blocker = finding('Login check is skipped')
const gone = [{ id: findingFingerprint(blocker), answer: 'gone' as const }]

/** An agent answers what its prompt asks, and nothing else. */
const isAsked = (prompt: string) => prompt.includes('priorChecks')

/** How each release handles the job after a repair. We measured the three old ones with their published packages. */
const daemons: Record<string, { claim?: Scenario['claim'], run: (job: JobSpec) => JobEventPayload[] }> = {
  '0.28.1': { run: job => isAsked(job.prompt) ? [{ type: 'job.completed', status: 'failed', message: 'The review holds a field that is not allowed.' }] : reviewed([]) },
  '0.29.1': { run: job => reviewed([], isAsked(job.prompt) ? { unread: 'A part of the review could not be read: priorChecks.' } : {}) },
  '0.30.0': { claim: { checksEarlier: true }, run: job => reviewed([], isAsked(job.prompt) ? { priorChecks: gone } : {}) },
  'no version': { run: () => reviewed([]) },
  'this release': { claim: { checksEarlier: true, asksEarlier: true }, run: job => reviewed([], isAsked(promptWithQuestion(job)) ? { priorChecks: gone } : {}) },
}
function after(daemon: string, more: Partial<Scenario> = {}) {
  return reviewPullRequest({
    checks: [{ name: 'test', status: 'completed', conclusion: 'success' }],
    earlier: { commit: '1'.repeat(40), blocks: true },
    jobs: [daemons[daemon]!.run],
    ...(daemons[daemon]!.claim ? { claim: daemons[daemon]!.claim } : {}),
    ...more,
  })
}

describe('a repaired pull request', () => {
  it('is fixed with a daemon that asks about earlier problems', async () => {
    const seen = await after('this release')
    expect(firstLine(seen.comment)).toBe('🟢 Fixed. No problems left.')
    expect(seen).toMatchObject({ check: 'success', jobFails: false, labels: ['pulld:ready'] })
  })

  it.each(['0.28.1', '0.29.1', '0.30.0', 'no version'])('is never red and never "Fixed" with an older daemon: %s', async (daemon) => {
    const seen = await after(daemon)
    expect(firstLine(seen.comment)).toBe('🟡 Please check 1 earlier problem.')
    // GitHub counts a neutral check as passed, so a required check does not hold the merge.
    expect(seen).toMatchObject({ check: 'neutral', jobFails: false, labels: ['pulld:needs-review'] })
    expect(seen.comment).toContain('Not checked on this commit: Login check is skipped.\n- [ ] Dismiss <!--')
    expect(seen.comment).toContain('\nUpdate Pulldemon on the machine that runs your reviews to 0.30.1. Or tick Dismiss when the problem is fixed.\n')
  })

  it('never merges by itself with an older daemon, and does when this one says that it is fixed', async () => {
    const merge = { policy: 'preset: rapid\nautoMerge: true\n', wantsAutoMerge: true, path: 'docs/a.md' }
    const wants = (daemon: string) => after(daemon, { ...merge, jobs: [job => daemons[daemon]!.run(job).toSpliced(1, 0, { type: 'job.proposal', round: 1, proposal: { type: 'enable_auto_merge', prNumber: 7 } })] })
    expect(await wants('0.29.1')).toMatchObject({ autoMerge: false })
    expect(await wants('this release')).toMatchObject({ autoMerge: true })
  })

  it('stays red while the older reviewer raises the problem again', async () => {
    expect(await after('0.29.1', { jobs: [reviewed([blocker])] })).toMatchObject({ labels: ['pulld:blocked'] })
  })
})

describe('a daemon that takes no reviews now', () => {
  const deferred = (message: string) => reviewPullRequest({ jobs: [[{ type: 'job.completed', status: 'cancelled', message }]] })

  it.each([
    ['with its reset', 'The plan limit resets at 2099-12-28T13:00:00.000Z.', 'The limit resets on 28 December at 13:00 UTC. This review will not block your merge.'],
    ['without a reset', 'The plan reached its limit.', 'The time of the reset is not known. This review will not block your merge.'],
  ])('says that a plan limit ends by itself, %s', async (_, detail, text) => {
    const seen = await deferred(`[pulld:deferred:plan_limit] ${detail}`)
    expect(firstLine(seen.comment)).toBe('⚪ Not reviewed. The plan that runs reviews here reached its limit.')
    expect(seen.comment).toContain(text)
    expect(seen.comment).not.toMatch(/paused|turn reviews on/)
    expect(seen).toMatchObject({ check: 'neutral', jobFails: false })
  })

  it('asks for a person only when a person paused it', async () => {
    const seen = await deferred('[pulld:deferred:paused] Lane "review" is paused on this daemon.')
    expect(firstLine(seen.comment)).toBe('⚪ Not reviewed yet. Reviews are paused here.')
    expect(seen.comment).toContain('turn reviews on')
  })
})
