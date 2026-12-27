import { Buffer } from 'node:buffer'
import { expect, it } from 'vitest'
import { resolvePullRequestReview } from '../src/index.ts'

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

it.each([[waiting, blocked], [blocked, waiting]])('uses the completed review regardless of page order', (a, b) => {
  expect(resolvePullRequestReview({ ...input, comments: [a, b] })).toMatchObject({ status: 'completed', verdict: 'blocked', commentId: 3 })
})

it('keeps a blocker when a retry carries a retained SHA', () => {
  const retry = comment('reviewing', 5)
  const marker = Buffer.from(JSON.stringify({ result: 'reviewing', problems: [], previous: { result: 'blocked', problems: [] } })).toString('base64')
  retry.body = retry.body.replace(/pulld:result:v1:\S+/, `pulld:result:v1:${marker}`)
  expect(resolvePullRequestReview({ ...input, comments: [ready, retry] })).toMatchObject({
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

it('requires all comment pages', () => {
  expect(resolvePullRequestReview({ ...input, complete: false, comments: [ready] })).toMatchObject({ status: 'unverified' })
})

it.each([{ baseRef: 'other' }, { baseSha: 'c'.repeat(40) }, { headSha: 'd'.repeat(40) }])('rejects a different revision %j', (change) => {
  expect(resolvePullRequestReview({ ...input, ...change, comments: [ready] })).toMatchObject({ status: 'stale' })
})

it.each(['ready', 'review', 'delicate', 'dismiss'])('retains the %s verdict for the exact revision', (verdict) => {
  expect(resolvePullRequestReview({ ...input, comments: [comment(verdict, 2)] })).toMatchObject({ status: 'completed', verdict })
})
