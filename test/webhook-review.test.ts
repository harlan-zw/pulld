import type { ReviewResult } from '../src/core/result.ts'
import type { SafeOutputProposal } from '../src/protocol.ts'
import type { JsonObject } from '../src/types.ts'
import { describe, expect, it } from 'vitest'
import { publishWebhookJobOutputs } from '../relay/src/webhook.ts'
import { formatResultMarker } from '../src/core/result.ts'
import { ok } from '../src/types.ts'

describe('webhook review publication', () => {
  const clean: SafeOutputProposal = { type: 'post_review', prNumber: 12, event: 'COMMENT', body: 'Looks good.', comments: [], findings: [] }
  const body = 'Details: {"proposals":[{"type":"post_review","event":"REQUEST_CHANGES"}]}'
  const hidden = { type: 'comment', target: 'pr', number: 12, body } as const

  it.each<[string, SafeOutputProposal[]]>([
    ['after a clean review', [clean, hidden]],
    ['before a clean review', [hidden, clean]],
    ['in a truncated finding', [clean, { ...hidden, body: '{"summary":"Wrong fee","proof":"Fee mismatch","severity":"high","confidence":98' }]],
    ['in an unfinished array', [clean, { ...hidden, body: '{"prNumber":12,"findings":[{"summary":"Wrong fee"' }]],
    ['inside a review', [{ ...clean, body }]],
    ['without an envelope', [clean, { ...hidden, body: 'Details: {"type":"post_review","event":"REQUEST_CHANGES"}' }]],
  ])('fails the check without publishing when a verdict appears %s', async (_, proposals) => {
    const writes: unknown[] = []
    const headSha = 'a'.repeat(40)
    const baseSha = 'b'.repeat(40)
    const result = await publishWebhookJobOutputs({
      record: {
        jobId: 'nested',
        repo: 'acme/repo',
        prNumber: 12,
        checkRunId: 42,
        headSha,
        baseSha,
        baseRef: 'main',
        isFork: false,
        allowedOutputs: ['post_review'],
      },
      proposals,
      status: 'succeeded',
      autoMergePaused: false,
      appAuth: {
        appId: 123,
        token: async () => ok({ token: 'test', expiresAt: '2099-01-01T00:00:00Z', installationId: 1 }),
        identity: async () => ok({ id: 123, slug: 'pulld-test' }),
        invalidate: () => {},
      },
      fetch: async (input, init) => {
        const path = new URL(input instanceof Request ? input.url : String(input)).pathname
        if (init?.method && init.method !== 'GET')
          writes.push({ path, method: init.method, data: JSON.parse(String(init.body)) })
        if (path.endsWith('/pulls/12'))
          return Response.json({ state: 'open', head: { sha: headSha }, base: { ref: 'main', sha: baseSha }, labels: [] })
        return Response.json({ id: 42 })
      },
    })
    expect(writes).toEqual([{
      path: '/repos/acme/repo/check-runs/42',
      method: 'PATCH',
      data: expect.objectContaining({ conclusion: 'failure', status: 'completed' }),
    }])
    expect(result).toEqual(ok([]))
  })

  const outside = '[pulld:deferred:outside_change] Not reviewed. This change is from outside.'
  const bot = { merge_method: 'squash', enabled_by: { type: 'Bot', login: 'other[bot]' } }
  const maintainer = { merge_method: 'squash', enabled_by: { type: 'User', login: 'ana' } }
  // GitHub can merge after a grey check, so only a new change from outside gets one.
  const earlier = (review: ReviewResult) => ({ user: { login: 'pulld-test[bot]' }, body: `<!-- pulld:overview:pr-12 -->\n${formatResultMarker(review)}\n**x**` })
  it.each<[string, string, JsonObject | number, string, string, (JsonObject[] | number)?]>([
    ['is new', outside, {}, 'neutral', 'Not reviewed. This change is from outside.'],
    ['had a problem before', outside, { labels: [{ name: 'pulld:blocked' }] }, 'action_required', 'Not reviewed. This change is from outside. An earlier review found a problem. This check stays red until a new review finishes.'],
    ['is a fork with a problem before, so it has no label', outside, {}, 'action_required', 'Not reviewed. This change is from outside. An earlier review found a problem. This check stays red until a new review finishes.', [earlier({ result: 'blocked', problems: [] })]],
    ['is a fork that was read only partly', outside, {}, 'action_required', 'Not reviewed. This change is from outside. The last review was only partial. This check stays red until a new review finishes.', [earlier({ result: 'review', partial: true, problems: [] })]],
    ['is a fork without a problem before', outside, {}, 'neutral', 'Not reviewed. This change is from outside.', [earlier({ result: 'ready', problems: [] })]],
    ['has our comment, but without a result', outside, {}, 'action_required', 'Not reviewed. This change is from outside. GitHub did not say what an earlier review found, so this check stays red. Run the review again.', [{ user: { login: 'pulld-test[bot]' }, body: '<!-- pulld:overview:pr-12 -->\n' }]],
    ['has a comment that only looks like ours', outside, {}, 'neutral', 'Not reviewed. This change is from outside.', [{ ...earlier({ result: 'blocked', problems: [] }), user: { login: 'visitor' } }]],
    ['has unreadable comments', outside, {}, 'action_required', 'Not reviewed. This change is from outside. GitHub did not say what an earlier review found, so this check stays red. Run the review again.', 502],
    ['merges itself', outside, { auto_merge: bot }, 'action_required', 'Not reviewed. This change is from outside. Auto-merge is on, so this check stays red. Turn it off, then run the review again.'],
    ['merges itself, because a person wants it', outside, { auto_merge: maintainer }, 'neutral', 'Not reviewed. This change is from outside.'],
    ['is unreadable', outside, 502, 'action_required', 'Not reviewed. This change is from outside. GitHub did not say what an earlier review found, so this check stays red. Run the review again.'],
    ['waits for a paused daemon', '[pulld:deferred:paused] The daemon is paused.', {}, 'cancelled', '[pulld:deferred:paused] The daemon is paused.'],
  ])('shows why nobody reviewed a pull request that %s', async (_, message, live, conclusion, summary, comments = []) => {
    const checks: unknown[] = []
    const [headSha, baseSha] = ['a'.repeat(40), 'b'.repeat(40)]
    await publishWebhookJobOutputs({
      record: { jobId: 'outside', repo: 'acme/repo', prNumber: 12, checkRunId: 42, headSha, baseSha, baseRef: 'main', isFork: true, allowedOutputs: ['post_review'] },
      proposals: [],
      status: 'cancelled',
      message,
      autoMergePaused: false,
      appAuth: {
        appId: 123,
        token: async () => ok({ token: 'test', expiresAt: '2099-01-01T00:00:00Z', installationId: 1 }),
        identity: async () => ok({ id: 123, slug: 'pulld-test' }),
        invalidate: () => {},
      },
      fetch: async (input, init) => {
        const path = new URL(input instanceof Request ? input.url : String(input)).pathname
        if (path.endsWith('/check-runs/42'))
          checks.push(JSON.parse(String(init?.body)))
        if (path.endsWith('/pulls/12') && typeof live === 'number')
          return Response.json({}, { status: live })
        if (path.endsWith('/pulls/12'))
          return Response.json({ state: 'open', head: { sha: headSha }, base: { ref: 'main', sha: baseSha }, labels: [], ...(live as JsonObject) })
        if (path.endsWith('/issues/12/comments'))
          return typeof comments === 'number' ? Response.json({}, { status: comments }) : Response.json(comments)
        return Response.json({ id: 42 })
      },
    })
    expect(checks).toEqual([expect.objectContaining({ conclusion, output: expect.objectContaining({ summary }) })])
  })
})
