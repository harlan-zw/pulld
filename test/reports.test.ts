import type { ReviewResult, StoredProblem } from '../src/core/result.ts'
import type { PullRequestFacts, RepositoryFacts } from '../src/reports/report.ts'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { formatResultMarker } from '../src/core/result.ts'
import { buildReport, buildRepositoryReport } from '../src/reports/report.ts'
import { formatDismissedMarker, formatOverviewMarker, formatReviewedShaMarker } from '../src/review-format.ts'

const REPOSITORY = 'acme/app'
const HEAD = 'c'.repeat(40)
const OLDER = 'b'.repeat(40)
const TRUST = { repository: REPOSITORY }
const NOW = '2026-12-25T12:00:00Z'

function problem(letter: string, changes: Partial<StoredProblem> = {}): StoredProblem {
  return {
    id: letter.repeat(64),
    severity: 'high',
    confidence: 92,
    summary: `Problem ${letter}`,
    path: 'src/export.ts',
    line: 12,
    why: 'The caller closes the file first.',
    fix: 'Wait for each row.',
    state: 'open',
    ...changes,
  }
}
const NOTE = { severity: 'medium', confidence: 78 } as const

/** The visible text of a real comment. */
const words = (name: string): string => readFileSync(new URL(`./fixtures/comments/${name}.md`, import.meta.url), 'utf8')

interface Comment { body: string, login?: string, type?: string, association?: string, app?: { slug: string, owner: string }, updatedAt?: string }
function comment({ body, login = 'github-actions[bot]', type = 'Bot', association = 'NONE', app, updatedAt = '2026-12-24T10:00:00Z' }: Comment): Record<string, unknown> {
  return {
    body,
    html_url: 'https://github.com/acme/app/pull/7#issuecomment-1',
    user: { login, type },
    author_association: association,
    performed_via_github_app: app ? { slug: app.slug, owner: { login: app.owner } } : null,
    updated_at: updatedAt,
  }
}

function reviewBody(result: Partial<ReviewResult> = {}, options: { number?: number, sha?: string | undefined, text?: string } = {}): string {
  const { number = 7, text = words('one-problem') } = options
  const sha = 'sha' in options ? options.sha : HEAD
  return [
    formatOverviewMarker(number),
    ...(sha ? [formatReviewedShaMarker(sha)] : []),
    formatResultMarker({ result: 'blocked', value: 61, risk: 'Sensitive', riskReasons: ['secret reason'], problems: [problem('a')], ...result }),
    text,
  ].join('\n')
}

function pull(changes: Partial<PullRequestFacts> = {}): PullRequestFacts {
  return {
    number: 7,
    title: 'feat: export rows',
    body: '',
    state: 'open',
    draft: false,
    headSha: HEAD,
    mergeCommitSha: '',
    createdAt: '2026-12-20T10:00:00Z',
    updatedAt: '2026-12-24T10:00:00Z',
    comments: [comment({ body: reviewBody() })],
    ...changes,
  }
}

function merged(number: number, changes: Partial<PullRequestFacts> = {}, result: Partial<ReviewResult> = {}): PullRequestFacts {
  return pull({
    number,
    title: `feat: change ${number}`,
    state: 'merged',
    mergedAt: `2026-12-${String(10 + number % 14).padStart(2, '0')}T10:00:00Z`,
    mergeCommitSha: number.toString(16).padStart(40, 'd'),
    comments: [comment({ body: reviewBody({ result: 'ready', problems: [], ...result }, { number, text: words('clean') }) })],
    ...changes,
  })
}

const facts = (pulls: PullRequestFacts[], changes: Partial<RepositoryFacts> = {}): RepositoryFacts => ({ repository: REPOSITORY, pulls, complete: true, since: '2026-11-25T12:00:00Z', readAt: NOW, ...changes })
const report = (changes: Partial<PullRequestFacts> = {}, trust: Parameters<typeof buildReport>[1] = TRUST) => buildReport(pull(changes), trust)
const titles = (built: ReturnType<typeof buildReport>, group: string) => built.problems.filter(item => item.group === group).map(item => item.title)

describe('which comments count', () => {
  const fake = reviewBody({ result: 'ready', problems: [] }, { text: words('clean') })

  it('ignores a marker that a stranger pasted', () => {
    const stranger = comment({ body: fake, login: 'mallory', type: 'User', updatedAt: '2026-12-25T10:00:00Z' })
    expect(report({ comments: [stranger] })).toMatchObject({ tone: 'none', problems: [] })
    expect(report({ comments: [comment({ body: reviewBody() }), stranger] }).answer).toBe('Fix 1 problem before you merge.')
    const list = buildRepositoryReport(facts([pull({ comments: [stranger] })]), TRUST)
    expect(list.pulls).toEqual([])
    expect(list.withoutReview).toBe(1)
  })

  it('ignores a dismissal that a stranger pasted', () => {
    const stranger = comment({ body: formatDismissedMarker('a'.repeat(64)), login: 'mallory', type: 'User' })
    expect(titles(report({ comments: [comment({ body: reviewBody() }), stranger] }), 'open')).toEqual(['Problem a'])
  })

  it('trusts an App of the repository owner, and never an App that only has the right name', () => {
    const app = (owner: string, slug = 'review-app') => comment({ body: reviewBody(), login: 'review-app[bot]', app: { slug, owner } })
    expect(report({ comments: [app('Acme')] }).answer).toBe('Fix 1 problem before you merge.')
    expect(report({ comments: [app('mallory')] }).tone).toBe('none')
    expect(report({ comments: [app('acme', 'other-app')] }).tone).toBe('none')
    // A person who writes through the App is still that person.
    expect(report({ comments: [comment({ body: fake, login: 'mallory', type: 'User', app: { slug: 'review-app', owner: 'acme' } })] }).tone).toBe('none')
  })

  it('names an App that it does not trust, so the owner can choose it', () => {
    const pulls = [pull({ comments: [comment({ body: reviewBody(), login: 'review-app[bot]', app: { slug: 'review-app', owner: 'someone' } })] })]
    expect(buildRepositoryReport(facts(pulls), TRUST)).toMatchObject({ pulls: [], withoutReview: 0, otherApps: [{ login: 'review-app[bot]', pulls: 1 }] })
    expect(buildRepositoryReport(facts(pulls), { ...TRUST, botName: 'review-app[bot]' })).toMatchObject({ pulls: [{ number: 7 }], otherApps: [] })
  })

  it('withholds a clear report when only the base commit changed', () => {
    const ready = reviewBody({ result: 'ready', problems: [] }, { text: words('clean') })
      .replace(formatReviewedShaMarker(HEAD), `${formatReviewedShaMarker(HEAD)}\n<!-- pulld:reviewed-base-sha:${OLDER} -->\n<!-- pulld:reviewed-base:main -->`)
    const built = report({ baseSha: 'a'.repeat(40), baseRef: 'main', comments: [comment({ body: ready })] })
    expect(built).toMatchObject({ covers: 'none', tone: 'look', answer: expect.stringContaining('base') })
  })

  it('shows a trusted CLI blocker that disagrees with the App on the same base', () => {
    const withBase = (body: string) => body.replace(formatReviewedShaMarker(HEAD), `${formatReviewedShaMarker(HEAD)}\n<!-- pulld:reviewed-base-sha:${OLDER} -->\n<!-- pulld:reviewed-base:main -->`)
    const ready = withBase(reviewBody({ result: 'ready', problems: [] }, { text: words('clean') }))
    const cli = withBase(reviewBody()).replace(formatOverviewMarker(7), '<!-- pulld:cli-review:pr-7 -->')
    const comments = [comment({ body: ready }), comment({ body: cli, login: 'ana', type: 'User', association: 'OWNER', updatedAt: NOW })]
    const built = report({ baseSha: OLDER, baseRef: 'main', comments })
    expect(built.tone).toBe('problems')
    expect(titles(built, 'open')).toEqual(['Problem a'])
  })

  it('reads the comment of a person who can push, as pulldemon review --post writes it', () => {
    const body = reviewBody().replace(formatOverviewMarker(7), '<!-- pulld:cli-review:pr-7 -->')
    expect(report({ comments: [comment({ body, login: 'ana', type: 'User', association: 'OWNER' })] }).answer).toBe('Fix 1 problem before you merge.')
    expect(report({ comments: [comment({ body, login: 'mallory', type: 'User', association: 'CONTRIBUTOR' })] }).tone).toBe('none')
  })

  it('ignores the comment of another pull request, and a marker below the first lines', () => {
    expect(report({ comments: [comment({ body: reviewBody({}, { number: 8 }) })] }).tone).toBe('none')
    expect(report({ comments: [comment({ body: `Look at this:\n${reviewBody()}` })] }).tone).toBe('none')
  })
})

describe('the report of one pull request', () => {
  it('gives the answer, the problem and its place, and no private score', () => {
    const built = report()
    expect(built).toMatchObject({
      answer: 'Fix 1 problem before you merge.',
      tone: 'problems',
      covers: 'newest',
      problems: [{
        group: 'open',
        kind: 'Fix before you merge',
        title: 'Problem a',
        why: 'The caller closes the file first.',
        fix: 'Wait for each row.',
        place: { text: 'src/export.ts:12', url: `https://github.com/acme/app/blob/${HEAD}/src/export.ts#L12` },
      }],
    })
    expect(JSON.stringify(built)).not.toMatch(/"(?:value|confidence|risk|riskReasons|severity)"|Sensitive|secret reason/)
  })

  it('sorts each problem into open, not checked, fixed or rejected', () => {
    const built = report({ comments: [
      comment({ body: reviewBody({ problems: [
        problem('a'),
        problem('b', NOTE),
        problem('c', { state: 'not checked' }),
        problem('d', { state: 'not raised' }),
        problem('e', { state: 'fixed', commit: HEAD, proofLine: 40 }),
        problem('f'),
      ] }) }),
      comment({ body: formatDismissedMarker('f'.repeat(64)) }),
      comment({ body: formatDismissedMarker('0'.repeat(64)) }),
    ] })
    expect(titles(built, 'open')).toEqual(['Problem a', 'Problem b'])
    expect(titles(built, 'not checked')).toEqual(['Problem c', 'Problem d'])
    expect(titles(built, 'fixed')).toEqual(['Problem e'])
    // The comment does not keep the words of a problem that a person rejected before the last review.
    expect(titles(built, 'rejected')).toEqual(['Problem f', 'A problem that the comment no longer describes'])
    expect(built.problems.find(item => item.title === 'Problem e')).toMatchObject({
      commit: { text: 'ccccccc', url: `https://github.com/acme/app/commit/${HEAD}` },
      place: { text: 'src/export.ts:40' },
    })
    // The line of an older commit can be another line now.
    expect(built.problems.find(item => item.title === 'Problem c')!.place!.url).toBe(`https://github.com/acme/app/blob/${HEAD}/src/export.ts`)
  })

  it('says when the newest commit was not reviewed', () => {
    expect(report({ comments: [comment({ body: reviewBody({}, { sha: OLDER }) })] })).toMatchObject({ covers: 'older', reviewed: { text: 'bbbbbbb' }, newest: { text: 'ccccccc' } })
    expect(report({ comments: [comment({ body: reviewBody({ result: 'delicate', partial: true, problems: [] }, { sha: undefined, text: words('partial') }) })] }).covers).toBe('part')
    expect(report({ comments: [comment({ body: reviewBody({ result: 'error', problems: [] }, { sha: undefined, text: words('failed') }) })] })).toMatchObject({ covers: 'none', tone: 'none' })
  })

  it('keeps the problems of the last review while a new one runs', () => {
    const body = reviewBody({ result: 'reviewing', problems: [], previous: { result: 'blocked', problems: [problem('a')] } }, { sha: OLDER, text: words('reviewing') })
    const built = report({ comments: [comment({ body })] })
    expect(built).toMatchObject({ answer: 'Reviewing now.', covers: 'older' })
    expect(titles(built, 'open')).toEqual(['Problem a'])
  })

  it('uses the newest of our comments, and prefers one about the newest commit', () => {
    const old = comment({ body: reviewBody({}, { sha: OLDER }), updatedAt: '2026-12-25T10:00:00Z' })
    const current = comment({ body: reviewBody({ result: 'ready', problems: [] }, { text: words('clean') }), updatedAt: '2026-12-24T09:00:00Z' })
    expect(report({ comments: [old, current] }).answer).toBe('No problems found.')
  })

  it('keeps verified fixes in a report while another comment shows a retry', () => {
    const completed = reviewBody({ result: 'ready', problems: [problem('a', { state: 'fixed', commit: HEAD, proofLine: 40 })] }, { text: words('clean') })
    const retry = reviewBody({ result: 'reviewing', problems: [] }, { text: words('reviewing') })
    const built = report({ comments: [comment({ body: completed }), comment({ body: retry, updatedAt: NOW })] })
    expect(titles(built, 'fixed')).toEqual(['Problem a'])
  })

  it('shows both blockers during a retry that remembers another problem', () => {
    const retry = reviewBody({ result: 'reviewing', problems: [], previous: { result: 'blocked', problems: [problem('b')] } }, { text: words('reviewing') })
    const built = report({ comments: [comment({ body: reviewBody() }), comment({ body: retry, updatedAt: NOW })] })
    expect(titles(built, 'open').sort()).toEqual(['Problem a', 'Problem b'])
  })

  it('shows the open finding when a later partial attempt writes a separate comment', () => {
    const partial = comment({ body: reviewBody({ result: 'delicate', partial: true, problems: [] }, { sha: undefined, text: words('partial') }), updatedAt: NOW })
    const built = report({ comments: [partial, comment({ body: reviewBody() })] })
    expect(titles(built, 'open')).toEqual(['Problem a'])
    expect(built.covers).toBe('part')
  })

  it('shows what was read, what was left out and the log, as plain text', () => {
    expect(report({ comments: [comment({ body: reviewBody({ result: 'delicate', partial: true, problems: [] }, { sha: undefined, text: words('partial') }) })] }).read)
      .toEqual([expect.stringMatching(/^Reviewed cd83b57, but only a part of it\. .+ Not read: pnpm-lock\.yaml, dist\/action\.mjs and 2 more\.$/)])
    const log = '[logs](https://github.com/acme/app/actions/runs/123)'
    expect(report({ comments: [comment({ body: `${reviewBody()}\n${log}` })] }).runUrl).toBe('https://github.com/acme/app/actions/runs/123')
    expect(report({ comments: [comment({ body: `${reviewBody()}\n[logs](https://github.com/mallory/x/actions/runs/123)` })] }).runUrl).toBeUndefined()
  })

  it('ends a reason that the comment cut in the middle at a whole sentence', () => {
    const why = `${'The first part is whole. '.repeat(9)}The rest goes on and`
    expect(report({ comments: [comment({ body: reviewBody({ problems: [problem('a', { why: why.slice(0, 239) })] }) })] }).problems[0]!.why).toMatch(/is whole\.$/)
  })

  it('lists the fixed problems of other reviewers, and only links to GitHub', () => {
    const other = { author: 'review-bot', path: 'src/a.ts', line: 3, problem: 'A write can fail', state: 'gone', commit: HEAD } as const
    const body = reviewBody({ followed: [
      { ...other, id: '1', url: 'https://github.com/acme/app/pull/7#discussion_r1' },
      { ...other, id: '2', url: 'https://evil.example/pull/7' },
    ] })
    expect(report({ comments: [comment({ body })] }).others).toEqual([
      { title: 'A write can fail', author: 'review-bot', url: 'https://github.com/acme/app/pull/7#discussion_r1', commit: expect.objectContaining({ text: 'ccccccc' }) },
      { title: 'A write can fail', author: 'review-bot', commit: expect.objectContaining({ text: 'ccccccc' }) },
    ])
  })

  it('reads a comment of an older release in plain words, and says what it does not hold', () => {
    const older = (first: string) => report({ comments: [comment({ body: `${formatOverviewMarker(7)}\n${formatReviewedShaMarker(HEAD)}\n${first}` })] })
    expect(older('🟢 **Ready** · V61')).toMatchObject({ answer: 'No problems found.', tone: 'clear', covers: 'newest', gaps: [expect.stringContaining('older release')] })
    expect(older('🟠 **Blocked** · 2 issues to fix before merge · V40').answer).toBe('Fix 2 problems before you merge.')
    expect(older('⚪ **Delicate** · sensitive path · V52')).toMatchObject({ answer: 'Please read this change yourself. No problems found.', tone: 'look' })
    expect(older('⚪ **Deferred** · Lane "review" is paused on this daemon.')).toMatchObject({ answer: 'Not reviewed.', tone: 'none' })
  })

  it('says when the comment could not hold everything', () => {
    expect(report({ comments: [comment({ body: reviewBody({ omitted: 3 }) })] }).gaps).toEqual([expect.stringContaining('3 more')])
    // The comment lists small notes that it does not store.
    expect(report({ comments: [comment({ body: reviewBody({ result: 'ready', problems: [] }, { text: words('notes-only') }) })] }).gaps).toEqual([expect.stringContaining('4 small notes')])
  })
})

describe('the list of pull requests', () => {
  it('shows open and merged ones with the answer and what is open', () => {
    const list = buildRepositoryReport(facts([
      pull({ comments: [comment({ body: reviewBody({ problems: [problem('a'), problem('b', NOTE), problem('c', { state: 'not checked' }), problem('d', { state: 'fixed' }), problem('e', { confidence: 60 }), problem('f', { ...NOTE, state: 'not checked' })] }) })] }),
      merged(8),
      pull({ number: 9, state: 'closed' }),
      pull({ number: 10, comments: [] }),
    ]), TRUST)
    expect(list.pulls).toMatchObject([
      { number: 7, state: 'open', answer: 'Fix 1 problem before you merge.', covers: 'newest', toFix: 1, toCheck: 2, optional: 1, url: 'https://github.com/acme/app/pull/7' },
      { number: 8, state: 'merged', answer: 'No problems found.', toFix: 0, toCheck: 0, optional: 0 },
    ])
    expect(list.withoutReview).toBe(1)
  })

  it('starts with the open pull requests that need a person, and keeps the order of the merged ones', () => {
    const clean = { result: 'ready' as const, problems: [] }
    const open = (number: number, body: string) => pull({ number, comments: [comment({ body })] })
    const list = buildRepositoryReport(facts([
      open(1, `${formatOverviewMarker(1)}\n⚪ **Not reviewed. The review stopped before it finished.**`),
      open(2, reviewBody(clean, { number: 2, text: words('notes-only') })),
      open(3, reviewBody({}, { number: 3 })),
      merged(8),
      open(4, reviewBody(clean, { number: 4, text: words('no-diff') })),
      merged(6),
    ]), TRUST)
    expect(list.pulls.map(({ number }) => number)).toEqual([3, 4, 2, 1, 8, 6])
  })

  it('counts the problems that a comment names only as a number', () => {
    const older = `${formatOverviewMarker(7)}\n${formatReviewedShaMarker(HEAD)}\n🟠 **Blocked** · 2 issues to fix before merge · V40`
    const count = (body: string) => buildRepositoryReport(facts([pull({ comments: [comment({ body })] })]), TRUST).pulls[0]
    expect(count(older)).toMatchObject({ toFix: 2, toCheck: 0 })
    expect(count(reviewBody({ result: 'review', problems: [], lostBlockers: 1 }))).toMatchObject({ toFix: 0, toCheck: 1 })
  })
})

describe('stats', () => {
  const stats = (pulls: PullRequestFacts[], changes: Partial<RepositoryFacts> = {}) => buildRepositoryReport(facts(pulls, changes), TRUST).stats
  const some = [1, 2, 3, 4, 5].map(number => merged(number))
  const part = (stat: ReturnType<typeof stats>['reviewed'], label: string) => stat.parts.find(item => item.label === label)

  it('counts merged pull requests whose last commit was reviewed, with the pull requests behind it', () => {
    const { reviewed, merged: count } = stats([...some, merged(6, { headSha: OLDER }), merged(7, { comments: [] }), pull({ number: 30 })])
    expect(count).toBe(7)
    expect(reviewed).toMatchObject({ count: 5, of: 7 })
    expect(part(reviewed, 'Reviewed')!.pulls.map(item => item.number).toSorted()).toEqual([1, 2, 3, 4, 5])
    expect(part(reviewed, 'Not reviewed')!.pulls).toMatchObject([{ number: 6, note: expect.stringContaining('older commit') }, { number: 7, note: 'No review comment.' }])
  })

  it('leaves out a pull request that merged before the window', () => {
    expect(stats([...some, merged(6, { mergedAt: '2026-11-01T10:00:00Z' })]).merged).toBe(5)
  })

  it('never shows a number for a list that was cut off', () => {
    const cut = stats(some, { complete: false })
    for (const stat of [cut.reviewed, cut.problems, cut.openAtMerge, cut.laterFix]) {
      expect(stat.missing).toMatch(/more .+ than this page reads/)
      expect(stat.count).toBeUndefined()
      expect(stat.parts).toEqual([])
    }
    expect(cut.merged).toBeUndefined()
  })

  it('never shows a number for a small sample, and still lists it', () => {
    const { reviewed, laterFix } = stats(some.slice(0, 4))
    expect(reviewed).toMatchObject({ missing: expect.stringContaining('4 pull requests'), parts: [{ label: 'Reviewed', count: 4 }, { label: 'Not reviewed', count: 0 }] })
    expect(reviewed.count).toBeUndefined()
    expect(laterFix.missing).toBeDefined()
  })

  it('counts what happened to problems, only where the comment stored all of them', () => {
    const problems = [problem('a', { state: 'fixed', commit: HEAD }), problem('b', { state: 'fixed' }), problem('c', NOTE), problem('d', { state: 'not checked' })]
    const older = { body: `${formatOverviewMarker(6)}\n${formatReviewedShaMarker(HEAD)}\n🟢 **Ready** · V61` }
    const { problems: stat } = stats([merged(1, {}, { problems }), ...some.slice(1), merged(6, { comments: [comment(older)] }), merged(9, {}, { omitted: 2 })])
    expect(stat.of).toBe(5)
    expect(stat.parts.map(({ label, count }) => [label, count])).toEqual([['Fixed', 2], ['Rejected', 0], ['Open at the last review', 1], ['Not checked', 1]])
    expect(part(stat, 'Fixed')!.pulls).toMatchObject([{ number: 1, note: '2 problems' }])
    expect(stat.notes.join(' ')).toMatch(/2 other reviews/)
  })

  it('gives no problem count when most comments come from an older release', () => {
    const older = [1, 2, 3, 4, 5].map(number => merged(number, { comments: [comment({ body: `${formatOverviewMarker(number)}\n${formatReviewedShaMarker(HEAD)}\n🟢 **Ready** · V61` })] }))
    expect(stats(older).problems.missing).toMatch(/older release/)
    expect(stats(older).reviewed.count).toBe(5)
  })

  it('counts a merge with an open serious problem, and says where nobody can tell', () => {
    const { openAtMerge } = stats([
      ...some,
      merged(6, {}, { result: 'blocked', problems: [problem('a')] }),
      // An optional note is not serious.
      merged(7, {}, { problems: [problem('b', NOTE)] }),
      // The last push can have fixed it, and nobody looked.
      merged(8, { headSha: OLDER }, { result: 'blocked', problems: [problem('c')] }),
      merged(9, { comments: [comment({ body: `${formatOverviewMarker(9)}\n${formatReviewedShaMarker(HEAD)}\n🟠 **Blocked** · 1 issue to fix before merge · V40` })] }),
      merged(10, {}, { problems: [problem('d', { state: 'not checked' })] }),
      // The reviewer asked for changes in one text, without a list.
      merged(11, {}, { result: 'blocked', problems: [] }),
    ])
    expect(openAtMerge).toMatchObject({ count: 3, of: 9 })
    expect(part(openAtMerge, 'Merged with one')!.pulls.map(item => item.number).toSorted((a, b) => a - b)).toEqual([6, 9, 11])
    expect(part(openAtMerge, 'We cannot tell')!.pulls.map(item => item.number).toSorted((a, b) => a - b)).toEqual([8, 10])
  })

  it('counts merges that a later pull request reverted or fixed', () => {
    const { laterFix } = stats([
      ...some.map(item => ({ ...item, mergedAt: '2026-12-10T10:00:00Z' })),
      merged(6, { mergedAt: '2026-12-12T10:00:00Z', title: 'Revert "feat: change 1"', body: 'Reverts acme/app#1' }),
      merged(7, { mergedAt: '2026-12-12T10:00:00Z', title: 'fix: rows', body: 'Fixes regression from #2' }),
    ])
    // A fix that does not name the earlier change stays unknown.
    expect(laterFix).toMatchObject({ count: 2, of: 7, atLeast: true })
    expect(part(laterFix, 'Reverted')!.pulls).toMatchObject([{ number: 1, note: 'By #6.' }])
    expect(part(laterFix, 'Fixed later')!.pulls).toMatchObject([{ number: 2, note: 'By #7.' }])
  })
})
