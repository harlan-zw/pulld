import { describe, expect, it } from 'vitest'
import { diffOf } from './fixtures/diff.ts'
import { finding, reviewed, reviewPullRequest, TWO_PASSES } from './fixtures/pull-request.ts'

const NOTE = 'Large change: we could not confirm that the reviewer read all of it.'

/** A change of one file and its test, with exactly this many characters. */
function diffOfSize(size: number): string {
  const line = (length: number) => `+${'x'.repeat(length)}\n`
  const start = `${diffOf('test/a.test.ts')}diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -0,0 +1,2 @@\n`
  return `${start}${line(98)}${line(size - start.length - 102)}`
}

describe('a pull request with a large change', () => {
  it('is Ready up to 120,000 characters', async () => {
    const seen = await reviewPullRequest({ diff: diffOfSize(119_000), jobs: [reviewed([])] })
    expect(seen).toMatchObject({ check: 'success', jobFails: false, labels: ['pulld:ready'] })
    expect(seen.outputs).toMatchObject({ 'review-status': 'completed', 'review-verdict': 'ready' })
    expect(seen.comment).toContain('🟢 **No problems found.**')
    expect(seen.comment).not.toContain('Large change')
  })

  it.each([121_000, 250_000, 500_000])('gets a whole review of %i characters, but never Ready', async (size) => {
    const seen = await reviewPullRequest({ diff: diffOfSize(size), jobs: [reviewed([])] })
    expect(seen).toMatchObject({ check: 'success', jobFails: false, labels: ['pulld:needs-review'] })
    expect(seen.outputs).toMatchObject({ 'review-status': 'completed', 'review-verdict': 'review' })
    expect(seen.comment).toContain('🟡 **Please read this large change yourself. No problems found, but some of it may not have been read.**')
    expect(seen.comment.split(NOTE)).toHaveLength(2)
    expect(seen.comment).not.toMatch(/🟢|part reviewed/)
  })

  it('gets the security pass too', async () => {
    const seen = await reviewPullRequest({ diff: diffOfSize(250_000), jobs: [reviewed([])], policy: TWO_PASSES })
    expect(seen).toMatchObject({ started: 2, check: 'success', jobFails: false, labels: ['pulld:needs-review'] })
    expect(seen.outputs).toMatchObject({ 'review-status': 'completed', 'review-verdict': 'delicate' })
    expect(seen.comment).toContain(NOTE)
  })

  it('names a built file beside it', async () => {
    const seen = await reviewPullRequest({ diff: `${diffOf('dist/action.mjs')}${diffOfSize(121_000)}`, jobs: [reviewed([])] })
    expect(seen.comment).toContain('🟡 **Please read this large change yourself.')
    expect(seen.comment).toContain(`${NOTE} Not read: \`dist/action.mjs\`. Built files are not read.`)
  })

  it.each([
    ['119,000', 119_000, true],
    ['121,000', 121_000, false],
  ])('of %s characters gets auto-merge only when it is small', async (_, size, merges) => {
    const seen = await reviewPullRequest({ diff: diffOfSize(size), jobs: [reviewed([], { autoMerge: true })], wantsAutoMerge: true })
    expect(seen.autoMerge).toBe(merges)
  })

  it.each([
    ['turns off the auto-merge that Pulldemon turned on for a smaller commit', { login: 'pulld-bot[bot]', type: 'Bot' }, { autoMerge: false, check: 'success', jobFails: false }],
    ['leaves auto-merge on when a person turned it on', { login: 'teammate', type: 'User' }, { autoMerge: true, check: 'success', jobFails: false }],
    ['is red when another bot turned on auto-merge', { login: 'renovate[bot]', type: 'Bot' }, { autoMerge: true, check: 'failure', jobFails: true }],
  ])('%s', async (_, autoMergeBy, expected) => {
    expect(await reviewPullRequest({ diff: diffOfSize(121_000), jobs: [reviewed([])], autoMergeBy })).toMatchObject(expected)
  })

  it('stays Blocked when it has a problem', async () => {
    const seen = await reviewPullRequest({ diff: diffOfSize(250_000), jobs: [reviewed([finding('Login check is skipped')])] })
    expect(seen).toMatchObject({ labels: ['pulld:blocked'] })
    expect(seen.outputs).toMatchObject({ 'review-status': 'completed', 'review-verdict': 'blocked', 'blocking-count': '1' })
    expect(seen.comment).toContain('🔴 **Fix 1 problem before you merge.**')
    expect(seen.comment).toContain('Login check is skipped')
    expect(seen.comment).toContain(NOTE)
  })

  it('fails over 512 KB, and shows what the review found', async () => {
    const seen = await reviewPullRequest({ diff: diffOfSize(512 * 1024 + 1), jobs: [reviewed([])] })
    expect(seen).toMatchObject({ check: 'failure', jobFails: true, labels: ['pulld:needs-review'] })
    expect(seen.outputs).toMatchObject({ 'review-status': 'incomplete', 'review-reason': 'partial_review', 'review-verdict': '' })
    expect(seen.comment).toContain('🟡 **Please read the rest yourself. No problems found in the part reviewed.**')
    expect(seen.comment).toContain('The diff is too large to review in full. Not read: `src/a.ts`.')
  })
})
