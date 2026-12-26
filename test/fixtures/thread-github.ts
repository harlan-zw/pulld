import type { ActionWebSocket, RunActionOptions } from '../../src/action.ts'
import type { JobEventPayload, JobSpec, ReviewFindingProposal, SafeOutputProposal } from '../../src/protocol.ts'
import { Buffer } from 'node:buffer'
import { answerBoxWebhook, preparePlane1WebhookJob, publishWebhookJobOutputs } from '../../relay/src/webhook.ts'
import { runAction } from '../../src/action.ts'
import { classifyWebhookEvent } from '../../src/advisory/index.ts'
import { ok } from '../../src/types.ts'
import { diffOf } from './diff.ts'

type Reply = Extract<SafeOutputProposal, { type: 'reply_review_comment' }>
type Review = Extract<SafeOutputProposal, { type: 'post_review' }>

export type Route = 'GitHub Actions' | 'GitHub App'
export const ROUTES: Route[] = ['GitHub Actions', 'GitHub App']

const repository = 'acme/app'
const baseSha = 'b'.repeat(40)
export const FIRST = '1'.repeat(40)
export const SECOND = '2'.repeat(40)
const APP = { login: 'pulld-bot[bot]', type: 'Bot' }
/** Our name in a workflow that has only the token of its job. */
export const JOB_TOKEN = { login: 'github-actions[bot]', type: 'Bot' }

export interface ReviewComment {
  id: number
  pull: number
  body: string
  user: { login: string, type: string }
  author_association: string
  in_reply_to_id?: number
  path: string
  line: number
  original_line: number
  original_commit_id: string
  diff_hunk: string
  created_at: string
  updated_at: string
  html_url: string
  pull_request_url: string
}

interface OwnCheck {
  id: number
  name: string
  head_sha: string
  status: string
  conclusion: string | null
  output: { title: string, summary: string }
  app: { id: number }
}

/** A comment in the conversation of a pull request, other than our review. */
export interface Note {
  id: number
  pull: number
  body: string
  user: { login: string, type: string }
  created_at: string
  edited_at: string | null
  html_url: string
}

export function finding(summary: string, more: Partial<ReviewFindingProposal> = {}): ReviewFindingProposal {
  return { summary, proof: `${summary} when the list is empty.`, severity: 'high', confidence: 95, path: 'src/a.ts', line: 1, scope: 'change', ...more }
}

/**
 * A repository on GitHub with one bot of ours, reached through the Action or through the App. It keeps comments, replies
 * and threads between jobs, so a test sees what a person sees.
 */
export function threadGitHub(route: Route, bot = APP) {
  const state = {
    head: FIRST,
    /** The files at the newest commit. */
    files: { 'src/a.ts': 'export const user = read\nexport {}\n', 'src/b.ts': 'export {}\n' } as Record<string, string>,
    /** `.pulld.yaml` on the base branch. */
    policy: '',
    /** What a push replaced, by commit. */
    older: {} as Record<string, Record<string, string>>,
    changed: ['src/a.ts'],
    /** Files on which GitHub refuses a comment, because the line is not in the diff. */
    outsideDiff: [] as string[],
    /** More proposals of the agent after its review. */
    extra: [] as SafeOutputProposal[],
    /** Runs before GitHub answers a call, and can answer instead. */
    before: undefined as undefined | ((call: string) => Promise<Response | void> | Response | void),
    after: undefined as undefined | ((call: string) => Promise<Response | void> | Response | void),
    autoMerge: false,
    /** No machine takes a job of the Action. */
    isOffline: false,
    check: undefined as string | undefined,
    /** Our own checks, oldest first. GitHub keeps each one on its commit. */
    checks: [] as OwnCheck[],
    /** The job of the last run is red. The App has no job. */
    jobFails: undefined as boolean | undefined,
    body: '',
    headRepository: repository,
    permissions: { owner: 'admin', reader: 'read' } as Record<string, string>,
    comments: [] as ReviewComment[],
    notes: [] as Note[],
    labels: new Map<number, Set<string>>(),
    overviews: new Map<number, string>(),
    resolved: new Set<number>(),
    /** Paths that GitHub refuses, as one pattern. */
    refuses: undefined as RegExp | undefined,
    calls: [] as string[],
    queries: [] as string[],
    refusesMemories: false,
    /** The repository wants a thread for each small remark too. Only the Action follows this. */
    inlineFollowUps: false,
    /** GitHub does not let us close a thread. */
    refusesResolve: false,
    /** Who wrote our main comment. */
    overviewBy: bot,
    logs: [] as string[],
  }
  let clock = Date.parse('2026-12-25T00:00:00Z')
  let lastId = 100
  const add = (comment: Pick<ReviewComment, 'body' | 'user'> & Partial<ReviewComment>): ReviewComment => {
    const at = new Date(clock += 60_000).toISOString()
    const id = ++lastId
    const pull = comment.pull ?? 7
    const made = {
      id,
      pull,
      author_association: 'NONE',
      path: 'src/a.ts',
      line: 1,
      original_line: 1,
      original_commit_id: state.head,
      diff_hunk: '@@ -0,0 +1,2 @@\n+export const user = read',
      created_at: at,
      updated_at: at,
      html_url: `https://github.com/${repository}/pull/${pull}#discussion_r${id}`,
      pull_request_url: `https://api.github.com/repos/${repository}/pulls/${pull}`,
      ...comment,
    }
    state.comments.push(made)
    return made
  }

  const pull = (number: number) => ({
    number,
    state: 'open',
    draft: false,
    title: 'Change',
    body: state.body,
    node_id: 'PR_7',
    mergeable: true,
    mergeable_state: 'clean',
    auto_merge: state.autoMerge ? { enabled_by: bot } : null,
    labels: [...state.labels.get(number) ?? []].map(name => ({ name })),
    changed_files: state.changed.length,
    user: { login: 'owner', type: 'User' },
    author_association: 'OWNER',
    head: { sha: state.head, ref: 'change', repo: { full_name: state.headRepository } },
    base: { sha: baseSha, ref: 'main', repo: { full_name: repository } },
  })

  const answer = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call = `${init?.method ?? 'GET'} ${new URL(String(input instanceof Request ? input.url : input)).pathname.replace(`/repos/${repository}`, '')}`
    const early = await state.before?.(call)
    if (early)
      return early
    const real = await reallyAnswer(input, init)
    return (await state.after?.(call)) ?? real
  }
  const reallyAnswer = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const path = url.pathname.replace(`/repos/${repository}`, '')
    const method = init?.method ?? 'GET'
    const sent = init?.body ? JSON.parse(String(init.body)) : {}
    state.calls.push(`${method} ${path}`)
    if (state.refuses?.test(`${method} ${path}`))
      return Response.json({ message: 'Not now' }, { status: 403 })
    const own = { user: state.overviewBy, performed_via_github_app: null }
    const number = Number(/^\/(?:pulls|issues)\/(\d+)/.exec(path)?.[1])
    if (/^\/pulls\/\d+$/.test(path))
      return Response.json(pull(number))
    if (/^\/pulls\/\d+\/comments$/.test(path))
      return Response.json(state.comments.filter(comment => comment.pull === number))
    const replied = /^\/pulls\/\d+\/comments\/(\d+)\/replies$/.exec(path)?.[1]
    if (replied)
      return Response.json(add({ body: sent.body, user: bot, in_reply_to_id: Number(replied), pull: number }), { status: 201 })
    if (path.startsWith('/pulls/comments/')) {
      const comment = state.comments.find(({ id }) => id === Number(path.split('/').at(-1)))
      if (comment && method === 'PATCH')
        Object.assign(comment, { body: sent.body, updated_at: new Date(clock += 60_000).toISOString() })
      return comment ? Response.json(comment) : Response.json({}, { status: 404 })
    }
    if (/^\/pulls\/\d+\/reviews$/.test(path)) {
      if (sent.comments?.some((comment: { path: string }) => state.outsideDiff.includes(comment.path)))
        return Response.json({ message: 'Unprocessable Entity' }, { status: 422 })
      sent.comments?.forEach((comment: { path: string, line: number, body: string }) => add({ ...comment, original_line: comment.line, user: bot, pull: number }))
      return Response.json({ id: 5 }, { status: 201 })
    }
    if (/^\/pulls\/\d+\/files$/.test(path))
      return Response.json(state.changed.map(filename => ({ filename, status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b' })))
    if (/^\/issues\/\d+\/comments$/.test(path) && method === 'GET')
      return Response.json([...state.overviews.has(number) ? [{ id: 9_000 + number, body: state.overviews.get(number), ...own }] : [], ...state.notes.filter(note => note.pull === number).map(note => ({ ...note, updated_at: note.edited_at ?? note.created_at }))])
    if (/^\/issues\/comments\/\d+$/.test(path) && method === 'GET') {
      const id = Number(path.split('/').at(-1))
      return Response.json({ id, body: state.overviews.get(id - 9_000), ...own })
    }
    if (/^\/issues\/\d+\/labels$/.test(path) && method === 'POST') {
      state.labels.set(number, new Set([...state.labels.get(number) ?? [], ...sent.labels]))
      return Response.json([])
    }
    if (/^\/issues\/\d+\/comments$/.test(path) && !sent.body.startsWith('<!-- pulld:overview:')) {
      const at = new Date(clock += 60_000).toISOString()
      const note = { id: ++lastId, pull: number, body: sent.body, user: bot, created_at: at, edited_at: null, html_url: `https://github.com/${repository}/pull/${number}#issuecomment-${lastId}` }
      state.notes.push(note)
      return Response.json(note, { status: 201 })
    }
    if (/^\/issues\/(?:\d+\/comments|comments\/\d+)$/.test(path)) {
      state.overviews.set(Number.isNaN(number) ? Number(path.split('/').at(-1)) - 9_000 : number, sent.body)
      return Response.json({ id: 9_000 + number, body: sent.body, ...own }, { status: 201 })
    }
    const login = /^\/collaborators\/([^/]+)\/permission$/.exec(path)?.[1]
    if (login)
      return Response.json({ permission: state.permissions[decodeURIComponent(login)] ?? 'none' })
    if (path === '/contents/.pulld.yaml' && state.policy)
      return Response.json({ type: 'file', encoding: 'base64', size: state.policy.length, content: Buffer.from(state.policy).toString('base64') })
    if (path.startsWith('/contents/')) {
      const ref = url.searchParams.get('ref')!
      const text = (ref === state.head ? state.files : state.older[ref])?.[path.replace('/contents/', '')]
      return text === undefined ? Response.json({}, { status: 404 }) : Response.json({ type: 'file', encoding: 'base64', size: text.length, content: Buffer.from(text).toString('base64') })
    }
    if (path === '/graphql') {
      state.queries.push(sent.query)
      if (state.refusesMemories && sent.query.includes('pullRequests('))
        return Response.json({ data: null, errors: [{ message: 'Something went wrong' }] })
      if (sent.query.includes('unresolveReviewThread')) {
        state.resolved.delete(Number(sent.variables.threadId.slice(1)))
        return Response.json({ data: { unresolveReviewThread: { thread: { id: sent.variables.threadId, isResolved: false } } } })
      }
      if (sent.query.includes('PullRequestAutoMerge')) {
        state.autoMerge = sent.query.includes('enablePullRequestAutoMerge')
        return Response.json({ data: { [state.autoMerge ? 'enablePullRequestAutoMerge' : 'disablePullRequestAutoMerge']: { pullRequest: { id: 'PR_7', autoMergeRequest: state.autoMerge ? { enabledAt: 'now' } : null } } } })
      }
      if (sent.query.includes('resolveReviewThread') && state.refusesResolve)
        return Response.json({ message: 'Resource not accessible by integration' }, { status: 403 })
      if (sent.query.includes('resolveReviewThread')) {
        state.resolved.add(Number(sent.variables.threadId.slice(1)))
        return Response.json({ data: { resolveReviewThread: { thread: { id: sent.variables.threadId, isResolved: true } } } })
      }
      if (sent.variables?.e0) {
        const rules = Object.entries(sent.variables as Record<string, string>).filter(([key, file]) => /^e\d/.test(key) && file.endsWith(':.pulld.yaml')).map(([key]) => [key.replace('e', 'f'), { text: state.policy, isBinary: false }])
        return Response.json({ data: { repository: { defaultBranchRef: { name: 'main', target: { oid: baseSha } }, ...state.policy ? Object.fromEntries(rules) : {} } } })
      }
      const author = ({ login, type }: ReviewComment['user']) => ({ __typename: type, login: login.replace('[bot]', '') })
      if (sent.query.includes('pullRequests(')) {
        const nodes = [...state.labels].filter(([, labels]) => labels.has(sent.variables.label)).map(([number]) => ({
          number,
          comments: { nodes: state.notes.filter(note => note.pull === number).slice(-100).map(note => ({ body: note.body, url: note.html_url, createdAt: note.created_at, lastEditedAt: note.edited_at, author: author(note.user) })) },
          reviewThreads: { nodes: state.comments.filter(comment => comment.pull === number && !comment.in_reply_to_id).slice(-50).map(root => ({
            comments: { nodes: [root, ...state.comments.filter(comment => comment.in_reply_to_id === root.id)].slice(-10).map(comment => ({ body: comment.body, url: comment.html_url, createdAt: comment.created_at, lastEditedAt: comment.updated_at === comment.created_at ? null : comment.updated_at, replyTo: comment.in_reply_to_id ? { databaseId: comment.in_reply_to_id } : null, author: author(comment.user) })) },
          })) },
        })).toReversed().slice(0, 20)
        return Response.json({ data: { repository: { pullRequests: { nodes } } } })
      }
      const nodes = state.comments.filter(comment => comment.pull === sent.variables?.number && !comment.in_reply_to_id).map(root => ({
        id: `T${root.id}`,
        isResolved: state.resolved.has(root.id),
        comments: { nodes: [{ databaseId: root.id, body: root.body, path: root.path, line: root.line, originalLine: root.original_line, url: root.html_url, diffHunk: root.diff_hunk, author: author(root.user) }] },
        replies: { nodes: state.comments.filter(comment => comment.in_reply_to_id === root.id).slice(-20).map(comment => ({ body: comment.body, createdAt: comment.created_at, lastEditedAt: comment.updated_at === comment.created_at ? null : comment.updated_at, url: comment.html_url, replyTo: { databaseId: root.id }, author: author(comment.user) })) },
      }))
      return Response.json({ data: { repository: { pullRequest: { reviewThreads: { nodes } } } } })
    }
    if (path.startsWith('/compare/')) {
      return String(new Headers(init?.headers).get('accept')).includes('diff')
        ? new Response(diffOf(...state.changed))
        : Response.json({ files: state.changed.map(filename => ({ filename, status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-old\n+new' })) })
    }
    if (path === '/branches/main')
      return Response.json({ protected: false })
    if (path.startsWith('/check-runs')) {
      const known = state.checks.find(({ id }) => id === Number(path.split('/')[2]))
      const check = Object.assign(known ?? { id: ++lastId, conclusion: null, app: { id: 42 } }, sent) as OwnCheck
      if (!known)
        state.checks.push(check)
      state.check = sent.conclusion ?? state.check
      return Response.json(check, { status: known ? 200 : 201 })
    }
    const commit = /^\/commits\/(\w+)\/check-runs$/.exec(path)?.[1]
    if (commit) {
      const test = { id: 8, name: 'test', status: 'completed', conclusion: 'success', app: { id: 15368 } }
      // GitHub shows only the newest check of each name.
      const own = state.checks.filter(({ head_sha: sha }) => sha === commit).slice(-1)
      const runs = [test, ...own].filter(({ name }) => name === (url.searchParams.get('check_name') ?? name))
      return Response.json({ total_count: runs.length, check_runs: runs })
    }
    if (/^\/issues\/\d+\/labels\/.+/.test(path) && method === 'DELETE') {
      state.labels.get(number)?.delete(decodeURIComponent(path.split('/').at(-1)!))
      return Response.json([])
    }
    if (path.endsWith('/status'))
      return Response.json({ state: 'success', statuses: [], total_count: 0 })
    return Response.json(path.startsWith('/rules/') || path.endsWith('/labels') ? [] : {})
  }

  const appAuth = {
    appId: 42,
    token: async () => ok({ token: 'ghs_app_token', expiresAt: '2099-01-01T00:00:00Z', installationId: 1 }),
    identity: async () => ok({ id: 42, slug: 'pulld-bot' }),
    invalidate: () => {},
  }

  /** Sends one event through the route, lets `agent` answer the job, and publishes the answer. Returns the job, if one started. */
  async function send(eventName: string, payload: Record<string, unknown>, agent: (job: JobSpec) => SafeOutputProposal[], setup: Partial<RunActionOptions> = {}): Promise<JobSpec | undefined> {
    let job: JobSpec | undefined
    const eventPayload = { repository: { full_name: repository, default_branch: 'main' }, installation: { id: 1 }, ...payload }
    if (route === 'GitHub App') {
      const event = classifyWebhookEvent({ eventName, payload: eventPayload, botHandle: 'pulld' } as never)
      if (event._tag === 'InteractiveControl') {
        const answered = await answerBoxWebhook({ event, appAuth, fetch: answer })
        if (answered._tag === 'Err')
          throw new Error(answered.error.message)
      }
      if (event._tag !== 'ReviewPr' && event._tag !== 'ReviewCommentReply')
        return
      const prepared = await preparePlane1WebhookJob({ event, deliveryId: `d${++lastId}`, origin: 'https://relay.example', pool: 'default', autoMergePaused: false, appAuth, fetch: answer })
      if (prepared._tag === 'Err')
        throw new Error(prepared.error.message)
      if (!('spec' in prepared.value))
        return
      const { spec, allowedOutputs, isFork } = prepared.value
      job = spec
      const commentId = spec.metadata?.commentId
      const published = await publishWebhookJobOutputs({
        record: {
          ...prepared.value,
          jobId: spec.id,
          repo: repository,
          ...spec.repo,
          ...(typeof commentId === 'number' ? { replyTo: { commentId, isTrusted: !isFork } } : {}),
          isFork,
          allowedOutputs,
        },
        proposals: agent(spec),
        checksEarlier: true,
        status: 'succeeded',
        appAuth,
        autoMergePaused: false,
        fetch: answer,
      })
      if (published._tag === 'Err')
        throw new Error(published.error.message)
      return job
    }
    const result = await runAction({
      relayUrl: 'https://relay.example',
      repository,
      headSha: state.head,
      baseRef: 'main',
      eventName,
      eventPayload: eventPayload as never,
      relayToken: 'client-token',
      skipSnapshot: true,
      inlineFollowUps: state.inlineFollowUps,
      ...setup,
      ...(bot === JOB_TOKEN ? { githubToken: 'ghs_job_token' } : { appAuth }),
      onLog: line => state.logs.push(line),
      fetch: async (input, init) => {
        if (!String(input).endsWith('/v1/jobs'))
          return answer(input, init)
        job = JSON.parse(String(init?.body)) as JobSpec
        return Response.json({ id: job.id, connectedWorkers: state.isOffline ? 0 : 1 }, { status: 201 })
      },
      createWebSocket: () => {
        const listeners = new Map<string, (event: unknown) => void>()
        const socket: ActionWebSocket = { readyState: 1, send: () => {}, close: () => listeners.get('close')?.({}), addEventListener: (type, listener) => listeners.set(type, listener) }
        queueMicrotask(() => {
          listeners.get('open')?.({})
          const events: JobEventPayload[] = state.isOffline
            ? []
            : [
                { type: 'job.claimed', daemonId: 'd1', backend: 'claude', checksEarlier: true, asksEarlier: true },
                ...agent(job!).map(proposal => ({ type: 'job.proposal', round: 1, proposal }) as const),
                { type: 'job.completed', status: 'succeeded' },
              ]
          events.forEach((event, index) => listeners.get('message')?.({ data: JSON.stringify({ _tag: 'RelayEvent', event: { ...event, seq: index + 1, ts: index + 1, jobId: job!.id } }) }))
        })
        return socket
      },
    })
    if (result._tag === 'Err')
      throw new Error(result.error.message)
    state.jobFails = result.value.shouldFail
    return job
  }

  return {
    state,
    fetch: answer,
    appAuth,
    add,
    /** Our bot writes in the conversation of pull request 7. */
    note(body: string) {
      const at = new Date(clock += 60_000).toISOString()
      state.notes.push({ id: ++lastId, pull: 7, body, user: bot, created_at: at, edited_at: null, html_url: `https://github.com/${repository}/pull/7#issuecomment-${lastId}` })
    },
    /** The comment on the pull request, as a person sees it now. */
    overview: (number = 7) => state.overviews.get(number) ?? '',
    /** A person replies in a thread. The agent answers, and our bot publishes that. Returns our reply and the job. */
    async reply(thread: ReviewComment, text: string, agent: Partial<Reply>, { login = 'owner', type = 'User', association = 'OWNER' } = {}) {
      const said = add({ body: text, user: { login, type }, author_association: association, in_reply_to_id: thread.id, pull: thread.pull })
      const job = await send('pull_request_review_comment', { action: 'created', comment: said, pull_request: pull(thread.pull), sender: said.user }, () => [{ type: 'reply_review_comment', prNumber: thread.pull, commentId: thread.id, body: 'I see.', ...agent }])
      const own = state.comments.at(-1)!
      return { said, job, own: own === said ? undefined : own, text: own.body.replaceAll(/<!--.*?-->/g, '').trim() }
    },
    /** Reviews the newest commit. Returns the job and our comment after it. */
    async review(answer: Partial<Review> | ((job: JobSpec) => Partial<Review>) = {}, number = 7, setup: Partial<RunActionOptions> = {}) {
      const job = await send('pull_request', { action: 'synchronize', number, pull_request: pull(number), sender: { login: 'owner', type: 'User' } }, job => [{ type: 'post_review', prNumber: number, event: 'COMMENT', body: '', comments: [], findings: [], ...(typeof answer === 'function' ? answer(job) : answer) }, ...state.extra], setup)
      return { job, comment: state.overviews.get(number) ?? '', threads: state.comments.filter(comment => comment.pull === number && !comment.in_reply_to_id) }
    },
    /** A person ticks the last box under a remark. `edit` changes our comment before that. Returns what we said. */
    async tick(summary: string, { login = 'owner', type = 'User', pull: number = 7, edit = (body: string) => body } = {}) {
      const before = edit(state.overviews.get(number)!)
      const lines = before.split('\n')
      const at = lines.findIndex(line => line.includes(summary) && !line.startsWith('<!--'))
      const box = lines.findIndex((line, index) => index > at && /pulld:action:(?:dismiss|remember):/.test(line))
      const after = lines.with(box, lines[box]!.replace('[ ]', '[x]')).join('\n')
      state.overviews.set(number, after)
      await send('issue_comment', { action: 'edited', comment: { id: 9_000 + number, body: after, user: state.overviewBy, author_association: 'NONE' }, changes: { body: { from: before } }, issue: { number, pull_request: {} }, sender: { login, type } }, () => [])
      return state.notes.filter(note => note.pull === number).at(-1)
    },
    push(files: Record<string, string>, commit = SECOND) {
      state.older[state.head] = { ...state.files }
      state.head = commit
      Object.assign(state.files, files)
    },
    remove(comment: { id: number }) {
      state.comments = state.comments.filter(({ id }) => id !== comment.id)
      state.notes = state.notes.filter(({ id }) => id !== comment.id)
    },
  }
}
