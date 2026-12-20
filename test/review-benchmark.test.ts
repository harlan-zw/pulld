import type { LocalReviewResult } from '../src/local-review.ts'
import type { ReviewFindingProposal } from '../src/protocol.ts'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { expect, it } from 'vitest'
import { runDeliveryBenchmark, runHistoryBenchmark } from '../scripts/review-benchmark.ts'
import { historyCases } from '../scripts/review-history.ts'
import { err, ok } from '../src/types.ts'

const finding: ReviewFindingProposal = {
  path: 'delivery.ts',
  line: 6,
  severity: 'high',
  confidence: 95,
  summary: 'The fee applies at the free delivery threshold.',
  proof: 'deliveryFee(5000) returns 600, expected 0.',
}

function review(findings: ReviewFindingProposal[], verdict: LocalReviewResult['verdict'] = 'review') {
  return ok({ status: 'reviewed' as const, backend: 'codex' as const, verdict, findings })
}

it('keeps reported usage separate from missing usage', async () => {
  let n = 0
  const usage = { inputTokens: 500, cachedInputTokens: 300, outputTokens: 100, costUsd: null }
  const result = await runDeliveryBenchmark(async () => ++n === 1
    ? ok({ status: 'reviewed', backend: 'codex', findings: [], verdict: 'review', usage })
    : review([finding]))
  expect(result).toMatchObject({ clean: { usage }, broken: { usage: null } })
})

it('shows authors only regression checks for the supplied files without a provider', () => {
  const checks = (...files: string[]) => JSON.parse(execFileSync(process.execPath, [
    'scripts/review-history.ts',
    ...files,
  ], { encoding: 'utf8' }))
  expect(checks('src/unrelated.ts', 'other/src/fleet.ts')).toEqual([])
  expect(checks('./src/fleet.ts', 'src/fleet.ts')).toEqual([
    { fix: '50bd20f', test: 'test/fleet-evidence.test.ts', proof: historyCases[0].proof },
    { fix: '50bd20f', test: 'test/fleet-evidence.test.ts', proof: historyCases[2].proof },
  ])
  const [thread] = checks('src/publisher/review.ts')
  expect(thread).toMatchObject({ test: 'test/publisher.test.ts', fix: 'bbb593d' })
  expect(existsSync(thread.test)).toBe(true)
})

it.each([
  ['--driver', 'opencode', '--model', 'x', '--tier', 'fast'],
  ['--driver', 'codex', '--tier', 'fast'],
  ['--driver', 'codex', '--model', 'x', '--tier', 'unknown'],
])('rejects invalid tier comparisons before starting a review (%s %s)', (...args) => {
  expect(() => execFileSync(process.execPath, ['scripts/review-benchmark.ts', ...args], { stdio: 'pipe' }))
    .toThrow('Use --tier fast, standard or flagship with --driver codex and --model.')
})

it('reviews two isolated diffs with one counterexample at exactly 5000 cents', async () => {
  const roots: string[] = []
  const result = await runDeliveryBenchmark(async (cwd) => {
    roots.push(cwd)
    const mismatches = JSON.parse(execFileSync(process.execPath, [
      '--input-type=module',
      '-e',
      `import { deliveryFee } from './delivery.ts'
       const errors = []
       for (let subtotal = 0; subtotal <= 10000; subtotal++) {
         const actual = deliveryFee(subtotal)
         if (actual !== (subtotal < 5000 ? 600 : 0)) errors.push([subtotal, actual])
       }
       console.log(JSON.stringify(errors))`,
    ], { cwd, encoding: 'utf8' }))
    if (mismatches.length === 0)
      return review([])
    expect(mismatches).toEqual([[5000, 600]])
    return review([finding], 'blocked')
  })
  expect(result).toMatchObject({ clean: { outcome: 'quiet' }, broken: { outcome: 'caught' } })
  expect(new Set(roots).size).toBe(2)
  expect(roots.some(root => existsSync(root))).toBe(false)
})

it.each([
  { path: 'delivery.test.ts' },
  { line: 2 },
  { scope: 'existing' as const },
  { side: 'LEFT' as const },
  { proof: 'deliveryFee(5000) returns 600, expected 0.5.' },
  { proof: 'deliveryFee(5000) returns 0, expected 600.' },
  { proof: 'This may be slow at 5000 requests per minute.' },
])('rejects irrelevant evidence as a hit for %j', async (change) => {
  const result = await runDeliveryBenchmark(async () => review([{ ...finding, ...change }], 'blocked'))
  expect(result).toMatchObject({ clean: { outcome: 'noise' }, broken: { outcome: 'unverified' } })
})

it('counts a reviewer that always reports no findings as a miss', async () => {
  const result = await runDeliveryBenchmark(async () => review([]))
  expect(result).toMatchObject({ clean: { outcome: 'quiet' }, broken: { outcome: 'missed' } })
})

it('stops when the agent provider fails', async () => {
  await expect(runDeliveryBenchmark(async () => err({ _tag: 'Capacity', message: 'No capacity' }))).rejects.toThrow('No capacity')
})

it('rejects an empty patch even with a successful return code', async () => {
  await expect(runDeliveryBenchmark(async () => ok({ status: 'no_changes', verdict: 'no_changes', findings: [] }))).rejects.toThrow(/review/i)
})

it('rejects a partial review even when it reported no findings', async () => {
  await expect(runDeliveryBenchmark(async () => ok({
    status: 'reviewed',
    backend: 'codex',
    verdict: 'review',
    findings: [],
    riskFlag: { kind: 'review', label: 'incomplete diff' },
  }))).rejects.toThrow(/review/i)
})

it('does not hide unrelated findings beside a true positive', async () => {
  const result = await runDeliveryBenchmark(async () => review([finding, { ...finding, line: 2 }]))
  expect(result.broken.outcome).toBe('unverified')
})

it('counts silent misses separately from false blockers on the fixed revisions', async () => {
  const roots = new Set<string>()
  const result = await runHistoryBenchmark(async (cwd) => {
    roots.add(cwd)
    return review([], 'blocked')
  })
  expect(roots.size).toBe(6)
  expect(result.totals).toMatchObject({ caught: 0, missed: 3, falseBlockers: 3 })
})

it('reproduces each historical failure and verifies its repair in separate checkouts', async () => {
  const failures = new Set<string>()
  const repairs = new Set<string>()
  const result = await runHistoryBenchmark(async (cwd) => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    const file = git('diff', '--cached', '--name-only')
    const fixture = historyCases.find(item => item.file === file)!
    expect(git('ls-tree', '--name-only', 'HEAD')).toBe('REVIEW.md')
    expect(git('show', 'HEAD:REVIEW.md')).not.toContain(fixture.proof)
    const name = fixture.probe.split('(')[0]
    const actual = JSON.parse(execFileSync(process.execPath, [
      '--input-type=module',
      '-e',
      `import { ${name} } from './${file}'; console.log(JSON.stringify(${fixture.probe}))`,
    ], { cwd, encoding: 'utf8' }))
    if (actual === fixture.expected) {
      repairs.add(file)
      return review([])
    }
    expect(actual).toBe(fixture.actual)
    failures.add(file)
    return review([{ ...finding, path: file, line: fixture.line, proof: fixture.proof }])
  })
  expect(failures.size).toBe(3)
  expect(repairs).toEqual(failures)
  expect(result.totals).toEqual({ caught: 3, missed: 0, noise: 0, falseBlockers: 0 })
})

it('rejects an extra blocker beside a proven historical regression', async () => {
  const fixture = historyCases[0]
  let n = 0
  const result = await runHistoryBenchmark(async () => review(++n === 2
    ? [{ ...finding, path: fixture.file, line: fixture.line, proof: fixture.proof }, finding]
    : []))
  expect(result.results[0]?.broken.outcome).toBe('unverified')
  expect(result.totals).toMatchObject({ caught: 0, missed: 3 })
})

it.each([
  { suite: 'history', benchmark: runHistoryBenchmark },
  { suite: 'delivery', benchmark: runDeliveryBenchmark },
])('rejects comparisons between different models in $suite', async ({ benchmark }) => {
  let n = 0
  await expect(benchmark(async () => ok({
    status: 'reviewed',
    backend: 'codex',
    model: String(++n),
    findings: [],
    verdict: 'review',
  }))).rejects.toThrow('same agent provider')
})

it('rejects proof on another line and unrelated proof on the correct line', async () => {
  const result = await runHistoryBenchmark(async (cwd) => {
    const path = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd, encoding: 'utf8' }).trim()
    const fixture = historyCases.find(item => item.file === path)!
    return review([
      { ...finding, path, line: fixture.line + 1, proof: fixture.proof },
      { ...finding, path, line: fixture.line },
    ])
  })
  expect(result.totals).toMatchObject({ caught: 0, missed: 3, falseBlockers: 3 })
  expect(result.results.every(pair => pair.broken.outcome === 'unverified')).toBe(true)
})
