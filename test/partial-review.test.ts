import type { AgentDriver, DriverRunContext } from '../src/drivers/types.ts'
import type { SafeOutputProposal } from '../src/protocol.ts'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../src/cli.ts'
import { finishAssistantTurn, runReviewTurn } from '../src/drivers/review.ts'
import { isPartialReview, markPartialReview, takePartialMark } from '../src/partial-review.ts'
import { err, ok } from '../src/types.ts'

const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true })
})

type Review = Extract<SafeOutputProposal, { type: 'post_review' }>

const finding = { summary: 'Fee is charged twice', proof: 'Two calls.', severity: 'medium' as const, confidence: 70 }
const reason = 'One finding could not be read: "Auth is bypassed".'
const whole: Review = { type: 'post_review', prNumber: 1, event: 'APPROVE', body: '', comments: [], findings: [finding] }
const veto: Review = { ...whole, event: 'REQUEST_CHANGES' }

it.each<{ name: string, review: Review, event: Review['event'] }>([
  { name: 'an approval', review: whole, event: 'COMMENT' },
  { name: 'a review without findings', review: { type: 'post_review', prNumber: 1, event: 'APPROVE', body: '', comments: [] }, event: 'COMMENT' },
  { name: 'a request for changes', review: veto, event: 'REQUEST_CHANGES' },
])('marks $name, and gives back what the reviewer said', ({ review, event }) => {
  const marked = markPartialReview(review, reason)
  // An Action that does not know the mark fails its check on this event.
  expect(marked.event).toBe('REQUEST_CHANGES')
  expect(isPartialReview(marked.findings)).toBe(true)
  expect(takePartialMark(marked)).toEqual({ review: { findings: [], ...review, event }, reason })
  expect(isPartialReview(review.findings)).toBe(false)
  expect(takePartialMark(review)).toEqual({ review })
})

// An agent wrote each fault. Only the local review reads the mark today, so every other route refuses these answers.
describe('an answer that we cannot read in full', () => {
  const place = { path: 'src/fee.ts', line: 9 }
  const other = { ...finding, ...place, summary: 'Auth is bypassed' }
  const block = (fields: Record<string, unknown>) => `Done.\n\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [{ ...whole, ...fields }] })}\n\`\`\``
  async function read(finalText: string, allowPartialReview: boolean, messages = [finalText]) {
    const context: DriverRunContext = {
      job: { id: 'job', repo: { owner: 'acme', name: 'app', headSha: 'a', prNumber: 1 }, trigger: 'pr_review', trustTier: 'untrusted', prompt: '', backend: 'auto', allowedOutputs: ['post_review'], limits: { timeoutSec: 60 } },
      trustTier: 'untrusted',
      round: 1,
      systemPrompt: '',
      userPrompt: '',
      sandbox: { workspaceDir: tmpdir(), agentConfigDir: tmpdir(), mcps: {} },
      signal: new AbortController().signal,
      onEvent: () => {},
      allowPartialReview,
    }
    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async context => finishAssistantTurn(context, { finalText }, messages),
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }
    return runReviewTurn(driver, context, 1, { freshContext: async () => ok(context) })
  }
  /** What the local review shows. Every other route must refuse the same answer. */
  async function readLocal(fields: Record<string, unknown>) {
    expect(await read(block(fields), false)).toMatchObject({ _tag: 'Err' })
    const result = await read(block(fields), true)
    if (result._tag === 'Err')
      throw new Error(result.error.message)
    const { review, reason } = takePartialMark(result.value.review)
    return { event: review.event, findings: review.findings, reason }
  }

  it.each<[string, Record<string, unknown>]>([
    ['an unknown severity', { severity: 'urgent' }],
    ['a confidence that is not a number', { confidence: 'high' }],
    ['no proof', { proof: null }],
    ['a line that is not a number', { line: '12' }],
    ['a path outside the repository', { path: '../secret' }],
    ['text that we cannot cut safely', { proof: 'x'.repeat(2_100) }],
  ])('leaves out a finding with %s, and names it', async (_name, fault) => {
    expect(await readLocal({ findings: [finding, { ...other, ...fault }] }))
      .toEqual({ event: 'COMMENT', findings: [finding], reason: '1 problem could not be read in full: "Auth is bypassed".' })
  })

  // An unknown field can hold a verdict or a second problem. The finding stays, and the reader sees the text.
  const words = (length: number) => 'word '.repeat(length / 5).trim()
  it.each<[string, Record<string, unknown>, string]>([
    ['a second path', { file: 'src/db.ts' }, 'file: src/db.ts'],
    ['an unknown text', { also: 'src/db.ts:9 has an SQL injection too.' }, 'also: src/db.ts:9 has an SQL injection too'],
    ['a second spelling of a known field', { Severity: 'critical' }, 'Severity: critical'],
    ['a blocking mark', { blocking: true }, 'blocking: true'],
    ['a verdict in an object', { extra: { event: 'REQUEST_CHANGES' } }, 'extra: {"event":"REQUEST_CHANGES"}'],
    ['two unknown fields', { id: 'P0', tag: 5 }, 'id: P0, tag: 5'],
    ['a long text', { note: words(200) }, `note: ${words(155)}…`],
    ['a token in a long field name', { [`${'a'.repeat(20)} ghp_${'Ab1'.repeat(12)}`]: 1 }, `${'a'.repeat(20)} ghp_***: 1`],
    ['a long text that we cannot cut safely', { note: 'x'.repeat(200) }, 'note: a long text'],
  ])('keeps a finding with %s, and shows the text', async (_name, fields, text) => {
    expect(await readLocal({ findings: [finding, { ...other, ...fields }] }))
      .toEqual({ event: 'COMMENT', findings: [finding, other], reason: `In "Auth is bypassed", this could not be read: ${text}.` })
  })

  it.each<[string, Record<string, unknown>]>([
    ['a classification in plain words', { classification: { risk: 'low', architecture: 'preserved' } }],
    ['a classification with other words', { classification: { risk: { level: 'low blast radius', reason: 'x' }, architecture: { status: 'keeps every invariant', reason: 'x' }, decisions: { needsHuman: false, hasUnverifiedAssumptions: false } } }],
    ['a value with a scale', { value: '74/100' }],
    ['a value out of range', { value: 101 }],
    ['a sentence about the vision', { visionFit: 'Fits the vision of this project' }],
    ['a sentence about the scope', { scopeFit: 'One small change to the fee, nothing else' }],
    ['an unknown field', { decision: 'A maintainer must decide.' }],
  ])('shows the findings beside %s', async (_name, fields) => {
    const [name, value] = Object.entries(fields)[0]!
    const { event, findings, reason } = await readLocal(fields)
    expect({ event, findings }).toEqual({ event: 'COMMENT', findings: [finding] })
    expect(reason).toMatch(new RegExp(`^A part of the review could not be read: ${name}: `))
    expect(reason).toContain((typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 60))
  })

  it.each<[string, unknown, string]>([
    ['another name for its title', { title: 'Auth is bypassed', severity: 'critical', confidence: 99 }, '"Auth is bypassed"'],
    ['plain text', 'Auth is bypassed in src/auth.ts', '"Auth is bypassed in src/auth.ts"'],
    ['no title at all', { proof: 'Empty token passes.', severity: 'high' }, '"{"proof":"Empty token passes.", "severity":"high"}"'],
    ['a title that we cannot cut safely', { summary: 'x'.repeat(130), severity: 'high' }, 'a long title'],
  ])('names a finding with %s', async (_name, broken, title) => {
    expect((await readLocal({ findings: [finding, broken] })).reason).toBe(`1 problem could not be read in full: ${title}.`)
  })

  it('names ten findings at most, and starts with the most severe one', async () => {
    const broken = Array.from({ length: 11 }, (_, i) => ({ ...other, summary: `Problem ${i}`, severity: 'minor' }))
    const { reason } = await readLocal({ findings: [...broken, { ...other, severity: 'CRITICAL' }] })
    expect(reason).toBe(`12 problems could not be read in full: "Auth is bypassed", ${broken.slice(0, 9).map(({ summary }) => `"${summary}"`).join(', ')} and 2 more.`)
  })

  it('starts with the unknown field that can block', async () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ ...finding, summary: `Problem ${i}`, category: 'bug' }))
    const { reason } = await readLocal({ findings: [...many, { ...other, mustFix: true }] })
    expect(reason).toMatch(/^In "Auth is bypassed", this could not be read: mustFix: true\.\nIn "Problem 0"/)
    expect(reason).toMatch(/In "Problem 8", this could not be read: category: bug\.\n11 more problems have a field that could not be read\.$/)
  })

  // The protocol allows 100 findings, and the notice is one of them.
  it('shows the most severe findings when there are more than 100', async () => {
    const many = Array.from({ length: 99 }, (_, i) => ({ ...finding, summary: `Problem ${i}` }))
    expect(await readLocal({ findings: [{ ...finding, summary: 'Small one', severity: 'low' }, ...many, { ...other, severity: 'urgent' }, finding] }))
      .toEqual({ event: 'COMMENT', findings: many, reason: '1 problem could not be read in full: "Auth is bypassed".\n2 problems are not shown, because the limit is 99: "Fee is charged twice", "Small one".' })
  })

  // The text can hold a warning that the review does not.
  const beside = (proposal: Record<string, unknown>, findings: unknown[] = [finding]) => `\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [{ ...whole, findings }, proposal] })}\n\`\`\``
  it.each<[string, Record<string, unknown>, string]>([
    ['a comment without a number', { type: 'comment', body: 'Do not merge. Auth is bypassed.' }, 'comment: Do not merge. Auth is bypassed'],
    ['an issue without a title', { type: 'create_issue', body: 'Auth is bypassed' }, 'create_issue: Auth is bypassed'],
    ['a comment that this job does not allow', { type: 'comment', target: 'pr', number: 1, body: 'Do not merge.' }, 'comment: Do not merge'],
  ])('shows the text of %s beside a clean review', async (_name, proposal, text) => {
    const result = await read(beside(proposal), true)
    expect(result._tag === 'Ok' && takePartialMark(result.value.review)).toEqual({ review: { ...whole, event: 'COMMENT' }, reason: `The reviewer also wrote text that has no place in this review: ${text}.` })
  })

  // None of these can hold a problem, so they do not cost the person a complete review.
  it.each([
    { type: 'set_labels', add: 'bug' },
    { type: 'enable_auto_merge' },
    { type: 'report_harness_issue', category: 'network' },
    { type: 'propose_patch', title: 'Fix it' },
  ])('keeps a complete review beside a broken $type', async (proposal) => {
    const result = await read(beside(proposal), true)
    expect(result._tag === 'Ok' && takePartialMark(result.value.review)).toEqual({ review: whole })
  })

  it('stays inside the limit of 100 findings when a text beside the review is lost too', async () => {
    const many = Array.from({ length: 99 }, (_, i) => ({ ...finding, summary: `Problem ${i}` }))
    const result = await read(beside({ type: 'comment', body: 'Do not merge' }, [{ ...finding, summary: 'Small one', severity: 'low' }, ...many]), true)
    const review = result._tag === 'Ok' ? result.value.review : undefined
    expect(review?.findings).toHaveLength(100)
    expect(review && takePartialMark(review)).toMatchObject({ review: { findings: many }, reason: '1 problem is not shown, because the limit is 99: "Small one".\nThe reviewer also wrote text that has no place in this review: comment: Do not merge.' })
  })

  it('keeps a request for changes when the agent copies our notice', async () => {
    const copied = { ...markPartialReview(whole, reason).findings!.at(-1)!, summary: 'Part of this review could not be read' }
    const result = await read(block({ event: 'REQUEST_CHANGES', findings: [finding, copied] }), true)
    expect(result._tag === 'Ok' && takePartialMark(result.value.review)).toEqual({
      review: { ...veto, findings: [finding, { ...copied, summary: 'From the reviewer: Part of this review could not be read' }] },
    })
  })

  it('gives every part its own line, and stays inside the limit of a finding', async () => {
    const long = (i: number) => ({ ...other, summary: `Problem ${i} ${words(100)}`, note: `${words(150)}\n${i}` })
    const broken = Array.from({ length: 3 }, () => ({ type: 'comment', body: words(400) }))
    const answer = `\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [{ ...whole, value: '74/100', findings: Array.from({ length: 12 }, (_, i) => long(i)) }, ...broken] })}\n\`\`\``
    const result = await read(answer, true)
    const text = (result._tag === 'Ok' && takePartialMark(result.value.review).reason) || ''
    expect(text.length).toBeLessThanOrEqual(2_000)
    const lines = text.split('\n')
    expect(lines[0]).toBe('A part of the review could not be read: value: 74/100.')
    expect(lines[1]).toMatch(/^In "Problem 0 /)
    expect(lines.at(-1)).toMatch(/^The reviewer also wrote text that has no place in this review: comment: word .* and 1 more\.$/)
    expect(text).not.toMatch(/\.\./)
  })

  it('keeps a request for changes', async () => {
    expect(await readLocal({ event: 'REQUEST_CHANGES', findings: [finding, { ...other, severity: 'urgent' }] })).toMatchObject({ event: 'REQUEST_CHANGES', findings: [finding] })
  })

  it.each<[string, string]>([
    ['an unknown event', block({ event: 'BLOCK', value: 101 })],
    ['findings that are not a list', block({ findings: { summary: 'Auth is bypassed' }, value: 101 })],
    ['a second review in an unknown field', block({ review: { type: 'post_review', event: 'REQUEST_CHANGES' } })],
    ['a second verdict in the text', `REQUEST_CHANGES: auth is bypassed.\n${block({ value: 101 })}`],
    ['an answer that was cut off', block({ value: 101 }).slice(0, -40)],
  ])('still refuses %s', async (_name, answer) => {
    expect(await read(answer, true)).toMatchObject({ _tag: 'Err' })
  })

  it('refuses a review that contradicts an earlier message', async () => {
    const answer = block({ value: 101 })
    expect(await read(answer, true, [block({ value: 101, event: 'REQUEST_CHANGES' }), answer])).toMatchObject({ _tag: 'Err' })
  })
})

it('takes only its own mark, so an agent cannot lose a problem by naming it like the mark', () => {
  const { summary } = markPartialReview(whole, reason).findings!.at(-1)!
  const mine = { ...finding, summary, severity: 'critical' as const, path: 'src/a.ts' }
  for (const findings of [[mine], [mine, finding], [{ ...mine, confidence: 60, fix: 'Run the review again.' }]]) {
    const review: Review = { ...veto, findings }
    expect(takePartialMark(review)).toEqual({ review })
    expect(isPartialReview(findings)).toBe(false)
  }
})

it('keeps both reasons when a review is marked twice', () => {
  const twice = markPartialReview(markPartialReview(veto, reason), 'A comment could not be read.')
  expect(twice.findings).toHaveLength(2)
  expect(takePartialMark(twice)).toEqual({ review: veto, reason: `${reason}\nA comment could not be read.` })
})

describe('a local review that is partial', () => {
  /** Runs `pulldemon review` on a change that would be Ready but for CI. Each pass gets the next answer. */
  async function review(answers: (Review | string)[], args: string[] = [], policy = 'preset: balanced\n') {
    const cwd = await mkdtemp(join(tmpdir(), 'pulld-partial-'))
    dirs.push(cwd)
    const git = (...rest: string[]) => execFileSync('git', ['-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', '-C', cwd, ...rest], { stdio: 'pipe' })
    git('init', '-q', '-b', 'main')
    await writeFile(join(cwd, 'fee.ts'), 'export const fee = 1\n')
    await writeFile(join(cwd, '.pulld.yaml'), policy)
    git('add', '.')
    git('commit', '-qm', 'init')
    await writeFile(join(cwd, 'fee.ts'), 'export const fee = 2\n')
    const left = [...answers]
    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (context) => {
        const answer = left.shift()!
        return typeof answer === 'string' ? finishAssistantTurn(context, { finalText: answer }, [answer]) : ok({ finalText: '', proposals: [answer] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }
    const output: string[] = []
    const exitCode = await runCli(['review', '--unsafe-no-sandbox', ...args], { cwd, env: { HOME: cwd }, drivers: [driver], stdout: text => output.push(text), stderr: () => {} })
    return { exitCode, output: output.join(''), left: left.length }
  }

  it('says so above the findings, and exits with 1', async () => {
    const complete = await review([whole])
    expect(complete.exitCode).toBe(0)
    expect(complete.output).not.toContain('run the review again')
    const partial = await review([markPartialReview(whole, reason)])
    expect(partial.exitCode).toBe(1)
    expect(partial.output).toMatch(/^Please run the review again\. A part of it is missing\.\n\nOne finding could not be read: "Auth is bypassed"\.[\s\S]*Fee is charged twice/m)
    // The reviewer read the change. Only its answer has a gap.
    expect(partial.output).not.toMatch(/No problems found|read the rest yourself|Part of this review could not be read/)
  })

  it('shows a finished review with a guessed score', async () => {
    const { exitCode, output } = await review([`\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [{ ...whole, value: '74/100' }] })}\n\`\`\``])
    expect(exitCode).toBe(1)
    expect(output).toMatch(/A part of it is missing\.\n\nA part of the review could not be read: value: 74\/100\.[\s\S]*Fee is charged twice/)
  })

  it.each<[string, Review, RegExp]>([
    ['another finding blocks', { ...whole, findings: [{ ...finding, severity: 'high', confidence: 95 }] }, /^Fix 1 problem before you push\. .*A part of this review is missing, so run it again\. One finding could not be read/],
    ['the reviewer asks for changes', veto, /^Please run the review again\. .*One finding could not be read.*The reviewer asked for changes\. /],
  ])('keeps the reason when %s', async (_name, blocked, text) => {
    const { exitCode, output } = await review([markPartialReview(blocked, reason)])
    expect(exitCode).toBe(1)
    expect(output.replaceAll(/\s+/g, ' ')).toMatch(text)
  })

  it('runs the security review too, and gives the reasons of both', async () => {
    const second = 'A part of the review could not be read: value.'
    const { output, left } = await review(
      [markPartialReview(whole, reason), markPartialReview({ ...whole, findings: [] }, second)],
      [],
      'preset: strict\nmergeRisk:\n  sensitivePaths: [fee.ts]\n',
    )
    expect(left).toBe(0)
    expect(output.replaceAll(/\s+/g, ' ')).toContain(`- ${reason} - ${second}`)
  })

  it('shows a long reason to the end, and gives a program no text that pings somebody', async () => {
    const long = `${'One finding could not be read. '.repeat(12)}The last one: "@octocat says auth is bypassed".`
    for (const args of [[], ['--json']]) {
      const { output } = await review([markPartialReview(whole, long)], args)
      expect(output).toContain('says auth is bypassed')
      // A terminal pings nobody, so it shows the name as it is. A program can post this text.
      expect(output.includes('@octocat')).toBe(args.length === 0)
    }
  })

  it('tells a program too, and never calls the result ready', async () => {
    const { output } = await review([markPartialReview({ ...whole, findings: [] }, reason)], ['--json'])
    const result = JSON.parse(output) as { verdict: string, findings: unknown[], partial: { reason: string }, renderedMarkdown: string }
    expect(result).toMatchObject({ verdict: 'review', findings: [], partial: { reason }, riskFlag: { label: 'partial review' } })
    expect(result.renderedMarkdown).toContain(`🟡 **Please run the review again. A part of it is missing.**\n\n${reason}\n`)
    expect(result.renderedMarkdown).not.toContain('pulld:reviewed-sha')
  })
})
