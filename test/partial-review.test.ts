import type { AgentDriver } from '../src/drivers/types.ts'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../src/cli.ts'
import { isPartialReview, partialNotice, takePartialNotice } from '../src/partial-review.ts'

const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true })
})

const finding = { summary: 'Fee is charged twice', proof: 'Two calls.', severity: 'medium' as const, confidence: 70 }
const reason = 'One finding could not be read: "Auth is bypassed".'

it('finds the notice, and takes it out of the findings', () => {
  const findings = [finding, partialNotice(reason)]
  expect(isPartialReview(findings)).toBe(true)
  expect(takePartialNotice(findings)).toEqual({ findings: [finding], reason })
  expect(isPartialReview([finding])).toBe(false)
  expect(isPartialReview(undefined)).toBe(false)
  expect(takePartialNotice([finding])).toEqual({ findings: [finding] })
})

describe('a local review that is partial', () => {
  /** Runs `pulldemon review` on a change that would be Ready but for CI. */
  async function review(findings: unknown[], args: string[] = []) {
    const cwd = await mkdtemp(join(tmpdir(), 'pulld-partial-'))
    dirs.push(cwd)
    const git = (...rest: string[]) => execFileSync('git', ['-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', '-C', cwd, ...rest], { stdio: 'pipe' })
    git('init', '-q', '-b', 'main')
    await writeFile(join(cwd, 'README.md'), 'a\n')
    git('add', '.')
    git('commit', '-qm', 'init')
    await writeFile(join(cwd, 'README.md'), 'b\n')
    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async () => ({ _tag: 'Ok', value: { finalText: '', proposals: [{ type: 'post_review', prNumber: 1, event: 'COMMENT', body: '', comments: [], findings: findings as never }] } }),
      resume: async () => ({ _tag: 'Err', error: { _tag: 'Permanent', message: 'unused' } }),
    }
    const output: string[] = []
    const exitCode = await runCli(['review', '--unsafe-no-sandbox', ...args], { cwd, env: { HOME: cwd }, drivers: [driver], stdout: text => output.push(text), stderr: text => output.push(text) })
    return { exitCode, output: output.join('') }
  }

  it('says so above the findings, and exits with 1', async () => {
    const whole = await review([finding])
    expect(whole.exitCode).toBe(0)
    expect(whole.output).not.toContain('Partial review')
    const partial = await review([finding, partialNotice(reason)])
    expect(partial.exitCode).toBe(1)
    expect(partial.output).toMatch(/Partial review\. One finding could not be read: "Auth is bypassed"\.[\s\S]*Fee is charged twice/)
    expect(partial.output).not.toContain('Part of this review could not be read')
  })

  it('keeps the reason when another finding blocks', async () => {
    const { exitCode, output } = await review([{ ...finding, severity: 'high', confidence: 95 }, partialNotice(reason)])
    expect(exitCode).toBe(1)
    expect(output).toMatch(/^Blocked[\s\S]*Partial review\. One finding could not be read/)
  })

  it('tells a program too, and never calls the result ready', async () => {
    const { output } = await review([partialNotice(reason)], ['--json'])
    const result = JSON.parse(output) as { verdict: string, findings: unknown[], partial: { reason: string }, renderedMarkdown: string }
    expect(result).toMatchObject({ verdict: 'review', findings: [], partial: { reason }, riskFlag: { label: 'partial review' } })
    expect(result.renderedMarkdown).toContain(`**Partial review.** ${reason}`)
    expect(result.renderedMarkdown).not.toContain('pulld:reviewed-sha')
  })
})
