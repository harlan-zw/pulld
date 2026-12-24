import type { SafeOutputProposal } from '../src/protocol.ts'
import { describe, expect, it } from 'vitest'
import { renderReview, reviewHeadline, reviewOutcome } from '../src/core/render.ts'
import { buildReviewReport } from '../src/core/report.ts'
import { settleProblems } from '../src/core/settle.ts'
import { findingFingerprint } from '../src/review-format.ts'

type Review = Extract<SafeOutputProposal, { type: 'post_review' }>
const review: Review = { type: 'post_review', prNumber: 1, event: 'COMMENT', body: 'The export now runs in the background.', comments: [], findings: [], visionFit: 'Aligned', scopeFit: 'Focused', value: 60 }
const problem = { summary: 'The token reaches the log', proof: 'login() passes it on.', severity: 'high' as const, confidence: 95, path: 'src/export.ts', line: 11 }
const diffText = [
  'diff --git a/src/export.ts b/src/export.ts',
  '--- a/src/export.ts',
  '+++ b/src/export.ts',
  '@@ -10,1 +10,2 @@',
  ' start()',
  '+log(token)',
  'diff --git a/logo.png b/logo.png',
  'index 1..2',
  'Binary files a/logo.png and b/logo.png differ',
  '',
].join('\n')
const base = { review, open: [], closed: [], files: 2, diffText }

describe('the report of a finished review', () => {
  it('sorts findings by what a person has to do', () => {
    const report = buildReviewReport({ ...base, open: [
      { ...problem, id: '1' },
      { ...problem, id: '2', summary: 'It may loop', confidence: 65 },
      { ...problem, id: '3', summary: 'No test', severity: 'medium', confidence: 80 },
      { ...problem, id: '4', summary: 'A typo', severity: 'low' },
      { ...problem, id: '5', summary: 'A guess', severity: 'medium', confidence: 20 },
      { ...problem, id: '6', summary: 'Anyone can delete all data', severity: 'critical', confidence: 55 },
    ] })
    expect(report.problems.map(finding => finding.summary)).toEqual([problem.summary])
    expect(report.possible.map(finding => finding.summary)).toEqual(['It may loop', 'Anyone can delete all data'])
    expect(report.notes.map(finding => finding.summary)).toEqual(['No test', 'A typo', 'A guess'])
    expect(report.problems[0]!.quote).toBe('log(token)')
  })

  it('asks a person to check an older bug, but only when the reviewer rates bugs and remarks apart', () => {
    const older = { ...problem, id: '1', severity: 'medium' as const, confidence: 60, scope: 'existing' as const }
    const remark = { ...problem, id: '2', severity: 'medium' as const, confidence: 60 }
    expect(buildReviewReport({ ...base, open: [older, remark], ownReview: true })).toMatchObject({ possible: [{ id: '1' }], notes: [{ id: '2' }] })
    expect(buildReviewReport({ ...base, open: [older, remark] })).toMatchObject({ possible: [], notes: [{ id: '1' }, { id: '2' }] })
  })

  it.each([
    'The new query is open to SQL injection in a.ts line 3. Fix it before you merge.',
    'I could not open a.ts, so I did not review it.',
    'Two problems need a fix before merge.',
    'No problems found, but I could not read src/big.ts.',
  ])('never says "No problems found." over words that say otherwise: %s', (body) => {
    const report = buildReviewReport({ ...base, diffText: '', review: { ...review, body } })
    const text = renderReview(report, '')
    expect(report.change).toBeUndefined()
    expect(reviewOutcome(report)).toBe('look')
    expect(text).toContain('🟡 **Please read what the reviewer wrote. It listed no problem.**')
    expect(text).toContain(`**The reviewer wrote:** ${body}`)
  })

  it.each([
    'No security defects found. Before merging, confirm c3e6139e is the upstream v4.0.2 tag commit and not a commit from a fork.',
    'No security defect in the diff; confirm 536ab0cf is a tagged v4 commit in github/codeql-action itself, not a fork, before merging.',
  ])('asks for one check when the reviewer found nothing and only asks for that: %s', (body) => {
    const text = renderReview(buildReviewReport({ ...base, diffText: '', review: { ...review, body } }), '')
    expect(text).toContain('🟡 **Please check one thing yourself. The reviewer listed no problem.**')
    expect(text).toContain(`**The reviewer wrote:** ${body}`)
  })

  it.each([
    'No problems found. Check the new endpoint, it skips the auth guard.',
    'No security defects found. Confirm the token is redacted, it is written to logs in a.ts.',
    'No problems found. Check the new endpoint that skips the auth guard.',
  ])('never claims a clean result in the first line when a request can hide a fault: %s', (body) => {
    const report = buildReviewReport({ ...base, diffText: '', review: { ...review, body } })
    expect(reviewOutcome(report)).toBe('look')
    expect(reviewHeadline(report)).not.toContain('No problems found')
    expect(renderReview(report, '')).toContain(`**The reviewer wrote:** ${body}`)
  })

  it.each([
    'No defects found. Confirm that the key is rotated, because it leaks in a.ts.',
    'No problems found. Check src/big.ts yourself, I could not read it.',
    'No problems found. The retry loop never ends. Check it before merging.',
    'No problems found. Confirm the tag. The new query is open to SQL injection.',
    'No problems found, but confirm that the token is not logged.',
  ])('keeps the careful first line when a request also reports something: %s', (body) => {
    const text = renderReview(buildReviewReport({ ...base, diffText: '', review: { ...review, body } }), '')
    expect(text).toContain('🟡 **Please read what the reviewer wrote. It listed no problem.**')
    expect(text).toContain(`**The reviewer wrote:** ${body}`)
  })

  it('keeps such words beside a problem too, and drops a result that the first line says already', () => {
    const open = [{ ...problem, id: '1' }]
    expect(buildReviewReport({ ...base, open, review: { ...review, body: 'I could not open a.ts.' } }).words).toBe('I could not open a.ts.')
    expect(buildReviewReport({ ...base, open, review: { ...review, body: 'Two problems need a fix before merge.' } }).words).toBeUndefined()
  })

  it.each([
    ['a program beside code', ['a.ts', 'tool.exe'], 'look', 'Please check `tool.exe` yourself. No problems found in the rest.'],
    ['a picture beside code', ['a.ts', 'logo.png'], 'clear', 'No problems found.'],
    ['nothing but a picture', ['logo.png'], 'look', 'Please check `logo.png` yourself. There was no text to read.'],
    ['nothing but two programs', ['a.bin', 'b.bin'], 'look', 'Please check 2 files yourself. There was no text to read.'],
  ])('asks a person to look at %s', (_, paths, outcome, headline) => {
    const text = paths.map(path => `diff --git a/${path} b/${path}\n${path.endsWith('.ts') ? `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b` : `Binary files a/${path} and b/${path} differ`}\n`).join('')
    const report = buildReviewReport({ ...base, files: paths.length, diffText: text })
    expect([reviewOutcome(report), reviewHeadline(report)]).toEqual([outcome, headline])
  })

  it('names the file that no reviewer can read as text', () => {
    expect(buildReviewReport(base)).toMatchObject({ unreadable: ['logo.png'], files: 2 })
  })

  it.each([
    ['The export now runs in the background.', 'The export now runs in the background.'],
    ['', undefined],
    ['No blocking issues found.', undefined],
    ['LGTM, clean change with no findings.', undefined],
    ['Two problems need a fix before merge.', undefined],
    ['Fixes a problem with large exports.', 'Fixes a problem with large exports.'],
    ['The issue form asks for a version.', 'The issue form asks for a version.'],
    ['No login is needed to export any more.', 'No login is needed to export any more.'],
  ])('uses "%s" as the change only when it describes the change', (body, change) => {
    expect(buildReviewReport({ ...base, review: { ...review, body } }).change).toBe(change)
  })

  it.each([
    [{ visionFit: 'Misaligned' }, 'It may not fit what this project is for.'],
    [{ scopeFit: 'WrongPremise' }, 'It may solve the wrong problem.'],
    [{ value: 0 }, 'The reviewer saw no clear use for it.'],
    [{ event: 'REQUEST_CHANGES' }, 'The reviewer asked for changes and named no problem.'],
  ] as const)('asks a person to decide on %o', (extra, doubt) => {
    const report = buildReviewReport({ ...base, review: { ...review, ...extra } })
    expect(report.doubt).toBe(doubt)
    expect(reviewOutcome(report)).toBe('look')
  })

  it.each([
    ['The export now runs in the background', 'feat(export): run the export in the background'],
    ['Runs exports in the background.', 'Run exports in the background'],
    ['This change adds a retry to the upload.', 'feat: add retry to upload'],
  ])('drops "%s" when it only repeats the title', (body, title) => {
    expect(buildReviewReport({ ...base, review: { ...review, body }, title }).change).toBeUndefined()
  })

  it('keeps the old description when it read only new lines', () => {
    const newLines = { since: 'a'.repeat(40), fullAt: 'b'.repeat(40) }
    const small = { ...base, newLines, review: { ...review, body: 'Renames one helper.' } }
    expect(buildReviewReport({ ...small, about: 'The export runs in the background.' }).change).toBe('The export runs in the background.')
    expect(buildReviewReport(small).change).toBeUndefined()
  })

  it('keeps a change line that says more than the title', () => {
    const body = 'Exports no longer block the page. A failed export keeps the old file.'
    expect(buildReviewReport({ ...base, review: { ...review, body }, title: 'feat(export): run the export in the background' }).change).toBe(body)
    expect(buildReviewReport({ ...base, title: '' }).change).toBe(review.body)
  })

  it('marks an old problem that the reviewer could not judge', () => {
    const id = findingFingerprint(problem)
    const { open, closed } = settleProblems({ before: [{ id, ...problem, state: 'open' }], raised: [], checks: [{ id, answer: 'cannot tell' }] })
    expect(buildReviewReport({ ...base, open, closed }).problems).toMatchObject([{ unconfirmed: true }])
    const again = settleProblems({ before: [{ id, ...problem, state: 'open' }], raised: [problem], checks: [] })
    expect(buildReviewReport({ ...base, ...again }).problems[0]!.unconfirmed).toBeUndefined()
  })
})
