import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { runActionFromEnv } from '../src/action.ts'
import { renderReview } from '../src/core/render.ts'
import { stopWaiting } from '../src/core/update-checks.ts'
import { canonicalReview, readFinishedReview, renderCanonicalReviewComment, renderWorkingStatusComment } from '../src/review-format.ts'
import { rewordVisibleText } from './fixtures/reworded.ts'

const repository = 'owner/repo'
const headSha = 'a'.repeat(40)
const base = { ref: 'main', sha: 'b'.repeat(40) }
const mergeSha = 'c'.repeat(40)

async function refresh(scenario: string, initial: string = 'pulld:needs-review') {
  const labels = new Set(['bug', 'pulld:review', initial])
  const writes: string[] = []
  const reads: string[] = []
  const head = { sha: headSha, repo: { full_name: repository } }
  const pr = { number: 47, head, base, state: 'open', draft: false, merge_commit_sha: mergeSha }
  const comment = {
    id: 91,
    user: { login: scenario === 'default publisher' ? 'github-actions[bot]' : 'reviewer[bot]' },
    performed_via_github_app: { id: scenario === 'untrusted' ? 42 : 88 },
    body: renderCanonicalReviewComment({
      repository,
      prNumber: pr.number,
      headSha: scenario === 'old review' ? mergeSha : headSha,
      baseRef: base.ref,
      reviewedBaseSha: scenario === 'old base' ? mergeSha : base.sha,
      findings: [],
      changesRequested: scenario.startsWith('blocked'),
    }),
  }
  if (scenario.startsWith('waits')) {
    const { header } = canonicalReview({ repository, prNumber: pr.number, headSha, baseRef: base.ref, reviewedBaseSha: base.sha, findings: [], memory: { checks: 'running' } })
    comment.body = `${header}\n${renderReview({ repository, headSha, problems: [], possible: [], notes: [], files: 2, checks: { state: 'running' } }, '<sub>Automated review</sub>')}`
    if (scenario.endsWith('after the wait'))
      comment.body = stopWaiting(comment.body)!
  }
  if (scenario === 'edited to blocked')
    comment.body = comment.body.replace('🟢 **Ready**', '🟠 **Blocked**')
  if (scenario.endsWith('new words'))
    comment.body = rewordVisibleText(comment.body)
  const response = await runActionFromEnv({
    INPUT_REFRESH_REVIEW_LABEL: 'true',
    INPUT_APP_ID: scenario === 'default publisher' ? '' : '88',
    GITHUB_TOKEN: 'fixture',
    GITHUB_REPOSITORY: repository,
    GITHUB_EVENT_NAME: scenario === 'wrong event' ? 'issue_comment' : 'workflow_run',
    GITHUB_SHA: base.sha,
  }, {
    onLog: () => {},
    eventPayload: {
      action: scenario === 'not completed' ? 'requested' : 'completed',
      workflow_run: {
        event: 'pull_request',
        status: 'completed',
        head_sha: scenario === 'old run' ? mergeSha : headSha,
        head_repository: { full_name: scenario === 'fork' ? 'other/repo' : repository },
        pull_requests: ['missing association', 'ambiguous'].includes(scenario) ? [] : [{ number: 47, head, base }],
        // A passing workflow does not prove the other required checks passed.
        conclusion: 'success',
      },
    },
    fetch: async (input, init) => {
      const url = new URL(String(input))
      const path = url.pathname.replace('/repos/owner/repo', '')
      const method = init?.method ?? 'GET'
      if (url.hostname !== 'api.github.com' || method !== 'GET') {
        writes.push(`${method} ${path}`)
        if (scenario === 'denied')
          return Response.json({}, { status: 403 })
        if (path === '/issues/comments/91')
          comment.body = JSON.parse(String(init?.body)).body
        if (method === 'DELETE')
          labels.delete(decodeURIComponent(path.split('/').at(-1)!))
        if (path === '/issues/47/labels' && method === 'POST')
          labels.add(JSON.parse(String(init?.body)).labels[0])
        return Response.json({})
      }
      reads.push(path)
      if (path === `/commits/${headSha}/pulls`)
        return Response.json(scenario === 'ambiguous' ? [pr, { ...pr, number: 48 }] : [pr])
      if (path === '/pulls/47')
        return Response.json({ ...pr, draft: scenario === 'draft', state: scenario === 'closed' ? 'closed' : 'open', labels: [...labels].map(name => ({ name })) })
      if (path === '/issues/47/comments' && scenario.startsWith('partial blocker')) {
        const partial = renderCanonicalReviewComment({
          repository,
          prNumber: pr.number,
          headSha,
          baseRef: base.ref,
          reviewedBaseSha: base.sha,
          findings: [],
          changesRequested: !scenario.includes('retained'),
          partial: {
            reason: 'The review stopped early.',
            failedCommit: scenario.endsWith('old head') ? mergeSha : headSha,
            ...(scenario.includes('retained') ? { previousReview: { result: 'blocked', problems: [] } } : {}),
          },
        })
        const body = scenario.includes('retry')
          ? renderWorkingStatusComment({ prNumber: pr.number, headSha, lastReviewedSha: headSha, previousReview: readFinishedReview(partial)! })
          : partial
        return Response.json([comment, { ...comment, id: 92, body }])
      }
      if (path === '/issues/47/comments' && scenario.startsWith('reviews disagree')) {
        if (scenario.endsWith('then agree') && reads.includes('/pulls/47/files'))
          return Response.json([comment])
        if (scenario.endsWith('during repair'))
          labels.add('pulld:working')
        const body = renderCanonicalReviewComment({
          repository,
          prNumber: pr.number,
          headSha,
          baseRef: base.ref,
          reviewedBaseSha: base.sha,
          findings: [],
          changesRequested: true,
        })
        return Response.json([comment, { ...comment, id: 92, body }])
      }
      if (path === '/issues/47/comments')
        return Response.json([comment])
      if (path === '/issues/comments/91')
        return Response.json(comment)
      if (path === '/pulls/47/files')
        return Response.json([{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0 }])
      if (path.startsWith('/contents/')) {
        if (url.searchParams.get('ref') !== base.sha || scenario === 'policy denied')
          return Response.json({}, { status: 403 })
        if (scenario === 'label conflict' && path === '/contents/src/.pulld.yaml') {
          const text = 'autoMergeLabel: pulld:ready\n'
          return Response.json({ type: 'file', size: text.length, content: Buffer.from(text).toString('base64'), encoding: 'base64' })
        }
        return Response.json({}, { status: 404 })
      }
      if (path === '/rules/branches/main')
        return Response.json([])
      if (path === '/branches/main')
        return Response.json({ protection: { required_status_checks: { checks: [{ context: 'test' }] } } })
      if (path.endsWith('/check-runs')) {
        if (scenario === 'superseded')
          comment.body = 'A new review started'
        if (scenario === 'new commit')
          head.sha = mergeSha
        if (scenario === 'replaced merge')
          pr.merge_commit_sha = 'e'.repeat(40)
        if (scenario === 'repair started') {
          labels.delete(initial)
          labels.add('pulld:working')
        }
        const failed = path.includes(mergeSha) && scenario === 'merge failed'
        if (path.includes(mergeSha) && !failed)
          return Response.json({ check_runs: [] })
        return Response.json({ check_runs: [{ name: 'test', status: scenario.endsWith('pending') ? 'in_progress' : 'completed', conclusion: failed ? 'failure' : 'success' }] })
      }
      if (path.endsWith('/status'))
        return Response.json({ statuses: [] })
      if (path.startsWith('/labels/'))
        return Response.json({})
      return Response.json({}, { status: 404 })
    },
  })
  return { response, labels, writes, reads, body: comment.body }
}

describe('review label refresh after CI', () => {
  it.each(['reviews disagree', 'partial blocker', 'partial blocker during retry', 'partial blocker retained during retry'])('withdraws Ready for the current revision with %s', async (scenario) => {
    const { labels } = await refresh(scenario, 'pulld:ready')
    expect(labels).toEqual(new Set(['bug', 'pulld:review', 'pulld:needs-review']))
  })

  it.each([
    ['reviews disagree then agree', 'pulld:ready'],
    ['reviews disagree during repair', 'pulld:ready'],
    ['reviews disagree', 'pulld:blocked'],
    ['partial blocker on an old head', 'pulld:ready'],
    ['partial blocker during retry on an old head', 'pulld:ready'],
    ['partial blocker retained during retry on an old head', 'pulld:ready'],
  ] as const)('keeps the current labels when %s with %s', async (scenario, initial) => {
    expect((await refresh(scenario, initial)).writes).toEqual([])
  })

  it.each(['waits', 'waits, and a run ended after the wait'])('finishes the comment too, once: %s', async (scenario) => {
    const { response, writes, body, labels } = await refresh(scenario)
    expect(response).toMatchObject({ _tag: 'Ok', value: { shouldFail: false } })
    expect(writes[0]).toBe('PATCH /issues/comments/91')
    expect(writes.filter(write => write.startsWith('PATCH'))).toHaveLength(1)
    expect(body).toContain('🟢 **No problems found.**')
    expect(body).toContain('Checks passed.')
    expect(body).not.toMatch(/still running|had not finished/)
    expect(labels).toContain('pulld:ready')
  })

  it('leaves a waiting comment alone while a check runs', async () => {
    expect((await refresh('waits, pending')).body).toContain('Checks are still running.')
  })

  it.each([
    ['late success', 'pulld:needs-review', 'pulld:ready'],
    ['default publisher', 'pulld:needs-review', 'pulld:ready'],
    ['missing association', 'pulld:blocked', 'pulld:ready'],
    ['merge failed', 'pulld:ready', 'pulld:blocked'],
    ['blocked', 'pulld:needs-review', 'pulld:blocked'],
    ['edited to blocked', 'pulld:needs-review', 'pulld:blocked'],
    ['ready, new words', 'pulld:needs-review', 'pulld:ready'],
    ['blocked, new words', 'pulld:needs-review', 'pulld:blocked'],
    ['pending', 'pulld:ready', 'pulld:needs-review'],
  ] as const)('uses live evidence once for %s', async (scenario, old, expected) => {
    const { response, writes, labels, reads } = await refresh(scenario, old)
    expect(response).toMatchObject({ _tag: 'Ok', value: { shouldFail: false } })
    expect(writes).toEqual([`DELETE /issues/47/labels/${encodeURIComponent(old)}`, 'POST /issues/47/labels'])
    expect(labels).toEqual(new Set(['bug', 'pulld:review', expected]))
    expect(reads.filter(path => path.endsWith('/check-runs')).length).toBeLessThanOrEqual(2)
  })

  it.each([
    'untrusted',
    'old base',
    'old review',
    'old run',
    'ambiguous',
    'fork',
    'not completed',
    'wrong event',
    'new commit',
    'replaced merge',
    'repair started',
    'closed',
    'draft',
    'label conflict',
    'policy denied',
    'superseded',
  ])('leaves a %s PR alone', async (scenario) => {
    expect((await refresh(scenario)).writes).toEqual([])
  })

  it.each(['pulld:ready', 'pulld:working', 'unmanaged'])('leaves %s alone on a successful rerun', async (initial) => {
    expect((await refresh('late success', initial)).writes).toEqual([])
  })

  it('reports denied label writes so operators can correct the permissions', async () => {
    const { response, labels } = await refresh('denied')
    expect(response).toMatchObject({ _tag: 'Err' })
    expect(labels.has('pulld:needs-review')).toBe(true)
  })
})
