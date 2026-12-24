import type { OpenThread } from '../src/core/follow.ts'
import type { AgentDriver, DriverRunContext } from '../src/drivers/types.ts'
import type { LocalReviewOptions } from '../src/local-review.ts'
import type { ReviewFindingProposal, SafeOutputProposal } from '../src/protocol.ts'
import type { FakeGitHub } from './fixtures/fake-github.ts'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { formatLocalReviewTerminalOutput, runLocalReview } from '../src/local-review.ts'
import { markPartialReview } from '../src/partial-review.ts'
import { findingFingerprint, readReviewResult } from '../src/review-format.ts'
import { err, ok } from '../src/types.ts'
import { fakeGitHub } from './fixtures/fake-github.ts'

const LIMIT_BUG = 'kilobytes < MAX_UPLOAD_BYTES'
const RETRY_BUG = 'while (true)'
// What Claude Code's own review says. It never gives a confidence, so its driver fills in 80.
const limit: ReviewFindingProposal = { summary: 'The limit counts bytes, but the value is in kilobytes.', proof: 'Large files pass.', severity: 'high', confidence: 80, path: 'src/upload.ts', line: 1 }
const retry: ReviewFindingProposal = { summary: 'The retry never stops.', proof: 'Nothing counts the attempts.', severity: 'high', confidence: 80, path: 'src/retry.ts', line: 2 }
const theirs: OpenThread = { id: '41', author: 'review-bot[bot]', text: 'This retries for ever.', url: 'https://github.com/acme/app/pull/7#discussion_r41', path: 'src/retry.ts', line: 2, replies: [{ author: 'someone', text: 'Both are fixed now.' }] }

let github: FakeGitHub

beforeEach(async () => {
  github = await fakeGitHub(
    { 'src/limits.ts': 'export const MAX_UPLOAD_BYTES = 1000\n', 'src/upload.ts': 'export const accepts = () => false\n', 'src/retry.ts': 'export {}\n' },
    {
      'src/upload.ts': `export const accepts = (kilobytes: number) => ${LIMIT_BUG}\n`,
      'src/retry.ts': `export async function retry(call: () => Promise<boolean>) {\n  ${RETRY_BUG}\n    if (await call()) return\n}\n`,
    },
  )
})

afterEach(() => github.remove())

function answerWith(answer: Partial<Extract<SafeOutputProposal, { type: 'post_review' }>>) {
  return ok({
    finalText: '',
    proposals: [{ type: 'post_review' as const, prNumber: 7, event: 'COMMENT' as const, body: '', comments: [], findings: [], ...answer }],
    usage: { inputTokens: 10, outputTokens: 5, costUsd: null },
  })
}

async function questions({ sandbox }: DriverRunContext) {
  return JSON.parse(await readFile(join(sandbox.workspaceDir, '.pulld-context.json'), 'utf8')) as {
    priorFindings?: { fingerprint: string, path: string }[]
    otherReviewers?: { id: string, path: string }[]
  }
}

/** Answers each question from the file itself. The faulty text decides, not what anybody claims. */
async function readFiles(turn: DriverRunContext) {
  const context = await questions(turn)
  const { sandbox } = turn
  const check = async (id: string, path: string) => {
    const text = await readFile(join(sandbox.workspaceDir, path), 'utf8')
    return { id, answer: text.includes(LIMIT_BUG) || text.includes(RETRY_BUG) ? 'still there' as const : 'gone' as const, line: 1 }
  }
  return answerWith({
    priorChecks: await Promise.all((context.priorFindings ?? []).map(({ fingerprint, path }) => check(fingerprint, path))),
    ...(context.otherReviewers ? { threadChecks: await Promise.all(context.otherReviewers.map(async ({ id, path }) => ({ ...await check(id, path), problem: 'The retry never stops' }))) } : {}),
  })
}

/** Reviews with a stand-in for Claude Code. `found` is the answer of its own review, `check` the answer to our questions. */
async function review(found: ReviewFindingProposal[], options: Partial<LocalReviewOptions> & { check?: AgentDriver['run'], own?: false } = {}) {
  const { check = readFiles, own, ...rest } = options
  const turns: { kind: 'own review' | 'our prompt', model: string | undefined, prompt: string, system: string, ids: string[], found: unknown }[] = []
  const turn = (kind: (typeof turns)[number]['kind'], run: AgentDriver['run']): AgentDriver['run'] => async (context) => {
    turns.push({ kind, model: context.model, prompt: context.userPrompt, system: context.systemPrompt, ids: (await questions(context)).priorFindings?.map(({ fingerprint }) => fingerprint) ?? [], found: await readFile(join(context.sandbox.workspaceDir, '.pulld-new-findings.json'), 'utf8').then(JSON.parse, () => undefined) })
    return run(context)
  }
  const result = await runLocalReview({
    prNumber: 7,
    post: true,
    preset: 'rapid',
    cwd: github.checkout,
    env: github.env,
    bwrapAvailable: true,
    drivers: [{
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'Fixture' }),
      ...(own === false ? {} : { review: turn('own review', async () => answerWith({ findings: found })) }),
      run: turn('our prompt', check),
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }],
    ...rest,
  })
  if (result._tag === 'Err')
    throw new Error(result.error.message)
  github.state.comments = await github.comments()
  const comment = github.state.comments.at(-1)!.body
  return { turns, result: result.value, comment, text: formatLocalReviewTerminalOutput(result.value), problems: readReviewResult(comment)?.problems }
}

/** The author fixes one problem and says that both are fixed. */
async function fixOneOfTwo(): Promise<string> {
  const sha = await github.commit({ 'src/upload.ts': 'export const accepts = (kilobytes: number) => kilobytes * 1024 < MAX_UPLOAD_BYTES\n' }, 'fix: both problems are fixed now')
  github.git(github.author, 'push', '-q', github.server, 'feature')
  await github.openPullRequest(sha)
  return sha
}

describe('earlier problems after Claude Code\'s own review', () => {
  it('finds one fixed and one left, although the author says that both are fixed', async () => {
    const first = await review([limit, retry])
    expect(first.turns.map(turn => turn.kind)).toEqual(['own review'])
    expect(first.comment).toContain('🔴 **Fix 2 problems before you merge.**')

    const sha = await fixOneOfTwo()
    // Its own review says nothing about either problem.
    const second = await review([], { followProblems: true, collectThreads: async () => ({ author: 'someone', threads: [theirs] }) })
    expect(second.turns.map(turn => turn.kind)).toEqual(['own review', 'our prompt'])
    expect(second.comment).toContain('🔴 **Fix 1 problem before you merge.**')
    expect(second.comment).toContain('**The retry never stops.**')
    // The proof is the line that stops the fault now.
    expect(second.comment).toContain(`~~The limit counts bytes, but the value is in kilobytes.~~ Fixed as of [\`${sha.slice(0, 7)}\`](https://github.com/acme/app/commit/${sha}). See [\`upload.ts:1\`](https://github.com/acme/app/blob/${sha}/src/upload.ts#L1).`)
    expect(second.comment).toContain('**Still there:** The retry never stops. See [review-bot](https://github.com/acme/app/pull/7#discussion_r41).')
    expect(second.problems).toMatchObject([{ path: 'src/retry.ts', state: 'open' }, { path: 'src/upload.ts', state: 'fixed', commit: sha }])
    expect(second.text.replaceAll(/\s+/g, ' ')).toContain('Fixed: The limit counts bytes, but the value is in kilobytes. See src/upload.ts:1.')
    expect(second.result).toMatchObject({ verdict: 'blocked', usage: { inputTokens: 20, outputTokens: 10 } })
  })

  it('asks only about the earlier problems, with a smaller model', async () => {
    await review([limit])
    await fixOneOfTwo()
    const lines: string[] = []
    const { turns: [own, check] } = await review([], { onProgress: line => lines.push(line) })
    // The second turn is not the security check, so it must not say so.
    expect(lines).toEqual([expect.stringMatching(/^Reading /), expect.stringMatching(/^Reviewing 2 changed files/), 'Checking the earlier problems. This can take up to 6 more minutes.'])
    expect(own!.model).toBeUndefined()
    expect(check!.model).toBe('claude-sonnet-5-5')
    expect(check!.prompt).toContain('priorFindings')
    // A real agent mistyped two of 13 ids with 64 characters. It then counts as no answer.
    expect(check!.ids).toEqual([expect.stringMatching(/^[a-f\d]{8}$/)])
    expect(check!.prompt).not.toContain('otherReviewers')
    expect(`${check!.system}${check!.prompt}`).not.toMatch(/valueSignals|visionFit|confidence/)
    // A person who chose a model gets that model.
    expect((await review([limit], { model: 'claude-opus-5-5' })).turns.map(turn => turn.model)).toEqual(['claude-opus-5-5'])
  })

  it('asks when only another reviewer has something open', async () => {
    const { turns, comment } = await review([], { followProblems: true, collectThreads: async () => ({ author: 'someone', threads: [theirs] }) })
    expect(turns.map(turn => turn.kind)).toEqual(['own review', 'our prompt'])
    expect(turns[1]!.prompt).toContain('otherReviewers')
    expect(comment).toContain('🟡 **Please check 1 problem from another reviewer.**')
  })

  it.each<[string, AgentDriver['run'], string]>([
    ['reaches the plan limit', async () => err({ _tag: 'Capacity', message: 'Usage limit reached.', limitConfirmed: true }), 'Usage limit reached.'],
    ['fails', async () => err({ _tag: 'Permanent', message: 'The model is gone.' }), 'The model is gone.'],
    ['gives an answer with a gap', async (turn) => {
      const { findings } = markPartialReview({ event: 'COMMENT', findings: [] }, 'One answer could not be read.')
      return answerWith({ findings, priorChecks: (await questions(turn)).priorFindings!.map(({ fingerprint }) => ({ id: fingerprint, answer: 'gone' as const })) })
    }, 'One answer could not be read.'],
  ])('keeps the finished review and the open problem when the extra turn %s', async (_name, check, message) => {
    await review([limit])
    await fixOneOfTwo()
    const { comment, problems, result } = await review([], { check, followProblems: true, collectThreads: async () => ({ author: 'someone', threads: [theirs] }) })
    expect(comment).toContain('🟡 **Please check 1 earlier problem.**')
    expect(comment).toContain('Not checked on this commit: The limit counts bytes, but the value is in kilobytes.')
    expect(comment).toContain('The comments of other reviewers were not checked.')
    expect(comment).not.toMatch(/\bfixed\b/i)
    expect(problems).toMatchObject([{ state: 'not checked' }])
    expect(result.warnings?.join(' ')).toContain(message)
    // The next review asks again.
    expect((await review([])).comment).toMatch(/Fixed as of /)
  })

  describe('when its own review finds an open problem again in other words', () => {
    // A real run did this on every push, because its own review never sees the earlier words.
    const reworded = { ...retry, summary: 'A failing call is repeated for ever.', proof: 'The loop has no limit.', line: 3 }
    const sameAs = (finding: ReviewFindingProposal, answer: 'still there' | 'gone' = 'still there'): AgentDriver['run'] => async turn => answerWith({
      priorChecks: (await questions(turn)).priorFindings!.map(({ fingerprint, path }) => ({ id: fingerprint, answer: path === reworded.path ? answer : 'gone' as const, line: 3, sameAs: findingFingerprint({ ...finding, summary: finding.summary }).slice(0, 8) })),
    })

    it('shows it once, with its first id and the new words', async () => {
      const first = await review([limit, retry])
      await fixOneOfTwo()
      const { comment, problems, turns } = await review([reworded], { check: sameAs(reworded) })
      expect(comment).toContain('🔴 **Fix 1 problem before you merge.**')
      expect(comment).toContain('**A failing call is repeated for ever.**')
      expect(comment).toMatch(/Fixed as of /)
      expect(problems?.find(problem => problem.path === retry.path)?.id).toBe(first.problems?.find(problem => problem.path === retry.path)?.id)
      expect(turns[1]!.found).toMatchObject([{ id: expect.stringMatching(/^[a-f\d]{8}$/), path: retry.path, summary: expect.stringContaining('A failing call') }])
    })

    it.each<[string, ReviewFindingProposal, AgentDriver['run']]>([
      ['the other finding is in another file', { ...reworded, path: 'src/upload.ts' }, sameAs({ ...reworded, path: 'src/upload.ts' })],
      ['the reviewer names a finding that does not exist', reworded, sameAs({ ...reworded, summary: 'Something else' })],
      ['the reviewer says that the old one is gone', { ...reworded, line: 30 }, sameAs({ ...reworded, line: 30 }, 'gone')],
    ])('keeps both apart when %s', async (_name, finding, check) => {
      await review([retry])
      await fixOneOfTwo()
      const { problems } = await review([finding], { check })
      expect(problems).toHaveLength(2)
    })
  })

  it('shows no proof line that the file does not have', async () => {
    await review([limit])
    await fixOneOfTwo()
    const { comment, problems } = await review([], { check: async turn => answerWith({ priorChecks: (await questions(turn)).priorFindings!.map(({ fingerprint }) => ({ id: fingerprint, answer: 'gone' as const, line: 161 })) }) })
    expect(problems).toMatchObject([{ state: 'fixed' }])
    expect(comment).toMatch(/Fixed as of \[[^\n]+\)\.\n/)
    // A commit number can hold these digits by chance, so look only where a line stands.
    expect(comment).not.toMatch(/#L161|:161\b/)
    expect(problems?.[0]?.proofLine).toBeUndefined()
  })

  it('does not believe an empty answer', async () => {
    await review([limit])
    await fixOneOfTwo()
    const { comment } = await review([], { check: async () => answerWith({}) })
    expect(comment).toContain('🔴 **Fix 1 problem before you merge.**')
    expect(comment).toContain('We could not tell if this is fixed.')
    expect(comment).not.toMatch(/Fixed as of /)
  })

  it('asks in the review itself when the agent has no review of its own', async () => {
    await review([], { own: false, check: async () => answerWith({ findings: [limit] }) })
    await fixOneOfTwo()
    const { turns, comment } = await review([], { own: false })
    expect(turns).toHaveLength(1)
    expect(turns[0]!.prompt).toContain('priorFindings')
    expect(comment).toMatch(/Fixed as of /)
  })
})
