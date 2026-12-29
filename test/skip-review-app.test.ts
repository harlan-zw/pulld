import type { JobSpec } from '../src/protocol.ts'
import type { JsonObject } from '../src/types.ts'
import { describe, expect, it } from 'vitest'
import { preparePlane1WebhookJob, publishWebhookJobOutputs } from '../relay/src/webhook.ts'
import { classifyWebhookEvent } from '../src/advisory/index.ts'
import { readFinishedReview, readReviewResult, renderCanonicalReviewComment } from '../src/review-format.ts'
import { ok } from '../src/types.ts'
import { lintReviewText } from './fixtures/comment-lint.ts'

const [head, base, old] = ['a', 'b', 'c'].map(letter => letter.repeat(40)) as [string, string, string]
const LINE = '[skip review] Only docs.'
const ours = { user: { login: 'pulld-bot[bot]', type: 'Bot' }, performed_via_github_app: { id: 42 } }
const problem = { summary: 'Fees are charged twice', proof: 'Both call it.', severity: 'high' as const, confidence: 95, path: 'src/a.ts', line: 1 }
const older = (blocks: boolean) => renderCanonicalReviewComment({ repository: 'acme/app', prNumber: 7, headSha: old, baseRef: 'main', reviewedBaseSha: base, findings: blocks ? [problem] : [] })

interface Outcome {
  comment: string | undefined
  newComments: number
  checks: JsonObject[]
  labels: string[]
  autoMerge: boolean
  /** Why there is no job. */
  outcome?: string
  job?: JobSpec
}

interface Given {
  action?: string
  description?: string
  changes?: JsonObject
  comment?: string
  labels?: string[]
  policy?: string
  path?: string
  association?: string
  autoMergeBy?: JsonObject
  /** Sends a request with the button on the check. */
  button?: boolean
}

function github({ description = LINE, comment, labels = [], policy, path = 'README.md', association = 'OWNER', autoMergeBy }: Given) {
  const seen = { comment, newComments: 0, checks: [] as JsonObject[], labels: new Set(labels), autoMerge: autoMergeBy !== undefined }
  const pull = (): JsonObject => ({
    number: 7,
    node_id: 'PR_7',
    state: 'open',
    draft: false,
    changed_files: 1,
    body: description,
    user: { login: 'lead', type: 'User' },
    author_association: association,
    labels: [...seen.labels].map(name => ({ name })),
    auto_merge: seen.autoMerge ? { enabled_by: autoMergeBy! } : null,
    base: { ref: 'main', sha: base, repo: { full_name: 'acme/app' } },
    head: { sha: head, repo: { full_name: 'acme/app' } },
  })
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const route = url.pathname.replace('/repos/acme/app', '')
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    if (route === '/graphql') {
      if (body.query.includes('disablePullRequestAutoMerge')) {
        seen.autoMerge = false
        return Response.json({ data: { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } } })
      }
      const files = Object.entries(body.variables as JsonObject).flatMap(([key, value]) => key.startsWith('e') && String(value).endsWith(':.pulld.yaml') && policy
        ? [[`f${key.slice(1)}`, { text: policy, byteSize: policy.length, isBinary: false }]]
        : [])
      return Response.json({ data: { repository: { defaultBranchRef: { name: 'main', target: { oid: base } }, ...Object.fromEntries(files) } } })
    }
    if (route === '/pulls/7')
      return Response.json(pull())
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
  return { seen, pull, fetch }
}

const appAuth = {
  appId: 42,
  token: async () => ok({ token: 'ghs_test_token', expiresAt: '2099-01-01T00:00:00Z', installationId: 1 }),
  identity: async () => ok({ id: 42, slug: 'pulld-bot' }),
  invalidate: () => {},
}

/** Sends one delivery through the App. `job` is what an agent would get. */
async function deliver(given: Given = {}): Promise<Outcome> {
  const { seen, pull, fetch } = github(given)
  const sender = { login: 'lead', type: 'User' }
  const repository = { full_name: 'acme/app', default_branch: 'main' }
  const event = classifyWebhookEvent(given.button
    ? { eventName: 'check_run', payload: { action: 'rerequested', repository, sender, check_run: { name: 'pulld / review', head_sha: head, pull_requests: [pull()] } } }
    : { eventName: 'pull_request', payload: { action: given.action ?? 'opened', repository, sender, pull_request: pull(), ...(given.changes ? { changes: given.changes } : {}) } })
  if (event._tag !== 'ReviewPr')
    return { ...seen, labels: [...seen.labels], outcome: event._tag }
  const prepared = await preparePlane1WebhookJob({ event, deliveryId: 'd1', origin: 'https://relay.example.com', pool: 'default', autoMergePaused: false, appAuth, fetch })
  if (prepared._tag === 'Err')
    throw new Error(prepared.error.message)
  const { value } = prepared
  return { ...seen, labels: [...seen.labels], ...('spec' in value ? { job: value.spec } : { outcome: value._tag }) } as Outcome
}

describe('the App, when the author asks for no review', () => {
  it('makes no job, and says so in the comment and in the check', async () => {
    const seen = await deliver({ labels: ['pulld:ready', 'pulld:working'] })
    expect(seen).toMatchObject({ outcome: 'SkippedByAuthor', newComments: 1, labels: [] })
    expect(seen.job).toBeUndefined()
    expect(seen.comment).toContain('⚪ **Not reviewed. The author asked for no review.**')
    expect(seen.comment).toContain('The author wrote: "Only docs." This will not block your merge.')
    expect(seen.comment).toContain('To get a review, remove the `[skip review]` line from the description.')
    expect(lintReviewText(seen.comment!, 'comment')).toEqual([])
    expect(readReviewResult(seen.comment!)).toMatchObject({ result: 'skipped', skippedCommit: head })
    expect(seen.checks.at(-1)).toMatchObject({ status: 'completed', conclusion: 'neutral', output: { title: 'Not reviewed. The author asked for no review.' } })
  })

  it('changes the same comment after another push, and keeps an older block', async () => {
    const seen = await deliver({ action: 'synchronize', comment: older(true), labels: ['pulld:blocked'] })
    expect(seen).toMatchObject({ outcome: 'SkippedByAuthor', newComments: 0, labels: ['pulld:blocked'] })
    expect(seen.comment).toContain('The review check fails until a review finishes. The last review found a problem to fix.')
    expect(seen.checks.at(-1)).toMatchObject({ conclusion: 'failure' })
    expect(readFinishedReview(seen.comment!)?.result).toBe('blocked')
  })

  it('turns off the auto-merge that it turned on for an older commit', async () => {
    expect(await deliver({ autoMergeBy: ours.user })).toMatchObject({ outcome: 'SkippedByAuthor', autoMerge: false })
    expect(await deliver({ autoMergeBy: { login: 'lead', type: 'User' } })).toMatchObject({ outcome: 'SkippedByAuthor', autoMerge: true })
  })

  it('leaves the result of a commit that has a review already', async () => {
    const seen = await deliver({ action: 'reopened', comment: older(false).replaceAll(old, head) })
    expect(seen).toMatchObject({ outcome: 'NothingToDo', newComments: 0, checks: [] })
    expect(readReviewResult(seen.comment!)?.result).toBe('ready')
  })

  it.each<[string, Given]>([
    ['a stranger wrote the line', { association: 'NONE' }],
    ['the change touches a listed file', { path: 'src/auth.ts' }],
    ['the owner does not allow it', { policy: 'preset: balanced\nallowSkipReview: false\n' }],
    ['the settings cannot be read', { policy: 'preset: [\n' }],
    ['a person pressed the button', { button: true }],
  ])('makes a job as before when %s', async (_name, given) => {
    const seen = await deliver(given)
    expect(seen.job).toMatchObject({ trigger: 'pr_review' })
    expect(seen.newComments).toBe(0)
  })

  it('reviews the whole change when the author removes the line', async () => {
    const skipped = await deliver()
    const removed = { action: 'edited', description: 'Only docs.', changes: { body: { from: LINE } } }
    expect((await deliver({ ...removed, comment: skipped.comment! })).job?.prompt).toContain('Run a full review')
    // A push without the line is as good.
    expect((await deliver({ ...removed, action: 'synchronize', comment: skipped.comment!.replaceAll(head, old) })).job?.prompt).toContain('Run a full review')
    // Nobody pays twice for a commit that has its review.
    expect(await deliver({ ...removed, comment: older(false).replaceAll(old, head) })).toMatchObject({ outcome: 'NothingToDo' })
  })

  it('ignores every other edit of a description', async () => {
    expect(await deliver({ action: 'edited', description: 'New words.', changes: { body: { from: 'Old words.' } } })).toMatchObject({ outcome: 'Ignore' })
    expect(await deliver({ action: 'edited', changes: { body: { from: 'Old words.' } } })).toMatchObject({ outcome: 'Ignore' })
    expect(await deliver({ action: 'edited', changes: { title: { from: 'Old' } } })).toMatchObject({ outcome: 'Ignore' })
  })

  it('says in the review why it ran anyway', async () => {
    const publish = async (given: Given) => {
      const { seen, fetch } = github(given)
      await publishWebhookJobOutputs({
        checksEarlier: true,
        record: { jobId: 'j1', repo: 'acme/app', prNumber: 7, headSha: head, baseSha: base, baseRef: 'main', isFork: false, allowedOutputs: ['post_review'], changedFiles: [{ path: given.path ?? 'README.md', status: 'modified', additions: 1, deletions: 1, previousFilename: null }], ...(given.policy ? { trustedPolicyYaml: given.policy } : {}) },
        proposals: [{ type: 'post_review', prNumber: 7, event: 'COMMENT', body: '', comments: [], findings: [] }],
        status: 'succeeded',
        autoMergePaused: false,
        appAuth,
        fetch,
      })
      return seen.comment
    }
    expect(await publish({ path: 'src/auth.ts' })).toContain('The author asked to skip this review. A change to `src/auth.ts` always gets one.')
    expect(await publish({ policy: 'preset: balanced\nallowSkipReview: false\n' })).toContain('The settings of this repository do not allow that.')
    expect(await publish({ association: 'NONE', path: 'src/auth.ts' })).not.toContain('asked to skip')
    // Here a person asked for the review.
    expect(await publish({})).not.toContain('asked to skip')
  })
})
