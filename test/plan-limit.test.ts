import type { GitHubRestHelper } from '../src/github.ts'
import { describe, expect, it } from 'vitest'
import { describePlanLimit, formatResetTime, stopOwnAutoMerge } from '../src/action/plan-limit.ts'
import { extractStatusHeadline } from '../src/review-format.ts'
import { err, ok } from '../src/types.ts'

const now = Date.parse('2026-12-24T01:00:00.000Z')

describe('plan limit text', () => {
  it('shows the reset time, rounded up to a full minute', () => {
    expect(formatResetTime('2026-12-24T22:59:00.001Z', now)).toBe('24 December at 23:00 UTC')
    expect(formatResetTime('2026-12-31T23:59:30.000Z', now)).toBe('1 January at 00:00 UTC')
  })

  it.each([undefined, 'soon', '2026-12-24T00:59:59.000Z'])('shows no time for %s', (retryAt) => {
    expect(formatResetTime(retryAt, now)).toBeUndefined()
    expect(describePlanLimit({ result: 'Review incomplete', retryAt, hold: 'none', now })).toMatchObject({
      conclusion: 'neutral',
      summary: 'The agent provider reached its usage limit. This limit does not block your merge. Request a new review after the limit resets.',
    })
  })

  it('keeps the result name on the first line for status readers', () => {
    const { comment } = describePlanLimit({ result: 'Review incomplete', retryAt: '2026-12-24T23:00:00.000Z', hold: 'none', now })
    expect(extractStatusHeadline(comment)).toBe('Review incomplete · The agent provider reached its usage limit.')
    expect(comment).toContain('\n\nThe limit resets on 24 December at 23:00 UTC. This limit does not block your merge.')
  })

  it('stays red and gives the next step when an unreviewed commit could merge by itself', () => {
    const limit = describePlanLimit({ result: 'Review incomplete', hold: 'auto_merge_unconfirmed', now })
    expect(limit.conclusion).toBe('failure')
    expect(limit.summary).toContain('Turn it off before you merge.')
    expect(limit.summary).not.toContain('does not block')
  })
})

describe('auto-merge after a plan limit', () => {
  const disabled = { data: { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } } }
  const own = { enabled_by: { login: 'pulld-bot[bot]' } }

  it.each([
    { name: 'no auto-merge', pr: { auto_merge: null }, writes: 0, hold: 'none' },
    { name: 'a person turned it on', pr: { auto_merge: { enabled_by: { login: 'harlan-zw' } } }, writes: 0, hold: 'none' },
    { name: 'another workflow turned it on', pr: { auto_merge: { enabled_by: { login: 'github-actions[bot]' } } }, writes: 0, hold: 'none' },
    { name: 'Pulldemon turned it on', pr: { auto_merge: own }, reply: disabled, writes: 1, hold: 'none' },
    { name: 'GitHub reports an error', pr: { auto_merge: own }, reply: { data: null, errors: [{ message: 'no' }] }, writes: 1, hold: 'auto_merge_unconfirmed' },
    { name: 'GitHub refuses the write', pr: { auto_merge: own }, writes: 1, hold: 'auto_merge_unconfirmed' },
    { name: 'the pull request cannot be read', writes: 0, hold: 'auto_merge_unconfirmed' },
  ])('returns $hold when $name', async ({ pr, reply, writes, hold }) => {
    const sent: unknown[] = []
    const failure = err({ _tag: 'Authorization' as const, message: 'Refused' })
    const request: GitHubRestHelper['request'] = async (_access, path, init) => {
      if (path !== '/graphql')
        return pr ? ok({ data: { node_id: 'PR_1', ...pr } } as never) : failure
      sent.push(init?.body)
      return reply ? ok({ data: reply } as never) : failure
    }
    const trust = { actorLogin: 'pulld-bot[bot]', appId: 42 }
    expect(await stopOwnAutoMerge({ github: { request }, repoPath: '/repos/acme/app', prNumber: 7, trust })).toBe(hold)
    expect(sent).toHaveLength(writes)
    if (writes)
      expect(sent[0]).toMatchObject({ variables: { pullRequestId: 'PR_1' } })
  })
})
