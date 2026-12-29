import type { GitHubRestHelper } from '../src/github.ts'
import { describe, expect, it } from 'vitest'
import { describePlanLimit, formatResetTime, noteOnEarlierReview, stopOwnAutoMerge } from '../src/action/plan-limit.ts'
import { describePartialReview, extractReviewedSha, extractStatusHeadline, readReviewResult, renderCanonicalReviewComment, renderWorkingStatusComment } from '../src/review-format.ts'
import { err, ok } from '../src/types.ts'

const now = Date.parse('2026-12-24T01:00:00.000Z')

describe('plan limit text', () => {
  it('shows the reset time, rounded up to a full minute', () => {
    expect(formatResetTime('2026-12-24T22:59:00.001Z', now)).toBe('24 December at 23:00 UTC')
    expect(formatResetTime('2026-12-31T23:59:30.000Z', now)).toBe('1 January at 00:00 UTC')
  })

  it.each([undefined, 'soon', '2026-12-24T00:59:59.000Z'])('shows no time for %s', (retryAt) => {
    expect(formatResetTime(retryAt, now)).toBeUndefined()
    expect(describePlanLimit({ retryAt, now })).toMatchObject({
      summary: 'The plan that runs reviews here reached its limit. This review will not block your merge. Run the review again after the limit resets.',
    })
  })

  it('says in the comment when the limit resets, and what it means for the merge', () => {
    const { status } = describePlanLimit({ retryAt: '2026-12-24T23:00:00.000Z', now })
    const comment = renderWorkingStatusComment({ prNumber: 7, status })
    expect(readReviewResult(comment)?.result).toBe('incomplete')
    expect(comment).toContain('⚪ **Not reviewed. The plan that runs reviews here reached its limit.**')
    expect(comment).toContain('\n\nThe limit resets on 24 December at 23:00 UTC. This review will not block your merge.')
  })

  it.each([
    ['unconfirmed', 'did not confirm the limit'],
    ['earlier_problem', 'The last review found a problem, so the review check fails until a review finishes.'],
    ['unread_history', 'The earlier review could not be read'],
    ['unread_policy', 'review rules of this repository could not be read'],
    ['policy', 'requires a finished review'],
    ['auto_merge', 'Turn it off before you merge.'],
  ] as const)('gives the reason to hold the merge: %s', (hold, reason) => {
    const limit = describePlanLimit({ hold, now })
    expect(limit.summary).toContain(reason)
    expect(limit.summary).not.toContain('will not block')
    // The comment says the same.
    expect(renderWorkingStatusComment({ prNumber: 7, status: limit.status })).toContain(reason)
    expect(renderWorkingStatusComment({ prNumber: 7, status: limit.status })).not.toContain('will not block')
  })

  it.each([undefined, 'unconfirmed', 'earlier_problem', 'unread_history', 'unread_policy', 'policy', 'auto_merge'] as const)('fits in a partial review without a cut: %s', (hold) => {
    const { partialReason } = describePlanLimit({ retryAt: '2026-12-24T23:00:00.000Z', hold, now })
    expect(describePartialReview({ reason: partialReason })).toBe(partialReason)
  })

  it('keeps an earlier review with its problems, and one note about the newest attempt', () => {
    const body = renderCanonicalReviewComment({
      repository: 'acme/app',
      prNumber: 7,
      headSha: 'a'.repeat(40),
      findings: [{ summary: 'Login check is skipped', proof: 'Proof.', severity: 'high', confidence: 95, path: 'src/a.ts', line: 1 }],
    })
    const first = noteOnEarlierReview(body, undefined)
    const second = noteOnEarlierReview(first, '24 December at 23:00 UTC')
    expect(extractStatusHeadline(second)).toBe(extractStatusHeadline(body))
    expect(extractReviewedSha(second)).toBe('a'.repeat(40))
    expect(second).toContain('Login check is skipped')
    expect(second.match(/The newest review stopped, because/g)).toHaveLength(1)
    // It is a paragraph of its own. A line that starts with a hidden mark is not.
    expect(second).toMatch(/\n\nThe newest review stopped.*\n\n/)
    expect(second).toContain('23:00 UTC')
  })
})

describe('auto-merge after a plan limit', () => {
  const disabled = { data: { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } } }
  const by = (login: string, type: string) => ({ auto_merge: { enabled_by: { login, type } } })

  it.each([
    { name: 'no auto-merge', pr: { auto_merge: null }, writes: 0, owner: 'nobody' },
    { name: 'a person turned it on', pr: by('teammate', 'User'), writes: 0, owner: 'a person' },
    { name: 'another bot turned it on', pr: by('renovate[bot]', 'Bot'), writes: 0, owner: 'another bot' },
    { name: 'we do not know our own name', pr: by('pulld-bot[bot]', 'Bot'), ownLogin: null, writes: 0, owner: 'unknown' },
    { name: 'Pulldemon turned it on', pr: by('pulld-bot[bot]', 'Bot'), reply: disabled, writes: 1, owner: 'nobody' },
    { name: 'our own user account turned it on', pr: by('acme-machine', 'User'), ownLogin: 'acme-machine', reply: disabled, writes: 1, owner: 'nobody' },
    { name: 'GitHub reports an error', pr: by('pulld-bot[bot]', 'Bot'), reply: { data: null, errors: [{ message: 'no' }] }, writes: 1, owner: 'we' },
    { name: 'GitHub refuses the write', pr: by('pulld-bot[bot]', 'Bot'), writes: 1, owner: 'we' },
    { name: 'the pull request cannot be read', writes: 0, owner: 'unknown' },
    { name: 'it belongs to the review of a newer commit', pr: { ...by('pulld-bot[bot]', 'Bot'), head: { sha: 'b'.repeat(40) } }, writes: 0, owner: 'nobody' },
  ])('leaves it to $owner when $name', async ({ pr, reply, writes, owner, ownLogin }) => {
    const sent: unknown[] = []
    const failure = err({ _tag: 'Authorization' as const, message: 'Refused' })
    const request: GitHubRestHelper['request'] = async (_access, path, init) => {
      if (path !== '/graphql')
        return pr ? ok({ data: { node_id: 'PR_1', ...pr } } as never) : failure
      sent.push(init?.body)
      return reply ? ok({ data: reply } as never) : failure
    }
    expect(await stopOwnAutoMerge({ github: { request }, repoPath: '/repos/acme/app', prNumber: 7, headSha: 'a'.repeat(40), readOwnLogin: async () => ownLogin === null ? undefined : ownLogin ?? 'pulld-bot[bot]' })).toBe(owner)
    expect(sent).toHaveLength(writes)
    if (writes)
      expect(sent[0]).toMatchObject({ variables: { pullRequestId: 'PR_1' } })
  })
})
