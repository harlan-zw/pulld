import type { ActionWebSocket } from '../src/action.ts'
import type { JsonObject } from '../src/types.ts'
import { describe, expect, it } from 'vitest'
import { runActionFromEnv } from '../src/action.ts'
import { runCli } from '../src/cli.ts'

const sha = 'a'.repeat(40)
const person = (login: string) => ({ login, type: 'User' })
const comment = (login: string, change: JsonObject = {}): JsonObject => ({ id: 5, body: '@pulld repair', user: person(login), author_association: login === 'visitor' ? 'NONE' : 'MEMBER', ...change })
const issue = { number: 7, state: 'open', user: person('visitor'), author_association: 'NONE', pull_request: { url: 'https://api.github.com/repos/acme/app/pulls/7' } }
const pull = { number: 7, state: 'open', user: person('visitor'), author_association: 'NONE', labels: [], head: { ref: 'fix', sha, repo: { id: 2, full_name: 'visitor/app' } }, base: { ref: 'main', sha: 'b'.repeat(40), repo: { id: 1, full_name: 'acme/app' } } }
const refusal = 'This change is from outside. This machine works on such a change only with an API key or a local model.'

/** Runs the Action against a daemon that gives one answer. Returns the comments it writes, and what it tells the daemon. */
async function act(eventName: string, event: JsonObject | undefined, answer: { status: string, message: string }, env: Record<string, string> = {}) {
  const written: { path: string, body: string }[] = []
  const jobs: JsonObject[] = []
  const labels = new Set<string>()
  const everSet = new Set<string>()
  await runActionFromEnv({
    INPUT_RELAY_URL: 'https://relay.example.com',
    INPUT_PROMPT: 'Do it.',
    INPUT_SKIP_SNAPSHOT: 'true',
    GITHUB_REPOSITORY: 'acme/app',
    GITHUB_SHA: 'b'.repeat(40),
    GITHUB_TOKEN: 'token',
    GITHUB_WORKSPACE: '/nowhere',
    GITHUB_EVENT_NAME: eventName,
    ...env,
  }, {
    relayToken: 'token',
    onLog: () => {},
    ...(event ? { eventPayload: { repository: { id: 1, full_name: 'acme/app', default_branch: 'main', owner: { login: 'acme' } }, sender: person('ana'), ...event } } : {}),
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as JsonObject : {}
      if (url.hostname === 'relay.example.com') {
        if (body.trigger)
          jobs.push(body)
        return Response.json({ id: body.id, state: 'queued', connectedWorkers: 1 }, { status: 201 })
      }
      if (init?.method === 'POST' && /comments(?:\/5\/replies)?$/.test(url.pathname))
        written.push({ path: url.pathname.replace('/repos/acme/app', ''), body: String(body.body).replace('<!-- pulld:not-started -->\n', '') })
      const label = /\/issues\/7\/labels\/?(.*)$/.exec(url.pathname)
      if (init?.method === 'POST' && label)
        [body.labels].flat().forEach(name => labels.add(String(name)) && everSet.add(String(name)))
      if (init?.method === 'DELETE' && label)
        labels.delete(decodeURIComponent(label[1]!))
      if (url.pathname.endsWith('/permission'))
        return Response.json({ permission: 'read' })
      return Response.json(url.pathname.endsWith('/pulls/7') ? { ...pull, ...(event?.pull_request as JsonObject), labels: [...labels].map(name => ({ name })) } : /comments|reviews|files|check-runs$/.test(url.pathname) && !init?.method ? [] : { id: 6 })
    },
    createWebSocket: (url) => {
      const listeners = new Map<string, ((event: unknown) => void)[]>()
      const socket = {
        readyState: 1,
        send: () => {},
        close: () => {},
        addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, [...listeners.get(type) ?? [], listener]),
      }
      setTimeout(() => {
        for (const listener of listeners.get('open') ?? [])
          listener({})
        const data = JSON.stringify({ _tag: 'RelayEvent', event: { seq: 1, ts: 1, jobId: new URL(url).searchParams.get('jobId'), type: 'job.completed', ...answer } })
        for (const listener of listeners.get('message') ?? [])
          listener({ data })
      }, 5)
      return socket as unknown as ActionWebSocket
    },
  })
  return { written, jobs, labels: [...labels], everSet: [...everSet] }
}

describe('a job that does not start', () => {
  const outside = { status: 'cancelled', message: `[pulld:deferred:outside_change] Not started. ${refusal}` }
  it.each<[string, string, JsonObject, { status: string, message: string }, { path: string, body: string }[]]>([
    ['a member asks for a repair in a comment', 'issue_comment', { action: 'created', issue, comment: comment('ana') }, outside, [{ path: '/issues/7/comments', body: `Not started. ${refusal}` }]],
    ['a member asks in a thread on the code', 'pull_request_review_comment', { action: 'created', pull_request: pull, comment: comment('ana', { id: 9, in_reply_to_id: 5, body: '@pulld why?' }) }, outside, [{ path: '/pulls/7/comments/5/replies', body: `Not started. ${refusal}` }]],
    ['no program of the daemon can answer', 'issue_comment', { action: 'created', issue, comment: comment('ana') }, { status: 'failed', message: 'Pulldemon does not know where this change comes from. Try again, or give this machine an API key or a local model.' }, [{ path: '/issues/7/comments', body: 'Not started. Pulldemon does not know where this change comes from. Try again, or give this machine an API key or a local model.' }]],
    ['the daemon failed for a reason that is not for the public', 'issue_comment', { action: 'created', issue, comment: comment('ana') }, { status: 'failed', message: 'ENOENT /home/ana/notes' }, []],
    ['our own answer, written with the token of a person', 'issue_comment', { action: 'created', issue, comment: comment('ana', { body: `<!-- pulld:not-started -->\nNot started. ${refusal}` }) }, outside, []],
    ['a visitor writes a comment', 'issue_comment', { action: 'created', sender: person('visitor'), issue, comment: comment('visitor', { body: 'Hello.' }) }, outside, []],
    ['CI fails on a fork, so nobody asked', 'workflow_run', { action: 'completed', workflow_run: { id: 4, event: 'pull_request', conclusion: 'failure', head_sha: sha, head_branch: 'fix', head_repository: { id: 2, full_name: 'visitor/app' }, pull_requests: [], actor: person('visitor') } }, outside, []],
  ])('says why on GitHub when somebody asked: %s', async (_, eventName, event, answer, comments) => {
    expect((await act(eventName, event, answer)).written).toEqual(comments)
  })

  it('leaves no label that says it still works', async () => {
    const branch = { ...pull, head: { ...pull.head, repo: { id: 1, full_name: 'acme/app' } } }
    const event = { action: 'labeled', label: { name: 'pulld:repair' }, pull_request: branch }
    const run = await act('pull_request', event, outside)
    expect(run).toMatchObject({ everSet: ['pulld:working'], labels: [], written: [{ path: '/issues/7/comments', body: `Not started. ${refusal}` }] })
  })
})

describe('a job without an event of GitHub', () => {
  const done = { status: 'succeeded', message: 'Done.' }
  const inside = { changeFromInside: true, changeAuthors: [] }
  it.each<[string, Record<string, string>, JsonObject]>([
    ['at a terminal', { INPUT_PR_NUMBER: '7' }, inside],
    ['in a workflow, for a pull request', { INPUT_PR_NUMBER: '7', GITHUB_ACTIONS: 'true' }, { changeFromInside: null }],
    ['in a scheduled workflow, without a target', { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'schedule' }, inside],
    ['in a workflow that a comment started, without a target', { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'issue_comment' }, { changeFromInside: null }],
    ['in another CI', { CI: '1' }, { changeFromInside: null }],
  ])('says where the change comes from: the Action %s', async (_, env, origin) => {
    expect((await act('issue_comment', undefined, done, env)).jobs).toEqual([expect.objectContaining({ metadata: expect.objectContaining(origin) })])
  })

  it.each<[string, Record<string, string>, JsonObject, string[]?]>([
    ['at a terminal', {}, inside],
    ['in a workflow', { GITHUB_ACTIONS: 'true' }, { changeFromInside: null, changeAuthors: null }],
    ['in a scheduled workflow, without a target', { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'schedule' }, inside, []],
    ['in a workflow that a comment started, without a target', { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'issue_comment' }, { changeFromInside: null, changeAuthors: null }, []],
    ['in another CI', { CI: 'true' }, { changeFromInside: null, changeAuthors: null }],
  ])('says where the change comes from: pulldemon submit %s', async (_, env, metadata, target = ['--pr', '7']) => {
    const jobs: JsonObject[] = []
    const code = await runCli(['submit', '--relay', 'https://relay.example.com', '--token', 'token', '--repo', 'acme/app', '--prompt', 'Look.', '--outputs', 'comment', ...target], {
      env: { HOME: '/nowhere', ...env },
      stdout: () => {},
      stderr: () => {},
      fetch: async (_url, init) => {
        jobs.push(JSON.parse(String(init?.body)) as JsonObject)
        return Response.json({ id: 'job-1' }, { status: 201 })
      },
    })
    expect(code).toBe(0)
    expect(jobs).toEqual([expect.objectContaining({ metadata })])
  })
})
