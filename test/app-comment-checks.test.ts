import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { handleCheckSuiteCompletedWebhook } from '../relay/src/webhook.ts'
import { renderReview } from '../src/core/render.ts'
import { canonicalReview, readReviewResult } from '../src/review-format.ts'
import { ok } from '../src/types.ts'

const repository = 'acme/app'
const headSha = 'a'.repeat(40)
const base = { ref: 'main', sha: 'b'.repeat(40) }

/** One pull request with our finished comment. `conclusion` is the result of its only check. */
async function finishChecks(options: { conclusion: string | null, riskFlag?: boolean, meanwhile?: string, refuse?: boolean, optional?: { name: string, status: string, conclusion: string | null }, policy?: string | number }) {
  const { header } = canonicalReview({ repository, prNumber: 7, headSha, baseRef: base.ref, reviewedBaseSha: base.sha, findings: [], memory: { checks: 'running' }, ...(options.riskFlag ? { riskFlag: { kind: 'review', label: 'fork PR' } } : {}) })
  const comment = { id: 91, body: `${header}\n${renderReview({ repository, headSha, problems: [], possible: [], notes: [], files: 2, checks: { state: 'running' } }, '<sub>Automated review</sub>')}`, user: { login: 'pulld-bot[bot]' }, performed_via_github_app: { id: 88 } }
  const labels: string[] = []
  let edits = 0
  const result = await handleCheckSuiteCompletedWebhook({
    event: { _tag: 'CheckSuiteCompleted', repo: repository, headSha, prNumbers: [7] } as Parameters<typeof handleCheckSuiteCompletedWebhook>[0]['event'],
    appAuth: { appId: 88, token: async () => ok({ token: 'ghs_test', expiresAt: '2099-01-01T00:00:00Z', installationId: 1 }), identity: async () => ok({ id: 88, slug: 'pulld-bot' }), invalidate: () => {} } as never,
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname.replace('/repos/acme/app', '')
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      if (path === '/pulls/7')
        return Response.json({ number: 7, state: 'open', draft: false, head: { sha: headSha, repo: { full_name: repository } }, base, merge_commit_sha: null, labels: [] })
      if (path === '/issues/7/comments')
        return Response.json([{ ...comment }])
      if (path === '/issues/comments/91') {
        if (init?.method === 'PATCH') {
          if (options.refuse)
            return Response.json({}, { status: 502 })
          edits++
          comment.body = body.body
        }
        else if (options.meanwhile) {
          comment.body = options.meanwhile
        }
        return Response.json(comment)
      }
      if (path === '/issues/7/labels') {
        labels.push(...body.labels)
        return Response.json([])
      }
      if (path === '/branches/main')
        return Response.json({ protection: { required_status_checks: { checks: [{ context: 'test' }] } } })
      if (path.startsWith('/rules/'))
        return Response.json([])
      if (path.endsWith('/check-runs')) {
        return Response.json({ check_runs: [
          { id: 1, name: 'Pulld / Review', status: 'completed', conclusion: 'neutral', app: { id: 88 } },
          { id: 2, name: 'test', status: options.conclusion ? 'completed' : 'in_progress', conclusion: options.conclusion },
          ...(options.optional ? [{ id: 3, ...options.optional }] : []),
        ] })
      }
      if (path.endsWith('/status'))
        return Response.json({ statuses: [] })
      if (path === '/contents/.pulld.yaml' && typeof options.policy === 'number')
        return Response.json({}, { status: options.policy })
      if (path === '/contents/.pulld.yaml' && typeof options.policy === 'string')
        return Response.json({ type: 'file', encoding: 'base64', size: options.policy.length, content: Buffer.from(options.policy).toString('base64') })
      return Response.json({}, { status: 404 })
    },
  })
  return { result, labels, edits, body: comment.body }
}

it('finishes the comment of the GitHub App when the checks end', async () => {
  const passed = await finishChecks({ conclusion: 'success' })
  expect(passed.body).toContain('🟢 **No problems found.**')
  expect(passed.body).toContain('Checks passed.')
  expect(passed.edits).toBe(1)

  const failed = await finishChecks({ conclusion: 'failure' })
  expect(failed.body).toContain('🟡 **No problems found, but a check failed.**')
  expect(failed.body).toContain('`test` failed on this commit.')
  expect(failed.labels).toEqual(['pulld:blocked'])
})

it('changes only the words, so a review for a person stays one', async () => {
  const { body, labels } = await finishChecks({ conclusion: 'success', riskFlag: true })
  expect(readReviewResult(body)).toMatchObject({ result: 'review', checks: 'passed' })
  expect(labels).toEqual(['pulld:needs-review'])
})

it.each([
  ['a check still runs', { conclusion: null }],
  ['a new review took the comment', { conclusion: 'success', meanwhile: '<!-- pulld:overview:pr-7 -->\nA new review.' }],
] as const)('leaves the comment alone when %s', async (_, options) => {
  expect((await finishChecks(options)).edits).toBe(0)
})

it('sets the label first, and asks for another try when GitHub refuses the comment', async () => {
  const { result, labels } = await finishChecks({ conclusion: 'failure', refuse: true })
  expect(labels).toEqual(['pulld:blocked'])
  expect(result._tag).toBe('Err')
})

describe('with an optional check that is red', () => {
  const optional = { name: 'Vercel', status: 'completed', conclusion: 'failure' }

  it('takes the result of the other checks, and shows the red one', async () => {
    const { body, labels } = await finishChecks({ conclusion: 'success', optional, policy: 'optionalChecks: [Vercel]\n' })
    expect(body).toContain('🟢 **No problems found.**')
    expect(body).toContain('`Vercel` failed')
    expect(labels).toEqual(['pulld:ready'])
  })

  it('still names a red check that counts', async () => {
    const { body, labels } = await finishChecks({ conclusion: 'failure', optional, policy: 'optionalChecks: [Vercel]\n' })
    expect(body).toContain('`test` failed on this commit.')
    expect(labels).toEqual(['pulld:blocked'])
  })

  it.each([['a repository without the list', 'preset: balanced\n'], ['a file that nobody can parse', 'optionalChecks: {'], ['a required check in the list', 'optionalChecks: [test]\n']])('counts it with %s', async (_, policy) => {
    const { labels } = await finishChecks({ conclusion: 'success', optional, policy })
    expect(labels).toEqual(['pulld:blocked'])
  })

  it('asks for another try when GitHub does not show the list', async () => {
    const { result, labels, edits } = await finishChecks({ conclusion: 'success', optional, policy: 502 })
    expect([result._tag, labels, edits]).toEqual(['Err', [], 0])
  })
})
