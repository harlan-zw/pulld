import { describe, expect, it } from 'vitest'
import { runFleetDigest } from '../src/fleet.ts'
import { renderCanonicalReviewComment, renderWorkingStatusComment } from '../src/review-format.ts'
import { rewordVisibleText } from './fixtures/reworded.ts'

const repo = 'owner/repo'
const head = { sha: 'a'.repeat(40), repo: { full_name: repo } }
const base = { ref: 'main', sha: 'b'.repeat(40) }
const merge = 'c'.repeat(40)
const marker = '<!-- pulld:overview:pr-31 -->'
const proof = [
  marker,
  `<!-- pulld:reviewed-sha:${head.sha} -->`,
  `<!-- pulld:reviewed-base-sha:${base.sha} -->`,
  '<!-- pulld:reviewed-base:main -->',
].join('\n')
const ready = `${proof}\n🟢 **Ready** · V75`
const review = `${proof}\n⚪ **Review** · V75`
const file = { filename: 'README.md', additions: 1, deletions: 0, status: 'modified' }

async function scan(body: string, mode = '') {
  const result = await runFleetDigest({
    repos: [repo],
    token: 'fake',
    actorLogin: 'github-actions[bot]',
    dryRun: true,
    fetch: async (input) => {
      const url = new URL(String(input))
      const path = url.pathname.replace(`/repos/${repo}`, '')
      const page = Number(url.searchParams.get('page') ?? 1)
      const next = (items: unknown[]) => {
        url.searchParams.set('page', String(page + 1))
        return Response.json(items, { headers: { link: `<${url}>; rel="next"` } })
      }
      if (path === '/pulls') {
        if (mode === 'denied')
          return Response.json({}, { status: 403 })
        if (mode === 'malformed')
          return Response.json({})
        if (mode === 'pages' && page === 1)
          return next(Array.from({ length: 30 }, (_, i) => ({ number: i + 1, draft: true })))
        return Response.json([{ number: 31, draft: false, head, base, merge_commit_sha: merge }])
      }
      if (path.endsWith('/files')) {
        if (mode === 'pages' && page === 1)
          return next([file])
        return Response.json([mode === 'pages' ? { ...file, filename: 'src/auth/keys.ts' } : file])
      }
      if (path.endsWith('/comments')) {
        const comment = { id: 51, user: { login: mode === 'untrusted' ? 'someone' : 'github-actions[bot]' }, body }
        if (mode === 'replaced')
          return Response.json([comment, { ...comment, id: 52, body: review }])
        if (mode === 'invalid link')
          return Response.json([comment], { headers: { link: '<https://other.example/page>; rel="next"' } })
        if (mode === 'invalid comment')
          return Response.json([comment, { id: 52, user: comment.user }])
        if (mode === 'pages' && page === 1)
          return next(Array.from({ length: 50 }, (_, i) => ({ ...comment, id: i + 1, body: review.replace(head.sha, 'f'.repeat(40)).replace('V75', 'V0') })))
        if (mode === 'limit')
          return next([comment])
        return Response.json(body ? [comment] : [])
      }
      if (path === '/branches/main')
        return Response.json({ protection: { enabled: false, required_status_checks: { checks: [] } } })
      if (path.endsWith('/check-runs')) {
        const failed = mode === 'failed' && path.includes(merge)
        return Response.json({ check_runs: [{ name: 'check', conclusion: failed ? 'failure' : 'success', status: 'completed' }] })
      }
      if (path.endsWith('/status'))
        return Response.json({ statuses: [] })
      if (path === '/contents/.pulld.yaml')
        return Response.json({}, { status: 404 })
      if (mode === 'partial' && path === '/issues')
        return Response.json({}, { status: 403 })
      return Response.json([])
    },
  })
  if (result._tag === 'Err')
    throw new Error(result.error.message)
  return result.value
}

describe('fleet evidence', () => {
  const retry = `${marker}\n<!-- pulld:retry:v1:provider_capacity:${head.sha}:${base.sha}:main -->\n🔴 **Review incomplete** · Capacity`
  it('lists the matching retry without promoting the review to a verdict', async () => {
    const result = await scan(retry)
    expect(result.retryablePrs).toEqual([{
      repo,
      prNumber: 31,
      headSha: head.sha,
      baseSha: base.sha,
      baseRef: base.ref,
      reason: 'provider_capacity',
      priority: 11,
    }])
    expect(result.needsYouPrs).toEqual([])
    expect(result.body).toContain('Retry')
    expect(result.body).not.toContain('Queue clear')
  })

  it.each([
    ['moved head', retry.replace(head.sha, merge)],
    ['changed base', retry.replace(base.sha, merge)],
    ['retargeted', retry.replace('main', 'release')],
    ['unknown reason', retry.replace('provider_capacity', 'other')],
    ['quoted', retry.replace('<!-- pulld:retry', '> <!-- pulld:retry')],
    ['wrong status', retry.replace('Review incomplete', 'Ready')],
    ['untrusted', retry],
    ['replaced', retry],
  ] as const)('ignores %s retry evidence', async (mode, body) => {
    expect((await scan(body, mode)).retryablePrs).toEqual([])
  })

  it.each([
    ['Skipped', `${marker}\n⚪ **Skipped**\nPrevious review · V0`, /retry/i],
    ['Waiting', `${marker}\n⚪ **Waiting**`, /daemon/i],
    ['Reviewing', `${marker}\n⚪ **Reviewing**`, /wait/i],
    ['Error', `${marker}\n⚪ **Error**`, /retry/i],
    ['incomplete', `${proof}\n🟠 **Security pass incomplete** · V0`, /unverified/i],
    ['quoted marker', `example\n${review}`, /request/i],
    ['stale head', ready.replace(head.sha, merge), /stale/i],
    ['stale base', ready.replace(base.sha, merge), /stale/i],
    ['retarget', ready.replace('main', 'next'), /stale/i],
    ['legacy', ready.replace(proof, marker), /unverified/i],
    ['no review', '', /request/i],
    ['author work', `${proof}\n🟠 **Blocked** · changes requested · V75`, /address/i],
  ] as const)('keeps %s visible without a decision', async (_, body, action) => {
    const result = await scan(body)
    expect(result.needsYouPrs).toEqual([])
    expect(result.body).toContain('owner/repo#31')
    expect(result.body).toMatch(action)
    expect(result.body).not.toMatch(/Queue clear|proven|dismissal|V0/i)
  })

  it.each([
    ['ready', {}],
    ['a person must look', { riskFlag: { kind: 'delicate' as const, label: 'protected path' } }],
    ['blocked', { changesRequested: true }],
    ['dismissed', { visionFit: 'Misaligned' as const }],
  ])('writes the same digest when every visible word changes: %s', async (_, input) => {
    const body = renderCanonicalReviewComment({ prNumber: 31, headSha: head.sha, reviewedBaseSha: base.sha, baseRef: 'main', value: 82, findings: [], ...input })
    const digest = async (comment: string) => (await scan(comment)).body.replace(/updated \S+Z/, '')
    expect(await digest(rewordVisibleText(body))).toBe(await digest(body))
  })

  it('keeps a retry when every visible word changes', async () => {
    const body = renderWorkingStatusComment({
      prNumber: 31,
      status: { result: 'waiting', state: 'waiting' },
      retry: { headSha: head.sha, baseSha: base.sha, baseRef: base.ref, reason: 'daemon_offline' },
    })
    expect((await scan(rewordVisibleText(body))).retryablePrs).toMatchObject([{ prNumber: 31, reason: 'daemon_offline' }])
  })

  it('checks test merge CI even when head CI passed', async () => {
    const result = await scan(review, 'failed')
    expect(result.needsYouPrs).toEqual([])
    expect(result.body).toMatch(/CI failed/i)
  })

  it.each(['denied', 'malformed', 'limit', 'invalid link', 'invalid comment'])('reports partial coverage for %s', async (mode) => {
    const result = await scan(review, mode)
    expect(result.body).toMatch(/partial scan/i)
    expect(result.body).not.toContain('Queue clear')
    expect(result.needsYouPrs).toEqual([])
  })

  it('puts incomplete coverage ahead of valid decisions', async () => {
    const result = await scan(review, 'partial')
    expect(result.needsYouPrs).toHaveLength(1)
    expect(result.body.split('#31')[0]).toMatch(/partial scan/i)
  })

  it('reports competing verdicts about the same revision', async () => {
    const result = await scan(ready, 'replaced')
    expect(result.body).toContain('Reviews disagree')
    expect(result.needsYouPrs).toEqual([])
  })

  it('uses PR 31, the later file and comment 51', async () => {
    const result = await scan(ready, 'pages')
    expect(result.needsYouPrs).toMatchObject([{ prNumber: 31, assessment: { value: 75 } }])
    expect(result.body).not.toMatch(/dismissal/i)
  })

  it('retains path risk while the review waits', async () => {
    const result = await scan(`${marker}\n⚪ **Waiting**`, 'pages')
    expect(result.body).toMatch(/waiting.*(?:sensitive|protected) paths/i)
    expect(result.needsYouPrs).toEqual([])
  })

  it('distinguishes a current dismissal from a completed clean review', async () => {
    const dismissed = await scan(`${proof}\n🟠 **Dismissal recommended** · V0`)
    expect(dismissed.needsYouPrs).toMatchObject([{ assessment: { verdict: 'Reject', value: 0 } }])
    expect((await scan(ready)).body).toContain('Queue clear')
  })

  it('never uses a previous score below a current headline', async () => {
    const result = await scan(`${proof}\n⚪ **Review**\nPrevious review · V0`)
    expect(result.needsYouPrs).toEqual([])
    expect(result.body).toMatch(/unverified/i)
    expect(result.body).not.toMatch(/dismissal|V\d+/i)
  })
})
