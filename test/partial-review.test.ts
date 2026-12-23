import type { AgentDriver } from '../src/drivers/types.ts'
import type { SafeOutputProposal } from '../src/protocol.ts'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../src/cli.ts'
import { isPartialReview, markPartialReview, takePartialMark } from '../src/partial-review.ts'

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

describe('a local review that is partial', () => {
  /** Runs `pulldemon review` on a change that would be Ready but for CI. Each pass gets the next answer. */
  async function review(answers: Review[], args: string[] = [], policy = 'preset: balanced\n') {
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
      run: async () => ({ _tag: 'Ok', value: { finalText: '', proposals: [left.shift()!] } }),
      resume: async () => ({ _tag: 'Err', error: { _tag: 'Permanent', message: 'unused' } }),
    }
    const output: string[] = []
    const exitCode = await runCli(['review', '--unsafe-no-sandbox', ...args], { cwd, env: { HOME: cwd }, drivers: [driver], stdout: text => output.push(text), stderr: text => output.push(text) })
    return { exitCode, output: output.join(''), left: left.length }
  }

  it('says so above the findings, and exits with 1', async () => {
    const complete = await review([whole])
    expect(complete.exitCode).toBe(0)
    expect(complete.output).not.toContain('run the review again')
    const partial = await review([markPartialReview(whole, reason)])
    expect(partial.exitCode).toBe(1)
    expect(partial.output).toMatch(/^Please run the review again\. Part of its answer was lost\.\n\nOne finding could not be read: "Auth is bypassed"\.[\s\S]*Fee is charged twice/m)
    // The reviewer read the change. Only its answer has a gap.
    expect(partial.output).not.toMatch(/No problems found|read the rest yourself|Part of this review could not be read/)
  })

  it.each<[string, Review, RegExp]>([
    ['another finding blocks', { ...whole, findings: [{ ...finding, severity: 'high', confidence: 95 }] }, / Fix 1 problem before you push\. .*Part of the answer was lost, so run the review again\. One finding could not be read/],
    ['the reviewer asks for changes', veto, / Please run the review again\. .*One finding could not be read.*The reviewer asked for changes and named no problem\./],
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
    expect(output.replaceAll(/\s+/g, ' ')).toContain(`${reason} ${second}`)
  })

  it('tells a program too, and never calls the result ready', async () => {
    const { output } = await review([markPartialReview({ ...whole, findings: [] }, reason)], ['--json'])
    const result = JSON.parse(output) as { verdict: string, findings: unknown[], partial: { reason: string }, renderedMarkdown: string }
    expect(result).toMatchObject({ verdict: 'review', findings: [], partial: { reason }, riskFlag: { label: 'partial review' } })
    expect(result.renderedMarkdown).toContain(`🟡 **Please run the review again. Part of its answer was lost.**\n\n${reason}\n`)
    expect(result.renderedMarkdown).not.toContain('pulld:reviewed-sha')
  })
})
