import type { StoredProblem } from '../src/core/result.ts'
import type { Changes } from './fixtures/history.ts'
import type { Scenario } from './fixtures/pull-request.ts'
import { describe, expect, it } from 'vitest'
import { followOpenProblems } from '../src/publisher/follow-check.ts'
import { formatDismissedMarker, readReviewResult } from '../src/review-format.ts'
import { ok } from '../src/types.ts'
import { createHistory } from './fixtures/history.ts'
import { finding, reviewed, reviewPullRequest } from './fixtures/pull-request.ts'

const lines = (name: string, count = 40) => Array.from({ length: count }, (_, i) => `export const ${name}${i + 1} = ${i + 1}\n`).join('')
const start: Changes = { 'src/a.ts': lines('a', 4), 'src/b.ts': lines('b', 4), 'src/shared.ts': lines('shared') }

/** A change into `main` whose first review found a problem that blocks. */
async function blocked() {
  const history = createHistory(start)
  history.on('change')
  history.commit({ 'src/a.ts': lines('a'), 'src/b.ts': lines('b') })
  const review = async (jobs: Scenario['jobs'], last?: { comment: string, headSha: string }) => {
    const headSha = history.git('rev-parse', 'HEAD')
    const seen = await reviewPullRequest({
      history: { ...history, baseBranch: 'main', baseSha: history.git('rev-parse', 'main'), headSha },
      ...(last ? { earlier: { commit: last.headSha, blocks: true }, edit: () => last.comment } : {}),
      claim: { asksEarlier: true },
      jobs,
    })
    return { ...seen, headSha }
  }
  const first = await review([reviewed([finding('Login check is skipped')])])
  return { ...history, review, first, problem: readReviewResult(first.comment)!.problems[0]! }
}

/** What our check says after a person closed the problem, without a new review. */
async function closeProblem({ comment, checkMark, headSha }: { comment: string, checkMark: string | undefined, headSha: string }, { id }: StoredProblem) {
  const author = { user: { login: 'pulld-bot[bot]', type: 'Bot' }, performed_via_github_app: { id: 42 } }
  let conclusion: unknown = 'failure'
  const followed = await followOpenProblems({
    github: {
      request: async (_scope: string, path: string, init?: { body?: unknown }) => {
        if (init?.body)
          conclusion = (init.body as { conclusion: string }).conclusion
        return ok({ data: path.includes('/commits/')
          ? { check_runs: [{ id: 5, name: 'pulld / review', status: 'completed', conclusion: 'failure', external_id: checkMark, app: { id: 42 } }] }
          : { number: 7, state: 'open', head: { sha: headSha }, auto_merge: null } })
      },
      paginate: async (_scope: string, _path: string, { onPage }: { onPage: (items: unknown[]) => void }) => {
        onPage([{ id: 91, body: comment, ...author }, { id: 92, body: formatDismissedMarker(id), ...author, created_at: '2026-12-26T00:00:00Z', updated_at: '2026-12-26T00:00:00Z' }])
        return ok(undefined)
      },
    } as never,
    graphql: async () => ok({ repository: { pullRequest: { reviewThreads: { nodes: [] } } } }) as never,
    appAuth: { appId: 42, identity: async () => ok({ id: 42, slug: 'pulld-bot' }) } as never,
    repoPath: '/repos/acme/app',
    owner: 'acme',
    name: 'app',
    prNumber: 7,
    trustOptions: { actorLogin: 'pulld-bot[bot]', appId: 42 },
  })
  return { followed: followed._tag, conclusion }
}

describe('a push while a problem is open', () => {
  it.each([
    ['is silent', undefined],
    ['cannot tell', 'cannot tell'],
    ['still sees it', 'still there'],
  ] as const)('is red after a small review that %s, until a person closes the problem', async (_, answer) => {
    const pr = await blocked()
    expect(pr.first).toMatchObject({ check: 'failure', checkMark: 'pulld:open-problem' })
    pr.commit({ 'src/b.ts': lines('b', 41) })
    const small = await pr.review([reviewed([], answer ? { priorChecks: [{ id: pr.problem.id, answer }] } : {})], pr.first)
    expect(small.sent[0]).toHaveProperty('newLines')
    expect(small).toMatchObject({ check: 'failure', jobFails: true, checkMark: 'pulld:open-problem', labels: ['pulld:blocked'] })
    expect(await closeProblem(small, pr.problem)).toEqual({ followed: 'Ok', conclusion: 'neutral' })
  })

  it('is red when the change is the same, until a person closes the problem', async () => {
    const pr = await blocked()
    pr.git('switch', '--quiet', 'main')
    pr.commit({ 'src/shared.ts': lines('shared', 41) })
    pr.git('switch', '--quiet', 'change')
    pr.merge('main')
    const same = await pr.review([reviewed([])], pr.first)
    expect(same).toMatchObject({ started: 0, check: 'failure', jobFails: true, checkMark: 'pulld:open-problem', labels: ['pulld:blocked'] })
    expect(same.outputs).toMatchObject({ 'review-status': 'reused' })
    expect(await closeProblem(same, pr.problem)).toEqual({ followed: 'Ok', conclusion: 'neutral' })
  })

  it('is green again after a small review that finds the problem gone', async () => {
    const pr = await blocked()
    pr.commit({ 'src/b.ts': lines('b', 41) })
    const small = await pr.review([reviewed([], { priorChecks: [{ id: pr.problem.id, answer: 'gone' }] })], pr.first)
    expect(small).toMatchObject({ check: 'success', jobFails: false, checkMark: undefined })
  })
})
