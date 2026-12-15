import type { LocalReviewResult } from '../src/local-review.ts'
import type { ReviewFindingProposal } from '../src/protocol.ts'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { expect, it } from 'vitest'
import { runDeliveryBenchmark } from '../scripts/review-benchmark.ts'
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
