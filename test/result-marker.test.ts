import type { ReviewFindingProposal } from '../src/protocol.ts'
import type { CanonicalReviewInput } from '../src/review-format.ts'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { reviewForRevision } from '../src/action/review-status.ts'
import { extractEffectivePreviousHeadline } from '../src/action/router.ts'
import { createGitHubRestHelper } from '../src/github.ts'
import { collectGitHubOutcomeRecords } from '../src/outcomes.ts'
import {
  extractBlockingSummaries,
  extractFindingSummaryByFingerprint,
  findingFingerprint,
  GITHUB_BODY_LIMIT,
  isFixedThread,
  readFinishedReview,
  readReviewResult,
  renderCanonicalReviewComment,
  renderInlineFindingComment,
  renderLegacyReviewComment,
  renderResolvedThreadBody,
  renderWorkingStatusComment,
  reviewRetryForRevision,
} from '../src/review-format.ts'
import { neutralizeGitHubMarkdown } from '../src/scrubber.ts'
import { rewordVisibleText } from './fixtures/reworded.ts'

const revision = { headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), base: 'main' }
const blocker: ReviewFindingProposal = {
  summary: 'Une clé privée est affichée — 鍵',
  proof: 'The log prints it.',
  fix: 'Remove the log line.',
  severity: 'high',
  confidence: 95,
  path: 'src/keys.ts',
  line: 12,
}
const note: ReviewFindingProposal = { summary: 'The retry has no test', proof: 'None exists.', severity: 'medium', confidence: 80, path: 'src/retry.ts', line: 4 }

function comment(input: Partial<CanonicalReviewInput> = {}): string {
  return renderCanonicalReviewComment({
    repository: 'acme/app',
    prNumber: 7,
    headSha: revision.headSha,
    reviewedBaseSha: revision.baseSha,
    baseRef: revision.base,
    findings: [],
    value: 72,
    showControls: true,
    scoreBreakdown: { value: 72, risk: 'Contained' },
    ...input,
  })
}

async function outcome(body: string) {
  const collected = await collectGitHubOutcomeRecords({
    repo: 'acme/app',
    now: new Date('2026-12-23T00:00:00Z'),
    github: createGitHubRestHelper({
      token: 'token',
      fetch: async () => Response.json({ data: { repository: { pullRequests: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{
          number: 7,
          title: 'feat: change',
          body: '',
          createdAt: '2026-12-22T12:00:00Z',
          updatedAt: '2026-12-22T12:00:00Z',
          mergedAt: '2026-12-22T12:00:00Z',
          headRefOid: revision.headSha,
          comments: { nodes: [{ body, author: { __typename: 'Bot', login: 'github-actions' } }] },
        }],
      } } } }),
    }),
  })
  if (collected._tag === 'Err')
    throw new Error(collected.error.message)
  return collected.value.records[0]
}

const results = [
  ['ready', comment(), 'Ready'],
  ['review', comment({ findings: [note], riskFlag: { kind: 'review', label: 'high risk' } }), 'Review'],
  ['delicate', comment({
    riskFlag: { kind: 'delicate', label: 'protected path' },
    scoreBreakdown: { value: 72, risk: 'Sensitive', riskReasons: ['`ci.yml` is a protected path', '900 lines changed'] },
  }), 'Delicate'],
  ['blocked', comment({ findings: [blocker, note] }), 'Blocked'],
  ['dismiss', comment({ visionFit: 'Misaligned' }), 'Dismissal recommended'],
] as const

describe('the stored review result', () => {
  it.each(results)('keeps %s when every visible word changes', async (result, body, status) => {
    const reworded = rewordVisibleText(body)
    expect(reworded).not.toMatch(/Ready|Review\b|Delicate|Blocked|Dismissal/)
    expect(readReviewResult(reworded)).toEqual(readReviewResult(body))
    expect(readReviewResult(reworded)).toMatchObject({ result, value: result === 'dismiss' ? 0 : result === 'blocked' ? 69 : 72 })
    expect(reviewForRevision(reworded, revision)).toBe(status)
    expect(reviewForRevision(reworded, { ...revision, headSha: 'f'.repeat(40) })).toBe('stale')
    expect(await outcome(reworded)).toEqual(await outcome(body))
  })

  it('does not take a change that was not reviewed for a clean one, and keeps an earlier blocker', () => {
    const body = `<!-- pulld:overview:pr-7 -->\n<!-- pulld:reviewed-sha:${revision.headSha} -->\n⚪ **Not reviewed** · This change is from outside.\n\n<sub>Previous: Blocked · 1 issue to fix before merge</sub>`
    expect(readReviewResult(body)).toMatchObject({ result: 'skipped', previous: { result: 'blocked' } })
    expect(readFinishedReview(body)).toMatchObject({ result: 'blocked' })
    expect(reviewForRevision(body, revision)).toBe('incomplete')
  })

  it('agrees with the visible words that older releases read', async () => {
    for (const [, body] of results) {
      const words = body.replace(/^<!-- pulld:result:.*\n/m, '')
      expect(words).not.toBe(body)
      expect(readReviewResult(words)?.result).toBe(readReviewResult(body)?.result)
      expect(readReviewResult(words)?.value).toBe(readReviewResult(body)?.value)
      expect(await outcome(words)).toEqual(await outcome(body))
      expect(extractBlockingSummaries(words)).toEqual(extractBlockingSummaries(body))
    }
  })

  it('stays below the header lines that older releases read by position', () => {
    expect(comment().split('\n').slice(0, 5).map(line => line.split(':', 2)[1])).toEqual(['overview', 'reviewed-sha', 'reviewed-base-sha', 'reviewed-base', 'result'])
  })

  it('finds the finding behind a checkbox', () => {
    const body = comment({ findings: [note] })
    const id = findingFingerprint(note)
    expect(extractFindingSummaryByFingerprint(rewordVisibleText(body), id, 'acme/app')).toEqual({
      summary: note.summary,
      location: `[\`retry.ts:4\`](https://github.com/acme/app/blob/${revision.headSha}/src/retry.ts#L4)`,
    })
  })

  it('keeps the last result while a new run writes the comment', () => {
    const finished = readFinishedReview(comment({ findings: [blocker] }))!
    const running = renderWorkingStatusComment({
      prNumber: 7,
      repository: 'acme/app',
      headSha: 'c'.repeat(40),
      runUrl: 'https://github.com/acme/app/actions/runs/12',
      previousReview: finished,
    })
    expect(readReviewResult(rewordVisibleText(running))).toMatchObject({ result: 'reviewing', runUrl: 'https://github.com/acme/app/actions/runs/12' })
    expect(readFinishedReview(rewordVisibleText(running))).toEqual(finished)

    const failed = renderWorkingStatusComment({ prNumber: 7, statusText: '🔴 **Review incomplete** · Try again.', previousReview: readFinishedReview(running)! })
    expect(readFinishedReview(failed)).toEqual(finished)
    // A problem from an earlier commit is not a problem of this run.
    expect(extractBlockingSummaries(running)).toEqual([])
  })

  it('reads the last result from a status that an older release wrote', () => {
    const old = readFileSync(new URL('./fixtures/reviews/0.26.0/security-pass-incomplete.md', import.meta.url), 'utf8')
    expect(readReviewResult(old)?.result).toBe('incomplete')
    expect(readFinishedReview(old)).toMatchObject({ result: 'blocked', value: 69 })
    expect(extractEffectivePreviousHeadline(old)).toBe('Blocked · 1 issue to fix before merge · V69')
  })

  it('retries a review that ran out of capacity', () => {
    const retry = { headSha: revision.headSha, baseSha: revision.baseSha, baseRef: 'main', reason: 'provider_capacity' as const }
    const body = renderWorkingStatusComment({ prNumber: 7, statusText: '🔴 **Review incomplete** · Plan limit.', retry })
    expect(reviewRetryForRevision(rewordVisibleText(body), retry)).toEqual(retry)
    expect(reviewRetryForRevision(rewordVisibleText(body).replace(/^<!-- pulld:result:.*\n/m, ''), retry)).toBeUndefined()
  })

  it.each([
    ['REQUEST_CHANGES', undefined, 'blocked'],
    ['APPROVE', undefined, 'ready'],
    ['COMMENT', undefined, 'review'],
    ['APPROVE', { kind: 'delicate', label: 'protected path' }, 'delicate'],
  ] as const)('stores the result of a plain %s review', (event, riskFlag, result) => {
    const body = renderLegacyReviewComment({ prNumber: 7, event, body: 'Looked at it.', ...(riskFlag ? { riskFlag } : {}) })
    expect(readReviewResult(rewordVisibleText(body))?.result).toBe(result)
    expect(readReviewResult(body.replace(/^<!-- pulld:result:.*\n/m, ''))?.result).toBe(result)
  })

  it('never stores a partial review as ready, and can still retry it', () => {
    const retry = { headSha: revision.headSha, baseSha: revision.baseSha, baseRef: 'main', reason: 'provider_capacity' as const }
    const partial = { reason: 'The change is too large', omittedFiles: ['src/big.ts'], retry }
    for (const body of [
      comment({ partial }),
      renderLegacyReviewComment({ prNumber: 7, event: 'APPROVE', body: 'Fine.', partial }),
    ]) {
      expect(readReviewResult(body)).toMatchObject({ result: 'review', partial: true })
      expect(reviewRetryForRevision(rewordVisibleText(body), retry)).toEqual(retry)
    }
    expect(readReviewResult(comment())?.partial).toBeUndefined()
  })

  it('lets a person make our result stricter with the known words, and never softer', () => {
    const ready = comment()
    const blocked = comment({ findings: [blocker] })
    expect(readReviewResult(ready.replace('🟢 **Ready**', '🟠 **Blocked**'))).toMatchObject({ result: 'blocked', value: 72 })
    expect(readReviewResult(ready.replace('🟢 **Ready**', '🟠 **Changes needed**'))?.result).toBe('blocked')
    expect(readReviewResult(blocked.replace('🟠 **Blocked**', '🟢 **Ready**'))?.result).toBe('blocked')
    expect(readReviewResult(ready.replace('🟢 **Ready**', '🟠 **Fix 1 problem before you merge.**'))?.result).toBe('ready')
  })

  it('never stores ready when a file was not read', () => {
    const notRead = 'Not read: `dist/action.mjs` (built file).'
    for (const body of [
      comment({ notRead, autoMergeEnabled: true }),
      renderLegacyReviewComment({ prNumber: 7, headSha: revision.headSha, event: 'APPROVE', body: 'Fine.', notRead }),
    ]) {
      // The review itself is complete, so it still counts for this commit.
      expect(readReviewResult(rewordVisibleText(body))).toMatchObject({ result: 'review', flag: 'file not read' })
      expect(readReviewResult(body)?.partial).toBeUndefined()
    }
    expect(reviewForRevision(rewordVisibleText(comment({ notRead })), revision)).toBe('Review')
  })

  it('keeps an earlier blocker behind a partial review that did not clear it', () => {
    const earlier = readFinishedReview(comment({ findings: [blocker] }))!
    const partial = { reason: 'The change is too large', previousBlocked: 'Blocked · 1 issue to fix before merge · V69', previousReview: earlier }
    for (const body of [
      comment({ partial }),
      renderLegacyReviewComment({ prNumber: 7, event: 'APPROVE', body: 'Fine.', partial }),
    ]) {
      expect(readReviewResult(body)).toMatchObject({ result: 'review', partial: true })
      expect(readFinishedReview(rewordVisibleText(body))).toEqual(earlier)
      // Before the stored result, only the visible words said so.
      expect(readFinishedReview(body.replace(/^<!-- pulld:result:.*\n/m, ''))).toMatchObject({ result: 'blocked', value: 69 })
    }
    // Its own problems replace the earlier result.
    const again = readFinishedReview(comment({ findings: [{ ...blocker, summary: 'Another key is printed' }], partial }))!
    expect(again.problems.map(problem => problem.summary)).toEqual(['Another key is printed'])
    // A complete review clears it, whatever the text says.
    expect(readFinishedReview(comment({ summaryNote: comment({ partial }) }))?.result).toBe('ready')
  })

  it('ignores a marker that is quoted, copied into text or damaged', () => {
    const ready = comment()
    const marker = ready.split('\n').find(line => line.startsWith('<!-- pulld:result:'))!
    const blocked = comment({ findings: [{ ...blocker, proof: marker, summary: marker }], summaryNote: marker })
    expect(readReviewResult(blocked)?.result).toBe('blocked')
    expect(blocked.match(/<!-- pulld:result:/g)).toHaveLength(1)
    expect(neutralizeGitHubMarkdown(marker, { mode: 'comment' })).not.toContain('<!-- pulld:result:')

    const old = blocked.replace(/^<!-- pulld:result:.*\n/m, '')
    expect(readReviewResult(`${old}\n${marker}`)?.result).toBe('blocked')
    expect(readReviewResult(blocked.replace(/(<!-- pulld:result:v1:)\S+/, '$1bm90IGpzb24='))?.result).toBe('blocked')
    expect(readReviewResult('Plain text')).toBeUndefined()
  })

  it('fits a huge review and says how many problems it left out', () => {
    const findings = Array.from({ length: 300 }, (_, index) => ({ ...(index < 3 ? blocker : note), summary: `Finding ${index} ${'word '.repeat(40)}`, fix: 'Change it. '.repeat(40) }))
    const body = comment({ findings })
    expect(body.length).toBeLessThanOrEqual(GITHUB_BODY_LIMIT)
    const stored = readReviewResult(body)!
    expect(stored.problems.length + stored.omitted!).toBe(300)
    expect(stored.problems.filter(problem => problem.severity === 'high')).toHaveLength(3)
  })
})

describe('an inline comment about one finding', () => {
  it('knows when it was marked as fixed, whatever the words say', () => {
    const open = renderInlineFindingComment(blocker, { headSha: revision.headSha })
    const fixed = renderResolvedThreadBody(open, 'c'.repeat(40), 'acme/app')
    expect(isFixedThread(rewordVisibleText(open))).toBe(false)
    expect(isFixedThread(rewordVisibleText(fixed))).toBe(true)
    // Release 0.26.0 changes the words and leaves the hidden line as it was.
    const visible = fixed.split('\n').find(line => line.startsWith('🟢'))!
    expect(isFixedThread(open.replace(/^🟠.*$/mu, visible))).toBe(true)
    expect(isFixedThread('<!-- pulld:finding:1 -->\n🟢 **Fixed in `abc1234`**')).toBe(true)
    expect(isFixedThread('🟠 **Fixed in tests only** · `high · 90%`')).toBe(false)
  })
})
