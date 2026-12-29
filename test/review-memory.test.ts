import type { ReportedChecks, ReviewReport } from '../src/core/render.ts'
import { describe, expect, it } from 'vitest'
import { describeCoverage, renderReview } from '../src/core/render.ts'
import { formatResultMarker, readResultMarker, rememberChecks } from '../src/core/result.ts'
import { stopWaiting, updateChecks } from '../src/core/update-checks.ts'
import { lintReviewText } from './fixtures/comment-lint.ts'

const headSha = 'c'.repeat(40)
const failed: ReportedChecks = { state: 'failed', name: 'CI / test', url: 'https://github.com/acme/app/runs/2' }
const report: ReviewReport = { repository: 'acme/app', headSha, problems: [], possible: [], notes: [], files: 3, checks: { state: 'running' }, change: 'The export runs in the background.' }
const crash = { summary: 'It crashes', proof: 'No guard.', severity: 'high' as const, confidence: 95 }
const note = { ...crash, summary: 'The helper has no test', severity: 'medium' as const, confidence: 80 }
const fixed = { id: 'a'.repeat(64), severity: 'high' as const, confidence: 90, summary: 'It crashed', state: 'fixed' as const, commit: headSha }

/** Our comment, as the review wrote it with these checks. */
function comment(extra: { [Key in keyof ReviewReport]?: ReviewReport[Key] | undefined } = {}): string {
  const full = { ...report, ...extra } as ReviewReport
  return `<!-- pulld:cli-review:pr-7 -->\n${formatResultMarker({ result: 'review', problems: [], ...rememberChecks(full.checks?.state) })}\n${renderReview(full, '<sub>Automated review</sub>', { labelFirst: true })}`
}

/** The exact text, and the hidden result without its key order. */
function parts(body: string | undefined) {
  const lines = (body ?? '').split('\n')
  return { result: readResultMarker(body ?? ''), text: [lines[0], ...lines.slice(2)].join('\n') }
}

describe('the checks after a review', () => {
  it.each([
    ['nothing found', {}],
    ['smaller problems', { notes: [note, note] }],
    ['an optional note', { notes: [{ ...note, severity: 'low' as const }] }],
    ['only an older note', { notes: [{ ...note, scope: 'existing' as const }] }],
    ['smaller ones that Claude left out', { leftOutSmaller: true }],
    ['a fixed problem', { earlier: [fixed] }],
    ['a fixed problem and a note', { earlier: [fixed], notes: [note] }],
    ['a problem to fix', { problems: [crash] }],
    ['a file to read', { read: { path: 'ci.yml', line: 2, reason: 'It publishes from CI.' } }],
    ['a partial review', { partial: { reason: 'It was too large to read in full' } }],
  ])('writes what a review would have written: %s', (_, extra) => {
    for (const checks of [{ state: 'passed' } as const, failed]) {
      expect(parts(updateChecks(comment(extra), checks))).toEqual(parts(comment({ ...extra, checks })))
      expect(lintReviewText(updateChecks(comment(extra), checks)!.split('\n').slice(4).join('\n'), 'comment')).toEqual([])
    }
  })

  it.each([
    ['nothing found', {}, '🟡 **No problems found. Look at your checks before you merge.**'],
    ['a fixed problem', { earlier: [fixed] }, '🟡 **No problems left. Look at your checks before you merge.**'],
    ['a problem to fix', { problems: [crash] }, '🔴 **Fix 1 problem before you merge.**'],
  ])('says what stays true when nobody can wait longer, and still takes the result later: %s', (_, extra, headline) => {
    const left = stopWaiting(comment(extra))!
    expect(left).toContain(headline)
    expect(left).toContain('Your checks had not finished when this review ended.')
    expect(left).not.toContain('still running')
    expect(lintReviewText(left.split('\n').slice(4).join('\n'), 'comment')).toEqual([])
    expect(stopWaiting(left)).toBeUndefined()
    for (const checks of [{ state: 'passed' } as const, failed])
      expect(parts(updateChecks(left, checks))).toEqual(parts(comment({ ...extra, checks })))
  })

  it('takes the good result when a failed check runs again, also beside another reason', () => {
    const now = { checks: { state: 'passed' } } as const
    for (const extra of [{}, { problems: [crash] }, { notes: [note] }, { caution: 'It comes from a fork, so a maintainer must look.' }]) {
      const red = comment({ ...extra, checks: failed })
      expect(updateChecks(red, { state: 'passed' })).toBe(updateChecks(comment({ ...extra, checks: { state: 'running' } }), { state: 'passed' }))
      expect(parts(updateChecks(red, { state: 'passed' }))).toEqual(parts(comment({ ...extra, ...now })))
      // Another check can fail in the next run, and the same one can fail again.
      const other = { state: 'failed', name: 'CI / lint', url: 'https://github.com/acme/app/runs/3' } as const
      expect(updateChecks(red, other)).toBe(comment({ ...extra, checks: other }))
      expect(updateChecks(red, failed)).toBeUndefined()
    }
  })

  it('takes the first result of a repository whose checks had not started, or could not be read', () => {
    for (const state of ['none', 'unread'] as const) {
      for (const checks of [{ state: 'passed' }, { state: 'skipped' }, failed] as const)
        expect(parts(updateChecks(comment({ checks: { state } }), checks))).toEqual(parts(comment({ checks })))
      expect(stopWaiting(comment({ checks: { state } }))).toBeUndefined()
    }
  })

  it('never turns the stored result into ready', () => {
    expect(readResultMarker(updateChecks(comment(), { state: 'passed' })!)).toMatchObject({ result: 'review', checks: 'passed' })
  })

  it.each([
    ['the checks still run', comment(), { state: 'running' }],
    ['it already names a result', comment({ checks: { state: 'passed' } }), failed],
    ['the repository had no checks', comment({ checks: undefined }), { state: 'passed' }],
    ['a person wrote it', 'Checks are still running.', { state: 'passed' }],
    ['a person changed our words', comment().replaceAll('still running', 'slow'), { state: 'passed' }],
  ] as const)('changes nothing when %s', (_, body, checks) => {
    expect(updateChecks(body, checks)).toBeUndefined()
  })

  it('leaves the words of a finding alone', () => {
    const problems = [{ ...crash, summary: 'The page says "Checks are still running." for ever' }]
    const updated = updateChecks(comment({ problems }), { state: 'passed' })!
    expect(parts(updated)).toEqual(parts(comment({ problems, checks: { state: 'passed' } })))
    expect(updated).toContain('The page says "Checks are still running." for ever')
  })
})

describe('what a comment remembers', () => {
  const memory = { about: 'The export runs in the background.', full: { commit: headSha, since: 2 }, settings: 'f'.repeat(64) }

  it('keeps the description, the last full review and the settings', () => {
    expect(readResultMarker(`${formatResultMarker({ result: 'review', problems: [], ...memory })}\ntext`)).toMatchObject(memory)
  })

  it.each([
    { about: 7 },
    { full: { commit: 'abc', since: 1 } },
    { full: { commit: headSha, since: -1 } },
    { settings: 'not a hash' },
  ])('drops a damaged value: %j', (damaged) => {
    expect(Object.keys(readResultMarker(`${formatResultMarker({ result: 'review', problems: [], ...damaged } as never)}\ntext`)!)).toEqual(['result', 'problems'])
  })

  it('says which lines it read, and where the rest was read', () => {
    const newLines = { since: 'a'.repeat(40), fullAt: 'b'.repeat(40) }
    const text = renderReview({ ...report, newLines, checks: { state: 'passed' } }, '')
    expect(text).toContain(`Reviewed the new lines from [\`aaaaaaa\`](https://github.com/acme/app/commit/${newLines.since}) to [\`ccccccc\`]`)
    expect(text).toContain(`The rest was reviewed at [\`bbbbbbb\`](https://github.com/acme/app/commit/${newLines.fullAt}). Checks passed.`)
    expect(text).not.toContain('all 3 changed files')
    expect(describeCoverage({ ...report, newLines, partial: { reason: 'Too large' } }, 'x')).toContain('Reviewed x, but only a part of it.')
  })
})
