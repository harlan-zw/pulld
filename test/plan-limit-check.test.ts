import type { ActionRunResult, ActionWebSocket } from '../src/action.ts'
import type { JobEventPayload } from '../src/protocol.ts'
import type { JsonObject } from '../src/types.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { runAction } from '../src/action.ts'
import { reviewOutputs } from '../src/action/review-outputs.ts'
import { readFinishedReview, renderCanonicalReviewComment } from '../src/review-format.ts'
import { ok } from '../src/types.ts'
import { diffResponse } from './fixtures/diff.ts'
import { rewordVisibleText } from './fixtures/reworded.ts'

const headSha = 'a'.repeat(40)
const baseSha = 'b'.repeat(40)
let workspaceDir = ''
beforeEach(async () => {
  workspaceDir = await mkdtemp(join(tmpdir(), 'pulld-limit-'))
})
afterEach(() => rm(workspaceDir, { recursive: true, force: true }))

interface Scenario {
  /** Commit of an earlier review, and whether it blocks. */
  earlier?: { commit: string, blocks: boolean }
  /** Changes the earlier comment before the new review starts. */
  edit?: (comment: string) => string
  policy?: string | null
  confirmed?: boolean
  autoMergeBy?: { login: string, type: string }
  botName?: string
  /** The first pass finishes and the security pass reaches the limit. */
  firstPassDone?: boolean
  /** The comments of the pull request cannot be read. */
  commentsFail?: boolean
  label?: string
}

/** Runs one review that ends at a plan limit, on a fake GitHub, and returns what a person would see. */
async function reviewAtLimit({ earlier, edit = comment => comment, policy = 'preset: balanced\n', confirmed = true, autoMergeBy, botName, firstPassDone, commentsFail, label }: Scenario) {
  const author = { user: { login: 'pulld-bot[bot]', type: 'Bot' }, performed_via_github_app: { id: 42 } }
  const seen = {
    comment: earlier
      ? edit(renderCanonicalReviewComment({
          repository: 'acme/app',
          prNumber: 7,
          headSha: earlier.commit,
          baseRef: 'main',
          reviewedBaseSha: baseSha,
          findings: earlier.blocks ? [{ summary: 'Login check is skipped', proof: 'Proof.', severity: 'high', confidence: 95, path: 'src/a.ts', line: 1 }] : [],
        }))
      : '',
    check: undefined as string | undefined,
    labels: new Set(earlier?.blocks ? ['pulld:blocked'] : label ? [label] : []),
    autoMerge: autoMergeBy !== undefined,
  }
  let jobId = ''
  let jobs = 0
  const repository = { full_name: 'acme/app' }
  const pull = (): JsonObject => ({
    number: 7,
    state: 'open',
    draft: false,
    node_id: 'PR_7',
    user: { login: 'dev', type: 'User' },
    labels: [...seen.labels].map(name => ({ name })),
    head: { sha: headSha, ref: 'change', repo: { full_name: 'acme/app' } },
    base: { sha: baseSha, ref: 'main', repo: { full_name: 'acme/app' } },
    auto_merge: seen.autoMerge && autoMergeBy ? { enabled_by: autoMergeBy } : null,
  })
  const result = await runAction({
    relayUrl: 'https://relay.example.com',
    repository: 'acme/app',
    headSha,
    baseRef: 'main',
    workspaceDir,
    // A person who asks again gets a new review of a commit that already has one.
    ...(earlier?.commit === headSha
      ? { eventName: 'check_run', eventPayload: { action: 'rerequested', check_run: { name: 'pulld / review', head_sha: headSha, pull_requests: [pull()] }, repository } }
      : { eventName: 'pull_request', eventPayload: { action: 'synchronize', number: 7, pull_request: pull(), repository } }),
    relayToken: 'static-client-token',
    skipSnapshot: true,
    reportReview: true,
    onLog: () => {},
    ...(botName ? { identity: { actorLogin: botName } } : {}),
    appAuth: {
      appId: 42,
      token: async () => ok({ token: 'ghs_app_token', expiresAt: '2099-01-01T00:00:00Z', installationId: 1 }),
      identity: async () => ok({ id: 42, slug: 'pulld-bot' }),
      invalidate: () => {},
    },
    fetch: async (input, init) => {
      const path = new URL(String(input instanceof Request ? input.url : input)).pathname.replace('/repos/acme/app', '')
      const method = init?.method ?? 'GET'
      const diff = diffResponse(String(input), init, 'src/a.ts')
      if (diff)
        return diff
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      if (path === '/v1/jobs') {
        jobId = body.id
        jobs++
        return Response.json({ id: jobId, connectedWorkers: 1 }, { status: 201 })
      }
      if (path === '/graphql') {
        seen.autoMerge = false
        return Response.json({ data: { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } } })
      }
      if (path === '/contents/.pulld.yaml') {
        return policy === null
          ? Response.json({}, { status: 500 })
          : Response.json({ type: 'file', encoding: 'base64', size: policy.length, content: Buffer.from(policy).toString('base64') })
      }
      if (path.startsWith('/contents/'))
        return Response.json({}, { status: 404 })
      if (path === '/pulls/7')
        return Response.json(pull())
      if (path === '/pulls/7/files')
        return Response.json([{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b' }])
      if ((path === '/issues/7/comments' && method === 'POST') || (path === '/issues/comments/91' && method === 'PATCH'))
        seen.comment = body.body
      if (path === '/issues/7/comments' && method === 'GET' && commentsFail)
        return Response.json({}, { status: 403 })
      if (path === '/issues/7/comments' && method === 'GET')
        return Response.json(seen.comment ? [{ id: 91, body: seen.comment, ...author }] : [])
      if (path === '/issues/7/comments' || path === '/issues/comments/91')
        return Response.json({ id: 91, body: seen.comment, ...author }, { status: method === 'POST' ? 201 : 200 })
      if (path === '/issues/7/labels' && method === 'POST')
        body.labels.forEach((label: string) => seen.labels.add(label))
      if (path.startsWith('/issues/7/labels/') && method === 'DELETE')
        seen.labels.delete(decodeURIComponent(path.split('/').at(-1)!))
      if (path.startsWith('/check-runs')) {
        seen.check = body.conclusion ?? seen.check
        return Response.json({ id: 5 }, { status: 201 })
      }
      return Response.json(/\/(?:comments|reviews)$/.test(path) ? [] : {})
    },
    createWebSocket: () => {
      const listeners = new Map<string, (event: unknown) => void>()
      const socket: ActionWebSocket = {
        readyState: 1,
        send: () => {},
        close: () => listeners.get('close')?.({}),
        addEventListener: (type, listener) => listeners.set(type, listener),
      }
      const events: JobEventPayload[] = firstPassDone && jobs === 1
        ? [
            { type: 'job.claimed', daemonId: 'd1', backend: 'claude' },
            { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 7, event: 'COMMENT', body: '', comments: [], findings: [] } },
            { type: 'job.completed', status: 'succeeded' },
          ]
        : [
            { type: 'job.claimed', daemonId: 'd1', backend: 'claude' },
            { type: 'job.completed', status: 'failed', failureReason: 'provider_capacity', retryAt: '2099-12-28T13:00:00.000Z', ...(confirmed ? { limitConfirmed: true } : {}) },
          ]
      queueMicrotask(() => {
        listeners.get('open')?.({})
        events.forEach((event, index) => listeners.get('message')?.({ data: JSON.stringify({ _tag: 'RelayEvent', event: { ...event, seq: index + 1, ts: index + 1, jobId } }) }))
      })
      return socket
    },
  })
  expect(result._tag).toBe('Ok')
  // The result stays machine readable, so a team can still block on it.
  expect(reviewOutputs(result)).toMatchObject({ 'review-status': 'incomplete', 'review-reason': 'provider_capacity', 'review-verdict': '' })
  expect([...seen.labels]).not.toContain('pulld:ready')
  return { ...seen, labels: [...seen.labels], jobFails: (result as { value: ActionRunResult }).value.shouldFail }
}

const bot = { login: 'pulld-bot[bot]', type: 'Bot' }

/** A later review that did not read everything, so it left the earlier blocker in place. */
function followedByPartialReview(comment: string): string {
  return renderCanonicalReviewComment({
    repository: 'acme/app',
    prNumber: 7,
    headSha: '2'.repeat(40),
    baseRef: 'main',
    findings: [],
    partial: { reason: 'The change is too large', previousBlocked: 'Blocked · 1 issue to fix before merge', previousReview: readFinishedReview(comment)! },
  })
}

it.each<[string, Scenario]>([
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
  const seen = await reviewAtLimit({ firstPassDone: true, policy: 'preset: strict\nmergeRisk:\n  sensitivePaths: [src/a.ts]\n' })
  expect(seen).toMatchObject({ check: 'neutral', jobFails: false, labels: ['pulld:needs-review'] })
  expect(seen.comment).toContain('**Partial review.** The security review did not finish. The agent provider reached its usage limit.')
  expect(seen.comment).toContain('This limit does not block your merge.')
  expect(seen.comment).not.toContain('**Ready**')
})

it.each([undefined, 'Acme Reviewer'])('turns off its own auto-merge, also when the bot name is %s', async (botName) => {
  expect(await reviewAtLimit({ autoMergeBy: bot, ...(botName ? { botName } : {}) })).toMatchObject({ check: 'neutral', jobFails: false, autoMerge: false })
})

it.each<[string, Scenario, string]>([
  ['the provider did not confirm the limit', { confirmed: false }, 'did not confirm the limit'],
  ['the policy enforces a finished review', { policy: 'preset: balanced\nclassifierMode: enforce\n' }, '`classifierMode: enforce`'],
  ['the earlier review cannot be read', { commentsFail: true }, 'Could not read the earlier review'],
  ['another bot turned on auto-merge', { autoMergeBy: { login: 'renovate[bot]', type: 'Bot' } }, 'Turn it off before you merge.'],
])('stays red when %s', async (_name, scenario, reason) => {
  const seen = await reviewAtLimit(scenario)
  expect(seen).toMatchObject({ check: 'failure', jobFails: true })
  expect(seen.comment).toContain(reason)
  expect(seen.comment).not.toContain('does not block')
})

it.each([
  ['its words changed', rewordVisibleText],
  ['a partial review came after it', followedByPartialReview],
  ['a partial review came after it and its words changed', (comment: string) => rewordVisibleText(followedByPartialReview(comment))],
])('stays red behind an earlier blocker when %s', async (_name, edit) => {
  const seen = await reviewAtLimit({ earlier: { commit: '1'.repeat(40), blocks: true }, edit })
  expect(seen).toMatchObject({ check: 'failure', jobFails: true, labels: ['pulld:blocked'] })
})

it('keeps the blocker through a partial review of its own', async () => {
  const seen = await reviewAtLimit({
    firstPassDone: true,
    policy: 'preset: strict\nmergeRisk:\n  sensitivePaths: [src/a.ts]\n',
    earlier: { commit: '1'.repeat(40), blocks: true },
    edit: rewordVisibleText,
  })
  expect(seen).toMatchObject({ check: 'failure', jobFails: true, labels: ['pulld:blocked'] })
  expect(seen.comment).toContain('An earlier review blocked this pull request. This review does not clear it.')
  expect(readFinishedReview(seen.comment)?.problems.map(problem => problem.summary)).toEqual(['Login check is skipped'])
})

it('stays red when the last review was silent about an earlier blocker', async () => {
  // Its result is "review", but the blocker is still unchecked.
  const seen = await reviewAtLimit({
    earlier: { commit: '1'.repeat(40), blocks: true },
    edit: comment => renderCanonicalReviewComment({ repository: 'acme/app', prNumber: 7, headSha: '2'.repeat(40), baseRef: 'main', findings: [], closedProblems: readFinishedReview(comment)!.problems.map(problem => ({ ...problem, state: 'not checked' })) }),
  })
  expect(seen).toMatchObject({ check: 'failure', jobFails: true })
})

it('keeps the blocked label when the earlier review cannot be read', async () => {
  const seen = await reviewAtLimit({ commentsFail: true, label: 'pulld:blocked' })
  expect(seen).toMatchObject({ check: 'failure', jobFails: true, labels: ['pulld:blocked'] })
})

it.each([headSha, '1'.repeat(40)])('keeps an earlier blocker, its problem and its label (reviewed commit %s)', async (commit) => {
  const seen = await reviewAtLimit({ earlier: { commit, blocks: true } })
  expect(seen).toMatchObject({ check: 'failure', jobFails: true, labels: ['pulld:blocked'] })
  expect(seen.comment).toContain('🟠 **Blocked** · 1 issue to fix before merge')
  expect(seen.comment).toContain('Login check is skipped')
  expect(seen.comment).toContain('The newest review stopped. The agent provider reached its usage limit.')
})
