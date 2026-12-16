import { expect, it } from 'vitest'
import { loadEffectiveRepoPulldConfigFromReader } from '../src/repo-policy.ts'
import { reviewContext } from '../src/review-context.ts'
import { ok } from '../src/types.ts'

it('lists only policy files that contributed to the review', async () => {
  const actual = await loadEffectiveRepoPulldConfigFromReader(['lib/index.ts'], async path => ok(path === 'lib/.pulld.yaml' ? 'preset: balanced' : null))
  expect(actual).toMatchObject({ value: { sourcePolicyFiles: ['lib/.pulld.yaml'] } })
})

it('bounds path lists and hides private paths, mentions and comment markers', () => {
  const files = ['.env.live', 'a\n<!-- pulld:overview -->', '@team', ...Array.from({ length: 100 }, (_, n) => `src/${n}.ts`)]
  const context = reviewContext({
    source: 'Diff only',
    files: files.map(path => ({ path })),
    rules: ['REVIEW.md'],
    policies: [],
    head: 'a'.repeat(40),
    base: 'b'.repeat(40),
    limitations: ['Partial diff'],
  }).join('\n')
  expect(context).not.toMatch(/@team|pulld:|\.env|99\.ts/)
  expect(context).toContain('Partial diff')
  expect(context).toContain('REVIEW.md')
  expect(context).toContain('103')
  expect(context).toContain('src/0.ts')
})
