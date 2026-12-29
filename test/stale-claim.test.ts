import type { ActionWebSocket } from '../src/action.ts'
import type { JsonObject } from '../src/types.ts'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runAction } from '../src/action.ts'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
})
afterEach(() => {
  vi.useRealTimers()
})

const HEAD = 'a'.repeat(40)
const open = { number: 7, state: 'open', draft: false, user: { login: 'lead', type: 'User' }, author_association: 'OWNER', head: { sha: HEAD, repo: { full_name: 'acme/app' } }, base: { ref: 'main', sha: 'b'.repeat(40) } }

/** Queues one review. A daemon takes it after `wait` milliseconds, when GitHub shows `live`. */
async function takeAfter(wait: number, live: JsonObject | undefined, eventName = 'pull_request') {
  let now: JsonObject | undefined = open
  let reads = 0
  let jobId = ''
  let metadata: JsonObject = {}
  let comment = ''
  const sent: JsonObject[] = []
  const listeners = new Map<string, (event: unknown) => void>()
  const socket: ActionWebSocket = {
    readyState: 1,
    send: text => sent.push(JSON.parse(String(text))),
    close: () => {},
    addEventListener: (type, listener) => listeners.set(type, listener),
  }
  const receive = (seq: number, event: JsonObject) => listeners.get('message')!({ data: JSON.stringify({ _tag: 'RelayEvent', event: { seq, ts: seq, jobId, ...event } }) })
  let markReady!: () => void
  const ready = new Promise<void>((resolve) => {
    markReady = resolve
  })
  const result = runAction({
    repository: 'acme/app',
    headSha: HEAD,
    eventName,
    eventPayload: eventName === 'pull_request'
      ? { action: 'opened', pull_request: open, repository: { full_name: 'acme/app' } }
      : { action: 'created', issue: { ...open, pull_request: {} }, comment: { id: 3, body: '@pulld review', user: open.user, author_association: 'OWNER' }, sender: open.user, repository: { full_name: 'acme/app' } },
    relayUrl: 'https://relay.example.com',
    relayToken: 'relay-token',
    githubToken: 'gh-token',
    skipSnapshot: true,
    dedicatedSecurityPass: false,
    onLog: () => {},
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname
      if (path === '/v1/jobs') {
        ({ id: jobId, metadata } = JSON.parse(String(init?.body)))
        return Response.json({ id: jobId, connectedWorkers: 1 }, { status: 201 })
      }
      if (path.endsWith('/pulls/7/files'))
        return Response.json([{ filename: 'src/math.ts', additions: 1, deletions: 1, status: 'modified', patch: '-return 1\n+return 2' }])
      if (path.endsWith('/pulls/7')) {
        reads++
        return now ? Response.json(now) : Response.json({}, { status: 502 })
      }
      if (/\/issues\/(?:7\/comments|comments\/9)$/.test(path) && init?.method !== undefined && init.method !== 'GET') {
        comment = JSON.parse(String(init.body)).body
        return Response.json({ id: 9 }, { status: 201 })
      }
      if (path.endsWith('/issues/comments/9'))
        return Response.json({ id: 9, body: comment })
      return Response.json([])
    },
    createWebSocket: () => {
      queueMicrotask(() => {
        listeners.get('open')!({})
        markReady()
      })
      return socket
    },
  })
  await ready
  await vi.advanceTimersByTimeAsync(wait)
  now = live
  const before = reads
  receive(1, { type: 'job.claimed', daemonId: 'worker', backend: 'claude' })
  await vi.advanceTimersByTimeAsync(20_000)
  const seen = { asked: reads > before, cancelled: sent.some(frame => frame._tag === 'ClientCancel'), metadata }
  if (!seen.cancelled) {
    receive(2, { type: 'job.proposal', round: 1, proposal: { type: 'post_review', prNumber: 7, event: 'COMMENT', body: '', comments: [], findings: [] } })
    receive(3, { type: 'job.completed', status: 'succeeded' })
  }
  const pending = result.then(value => ({ ...seen, result: value, comment }))
  await vi.advanceTimersByTimeAsync(60_000)
  return pending
}

it.each([
  ['closed', { ...open, state: 'closed', merged: true }, 'The pull request is closed.'],
  ['replaced', { ...open, head: { ...open.head, sha: 'c'.repeat(40) } }, 'The pull request has changed since.'],
])('stops a review that waited and is %s when a machine takes it', async (_name, live, words) => {
  const seen = await takeAfter(60_000, live)
  expect(seen).toMatchObject({ asked: true, cancelled: true, result: { _tag: 'Ok', value: { neutralReason: 'no_op', shouldFail: false } } })
  expect(seen.comment).toContain('Not reviewed. Nobody needs this review any more.')
  expect(seen.comment).toContain(words)
})

it.each([
  ['nothing changed', open, 'pull_request'],
  ['GitHub does not answer', undefined, 'pull_request'],
  // A person can ask for a review of a draft.
  ['a person asked for it on a draft', { ...open, draft: true }, 'issue_comment'],
])('goes on when %s', async (_name, live, eventName) => {
  expect(await takeAfter(60_000, live, eventName)).toMatchObject({ asked: true, cancelled: false })
})

it('asks nothing more when a machine takes the review at once', async () => {
  const seen = await takeAfter(500, { ...open, state: 'closed' })
  expect(seen).toMatchObject({ asked: false, cancelled: false })
  // The machine uses this to give a late cancel some time.
  expect(seen.metadata.queuedAt).toEqual(expect.any(Number))
})
