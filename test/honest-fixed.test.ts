import type { ActionWebSocket } from '../src/action.ts'
import type { PriorCheck, ReviewFindingProposal, SafeOutputProposal } from '../src/protocol.ts'
import { describe, expect, it } from 'vitest'
import { runAction } from '../src/action.ts'
import { settleProblems, withOpenProblems } from '../src/core/settle.ts'
import { markPartialReview } from '../src/partial-review.ts'
import { parseSafeOutputProposal } from '../src/protocol.ts'
import { findingFingerprint, readFinishedReview, readReviewResult } from '../src/review-format.ts'

const repository = 'acme/app'
const base = { ref: 'main', sha: 'b'.repeat(40) }
const blocker: ReviewFindingProposal = {
  summary: 'The token is written to the log',
  proof: 'login() passes the token to log().',
  fix: 'Log the user id.',
  severity: 'high',
  confidence: 95,
  path: 'src/login.ts',
  line: 42,
}
const note: ReviewFindingProposal = { summary: 'The retry has no test', proof: 'No test covers it.', severity: 'medium', confidence: 80, path: 'src/retry.ts', line: 7 }
const id = findingFingerprint(blocker)
const noteId = findingFingerprint(note)
const patch = '@@ -41,3 +41,3 @@\n a\n-b\n+c\n d'

class Socket implements ActionWebSocket {
  readyState = 0
  private readonly listeners = new Map<string, ((event: unknown) => void)[]>()
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...this.listeners.get(type) ?? [], listener])
  }

  send(): void {}
  close(): void {
    this.emit('close', {})
  }

  emit(type: string, event: unknown): void {
    this.readyState = type === 'open' ? 1 : this.readyState
    for (const listener of this.listeners.get(type) ?? [])
      listener(event)
  }
}

/** One pull request on a fake GitHub. It keeps our comment and our threads between reviews. */
function pullRequest() {
  const comments: { id: number, body: string, user: { login: string } }[] = []
  const threads: { id: string, isResolved: boolean, comment: { id: number, body: string, path: string, line: number } }[] = []
  const prompts: string[] = []
  const written: string[] = []
  let push = 0

  async function review(findings: ReviewFindingProposal[], priorChecks?: PriorCheck[], daemon: { checksEarlier?: true } = { checksEarlier: true }, readsAll = true) {
    push++
    const head = { sha: String(push).repeat(40), ref: 'feat/x', repo: { full_name: repository } }
    const proposal: SafeOutputProposal = { type: 'post_review', prNumber: 5, event: 'COMMENT', body: '', comments: [], findings, value: 80, ...(priorChecks ? { priorChecks } : {}) }
    const result = await runAction({
      relayUrl: 'https://relay.example',
      repository,
      headSha: head.sha,
      baseRef: base.ref,
      prNumber: 5,
      trigger: 'pr_review',
      eventName: 'pull_request',
      eventPayload: { action: 'synchronize', number: 5, pull_request: { number: 5, state: 'open', draft: false, base, head, labels: [] }, repository: { full_name: repository } },
      relayToken: 'client-token',
      githubToken: 'ghs_example_value',
      skipSnapshot: true,
      dedicatedSecurityPass: false,
      onLog: () => {},
      createWebSocket: (url) => {
        const socket = new Socket()
        const jobId = new URL(url).searchParams.get('jobId')
        const event = (seq: number, data: object) => socket.emit('message', { data: JSON.stringify({ _tag: 'RelayEvent', event: { seq, ts: seq, jobId, ...data } }) })
        queueMicrotask(() => {
          socket.emit('open', {})
          event(1, { type: 'job.claimed', daemonId: 'one', backend: 'claude', ...daemon })
          event(2, { type: 'job.proposal', round: 1, proposal })
          event(3, { type: 'job.completed', status: 'succeeded' })
        })
        return socket
      },
      fetch: async (input, init) => {
        const url = new URL(String(input))
        const path = url.pathname.replace(`/repos/${repository}`, '')
        const method = init?.method ?? 'GET'
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
        if (readsAll && path.startsWith('/compare/'))
          return new Response(`diff --git a/src/login.ts b/src/login.ts\n--- a/src/login.ts\n+++ b/src/login.ts\n${patch}\n`)
        if (path === '/v1/jobs') {
          prompts.push(body.prompt)
          return Response.json({ job: { id: body.id }, jobId: body.id }, { status: 201 })
        }
        if (typeof body?.body === 'string')
          written.push(body.body)
        if (path === '/graphql') {
          const thread = threads.find(({ id }) => id === body.variables.threadId)
          if (thread)
            thread.isResolved = true
          return Response.json({ data: { repository: { pullRequest: { reviewThreads: { nodes: threads.map(({ comment, ...rest }) => ({
            ...rest,
            comments: { nodes: [{ databaseId: comment.id, body: comment.body, path: comment.path, line: comment.line, author: { __typename: 'Bot', login: 'github-actions' } }] },
          })) } } } } })
        }
        if (path === '/pulls/5')
          return Response.json({ number: 5, state: 'open', draft: false, base, head, labels: [] })
        if (path === '/pulls/5/files')
          return Response.json([{ filename: 'src/login.ts', status: 'modified', additions: 1, deletions: 1, patch }])
        if (path === '/pulls/5/comments')
          return Response.json(threads.map(({ comment }) => ({ ...comment, user: { login: 'github-actions[bot]' } })))
        if (path === '/pulls/5/reviews') {
          for (const comment of body.comments)
            threads.push({ id: `thread-${threads.length}`, isResolved: false, comment: { id: 500 + threads.length, ...comment } })
          return Response.json({ id: 900 })
        }
        const thread = threads.find(({ comment }) => path === `/pulls/comments/${comment.id}`)
        if (thread && method === 'PATCH') {
          thread.comment.body = body.body
          return Response.json(thread.comment)
        }
        if (path === '/issues/5/comments' && method === 'GET')
          return Response.json(comments)
        if (path === '/issues/5/comments')
          comments.push({ id: 100, body: body.body, user: { login: 'github-actions[bot]' } })
        if (path === '/issues/comments/100' && method === 'PATCH')
          comments[0]!.body = body.body
        if (path.startsWith('/issues'))
          return Response.json(comments[0] ?? {})
        return Response.json({}, { status: 404 })
      },
    })
    if (result._tag === 'Err')
      throw new Error(result.error.message)
    return { result: readReviewResult(comments[0]!.body)?.result, comment: comments[0]!.body, threads }
  }
  return { review, prompts, written }
}

describe('an earlier problem after a new push', () => {
  it('never says "Fixed" when the reviewer is silent', async () => {
    const pr = pullRequest()
    await pr.review([blocker, note])
    const { comment, threads } = await pr.review([])
    expect(comment).toContain('- Not checked on this commit · The token is written to the log\n- Not checked on this commit · The retry has no test\n')
    // This daemon knows the question, so an update would change nothing.
    expect(comment).not.toContain('Update Pulldemon')
    expect(threads).toMatchObject([{ isResolved: false }])
    // It stays on the list, so a later review can still check it.
    await pr.review([])
    expect(pr.prompts[2]).toContain('priorFindings')
    expect(pr.written.join('\n')).not.toMatch(/\bfixed\b/i)
  })

  it('says once that an update brings the check back when the daemon is too old to know the question', async () => {
    const pr = pullRequest()
    await pr.review([blocker], undefined, {})
    expect(pr.written.join('\n')).not.toContain('Update Pulldemon')
    const { comment, threads } = await pr.review([], undefined, {})
    expect(comment).toContain('- Not checked on this commit · The token is written to the log\n\nUpdate Pulldemon where your reviews run, and it checks this again.\n')
    expect(threads).toMatchObject([{ isResolved: false }])
    const later = await pr.review([], undefined, {})
    expect(later.comment).toContain('- Not checked on this commit · The token is written to the log')
    expect(later.comment).not.toContain('Update Pulldemon')
    expect(pr.written.join('\n')).not.toMatch(/\bfixed\b/i)
  })

  it('never says "Fixed" when the reviewer finds it again with other words', async () => {
    const pr = pullRequest()
    await pr.review([blocker])
    const reworded = { ...blocker, summary: 'Credentials reach the log file', line: 45 }
    // Even a wrong "gone" loses against a finding in the same place.
    const { comment, threads, result } = await pr.review([reworded], [{ id, answer: 'gone' }])
    expect(result).toBe('blocked')
    expect(comment).toContain('**Credentials reach the log file**')
    expect(comment).not.toContain('The token is written to the log')
    expect(readReviewResult(comment)?.problems).toMatchObject([{ id, state: 'open' }])
    expect(threads).toMatchObject([{ isResolved: false }])
    expect(pr.written.join('\n')).not.toMatch(/\bfixed\b/i)
  })

  it('says "Fixed" after a check on the new commit, and then stops repeating it', async () => {
    const pr = pullRequest()
    await pr.review([blocker, note])
    const { comment, threads, result } = await pr.review([], [{ id, answer: 'gone' }, { id: noteId, answer: 'gone' }])
    expect(result).toBe('ready')
    expect(comment).toContain('- Fixed · The token is written to the log\n- Fixed · The retry has no test\n')
    expect(threads).toMatchObject([{ isResolved: true, comment: { body: expect.stringContaining('Fixed in [`2222222`]') } }])

    const later = await pr.review([])
    expect(later.comment).not.toContain('The token is written to the log')
    // It came back. It is the same problem.
    const again = await pr.review([blocker])
    expect(readReviewResult(again.comment)?.problems).toContainEqual(expect.objectContaining({ id, state: 'open' }))
  })

  it.each(['still there', 'cannot tell'] as const)('keeps a blocking problem open on "%s"', async (answer) => {
    const pr = pullRequest()
    await pr.review([blocker])
    const { comment, threads, result } = await pr.review([], [{ id, answer, line: 51 }])
    expect(result).toBe('blocked')
    expect(comment).toContain('**The token is written to the log**')
    expect(comment).toContain('src/login.ts#L51')
    expect(threads).toMatchObject([{ isResolved: false }])
    expect(pr.written.join('\n')).not.toMatch(/\bfixed\b/i)
  })

  it('treats a missing answer as "cannot tell" when the reviewer answered the others', async () => {
    const pr = pullRequest()
    await pr.review([blocker, note])
    const { comment, result } = await pr.review([], [{ id: noteId, answer: 'cannot tell' }])
    expect(result).toBe('blocked')
    expect(comment).toContain('**The token is written to the log**')
    expect(comment).toContain('- Not raised again · The retry has no test')
  })

  it('believes no "gone" from a review that did not read the whole change', () => {
    const before = [{ id, ...blocker, state: 'open' as const }, { id: noteId, ...note, state: 'open' as const }]
    const checks = before.map(problem => ({ id: problem.id, answer: 'gone' as const }))
    const { open, closed } = settleProblems({ before, raised: [], checks, partial: true })
    expect(open).toMatchObject([{ id }])
    expect(closed).toMatchObject([{ id: noteId, state: 'not raised' }])
  })

  it('asks about the old blocker and the new note after a review that did not read everything', async () => {
    const pr = pullRequest()
    await pr.review([blocker])
    const { comment, result } = await pr.review([note], undefined, undefined, false)
    expect(result).toBe('review')
    expect(comment).toContain('This review does not clear it.')
    expect(comment).toContain('- Not checked on this commit · The token is written to the log')
    // The blocker still counts, and nothing that the partial review found is lost.
    expect(readFinishedReview(comment)).toMatchObject({ result: 'blocked', problems: [{ id: noteId, state: 'open' }, { id, state: 'not checked' }] })
    const fixed = await pr.review([], [{ id, answer: 'gone' }, { id: noteId, answer: 'gone' }])
    expect(pr.prompts[2]).toContain('priorFindings')
    expect(fixed.result).toBe('ready')
    expect(fixed.comment).toContain('- Fixed · The retry has no test\n- Fixed · The token is written to the log\n')
  })

  it('takes a short id, and no answer at all when it fits two problems', () => {
    const twin = { id: `${id.slice(0, 8)}${'0'.repeat(56)}`, ...note, state: 'open' as const }
    const problem = { id, ...blocker, state: 'open' as const }
    const parsed = parseSafeOutputProposal({ type: 'post_review', prNumber: 5, event: 'COMMENT', findings: [], priorChecks: [{ id: id.slice(0, 8), answer: 'gone' }, { id: id.slice(0, 7), answer: 'gone' }] })
    if (parsed._tag === 'Err' || parsed.value.type !== 'post_review')
      throw new Error('No review.')
    const checks = parsed.value.priorChecks!
    expect(checks).toHaveLength(1)
    expect(settleProblems({ before: [problem], raised: [], checks }).closed).toMatchObject([{ id, state: 'fixed' }])
    expect(settleProblems({ before: [problem, twin], raised: [], checks }).closed).toMatchObject([{ id: twin.id, state: 'not raised' }])
  })

  it('believes no "gone" from an answer that we could not read in full', async () => {
    const pr = pullRequest()
    await pr.review([blocker])
    // The daemon marks such a review with one extra finding.
    const { findings } = markPartialReview({ event: 'COMMENT', findings: [] }, 'One finding was cut off.')
    const { comment, threads } = await pr.review(findings!, [{ id, answer: 'gone' }])
    expect(readReviewResult(comment)).toMatchObject({ result: 'blocked', problems: [{ id, state: 'open' }] })
    expect(threads).toMatchObject([{ isResolved: false }])
    expect(pr.written.join('\n')).not.toMatch(/\bfixed\b/i)
    // The mark is about the review. Nobody asks later if it is gone.
    await pr.review([], [{ id, answer: 'gone' }])
    expect(pr.written.at(-1)).not.toContain('could not be read')
    expect(readReviewResult(pr.written.findLast(text => text.includes('pulld:result'))!)?.problems).toMatchObject([{ id, state: 'fixed' }])
  })

  it('shows an open problem to the merge rules, which run before the comment', () => {
    const before = [{ id, ...blocker, state: 'open' as const }]
    const review = { type: 'post_review' as const, prNumber: 5, event: 'APPROVE' as const, body: '', comments: [], findings: [] }
    expect(withOpenProblems({ ...review, priorChecks: [{ id, answer: 'still there' }] }, before).findings).toMatchObject([{ summary: blocker.summary, severity: 'high' }])
    expect(withOpenProblems({ ...review, priorChecks: [{ id, answer: 'gone' }] }, before).findings).toEqual([])
    const cutOff = markPartialReview({ ...review, priorChecks: [{ id, answer: 'gone' as const }] }, 'One finding was cut off.')
    expect(withOpenProblems(cutOff, before).findings).toContainEqual(expect.objectContaining({ summary: blocker.summary }))
    // An older release never answers. Its result stays as it is today.
    expect(withOpenProblems(review, before)).toBe(review)
  })
})
