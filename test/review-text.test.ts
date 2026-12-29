import type { ReviewFindingProposal } from '../src/protocol.ts'
import { describe, expect, it } from 'vitest'
import { agentName, checkTitle, describeCoverage, renderNotReviewed, renderReview, reviewOutcome } from '../src/core/render.ts'
import { renderTerminalReview } from '../src/core/terminal.ts'
import { GITHUB_BODY_LIMIT } from '../src/review-format.ts'
import { CLAIMS_FIXED, lintReviewText } from './fixtures/comment-lint.ts'
import { commentStates, terminalStates } from './fixtures/comment-states.ts'

const problem: ReviewFindingProposal = { summary: 'The token reaches the log', proof: 'login() passes it on.', severity: 'high', confidence: 95, path: 'src/login.ts', line: 4 }
const empty = { repository: 'acme/app', headSha: 'a'.repeat(40), problems: [], possible: [], notes: [], files: 3 }

describe('the review comment', () => {
  it.each(Object.entries(commentStates))('%s follows the wording rules', async (name, text) => {
    expect(lintReviewText(text, 'comment')).toEqual([])
    await expect(`${text}\n`).toMatchFileSnapshot(`./fixtures/comments/${name}.md`)
  })

  it('finds every rule that the old text breaks', () => {
    expect(lintReviewText('🟠 **Blocked** · 1 issue to fix before merge · V58\n\nNeeds human review: `ci.yml` is a protected path.', 'comment')).toHaveLength(4)
  })

  it('starts with the label when it comes from a person\'s own account', () => {
    expect(commentStates['own-account']).toMatch(/^<sub>Automated review by /)
    expect(commentStates['one-problem']).toMatch(/^🔴/u)
  })

  it('removes the name, the mark and the link for a paid key, and nothing else', () => {
    const paid = commentStates['paid-key']!
    expect(paid).not.toMatch(/pulld\.dev|Pulldemon/)
    expect(paid).toContain('<sub>Automated review with Codex · [logs]')
  })

  it('never says that a problem is fixed without a check', () => {
    for (const [name, text] of Object.entries(commentStates)) {
      // A check found the others fixed, one by one.
      if (!/^(?:fixed|others)/.test(name))
        expect(text).not.toMatch(CLAIMS_FIXED)
    }
  })

  it('never starts green when a check failed or still runs', () => {
    const failed = renderReview({ ...empty, checks: { state: 'failed', name: 'CI / test', url: 'https://github.com/acme/app/runs/1' } }, '')
    expect(failed).toMatch(/^🟡 \*\*No problems found, but a check failed\.\*\*<!--.*-->\n\n\[`CI \/ test`\]\(https:\/\/github\.com\/acme\/app\/runs\/1\) failed on this commit\./u)
    expect(renderReview({ ...empty, checks: { state: 'running' } }, '')).toMatch(/^🟡 \*\*No problems found so far\. Checks are still running\.\*\*/u)
    const fixed = { id: 'a'.repeat(64), severity: 'high' as const, confidence: 90, summary: 'It crashed', state: 'fixed' as const, commit: empty.headSha }
    expect(renderReview({ ...empty, earlier: [fixed], checks: { state: 'failed' } }, '')).toMatch(/^🟡 \*\*No problems left, but a check failed\.\*\*/u)
  })

  it('never says "no problems" above a problem that the reviewer stands behind', () => {
    // From a real review: green, "No problems found", and this in a closed list.
    const real = { ...problem, summary: 'Free shipping leaves out exactly 5000 cents', proof: 'The comment says "from 5000 cents", and `total > 5000` charges for it.', fix: 'Use `total >= 5000`. Then add a test for 4999, 5000 and 5001.', severity: 'medium' as const, confidence: 90 }
    const text = renderReview({ ...empty, notes: [{ ...real, id: 'b'.repeat(64) }] }, '', { controls: true })
    expect(text.split('\n')[0]).toBe('🟢 **No blocking problems found. 1 smaller problem.**')
    expect(text).toContain('**Free shipping leaves out exactly 5000 cents.**  \nThe comment says "from 5000 cents", and `total > 5000` charges for it. See [`login.ts:4`](')
    expect(text).toContain('**Fix:** Use `total >= 5000`.\n- [ ] Open an issue for this')
    expect(text).not.toContain('<details>')

    // The first three are in sight. The rest is one click away, and the count holds all of them.
    const small = { ...real, summary: 'A typo in a comment', severity: 'low' as const }
    const five = renderReview({ ...empty, notes: [1, 2, 3, 4].map(index => ({ ...real, summary: `Fault number ${index}` })).concat(small as never) }, '')
    expect(five.split('\n')[0]).toBe('🟢 **No blocking problems found. 5 smaller problems.**')
    const [open, closed] = five.split('<details><summary>2 more</summary>')
    expect(open).toContain('**Fault number 3.**')
    expect(open).not.toContain('Fault number 4')
    expect(closed).toContain('- Fault number 4.')
    expect(closed).toContain('- A typo in a comment.')
  })

  it.each([
    ['a problem that blocks', { problems: [problem] }],
    ['a possible problem', { possible: [{ ...problem, confidence: 65 }] }],
    ['a file that a person must read', { read: { path: '.github/workflows/ci.yml', line: 3, reason: 'It publishes from CI.' } }],
    ['a part that nobody read', { partial: { reason: 'It was too large to read in full' } }],
  ])('keeps the smaller ones closed below %s', (_, first) => {
    const text = renderReview({ ...empty, ...first, notes: [{ ...problem, summary: 'The name is wrong', severity: 'medium' as const, confidence: 70 }] }, '')
    expect(text).toContain('<details><summary>1 smaller problem</summary>\n\n- The name is wrong.')
  })

  it('says why auto-merge stays off, also when a memory folded the reason away', () => {
    const smaller = { ...problem, summary: 'The name is wrong', severity: 'medium' as const, confidence: 70 }
    const text = (extra: object) => renderReview({ ...empty, autoMergeWaits: true, ...extra }, '')
    expect(text({ notes: [smaller] })).toContain('Auto-merge stays off because of the smaller problem. Fix it, or merge yourself.')
    expect(text({ notes: [smaller, smaller] })).toContain('because of the smaller problems. Fix them, or merge yourself.')
    expect(text({ folded: [{ summary: 'The name is wrong', url: 'https://github.com/acme/app/pull/1#issuecomment-1' }] })).toContain('Auto-merge stays off because of a small remark that we left out. You can merge yourself.')
    // Then the first line gives the reason already.
    expect(text({ problems: [problem], notes: [smaller] })).not.toContain('Auto-merge')
  })

  it('counts the notes in the first line, because a person may read only that', () => {
    const note = { ...problem, summary: 'The helper has no test', severity: 'low' as const, confidence: 80 }
    const smaller = { ...note, severity: 'medium' as const }
    const first = (extra: object) => renderReview({ ...empty, ...extra }, '').split('\n')[0]
    expect(first({ notes: [note, note] })).toBe('🟢 **No problems found. 2 optional notes.**')
    expect(first({ notes: [note] })).toBe('🟢 **No problems found. 1 optional note.**')
    expect(first({})).toBe('🟢 **No problems found.**')
    const fixed = { id: 'a'.repeat(64), severity: 'high' as const, confidence: 90, summary: 'It crashed', state: 'fixed' as const, commit: empty.headSha }
    expect(first({ earlier: [fixed], notes: [note] })).toBe('🟢 **Fixed. No problems left. 1 optional note.**')
    expect(first({ earlier: [fixed], notes: [smaller] })).toBe('🟢 **Fixed. No blocking problems left. 1 smaller problem.**')
    // Yellow asks a person to look anyway, so the line stays short.
    expect(first({ notes: [note], checks: { state: 'failed' } })).toContain('🟡 **No problems found, but a check failed.**')
    expect(first({ notes: [smaller], checks: { state: 'failed' } })).toContain('🟡 **No blocking problems found, but a check failed.**')
    expect(first({ notes: [smaller], read: { path: '.github/workflows/ci.yml', line: 3, reason: 'It publishes from CI.' } })).toContain('yourself. No blocking problems found.**')
    // An older bug is no fault of this change.
    expect(first({ notes: [{ ...smaller, scope: 'existing' }] })).toBe('🟢 **No new problems found. 1 optional note.**')
    expect(renderTerminalReview({ report: { ...empty, notes: [note] }, target: { kind: 'edits' } })).toMatch(/^No problems found\. 1 optional note\.\n/)
  })

  it('does not call an older bug unconfirmed', () => {
    const older = { ...problem, summary: 'The export loses the last row', severity: 'medium' as const, confidence: 60, scope: 'existing' as const }
    for (const text of [renderReview({ ...empty, possible: [older] }, ''), renderTerminalReview({ report: { ...empty, possible: [older] }, target: { kind: 'edits' } })]) {
      expect(text).toContain('Please check 1 possible problem.')
      expect(text).toContain('It was there before this change.')
      expect(text).not.toContain('could not confirm')
    }
  })

  it('names a failed check also when something else comes first', () => {
    const checks = { state: 'failed' as const, name: 'CI / test' }
    expect(renderReview({ ...empty, problems: [problem], checks }, '')).toContain('`CI / test` failed on this commit.')
    expect(renderReview({ ...empty, problems: [problem], checks: { state: 'running' } }, '')).toContain('Checks are still running.')
  })

  it('says what ran in two words, and claims a pass only when it read one', () => {
    expect(describeCoverage(empty, 'x')).toBe('Reviewed x: all 3 changed files. Tests not run.')
    expect(describeCoverage({ ...empty, checks: { state: 'passed' } }, 'x')).toBe('Reviewed x: all 3 changed files. Checks passed.')
    expect(describeCoverage({ ...empty, checks: { state: 'failed' } }, 'x')).toBe('Reviewed x: all 3 changed files.')
    expect(describeCoverage({ ...empty, linesOnly: true }, 'x')).toBe('Reviewed x: only the changed lines of 3 files. Tests not run.')
    expect(describeCoverage({ problems: [], possible: [], notes: [], files: 1 }, 'your uncommitted changes')).toBe('Reviewed your uncommitted changes. Tests not run.')
  })

  it('gives our own check a title that stays true, without marks or a score', () => {
    expect(checkTitle({ ...empty, checks: { state: 'running' } })).toBe('No problems found.')
    expect(checkTitle({ ...empty, problems: [problem], checks: { state: 'failed' } })).toBe('Fix 1 problem before you merge.')
    expect(checkTitle({ ...empty, read: { path: '.github/workflows/ci.yml', line: 3, reason: 'It publishes from CI.' } })).toBe('Please read ci.yml yourself. No problems found.')
  })

  it('keeps the change to two short sentences', () => {
    const change = 'The export now runs in the background. It keeps the old file until the new one is ready. It also renames three helpers. And more.'
    expect(renderReview({ ...empty, change }, '')).toContain('**This change:** The export now runs in the background. It keeps the old file until the new one is ready.  \n')
  })

  it('shows every finding, whatever the result is', () => {
    const possible = { ...problem, summary: 'The retry may never stop', confidence: 65 }
    const note = { ...problem, summary: 'The helper has no test', severity: 'medium' as const, confidence: 80 }
    const read = { path: '.github/workflows/ci.yml', line: 3, reason: 'It publishes from CI.' }
    const all = renderReview({ ...empty, problems: [problem], possible: [possible], notes: [note], read }, '')
    expect(all).toContain('2 smaller problems')
    expect(all).toContain('The retry may never stop.')
    expect(all).toContain('The helper has no test.')
    expect(renderReview({ ...empty, possible: [possible], read }, '')).toContain('Please also read [`ci.yml`](https://github.com/acme/app/blob/')
  })

  it.each([
    ['clear', {}],
    ['problems', { problems: [problem] }],
    ['doubt', { doubt: 'It exists already.' }],
    ['partial', { partial: { reason: 'Too large' } }],
  ])('says that the pull request moved, also when the result is %s', (_, extra) => {
    const moved = 'The base branch got new commits during this review'
    expect(renderReview({ ...empty, ...extra, moved }, '')).toContain(`${moved}.`)
    expect(renderTerminalReview({ report: { ...empty, ...extra, moved }, target: { kind: 'pull request', number: 4 } })).toContain('The base branch got new commits during this review.')
  })

  it.each(['waiting', 'busy', 'paused', 'limit', 'failed'] as const)('says the truth about the merge when the review is %s', (state) => {
    const free = renderNotReviewed({ state }, 'label')
    const held = renderNotReviewed({ state, blocks: true }, 'label')
    expect(free).toContain('This review will not block your merge.')
    expect(held).not.toContain('will not block')
    expect(held).toContain('The review check fails until a review finishes.')
    expect(lintReviewText(free, 'comment')).toEqual([])
    expect(lintReviewText(held, 'comment')).toEqual([])
  })

  it('warns when a commit without a review could merge by itself', () => {
    const text = renderNotReviewed({ state: 'limit', blocks: true, autoMergeMayBeOn: true }, 'label')
    expect(text).toContain('Auto-merge may still be on. Turn it off before you merge.')
    expect(lintReviewText(text, 'comment')).toEqual([])
  })

  it('shows tags as text, so that nothing can fold away or change the comment', () => {
    const evil = 'Array<string> breaks </details><details><h1>x</h1> but `Map<string>` stays'
    const finding = { ...problem, summary: evil, proof: evil, fix: evil }
    const text = renderReview({ ...empty, problems: [finding], possible: [finding], notes: [finding], change: evil, moved: evil }, 'label')
    const outsideCode = text.replaceAll(/`[^`]*`/g, '')
    expect(outsideCode.match(/<[^>]+>/g)).toEqual(['<details>', '<summary>', '</summary>', '</details>'])
    expect(text).toContain('Array&lt;string> breaks')
    expect(text).toContain('`Map<string>`')
  })

  it('fits GitHub\'s limit and says what it left out', () => {
    const many = Array.from({ length: 100 }, (_, index) => ({ ...problem, summary: `Problem ${index} ${'word '.repeat(35)}`, proof: 'It breaks. '.repeat(60), fix: 'Change it. '.repeat(60) }))
    const text = renderReview({ ...empty, problems: many, notes: many.map(finding => ({ ...finding, severity: 'medium' as const })) }, 'label', { room: 20_000 })
    expect(text.length).toBeLessThanOrEqual(20_000)
    expect(text).toContain('**Fix 100 problems before you merge.**')
    expect(text).toMatch(/\d+ more problems did not fit here\./)
    expect(renderReview({ ...empty, problems: many }, 'label').length).toBeLessThanOrEqual(GITHUB_BODY_LIMIT)
  })

  it.each([
    ['clear', {}],
    ['clear', { checks: { state: 'passed' } }],
    ['look', { checks: { state: 'failed', name: 'CI / test' } }],
    ['running', { checks: { state: 'running' } }],
    ['problems', { checks: { state: 'running' }, problems: [problem] }],
    ['look', { possible: [problem] }],
    ['look', { doubt: 'It exists already.' }],
    ['partial', { partial: { reason: 'Too large' } }],
    ['problems', { partial: { reason: 'Too large' }, problems: [problem] }],
  ] as const)('reports %s', (outcome, extra) => {
    expect(reviewOutcome({ ...empty, ...extra })).toBe(outcome)
  })

  it.each([
    ['claude', 'claude-opus-5-5', 'Claude Opus 5.5'],
    ['claude', 'claude-sonnet-5-20261001', 'Claude Sonnet 5'],
    ['claude', undefined, 'Claude'],
    ['codex', 'gpt-6.2-sol', 'Codex'],
    ['agy', undefined, 'Antigravity'],
    ['http', 'qwen3', 'qwen3'],
  ])('names %s with %s as people do', (backend, model, name) => {
    expect(agentName(backend, model)).toBe(name)
  })
})

describe('the terminal text', () => {
  it.each(Object.entries(terminalStates))('%s follows the wording rules', async (name, input) => {
    const text = renderTerminalReview(input)
    expect(lintReviewText(text, 'terminal')).toEqual([])
    expect(Math.max(...text.split('\n').filter(line => !line.includes('https://')).map(line => line.length))).toBeLessThanOrEqual(80)
    await expect(text).toMatchFileSnapshot(`./fixtures/terminal/${name}.txt`)
  })

  it('keeps a fixed problem apart from an open one', () => {
    const text = renderTerminalReview(terminalStates['still-open']!)
    expect(text).toContain('could not tell if this is fixed.\n\nFixed: Anyone who can push')
  })

  it.each([40, 60, 200])('fits a window of %i columns', (width) => {
    for (const state of Object.values(terminalStates)) {
      for (const line of renderTerminalReview({ ...state, width }).split('\n')) {
        // A path or a link stays whole, so a person can copy it.
        if (line.trim().includes(' ') && !/^\s*(?:\d+\. )?\S[^\s/]*\/\S+$/.test(line))
          expect(line.length).toBeLessThanOrEqual(Math.min(width, 76) + 1)
      }
    }
  })

  it('shows when it cut a line of code', () => {
    const input = terminalStates['one-problem']!
    expect(renderTerminalReview({ ...input, width: 40 })).toContain('\n    rows.forEach(async row => write(row…\n')
    expect(renderTerminalReview(input)).toContain('\n    rows.forEach(async row => write(row))\n')
  })

  it('cannot be tricked into moving the cursor or hiding text', () => {
    const evil = { ...problem, summary: 'Hidden \u001B[2J\u001B[1A text', proof: 'a\rb', quote: '\u001B[8msecret', path: 'src/\u001B[0m.ts' }
    const url = 'https://example.com/\u001B[2J'
    const checks = { state: 'failed' as const, name: 'CI \u001B[8m', url }
    for (const report of [{ ...empty, problems: [evil], notes: [evil], checks }, { ...empty, checks }]) {
      const text = renderTerminalReview({ report, target: { kind: 'branch', base: 'main\u001B[1A' }, posted: { url, updated: true }, footer: 'Reviewer \u009B8m' })
      // eslint-disable-next-line no-control-regex
      expect(text).not.toMatch(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/)
    }
  })

  it('colours only the first line, and only when asked', () => {
    const input = { report: { ...empty }, target: { kind: 'edits' as const } }
    expect(renderTerminalReview(input)).not.toContain('\u001B')
    expect(renderTerminalReview({ ...input, color: true }).split('\n')[0]).toBe('\u001B[1;32mNo problems found.\u001B[0m')
  })
})
