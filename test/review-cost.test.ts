import { describe, expect, it } from 'vitest'
import { renderReviewCost } from '../scripts/review-cost-report.ts'
import { measureReviewCost } from '../scripts/review-cost.ts'

const target = { number: 42, head: 'a'.repeat(40) }
const base = 'b'.repeat(40)
const before = { action: 1000, cli: 2000, http: 1500 }
const report = { ...target, base, before, after: before }

describe('review cost', () => {
  it('shows the input delta and example cost of 100 reviews per scenario', () => {
    const text = renderReviewCost({ ...report, after: { ...before, cli: 1000, http: 1800 } }, target)
    expect(text).toContain('2,000 | 1,000 | −50.0% | $0.30')
    expect(text).toContain('1,500 | 1,800 | +20.0% | $0.54')
    expect(text).toContain('aaaaaaa')
    expect(text).toContain('bbbbbbb')
  })

  it('collapses unchanged measurements', () => {
    expect(renderReviewCost(report, target)).toContain('<details>')
  })

  it.each([
    { number: 43 },
    { head: 'c'.repeat(40) },
    { base: 'bad' },
    { before: null },
    { after: { ...before, cli: '@someone' } },
    { after: { ...before, action: 0 } },
    { after: { ...before, http: 1.5 } },
  ])('rejects stale or invalid artifact data %j', (change) => {
    expect(() => renderReviewCost({ ...report, ...change }, target)).toThrow()
  })

  it('measures the same fixed review inputs on each run without a provider', async () => {
    const first = await measureReviewCost()
    expect(await measureReviewCost()).toEqual(first)
    expect(first.cli).toBeGreaterThan(0)
    expect(first.action).toBeGreaterThan(0)
    expect(first.http).toBeGreaterThan(0)
  }, 20000)
})
