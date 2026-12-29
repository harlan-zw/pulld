import type { JobEventPayload, SafeOutputProposal } from '../src/protocol.ts'
import type { Scenario } from './fixtures/pull-request.ts'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { runAction } from '../src/action.ts'
import { lintReviewText } from './fixtures/comment-lint.ts'
import { firstLine } from './fixtures/one-answer.ts'
import { finding, HEAD, reviewed, reviewPullRequest, TWO_PASSES } from './fixtures/pull-request.ts'

type PostReview = Extract<SafeOutputProposal, { type: 'post_review' }>

const ENFORCE = 'preset: balanced\nclassifierMode: enforce\n'
const passed = [{ name: 'test', status: 'completed', conclusion: 'success' }]
const slow = { ...finding('Slow query'), severity: 'low' as const }
const unread = '1 problem could not be read in full: "Auth is bypassed".'
const classification: NonNullable<PostReview['classification']> = {
  risk: { level: 'low', reason: 'A small fix.' },
  architecture: { status: 'preserved', reason: 'The same API.' },
  decisions: { needsHuman: false, hasUnverifiedAssumptions: false },
}

const stops = (event: Omit<Extract<JobEventPayload, { type: 'job.completed' }>, 'type'>): JobEventPayload[] => [{ type: 'job.completed', ...event }]
const putOff = (reason: string) => stops({ status: 'cancelled', message: `[pulld:deferred:${reason}] The machine put this off. It starts again at 2099-12-28T13:00:00.000Z.` })
const limit = (limitConfirmed: boolean) => stops({ status: 'failed', failureReason: 'provider_capacity', retryAt: '2099-12-28T13:00:00.000Z', ...(limitConfirmed ? { limitConfirmed: true } : {}) })
const refuses = (status: number, code: string) => () => Response.json({ error: { code, message: 'No.' } }, { status })
/** The answer of a reviewer that wrote text, and no list of problems. */
function wroteText(body: string): JobEventPayload[] {
  return [
    { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 7, event: 'COMMENT', body, comments: [] } },
    { type: 'job.completed', status: 'succeeded' },
  ]
}
const answer = reviewed([slow])[0]!
/** One file with more characters than one review can hold. */
const tooLarge = `diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -0,0 +1 @@\n+${'x'.repeat(513 * 1024)}\n`

const small = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -0,0 +1 @@\n+export const a = 1\n'
const generated = tooLarge.replaceAll('src/a.ts', 'docs/openapi.json')

/** Each way in which a run of the review can end. */
const runs: [string, Scenario][] = [
  ['nothing found', { jobs: [reviewed([])] }],
  ['a small remark', { jobs: [reviewed([slow])] }],
  ['a smaller problem', { jobs: [reviewed([{ ...slow, severity: 'medium' }])] }],
  ['a problem', { jobs: [reviewed([finding('Fees are wrong')])] }],
  ['asks for changes, names no problem', { jobs: [reviewed([], { veto: true })] }],
  ['a file that a person must read', { path: 'src/login.ts', jobs: [reviewed([])] }],
  ['both reviews found nothing', { policy: TWO_PASSES, jobs: [reviewed([])] }],

  ['a part of the answer is missing', { jobs: [reviewed([slow], { unread })] }],
  ['wrote text, and no list of problems', { jobs: [wroteText('The fee is added twice in `src/a.ts`.')] }],
  ['wrote a remark, and text that we cannot read', { jobs: [[{ type: 'agent.log', stream: 'system', summary: 'Malformed pulld-proposals JSON; raw output suppressed from PR comments.' }, ...reviewed([slow])]] }],
  ['wrote a remark, then the run failed', { jobs: [[answer, ...stops({ status: 'failed', message: 'The agent stopped.' })]] }],
  ['wrote a remark, GitHub takes no comment', { jobs: [reviewed([slow])], refusesReview: true }],
  ['the security check stopped', { policy: TWO_PASSES, jobs: [reviewed([slow]), stops({ status: 'failed', message: 'The agent stopped.' })] }],
  ['the security check found no free machine', { policy: TWO_PASSES, jobs: [reviewed([slow]), 'busy'] }],
  ['the security check found every machine paused', { policy: TWO_PASSES, jobs: [reviewed([slow]), 'paused'] }],
  ['the security check met a plan limit', { policy: TWO_PASSES, jobs: [reviewed([slow]), limit(true)] }],
  ['the security check wrote text, and no list', { policy: TWO_PASSES, jobs: [reviewed([slow]), wroteText('The token is in the log.')] }],
  ['the security check is about another change', { policy: TWO_PASSES, jobs: [reviewed([slow]), [{ type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 8, event: 'COMMENT', body: '', comments: [], findings: [] } }, ...stops({ status: 'succeeded' })]] }],
  ['the change is too large', { diff: tooLarge, jobs: [reviewed([slow])] }],
  ['only a generated file is too large', { diff: `${generated}${small}`, jobs: [reviewed([])] }],
  ['the change is too large, and needs a security check', { diff: tooLarge, policy: TWO_PASSES, jobs: [reviewed([slow])] }],
  ['the settings could not be read', { unreadableSettings: true, jobs: [reviewed([slow])] }],
  ['the settings ask for a view of the risk, and there is none', { policy: ENFORCE, jobs: [reviewed([slow])] }],
  ['the settings ask for that view, and GitHub lists no files', { policy: ENFORCE, unlistedFiles: true, jobs: [[{ ...answer, proposal: { ...(answer as { proposal: PostReview }).proposal, classification } } as JobEventPayload, ...stops({ status: 'succeeded' })]] }],

  ['no machine is free', { jobs: ['busy'] }],
  ['a person paused every machine', { jobs: ['paused'] }],
  ['every machine waits for its plan', { jobs: ['plan used up'] }],
  ['no machine is online', { jobs: ['offline'] }],
  ['the service knows no machine', { jobs: [[]], service: () => new Response('{}', { status: 503 }) }],
  ['no machine may take this one', { jobs: ['no fit'] }],
  ['reviews are paused', { jobs: [putOff('paused')] }],
  ['the reviews of today are used up', { jobs: [putOff('daily_budget')] }],
  ['the last reviews of today are for other changes', { jobs: [putOff('daily_share')] }],
  ['the machine waits for its plan', { jobs: [putOff('plan_limit')] }],
  ['the machine put it off', { jobs: [putOff('degraded')] }],
  ['a plan limit', { jobs: [limit(true)] }],
  ['a limit that nobody confirmed', { jobs: [limit(false)] }],
  ['a plan limit, and the settings require a review', { policy: ENFORCE, jobs: [limit(true)] }],
  ['the reviewer failed', { jobs: [stops({ status: 'failed', message: 'The agent stopped.' })] }],
  ['somebody cancelled it', { jobs: [stops({ status: 'cancelled', message: 'Job cancelled.' })] }],
  ['the reviewer gave no answer', { jobs: [stops({ status: 'succeeded' })] }],
  ['the connection broke', { jobs: ['connection lost'] }],
  ['the service refused it', { jobs: [[]], service: refuses(403, 'authorization_error') }],
  ['GitHub could not confirm the change', { jobs: [[]], service: refuses(502, 'github_unavailable') }],

  ['the author asked for no review', { jobs: [[]], author: { login: 'lead', type: 'User', association: 'OWNER' }, description: '[skip review] Only a version bump.' }],
  ['only documentation changed', { jobs: [reviewed([])], policy: 'preset: balanced\ngate:\n  skipProseOnly: true\n', path: 'docs/a.md' }],
]

/** What was there before the run. */
const before: [string, Partial<Scenario>][] = [
  ['A repository with a GitHub App', {}],
  ['A repository without a GitHub App', { withoutApp: true }],
  ['An earlier review found a problem, and it is still open', { earlier: { commit: '1'.repeat(40), blocks: true }, claim: { asksEarlier: true } }],
  ['Pulldemon turned on auto-merge for the last commit', { earlier: { commit: '1'.repeat(40), blocks: false }, label: 'pulld:ready', autoMergeBy: { login: 'pulld-bot[bot]', type: 'Bot' } }],
]

/** Every fault in the words of all these comments. */
const faults: string[] = []

/** Everything that a person or GitHub sees of one run, in one row. */
async function row(name: string, scenario: Scenario): Promise<string> {
  const seen = await reviewPullRequest({ checks: passed, ...scenario })
  if (!seen.comment.includes('<!-- pulld:newest-stopped -->'))
    faults.push(...lintReviewText(seen.comment, 'comment').map(fault => `${name}: ${fault}`))
  // Only the check and the job can hold a merge, so the comment must say the same as they do.
  if (seen.comment.includes('will not block') && (seen.jobFails || seen.check === 'failure'))
    faults.push(`${name}: the comment denies a red job`)
  if (seen.comment.includes('check fails until a review finishes') && !seen.jobFails)
    faults.push(`${name}: the comment denies a green job`)
  const { 'review-status': status, 'review-reason': reason, 'review-verdict': verdict, 'review-retryable': retry } = seen.outputs
  return `| ${[
    name,
    seen.comment.includes('<!-- pulld:newest-stopped -->') ? 'The earlier comment stays, with a note.' : firstLine(seen.comment),
    scenario.withoutApp ? 'no check' : { success: 'green', neutral: 'grey', failure: 'red' }[seen.check ?? ''] ?? seen.check ?? 'none',
    seen.jobFails ? 'red' : 'green',
    seen.labels.filter(label => label !== 'pulld:auto-merge').join(', ') || 'none',
    seen.autoMerge ? 'on' : 'off',
    [status, reason || verdict, retry === 'true' ? 'try again' : ''].filter(Boolean).join(', '),
  ].join(' | ')} |`
}

/** These finished on 24 December 2026, and nobody saw their result. */
describe('a review that finished', () => {
  it.each<[string, Scenario, string]>([
    ['#243: the service refused the security check', { policy: TWO_PASSES, jobs: [reviewed([slow])], service: ((calls = 0) => () => calls++ === 0 ? undefined : refuses(403, 'authorization_error')())() }, 'Please run the review again. The security check did not finish.'],
    ['#276 and unhead#1092: the change was too large', { policy: TWO_PASSES, diff: tooLarge, jobs: [reviewed([slow])] }, 'Please read the rest yourself. No new problems found in the part reviewed.'],
    ['#359: the security check found no free machine', { policy: TWO_PASSES, jobs: [reviewed([slow]), 'busy'] }, 'Please run the review again. The security check did not finish.'],
    ['#377: its view of the risk could not be read', { policy: ENFORCE, jobs: [reviewed([slow], { unread: 'A part of the review could not be read: classification.' })] }, 'Please run the review again. A part of it is missing.'],
  ])('shows what it found: %s', async (_name, scenario, line) => {
    const seen = await reviewPullRequest({ checks: passed, ...scenario })
    expect(firstLine(seen.comment)).toBe(`🟡 ${line}`)
    expect(seen.comment).toContain('Slow query')
    expect(seen).toMatchObject({ check: 'failure', jobFails: true, labels: ['pulld:needs-review'], autoMerge: false })
  })

  it('pays for no security check that cannot see the whole change', async () => {
    const seen = await reviewPullRequest({ checks: passed, policy: TWO_PASSES, diff: tooLarge, jobs: [reviewed([slow])] })
    expect(seen.started).toBe(1)
    expect(seen.comment).toContain('The diff is too large to review in full. Not read: `src/a.ts`.')
  })

  it('shows all of a text without a list of problems, and pays for no security check then', async () => {
    const text = 'The fee is added twice in `src/a.ts`.\n\nThe total is wrong, @octocat.'
    const seen = await reviewPullRequest({ checks: passed, policy: TWO_PASSES, jobs: [wroteText(text)] })
    expect(seen.started).toBe(1)
    expect(seen.comment).toContain('- The reviewer gave no list of problems.\n- The separate security check did not run. It runs with the next review.')
    expect(seen.comment).toContain('The fee is added twice in `src/a.ts`.\n\nThe total is wrong, @\u200Boctocat.')
  })

  it('shows the text of a security check without a list, and pings nobody', async () => {
    const seen = await reviewPullRequest({ checks: passed, policy: TWO_PASSES, jobs: [reviewed([slow]), wroteText('The token is in the log, @octocat.')] })
    expect(seen.comment).toContain('The security check gave no list of problems. It wrote: The token is in the log, @\u200Boctocat.')
    expect(seen.comment).toContain('Slow query')
  })

  it('changes nothing beside a review with a missing part', async () => {
    const seen = await reviewPullRequest({ checks: passed, wantsAutoMerge: true, policy: 'preset: rapid\nautoMerge: true\n', path: 'docs/a.md', jobs: [[{ type: 'job.proposal', round: 1, proposal: { type: 'set_labels', number: 7, add: ['safe'], remove: [] } }, ...reviewed([], { autoMerge: true }).slice(0, -1), ...stops({ status: 'failed' })]] })
    expect(seen).toMatchObject({ check: 'failure', autoMerge: false })
    expect(seen.labels).not.toContain('safe')
    expect(seen.comment).toContain('The run stopped after this answer.')
  })

  it('is in the log and in the check when GitHub takes no comment', async () => {
    const seen = await reviewPullRequest({ checks: passed, jobs: [reviewed([finding('Fees are wrong')])], refusesReview: true })
    expect(seen).toMatchObject({ check: 'failure', jobFails: true, labels: ['pulld:blocked'], error: 'GitHub returned HTTP 422.' })
    for (const text of [seen.checkText, seen.logged.join('\n')])
      expect(text).toContain('🔴 **Fix 1 problem before you merge.**\n\n**Fees are wrong.**')
    expect(seen.checkText).not.toContain('<!-- pulld:')
    // The reviewer must not give orders to GitHub Actions through the log.
    const words = await reviewPullRequest({ checks: passed, jobs: [wroteText('Words.\n::add-mask::a')], refusesReview: true })
    expect(words.logged.join('\n')).toContain('Words.\n: :add-mask::a')
  })
})

describe('when every machine is paused', () => {
  it('tells a person to turn reviews on only when a person turned them off', async () => {
    const { comment: paused } = await reviewPullRequest({ checks: passed, jobs: ['paused'] })
    expect(paused).toContain('Reviews are paused here.')
    expect(paused).toContain('turn reviews on.')
    const { comment: waits } = await reviewPullRequest({ checks: passed, jobs: ['plan used up'] })
    expect(waits).toContain('The plan that runs reviews here reached its limit.')
    expect(waits).toContain('The limit resets on 28 December at 13:00 UTC.')
    expect(waits).not.toContain('turn reviews on')
  })
})

it.each([true, false])('fails an unclaimed review even when the app can post a separate check (withoutApp=%s)', async (withoutApp) => {
  const seen = await reviewPullRequest({ withoutApp, jobs: ['busy'] })
  expect(seen.jobFails).toBe(true)
  if (!withoutApp)
    expect(seen.check).toBe('failure')
  expect(seen.outputs).toMatchObject({ 'review-reason': 'daemon_busy', 'review-retryable': 'true' })
})

describe('a job without a GitHub App', () => {
  it('says beside a green result that a plan limit stopped the review', async () => {
    vi.stubEnv('GITHUB_ACTIONS', 'true')
    onTestFinished(() => void vi.unstubAllEnvs())
    const warned = async (scenario: Scenario) => (await reviewPullRequest(scenario)).logged.filter(line => line.startsWith('::'))
    expect(await warned({ withoutApp: true, jobs: [limit(true)] })).toEqual(['::warning title=Not reviewed::Not reviewed. The plan that runs reviews here reached its limit.'])
    // A red job and a grey check say it already.
    expect(await warned({ withoutApp: true, jobs: ['busy'] })).toEqual([])
    expect(await warned({ jobs: [limit(true)] })).toEqual([])
  })
})

it('starts no reviewer for a review that nobody could publish', async () => {
  const fetch = vi.fn(async () => Response.json({}))
  expect(await runAction({ repository: 'acme/app', headSha: HEAD, trigger: 'pr_review', prompt: 'Review it.', relayUrl: 'https://relay.example.com', relayToken: 'token', skipSnapshot: true, fetch, onLog: () => {} }))
    .toMatchObject({ _tag: 'Err', error: { message: 'A review needs a pull request. Start the workflow from one, or set pr-number.' } })
  expect(fetch).not.toHaveBeenCalled()
})

describe('how a review ends', () => {
  // One file holds every ending, so a change of one shows up as one line.
  it('looks the same everywhere', async () => {
    const tables = await Promise.all(before.map(async ([title, world]) => {
      const rows = await Promise.all(runs.map(([name, scenario]) => row(name, { ...world, ...scenario })))
      return [
        `## ${title}`,
        '',
        '| What happened | First line of the comment | Check | Job | Label | Auto-merge | Outputs |',
        '| --- | --- | --- | --- | --- | --- | --- |',
        ...rows,
      ].join('\n')
    }))
    await expect(`${tables.join('\n\n')}\n`).toMatchFileSnapshot('./fixtures/endings.md')
    expect([...new Set(faults)]).toEqual([])
  }, 60_000)

  it('reuses the review of the same commit', async () => {
    for (const blocks of [false, true]) {
      const seen = await reviewPullRequest({ jobs: [reviewed([])], earlier: { commit: HEAD, blocks }, description: 'Words.' })
      expect(seen).toMatchObject({ started: 0, check: blocks ? 'failure' : 'neutral', jobFails: blocks, outputs: { 'review-status': 'reused', 'review-reason': 'same_head' } })
    }
  })
})
