import type { ReviewReport } from '../src/core/render.ts'
import type { AgentDriver } from '../src/drivers/types.ts'
import type { ReviewFindingProposal } from '../src/protocol.ts'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../src/cli.ts'
import { renderTerminalReview } from '../src/core/terminal.ts'
import { LEFT_OUT_SENTENCE } from '../src/drivers/claude-code-review.ts'
import { ok } from '../src/types.ts'

const run = promisify(execFile)
const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true })
})

const note: ReviewFindingProposal = { summary: 'The helper has no test', proof: 'No test covers it.', severity: 'medium', confidence: 80 }
const possible: ReviewFindingProposal = { ...note, summary: 'The retry may never stop', severity: 'high', confidence: 65 }

interface Edit {
  args?: string[]
  /** The words of the answer beside its list. */
  words?: string
  /** Works in the repository before the review. */
  prepare?: (cwd: string, git: (...command: string[]) => Promise<unknown>) => Promise<unknown>
}

/** Reviews one small edit in a real repository, and prints what a person reads. */
async function reviewEdit(findings: ReviewFindingProposal[], { args = [], words = '', prepare }: Edit = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'pulld-clean-review-'))
  dirs.push(cwd)
  const git = (...command: string[]) => run('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...command], { cwd })
  await git('init', '-qb', 'main')
  await writeFile(join(cwd, 'README.md'), 'one\n')
  await git('add', '.')
  await git('commit', '-qm', 'start')
  await writeFile(join(cwd, 'README.md'), 'two\n')
  await prepare?.(cwd, git)
  const driver: AgentDriver = {
    id: 'claude',
    probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
    run: async ({ job }) => ok({ finalText: '', proposals: [{ type: 'post_review', prNumber: job.repo.prNumber!, event: 'COMMENT', body: words, comments: [], findings }] }),
    resume: async () => { throw new Error('unused') },
  }
  const out: string[] = []
  // This PATH has Git, but not the Claude Code of the person who runs the tests.
  const code = await runCli(['review', '--unsafe-no-sandbox', ...args], { cwd, env: { PATH: '/usr/bin:/bin', HOME: cwd, XDG_CONFIG_HOME: cwd }, drivers: [driver], stdout: text => out.push(text), stderr: () => {} })
  return { code, out: out.join('') }
}

describe('a local review that found nothing to fix', () => {
  it('says so first, and never mentions checks that a local change does not have', async () => {
    const { code, out } = await reviewEdit([])
    expect(out).toMatch(/^No problems found\.\n/)
    expect(out).not.toMatch(/Needs human review|CI|ci=|[Cc]hecks/)
    expect(code).toBe(0)
  })

  it.each([
    ['notes', [note, note], /^No blocking problems found\. 2 smaller problems\.\n[\s\S]*2 smaller problems:/],
    ['a possible problem', [possible, note], /^Please check 1 possible problem\.\n[\s\S]*1 smaller problem:/],
    ['a grave problem that the reviewer doubts', [{ ...possible, severity: 'critical' as const, confidence: 55, summary: 'Anyone can delete all data' }], /^Please check 1 possible problem\.\n[\s\S]*Anyone can delete all data/],
    ['a small one', [{ ...note, severity: 'low' as const, confidence: 99 }], /^No problems found\. 1 optional note\.\n[\s\S]*1 optional note:\n {2}The helper has no test\./],
    ['two of them beside a note', [note, { ...note, severity: 'low' as const }, { ...note, confidence: 40 }], /^No blocking problems found\. 3 smaller problems\.\n[\s\S]*3 smaller problems:[\s\S]*The reviewer is not sure\./],
  ])('shows and counts %s, because a real problem can hide there', async (_, findings, first) => {
    expect((await reviewEdit(findings)).out).toMatch(first)
  })

  it('says once that Claude left out smaller ones', async () => {
    const { out } = await reviewEdit([], { words: LEFT_OUT_SENTENCE })
    expect(out).toMatch(/^No important problems found\. Claude left out smaller ones\.\n/)
    expect(out.match(/smaller ones/g)).toHaveLength(1)
    // Another program reads --json, and only the summary tells it.
    expect(JSON.parse((await reviewEdit([], { words: LEFT_OUT_SENTENCE, args: ['--json'] })).out).summary).toBe(LEFT_OUT_SENTENCE)
  })

  it('says it also when a part was not read', async () => {
    const { out } = await reviewEdit([], { words: LEFT_OUT_SENTENCE, prepare: cwd => writeFile(join(cwd, 'new.ts'), 'export {}\n') })
    expect(out).toMatch(/^No important problems found in the part reviewed\. Claude left out smaller\nones\.\n\nNot reviewed: 1 new file\./)
    expect(out.match(/smaller\s+ones/g)).toHaveLength(1)
  })

  it('points at the words of the reviewer, and still lists the notes', async () => {
    const low = { ...note, severity: 'low' as const }
    expect((await reviewEdit([low, low], { words: 'I could not open a.ts.' })).out).toMatch(/^Please read what the reviewer wrote\.[^\n]*\n[\s\S]*I could not open a\.ts\.[\s\S]*2 optional notes:/)
  })

  it('calls only a new problem new', async () => {
    expect((await reviewEdit([{ ...note, scope: 'existing' }])).out).toMatch(/^No new problems found\. 1 optional note\.\n/)
    expect((await reviewEdit([{ ...note, scope: 'existing' }, note])).out).toMatch(/^No blocking problems found\. 2 smaller problems\.\n/)
  })

  it('never tells a person to add a secret or another checkout to Git', async () => {
    const { out } = await reviewEdit([], { prepare: async (cwd, git) => {
      await writeFile(join(cwd, '.env'), 'KEY=1\n')
      await git('worktree', 'add', '-q', '-b', 'other', join(cwd, '.worktrees/other'))
    } })
    expect(out).toMatch(/^No problems found\.\n/)
    expect(out).not.toMatch(/git add|Not reviewed/)
  })

  it.each(['The new query is open to SQL injection.', 'I could not open a.ts.'])('points at the words of the reviewer when it wrote some: %s', async (words) => {
    const { out } = await reviewEdit([], { words })
    expect(out).toMatch(/^Please read what the reviewer wrote\. It listed no problem\.\n/)
    expect(out).toContain(words)
    expect(out).not.toContain('No problems found')
  })

  it('never calls a binary file read', async () => {
    const { out } = await reviewEdit([], { prepare: async (cwd, git) => {
      await writeFile(join(cwd, 'data.bin'), '\u0000\u0001')
      await git('add', 'data.bin')
    } })
    expect(out).toMatch(/^Please check data\.bin yourself\. No problems found in the rest\.\n/)
  })

  it('names a new file that Git does not know, also when there is nothing else to review', async () => {
    const write = (cwd: string) => writeFile(join(cwd, 'new.ts'), 'export {}\n')
    const beside = await reviewEdit([], { prepare: write })
    expect(beside.out).toMatch(/^No problems found in the part reviewed\.\n\nNot reviewed: 1 new file\. Run git add to include it\.\n/)
    const alone = await reviewEdit([], { prepare: async (cwd, git) => {
      await git('checkout', '--', '.')
      await write(cwd)
    } })
    expect(alone.out).toMatch(/^No changes to review[^\n]*\n\nNot reviewed: 1 new file\. Run git add to include it\. Then run:\n {2}npx pulldemon review\n/)
    const added = await reviewEdit([], { prepare: async (cwd, git) => {
      await write(cwd)
      await git('add', 'new.ts')
    } })
    expect(added.out).toMatch(/^No problems found\.\n/)
    expect(added.out).not.toContain('Not reviewed')
  })

  it('names edits that a review of commits leaves out', async () => {
    const { out } = await reviewEdit([], { args: ['--base', 'main'], prepare: async (cwd, git) => {
      await git('switch', '-qc', 'feature')
      await git('commit', '-qam', 'change')
      await writeFile(join(cwd, 'README.md'), 'three\n')
    } })
    expect(out).toMatch(/^No problems found in the part reviewed\.\n\nNot reviewed: your uncommitted edits\. Commit them to include them\.\n/)
  })

  it('says nothing of the kind above a problem', async () => {
    const { code, out } = await reviewEdit([{ ...note, severity: 'high', confidence: 95 }])
    expect(out).toMatch(/^Fix 1 problem before you push\.\n/)
    expect(out).not.toContain('No problems found')
    expect(code).toBe(1)
  })

  it('keeps the same JSON, and is still never ready without checks', async () => {
    const { code, out } = await reviewEdit([], { args: ['--json'] })
    const json = JSON.parse(out)
    expect(json).toMatchObject({ verdict: 'review', ciStatus: 'missing', riskFlag: { label: 'CI unverified', reason: 'CI checks or required branch contexts are not verified for this diff.' } })
    expect(json).not.toHaveProperty('reading')
    expect(code).toBe(0)
  })
})

describe('the first line of a clean review', () => {
  const clean: ReviewReport = { problems: [], possible: [], notes: [], files: 2 }

  it.each<[string, Partial<ReviewReport>, string]>([
    ['the checks passed', { checks: { state: 'passed' } }, 'No problems found.'],
    ['nobody could read the checks', {}, 'No problems found.'],
    ['a check failed', { checks: { state: 'failed' } }, 'No problems found, but a check failed.'],
    ['a check failed, and Claude left out smaller ones', { checks: { state: 'failed' }, leftOutSmaller: true }, 'No important problems found, but a check failed. Claude left out smaller ones.'],
    ['a part was not read', { partial: { reason: 'The change is over 512 KB' }, leftOutSmaller: true }, 'Please read the rest yourself. No important problems found in the part reviewed.'],
    ['a part of the answer is missing', { lostAnswer: ['One finding could not be read'] }, 'Please run the review again. A part of it is missing.'],
    ['its last words are new to us', { unconfirmed: 'Claude finished, but we could not confirm the result.', words: 'The list is above.' }, 'Please read what the reviewer wrote.'],
    ['its last words are new to us, and we have none of them', { unconfirmed: 'Claude finished, but we could not confirm the result.' }, 'Please check this review yourself.'],
  ])('is true when %s', (_, extra, line) => {
    const text = renderTerminalReview({ report: { ...clean, ...extra }, target: { kind: 'pull request', number: 7 } })
    expect(text.split('\n\n')[0]!.replace('\n', ' ')).toBe(line)
    if (extra.leftOutSmaller)
      expect(text.replaceAll('\n', ' ')).toContain('Claude left out smaller ones.')
    if (extra.unconfirmed)
      expect(text).toContain(extra.unconfirmed)
  })
})
