import type { ActionWebSocket } from '../src/action.ts'
import type { StoredProblem } from '../src/core/result.ts'
import type { PriorCheck, ReviewFindingProposal, SafeOutputProposal } from '../src/protocol.ts'
import { describe, expect, it } from 'vitest'
import { runAction } from '../src/action.ts'
import { formatProblemMarker } from '../src/core/result.ts'
import { settleProblems, withOpenProblems } from '../src/core/settle.ts'
import { markPartialReview } from '../src/partial-review.ts'
import { parseSafeOutputProposal } from '../src/protocol.ts'
import { createSafeOutputsPublisher } from '../src/publisher.ts'
import { readRenames, recallProblems } from '../src/publisher/earlier.ts'
import { readReviewAnswer } from '../src/review-answer.ts'
import { findingFingerprint, readFinishedReview, readReviewResult, renderCanonicalReviewComment, storedProblem } from '../src/review-format.ts'
import { CLAIMS_FIXED } from './fixtures/comment-lint.ts'
import { reviewed, reviewPullRequest } from './fixtures/pull-request.ts'

const repository = 'acme/app'
const base = { ref: 'main', sha: 'b'.repeat(40) }
const blocker: ReviewFindingProposal = {
  summary: 'The token is written to the log',
  proof: 'login() passes the token to log().',
  fix: 'Log the user id.',
  severity: 'high',
  confidence: 95,
  path: 'src/session.ts',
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
  const threads: { id: string, isResolved: boolean, comment: { id: number, body: string, path: string, line: number | null, original_line?: number } }[] = []
  const diff = { text: `diff --git a/src/session.ts b/src/session.ts\n--- a/src/session.ts\n+++ b/src/session.ts\n${patch}\n` }
  const prompts: string[] = []
  const jobs: { metadata?: { prContext?: { priorFindings?: { fingerprint: string, line?: number }[] } } }[] = []
  const written: string[] = []
  /** What GitHub refuses for now. */
  const refuses = { closing: false, edits: false }
  let push = 0

  /** `later` holds the answers of a second pass, such as the security pass. */
  async function review(findings: ReviewFindingProposal[], priorChecks?: PriorCheck[], daemon: { asksEarlier?: true } = { asksEarlier: true }, readsAll = true, later?: PriorCheck[]) {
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
          if (later)
            event(3, { type: 'job.proposal', round: 2, proposal: { ...proposal, findings: [], priorChecks: later } })
          event(4, { type: 'job.completed', status: 'succeeded' })
        })
        return socket
      },
      fetch: async (input, init) => {
        const url = new URL(String(input))
        const path = url.pathname.replace(`/repos/${repository}`, '')
        const method = init?.method ?? 'GET'
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
        if (readsAll && path.startsWith('/compare/'))
          return new Response(diff.text)
        if (path === '/v1/jobs') {
          prompts.push(body.prompt)
          jobs.push(body)
          return Response.json({ job: { id: body.id }, jobId: body.id }, { status: 201 })
        }
        if (typeof body?.body === 'string')
          written.push(body.body)
        if (path === '/graphql') {
          const thread = threads.find(({ id }) => id === body.variables.threadId)
          if (thread && refuses.closing)
            return Response.json({ message: 'Resource not accessible by integration' }, { status: 403 })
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
          return Response.json([{ filename: 'src/session.ts', status: 'modified', additions: 1, deletions: 1, patch }])
        if (path === '/pulls/5/comments')
          return Response.json(threads.map(({ comment }) => ({ ...comment, user: { login: 'github-actions[bot]' } })))
        if (path === '/pulls/5/reviews') {
          for (const comment of body.comments)
            threads.push({ id: `thread-${threads.length}`, isResolved: false, comment: { id: 500 + threads.length, ...comment } })
          return Response.json({ id: 900 })
        }
        const thread = threads.find(({ comment }) => path === `/pulls/comments/${comment.id}`)
        if (thread && method === 'PATCH') {
          if (refuses.edits)
            return Response.json({}, { status: 502 })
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
  return { review, prompts, jobs, written, comments, threads, diff, refuses }
}

describe('an earlier problem after a new push', () => {
  it('never says "Fixed" when the reviewer is silent', async () => {
    const pr = pullRequest()
    await pr.review([blocker, note])
    const { comment, threads, result } = await pr.review([])
    // Nobody looked at the blocker again, so nobody can call this ready.
    expect(result).toBe('review')
    expect(comment).toContain('🟡 **Please check 1 earlier problem.**\n\nNot checked on this commit: The token is written to the log.\n')
    // This daemon knows the question, so an update would change nothing.
    expect(comment).not.toContain('Update Pulldemon')
    expect(threads).toMatchObject([{ isResolved: false }])
    // It stays on the list, so a later review can still check it.
    await pr.review([])
    expect(pr.prompts[2]).toContain('priorFindings')
    expect(pr.written.join('\n')).not.toMatch(CLAIMS_FIXED)
  })

  it('says that an update brings the check back when the daemon is too old to know the question', async () => {
    const pr = pullRequest()
    await pr.review([blocker], undefined, {})
    expect(pr.written.join('\n')).not.toContain('Update Pulldemon')
    const { comment, threads } = await pr.review([], undefined, {})
    const words = `Not checked on this commit: The token is written to the log.\n- [ ] Dismiss <!-- pulld:action:dismiss:${id} -->\n\nUpdate Pulldemon on the machine that runs your reviews to 0.30.1. Or tick Dismiss when the problem is fixed.\n`
    expect(comment).toContain(words)
    expect(threads).toMatchObject([{ isResolved: false }])
    // It stays yellow until somebody does one of the two, so the reason stays too.
    expect((await pr.review([], undefined, {})).comment).toContain(words)
    expect(pr.written.join('\n')).not.toMatch(CLAIMS_FIXED)
  })

  it('never says "Fixed" when the reviewer finds it again with other words', async () => {
    const pr = pullRequest()
    await pr.review([blocker])
    const reworded = { ...blocker, summary: 'Credentials reach the log file', line: 45 }
    // Even a wrong "gone" loses against a finding in the same place.
    const { comment, threads, result } = await pr.review([reworded], [{ id, answer: 'gone' }])
    expect(result).toBe('blocked')
    // Nobody can know if both are the same, so both stay.
    expect(comment).toContain('**Credentials reach the log file.**')
    expect(readReviewResult(comment)?.problems).toHaveLength(2)
    expect(readReviewResult(comment)?.problems).toEqual(expect.arrayContaining([expect.objectContaining({ id: findingFingerprint(reworded), state: 'open' }), expect.objectContaining({ id, state: 'open' })]))
    expect(threads).toMatchObject([{ isResolved: false }])
    expect(pr.written.join('\n')).not.toMatch(CLAIMS_FIXED)
  })

  it('says "Fixed" after a check on the new commit, and then stops repeating it', async () => {
    const pr = pullRequest()
    await pr.review([blocker, note])
    const { comment, threads, result } = await pr.review([], [{ id, answer: 'gone' }, { id: noteId, answer: 'gone' }])
    expect(result).toBe('ready')
    expect(comment).toMatch(/\n~~The token is written to the log\.~~ Fixed as of \S+\.\n/u)
    expect(comment).toMatch(/- ~~The retry has no test\.~~ Fixed as of/)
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
    expect(comment).toContain('**The token is written to the log.**')
    expect(comment).toContain('src/session.ts#L51')
    expect(threads).toMatchObject([{ isResolved: false }])
    if (answer === 'still there') {
      expect(comment).toContain('\nStill there as of [`2222222`]')
      expect(pr.written.join('\n')).not.toMatch(CLAIMS_FIXED)
    }
    else {
      expect(comment).toContain('\nWe could not tell if this is fixed.')
      expect(comment).not.toContain('Still there')
    }
  })

  it('says "still there" only about an earlier problem that this review saw again', async () => {
    const pr = pullRequest()
    expect((await pr.review([blocker])).comment).not.toContain('Still there')
    // The reviewer raises the old one again, and a new one.
    const { comment } = await pr.review([blocker, { ...blocker, path: 'src/pay.ts', summary: 'A refund runs twice' }])
    expect(comment).toMatch(/\*\*The token is written to the log\.\*\*[^*]*(?:\*\*Fix:\*\*[^*]*)?Still there as of \[`2222222`\]/)
    expect(comment.match(/Still there as of/g)).toHaveLength(1)
  })

  it('does not say "still there" about a problem that came back, or on the same commit', () => {
    const headSha = 'b'.repeat(40)
    const open = storedProblem({ ...blocker, id })
    const settle = (before: StoredProblem, reviewedSha: string) => settleProblems({ before: [before], raised: [blocker], checks: undefined, reviewedSha, headSha }).open[0]!.stillThere
    expect(settle(open, 'a'.repeat(40))).toBe(true)
    expect(settle(open, headSha)).toBeUndefined()
    expect(settle({ ...open, state: 'fixed' }, 'a'.repeat(40))).toBeUndefined()
  })

  it('treats a missing answer as "cannot tell" when the reviewer answered the others', async () => {
    const pr = pullRequest()
    await pr.review([blocker, note])
    const { comment, result } = await pr.review([], [{ id: noteId, answer: 'cannot tell' }])
    expect(result).toBe('blocked')
    expect(comment).toContain('**The token is written to the log.**')
    expect(comment).toContain('- Not raised again: The retry has no test.')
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
    expect(comment).toContain('🟡 **Please check 1 earlier problem. This review did not read everything.**')
    expect(comment).toContain('Not checked on this commit: The token is written to the log.')
    // The blocker still counts, and nothing that the partial review found is lost.
    expect(readFinishedReview(comment)).toMatchObject({ result: 'blocked', problems: [{ id: noteId, state: 'open' }, { id, state: 'not checked' }] })
    const fixed = await pr.review([], [{ id, answer: 'gone' }, { id: noteId, answer: 'gone' }])
    expect(pr.prompts[2]).toContain('priorFindings')
    expect(fixed.result).toBe('ready')
    expect(fixed.comment).toMatch(/~~The token is written to the log\.~~ Fixed as of/)
    expect(fixed.comment).toMatch(/- ~~The retry has no test\.~~ Fixed as of/)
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
    expect(pr.written.join('\n')).not.toMatch(CLAIMS_FIXED)
    // The mark is about the review. Nobody asks later if it is gone.
    await pr.review([], [{ id, answer: 'gone' }])
    expect(pr.written.at(-1)).not.toContain('could not be read')
    expect(readReviewResult(pr.written.findLast(text => text.includes('pulld:result'))!)?.problems).toMatchObject([{ id, state: 'fixed' }])
  })

  it.each<[string, ReviewFindingProposal[], PriorCheck[]]>([
    ['a small finding is raised two lines away', [{ ...note, path: 'src/session.ts', line: 44, severity: 'low', confidence: 70, summary: 'Rename this variable' }], [{ id, answer: 'still there' }]],
    ['the reviewer cannot tell, beside a new finding', [{ ...note, path: 'src/session.ts', line: 44 }], [{ id, answer: 'cannot tell' }]],
    ['the answers disagree', [], [{ id, answer: 'gone' }, { id, answer: 'still there' }]],
    ['a finding in the same place says it in other words', [{ ...blocker, line: 44, summary: 'The log still holds a secret' }], [{ id, answer: 'gone' }]],
  ])('keeps the blocker when %s', async (_name, raised, checks) => {
    const pr = pullRequest()
    await pr.review([blocker])
    const { result, comment, threads } = await pr.review(raised, checks)
    expect(result).toBe('blocked')
    expect(comment).toContain('**The token is written to the log.**')
    expect(comment).not.toMatch(CLAIMS_FIXED)
    expect(threads[0]).toMatchObject({ isResolved: false })
  })

  it('lets a problem be fixed while its neighbour stays', () => {
    const neighbour = { ...blocker, summary: 'Nobody checks the role', line: 44 }
    const before = [blocker, neighbour].map(finding => ({ id: findingFingerprint(finding), ...finding, state: 'open' as const }))
    const { open, closed } = settleProblems({ before, raised: [neighbour], checks: [{ id, answer: 'gone' }, { id: findingFingerprint(neighbour), answer: 'still there' }] })
    expect(open).toMatchObject([{ summary: 'Nobody checks the role' }])
    expect(closed).toMatchObject([{ id, state: 'fixed' }])
  })

  it('keeps the blocker through a review that is one text, and gives no approval', async () => {
    const earlier = renderCanonicalReviewComment({ prNumber: 5, headSha: '1'.repeat(40), baseRef: 'main', findings: [blocker] })
    let comment = ''
    const approvals: unknown[] = []
    const publisher = createSafeOutputsPublisher({
      repository,
      allowedOutputs: ['post_review'],
      token: 'ghs_example_value',
      headSha: '2'.repeat(40),
      allowApprove: true,
      fetch: async (input, init) => {
        const { pathname } = new URL(String(input))
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
        if (init?.method === 'PATCH')
          comment = body.body
        if (pathname.endsWith('/reviews') && body.event === 'APPROVE')
          approvals.push(body)
        return Response.json(pathname.endsWith('/issues/5/comments') ? [{ id: 100, body: earlier, user: { login: 'github-actions[bot]' } }] : {})
      },
    })
    const result = await publisher.publish({ type: 'post_review', prNumber: 5, event: 'APPROVE', body: 'Looks fine.', comments: [] })
    expect(result).toMatchObject({ value: { uncheckedBlocker: true } })
    expect(readReviewResult(comment)).toMatchObject({ result: 'review', problems: [{ id, state: 'not checked' }] })
    expect(approvals).toEqual([])
  })

  it('says no "Fixed" when the same problem is found in a file with a new name', async () => {
    const pr = pullRequest()
    await pr.review([blocker])
    const { comment, result } = await pr.review([{ ...blocker, path: 'src/auth.ts' }], [{ id, answer: 'gone' }])
    expect(result).toBe('blocked')
    expect(comment).not.toMatch(CLAIMS_FIXED)
  })

  it('counts a repair when another place has the same kind of fault', async () => {
    const pr = pullRequest()
    const first = { ...blocker, summary: 'Nobody checks the role in saveUser()' }
    await pr.review([first])
    const { comment, result } = await pr.review([{ ...first, summary: 'Nobody checks the role in saveTeam()', line: 90 }], [{ id: findingFingerprint(first), answer: 'gone' }])
    expect(result).toBe('blocked')
    expect(comment).toMatch(/~~Nobody checks the role in saveUser\(\)\.~~ Fixed as of \[/)
  })

  it('believes a "gone" when only a small note is raised beside the repaired line', async () => {
    const pr = pullRequest()
    await pr.review([blocker])
    const { result, comment } = await pr.review([{ ...note, path: 'src/session.ts', line: 44 }], [{ id, answer: 'gone' }])
    expect(result).toBe('ready')
    expect(comment).toMatch(/~~The token is written to the log\.~~ Fixed as of \[/)
  })

  it('gives a new problem beside a fixed one its own id and its own thread', async () => {
    const pr = pullRequest()
    await pr.review([blocker])
    const other = { ...blocker, summary: 'Any visitor can sign in as an admin', proof: 'login() skips the role check.' }
    // Far enough in meaning, and the first one is confirmed gone elsewhere, so only the place is the same.
    const { comment, threads } = await pr.review([{ ...other, line: 42 }], [{ id, answer: 'gone' }])
    expect(readReviewResult(comment)?.problems.map(problem => problem.id)).toContain(findingFingerprint(other))
    expect(threads.map(thread => thread.comment.body).join('\n')).toContain('Any visitor can sign in as an admin')
  })

  it('does not close a thread that a person opened again', async () => {
    const pr = pullRequest()
    await pr.review([blocker])
    const { threads } = await pr.review([], [{ id, answer: 'gone' }])
    expect(threads[0]!.isResolved).toBe(true)
    threads[0]!.isResolved = false
    await pr.review([])
    expect(threads[0]!.isResolved).toBe(false)
  })

  it('asks again about a problem whose thread a person opened again', async () => {
    const pr = pullRequest()
    await pr.review([blocker])
    await pr.review([], [{ id, answer: 'gone' }])
    pr.threads[0]!.isResolved = false
    const { result, comment } = await pr.review([])
    expect(pr.prompts[2]).toContain('priorFindings')
    expect(result).toBe('review')
    expect(comment).toContain('Not checked on this commit: The token is written to the log.')
  })

  it.each<[string, unknown, PriorCheck[] | undefined]>([
    ['has a field that we do not know', [{ id, answer: 'gone', why: 'The log call is gone.' }], [{ id, answer: 'gone' }]],
    ['is another word', [{ id, answer: 'probably gone' }, { id: 'b'.repeat(64), answer: 'gone' }], [{ id: 'b'.repeat(64), answer: 'gone' }]],
    ['is not a list', 'all gone', undefined],
  ])('keeps the review when an answer about an earlier problem %s', (_name, priorChecks, kept) => {
    const review = { type: 'post_review', prNumber: 5, event: 'COMMENT', body: '', comments: [], findings: [note] }
    const answer = readReviewAnswer(`\`\`\`json pulld-proposals\n${JSON.stringify({ proposals: [{ ...review, priorChecks }] })}\n\`\`\``)
    expect(answer?.reviews).toMatchObject([{ findings: [{ summary: note.summary }] }])
    expect(answer!.reviews[0]!.priorChecks).toEqual(kept)
  })

  it('keeps the review when an answer about the comment of another reviewer is odd', () => {
    const review = { type: 'post_review', prNumber: 5, event: 'COMMENT', body: '', comments: [], findings: [note], threadChecks: [{ id: '41', answer: 'gone', why: 'x' }, { id: '42', answer: 'maybe' }] }
    expect(readReviewAnswer(`\`\`\`json pulld-proposals\n${JSON.stringify({ proposals: [review] })}\n\`\`\``)?.reviews).toMatchObject([{ findings: [{ summary: note.summary }], threadChecks: [{ id: '41', answer: 'gone' }] }])
  })

  it.each([
    ['closed on silence', 'The token is written to the log', '🟢 **Fixed in [`e822923`](https://github.com/o/r/commit/e822923)**\n\n~~The token is written to the log~~ · `high · 95%`'],
    ['left open, with stars in its title', 'The glob `src/**/*.ts` skips tests', '🟠 **The glob `src/**/*.ts` skips tests** · `high · 95%` · blocks merge'],
    ['wrote in a way that we do not know', 'An earlier problem in src/session.ts', 'login() logs it. `high · 95%`'],
  ])('names the problem in a thread that release 0.26.0 %s', (_name, summary, words) => {
    const body = `<!-- pulld:finding:${id} -->\n<!-- pulld:reviewed-sha:${'a'.repeat(40)} -->\n${words}\n\nlogin() logs it.`
    const thread = { id: 'T1', isResolved: false, comments: { nodes: [{ databaseId: 1, body, path: 'src/session.ts', line: 42, author: { __typename: 'Bot', login: 'pulld-bot' } }] } }
    const { problems } = recallProblems({ review: undefined, threads: [thread], trustOptions: { actorLogin: 'pulld-bot[bot]' } })
    expect(problems).toMatchObject([{ id, summary, severity: 'high' }])
    expect(problems[0]!.state).not.toBe('fixed')
  })

  it.each<[string, PriorCheck[] | undefined, PriorCheck[]]>([
    ['the first pass says gone', [{ id, answer: 'gone' }], [{ id, answer: 'still there' }]],
    ['the first pass is silent', undefined, [{ id, answer: 'still there' }]],
    ['the first pass says still there', [{ id, answer: 'still there' }], [{ id, answer: 'gone' }]],
  ])('believes the most careful pass when %s', async (_name, first, second) => {
    const pr = pullRequest()
    await pr.review([blocker])
    const { result, comment, threads } = await pr.review([], first, undefined, true, second)
    expect(result).toBe('blocked')
    expect(comment).not.toMatch(CLAIMS_FIXED)
    expect(threads).toMatchObject([{ isResolved: false }])
  })

  it('never calls a new problem fixed because an older one beside it is gone', async () => {
    const pr = pullRequest()
    const handle = { ...blocker, summary: 'The file handle is never closed', proof: 'open() has no close().' }
    await pr.review([blocker])
    await pr.review([handle], [{ id, answer: 'cannot tell' }])
    const { result, comment } = await pr.review([], [{ id, answer: 'gone' }])
    expect(result).toBe('blocked')
    expect(comment).toMatch(/~~The token is written to the log\.~~ Fixed as of \[/)
    expect(comment).toContain('**The file handle is never closed.**')
  })

  it('knows where a problem is now, so a wrong "gone" loses after the code moved', async () => {
    const pr = pullRequest()
    await pr.review([blocker])
    pr.threads[0]!.comment.line = 102
    const { result, comment } = await pr.review([{ ...blocker, summary: 'Credentials reach the log file', line: 104 }], [{ id, answer: 'gone' }])
    expect(result).toBe('blocked')
    expect(comment).not.toMatch(CLAIMS_FIXED)
  })

  describe('one problem that an earlier release stored twice', () => {
    const [other] = ['c'.repeat(64)]
    const before = [{ ...storedProblem({ ...blocker, id }), line: 220, threads: [500] }, { ...storedProblem({ ...blocker, id: other! }), line: 292, threads: [501] }]
    const both = (answer: PriorCheck['answer'], line = 286): PriorCheck[] => [{ id, answer, line }, { id: other!, answer, line }]

    it('is open once when both are at the same line now', () => {
      const { open, closed, raised } = settleProblems({ before, raised: [{ ...blocker, line: 286 }], checks: both('still there') })
      expect(open.map(({ id, line, threads }) => ({ id, line, threads }))).toEqual([{ id, line: 286, threads: [500, 501] }])
      expect({ closed, raised }).toEqual({ closed: [], raised: 1 })
    })

    it('is open once when the reviewer only answers', () => {
      expect(settleProblems({ before, raised: [], checks: both('still there') }).open.map(({ id }) => id)).toEqual([id])
    })

    it('keeps the rating that blocks', () => {
      const [low, high] = [{ ...before[0]!, severity: 'low' as const }, before[1]!]
      expect(settleProblems({ before: [low, high], raised: [{ ...blocker, severity: 'low', line: 286 }], checks: both('still there') }).open).toMatchObject([{ severity: 'high', confidence: 95 }])
    })

    it('stays two when they are at two lines, or in two files', () => {
      expect(settleProblems({ before, raised: [], checks: [both('still there')[0]!, { id: other!, answer: 'still there', line: 292 }] }).open).toHaveLength(2)
      const moved = [before[0]!, { ...before[1]!, path: 'src/other.ts' }]
      expect(settleProblems({ before: moved, raised: [], checks: both('still there') }).open).toHaveLength(2)
    })

    it('stays open when a person dismissed only the other one', () => {
      expect(settleProblems({ before, raised: [], checks: both('still there'), dismissed: new Set([id]) }).open.map(({ id }) => id)).toEqual([other])
    })
  })

  describe('two blockers with one title in one file', () => {
    const first = { ...blocker, summary: 'The promise is not awaited', line: 42 }
    const second = { ...first, line: 300 }
    const ids = (comment: string) => readReviewResult(comment)!.problems.map(problem => [problem.line, problem.id, problem.state] as const)

    it('keeps the second when the first is repaired', async () => {
      const pr = pullRequest()
      const known = ids((await pr.review([first, second])).comment)
      expect(new Set(known.map(([, problem]) => problem)).size).toBe(2)
      // The first one keeps the id that every release so far gives it.
      expect(known).toContainEqual([42, findingFingerprint(first), 'open'])
      const { result, comment } = await pr.review([], [{ id: findingFingerprint(first), answer: 'gone' }])
      expect(result).toBe('blocked')
      expect(ids(comment)).toContainEqual([300, known.find(([line]) => line === 300)![1], 'open'])
      expect(comment.match(/~~The promise is not awaited\.~~ Fixed as of \[/g)).toHaveLength(1)
      // The next review is asked about both places.
      expect(pr.jobs[1]?.metadata?.prContext?.priorFindings?.map(finding => finding.line)).toEqual([42, 300])
    })

    it.each<[string, PriorCheck[] | undefined]>([
      ['is still there', [{ id: findingFingerprint(first), answer: 'still there' }]],
      ['is not answered', []],
    ])('does not hide an old one that %s behind a new one far away', async (_name, checks) => {
      const pr = pullRequest()
      await pr.review([first])
      const { comment } = await pr.review([second], checks)
      expect(ids(comment).map(([line]) => line).sort()).toEqual([300, 42])
      // Later the new one is repaired. The old one is still not checked.
      const later = ids(comment).find(([line]) => line === 300)![1]
      expect((await pr.review([], [{ id: later, answer: 'gone' }])).result).toBe('blocked')
    })

    it('gives a new one its own id when the old one is gone', async () => {
      const pr = pullRequest()
      const far = { ...first, line: 500 }
      await pr.review([first])
      const { comment } = await pr.review([far], [{ id: findingFingerprint(first), answer: 'gone' }])
      const later = ids(comment).find(([line]) => line === 500)![1]
      expect(later).not.toBe(findingFingerprint(first))
      // The next review is asked about both. A "gone" for line 42 says nothing about line 500.
      const { result, comment: next } = await pr.review([], [{ id: findingFingerprint(first), answer: 'gone' }, { id: later, answer: 'still there' }])
      expect(result).toBe('blocked')
      expect(ids(next)).toEqual(expect.arrayContaining([[500, later, 'open'], [42, findingFingerprint(first), 'fixed']]))
    })

    it('knows each problem by its id, also when the other one is closer to the thread', () => {
      const [plain, numbered] = [findingFingerprint(first), 'b'.repeat(64)]
      const review = { result: 'blocked' as const, problems: [{ ...first, id: plain, line: 300, state: 'open' as const, exact: true as const, threads: [1] }, { ...first, id: numbered, line: 44, state: 'open' as const, exact: true as const }] }
      const thread = { id: 'T1', isResolved: false, comments: { nodes: [{ databaseId: 1, body: `<!-- pulld:finding:${plain} -->\n🟠 **${first.summary}** · \`high · 95%\``, path: first.path, line: 42, author: { __typename: 'Bot', login: 'pulld-bot' } }] } }
      const { problems } = recallProblems({ review, threads: [thread], trustOptions: { actorLogin: 'pulld-bot[bot]' } })
      expect(problems.map(({ id: known, line }) => [known, line])).toEqual([[plain, 42], [numbered, 44]])
    })

    it('cannot tell a second place from one that moved when the reviewer sends no answers', async () => {
      const pr = pullRequest()
      await pr.review([first])
      const { result, comment } = await pr.review([second])
      expect(result).toBe('blocked')
      expect(readReviewResult(comment)?.problems).toMatchObject([{ line: 300, state: 'open', unsure: true }, { line: 42, state: 'not checked', unsure: true }])
      // Line 300 is repaired and line 42 is not.
      const later = ids(comment).find(([line]) => line === 300)![1]
      expect((await pr.review([], [{ id: later, answer: 'gone' }, { id: findingFingerprint(first), answer: 'still there' }])).comment).not.toMatch(/Ready|Fixed ·/)
    })

    it('follows one problem that moved when an older reviewer raises it again', async () => {
      const pr = pullRequest()
      await pr.review([first], undefined, {})
      const { comment } = await pr.review([{ ...first, line: 60 }], undefined, {})
      expect(ids(comment)).toEqual([[60, findingFingerprint(first), 'open']])
    })

    it('follows one problem when the reviewer says where it is now', async () => {
      const pr = pullRequest()
      await pr.review([first])
      const { comment } = await pr.review([second], [{ id: findingFingerprint(first), answer: 'still there', line: 300 }])
      expect(ids(comment)).toEqual([[300, findingFingerprint(first), 'open']])
    })

    it('dismisses only the one that a person dismissed', async () => {
      const pr = pullRequest()
      await pr.review([first, second])
      pr.comments.push({ id: 101, body: `<!-- pulld:dismissed:${findingFingerprint(first)} -->`, user: { login: 'github-actions[bot]' } })
      const { result, comment } = await pr.review([first, second])
      expect(result).toBe('blocked')
      expect(ids(comment).map(([line]) => line)).toEqual([300])
    })
  })

  describe('a thread that an older release closed without a check', () => {
    // 0.26 to 0.28 call silence a fix. Some of them write the hidden state too, but never the commit of a check.
    it.each([
      ['0.27.1', ''],
      ['0.28.1', formatProblemMarker({ id, severity: 'high', confidence: 95, summary: blocker.summary, state: 'fixed' })],
    ])('is asked about again after a person opened it (%s)', async (_release, marker) => {
      const pr = pullRequest()
      await pr.review([blocker])
      pr.comments[0]!.body = '<!-- pulld:overview:pr-5 -->\n<!-- pulld:reviewed-sha:9999999999999999999999999999999999999999 -->\n<!-- pulld:reviewed-base:main -->\n🟢 **Ready** · V80'
      pr.threads[0]!.comment.body = [`<!-- pulld:finding:${id} -->`, marker, '🟢 **Fixed in `1234567`**', '', '~~The token is written to the log~~ · `high · 95%`'].filter(Boolean).join('\n')
      const silent = await pr.review([])
      expect(silent.result).toBe('review')
      expect(silent.threads[0]!.isResolved).toBe(false)
      expect(pr.jobs[1]?.metadata?.prContext?.priorFindings?.[0]?.fingerprint).toBe(id)
      const checked = await pr.review([], [{ id, answer: 'gone' }])
      expect(checked.result).toBe('ready')
      expect(checked.threads[0]).toMatchObject({ isResolved: true, comment: { body: expect.stringContaining('Fixed in [`3333333`]') } })
    })
  })

  // Our own review of this change found these on 24 December 2026.
  describe('a thread and its problem', () => {
    const answer = (value: PriorCheck['answer']): PriorCheck[] => [{ id, answer: value }]

    it('does not turn a remark without a rating into a blocker', () => {
      const remark = `<!-- pulld:finding:${'c'.repeat(64)} -->\nnit: rename this variable`
      const thread = { id: 'T1', isResolved: false, comments: { nodes: [{ databaseId: 1, body: remark, path: 'src/session.ts', line: 42, author: { __typename: 'Bot', login: 'pulld-bot' } }] } }
      expect(recallProblems({ review: undefined, threads: [thread], trustOptions: { actorLogin: 'pulld-bot[bot]' } }).problems).toEqual([])
    })

    it('stays one problem when GitHub kept its old thread open', async () => {
      const pr = pullRequest()
      await pr.review([blocker])
      pr.refuses.closing = true
      await pr.review([], answer('gone'))
      expect(pr.threads).toMatchObject([{ isResolved: false, comment: { body: expect.stringContaining('Fixed in') } }])
      // The fault comes back and gets a second thread.
      await pr.review([blocker])
      expect(pr.threads).toHaveLength(2)
      const { comment } = await pr.review([], answer('still there'))
      expect(readReviewResult(comment)?.problems).toMatchObject([{ id, state: 'open' }])
      pr.refuses.closing = false
      const { threads } = await pr.review([], answer('gone'))
      expect(threads.map(thread => thread.isResolved)).toEqual([true, true])
    })

    it.each(['a person opened the first one again', 'GitHub refuses to close them'])('never hides a second problem with the same title behind two threads: %s', async (cause) => {
      // Line 200 is not in the diff, so this one has no thread.
      const second = { ...blocker, line: 200 }
      const pr = pullRequest()
      pr.refuses.closing = cause.startsWith('GitHub')
      await pr.review([blocker, second])
      if (pr.refuses.closing)
        await pr.review([second], answer('gone'))
      else
        pr.threads[0]!.isResolved = true
      expect((await pr.review([blocker, second])).threads).toHaveLength(2)
      pr.threads[0]!.isResolved = false
      const { comment, result } = await pr.review([second], answer('gone'))
      expect(pr.jobs.at(-1)?.metadata?.prContext?.priorFindings?.map(({ line }) => line)).toEqual([42, 200])
      expect(result).toBe('blocked')
      expect(readReviewResult(comment)?.problems).toMatchObject([{ line: 200, state: 'open' }, { line: 42, state: 'fixed' }])
    })

    it('is asked about again when a person closed its thread before the repair, and opens it after', async () => {
      const pr = pullRequest()
      await pr.review([blocker])
      pr.threads[0]!.isResolved = true
      expect((await pr.review([], answer('gone'))).result).toBe('ready')
      pr.threads[0]!.isResolved = false
      const { result, threads } = await pr.review([], answer('still there'))
      expect(result).toBe('blocked')
      expect(threads[0]!.isResolved).toBe(false)
    })

    it('is asked about again when GitHub refused to close its thread, and a person closed it and opened it later', async () => {
      const pr = pullRequest()
      await pr.review([blocker])
      pr.refuses.closing = true
      await pr.review([], answer('gone'))
      // GitHub left it open. Nobody has to look at it again.
      expect((await pr.review([])).result).toBe('ready')
      pr.threads[0]!.isResolved = true
      expect((await pr.review([])).result).toBe('ready')
      pr.threads[0]!.isResolved = false
      expect((await pr.review([], answer('still there'))).result).toBe('blocked')
    })

    it('is asked about at the line where the reviewer saw it last, also when GitHub lost the line of its thread', async () => {
      const pr = pullRequest()
      await pr.review([{ ...blocker, line: 42 }])
      Object.assign(pr.threads[0]!.comment, { line: null, original_line: 42 })
      await pr.review([], [{ id, answer: 'still there', line: 90 }])
      await pr.review([], answer('cannot tell'))
      expect(pr.jobs.at(-1)?.metadata?.prContext?.priorFindings).toMatchObject([{ fingerprint: id, line: 90 }])
    })

    it('stays closed after a person closed it, when the reviewer did not raise it again', async () => {
      const pr = pullRequest()
      await pr.review([blocker])
      pr.threads[0]!.isResolved = true
      for (const value of ['cannot tell', 'still there'] as const) {
        const { threads, result } = await pr.review([], answer(value))
        expect(threads).toHaveLength(1)
        expect(result).toBe('blocked')
      }
      // Found again, it is news for that person.
      expect((await pr.review([blocker])).threads).toHaveLength(2)
    })

    it('stays open after a person opened it again, also when GitHub refused our edit before', async () => {
      const pr = pullRequest()
      await pr.review([blocker])
      pr.refuses.edits = true
      await pr.review([], answer('gone'))
      // Without its mark, nobody could tell later who opened it. So the next review asks again.
      expect(pr.threads[0]!.isResolved).toBe(false)
      pr.refuses.edits = false
      expect(await pr.review([])).toMatchObject({ result: 'review', threads: [{ isResolved: false }] })
      expect((await pr.review([], answer('gone'))).threads[0]!.isResolved).toBe(true)
      pr.threads[0]!.isResolved = false
      const { result, threads } = await pr.review([])
      expect(threads[0]!.isResolved).toBe(false)
      expect(pr.jobs.at(-1)?.metadata?.prContext?.priorFindings).toMatchObject([{ fingerprint: id }])
      expect(result).toBe('review')
    })
  })

  describe('a comment that an older release wrote', () => {
    const stored = (line: number): StoredProblem => ({ id, summary: blocker.summary, path: 'src/session.ts', line, severity: 'high', confidence: 95, state: 'open' })
    const marked = (line: number | null, from: number) => ({ id: `T${from}`, isResolved: false, comments: { nodes: [{ databaseId: from, body: `<!-- pulld:finding:${id} -->\n${formatProblemMarker(stored(from))}\n🟠 **${blocker.summary}** · \`high · 95%\``, path: blocker.path, line, author: { __typename: 'Bot', login: 'pulld-bot' } }] } })
    const recall = (problems: StoredProblem[], threads: unknown[]) => recallProblems({ review: { result: 'blocked', problems }, threads, trustOptions: { actorLogin: 'pulld-bot[bot]' } })

    it.each([
      ['the thread of the second one', [marked(800, 800)], [300, 800]],
      ['threads of both, in any order', [marked(805, 800), marked(320, 300)], [320, 805]],
      ['two threads of the second one', [marked(800, 800), marked(801, 800)], [300, 800]],
      ['an outdated thread of the second one', [marked(null, 800)], [300, 800]],
    ])('asks about both problems that got one id, with %s', (_, threads, lines) => {
      const recalled = recall([stored(300), stored(800)], threads)
      expect(recalled.problems.map(({ line }) => line)).toEqual(lines)
      expect(new Set(recalled.problems.map(problem => problem.id)).size).toBe(2)
      expect(recalled.threads.at(-1)?.problem.line).toBe(lines[threads.length === 2 && lines[0] === 320 ? 0 : 1])
    })

    /** The line where GitHub shows the thread now, and the one where it began. */
    const thread = (line: number | null, originalLine: number) => {
      const node = marked(line, originalLine)
      return { ...node, comments: { nodes: [{ ...node.comments.nodes[0]!, originalLine }] } }
    }

    describe('when its comment and its thread name two places', () => {
      // The old release found line 300 first. Later it listed only line 800, and used the thread of line 300 for that too.
      const before = () => recall([stored(800)], [thread(300, 300)]).problems
      const answers = (at300: PriorCheck['answer'], at800: PriorCheck['answer']) => before().map(problem => ({ id: problem.id, answer: problem.line === 300 ? at300 : at800 }))
      const settle = (checks: PriorCheck[] | undefined) => settleProblems({ before: before(), raised: [], checks, headSha: '2'.repeat(40) })

      it('asks about both, and the thread keeps its id', () => {
        expect(before()).toMatchObject([{ line: 800, unsure: true }, { id, line: 300, unsure: true }])
        expect(new Set(before().map(problem => problem.id)).size).toBe(2)
      })

      it.each([['gone', 'still there'], ['still there', 'gone'], ['gone', 'cannot tell']] as const)('keeps both open on "%s" and "%s"', (at300, at800) => {
        const { open, closed } = settle(answers(at300, at800))
        expect(open).toHaveLength(2)
        expect(closed).toEqual([])
        const body = renderCanonicalReviewComment({ prNumber: 5, findings: open })
        expect(body.match(/This may be one problem that moved, or two\./g)).toHaveLength(1)
        expect(body).not.toContain('Fixed ·')
        // The next review reads this comment, and it still cannot tell them apart.
        expect(readFinishedReview(body)?.problems).toMatchObject([{ unsure: true }, { unsure: true }])
      })

      it('says fixed when both are gone', () => {
        const { open, closed } = settle(answers('gone', 'gone'))
        expect(open).toEqual([])
        expect(closed).toMatchObject([{ state: 'fixed' }, { state: 'fixed' }])
        expect(renderCanonicalReviewComment({ prNumber: 5, findings: [], closedProblems: closed })).not.toContain('We cannot tell')
      })
    })

    it.each<[string, StoredProblem[], unknown[], number[]]>([
      ['its code moved in the last push', [stored(42)], [thread(150, 42)], [150]],
      ['its code moved before the last review', [stored(150)], [thread(152, 42)], [152]],
      ['GitHub lost the line of its thread', [stored(42)], [thread(null, 42)], [42]],
      ['each place has a thread', [stored(300)], [thread(300, 300), thread(800, 800)], [300, 800]],
    ])('is sure when %s', (_, problems, threads, lines) => {
      const recalled = recall(problems, threads).problems
      expect(recalled.map(({ line }) => line)).toEqual(lines)
      expect(recalled.some(problem => problem.unsure)).toBe(false)
    })

    it('counts its remarks when it asked for changes in plain words', () => {
      const remark = { id: 'T1', isResolved: false, comments: { nodes: [{ databaseId: 1, body: `<!-- pulld:finding:${'c'.repeat(64)} -->\nThat is an SQL injection.`, path: 'src/session.ts', line: 42, author: { __typename: 'Bot', login: 'pulld-bot' } }] } }
      expect(recall([], [remark]).problems).toMatchObject([{ summary: 'An earlier problem in src/session.ts', line: 42, severity: 'high', state: 'open' }])
      // It names its blocker, so the remark is only a remark.
      expect(recall([stored(300)], [remark]).problems).toHaveLength(1)
    })

    /** Release 0.26.0 stored nothing. It showed the title in words, and the thread kept the id of the exact title. */
    const oldThread = (summary: string) => ({ id: 'T1', isResolved: false, comments: { nodes: [{ databaseId: 1, body: `<!-- pulld:finding:${findingFingerprint({ ...blocker, summary })} -->\n🟠 **${summary.replace(/\.$/, '')}** · \`high · 95%\` · blocks merge`, path: blocker.path, line: 42, author: { __typename: 'Bot', login: 'pulld-bot' } }] } })
    const oldComment = (summary: string, place: string) => `<!-- pulld:overview:pr-5 -->\n🟠 **Blocked** · 1 issue to fix before merge\n\n1. **${summary}** \`high · 95%\`  \n   ${place}`
    const link = `[\`session.ts:42\`](https://github.com/acme/app/blob/${'1'.repeat(40)}/src/session.ts#L42)`

    it('reads a title with stars', () => {
      const review = readFinishedReview(oldComment('The glob `src/**/*.ts` skips tests', link))
      expect(review?.problems).toMatchObject([{ summary: 'The glob `src/**/*.ts` skips tests', path: 'src/session.ts', line: 42 }])
      expect(review?.lostBlockers).toBeUndefined()
    })

    it.each([
      ['a full stop at the end of its title', 'The token is logged.', link],
      ['a line that only the base has', 'The token is logged', '`session.ts:42` (base)'],
    ])('keeps one problem with %s as one', (_, summary, place) => {
      const { problems, lostBlockers } = recallProblems({ review: readFinishedReview(oldComment(summary.replace(/\.$/, ''), place)), threads: [oldThread(summary)], trustOptions: { actorLogin: 'pulld-bot[bot]' } })
      expect(problems).toMatchObject([{ id: findingFingerprint({ ...blocker, summary }), path: 'src/session.ts', line: 42 }])
      expect(lostBlockers).toBe(0)
    })

    it('does not say for ever that a problem is lost after its thread showed it again', async () => {
      const pr = pullRequest()
      await pr.review([blocker])
      pr.comments[0]!.body = '<!-- pulld:overview:pr-5 -->\n🔴 **Review incomplete** · Check the job log.\n\n<sub>Previous: Blocked · 1 issue to fix before merge</sub>'
      // This one reads only a part, so it clears nothing.
      const partly = await pr.review([], undefined, undefined, false)
      expect(readFinishedReview(partly.comment)?.problems).toMatchObject([{ id }])
      const whole = await pr.review([], answer('gone'))
      expect(whole.comment).not.toContain('We lost')
      expect(whole.result).toBe('ready')
    })

    const answer = (value: PriorCheck['answer']): PriorCheck[] => [{ id, answer: value }]
  })

  describe('a review without a list of findings', () => {
    /** A workflow with its own prompt can publish this. */
    async function publishProse(event: 'APPROVE' | 'COMMENT', priorChecks?: PriorCheck[]) {
      let body = renderCanonicalReviewComment({ repository, prNumber: 5, headSha: '1'.repeat(40), baseRef: 'main', findings: [blocker] })
      let approved = false
      const publisher = createSafeOutputsPublisher({ repository, allowedOutputs: ['post_review'], token: 'ghs_example_value', headSha: '2'.repeat(40), baseRef: 'main', allowApprove: true, fetch: async (input, init) => {
        const path = new URL(String(input)).pathname.replace(`/repos/${repository}`, '')
        const sent = init?.body ? JSON.parse(String(init.body)) : {}
        approved ||= sent.event === 'APPROVE'
        if (path === '/graphql')
          return Response.json({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } })
        if (path === '/issues/comments/91')
          body = sent.body ?? body
        if (path === '/pulls/5')
          return Response.json({ number: 5, state: 'open', head: { sha: '2'.repeat(40) }, base: { ref: 'main' } })
        return Response.json(path === '/issues/5/comments' ? [{ id: 91, body, user: { login: 'github-actions[bot]' } }] : path === '/issues/comments/91' ? { id: 91 } : [])
      } })
      const published = await publisher.publishAll([{ type: 'post_review', prNumber: 5, event, body: 'Looks good.', comments: [], ...(priorChecks ? { priorChecks } : {}) }])
      if (published._tag === 'Err')
        throw new Error(published.error.message)
      return { body, approved, output: published.value[0] }
    }

    it.each(['still there', 'cannot tell'] as const)('keeps an earlier blocker that is %s, and approves nothing', async (value) => {
      const { body, approved, output } = await publishProse('APPROVE', [{ id, answer: value }])
      expect(readReviewResult(body)).toMatchObject({ result: 'blocked', problems: [{ id, state: 'open' }] })
      expect(body).toContain('🔴 **Fix 1 problem before you merge.**\n\n**The token is written to the log.**')
      expect(body).toContain('Looks good.')
      expect(approved).toBe(false)
      expect(output).toMatchObject({ verdict: 'blocked', blockingCount: 1 })
    })

    it('names a blocker that nobody checked', async () => {
      const { body, approved } = await publishProse('APPROVE')
      expect(body).toContain('🟡 **Please check 1 earlier problem.**')
      expect(body).toContain('Not checked on this commit: The token is written to the log.')
      expect(readReviewResult(body)?.result).toBe('review')
      expect(approved).toBe(false)
    })

    it('asks a person to read the text also after a check, so it approves nothing', async () => {
      const { body, approved } = await publishProse('APPROVE', [{ id, answer: 'gone' }])
      expect(body).toContain('🟡 **Please read the review below.**')
      expect(readReviewResult(body)).toMatchObject({ result: 'review', problems: [{ id, state: 'fixed' }] })
      expect(approved).toBe(false)
    })
  })

  describe('when our comment lost its memory', () => {
    const failedOldRun = '<!-- pulld:overview:pr-5 -->\n🔴 **Review incomplete** · Check the job log. Re-run the workflow.\n\n<sub>Previous: Blocked · 1 issue to fix before merge · V69</sub>'

    it.each<[string, (pr: ReturnType<typeof pullRequest>) => void]>([
      ['a person deleted it', pr => pr.comments.splice(0)],
      ['a run of 0.28.0 failed in between', pr => pr.comments[0]!.body = failedOldRun],
    ])('remembers the blocker from its thread after %s', async (_name, forget) => {
      const pr = pullRequest()
      await pr.review([blocker])
      forget(pr)
      const open = await pr.review([], [{ id, answer: 'still there' }])
      expect(open.result).toBe('blocked')
      expect(open.comment).toContain('**The token is written to the log.**')
      forget(pr)
      expect((await pr.review([])).result).toBe('review')
      forget(pr)
      const gone = await pr.review([], [{ id, answer: 'gone' }])
      expect(gone.result).toBe('ready')
      expect(gone.threads).toMatchObject([{ isResolved: true }])
    })

    it('is never ready when the blocker had no thread either', async () => {
      const pr = pullRequest()
      await pr.review([{ ...blocker, path: 'src/other.ts' }])
      pr.comments[0]!.body = failedOldRun
      const { result, comment } = await pr.review([])
      expect(result).toBe('review')
      expect(comment).toContain('We lost 1 problem of an earlier review and cannot tell if it was checked again. If every earlier problem is fixed, delete this comment and start a new review.')
      // Nobody can know if a blocker that comes later is the lost one, so its repair clears only itself.
      const other = { ...blocker, summary: 'The retry never stops', path: 'src/other.ts', line: 90 }
      await pr.review([other])
      const repaired = await pr.review([], [{ id: findingFingerprint(other), answer: 'gone' }])
      expect(repaired.result).toBe('review')
      expect(repaired.comment).toContain('We lost 1 problem')
    })

    it('starts again when a person deletes the comment, as it says', async () => {
      const pr = pullRequest()
      await pr.review([{ ...blocker, path: 'src/other.ts' }])
      pr.comments[0]!.body = failedOldRun
      expect((await pr.review([])).result).toBe('review')
      pr.comments.splice(0)
      expect((await pr.review([])).result).toBe('ready')
    })
  })

  it.each([
    ['low', 30],
    ['medium', 40],
    ['medium', 80],
  ] as const)('keeps a blocker that comes back as %s %i%%', async (severity, confidence) => {
    const pr = pullRequest()
    await pr.review([blocker])
    const { result, comment } = await pr.review([{ ...blocker, severity, confidence }], [{ id, answer: 'still there' }])
    expect(result).toBe('blocked')
    expect(comment).toContain('**The token is written to the log.**')
  })

  it('shows one problem once after its file got a new name, and one repair later', async () => {
    const pr = pullRequest()
    await pr.review([blocker])
    pr.diff.text = `diff --git a/src/session.ts b/src/auth.ts\nsimilarity index 90%\nrename from src/session.ts\nrename to src/auth.ts\n--- a/src/session.ts\n+++ b/src/auth.ts\n${patch}\n`
    for (const raised of [[{ ...blocker, path: 'src/auth.ts' }], []]) {
      const { comment } = await pr.review(raised, [{ id, answer: 'still there' }])
      expect(readReviewResult(comment)).toMatchObject({ result: 'blocked', problems: [{ id, path: 'src/auth.ts' }] })
      expect(readReviewResult(comment)?.problems).toHaveLength(1)
      expect(comment).toContain('Fix 1 problem before you merge.')
      // A link to the old name would open nothing.
      expect(comment).not.toMatch(/blob\/\w+\/src\/login/)
    }
    const { comment } = await pr.review([], [{ id, answer: 'gone' }])
    expect(comment.match(/~~ Fixed as of \[/g)).toHaveLength(1)
  })

  it('gives an unchecked blocker a neutral check that says so', async () => {
    const seen = await reviewPullRequest({ jobs: [reviewed([])], earlier: { commit: '1'.repeat(40), blocks: true } })
    expect(seen).toMatchObject({ check: 'neutral', jobFails: false, labels: ['pulld:needs-review'] })
    expect(seen.checkText).toMatch(/^Please check 1 earlier problem\.\nThis review found no new blocking problem\. It did not check an earlier one/)
    // The same change without an earlier blocker is green, so the setup can be green.
    expect(await reviewPullRequest({ jobs: [reviewed([])], earlier: { commit: '1'.repeat(40), blocks: false } })).toMatchObject({ check: 'success' })
  })

  it('knows a problem in a file that got a new name', () => {
    const review = { result: 'blocked' as const, problems: [{ id, ...blocker, state: 'open' as const }] }
    const diffText = 'diff --git a/src/session.ts b/src/auth/login.ts\nsimilarity index 98%\nrename from src/session.ts\nrename to src/auth/login.ts\n'
    const { problems } = recallProblems({ review, threads: [], trustOptions: {}, renames: readRenames(undefined, diffText) })
    expect(problems).toMatchObject([{ id, path: 'src/auth/login.ts' }])
    // With many edits, Git shows a deleted file and a new one. GitHub still knows the old name.
    expect([...readRenames([{ path: 'src/auth/login.ts', previousFilename: 'src/session.ts' }], '')]).toEqual([...readRenames(undefined, diffText)])
    const { open, closed } = settleProblems({ before: problems, raised: [{ ...blocker, path: 'src/auth/login.ts' }], checks: [{ id, answer: 'gone' }] })
    expect(open).toMatchObject([{ id, path: 'src/auth/login.ts' }])
    expect(closed).toEqual([])
  })

  it('sends the earlier problems with the job when the reviewer gets no snapshot, as for a fork', async () => {
    const pr = pullRequest()
    await pr.review([blocker, note])
    expect(pr.jobs[0]?.metadata?.prContext?.priorFindings).toBeUndefined()
    await pr.review([])
    expect(pr.jobs[1]?.metadata?.prContext?.priorFindings?.map(finding => finding.fingerprint)).toEqual([id, noteId])
  })

  describe('more blockers than the hidden result can hold', () => {
    const many = (path: string) => Array.from({ length: 60 }, (_, index): ReviewFindingProposal => ({ ...blocker, path, summary: `Blocker ${index} ${'with a long title that says exactly what is wrong '.repeat(3).trim()}` }))
    const allGone = (findings: ReviewFindingProposal[]) => findings.map(finding => ({ id: findingFingerprint(finding), answer: 'gone' as const }))

    it('finds the rest again in its own threads', async () => {
      const pr = pullRequest()
      const findings = many('src/session.ts')
      const first = await pr.review(findings)
      expect(readReviewResult(first.comment)?.omitted).toBeGreaterThan(0)
      const partly = await pr.review([], allGone(findings.slice(0, -1)))
      expect(partly.result).toBe('blocked')
      expect(partly.comment).toContain('**Blocker 59 ')
      expect((await pr.review([], allGone(findings))).result).toBe('ready')
    })

    it('says so and is never ready when a problem has no thread', async () => {
      const pr = pullRequest()
      // Not on a changed line, so GitHub takes no inline comment.
      const findings = many('src/other.ts')
      await pr.review(findings)
      const second = await pr.review([], allGone(findings))
      expect(second.result).toBe('review')
      expect(second.comment).toMatch(/^We lost some problems of an earlier review and cannot tell if they were checked again\. If every earlier problem is fixed, delete this comment and start a new review\.$/m)
      // It does not forget them on the next push either.
      expect((await pr.review([])).result).toBe('review')
    })
  })

  it('says no "Fixed" about a file that nobody read', () => {
    const before = [{ id, ...blocker, state: 'open' as const }]
    const checks = [{ id, answer: 'gone' as const }]
    expect(settleProblems({ before, raised: [], checks, unread: ['src/other.ts'] }).closed).toMatchObject([{ state: 'fixed' }])
    expect(settleProblems({ before, raised: [], checks, unread: ['src/session.ts'] })).toMatchObject({ open: [{ id }], closed: [] })
  })

  it('reads an old comment with a damaged link', () => {
    const link = 'https://github.com/acme/app/blob/1111111/src/%E0%A4%A.ts#L4'
    expect(readReviewResult(`<!-- pulld:overview:pr-5 -->\n🟠 **Blocked** · 1 issue to fix before merge\n\n1. **It breaks** \`high · 95%\`  \n   [\`x.ts:4\`](${link}) · Fix: Stop.\n`)?.problems).toMatchObject([{ summary: 'It breaks', path: 'src/%E0%A4%A.ts' }])
  })

  it('shows an open problem to the merge rules, which run before the comment', () => {
    const before = [{ id, ...blocker, state: 'open' as const }]
    const review = { type: 'post_review' as const, prNumber: 5, event: 'APPROVE' as const, body: '', comments: [], findings: [] }
    expect(withOpenProblems({ ...review, priorChecks: [{ id, answer: 'still there' }] }, before).findings).toMatchObject([{ summary: blocker.summary, severity: 'high' }])
    expect(withOpenProblems({ ...review, priorChecks: [{ id, answer: 'gone' }] }, before).findings).toEqual([])
    const cutOff = markPartialReview({ ...review, priorChecks: [{ id, answer: 'gone' as const }] }, 'One finding was cut off.')
    expect(withOpenProblems(cutOff, before).findings).toContainEqual(expect.objectContaining({ summary: blocker.summary }))
    // An older release never answers. Its result stays as it is today.
    expect(withOpenProblems(review, before)).toEqual(review)
  })
})
