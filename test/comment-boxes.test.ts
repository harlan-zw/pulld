import type { ActionWebSocket } from '../src/action.ts'
import type { JobEventPayload } from '../src/protocol.ts'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { runActionFromEnv } from '../src/action.ts'

let workspace = ''
afterEach(async () => {
  if (workspace)
    await rm(workspace, { recursive: true, force: true })
})

/** Publishes one review with one follow-up and returns the comment that a person sees. */
async function publishedReview(env: Record<string, string>): Promise<string> {
  workspace = await mkdtemp(join(tmpdir(), 'pulld-boxes-'))
  let jobId = ''
  let comment = ''
  const events: JobEventPayload[] = [
    { type: 'job.claimed', daemonId: 'd1', backend: 'claude' },
    {
      type: 'job.proposal',
      round: 1,
      proposal: {
        type: 'post_review',
        prNumber: 42,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [{ summary: 'Label is lost', proof: 'The upsert drops it.', fix: 'Keep it.', severity: 'medium', confidence: 90, path: 'src/a.ts', line: 1, scope: 'change' }],
      },
    },
    { type: 'job.completed', status: 'succeeded' },
  ]
  const result = await runActionFromEnv({
    GITHUB_REPOSITORY: 'acme/app',
    GITHUB_SHA: 'a'.repeat(40),
    GITHUB_WORKSPACE: workspace,
    GITHUB_TOKEN: 'ghs_test_token',
    INPUT_RELAY_URL: 'https://relay.example.com',
    INPUT_PROMPT: 'Review this PR.',
    INPUT_TRIGGER: 'pr_review',
    INPUT_PR_NUMBER: '42',
    INPUT_SKIP_SNAPSHOT: 'true',
    INPUT_POST_WORKING_COMMENT: 'false',
    ...env,
  }, {
    relayToken: 'static-client-token',
    onLog: () => {},
    fetch: async (input, init) => {
      const url = String(input instanceof Request ? input.url : input)
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: string, body?: string }
      if (url.endsWith('/v1/jobs')) {
        jobId = body.id ?? ''
        return Response.json({ id: jobId, connectedWorkers: 1 }, { status: 201 })
      }
      if (init?.method === 'POST' && url.endsWith('/issues/42/comments')) {
        comment = body.body ?? ''
        return Response.json({ id: 4201, html_url: 'https://github.com/acme/app/pull/42#issuecomment-4201' }, { status: 201 })
      }
      return Response.json(/\/(?:comments|reviews|labels|files)\b/.test(url) ? [] : {})
    },
    createWebSocket: () => {
      const listeners = new Map<string, (event: unknown) => void>()
      const socket: ActionWebSocket = {
        readyState: 1,
        send: () => {},
        close: () => listeners.get('close')?.({}),
        addEventListener: (type, listener) => listeners.set(type, listener),
      }
      queueMicrotask(() => {
        listeners.get('open')?.({})
        events.forEach((event, index) => listeners.get('message')?.({
          data: JSON.stringify({ _tag: 'RelayEvent', event: { ...event, seq: index + 1, ts: index + 1, jobId } }),
        }))
      })
      return socket
    },
  })
  expect(result._tag).toBe('Ok')
  expect(comment).toContain('Label is lost')
  return comment
}

describe('comment boxes', () => {
  it.each([{}, { INPUT_COMMENT_BOXES: 'true' }, { INPUT_COMMENT_BOXES: '' }])('offers boxes to existing callers with %j', async (env) => {
    expect(await publishedReview(env)).toContain('- [ ] Dismiss')
  })

  it('offers no box when the workflow does not listen for edited comments', async () => {
    expect(await publishedReview({ INPUT_COMMENT_BOXES: 'false' })).not.toContain('- [ ]')
  })

  it('reaches the action from both GitHub entry points and stays on by default', async () => {
    const action = parse(await readFile('action.yml', 'utf8'))
    const workflow = parse(await readFile('.github/workflows/pulld.yml', 'utf8'))
    expect(action.inputs['comment-boxes'].default).toBe('true')
    expect(workflow.on.workflow_call.inputs['comment-boxes']).toMatchObject({ type: 'boolean', default: true })
    for (const steps of [action.runs.steps, workflow.jobs.pulld.steps]) {
      const step = steps.find((item: { name?: string }) => item.name === 'Run Pulld Action')
      expect(step.env.INPUT_COMMENT_BOXES).toBe(`\${{ inputs.comment-boxes }}`)
    }
  })
})
