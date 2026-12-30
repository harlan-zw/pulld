import type { ReviewResult } from '../src/core/result.ts'
import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { formatResultMarker } from '../src/core/result.ts'
import { resolvePullRequestReview } from '../src/index.ts'
import { renderWorkingStatusComment } from '../src/review-format.ts'

const revision = { headSha: 'a'.repeat(40), baseRef: 'main', baseSha: 'b'.repeat(40) }
const trust = { appId: 123 }
const input = { ...revision, prNumber: 7, trust, complete: true }
function comment(result: string, id: number, full = true, partial = false) {
  const marker = Buffer.from(JSON.stringify({ result, partial, problems: [] })).toString('base64')
  const body = [
    '<!-- pulld:overview:pr-7 -->',
    ...full
      ? [`<!-- pulld:reviewed-sha:${revision.headSha} -->`, `<!-- pulld:reviewed-base-sha:${revision.baseSha} -->`, '<!-- pulld:reviewed-base:main -->']
      : [],
    `<!-- pulld:result:v1:${marker} -->`,
  ].join('\n')
  return { body, id, updated_at: `2026-01-01T00:00:0${id}Z`, performed_via_github_app: { id: 123 }, user: { login: 'example[bot]' } }
}

const blocked = comment('blocked', 3)
const waiting = comment('waiting', 1, false)
const ready = comment('ready', 4)

describe('why a review could not finish', () => {
  it.each([
    ['spent', 'deferred', 'deferred', 'daily_budget'],
    ['kept', 'deferred', 'deferred', 'daily_share'],
    ['paused', 'deferred', 'deferred', 'paused'],
    ['limit', 'deferred', 'deferred', 'plan_limit'],
    ['busy', 'deferred', 'deferred', 'deferred'],
    ['busy', 'waiting', 'daemon_busy', 'daemon_busy'],
    ['waiting', 'waiting', 'daemon_offline', 'daemon_offline'],
    ['limit', 'incomplete', 'provider_capacity', 'provider_capacity'],
  ] as const)('reports %s for %s without losing a previous blocker', (state, result, reason, capacityReason) => {
    const body = renderWorkingStatusComment({
      prNumber: input.prNumber,
      headSha: revision.headSha,
      status: { state, result },
      retry: { ...revision, reason },
      previousReview: { result: 'blocked', problems: [] },
    })
    const decision = resolvePullRequestReview({ ...input, comments: [{ ...waiting, body }] })
    expect(decision).toMatchObject({
      status: result === 'waiting' ? 'waiting' : 'incomplete',
      capacityReason,
      previousBlocker: { verdict: 'blocked' },
    })
  })

  const old = comment('deferred', 6, false)
  old.body = old.body.replace('\n', `\n<!-- pulld:retry:v1:deferred:${revision.headSha}:${revision.baseSha}:main -->\n`)
  it('reports only the stored reason when an older comment mentions a budget', () => {
    const body = `${old.body}\nThe reviews for today are used up.`
    expect(resolvePullRequestReview({ ...input, comments: [{ ...old, body }] })).toMatchObject({ capacityReason: 'deferred' })
  })

  it.each([{ headSha: 'd'.repeat(40) }, { baseSha: 'd'.repeat(40) }, { baseRef: 'next' }])('ignores a retry for a different revision %j', (change) => {
    expect(resolvePullRequestReview({ ...input, ...change, comments: [old] })).not.toHaveProperty('capacityReason')
  })
})

it.each([[waiting, blocked], [blocked, waiting]])('uses the completed review regardless of page order', (a, b) => {
  expect(resolvePullRequestReview({ ...input, comments: [a, b] })).toMatchObject({ status: 'completed', verdict: 'blocked', commentId: 3 })
})

function retryWith(previous: string, id: number) {
  const retry = comment('reviewing', id)
  const marker = Buffer.from(JSON.stringify({ result: 'reviewing', problems: [], previous: { result: previous, problems: [] } })).toString('base64')
  retry.body = retry.body.replace(/pulld:result:v1:\S+/, `pulld:result:v1:${marker}`)
  return retry
}

it('keeps a blocker when a retry carries a retained SHA', () => {
  expect(resolvePullRequestReview({ ...input, comments: [ready, retryWith('blocked', 5)] })).toMatchObject({
    status: 'reviewing',
    previousBlocker: { commentId: 5, verdict: 'blocked' },
  })
})

it('keeps a blocker when a retry and Ready share a timestamp', () => {
  const retry = { ...retryWith('blocked', 2), updated_at: ready.updated_at }
  expect(resolvePullRequestReview({ ...input, comments: [ready, retry] })).toMatchObject({
    status: 'reviewing',
    previousBlocker: { commentId: 2, verdict: 'blocked' },
  })
})

it('keeps a verified blocker when another retry remembers Ready', () => {
  expect(resolvePullRequestReview({ ...input, comments: [blocked, retryWith('ready', 5)] })).toMatchObject({
    status: 'reviewing',
    previousBlocker: { commentId: 3, verdict: 'blocked' },
  })
})

it.each(['reviewing', 'blocked'] as const)('keeps distinct open problems from both comments during %s', (result) => {
  const problem = (letter: string) => ({ id: letter.repeat(64), summary: letter, confidence: 96, severity: 'high' as const, state: 'open' as const })
  const first = { result: 'blocked' as const, problems: [problem('a')] }
  const second = { result: 'blocked' as const, problems: [problem('b')] }
  const initial = { ...blocked, body: blocked.body.replace(/<!-- pulld:result:.*$/, formatResultMarker(first)) }
  const marker = formatResultMarker(result === 'reviewing' ? { result, previous: second, problems: [] } : second)
  const later = { ...ready, body: ready.body.replace(/<!-- pulld:result:.*$/, marker) }
  const moved = resolvePullRequestReview({ ...input, headSha: 'f'.repeat(40), comments: [initial, later] })
  expect(moved).toMatchObject({ previousBlocker: { problems: expect.arrayContaining([problem('a'), problem('b')]) } })
  const decision = resolvePullRequestReview({ ...input, comments: [initial, later] })
  const problems = decision.status === 'completed' ? decision.problems : 'previousBlocker' in decision && decision.previousBlocker?.problems
  expect(problems && problems.map(item => item.summary).sort()).toEqual(['a', 'b'])
})

describe('a problem with verified proof of a fix', () => {
  const open = { id: 'a'.repeat(64), summary: 'First', severity: 'high' as const, confidence: 99, state: 'open' as const }
  const fixed = { ...open, state: 'fixed' as const, commit: revision.headSha, proofLine: 17 }
  const other = { ...open, id: 'b'.repeat(64), summary: 'Second' }
  const original = { result: 'blocked' as const, problems: [open] }

  function overview(id: number, review: ReviewResult) {
    const entry = comment(review.result, id, !review.partial)
    return { ...entry, body: entry.body.replace(/<!-- pulld:result:.*$/, formatResultMarker(review)) }
  }

  const verified = overview(3, { result: 'blocked', problems: [fixed, other] })

  it.each([false, true])('keeps a later verified fix when a duplicate still lists the problem (reversed: %s)', (reverse) => {
    const comments = [overview(2, original), verified]
    const decision = resolvePullRequestReview({ ...input, comments: reverse ? comments.reverse() : comments })
    expect(decision).toMatchObject({ status: 'completed', verdict: 'blocked', problems: expect.arrayContaining([fixed, other]) })
  })

  it.each(['reviewing', 'delicate'] as const)('ignores old evidence repeated by a %s retry after a verified fix', (result) => {
    const retry = overview(4, { result, ...(result === 'delicate' ? { partial: true } : {}), problems: [], previous: original })
    expect(resolvePullRequestReview({ ...input, comments: [verified, retry] })).toMatchObject({
      previousBlocker: { problems: expect.arrayContaining([fixed, other]) },
    })
  })

  it('reopens a verified problem when a later partial review raises it again', () => {
    const partial = overview(4, { ...original, partial: true })
    expect(resolvePullRequestReview({ ...input, comments: [verified, partial] })).toMatchObject({
      status: 'incomplete',
      previousBlocker: { problems: expect.arrayContaining([open, other]) },
    })
  })

  it.each([2, 4])('keeps a verified fix when partial review %i shares its timestamp', (id) => {
    const partial = { ...overview(id, { ...original, partial: true }), updated_at: verified.updated_at }
    expect(resolvePullRequestReview({ ...input, comments: [partial, verified] })).toMatchObject({
      previousBlocker: { problems: expect.arrayContaining([fixed, other]) },
    })
  })

  it('keeps a reopened blocker when a later partial retry carries an old fix', () => {
    const retry = overview(4, { result: 'blocked', partial: true, problems: [fixed, other] })
    expect(resolvePullRequestReview({ ...input, comments: [overview(3, original), retry] })).toMatchObject({
      previousBlocker: { problems: expect.arrayContaining([open, other]) },
    })
  })

  it('keeps a completed fix and a distinct blocker from a simultaneous partial review', () => {
    const complete = overview(3, { result: 'ready', problems: [fixed] })
    const partial = { ...overview(4, { result: 'blocked', partial: true, problems: [open, other] }), updated_at: complete.updated_at }
    expect(resolvePullRequestReview({ ...input, comments: [partial, complete] })).toMatchObject({
      previousBlocker: { problems: expect.arrayContaining([fixed, other]) },
    })
  })

  it('retains a new finding from a partial review even when a later retry repeats a fix', () => {
    const partial = overview(4, { ...original, partial: true })
    const retry = overview(5, { result: 'blocked', partial: true, problems: [fixed, other] })
    expect(resolvePullRequestReview({ ...input, comments: [verified, partial, retry] })).toMatchObject({
      previousBlocker: { problems: expect.arrayContaining([open, other]) },
    })
  })
})

it('keeps a blocker across overlapping retries', () => {
  expect(resolvePullRequestReview({ ...input, comments: [ready, retryWith('blocked', 5), retryWith('ready', 6)] })).toMatchObject({
    status: 'reviewing',
    previousBlocker: { commentId: 5, verdict: 'blocked' },
  })
})

it('keeps a blocker when the next attempt fails', () => {
  expect(resolvePullRequestReview({ ...input, comments: [blocked, comment('incomplete', 5, false)] })).toMatchObject({
    status: 'incomplete',
    previousBlocker: { commentId: 3, verdict: 'blocked' },
  })
})

it('preserves an earlier blocker when another comment only covers part of the change', () => {
  const partial = comment('delicate', 5, false, true)
  expect(resolvePullRequestReview({ ...input, comments: [partial, blocked] })).toMatchObject({
    status: 'incomplete',
    previousBlocker: { commentId: 3, verdict: 'blocked' },
  })
})

it('withholds readiness for conflicting verdicts', () => {
  expect(resolvePullRequestReview({ ...input, comments: [ready, blocked] })).toMatchObject({ status: 'unverified' })
})

it('requires the configured publisher even when a different app copies the marker', () => {
  expect(resolvePullRequestReview({ ...input, comments: [{ ...ready, performed_via_github_app: { id: 321 } }] })).toMatchObject({ status: 'missing' })
})

it('does not infer readiness from a headline without a stored result', () => {
  const body = ready.body.replace(/<!-- pulld:result:.*$/, '🟢 **Ready**')
  expect(resolvePullRequestReview({ ...input, comments: [{ ...ready, body }] })).toMatchObject({ status: 'incomplete' })
})

it('prefers stored evidence over a matching headline-only duplicate', () => {
  const words = { ...comment('ready', 5), body: ready.body.replace(/<!-- pulld:result:.*$/, '🟢 **Ready**') }
  expect(resolvePullRequestReview({ ...input, comments: [words, ready] })).toMatchObject({
    status: 'completed',
    verdict: 'ready',
    commentId: ready.id,
  })
})

it('requires all comment pages', () => {
  expect(resolvePullRequestReview({ ...input, complete: false, comments: [ready] })).toMatchObject({ status: 'unverified' })
})

it.each([{ baseRef: 'other' }, { baseSha: 'c'.repeat(40) }, { headSha: 'd'.repeat(40) }])('rejects a different revision %j', (change) => {
  expect(resolvePullRequestReview({ ...input, ...change, comments: [ready] })).toMatchObject({ status: 'stale' })
})

it.each(['ready', 'review', 'delicate', 'dismiss'])('retains the %s verdict for the exact revision', (verdict) => {
  expect(resolvePullRequestReview({ ...input, comments: [comment(verdict, 2)] })).toMatchObject({ status: 'completed', verdict })
})

const check = {
  name: 'pulld / review',
  head_sha: revision.headSha,
  app: { id: 123 },
  status: 'completed',
  conclusion: 'failure',
  completed_at: '2026-01-01T00:00:04Z',
}
function checkId(outcome: string) {
  return `pulld:open-problem:pr-7:repair:v1:3:${revision.baseSha}:main:${outcome}`
}

it.each(['disabled', 'skipped', 'failed', 'no_push', 'pushed'])('reports %s without clearing a blocker', (repair) => {
  const checkRun = { ...check, external_id: checkId(repair) }
  expect(resolvePullRequestReview({ ...input, comments: [blocked], checkRun })).toMatchObject({ verdict: 'blocked', repair })
})

it('keeps the repair on the reviewed commit after the branch moves', () => {
  const checkRun = { ...check, external_id: checkId('pushed') }
  const decision = resolvePullRequestReview({ ...input, headSha: 'c'.repeat(40), comments: [blocked], checkRun })
  expect(decision).toMatchObject({ status: 'stale', previousBlocker: { commentId: 3 } })
  expect(decision).not.toHaveProperty('repair')
})

it.each([
  { app: { id: 999 } },
  { name: 'some other check' },
  { head_sha: revision.baseSha },
  { status: 'in_progress' },
  { conclusion: 'success' },
  { completed_at: '2026-01-01T00:00:01Z' },
  { external_id: checkId('fixed') },
  { external_id: checkId('pushed').replace(':main:', ':release:') },
  { external_id: checkId('pushed').replace(revision.baseSha, revision.headSha) },
  { external_id: checkId('pushed').replace('pr-7:', 'pr-8:') },
  { external_id: checkId('pushed').replace(':3:', ':4:') },
  { external_id: checkId('pushed:failed') },
])('ignores unrelated or stale repair evidence %j', (changes) => {
  const checkRun = { ...check, external_id: checkId('pushed'), ...changes }
  const request = { ...input, comments: [blocked] }
  expect(resolvePullRequestReview({ ...request, checkRun })).toEqual(resolvePullRequestReview(request))
})

it('never takes repair evidence from reviewer diagnostics', () => {
  const summary = `<!-- pulld:repair:v1:7:3:${revision.headSha}:${revision.baseSha}:main:pushed -->\n\nFix the problem.`
  const checkRun = { ...check, output: { summary } }
  const decision = resolvePullRequestReview({ ...input, comments: [blocked], checkRun })
  expect(decision).not.toHaveProperty('repair')
})
