import type { ActionWebSocket } from '../../src/action.ts'
import type { JobEventPayload, JobSpec, ReviewFindingProposal, SafeOutputProposal } from '../../src/protocol.ts'
import { Buffer } from 'node:buffer'
import { preparePlane1WebhookJob, publishWebhookJobOutputs } from '../../relay/src/webhook.ts'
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
const OWN = { login: 'pulld-bot[bot]', type: 'Bot' }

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

export function finding(summary: string, more: Partial<ReviewFindingProposal> = {}): ReviewFindingProposal {
  return { summary, proof: `${summary} when the list is empty.`, severity: 'high', confidence: 95, path: 'src/a.ts', line: 1, scope: 'change', ...more }
}

/**
 * A repository on GitHub with one bot of ours, reached through the Action or through the App. It keeps comments, replies
 * and threads between jobs, so a test sees what a person sees.
 */
export function threadGitHub(route: Route) {
  const state = {
    head: FIRST,
    /** The files at the newest commit. */
    files: { 'src/a.ts': 'print(rawToken)\nexport {}\n' } as Record<string, string>,
    headRepository: repository,
    permissions: { owner: 'admin', reader: 'read' } as Record<string, string>,
    comments: [] as ReviewComment[],
    overviews: new Map<number, string>(),
    resolved: new Set<number>(),
    /** Paths that GitHub refuses, as one pattern. */
    refuses: undefined as RegExp | undefined,
    calls: [] as string[],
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
      diff_hunk: '@@ -0,0 +1,2 @@\n+print(rawToken)',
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
    body: '',
    labels: [],
    changed_files: 1,
    user: { login: 'owner', type: 'User' },
    author_association: 'OWNER',
    head: { sha: state.head, ref: 'change', repo: { full_name: state.headRepository } },
    base: { sha: baseSha, ref: 'main', repo: { full_name: repository } },
  })

  const answer = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const path = url.pathname.replace(`/repos/${repository}`, '')
    const method = init?.method ?? 'GET'
    const sent = init?.body ? JSON.parse(String(init.body)) : {}
    state.calls.push(`${method} ${path}`)
    if (state.refuses?.test(`${method} ${path}`))
      return Response.json({ message: 'Not now' }, { status: 403 })
    const own = { user: OWN, performed_via_github_app: null }
    const number = Number(/^\/(?:pulls|issues)\/(\d+)/.exec(path)?.[1])
    if (/^\/pulls\/\d+$/.test(path))
      return Response.json(pull(number))
    if (/^\/pulls\/\d+\/comments$/.test(path))
      return Response.json(state.comments.filter(comment => comment.pull === number))
    const replied = /^\/pulls\/\d+\/comments\/(\d+)\/replies$/.exec(path)?.[1]
    if (replied)
      return Response.json(add({ body: sent.body, user: OWN, in_reply_to_id: Number(replied), pull: number }), { status: 201 })
    if (path.startsWith('/pulls/comments/')) {
      const comment = state.comments.find(({ id }) => id === Number(path.split('/').at(-1)))
      if (comment && method === 'PATCH')
        Object.assign(comment, { body: sent.body, updated_at: new Date(clock += 60_000).toISOString() })
      return comment ? Response.json(comment) : Response.json({}, { status: 404 })
    }
    if (path === '/pulls/comments')
      return Response.json(state.comments.toReversed().slice(0, 100))
    if (/^\/pulls\/\d+\/reviews$/.test(path)) {
      sent.comments?.forEach((comment: { path: string, line: number, body: string }) => add({ ...comment, original_line: comment.line, user: OWN, pull: number }))
      return Response.json({ id: 5 }, { status: 201 })
    }
    if (/^\/pulls\/\d+\/files$/.test(path))
      return Response.json([{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b' }])
    if (/^\/issues\/\d+\/comments$/.test(path) && method === 'GET')
      return Response.json(state.overviews.has(number) ? [{ id: 9_000 + number, body: state.overviews.get(number), ...own }] : [])
    if (/^\/issues\/(?:\d+\/comments|comments\/\d+)$/.test(path)) {
      state.overviews.set(Number.isNaN(number) ? Number(path.split('/').at(-1)) - 9_000 : number, sent.body)
      return Response.json({ id: 9_000 + number, body: sent.body, ...own }, { status: 201 })
    }
    const login = /^\/collaborators\/([^/]+)\/permission$/.exec(path)?.[1]
    if (login)
      return Response.json({ permission: state.permissions[decodeURIComponent(login)] ?? 'none' })
    if (path.startsWith('/contents/')) {
      const text = url.searchParams.get('ref') === state.head ? state.files[path.replace('/contents/', '')] : undefined
      return text === undefined ? Response.json({}, { status: 404 }) : Response.json({ type: 'file', encoding: 'base64', size: text.length, content: Buffer.from(text).toString('base64') })
    }
    if (path === '/graphql') {
      if (sent.query.includes('resolveReviewThread')) {
        state.resolved.add(Number(sent.variables.threadId.slice(1)))
        return Response.json({ data: { resolveReviewThread: { thread: { id: sent.variables.threadId, isResolved: true } } } })
      }
      const nodes = state.comments.filter(comment => comment.pull === sent.variables?.number && !comment.in_reply_to_id).map(({ id, body, path, line, original_line: originalLine, user }) => ({
        id: `T${id}`,
        isResolved: state.resolved.has(id),
        comments: { nodes: [{ databaseId: id, body, path, line, originalLine, author: { __typename: user.type, login: user.login.replace('[bot]', '') } }] },
      }))
      return Response.json({ data: { repository: { pullRequest: { reviewThreads: { nodes } } } } })
    }
    if (path.startsWith('/compare/')) {
      return String(new Headers(init?.headers).get('accept')).includes('diff')
        ? new Response(diffOf('src/a.ts'))
        : Response.json({ files: [{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-old\n+new' }] })
    }
    if (path === '/branches/main')
      return Response.json({ protected: false })
    if (/\/check-runs$/.test(path))
      return method === 'GET' ? Response.json({ total_count: 1, check_runs: [{ id: 8, name: 'test', status: 'completed', conclusion: 'success', app: { id: 15368 } }] }) : Response.json({ id: 5 }, { status: 201 })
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
  async function send(eventName: string, payload: Record<string, unknown>, agent: (job: JobSpec) => SafeOutputProposal[]): Promise<JobSpec | undefined> {
    let job: JobSpec | undefined
    const eventPayload = { repository: { full_name: repository, default_branch: 'main' }, installation: { id: 1 }, ...payload }
    if (route === 'GitHub App') {
      const event = classifyWebhookEvent({ eventName, payload: eventPayload, botHandle: 'pulld' } as never)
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
          ...(typeof commentId === 'number' ? { replyTo: { commentId, isTrusted: spec.trustTier === 'trusted' } } : {}),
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
      appAuth,
      onLog: line => state.logs.push(line),
      fetch: async (input, init) => {
        if (!String(input).endsWith('/v1/jobs'))
          return answer(input, init)
        job = JSON.parse(String(init?.body)) as JobSpec
        return Response.json({ id: job.id, connectedWorkers: 1 }, { status: 201 })
      },
      createWebSocket: () => {
        const listeners = new Map<string, (event: unknown) => void>()
        const socket: ActionWebSocket = { readyState: 1, send: () => {}, close: () => listeners.get('close')?.({}), addEventListener: (type, listener) => listeners.set(type, listener) }
        queueMicrotask(() => {
          listeners.get('open')?.({})
          const events: JobEventPayload[] = [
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
    return job
  }

  return {
    state,
    fetch: answer,
    appAuth,
    add,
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
    async review(answer: Partial<Review> | ((job: JobSpec) => Partial<Review>) = {}, number = 7) {
      const job = await send('pull_request', { action: 'synchronize', number, pull_request: pull(number), sender: { login: 'owner', type: 'User' } }, job => [{ type: 'post_review', prNumber: number, event: 'COMMENT', body: '', comments: [], findings: [], ...(typeof answer === 'function' ? answer(job) : answer) }])
      return { job, comment: state.overviews.get(number) ?? '', threads: state.comments.filter(comment => comment.pull === number && !comment.in_reply_to_id) }
    },
    push(files: Record<string, string>, commit = SECOND) {
      state.head = commit
      Object.assign(state.files, files)
    },
    remove(comment: ReviewComment) {
      state.comments.splice(state.comments.indexOf(comment), 1)
    },
  }
}
