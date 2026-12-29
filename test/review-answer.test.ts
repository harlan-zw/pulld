import { describe, expect, it } from 'vitest'
import { runReviewTurn } from '../src/drivers/review.ts'
import { readReviewAnswer } from '../src/review-answer.ts'

const classification = '"classification":{"risk":{"level":"medium","reason":"It adds a table."},"architecture":{"status":"preserved","reason":"It keeps the contract."},"decisions":{"needsHuman":true,"hasUnverifiedAssumptions":true,"question":"Is #846 live, or {not}?"},"breakGlass":{"active":false}}'
const finding = '{"summary":"A stale row stays","proof":"The delete runs first: `a}, \\"b\\": 1`.","fix":"Delete it last.","severity":"high","confidence":92,"path":"src/a.ts","line":3,"side":"RIGHT","scope":"change"}'
const fence = (json: string) => `\`\`\`pulld-proposals\n${json}\n\`\`\``
function answer(closed: string, tail = `"findings":[${finding}],"comments":[]}]}`) {
  return fence(`{"proposals":[{"type":"post_review","prNumber":847,"event":"COMMENT","body":"","value":77,${classification}${closed},${tail}`)
}

describe('an answer with one closing brace too many', () => {
  it('keeps the review when the brace closes it before its findings', () => {
    const [review] = readReviewAnswer(answer('}'))?.reviews ?? []
    expect(review).toEqual(readReviewAnswer(answer(''))!.reviews[0])
    expect(review!.findings).toMatchObject([{ summary: 'A stale row stays', severity: 'high', path: 'src/a.ts' }])
  })

  it('publishes that review', async () => {
    const context = { job: { trigger: 'pr_review', allowedOutputs: ['post_review'], repo: { prNumber: 847 } }, sandbox: { workspaceDir: '/nonexistent' }, onEvent: () => {} } as never
    const driver = { id: 'claude', run: async () => ({ _tag: 'Ok', value: { finalText: answer('}'), proposals: [] } }) } as never
    expect(await runReviewTurn(driver, context, 847, { freshContext: async () => ({ _tag: 'Ok', value: context }) })).toMatchObject({ _tag: 'Ok', value: { review: { findings: [{ severity: 'high' }] } } })
  })

  it.each([
    ['more braces than a slip', answer('}}}}')],
    ['an answer that was cut off', answer('}', `"findings":[${finding}`)],
    ['two reviews in one answer', answer('', `"findings":[]},{"type":"post_review","prNumber":847,"event":"REQUEST_CHANGES","body":"No.","findings":[${finding}],"comments":[]}]}`)],
  ])('still never reads one clean review from %s', (_, text) => {
    const reviews = readReviewAnswer(text)?.reviews
    expect(reviews?.length === 1 && reviews[0]!.findings?.length === 0).toBe(false)
  })
})
