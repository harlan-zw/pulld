// Repositories follow the `v0` tag, and other packages import this one.
// These tests hold the names and saved comments that they already depend on.
// Package exports are held by test/fixtures/public-consumer.ts, which `pnpm check` compiles against the built package.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { reviewForRevision } from '../src/action/review-status.ts'
import { blocksMerge } from '../src/core/result.ts'
import { createGitHubRestHelper } from '../src/github.ts'
import { collectGitHubOutcomeRecords } from '../src/index.ts'
import {
  extractFindingSummaryByFingerprint,
  extractReviewedBaseRef,
  extractReviewedBaseSha,
  extractReviewedSha,
  extractStatusHeadline,
  readReviewResult,
} from '../src/review-format.ts'
import workflowNames from './fixtures/workflow-names.json' with { type: 'json' }

interface Entry { required?: boolean }
type Entries = Record<string, Entry | null> | undefined
interface Callable { inputs?: Entries, outputs?: Entries, secrets?: Entries }

const savedNames: Record<string, Partial<Record<'inputs' | 'outputs' | 'secrets', string[]>>> = workflowNames

function readRepositoryFile(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
}

describe('workflows that existing repositories call', () => {
  it.each(Object.entries(savedNames))('%s keeps every name and needs no new one', (path, saved) => {
    const definition = parse(readRepositoryFile(path)) as Callable & { on?: { workflow_call?: Callable } }
    const callable = definition.on?.workflow_call ?? definition
    for (const kind of ['inputs', 'outputs', 'secrets'] as const) {
      const current = callable[kind] ?? {}
      expect(Object.keys(current)).toEqual(expect.arrayContaining(saved[kind] ?? []))
      // A required name breaks a caller that does not send it, even when it has a default.
      expect(Object.keys(current).filter(name => current[name]?.required === true)).toEqual([])
    }
  })
})

/** Real comments from public repositories, saved unchanged. The folder names the release that wrote each one. */
const savedReviews = [
  { file: '0.24.2/ready', headline: 'Ready · V68', review: 'Ready', outcome: { reviewVerdict: 'Ready', mergeRisk: 'Contained' } },
  { file: '0.24.3/delicate', headline: 'Delicate · protected path · 2 follow-ups · V75', review: 'Delicate', outcome: { reviewVerdict: 'Delicate', mergeRisk: 'Sensitive', blockedBy: ['protected path'] } },
  { file: '0.26.0/ready', headline: 'Ready · V64', review: 'Ready', outcome: { reviewVerdict: 'Ready', mergeRisk: 'Contained' } },
  { file: '0.26.0/review', headline: 'Review · needs human review · 2 follow-ups · V75', review: 'Review', outcome: { reviewVerdict: 'Review', mergeRisk: 'Contained' } },
  { file: '0.26.0/delicate', headline: 'Delicate · protected path · V78', review: 'Delicate', outcome: { reviewVerdict: 'Delicate', mergeRisk: 'Sensitive', blockedBy: ['protected path'] } },
  { file: '0.26.0/blocked', headline: 'Blocked · 1 issue to fix before merge · V58', review: 'Blocked', outcome: { reviewVerdict: 'Unknown', mergeRisk: 'Contained' } },
  { file: '0.26.0/security-pass-incomplete', headline: 'Security pass incomplete · PR diff was truncated; complete diff coverage is required for security review.', review: 'incomplete', outcome: { reviewVerdict: 'Unknown', mergeRisk: 'Unknown' } },
  { file: '0.26.0/review-incomplete', headline: 'Review incomplete · Check the job log. Re-run the workflow.', review: 'incomplete', outcome: { reviewVerdict: 'Unknown', mergeRisk: 'Unknown' } },
  { file: '0.26.0/waiting', headline: 'Waiting · no daemon online. Re-run the workflow on the latest commit when the daemon reconnects.', review: 'incomplete', outcome: undefined },
] as const

function readSavedReview(file: string): string {
  return readRepositoryFile(`test/fixtures/reviews/${file}.md`)
}

describe('review comments that older releases wrote', () => {
  it.each(savedReviews)('$file keeps its meaning', async ({ file, headline, review, outcome }) => {
    const body = readSavedReview(file)
    expect(extractStatusHeadline(body)).toBe(headline)
    expect(blocksMerge(readReviewResult(body))).toBe(review === 'Blocked')

    const headSha = extractReviewedSha(body)
    // The revision is always complete, so only the comment can make a review incomplete.
    const revision = { headSha: headSha ?? 'a'.repeat(40), baseSha: extractReviewedBaseSha(body) ?? 'b'.repeat(40), base: extractReviewedBaseRef(body) ?? 'main' }
    expect(reviewForRevision(body, revision)).toBe(review)
    if (review !== 'incomplete')
      expect(reviewForRevision(body, { ...revision, headSha: 'f'.repeat(40) })).toBe('stale')

    if (!outcome)
      return
    const prNumber = Number(/pulld:overview:pr-(\d+)/.exec(body)![1])
    const mergedAt = '2026-12-22T12:00:00Z'
    const records = await collectGitHubOutcomeRecords({
      repo: 'acme/app',
      now: new Date('2026-12-23T00:00:00Z'),
      github: createGitHubRestHelper({
        token: 'token',
        fetch: async () => Response.json({ data: { repository: { pullRequests: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{
            number: prNumber,
            title: 'feat: change',
            body: '',
            createdAt: mergedAt,
            updatedAt: mergedAt,
            mergedAt,
            headRefOid: headSha,
            comments: { nodes: [{ body, author: { __typename: 'Bot', login: 'github-actions' } }] },
          }],
        } } } }),
      }),
    })
    expect(records).toMatchObject({ _tag: 'Ok', value: { records: [{ prNumber, ...outcome }] } })
  })

  it('still finds the finding behind an old checkbox and an old blocker', () => {
    expect(extractFindingSummaryByFingerprint(readSavedReview('0.24.3/delicate'), '22e882215c10c7f9390166ad57995827dbe606a69d3a852f31b8b0016a23a308')).toMatchObject({
      summary: expect.stringContaining('Failed comment reads leave finished reviews stuck on Reviewing'),
      fix: 'Fall back to the PR comment list and verify the run marker before editing.',
    })
    expect(readReviewResult(readSavedReview('0.26.0/blocked'))?.problems).toMatchObject([{
      summary: 'Warning claims credential leak is fixed after v1.0.0-beta.7',
      severity: 'high',
      confidence: 95,
      path: 'docs/1.guide/guides/generating-static-reports.md',
      line: 33,
    }])
    // The ids match the checkboxes that the old comment shows.
    expect(readReviewResult(readSavedReview('0.24.3/delicate'))?.problems.map(problem => problem.id)).toEqual([
      '22e882215c10c7f9390166ad57995827dbe606a69d3a852f31b8b0016a23a308',
      '16d86e9e3aec829a7b494accd5a02101fcab919362e5a4fd443c831dc1854ad9',
    ])
  })
})
