import type { JobEventPayload } from '../src/protocol.ts'
import type { Scenario } from './fixtures/pull-request.ts'
import { expect, it } from 'vitest'
import { HEAD, reviewed, reviewPullRequest, TWO_PASSES } from './fixtures/pull-request.ts'

function limit(confirmed = true): JobEventPayload[] {
  return [{ type: 'job.completed', status: 'failed', failureReason: 'provider_capacity', retryAt: '2099-12-28T13:00:00.000Z', ...(confirmed ? { limitConfirmed: true } : {}) }]
}

/** Runs one review that ends at a plan limit. */
async function reviewAtLimit(scenario: Partial<Scenario>) {
  const seen = await reviewPullRequest({ jobs: [limit()], ...scenario })
  // The result stays machine readable, so a team can still block on it.
  expect(seen.outputs).toMatchObject({ 'review-status': 'incomplete', 'review-reason': 'provider_capacity', 'review-verdict': '' })
  expect(seen.labels).not.toContain('pulld:ready')
  return seen
}

const bot = { login: 'pulld-bot[bot]', type: 'Bot' }

it.each<[string, Partial<Scenario>]>([
  ['there is no earlier review', {}],
  ['the earlier review was ready', { earlier: { commit: '1'.repeat(40), blocks: false } }],
  ['a person turned on auto-merge', { autoMergeBy: { login: 'teammate', type: 'User' } }],
])('ends grey with a green job when %s', async (_name, scenario) => {
  const seen = await reviewAtLimit(scenario)
  expect(seen).toMatchObject({ check: 'neutral', jobFails: false, autoMerge: scenario.autoMergeBy !== undefined })
  expect(seen.comment).toContain('⚪ **Review incomplete** · The agent provider reached its usage limit.')
  expect(seen.comment).toContain('The limit resets on 28 December at 13:00 UTC. This limit does not block your merge.')
})

it('posts the finished first pass as partial and ends grey when only the security pass reaches the limit', async () => {
  const seen = await reviewAtLimit({ jobs: [reviewed([]), limit()], policy: TWO_PASSES })
  expect(seen).toMatchObject({ check: 'neutral', jobFails: false, labels: ['pulld:needs-review'] })
  expect(seen.comment).toContain('**Partial review.** The security review did not finish. The agent provider reached its usage limit.')
  expect(seen.comment).toContain('This limit does not block your merge.')
  expect(seen.comment).not.toContain('**Ready**')
})

it.each([undefined, 'Acme Reviewer'])('turns off its own auto-merge, also when the bot name is %s', async (botName) => {
  expect(await reviewAtLimit({ autoMergeBy: bot, ...(botName ? { botName } : {}) })).toMatchObject({ check: 'neutral', jobFails: false, autoMerge: false })
})

it.each<[string, Partial<Scenario>, string]>([
  ['the provider did not confirm the limit', { jobs: [limit(false)] }, 'did not confirm the limit'],
  ['the policy enforces a finished review', { policy: 'preset: balanced\nclassifierMode: enforce\n' }, '`classifierMode: enforce`'],
  ['the earlier review cannot be read', { commentsFail: true }, 'Could not read the earlier review'],
  ['another bot turned on auto-merge', { autoMergeBy: { login: 'renovate[bot]', type: 'Bot' } }, 'Turn it off before you merge.'],
])('stays red when %s', async (_name, scenario, reason) => {
  const seen = await reviewAtLimit(scenario)
  expect(seen).toMatchObject({ check: 'failure', jobFails: true })
  expect(seen.comment).toContain(reason)
  expect(seen.comment).not.toContain('does not block')
})

it('keeps the blocked label when the earlier review cannot be read', async () => {
  const seen = await reviewAtLimit({ commentsFail: true, label: 'pulld:blocked' })
  expect(seen).toMatchObject({ check: 'failure', jobFails: true, labels: ['pulld:blocked'] })
})

it.each([HEAD, '1'.repeat(40)])('keeps an earlier blocker, its problem and its label (reviewed commit %s)', async (commit) => {
  const seen = await reviewAtLimit({ earlier: { commit, blocks: true } })
  expect(seen).toMatchObject({ check: 'failure', jobFails: true, labels: ['pulld:blocked'] })
  expect(seen.comment).toContain('🟠 **Blocked** · 1 issue to fix before merge')
  expect(seen.comment).toContain('Login check is skipped')
  expect(seen.comment).toContain('The newest review stopped. The agent provider reached its usage limit.')
})
