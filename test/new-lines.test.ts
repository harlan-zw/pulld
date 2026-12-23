import type { ReviewResult } from '../src/core/result.ts'
import type { AgentDriver } from '../src/drivers/types.ts'
import type { PriorCheck, ReviewFindingProposal, SafeOutputProposal } from '../src/protocol.ts'
import type { FourAxisClassification } from '../src/types.ts'
import type { FakeGitHub, Files } from './fixtures/fake-github.ts'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { formatResultMarker, readResultMarker } from '../src/core/result.ts'
import { runLocalReview } from '../src/local-review.ts'
import { findNewLines, keepHigherRisk, MAX_SMALL_REVIEWS } from '../src/new-lines.ts'
import { findingFingerprint, readReviewResult } from '../src/review-format.ts'
import { err, ok } from '../src/types.ts'
import { fakeGitHub } from './fixtures/fake-github.ts'

const lines = (name: string, count = 60) => Array.from({ length: count }, (_, index) => `export const ${name}${index} = ${index}\n`).join('')
const BUG: ReviewFindingProposal = { summary: 'The limit counts bytes, but the value is in kilobytes', proof: 'It is a number of bytes.', fix: 'Multiply it.', severity: 'high', confidence: 95, path: 'src/first.ts', line: 3 }
const id = findingFingerprint(BUG)

let github: FakeGitHub
let last: string

beforeEach(async () => {
  github = await fakeGitHub({ 'src/base.ts': 'export {}\n', 'AGENTS.md': 'Be kind.\n', '.pulld.yaml': 'preset: rapid\n' }, { 'src/first.ts': lines('first'), 'test/first.test.ts': lines('test') })
  last = github.headSha
})
afterEach(() => github.remove())

/** What GitHub answers when somebody compares two commits of the pull request. */
async function connect(from: string, to: string, changes: Record<string, unknown> = {}) {
  const path = `repos/acme/app/compare/${from}...${to}`
  const commits = github.git(github.author, 'rev-list', '--reverse', '--parents', `${from}..${to}`).split('\n').filter(Boolean).map(line => ({ sha: line.split(' ')[0], parents: line.split(' ').slice(1).map(sha => ({ sha })) }))
  const names = github.git(github.author, 'diff', '--name-only', from, to).split('\n').filter(Boolean)
  github.state.api[path] = { status: 'ahead', ahead_by: commits.length, behind_by: 0, total_commits: commits.length, commits, files: names.map(filename => ({ filename, status: 'modified' })), ...changes }
  github.state.diff[path] = `${github.git(github.author, 'diff', from, to)}\n`
  await github.save()
}

async function push(files: Files, changes?: Record<string, unknown>, upload = true) {
  github.state.comments = await github.comments()
  const sha = await github.commit(files, 'feat: more')
  if (upload)
    github.git(github.author, 'push', '-q', github.server, 'HEAD:feature')
  await github.openPullRequest(sha)
  await connect(last, sha, changes)
  last = sha
  return sha
}

interface Turn { patch: string, whole: string | undefined, context: Record<string, unknown>, prompt: string }

async function review(answer: Partial<Extract<SafeOutputProposal, { type: 'post_review' }>> = {}, options: Record<string, unknown> = {}) {
  const turns: Turn[] = []
  const driver: AgentDriver = {
    id: 'claude',
    probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'Fixture' }),
    run: async ({ userPrompt, sandbox }) => {
      const read = (name: string) => readFile(join(sandbox.workspaceDir, name), 'utf8').catch(() => undefined)
      turns.push({ prompt: userPrompt, patch: await read('.pulld-diff.patch') ?? '', whole: await read('.pulld-whole.patch'), context: JSON.parse(await read('.pulld-context.json') ?? '{}') })
      return ok({ finalText: '', proposals: [{ type: 'post_review', prNumber: 7, event: 'COMMENT', body: 'Adds a list.', comments: [], worth: 4, value: 80, visionFit: 'Aligned', scopeFit: 'Focused', findings: [], ...answer }] })
    },
    resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
  }
  const result = await runLocalReview({ prNumber: 7, post: true, newLines: true, cwd: github.checkout, env: github.env, bwrapAvailable: true, drivers: [driver], ...options })
  if (result._tag === 'Err')
    throw new Error(result.error.message)
  const [comment] = await github.comments()
  return { value: result.value, turns, turn: turns[0]!, body: comment?.body ?? '', stored: readReviewResult(comment?.body ?? '') }
}

const isSmall = ({ turn }: { turn: Turn }) => turn.whole !== undefined && !turn.patch.includes('first0')

describe('a review of the new lines only', () => {
  it('gives the reviewer the new lines, the whole files and the whole patch beside them', async () => {
    const first = await review()
    expect(isSmall(first)).toBe(false)
    expect(first.turn.whole).toBeUndefined()

    const since = last
    await push({ 'src/second.ts': lines('second') })
    const second = await review()
    expect(second.turn.patch).toContain('second0')
    expect(second.turn.patch).not.toContain('first0')
    expect(second.turn.whole).toContain('first0')
    expect(second.turn.context).toMatchObject({ newLinesSince: since })
    expect(second.turn.prompt).toContain('.pulld-whole.patch')
    expect(second.turn.prompt.length).toBeLessThan(first.turn.prompt.length + 900)
    expect(second.value.report?.newLines).toEqual({ since, fullAt: since })
    expect(second.stored).toMatchObject({ full: { commit: since, since: 1 } })
    // The comment still counts every changed file of the pull request.
    expect(second.value.report?.files).toBe(3)
  })

  it('stays off when nobody asked for it', async () => {
    await review()
    await push({ 'src/second.ts': lines('second') })
    expect(isSmall(await review({}, { newLines: false }))).toBe(false)
  })

  it('reads the whole change again after a set number of small reviews', async () => {
    await review()
    for (let index = 1; index <= MAX_SMALL_REVIEWS; index++) {
      await push({ [`src/more${index}.ts`]: `export const more${index} = 1\n` })
      expect(isSmall(await review())).toBe(true)
    }
    const sha = await push({ 'src/last.ts': 'export {}\n' })
    const whole = await review()
    expect(isSmall(whole)).toBe(false)
    expect(whole.stored).toMatchObject({ full: { commit: sha, since: 0 } })
  })
})

describe('a small review never makes an earlier result cleaner', () => {
  it.each([
    ['is silent', undefined],
    ['cannot tell', [{ id, answer: 'cannot tell' }]],
    ['says that it is still there', [{ id, answer: 'still there' }]],
  ] as [string, PriorCheck[] | undefined][])('keeps an earlier problem when the reviewer %s', async (_name, priorChecks) => {
    await review({ findings: [BUG], event: 'REQUEST_CHANGES' })
    await push({ 'src/second.ts': lines('second') })
    const small = await review({ ...(priorChecks ? { priorChecks } : {}) })
    expect(isSmall(small)).toBe(true)
    expect(small.turn.context).toMatchObject({ priorFindings: [{ fingerprint: id }] })
    expect(small.value.verdict).toBe('blocked')
    expect(small.stored).toMatchObject({ result: 'blocked', problems: [{ id, state: 'open' }] })
    expect(small.body).not.toMatch(/fixed|no problems/i)
  })

  it('closes an earlier problem only with the answer "gone"', async () => {
    await review({ findings: [BUG], event: 'REQUEST_CHANGES' })
    await push({ 'src/second.ts': lines('second') })
    const small = await review({ priorChecks: [{ id, answer: 'gone', line: 3 }] })
    expect(isSmall(small)).toBe(true)
    expect(small.stored).toMatchObject({ problems: [{ id, state: 'fixed' }] })
  })

  it('believes "gone" without a line only for a file with new lines', async () => {
    await review({ findings: [BUG], event: 'REQUEST_CHANGES' })
    await push({ 'src/second.ts': lines('second') })
    const elsewhere = await review({ priorChecks: [{ id, answer: 'gone' }] })
    expect(isSmall(elsewhere)).toBe(true)
    expect(elsewhere.stored).toMatchObject({ result: 'blocked', problems: [{ id, state: 'open' }] })

    await push({ 'src/first.ts': `${lines('first')}export const fixed = true\n` })
    const there = await review({ priorChecks: [{ id, answer: 'gone' }] })
    expect(isSmall(there)).toBe(true)
    expect(there.stored).toMatchObject({ problems: [{ id, state: 'fixed' }] })
  })

  it.each([
    ['is silent', undefined],
    ['cannot tell', [{ id, answer: 'cannot tell' }]],
  ] as [string, PriorCheck[] | undefined][])('asks again about a problem that nobody checked last time, and stays unclear when the reviewer %s', async (_name, priorChecks) => {
    await review({ findings: [BUG], event: 'REQUEST_CHANGES' })
    await push({ 'src/second.ts': lines('second') })
    // The last review got no answer, for example from a reviewer that does not know the question.
    const [comment] = github.state.comments
    const last = readResultMarker(comment!.body)!
    comment!.body = comment!.body.replace(/<!-- pulld:result:v1:.* -->/, formatResultMarker({ ...last, result: 'review', problems: last.problems.map(problem => ({ ...problem, state: 'not checked' })) }))
    await github.save()

    const small = await review({ ...(priorChecks ? { priorChecks } : {}) })
    expect(isSmall(small)).toBe(true)
    expect(small.turn.context).toMatchObject({ priorFindings: [{ fingerprint: id }] })
    expect(small.value.outcome).not.toBe('clear')
    expect(small.value.verdict).not.toBe('ready')
    expect(small.stored?.problems.map(problem => problem.id)).toEqual([id])
    expect(small.stored?.problems[0]!.state).not.toBe('fixed')
  })

  it('reads everything again when the last reviewer asked for changes and named no problem', async () => {
    await review({ event: 'REQUEST_CHANGES' })
    await push({ 'src/second.ts': lines('second') })
    expect(isSmall(await review())).toBe(false)
  })

  it('reads everything again after a review that doubted the change itself', async () => {
    await review({ visionFit: 'Misaligned' })
    await push({ 'src/second.ts': lines('second') })
    expect(isSmall(await review())).toBe(false)
  })

  it('keeps the higher risk of the last review', async () => {
    // Opening a commit writes the usual settings again, so set these after each push.
    const requireRating = async () => {
      github.state.api[`repos/acme/app/contents/.pulld.yaml?ref=${github.baseSha}`] = { type: 'file', encoding: 'base64', content: btoa('preset: rapid\nclassifierMode: enforce\n') }
      await github.save()
    }
    await requireRating()
    const rate = (level: 'low' | 'high'): FourAxisClassification => ({ risk: { level, reason: level === 'high' ? 'It drops a table.' : 'A small list.' }, architecture: { status: 'preserved', reason: 'Fine.' }, decisions: { needsHuman: false } })
    const first = await review({ classification: rate('high') })
    expect(first.stored?.risk).not.toBe('Contained')
    await push({ 'src/second.ts': lines('second') })
    await requireRating()
    const small = await review({ classification: rate('low') })
    expect(isSmall(small)).toBe(true)
    expect(small.stored?.risk).toBe(first.stored?.risk)
    expect(small.value.verdict).toBe(first.value.verdict)
    expect(small.value.verdict).not.toBe('ready')
  })

  it('takes no judgement of the whole change from a few lines, except an objection', async () => {
    await review({ worth: 4, value: 80 })
    await push({ 'src/second.ts': lines('second') })
    const small = await review({ worth: 1, value: 15 })
    expect(isSmall(small)).toBe(true)
    expect(small.stored?.value).toBe(80)
    await push({ 'src/third.ts': 'export {}\n' })
    expect((await review({ visionFit: 'Misaligned' })).value.verdict).toBe('dismiss')
  })

  it('keeps the description of the whole change', async () => {
    const first = await review({ body: 'Adds the first list and its test.' })
    await push({ 'src/second.ts': lines('second') })
    const small = await review({ body: 'Adds a second list.' })
    expect(first.value.report?.change).toBe('Adds the first list and its test.')
    expect(small.value.report?.change).toBe('Adds the first list and its test.')
  })

  it('still warns about a file from the first push', async () => {
    await push({ '.github/workflows/release.yml': 'on: push\npermissions: write-all\n' })
    const first = await review()
    await push({ 'src/second.ts': lines('second') })
    const small = await review()
    expect(isSmall(small)).toBe(true)
    expect(small.value.report?.read?.path).toBe(first.value.report?.read?.path)
    expect(small.value.verdict).not.toBe('ready')
  })
})

describe('the whole change is read again', () => {
  const cases: [string, () => Promise<unknown>, Record<string, unknown>?][] = [
    ['when a person deleted the comment', async () => {
      await push({ 'src/second.ts': lines('second') })
      github.state.comments = []
      await github.save()
    }],
    ['when somebody edited our result', async () => {
      await push({ 'src/second.ts': lines('second') })
      github.state.comments[0]!.body = github.state.comments[0]!.body.replace(/pulld:result:v1:[^ ]+/, 'pulld:result:v1:e30=')
      await github.save()
    }],
    ['after a force push that dropped the old commit', () => push({ 'src/second.ts': lines('second') }, { status: 'diverged', behind_by: 2 })],
    ['when GitHub no longer knows the old commit', async () => {
      const from = last
      const to = await push({ 'src/second.ts': lines('second') })
      delete github.state.api[`repos/acme/app/compare/${from}...${to}`]
      await github.save()
    }],
    ['after a merge of the main branch', () => push({ 'src/second.ts': lines('second') }, { commits: [{ sha: 'a'.repeat(40), parents: [{ sha: 'b' }, { sha: 'c' }] }] })],
    ['when GitHub did not list every new commit', () => push({ 'src/second.ts': lines('second') }, { total_commits: 300 })],
    ['when the new lines change a rule file', () => push({ 'AGENTS.md': 'Be strict.\n' })],
    ['when the new lines change the settings', () => push({ '.pulld.yaml': 'preset: strict\n' })],
    ['when the new lines are most of the change', () => push({ 'src/second.ts': lines('second', 400) })],
    ['when the review uses another preset', () => push({ 'src/second.ts': lines('second') }), { preset: 'strict' }],
    ['when the review uses another model', () => push({ 'src/second.ts': lines('second') }), { model: 'claude-other' }],
  ]
  it.each(cases)('%s', async (_name, change, options = {}) => {
    // Without the setting of the repository, --preset decides.
    if ('preset' in options)
      github.state.api[`repos/acme/app/contents/.pulld.yaml?ref=${github.baseSha}`] = { type: 'file', encoding: 'base64', content: '' }
    await github.save()
    await review()
    await change()
    const again = await review({}, options)
    expect(isSmall(again)).toBe(false)
    expect(again.turn.patch).toContain('first0')
    expect(again.value.report?.newLines).toBeUndefined()
  })

  it('when the files of the new commit cannot be downloaded', async () => {
    await review()
    await push({ 'src/second.ts': lines('second') }, undefined, false)
    const again = await review()
    expect(isSmall(again)).toBe(false)
    expect(again.turn.patch).toContain('first0')
    expect(again.turn.prompt).not.toContain('.pulld-whole.patch')
    // The next push cannot build on a review that saw no files.
    expect(again.stored?.full).toBeUndefined()
  })

  it('when the rules on the base branch changed', async () => {
    await review()
    await push({ 'src/second.ts': lines('second') })
    github.state.api[`repos/acme/app/contents/AGENTS.md?ref=${github.baseSha}`] = { type: 'file', encoding: 'base64', content: btoa('Be strict.\n') }
    await github.save()
    expect(isSmall(await review())).toBe(false)
  })

  it('when the pull request targets another branch', async () => {
    await review()
    await push({ 'src/second.ts': lines('second') })
    const pull = github.state.api['repos/acme/app/pulls/7'] as { base: { ref: string } }
    pull.base.ref = 'next'
    github.state.api['repos/acme/app/rules/branches/next?per_page=100'] = []
    github.state.api['repos/acme/app/branches/next'] = { protection: { enabled: false } }
    await github.save()
    expect(isSmall(await review())).toBe(false)
  })

  it('after a review that read only a part', async () => {
    await push({ 'src/huge.ts': lines('huge', 6000) })
    expect((await review()).stored).toMatchObject({ partial: true })
    await push({ 'src/second.ts': lines('second') })
    const again = await review()
    expect(again.turn.whole).toBeUndefined()
    expect(again.stored).toMatchObject({ partial: true })
  })
})

describe('what a small review may build on', () => {
  const [OLD, NEW, SETTINGS] = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(64)]
  const complete: ReviewResult = { result: 'ready', problems: [], settings: SETTINGS, full: { commit: OLD, since: 0 } }
  const write = (result: ReviewResult, sha = OLD) => `<!-- pulld:cli-review:pr-7 -->\n<!-- pulld:reviewed-sha:${sha} -->\n<!-- pulld:reviewed-base:main -->\n${formatResultMarker(result)}\nText`
  const files = [{ filename: 'src/a.ts' }]

  const find = (options: { comment?: string, json?: Record<string, unknown>, clean?: (patch: string) => string | undefined } = {}) => findNewLines({
    comment: options.comment ?? write(complete),
    baseRef: 'main',
    headSha: NEW,
    settings: SETTINGS,
    wholePatch: 'x'.repeat(1000),
    compare: async () => ({ json: { status: 'ahead', behind_by: 0, total_commits: 1, commits: [{ parents: [{}] }], files, ...options.json }, patch: '+new line\n' }),
    clean: options.clean ?? (patch => patch),
    isRuleFile: path => path === 'AGENTS.md',
  })

  it('accepts a complete review with a few new commits on top', async () => {
    expect(await find()).toMatchObject({ since: OLD, fullAt: OLD, count: 1, patch: '+new line\n' })
  })

  it.each([
    ['an unfinished one', write({ ...complete, result: 'reviewing' })],
    ['a partial one', write({ ...complete, partial: true })],
    ['one whose list of problems was cut', write({ ...complete, omitted: 1 })],
    ['one from before this feature', write({ result: 'ready', problems: [], settings: SETTINGS })],
    ['one of this very commit', write(complete, NEW)],
    ['marks that somebody wrote below the visible text', `Text\n${write(complete)}`],
    ['no comment at all', ''],
  ])('refuses %s', async (_name, comment) => {
    expect(await find({ comment })).toBeUndefined()
  })

  it('refuses what GitHub may have cut, and a rule file under its old name', async () => {
    expect(await find({ json: { files: Array.from({ length: 300 }).fill(files[0]) } })).toBeUndefined()
    expect(await find({ json: { files: [{ filename: 'docs/old.md', previous_filename: 'AGENTS.md' }] } })).toBeUndefined()
    expect(await find({ json: { files: undefined } })).toBeUndefined()
  })

  it('refuses new lines that hold a secret file', async () => {
    expect(await find({ clean: () => undefined })).toBeUndefined()
  })

  it('says so when the new commits change no line', async () => {
    expect(await find({ clean: () => '\n' })).toMatchObject({ patch: '# No line changed since the last review.\n' })
  })

  it('raises a risk and never lowers one', () => {
    const last = (risk: ReviewResult['risk']): ReviewResult => ({ ...complete, ...(risk ? { risk } : {}), riskReasons: ['It drops a table.'] })
    expect(keepHigherRisk({ _tag: 'Contained' }, last('Sensitive'))).toEqual({ _tag: 'Sensitive', reason: 'It drops a table.' })
    expect(keepHigherRisk({ _tag: 'Sensitive', reason: 'New.' }, last('Reviewable'))).toEqual({ _tag: 'Sensitive', reason: 'New.' })
    expect(keepHigherRisk({ _tag: 'Contained' }, last(undefined))).toEqual({ _tag: 'Contained' })
  })
})
