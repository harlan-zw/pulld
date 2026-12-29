import type { ActionRunResult, ActionWebSocket } from '../../src/action.ts'
import type { JobEventPayload, JobSpec, ReviewFindingProposal, SafeOutputProposal } from '../../src/protocol.ts'
import type { JsonObject } from '../../src/types.ts'
import type { History } from './history.ts'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runAction, runActionFromEnv } from '../../src/action.ts'
import { reviewOutputs } from '../../src/action/review-outputs.ts'
import { markPartialReview } from '../../src/partial-review.ts'
import { formatDismissedMarker, renderCanonicalReviewComment } from '../../src/review-format.ts'
import { ok } from '../../src/types.ts'
import { diffResponse } from './diff.ts'
import { changedFiles } from './history.ts'

type PostReview = Extract<SafeOutputProposal, { type: 'post_review' }>

export const HEAD = 'a'.repeat(40)
const BASE = 'b'.repeat(40)

/** Makes the security pass run after the first pass. */
export const TWO_PASSES = 'preset: strict\nmergeRisk:\n  sensitivePaths: [src/a.ts]\n'

export function finding(summary: string): ReviewFindingProposal {
  return { summary, proof: 'Proof.', severity: 'high', confidence: 95, path: 'src/a.ts', line: 1, scope: 'change' }
}

/** What an agent sends when it finishes a review. `unread` says which part of its answer could not be read. */
export function reviewed(findings: ReviewFindingProposal[], { unread, veto, autoMerge, ...more }: { unread?: string, veto?: boolean, autoMerge?: boolean } & Partial<Pick<PostReview, 'body' | 'priorChecks' | 'scopeFit' | 'classification' | 'value'>> = {}): JobEventPayload[] {
  const review: PostReview = { type: 'post_review', prNumber: 7, event: veto ? 'REQUEST_CHANGES' : 'COMMENT', body: '', comments: [], findings, ...more }
  return [
    { type: 'job.proposal', round: 1, proposal: unread ? markPartialReview(review, unread) : review },
    ...(autoMerge ? [{ type: 'job.proposal', round: 1, proposal: { type: 'enable_auto_merge', prNumber: 7 } } as const] : []),
    { type: 'job.completed', status: 'succeeded' },
  ]
}

/**
 * `busy`: a machine is there and takes nothing. `offline`: there is none. `no fit`: the one that is there may not take this job.
 * `paused`: a person paused it. `plan used up`: it waits for the end of a plan limit.
 */
export type NoAnswer = 'busy' | 'offline' | 'no fit' | 'paused' | 'plan used up' | 'connection lost'

export interface Scenario {
  /** What the daemon sends in each job, in order. The last entry repeats. A function can read the job first. */
  jobs: (NoAnswer | JobEventPayload[] | ((job: JobSpec) => JobEventPayload[]))[]
  /** Commit of an earlier review, and whether it blocks. */
  earlier?: { commit: string, blocks: boolean }
  /** Changes the earlier comment before the new review starts. */
  edit?: (comment: string) => string
  otherOverview?: string
  policy?: string
  autoMergeBy?: { login: string, type: string }
  botName?: string
  /** The comments of the pull request cannot be read. */
  commentsFail?: boolean
  label?: string
  /** Gives the agent a file with this diff, as a real run does, and a passed CI. Without it, the diff is small and part of the job. */
  diff?: string
  /** What GitHub says about the checks of this commit. An empty list is a repository without CI. */
  checks?: { name: string, status: string, conclusion: string | null, details_url?: string }[]
  /** Commit statuses beside the checks, as Vercel writes them. */
  statuses?: { context: string, state: string }[]
  /** Names of checks that GitHub requires on the base branch. */
  required?: string[]
  /** GitHub refuses to show the checks. */
  unreadableChecks?: boolean
  /** The one file that changes. */
  path?: string
  /** How many lines of that file are new. */
  lines?: number
  title?: string
  /** The number that a workflow sets for the queue. */
  priority?: number
  /** What the daemon says about itself when it takes the job. */
  claim?: { checksEarlier?: true, asksEarlier?: true }
  /** The agent also asks for auto-merge, and the policy and the label allow it. */
  wantsAutoMerge?: boolean
  /** The description as it is on GitHub now. */
  description?: string
  /** The description when the event started, if somebody changed it since. */
  descriptionBefore?: string
  /** Who opened the pull request, and what GitHub says about them. `appOwner` is for an App. */
  author?: { login: string, type: string, association?: string, permission?: string, appOwner?: { login: string, type: string } }
  /** The change comes from this repository. `null` is a fork that is gone. */
  fork?: string | null
  /** The workflow asks for a job that can only read. */
  trustTier?: 'untrusted' | undefined
  /** How a person asks for a review. Without it, a push starts the run. */
  askedBy?: 'command' | 'label' | 'button' | 'restart' | undefined
  /** The patch of the one file. */
  patch?: string
  /** The repository has no GitHub App, so the job is all that GitHub shows beside the comment. */
  withoutApp?: boolean
  /** The review service answers a new job with this. */
  service?: () => Response | undefined
  /** GitHub does not list the changed files. */
  unlistedFiles?: boolean
  /** GitHub does not show `.pulld.yaml`. */
  unreadableSettings?: boolean
  /** The id of a problem that a person dismissed. */
  dismissed?: string
  /** GitHub takes no comment that shows a finished review. */
  refusesReview?: boolean
  /** A real repository in place of the made-up commits. */
  history?: Pick<History, 'workspaceDir'> & { baseBranch: string, baseSha: string, headSha: string, /** What GitHub calls the newest commit of `main`. */ defaultSha?: string }
}

/** What the agent finds in its folder beside the files of the repository. */
export interface SentFiles { patch?: string, newLines?: string, context: JsonObject }

function readSnapshot(archive: Uint8Array): SentFiles {
  const folder = mkdtempSync(join(tmpdir(), 'pulld-sent-'))
  try {
    execFileSync('tar', ['-xz', '-C', folder], { input: archive })
    const read = (name: string) => {
      try {
        return readFileSync(join(folder, name), 'utf8')
      }
      catch {
        return undefined
      }
    }
    const [patch, newLines] = [read('.pulld-diff.patch'), read('.pulld-incremental.patch')]
    return { ...(patch === undefined ? {} : { patch }), ...(newLines === undefined ? {} : { newLines }), context: JSON.parse(read('.pulld-context.json') ?? '{}') }
  }
  finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

/** Runs one review on a fake GitHub and returns what a person would see. */
export async function reviewPullRequest({ jobs, earlier, edit = comment => comment, policy = 'preset: balanced\n', autoMergeBy, botName, commentsFail, label, diff: largeDiff, checks, statuses = [], required = [], unreadableChecks, path: file = 'src/a.ts', lines = 1, title, priority, claim = {}, wantsAutoMerge, description, descriptionBefore = description, author: opener = { login: 'dev', type: 'User' }, askedBy, patch = '@@ -1 +1 @@\n-a\n+b', fork, trustTier, withoutApp, service, unlistedFiles, unreadableSettings, refusesReview, history, dismissed, otherOverview }: Scenario) {
  const { headSha, baseSha, baseBranch } = history ?? { headSha: HEAD, baseSha: BASE, baseBranch: 'main' }
  const hasCi = largeDiff !== undefined || checks !== undefined || history !== undefined
  const sent: SentFiles[] = []
  const author = withoutApp
    ? { user: { login: 'github-actions[bot]', type: 'Bot' } }
    : { user: { login: 'pulld-bot[bot]', type: 'Bot' }, performed_via_github_app: { id: 42 } }
  const seen = {
    comment: earlier
      ? edit(renderCanonicalReviewComment({
          repository: 'acme/app',
          prNumber: 7,
          headSha: earlier.commit,
          baseRef: baseBranch,
          reviewedBaseSha: baseSha,
          findings: earlier.blocks ? [finding('Login check is skipped')] : [],
        }))
      : '',
    check: undefined as string | undefined,
    checkText: '',
    labels: new Set([...(earlier?.blocks ? ['pulld:blocked'] : label ? [label] : []), ...(wantsAutoMerge ? ['pulld:auto-merge'] : [])]),
    autoMerge: autoMergeBy !== undefined,
    newComments: 0,
  }
  let jobId = ''
  let job: JobSpec | undefined
  let started = 0
  const logged: string[] = []
  let readsPartialReview = true
  const repository = { full_name: 'acme/app', ...(history ? { default_branch: 'main' } : {}) }
  const pull = (body = description): JsonObject => ({
    number: 7,
    ...(title === undefined ? {} : { title }),
    ...(body === undefined ? {} : { body }),
    state: 'open',
    draft: false,
    node_id: 'PR_7',
    user: { login: opener.login, type: opener.type },
    ...(opener.association ? { author_association: opener.association } : {}),
    labels: [...seen.labels].map(name => ({ name })),
    head: { sha: headSha, ref: 'change', repo: fork === null ? null : { full_name: fork ?? 'acme/app' } },
    base: { sha: baseSha, ref: baseBranch, repo: { full_name: 'acme/app' } },
    ...(hasCi ? { merge_commit_sha: 'c'.repeat(40) } : {}),
    auto_merge: seen.autoMerge && autoMergeBy ? { enabled_by: autoMergeBy } : null,
  })
  const workspaceDir = history?.workspaceDir ?? await mkdtemp(join(tmpdir(), 'pulld-review-'))
  if (largeDiff !== undefined) {
    execFileSync('git', ['init', '--quiet', '-b', 'main'], { cwd: workspaceDir })
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '--allow-empty', '-m', 'base'], { cwd: workspaceDir })
  }
  // GitHub counts how often a person started the same run.
  const start: typeof runAction = askedBy === 'restart' || history ? options => runActionFromEnv({ GITHUB_RUN_ATTEMPT: askedBy === 'restart' ? '2' : '1' }, options) : runAction
  const noAnswer = jobs.find(job => typeof job === 'string')
  const result = await start({
    ...(noAnswer ? { waitForDaemonSec: 0, queueWaitSec: 0, maxReconnects: 0 } : {}),
    relayUrl: 'https://relay.example.com',
    repository: 'acme/app',
    headSha,
    baseRef: baseBranch,
    workspaceDir,
    // A person who asks again gets a new review of a commit that already has one.
    ...(askedBy === 'command'
      ? { eventName: 'issue_comment', eventPayload: { action: 'created', issue: { ...pull(), pull_request: {} }, comment: { id: 3, body: '@pulld review', user: { login: 'lead', type: 'User' }, author_association: 'MEMBER' }, sender: { login: 'lead', type: 'User' }, repository } }
      : askedBy === 'label'
        ? { eventName: 'pull_request', eventPayload: { action: 'labeled', label: { name: 'pulld:review' }, number: 7, pull_request: pull(), repository } }
        : askedBy === 'button' || (earlier?.commit === headSha && description === undefined && !policy?.includes('skipProseOnly'))
          ? { eventName: 'check_run', eventPayload: { action: 'rerequested', check_run: { name: 'pulld / review', head_sha: headSha, pull_requests: [pull()] }, repository } }
          : { eventName: 'pull_request', eventPayload: { action: 'synchronize', number: 7, pull_request: pull(descriptionBefore), repository } }),
    ...(trustTier ? { trustTier } : {}),
    ...(priority === undefined ? {} : { priority }),
    relayToken: 'static-client-token',
    skipSnapshot: largeDiff === undefined && !history,
    reportReview: true,
    onLog: line => logged.push(line),
    ...(botName ? { identity: { actorLogin: botName } } : {}),
    ...(withoutApp
      ? { githubToken: 'ghs_job_token' }
      : {
          appAuth: {
            appId: 42,
            token: async () => ok({ token: 'ghs_app_token', expiresAt: '2099-01-01T00:00:00Z', installationId: 1 }),
            identity: async () => ok({ id: 42, slug: 'pulld-bot' }),
            invalidate: () => {},
          },
        }),
    fetch: async (input, init) => {
      const path = new URL(String(input instanceof Request ? input.url : input)).pathname.replace('/repos/acme/app', '')
      const method = init?.method ?? 'GET'
      const diff = history ? undefined : diffResponse(String(input), init, file)
      if (diff)
        return largeDiff === undefined ? diff : new Response(largeDiff)
      if (path.startsWith('/v1/snapshots/')) {
        if (init?.body instanceof Uint8Array)
          sent.push(readSnapshot(init.body))
        return Response.json({}, { status: 201 })
      }
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      if (path === '/v1/jobs') {
        jobId = body.id
        job = body
        started++
        readsPartialReview &&= body.readsPartialReview === true
        const answer = jobs[Math.min(started, jobs.length) - 1]
        return service?.() ?? Response.json({ id: jobId, connectedWorkers: answer === 'offline' || answer === 'no fit' ? 0 : 1, ...(answer === 'no fit' ? { incompatibleWorkers: 1 } : {}), ...(answer === 'paused' || answer === 'plan used up' ? { pausedWorkers: 1 } : {}), ...(answer === 'plan used up' ? { pauseReason: 'All ready providers reached their usage limit. The plan limit resets at 2099-12-28T13:00:00.000Z.' } : {}) }, { status: 201 })
      }
      if (path === '/graphql') {
        if (body.query.includes('enablePullRequestAutoMerge')) {
          seen.autoMerge = true
          return Response.json({ data: { enablePullRequestAutoMerge: { pullRequest: { id: 'PR_7', autoMergeRequest: { enabledAt: '2026-12-24T00:00:00Z' } } } } })
        }
        if (body.query.includes('disablePullRequestAutoMerge'))
          seen.autoMerge = false
        return Response.json({ data: { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } } })
      }
      if (history && path === '/branches/main' && baseBranch !== 'main')
        return history.defaultSha ? Response.json({ commit: { sha: history.defaultSha } }) : Response.json({}, { status: 403 })
      if (history && path === '/pulls/7/files')
        return Response.json(changedFiles(history))
      if (path === '/contents/.pulld.yaml') {
        return policy === null || unreadableSettings
          ? Response.json({}, { status: 500 })
          : Response.json({ type: 'file', encoding: 'base64', size: policy.length, content: Buffer.from(policy).toString('base64') })
      }
      if (path.startsWith('/contents/'))
        return Response.json({}, { status: 404 })
      if (largeDiff !== undefined && path === '/pulls/7/files')
        return Response.json([...largeDiff.matchAll(/^diff --git a\/(\S+)/gm)].map(([, filename]) => ({ filename, status: 'modified', additions: 1, deletions: 1 })))
      if (hasCi && path === `/branches/${baseBranch}`)
        return Response.json({ protected: false })
      if (hasCi && /^\/commits\/\w+\/status$/.test(path))
        return Response.json({ state: 'success', statuses, total_count: statuses.length })
      if (hasCi && /^\/commits\/\w+\/check-runs$/.test(path)) {
        if (unreadableChecks)
          return Response.json({}, { status: 403 })
        const runs = checks ?? [{ name: 'test', status: 'completed', conclusion: 'success' }]
        return Response.json({ total_count: runs.length, check_runs: runs.map((run, index) => ({ id: 8 + index, ...run, app: { id: 15368, slug: 'github-actions' } })) })
      }
      if (path === `/collaborators/${opener.login}/permission` && opener.permission)
        return Response.json({ permission: opener.permission })
      if (path === `/apps/${opener.login.replace('[bot]', '')}` && opener.appOwner)
        return Response.json({ owner: opener.appOwner })
      if (path === '/pulls/7')
        return Response.json(pull())
      if (path === '/pulls/7/files' && unlistedFiles)
        return Response.json({}, { status: 500 })
      if (path === '/pulls/7/files')
        return Response.json([{ filename: file, status: 'modified', additions: lines, deletions: 1, patch }])
      if (refusesReview && body.body?.includes('Automated review') && !/\*\*(?:Reviewing now|Not reviewed|Please read this review in the logs)/.test(body.body))
        return Response.json({}, { status: 422 })
      if ((path === '/issues/7/comments' && method === 'POST') || (path === '/issues/comments/91' && method === 'PATCH'))
        seen.comment = body.body
      if (path === '/issues/7/comments' && method === 'POST')
        seen.newComments++
      if (path === '/issues/7/comments' && method === 'GET' && commentsFail)
        return Response.json({}, { status: 403 })
      if (path === '/issues/7/comments' && method === 'GET') {
        return Response.json([
          ...(otherOverview ? [{ id: 90, body: otherOverview, ...author }] : []),
          ...(seen.comment ? [{ id: 91, body: seen.comment, ...author }] : []),
          ...(dismissed ? [{ id: 92, body: formatDismissedMarker(dismissed), ...author }] : []),
        ])
      }
      if (path === '/issues/7/comments' || path === '/issues/comments/91')
        return Response.json({ id: 91, body: seen.comment, ...author }, { status: method === 'POST' ? 201 : 200 })
      if (path === '/issues/7/labels' && method === 'POST')
        body.labels.forEach((label: string) => seen.labels.add(label))
      if (path.startsWith('/issues/7/labels/') && method === 'DELETE')
        seen.labels.delete(decodeURIComponent(path.split('/').at(-1)!))
      if (path.startsWith('/check-runs')) {
        seen.check = body.conclusion ?? seen.check
        seen.checkText = [body.output?.title, body.output?.summary, body.output?.text].filter(Boolean).join('\n')
        return Response.json({ id: 5 }, { status: 201 })
      }
      if (hasCi && path.startsWith('/rules/') && required.length > 0)
        return Response.json([{ type: 'required_status_checks', parameters: { required_status_checks: required.map(context => ({ context })) } }])
      return Response.json(/\/(?:comments|reviews)$/.test(path) || (hasCi && path.startsWith('/rules/')) ? [] : {})
    },
    createWebSocket: () => {
      const listeners = new Map<string, (event: unknown) => void>()
      const socket: ActionWebSocket = {
        readyState: 1,
        send: () => {},
        close: () => listeners.get('close')?.({}),
        addEventListener: (type, listener) => listeners.set(type, listener),
      }
      const answer = jobs[Math.min(started, jobs.length) - 1]!
      const events: JobEventPayload[] = typeof answer === 'string' ? [] : [{ type: 'job.claimed', daemonId: 'd1', backend: 'claude', ...claim }, ...typeof answer === 'function' ? answer(job!) : answer]
      queueMicrotask(() => {
        listeners.get('open')?.({})
        if (answer === 'connection lost')
          listeners.get('close')?.({})
        events.forEach((event, index) => listeners.get('message')?.({ data: JSON.stringify({ _tag: 'RelayEvent', event: { ...event, seq: index + 1, ts: index + 1, jobId } }) }))
      })
      return socket
    },
  }).finally(() => history ?? rm(workspaceDir, { recursive: true, force: true }))
  const value: ActionRunResult | undefined = result._tag === 'Ok' ? result.value : undefined
  // The job ends red after an error too.
  return { ...seen, labels: [...seen.labels], outputs: reviewOutputs(result), jobFails: value?.shouldFail ?? true, error: result._tag === 'Err' ? result.error.message : undefined, started, job, sent, logged, readsPartialReview }
}
