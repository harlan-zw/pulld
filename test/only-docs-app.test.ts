import type { JobSpec } from '../src/protocol.ts'
import type { JsonObject } from '../src/types.ts'
import { describe, expect, it } from 'vitest'
import { preparePlane1WebhookJob } from '../relay/src/webhook.ts'
import { classifyWebhookEvent } from '../src/advisory/index.ts'
import { readReviewResult, renderCanonicalReviewComment } from '../src/review-format.ts'
import { ok } from '../src/types.ts'
import { lintReviewText } from './fixtures/comment-lint.ts'

const [head, base, old] = ['a', 'b', 'c'].map(letter => letter.repeat(40)) as [string, string, string]
const ours = { user: { login: 'pulld-bot[bot]', type: 'Bot' }, performed_via_github_app: { id: 42 } }
const problem = { summary: 'Fees are charged twice', proof: 'Both call it.', severity: 'high' as const, confidence: 95, path: 'src/a.ts', line: 1 }
const older = (blocks: boolean) => renderCanonicalReviewComment({ repository: 'acme/app', prNumber: 7, headSha: old, baseRef: 'main', reviewedBaseSha: base, findings: blocks ? [problem] : [] })

interface Given {
  action?: string
  comment?: string
  labels?: string[]
  policy?: string
  path?: string
  /** GitHub says that more files changed than it lists. */
  files?: number
  /** Sends a request with the button on the check. */
  button?: boolean
  description?: string
  /** The description before an edit. */
  descriptionBefore?: string
}

const appAuth = {
  appId: 42,
  token: async () => ok({ token: 'ghs_test_token', expiresAt: '2099-01-01T00:00:00Z', installationId: 1 }),
  identity: async () => ok({ id: 42, slug: 'pulld-bot' }),
  invalidate: () => {},
}

/** Sends one delivery through the App. `job` is what an agent would get. */
async function deliver({ action = 'opened', comment, labels = [], policy = 'gate:\n  skipProseOnly: true\n', path = 'README.md', files = 1, button, description = '', descriptionBefore }: Given = {}) {
  const seen = { comment, newComments: 0, checks: [] as JsonObject[], labels: new Set(labels) }
  const pull = {
    number: 7,
    body: description,
    node_id: 'PR_7',
    state: 'open',
    draft: false,
    changed_files: files,
    user: { login: 'lead', type: 'User' },
    author_association: 'OWNER',
    labels: labels.map(name => ({ name })),
    auto_merge: null,
    base: { ref: 'main', sha: base, repo: { full_name: 'acme/app' } },
    head: { sha: head, repo: { full_name: 'acme/app' } },
  }
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const route = new URL(String(input instanceof Request ? input.url : input)).pathname.replace('/repos/acme/app', '')
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    if (route === '/graphql') {
      const found = Object.entries(body.variables as JsonObject).flatMap(([key, value]) => key.startsWith('e') && String(value).endsWith(':.pulld.yaml')
        ? [[`f${key.slice(1)}`, { text: policy, byteSize: policy.length, isBinary: false }]]
        : [])
      return Response.json({ data: { repository: { defaultBranchRef: { name: 'main', target: { oid: base } }, ...Object.fromEntries(found) } } })
    }
    if (route === '/pulls/7')
      return Response.json(pull)
    if (route.startsWith('/compare/'))
      return Response.json({ files: [{ filename: path, status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b' }] })
    if (route === '/issues/7/comments' && method === 'GET')
      return Response.json(seen.comment ? [{ id: 91, body: seen.comment, ...ours }] : [])
    if ((route === '/issues/7/comments' || route === '/issues/comments/91') && method !== 'GET') {
      seen.comment = body.body
      seen.newComments += method === 'POST' ? 1 : 0
    }
    if (route.startsWith('/issues/7/labels/') && method === 'DELETE')
      seen.labels.delete(decodeURIComponent(route.split('/').at(-1)!))
    if (route.startsWith('/check-runs'))
      seen.checks.push(body)
    return Response.json(/\/(?:comments|reviews)$/.test(route) && method === 'GET' ? [] : { id: 91 }, { status: method === 'POST' ? 201 : 200 })
  }
  const sender = { login: 'lead', type: 'User' }
  const repository = { full_name: 'acme/app', default_branch: 'main' }
  const event = classifyWebhookEvent(button
    ? { eventName: 'check_run', payload: { action: 'rerequested', repository, sender, check_run: { name: 'pulld / review', head_sha: head, pull_requests: [pull] } } }
    : { eventName: 'pull_request', payload: { action, repository, sender, pull_request: pull, ...(descriptionBefore ? { changes: { body: { from: descriptionBefore } } } : {}) } })
  if (event._tag !== 'ReviewPr')
    throw new Error(event._tag)
  const prepared = await preparePlane1WebhookJob({ event, deliveryId: 'd1', origin: 'https://relay.example.com', pool: 'default', autoMergePaused: false, appAuth, fetch })
  if (prepared._tag === 'Err')
    throw new Error(prepared.error.message)
  const job: JobSpec | undefined = 'spec' in prepared.value ? prepared.value.spec : undefined
  return { ...seen, labels: [...seen.labels], job }
}

describe('the App, when only documentation changes', () => {
  it('makes no job, and says so in the comment and in the check', async () => {
    const seen = await deliver({ labels: ['pulld:ready', 'pulld:working'] })
    expect(seen).toMatchObject({ job: undefined, newComments: 1, labels: [] })
    expect(seen.comment).toContain('⚪ **Not reviewed. Only documentation changed.**')
    expect(seen.comment).toContain('To get a review, run the check `pulld / review` again.')
    expect(lintReviewText(seen.comment!, 'comment')).toEqual([])
    expect(readReviewResult(seen.comment!)).toMatchObject({ result: 'skipped', skippedCommit: head, skippedFor: 'docs' })
    expect(seen.checks.at(-1)).toMatchObject({ status: 'completed', conclusion: 'neutral', output: { title: 'Not reviewed. Only documentation changed.' } })
  })

  it('leaves the result of a commit that has a review already', async () => {
    const seen = await deliver({ action: 'reopened', comment: older(false).replaceAll(old, head) })
    expect(seen).toMatchObject({ job: undefined, newComments: 0, checks: [] })
    expect(readReviewResult(seen.comment!)?.result).toBe('ready')
  })

  it.each<[string, Given]>([
    ['the setting is off', { policy: 'preset: balanced\n' }],
    ['the settings cannot be read', { policy: 'preset: [\n' }],
    ['a rule file changes', { path: 'VISION.md' }],
    ['code changes', { path: 'src/a.ts' }],
    ['GitHub does not list every file', { files: 2 }],
    ['an earlier problem is open', { comment: older(true) }],
    ['a person pressed the button', { button: true }],
    ['it may merge by itself', { policy: 'autoMerge: true\ngate:\n  skipProseOnly: true\n' }],
  ])('makes a job as before when %s', async (_name, given) => {
    const seen = await deliver(given)
    expect(seen.job).toMatchObject({ trigger: 'pr_review' })
    expect(seen.newComments).toBe(0)
  })

  it('names the author when the author asked for no review too, and reviews when the author takes that back', async () => {
    const skipped = await deliver({ description: '[skip review] Only docs.' })
    expect(readReviewResult(skipped.comment!)).toEqual(expect.not.objectContaining({ skippedFor: 'docs' }))
    expect(skipped.comment).toContain('The author asked for no review.')
    expect((await deliver({ action: 'edited', descriptionBefore: '[skip review] Only docs.', comment: skipped.comment! })).job).toBeDefined()
  })

  it('reviews the whole change when a later push adds code', async () => {
    const skipped = await deliver()
    const seen = await deliver({ action: 'synchronize', path: 'src/a.ts', comment: skipped.comment!.replaceAll(head, old) })
    expect(seen.job?.prompt).toContain('Run a full review')
  })
})
