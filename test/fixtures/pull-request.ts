import type { ActionRunResult, ActionWebSocket } from '../../src/action.ts'
import type { JobEventPayload, ReviewFindingProposal, SafeOutputProposal } from '../../src/protocol.ts'
import type { JsonObject } from '../../src/types.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runAction } from '../../src/action.ts'
import { reviewOutputs } from '../../src/action/review-outputs.ts'
import { markPartialReview } from '../../src/partial-review.ts'
import { renderCanonicalReviewComment } from '../../src/review-format.ts'
import { ok } from '../../src/types.ts'
import { diffResponse } from './diff.ts'

type PostReview = Extract<SafeOutputProposal, { type: 'post_review' }>

export const HEAD = 'a'.repeat(40)
const baseSha = 'b'.repeat(40)

/** Makes the security pass run after the first pass. */
export const TWO_PASSES = 'preset: strict\nmergeRisk:\n  sensitivePaths: [src/a.ts]\n'

export function finding(summary: string): ReviewFindingProposal {
  return { summary, proof: 'Proof.', severity: 'high', confidence: 95, path: 'src/a.ts', line: 1, scope: 'change' }
}

/** What an agent sends when it finishes a review. `unread` says which part of its answer could not be read. */
export function reviewed(findings: ReviewFindingProposal[], { unread, veto }: { unread?: string, veto?: boolean } = {}): JobEventPayload[] {
  const review: PostReview = { type: 'post_review', prNumber: 7, event: veto ? 'REQUEST_CHANGES' : 'COMMENT', body: '', comments: [], findings }
  return [
    { type: 'job.proposal', round: 1, proposal: unread ? markPartialReview(review, unread) : review },
    { type: 'job.completed', status: 'succeeded' },
  ]
}

export interface Scenario {
  /** What the agent sends in each job, in order. The last entry repeats. */
  jobs: JobEventPayload[][]
  /** Commit of an earlier review, and whether it blocks. */
  earlier?: { commit: string, blocks: boolean }
  /** Changes the earlier comment before the new review starts. */
  edit?: (comment: string) => string
  policy?: string
  autoMergeBy?: { login: string, type: string }
  botName?: string
  /** The comments of the pull request cannot be read. */
  commentsFail?: boolean
  label?: string
}

/** Runs one review on a fake GitHub and returns what a person would see. */
export async function reviewPullRequest({ jobs, earlier, edit = comment => comment, policy = 'preset: balanced\n', autoMergeBy, botName, commentsFail, label }: Scenario) {
  const author = { user: { login: 'pulld-bot[bot]', type: 'Bot' }, performed_via_github_app: { id: 42 } }
  const seen = {
    comment: earlier
      ? edit(renderCanonicalReviewComment({
          repository: 'acme/app',
          prNumber: 7,
          headSha: earlier.commit,
          baseRef: 'main',
          reviewedBaseSha: baseSha,
          findings: earlier.blocks ? [finding('Login check is skipped')] : [],
        }))
      : '',
    check: undefined as string | undefined,
    checkText: '',
    labels: new Set(earlier?.blocks ? ['pulld:blocked'] : label ? [label] : []),
    autoMerge: autoMergeBy !== undefined,
  }
  let jobId = ''
  let started = 0
  let readsPartialReview = true
  const repository = { full_name: 'acme/app' }
  const pull = (): JsonObject => ({
    number: 7,
    state: 'open',
    draft: false,
    node_id: 'PR_7',
    user: { login: 'dev', type: 'User' },
    labels: [...seen.labels].map(name => ({ name })),
    head: { sha: HEAD, ref: 'change', repo: { full_name: 'acme/app' } },
    base: { sha: baseSha, ref: 'main', repo: { full_name: 'acme/app' } },
    auto_merge: seen.autoMerge && autoMergeBy ? { enabled_by: autoMergeBy } : null,
  })
  const workspaceDir = await mkdtemp(join(tmpdir(), 'pulld-review-'))
  const result = await runAction({
    relayUrl: 'https://relay.example.com',
    repository: 'acme/app',
    headSha: HEAD,
    baseRef: 'main',
    workspaceDir,
    // A person who asks again gets a new review of a commit that already has one.
    ...(earlier?.commit === HEAD
      ? { eventName: 'check_run', eventPayload: { action: 'rerequested', check_run: { name: 'pulld / review', head_sha: HEAD, pull_requests: [pull()] }, repository } }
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
        started++
        readsPartialReview &&= body.readsPartialReview === true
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
        seen.checkText = [body.output?.title, body.output?.summary].filter(Boolean).join('\n')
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
      const events: JobEventPayload[] = [{ type: 'job.claimed', daemonId: 'd1', backend: 'claude' }, ...jobs[Math.min(started, jobs.length) - 1]!]
      queueMicrotask(() => {
        listeners.get('open')?.({})
        events.forEach((event, index) => listeners.get('message')?.({ data: JSON.stringify({ _tag: 'RelayEvent', event: { ...event, seq: index + 1, ts: index + 1, jobId } }) }))
      })
      return socket
    },
  }).finally(() => rm(workspaceDir, { recursive: true, force: true }))
  if (result._tag === 'Err')
    throw new Error(result.error.message)
  const value: ActionRunResult = result.value
  return { ...seen, labels: [...seen.labels], outputs: reviewOutputs(result), jobFails: value.shouldFail, started, readsPartialReview }
}
