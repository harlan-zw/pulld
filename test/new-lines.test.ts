import type { ReviewResult, StoredProblem } from '../src/core/result.ts'
import type { FourAxisClassification } from '../src/types.ts'
import type { Changes } from './fixtures/history.ts'
import type { Scenario } from './fixtures/pull-request.ts'
import { describe, expect, it } from 'vitest'
import { settleProblems } from '../src/core/settle.ts'
import { findCoveredReview } from '../src/new-lines.ts'
import { readReviewResult } from '../src/review-format.ts'
import { createHistory } from './fixtures/history.ts'
import { finding, reviewed, reviewPullRequest } from './fixtures/pull-request.ts'

const ENFORCE = 'preset: balanced\nclassifierMode: enforce\n'
const lines = (name: string, count = 40, extra: Record<number, string> = {}) => `${Array.from({ length: count }, (_, i) => extra[i + 1] ?? `export const ${name}${i + 1} = ${i + 1}`).join('\n')}\n`
const start: Changes = { 'src/a.ts': lines('a', 4), 'src/b.ts': lines('b', 4), 'src/shared.ts': lines('shared'), 'COPY.md': 'Say it short.\n', '.pulld.yaml': ENFORCE }
function classification(level: FourAxisClassification['risk']['level'] = 'low', more: Partial<FourAxisClassification> = {}): FourAxisClassification {
  return {
    risk: { level, reason: 'It changes one thing.' },
    architecture: { status: 'preserved', reason: 'The same API.' },
    decisions: { needsHuman: false, hasUnverifiedAssumptions: false },
    ...more,
  }
}
const clean = (more: Parameters<typeof reviewed>[1] = {}) => reviewed([], { classification: classification(), ...more })
const read = (patch = '') => [...patch.matchAll(/^diff --git a\/.+? b\/(.+)$/gm)].map(([, path]) => path!).sort()

/** One pull request into `main`. Each review sees the comment that the last one left. */
function pullRequest(own: Changes = {}, settings = ENFORCE) {
  const history = createHistory({ ...start, '.pulld.yaml': settings })
  history.on('change')
  history.commit({ 'src/a.ts': lines('a'), 'src/b.ts': lines('b'), ...own })
  let last: { comment: string, commit: string, blocks: boolean, labels: string[] } | undefined
  const review = async (answer: Scenario['jobs'][number] | Scenario['jobs'] = clean(), more: Partial<Scenario> & { baseBranch?: string } = {}) => {
    const { baseBranch = 'main', ...scenario } = more
    const headSha = history.git('rev-parse', 'change')
    history.git('checkout', '--quiet', 'change')
    const seen = await reviewPullRequest({
      history: { ...history, baseBranch, baseSha: history.git('rev-parse', baseBranch), headSha, defaultSha: history.git('rev-parse', 'main') },
      ...(last ? { earlier: { commit: last.commit, blocks: last.blocks }, edit: () => last!.comment, label: last.labels[0] } : {}),
      claim: { asksEarlier: true },
      jobs: Array.isArray(answer) && Array.isArray(answer[0]) ? answer as Scenario['jobs'] : [answer as Scenario['jobs'][number]],
      ...scenario,
    } as Scenario)
    last = { comment: seen.comment, commit: headSha, blocks: seen.labels.includes('pulld:blocked'), labels: seen.labels }
    return { ...seen, sent: seen.sent[0], sentToSecurity: seen.sent[1], headSha, short: headSha.slice(0, 7) }
  }
  /** Commits on `main` and merges it. */
  const mergeMain = (changes: Changes, byHand?: Changes) => {
    history.git('checkout', '--quiet', 'main')
    history.commit(changes)
    history.git('checkout', '--quiet', 'change')
    return history.merge('main', byHand)
  }
  return { ...history, review, mergeMain }
}

describe('a review after a small push', () => {
  it('gets the new lines, the whole patch beside them, and names both commits', async () => {
    const pr = pullRequest()
    const first = await pr.review()
    expect(first.sent).not.toHaveProperty('newLines')
    pr.commit({ 'src/a.ts': lines('a', 40, { 20: 'export const changed = 20' }) })
    const second = await pr.review()
    expect(read(second.sent?.newLines)).toEqual(['src/a.ts'])
    expect(second.sent?.newLines).toContain('+export const changed = 20')
    expect(second.sent?.newLines).not.toContain('export const a40')
    expect(read(second.sent?.patch)).toEqual(['src/a.ts', 'src/b.ts'])
    expect(second.sent?.context).toMatchObject({ incrementalReview: { sinceHeadSha: first.headSha }, lastReview: { result: 'ready' } })
    expect(second.job?.metadata).toMatchObject({ incremental: true })
    expect(second.job?.prompt).toContain(`up to commit ${first.headSha}`)
    expect(second.comment).toMatch(new RegExp(`Reviewed the new lines from \\[\`${first.short}\`\\]\\S+ to \\[\`${second.short}\`\\]\\S+\\. The rest was reviewed at \\[\`${first.short}\`\\]`))
    expect(second.comment).toContain(`<!-- pulld:reviewed-sha:${second.headSha} -->`)
    expect(second).toMatchObject({ check: 'success', jobFails: false, labels: ['pulld:ready'] })
  })

  it('says so in a large change too, which is never Ready', async () => {
    const pr = pullRequest({ 'src/one.ts': lines('one', 5_000) })
    const first = await pr.review()
    pr.commit({ 'src/a.ts': lines('a', 41) })
    const second = await pr.review()
    expect(read(second.sent?.newLines)).toEqual(['src/a.ts'])
    expect(second.comment).toMatch(new RegExp(`Reviewed the new lines from \\[\`${first.short}\`\\]\\S+ to \\[\`${second.short}\`\\]\\S+\\. The rest was reviewed at \\[\`${first.short}\`\\]\\S+\\. We could not confirm that all of it was read\\.`))
    expect(second.labels).toEqual(['pulld:needs-review'])
  })

  it('compares with the last commit that somebody reviewed', async () => {
    const pr = pullRequest()
    const first = await pr.review()
    pr.commit({ 'src/a.ts': lines('a', 41) })
    expect((await pr.review('paused')).started).toBe(1)
    pr.commit({ 'src/a.ts': lines('a', 42) })
    const third = await pr.review()
    expect(third.sent?.newLines).toContain('+export const a41')
    expect(third.sent?.newLines).toContain('+export const a42')
    expect(third.sent?.context).toMatchObject({ incrementalReview: { sinceHeadSha: first.headSha } })
  })

  it('reads the whole change again after four small reviews', async () => {
    const pr = pullRequest()
    const first = await pr.review()
    for (let push = 1; push <= 4; push++) {
      pr.commit({ 'src/a.ts': lines('a', 40 + push) })
      const seen = await pr.review()
      expect(seen.sent).toHaveProperty('newLines')
      expect(seen.comment).toContain(`The rest was reviewed at [\`${first.short}\`]`)
    }
    pr.commit({ 'src/a.ts': lines('a', 45) })
    expect((await pr.review()).sent).not.toHaveProperty('newLines')
    pr.commit({ 'src/a.ts': lines('a', 46) })
    expect((await pr.review()).sent).toHaveProperty('newLines')
  })

  it.each<[string, (pr: ReturnType<typeof pullRequest>) => unknown, string[]]>([
    ['lines that moved', pr => pr.commit({ 'src/a.ts': `${lines('a').split('\n').slice(4, 40).join('\n')}\n${lines('a', 4)}` }), ['src/a.ts']],
    ['a file that the change touches for the first time', pr => pr.commit({ 'src/new.ts': lines('added', 3) }), ['src/new.ts']],
    ['a file that the change no longer touches', pr => pr.commit({ 'src/b.ts': start['src/b.ts']! }), ['src/b.ts']],
    ['a new mode', (pr) => {
      pr.git('update-index', '--chmod=+x', 'src/a.ts')
      pr.git('commit', '--quiet', '-m', 'mode')
      pr.git('checkout', '--quiet', '--', '.')
    }, ['src/a.ts']],
  ])('gets %s', async (_, push, files) => {
    const pr = pullRequest({ 'src/shared.ts': lines('shared', 80), 'src/big.ts': lines('big', 90) })
    await pr.review()
    push(pr)
    expect(read((await pr.review()).sent?.newLines)).toEqual(files)
  })

  it('names a generated file that does not fit, and does not send it', async () => {
    const pr = pullRequest({ 'docs/openapi.json': `"${'x'.repeat(530_000)}"\n` })
    await pr.review()
    pr.commit({ 'docs/openapi.json': `"${'y'.repeat(530_000)}"\n`, 'src/a.ts': lines('a', 41) })
    const seen = await pr.review()
    expect(read(seen.sent?.newLines)).toEqual(['src/a.ts'])
    expect(seen.comment).toContain('Not read: `docs/openapi.json`.')
    expect(seen.labels).toEqual(['pulld:needs-review'])
  })

  it('keeps the "This change" summary line from the full review across small reviews', async () => {
    const pr = pullRequest()
    const first = await pr.review(clean({ body: 'Adds rate limiting to the relay.' }))
    expect(first.comment).toContain('**This change:** Adds rate limiting to the relay.')
    pr.commit({ 'src/a.ts': lines('a', 41) })
    const second = await pr.review(clean({ body: 'Touches one counter.' }))
    expect(second.sent).toHaveProperty('newLines')
    expect(second.comment).toContain('**This change:** Adds rate limiting to the relay.')
    pr.commit({ 'src/a.ts': lines('a', 42) })
    const third = await pr.review(clean({ body: '' }))
    expect(third.sent).toHaveProperty('newLines')
    expect(third.comment).toContain('**This change:** Adds rate limiting to the relay.')
  })

  it.each([
    ['low valueSignals', { valueSignals: { impact: 10, craft: 10, proof: 10 } }, 10],
    ['low worth', { worth: 1 }, 20],
  ])('preserves %s from the full review and never enables auto-merge', async (_, firstAnswer, expectedValue) => {
    const pr = pullRequest({}, 'preset: balanced\n')
    const first = await pr.review(reviewed([], { autoMerge: true, ...firstAnswer } as Parameters<typeof reviewed>[1]), { wantsAutoMerge: true })
    expect(first.autoMerge).toBe(false)
    expect(readReviewResult(first.comment)?.value).toBe(expectedValue)
    pr.commit({ 'src/b.ts': lines('b', 41) })
    const second = await pr.review(reviewed([], { autoMerge: true, value: 90 }), { wantsAutoMerge: true })
    expect(second.sent).toHaveProperty('newLines')
    expect(second.autoMerge).toBe(false)
    expect(readReviewResult(second.comment)?.value).toBe(expectedValue)
  })

  it.each([
    ['prose warning', { body: 'I could not check the database migration. A person must run it once before the merge.' }],
    ['prose question', { body: 'No issues found. Please confirm that the tag is the official one.' }],
    ['prose vulnerability note', { body: 'The search route is open to SQL injection through the sort parameter.' }],
  ])('preserves %s from the full review and never enables auto-merge', async (_, firstAnswer) => {
    const pr = pullRequest({}, 'preset: balanced\n')
    const first = await pr.review(reviewed([], { autoMerge: true, ...firstAnswer }), { wantsAutoMerge: true })
    expect(first.autoMerge).toBe(false)
    expect(readReviewResult(first.comment)?.result).not.toBe('ready')
    pr.commit({ 'src/b.ts': lines('b', 41) })
    const second = await pr.review(reviewed([], { autoMerge: true }), { wantsAutoMerge: true })
    expect(second.sent).toHaveProperty('newLines')
    expect(second.autoMerge).toBe(false)
    expect(readReviewResult(second.comment)?.result).not.toBe('ready')
  })

  it.each([
    ['deletes', null],
    ['rewrites', lines('rewritten', 20)],
  ])('reads a renamed file in full when the base branch %s its old path', async (_, onMain) => {
    const h = createHistory({ 'src/legacy.ts': lines('secret', 20), 'src/other.ts': lines('other', 40), '.pulld.yaml': 'preset: balanced\n' })
    h.on('change')
    h.commit({ 'src/legacy.ts': null, 'lib/moved.ts': lines('secret', 20), 'src/other.ts': lines('other', 41) })
    const head1 = h.git('rev-parse', 'change')
    const first = await reviewPullRequest({
      history: { ...h, baseBranch: 'main', baseSha: h.git('rev-parse', 'main'), headSha: head1, defaultSha: h.git('rev-parse', 'main') },
      claim: { asksEarlier: true },
      jobs: [reviewed([])],
    })
    h.git('switch', '--quiet', 'main')
    h.commit({ 'src/legacy.ts': onMain })
    h.git('switch', '--quiet', 'change')
    if (onMain === null) {
      try {
        h.git('merge', '--quiet', '--no-ff', 'main', '-m', 'merge main')
      }
      catch {
        h.git('rm', '-qf', '--ignore-unmatch', 'src/legacy.ts')
        h.git('add', 'lib/moved.ts')
        h.git('commit', '--quiet', '--no-edit')
      }
    }
    else {
      h.merge('main', { 'lib/moved.ts': lines('secret', 20) })
    }
    h.commit({ 'src/other.ts': lines('other', 42) })
    const head2 = h.git('rev-parse', 'change')
    const base2 = h.git('rev-parse', 'main')
    const second = await reviewPullRequest({
      history: { ...h, baseBranch: 'main', baseSha: base2, headSha: head2, defaultSha: base2 },
      earlier: { commit: head1, blocks: false },
      edit: () => first.comment,
      claim: { asksEarlier: true },
      jobs: [reviewed([])],
    })
    const reviewedPatch = second.sent[0]?.newLines ?? second.sent[0]?.patch ?? ''
    expect(reviewedPatch).toContain('lib/moved.ts')
    expect(reviewedPatch).toContain('+export const secret1 = 1')
  })

  it('does not duplicate a pure rename section in the small review patch', async () => {
    const pr = pullRequest({ 'src/big.ts': lines('big', 60) })
    await pr.review()
    pr.commit({ 'src/shared.ts': null, 'lib/shared.ts': start['src/shared.ts']! })
    const second = await pr.review()
    const occurrences = (second.sent?.newLines ?? '').match(/rename to lib\/shared\.ts/g)?.length ?? 0
    expect(occurrences).toBe(1)
  })
})

describe('a merge of the base branch', () => {
  const elsewhere = { 'src/shared.ts': lines('shared', 41) }

  it('keeps the result when the change is the same, and the check is never green', async () => {
    const pr = pullRequest()
    const first = await pr.review(clean({ classification: classification('medium') }))
    expect(first.labels).toEqual(['pulld:needs-review'])
    pr.mergeMain(elsewhere)
    const second = await pr.review()
    expect(second).toMatchObject({ started: 0, check: 'neutral', jobFails: false, labels: ['pulld:needs-review'], comment: first.comment })
    expect(second.outputs).toMatchObject({ 'review-status': 'reused', 'review-reason': 'same_change', 'reviewed-sha': first.headSha })
    expect(second.checkText).toContain(`The change is the same as at ${first.short}`)
  })

  it('takes away "ready", because nobody reviewed this commit', async () => {
    const pr = pullRequest()
    expect((await pr.review()).labels).toEqual(['pulld:ready'])
    pr.mergeMain(elsewhere)
    expect(await pr.review()).toMatchObject({ started: 0, check: 'neutral', labels: [] })
  })

  it('is red while a problem is still open', async () => {
    const pr = pullRequest()
    const first = await pr.review(reviewed([finding('Login check is skipped')], { classification: classification() }))
    pr.mergeMain(elsewhere)
    const second = await pr.review()
    expect(second).toMatchObject({ started: 0, check: 'failure', jobFails: true, labels: ['pulld:blocked'], comment: first.comment })
    expect(second.checkText).toContain('still requires changes')
  })

  it.each([
    ['another bot turned it on', { autoMergeBy: { login: 'renovate[bot]', type: 'Bot' } }],
    ['a person turned it on', { autoMergeBy: { login: 'teammate', type: 'User' } }],
    ['the label allows it', { wantsAutoMerge: true }],
  ])('gets a small review when the change can merge by itself: %s', async (_, more) => {
    const pr = pullRequest({}, 'preset: balanced\n')
    await pr.review(reviewed([]), more)
    pr.mergeMain(elsewhere)
    const second = await pr.review(reviewed([]), more)
    expect(second.started).toBeGreaterThan(0)
    expect(second.sent?.newLines).toContain('No line of this change is new')
    expect(second.sent?.context.fromBase).toEqual({ files: ['src/shared.ts'], count: 1 })
    expect(second.job?.prompt).toContain('`fromBase`')
  })

  it('sends a file that the last review only named', async () => {
    const generated = (letter: string) => `"${letter.repeat(300_000)}"\n`
    const pr = pullRequest({ 'docs/openapi.json': generated('x'), 'docs/openapi.v2.json': generated('y'), 'src/big.ts': lines('big', 9_000) })
    expect((await pr.review()).comment).toMatch(/Not read: .*`docs\/openapi\.v2\.json`/)
    // Now both fit, although neither changed.
    pr.commit({ 'src/big.ts': lines('big', 10), 'docs/openapi.json': null })
    const second = await pr.review()
    expect(read(second.sent?.patch)).toContain('docs/openapi.v2.json')
    expect(second.comment).not.toContain('Not read')
    expect(second.sent).not.toHaveProperty('newLines')
  })

  it('sends a file again when the merge drops what `main` did to it', async () => {
    const pr = pullRequest({ 'src/shared.ts': lines('shared', 40, { 40: 'export const own = 40' }) })
    await pr.review()
    pr.mergeMain({ 'src/shared.ts': lines('shared', 40, { 2: 'export const fix = 2' }) }, { 'src/shared.ts': lines('shared', 40, { 40: 'export const own = 40' }) })
    const { sent } = await pr.review()
    expect(read(sent?.newLines)).toEqual(['src/shared.ts'])
    expect(sent?.newLines).toContain('-export const fix = 2')
  })

  it('gets a small review while the comment says that nobody reviewed the last push', async () => {
    const pr = pullRequest()
    await pr.review()
    pr.commit({ 'src/a.ts': lines('a', 41) })
    expect((await pr.review('paused')).comment).toContain('Not reviewed')
    pr.git('revert', '--no-edit', 'HEAD')
    const next = await pr.review()
    expect(next.started).toBe(1)
    expect(next.sent).toHaveProperty('newLines')
    expect(next.comment).toContain('No problems found')
  })

  it('gets a small review when a person closed the problem that blocked it', async () => {
    const pr = pullRequest()
    const first = await pr.review(reviewed([finding('Login check is skipped')], { classification: classification() }))
    pr.mergeMain(elsewhere)
    const next = await pr.review(clean(), { dismissed: readReviewResult(first.comment)!.problems[0]!.id })
    expect(next.started).toBe(1)
    expect(next.labels).not.toContain('pulld:blocked')
  })

  it('gets a small review when the settings never reuse a result', async () => {
    const pr = pullRequest({}, 'preset: balanced\nreuseApprovalOnSameIntent: false\n')
    await pr.review(reviewed([]))
    pr.mergeMain(elsewhere)
    expect((await pr.review(reviewed([]))).sent).toHaveProperty('newLines')
  })
})

describe('a push of data that the settings ignore', () => {
  const SETTINGS = `${ENFORCE}mergeRisk:\n  ignorePaths: ['generated/**']\n`
  const data = { 'generated/schema.json': `{"v":"${'x'.repeat(9_000)}"}\n` }

  it('keeps the result, and names the file', async () => {
    const pr = pullRequest({}, SETTINGS)
    await pr.review()
    pr.commit(data)
    const second = await pr.review()
    expect(second).toMatchObject({ started: 0, check: 'neutral', jobFails: false })
    expect(second.outputs).toMatchObject({ 'review-status': 'reused', 'review-reason': 'ignored_changes' })
    expect(second.checkText).toContain('Not read: `generated/schema.json` (ignored by this repository).')
  })

  it('is red while a problem is still open', async () => {
    const pr = pullRequest({}, SETTINGS)
    await pr.review(reviewed([finding('Login check is skipped')], { classification: classification() }))
    pr.commit(data)
    expect(await pr.review()).toMatchObject({ started: 0, check: 'failure', jobFails: true, labels: ['pulld:blocked'] })
  })

  it('gets a review when a built file changed too', async () => {
    const pr = pullRequest({}, SETTINGS)
    await pr.review()
    pr.commit({ ...data, 'dist/action.mjs': 'run()\n' })
    const second = await pr.review()
    expect(second.started).toBe(1)
    expect(second.comment).toContain('Not read: `dist/action.mjs`.')
    expect(second.labels).toEqual(['pulld:needs-review'])
  })
})

describe('a small review never makes a result cleaner', () => {
  it.each([
    ['is silent about it', undefined, 'pulld:blocked'],
    ['cannot tell', 'cannot tell', 'pulld:blocked'],
    ['still sees it', 'still there', 'pulld:blocked'],
  ] as const)('keeps a problem open when the reviewer %s', async (_, answer, label) => {
    const pr = pullRequest()
    const first = await pr.review(reviewed([finding('Login check is skipped')], { classification: classification() }))
    const { id } = readReviewResult(first.comment)!.problems[0]!
    pr.commit({ 'src/b.ts': lines('b', 41) })
    const seen = await pr.review(clean(answer ? { priorChecks: [{ id, answer }] } : {}))
    expect(seen.sent).toHaveProperty('newLines')
    expect(seen.sent?.context.priorFindings).toMatchObject([{ fingerprint: id }])
    expect(seen.labels).toEqual([label])
    expect(seen.check).not.toBe('success')
    pr.commit({ 'src/b.ts': lines('b', 42) })
    expect((await pr.review()).sent?.context.priorFindings).toMatchObject([{ fingerprint: id }])
  })

  it.each([undefined, 'cannot tell'] as const)('keeps a smaller problem open, and auto-merge off, when the answer is %s', async (answer) => {
    // Without a test, the risk alone holds auto-merge.
    const pr = pullRequest({ 'test/a.test.ts': lines('test', 3) }, 'preset: balanced\n')
    const smaller = { ...finding('Slow query'), severity: 'medium' as const, line: 20 }
    const first = await pr.review(reviewed([smaller], { autoMerge: true }), { wantsAutoMerge: true })
    expect(first.autoMerge).toBe(false)
    const { id } = readReviewResult(first.comment)!.problems[0]!
    pr.commit({ 'src/b.ts': lines('b', 41) })
    const second = await pr.review(reviewed([], { autoMerge: true, ...(answer ? { priorChecks: [{ id, answer }] } : {}) }), { wantsAutoMerge: true })
    expect(second.sent).toHaveProperty('newLines')
    expect(readReviewResult(second.comment)?.problems).toMatchObject([{ id, state: 'open' }])
    expect(second.autoMerge).toBe(false)
    pr.commit({ 'src/b.ts': lines('b', 42) })
    const third = await pr.review(reviewed([], { autoMerge: true, priorChecks: [{ id, answer: 'gone' }] }), { wantsAutoMerge: true })
    expect(third.sent).toHaveProperty('newLines')
    expect(third.autoMerge).toBe(true)
  })

  it.each<[string, FourAxisClassification, string]>([
    ['the risk', classification('medium'), 'medium risk'],
    ['a question for a person', classification('low', { decisions: { needsHuman: true, question: 'Is this wanted?' } }), 'human decision'],
    ['a doubt about the architecture', classification('low', { architecture: { status: 'concern', reason: 'It adds a second way.' } }), 'architecture concern'],
  ])('keeps %s', async (_, judgement, flag) => {
    const pr = pullRequest()
    expect(readReviewResult((await pr.review(clean({ classification: judgement }))).comment)?.flag).toBe(flag)
    pr.commit({ 'src/b.ts': lines('b', 41) })
    const seen = await pr.review()
    expect(seen.sent).toHaveProperty('newLines')
    expect(readReviewResult(seen.comment)?.flag).toBe(flag)
    expect(seen.labels).toEqual(['pulld:needs-review'])
    pr.commit({ 'src/b.ts': lines('b', 42) })
    expect(readReviewResult((await pr.review()).comment)?.flag).toBe(flag)
  })

  it('does not open a note again that rested after a review of the whole change', () => {
    const problem: StoredProblem = { id: 'd'.repeat(64), severity: 'medium', confidence: 90, summary: 'Slow query', path: 'src/a.ts', line: 20, state: 'open' }
    const small = (state: StoredProblem['state']) => settleProblems({ before: [{ ...problem, state }], raised: [], checks: undefined, isSmall: true })
    expect(small('open').open).toHaveLength(1)
    expect(small('not raised').open).toEqual([])
    expect(small('not raised').closed).toHaveLength(1)
  })

  it('keeps a lower value, and gives back what only an open problem took', async () => {
    const pr = pullRequest()
    const first = await pr.review(reviewed([finding('Login check is skipped')], { classification: classification(), value: 80 }))
    const problem = readReviewResult(first.comment)!
    expect(problem.value).toBeLessThan(80)
    pr.commit({ 'src/b.ts': lines('b', 41) })
    const fixed = await pr.review(clean({ value: 90, priorChecks: [{ id: problem.problems[0]!.id, answer: 'gone' }] }))
    expect(fixed.sent).toHaveProperty('newLines')
    expect(readReviewResult(fixed.comment)?.value).toBe(80)
  })

  it('can raise the risk', async () => {
    const pr = pullRequest()
    await pr.review()
    pr.commit({ 'src/b.ts': lines('b', 41) })
    expect(readReviewResult((await pr.review(clean({ classification: classification('high') }))).comment)?.result).toBe('delicate')
  })
})

describe('the whole change is read again', () => {
  const push = { 'src/a.ts': lines('a', 41) }

  it.each<[string, (pr: ReturnType<typeof pullRequest>) => unknown]>([
    ['the settings changed', pr => pr.mergeMain({ '.pulld.yaml': `${ENFORCE}autoMergeLabel: other\n` })],
    ['the settings of a folder changed', pr => pr.mergeMain({ 'src/.pulld.yaml': 'protectedPaths: [src/b.ts]\n' })],
    ['the review rules changed', pr => pr.mergeMain({ 'REVIEW.md': 'Look for typos.\n' })],
    ['the rules for agents changed', pr => pr.mergeMain({ 'docs/AGENTS.md': 'Write short.\n' })],
    ['most of the change is new', pr => pr.commit({ 'src/c.ts': lines('c', 200) })],
    ['the history was rewritten', (pr) => {
      pr.git('reset', '--quiet', '--soft', 'main')
      pr.git('commit', '--quiet', '-m', 'again')
    }],
  ])('when %s', async (_, change) => {
    const pr = pullRequest()
    await pr.review()
    change(pr)
    pr.commit(push)
    const seen = await pr.review()
    expect(seen).toMatchObject({ started: 1 })
    expect(seen.sent).not.toHaveProperty('newLines')
    expect(seen.comment).not.toContain('new lines')
  })

  it('not when only the words for people changed', async () => {
    const pr = pullRequest()
    await pr.review()
    pr.mergeMain({ 'COPY.md': 'Say it shorter.\n' })
    pr.commit(push)
    expect((await pr.review()).sent).toHaveProperty('newLines')
  })

  it.each<[string, Parameters<ReturnType<typeof pullRequest>['review']>[0]]>([
    ['did not finish', clean().slice(0, 1).concat({ type: 'job.completed', status: 'failed', message: 'The agent stopped.' })],
    ['could not be read in full', reviewed([], { classification: classification(), unread: 'A part is missing.' })],
    ['did not say how risky the change is', reviewed([])],
    ['says that the change is wrong', clean({ scopeFit: 'WrongPremise' })],
    ['asked for changes and named no problem', clean({ veto: true })],
  ])('when the last review %s', async (_, answer) => {
    const pr = pullRequest()
    await pr.review(answer)
    pr.commit(push)
    expect((await pr.review()).sent).not.toHaveProperty('newLines')
  })

  it('when the comment is from a release that did not note what it read', async () => {
    const pr = pullRequest()
    await pr.review()
    pr.commit(push)
    const seen = await pr.review(clean(), { edit: comment => comment, earlier: { commit: pr.git('rev-parse', 'HEAD~1'), blocks: false } })
    expect(seen.sent).not.toHaveProperty('newLines')
  })

  it.each([
    ['problems did not fit in our comment', { omitted: 1 }],
    ['blocking problems got lost', { lostBlockers: 1 }],
  ])('when %s', (_, gap) => {
    const settings = 'a'.repeat(64)
    const last: ReviewResult = { result: 'review', problems: [], full: { commit: 'b'.repeat(40), since: 0 }, settings, covers: { head: 'b'.repeat(40), base: 'c'.repeat(40) } }
    expect(findCoveredReview(last, settings)).toEqual(last)
    expect(findCoveredReview({ ...last, ...gap }, settings)).toBeUndefined()
  })

  it('when a large change got small enough to be read in full', async () => {
    const pr = pullRequest({ 'src/one.ts': lines('one', 3_700), 'src/two.ts': lines('two', 1_100) })
    expect((await pr.review()).comment).toContain('We could not confirm that all of it was read.')
    pr.commit({ 'src/two.ts': null })
    const second = await pr.review()
    expect(second.sent!.patch!.length).toBeLessThan(120_000)
    expect(second.sent).not.toHaveProperty('newLines')
  })

  it('when the pull request got another base branch', async () => {
    const pr = pullRequest()
    await pr.review()
    pr.git('branch', 'next', 'main')
    pr.commit(push)
    expect((await pr.review(clean(), { baseBranch: 'next' })).sent).not.toHaveProperty('newLines')
  })

  it.each(['label', 'restart'] as const)('when a person asks for a second review of one commit with a %s', async (askedBy) => {
    const pr = pullRequest({}, 'preset: balanced\n')
    await pr.review(reviewed([]))
    expect((await pr.review(reviewed([]), { askedBy })).started).toBe(1)
  })

  it.each(['command', 'label', 'button', 'restart'] as const)('when a person asks for it with a %s', async (askedBy) => {
    const pr = pullRequest()
    await pr.review()
    pr.commit(push)
    const after = await pr.review(clean(), { askedBy })
    expect(after.started).toBe(1)
    expect(after.sent).not.toHaveProperty('newLines')
    pr.mergeMain({ 'src/shared.ts': lines('shared', 41) })
    expect((await pr.review(clean(), { askedBy })).started).toBe(1)
  })
})

describe('a pull request into another branch than the default one', () => {
  /** `main` is ahead of `base`, and the change merges it. */
  function behindMain(own: Changes) {
    const history = createHistory(start)
    history.on('base')
    const baseSha = history.git('rev-parse', 'HEAD')
    history.git('switch', '--quiet', 'main')
    history.commit({ 'src/main1.ts': lines('first', 90), 'src/main2.ts': lines('second', 90) })
    history.git('switch', '--quiet', 'base')
    history.on('change')
    history.commit(own)
    history.merge('main')
    let last: { comment: string, commit: string } | undefined
    const review = async (more: Partial<Scenario> = {}) => {
      const headSha = history.git('rev-parse', 'HEAD')
      const seen = await reviewPullRequest({
        history: { ...history, baseBranch: 'base', baseSha, headSha, defaultSha: history.git('rev-parse', 'main') },
        ...(last ? { earlier: { commit: last.commit, blocks: false }, edit: () => last!.comment } : {}),
        jobs: [clean()],
        ...more,
      })
      last = { comment: seen.comment, commit: headSha }
      return { ...seen, sent: seen.sent[0] }
    }
    const goOn = (changes: Changes) => {
      history.git('switch', '--quiet', 'main')
      history.commit(changes)
      history.git('switch', '--quiet', 'change')
      history.merge('main')
    }
    return { ...history, review, goOn }
  }

  it('keeps the result when only the default branch brought something', async () => {
    const pr = behindMain({ 'src/a.ts': lines('a') })
    await pr.review()
    pr.goOn({ 'src/main3.ts': lines('third') })
    expect(await pr.review()).toMatchObject({ started: 0, check: 'neutral' })
  })

  it('sends only the own lines beside a new merge', async () => {
    const pr = behindMain({ 'src/a.ts': lines('a') })
    await pr.review()
    pr.goOn({ 'src/main3.ts': lines('third') })
    pr.commit({ 'src/a.ts': lines('a', 41) })
    const second = await pr.review()
    expect(read(second.sent?.newLines)).toEqual(['src/a.ts'])
    expect(second.comment).toContain('Already on `main`, so not read here: `src/main1.ts`, `src/main2.ts` and 1 more.')
  })

  it('reads what the last review only named, when nothing else is left', async () => {
    const pr = behindMain({ 'src/a.ts': lines('a') })
    expect((await pr.review()).comment).toContain('Already on `main`')
    pr.commit({ 'src/a.ts': start['src/a.ts']! })
    const second = await pr.review()
    expect(read(second.sent?.newLines ?? second.sent?.patch)).toEqual(expect.arrayContaining(['src/main1.ts', 'src/main2.ts']))
    expect(second.comment).not.toContain('Already on `main`')
  })

  it('reads the new files of a release that has nothing else', async () => {
    const pr = behindMain({})
    await pr.review()
    pr.goOn({ 'src/main3.ts': lines('third') })
    expect(read((await pr.review()).sent?.newLines)).toEqual(['src/main3.ts'])
  })

  it('reads the whole change when GitHub does not say where the default branch is', async () => {
    const pr = behindMain({ 'src/a.ts': lines('a') })
    await pr.review()
    pr.commit({ 'src/a.ts': lines('a', 41) })
    const history = { ...pr, baseBranch: 'base', baseSha: pr.git('rev-parse', 'base'), headSha: pr.git('rev-parse', 'HEAD') }
    const second = await pr.review({ history })
    expect(second.sent).not.toHaveProperty('newLines')
    expect(read(second.sent?.patch)).toEqual(['src/a.ts', 'src/main1.ts', 'src/main2.ts'])
  })

  it('reads the whole change when the default branch commit from GitHub is missing locally', async () => {
    const pr = behindMain({ 'src/a.ts': lines('a') })
    expect((await pr.review()).comment).toContain('Already on `main`')
    // Revert own edit so only the files from `main` remain, while GitHub reports a newer `main` commit not in this checkout.
    pr.commit({ 'src/a.ts': start['src/a.ts']! })
    const history = { ...pr, baseBranch: 'base', baseSha: pr.git('rev-parse', 'base'), headSha: pr.git('rev-parse', 'HEAD'), defaultSha: 'f'.repeat(40) }
    const second = await pr.review({ history })
    expect(second.started).toBe(1)
    expect(second.sent).not.toHaveProperty('newLines')
    expect(read(second.sent?.patch)).toEqual(['src/main1.ts', 'src/main2.ts'])
  })
})

describe('the security check of a small review', () => {
  const SETTINGS = 'preset: strict\nmergeRisk:\n  sensitivePaths: [src/b.ts]\n'
  const login = { 'src/b.ts': lines('b', 41) }
  const author = { login: 'lead', type: 'User', association: 'OWNER' }

  it('does not run again when only docs change, and runs again when code changes', async () => {
    const pr = pullRequest({}, SETTINGS)
    expect((await pr.review(reviewed([]), { author })).started).toBe(2)
    pr.commit({ 'docs/guide.md': 'Updated guide.\n' })
    const docs = await pr.review(reviewed([]), { author })
    expect(docs.started).toBe(1)
    expect(docs.sent).toHaveProperty('newLines')
    pr.commit({ 'src/a.ts': lines('a', 41) })
    expect((await pr.review(reviewed([]), { author })).started).toBe(2)
    pr.commit(login)
    expect((await pr.review(reviewed([]), { author })).started).toBe(2)
  })

  it('runs again on a non-boundary code edit in a boundary pull request when autoMerge is false', async () => {
    const pr = pullRequest({ 'src/auth.ts': lines('auth', 10) }, 'preset: balanced\nautoMerge: false\nreviewers: [security]\n')
    expect((await pr.review(reviewed([]), { author })).started).toBe(2)
    pr.commit({ 'src/b.ts': lines('b', 41) })
    const second = await pr.review(reviewed([]), { author })
    expect(second.sent).toHaveProperty('newLines')
    expect(second.started).toBe(2)
  })

  it('runs again on a fork follow-up edit to a test file', async () => {
    const pr = pullRequest({ 'test/a.test.ts': lines('t', 3) }, 'preset: balanced\nreviewers: [security]\n')
    expect((await pr.review(reviewed([]), { fork: 'someone/app' })).started).toBe(2)
    pr.commit({ 'test/a.test.ts': lines('t', 10) })
    const second = await pr.review(reviewed([]), { fork: 'someone/app' })
    expect(second.sent).toHaveProperty('newLines')
    expect(second.started).toBe(2)
  })

  it('does not reuse a blocked review whose required security check was skipped', async () => {
    const pr = pullRequest({ 'src/auth.ts': lines('auth', 10) }, 'preset: balanced\nautoMerge: false\nreviewers: [security]\n')
    const blocked = await pr.review(reviewed([finding('Login check is skipped')]), { author })
    expect(blocked.started).toBe(1)
    expect(blocked.comment).toContain('security check did not run')
    pr.mergeMain({ 'src/shared.ts': lines('shared', 41) })
    const next = await pr.review(reviewed([finding('Login check is skipped')]), { author })
    expect(next.started).toBeGreaterThan(0)
    expect(next.comment).toContain('security check did not run')
  })

  it('gets the whole change, and hears nothing about the new lines', async () => {
    const pr = pullRequest({}, SETTINGS)
    await pr.review(reviewed([]), { author })
    pr.mergeMain({ 'src/shared.ts': lines('shared', 41) })
    pr.commit(login)
    const { sent, sentToSecurity } = await pr.review(reviewed([]), { author })
    const about = { incrementalDiffFile: '.pulld-incremental.patch', incrementalReview: {}, lastReview: {}, fromBase: { files: ['src/shared.ts'] } }
    expect(sent).toMatchObject({ newLines: expect.any(String), context: about })
    expect(read(sentToSecurity?.patch)).toEqual(['src/a.ts', 'src/b.ts'])
    expect(Object.keys(sentToSecurity!.context)).toEqual(expect.arrayContaining(['diffFile', 'securityPass']))
    expect(Object.keys(sentToSecurity!.context).filter(key => key in about)).toEqual([])
  })

  it('runs for each new line of somebody from outside', async () => {
    const pr = pullRequest({}, SETTINGS)
    await pr.review(reviewed([]))
    pr.commit({ 'src/a.ts': lines('a', 41) })
    const second = await pr.review(reviewed([]))
    expect(second.sent).toHaveProperty('newLines')
    expect(second.started).toBe(2)
  })

  it('is due when a problem kept it from running before', async () => {
    const pr = pullRequest({}, SETTINGS)
    expect((await pr.review(reviewed([finding('Login check is skipped')]), { author })).started).toBe(1)
    pr.commit({ 'src/a.ts': lines('a', 41) })
    const [first] = readReviewResult((await pr.review(reviewed([finding('Login check is skipped')]), { author })).comment)!.problems
    pr.commit({ 'src/a.ts': lines('a', 42) })
    const fixed = await pr.review([reviewed([], { priorChecks: [{ id: first!.id, answer: 'gone' }] }), reviewed([])], { author })
    expect(fixed.sent).toHaveProperty('newLines')
    expect(fixed.started).toBe(2)
  })

  it('is due again after a new file for it met a problem', async () => {
    const pr = pullRequest({}, SETTINGS)
    await pr.review(reviewed([]), { author })
    pr.commit(login)
    const blocked = await pr.review(reviewed([finding('Login check is skipped')]), { author })
    expect(blocked.started).toBe(1)
    pr.commit({ 'src/a.ts': lines('a', 41) })
    const id = readReviewResult(blocked.comment)!.problems[0]!.id
    expect((await pr.review([reviewed([], { priorChecks: [{ id, answer: 'gone' }] }), reviewed([])], { author })).started).toBe(2)
  })

  it('makes the next review a whole one when it did not finish', async () => {
    const pr = pullRequest({}, SETTINGS)
    await pr.review([reviewed([]), [{ type: 'job.completed', status: 'failed', message: 'The agent stopped.' }]], { author })
    pr.commit({ 'src/a.ts': lines('a', 41) })
    const second = await pr.review(reviewed([]), { author })
    expect(second.started).toBe(2)
    expect(second.sent).not.toHaveProperty('newLines')
  })
})
