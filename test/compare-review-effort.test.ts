import { expect, it } from 'vitest'
import { compareReviewEffort } from '../scripts/compare-review-effort.ts'
import { historyCases } from '../scripts/review-history.ts'

function sample(tier: string) {
  const review = (outcome: string, verdict: string) => ({
    backend: 'codex',
    model: 'fixed',
    verdict,
    outcome,
    usage: { inputTokens: 999 },
    trial: {
      tier,
      attempts: { starts: 1, inputTokens: 100, cachedInputTokens: 80, outputTokens: 20, missingUsage: 0 },
    },
  })
  return {
    revision: 'a'.repeat(40),
    results: historyCases.map(({ file, fix }) => ({
      file,
      fix,
      clean: review('quiet', 'review'),
      broken: review('caught', 'blocked'),
    })),
  }
}

it('pairs by fixture, separates advisory catches and counts provider attempts once', () => {
  const fast = sample('fast')
  fast.results[0]!.broken.verdict = 'review'
  fast.results[0]!.broken.trial.attempts.starts++
  fast.results.reverse()
  expect(compareReviewEffort(sample('standard'), fast)).toMatchObject({
    cases: expect.arrayContaining([{ file: 'score.ts', standard: { clean: 'quiet', broken: 'blocking' }, fast: { clean: 'quiet', broken: 'advisory' } }]),
    usage: {
      standard: { starts: 6, inputTokens: 600, cachedInputTokens: 480, outputTokens: 120 },
      fast: { starts: 7, inputTokens: 600, cachedInputTokens: 480, outputTokens: 120 },
    },
  })
})

it('keeps missed defects and false blockers visible when usage is incomplete', () => {
  const fast = sample('fast')
  fast.results[0]!.clean.trial.attempts.missingUsage = 1
  fast.results[0]!.clean.outcome = 'false_blocker'
  fast.results[0]!.clean.verdict = 'blocked'
  fast.results[0]!.broken.outcome = 'missed'
  fast.results[0]!.broken.verdict = 'review'
  const result = compareReviewEffort(sample('standard'), fast)
  expect(result.usage).toBeNull()
  expect(result.cases[0]?.fast).toEqual({ clean: 'false_blocker', broken: 'missed' })
})

it.each([
  ['revision', s => s.revision = 'b'.repeat(40)],
  ['model', s => s.results[1]!.clean.model = 'different'],
  ['tier', s => s.results[1]!.broken.trial.tier = 'standard'],
  ['partial', s => s.results.pop()],
  ['duplicate', s => s.results[0] = s.results[1]!],
  ['starts', s => s.results[0]!.broken.trial.attempts.starts = 0],
  ['negative', s => s.results[1]!.clean.trial.attempts.inputTokens = -1],
] as [string, (s: ReturnType<typeof sample>) => void][])('rejects invalid trial data (%s)', (_, mutate) => {
  const fast = sample('fast')
  mutate(fast)
  expect(() => compareReviewEffort(sample('standard'), fast)).toThrow()
})
