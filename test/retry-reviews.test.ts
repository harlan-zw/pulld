import type { ReviewResult } from '../src/core/result.ts'
import type { DaemonControlStatus } from '../src/daemon.ts'
import { describe, expect, it } from 'vitest'
import { runCli } from '../src/cli.ts'
import { formatReviewRetries, runReviewRetries } from '../src/retry-reviews.ts'
import { renderCanonicalReviewComment, renderLegacyReviewComment, renderWorkingStatusComment } from '../src/review-format.ts'

const repo = 'owner/repo'
const base = { ref: 'main', sha: 'b'.repeat(40) }
const headOf = (number: number) => String(number).repeat(40).slice(0, 40)

/** Pull requests whose review was put off, as our own comment records it. */
function github(numbers: number[], comment: { login?: string, headSha?: string, run?: string, body?: string, /** The last finished review of one of them. */ last?: Record<number, ReviewResult>, sensitive?: number } = {}): typeof fetch {
  return async (input) => {
    const path = new URL(String(input)).pathname.replace(`/repos/${repo}`, '')
    if (path === '/pulls')
      return Response.json(numbers.map(number => ({ number, draft: false, head: { sha: headOf(number), repo: { full_name: repo } }, base, merge_commit_sha: 'c'.repeat(40) })))
    const number = Number(/^\/issues\/(\d+)\/comments$/.exec(path)?.[1])
    if (number) {
      return Response.json([{
        id: number,
        user: { login: comment.login ?? 'my-app[bot]' },
        body: comment.body ?? renderWorkingStatusComment({
          prNumber: number,
          headSha: headOf(number),
          runUrl: comment.run ?? `https://github.com/${repo}/actions/runs/90${number}`,
          status: { result: 'deferred', state: 'spent' },
          ...(comment.last?.[number] ? { previousReview: comment.last[number] } : {}),
          retry: { headSha: comment.headSha ?? headOf(number), baseSha: base.sha, baseRef: base.ref, reason: 'deferred' },
        }),
      }])
    }
    if (path === '/contents/.pulld.yaml')
      return Response.json({}, { status: 404 })
    if (path.endsWith('/files'))
      return Response.json([{ filename: path === `/pulls/${comment.sensitive}/files` ? 'package.json' : 'src/a.ts', additions: 1, deletions: 0, status: 'modified' }])
    return Response.json([])
  }
}

function machine(review: Partial<DaemonControlStatus['lanes']['review']> = {}, rest: Partial<DaemonControlStatus> = {}): DaemonControlStatus {
  const lane = { active: 0, maxConcurrency: 3, todayCount: 0, maxJobsPerDay: 40, minPriorityWhenDegraded: null, paused: false, ...review }
  return {
    daemonId: 'home',
    pool: 'default',
    mode: 'server',
    uptimeSec: 1,
    connected: true,
    draining: false,
    sandboxBackend: 'bwrap',
    activeJobs: 0,
    maxConcurrency: 4,
    allowedLanes: ['review'],
    lanes: { review: lane, patch: lane },
    drivers: [{ id: 'claude', ready: true, cooldownRemainingSec: 0, reviews: true }],
    recentJobs: [],
    ...rest,
  }
}

function gh(run: { status?: string, attempt?: number } = {}, rerun = { exitCode: 0, stdout: '', stderr: '' }) {
  const calls: string[] = []
  return {
    calls,
    exec: async (command: string, args: readonly string[]) => {
      calls.push([command, ...args].join(' '))
      return args[1] === 'view' ? { exitCode: 0, stdout: JSON.stringify({ status: 'completed', attempt: 1, ...run }), stderr: '' } : rerun
    },
  }
}

function retry(numbers: number[], daemon: DaemonControlStatus, exec: ReturnType<typeof gh>['exec'], more: { comment?: Parameters<typeof github>[1], dryRun?: boolean } = {}) {
  return runReviewRetries({ repos: [repo], daemon, exec, actorLogin: 'my-app[bot]', token: 'fake', fetch: github(numbers, more.comment), ...(more.dryRun ? { dryRun: true } : {}) })
    .then((result) => {
      if (result._tag === 'Err')
        throw new Error(result.error.message)
      return result.value
    })
}
const reruns = (calls: string[]) => calls.filter(call => call.includes(' rerun '))

describe('start the reviews that no machine had room for', () => {
  it('starts the run of each review that was put off', async () => {
    const { calls, exec } = gh()
    const result = await retry([1, 2], machine(), exec)
    expect(result.entries).toMatchObject([{ prNumber: 1, status: 'started' }, { prNumber: 2, status: 'started' }])
    expect(reruns(calls)).toEqual(['gh run rerun 901 --repo owner/repo', 'gh run rerun 902 --repo owner/repo'])
  })

  const partial = {
    prNumber: 1,
    repository: repo,
    headSha: headOf(1),
    runUrl: `https://github.com/${repo}/actions/runs/77`,
    partial: {
      reason: 'The security check did not finish',
      unreadParts: [],
      omittedFiles: [],
      retry: { headSha: headOf(1), baseSha: base.sha, baseRef: base.ref, reason: 'daemon_busy' as const },
    },
  }
  it.each([
    ['a scored review', renderCanonicalReviewComment({ ...partial, value: 80, findings: [] })],
    ['a review without a score', renderLegacyReviewComment({ ...partial, event: 'COMMENT', body: 'Looks fine.' })],
  ])('starts %s again when its security check is missing', async (_, body) => {
    const { calls, exec } = gh()
    expect((await retry([1], machine(), exec, { comment: { body } })).entries).toMatchObject([{ status: 'started' }])
    expect(reruns(calls)).toEqual(['gh run rerun 77 --repo owner/repo'])
  })

  it('starts only as many as the machine can review now', async () => {
    const { calls, exec } = gh()
    const result = await retry([1, 2, 3], machine({ active: 2 }), exec)
    expect(result.entries.map(entry => entry.status)).toEqual(['started', 'waiting', 'waiting'])
    expect(reruns(calls)).toHaveLength(1)
  })

  it('counts every job of the machine, not only its reviews', async () => {
    const { exec } = gh()
    const result = await retry([1, 2], machine({}, { activeJobs: 3 }), exec)
    expect(result.entries.map(entry => entry.status)).toEqual(['started', 'waiting'])
  })

  it('keeps room for the security check of each review', async () => {
    const { exec } = gh()
    const result = await retry([1, 2], machine({ todayCount: 37 }), exec)
    expect(result.entries.map(entry => entry.status)).toEqual(['started', 'waiting'])
  })

  it('starts the most important one first', async () => {
    const { calls, exec } = gh()
    const result = await retry([1, 2, 3], machine({ active: 2 }), exec, { comment: { sensitive: 3 } })
    expect(result.entries.map(({ prNumber, status }) => [prNumber, status])).toEqual([[3, 'started'], [1, 'waiting'], [2, 'waiting']])
    expect(reruns(calls)).toEqual(['gh run rerun 903 --repo owner/repo'])
  })

  // GitHub counts a second start as a person who asks, so the daemon cannot keep this one back.
  it('leaves the last reviews of a day to changes with fewer reviews', async () => {
    const twice: ReviewResult = { result: 'review', problems: [], reviews: 2 }
    const last = { 1: twice, 2: { ...twice, reviews: 1 }, 3: { ...twice, result: 'blocked' as const } }
    const { exec } = gh()
    const late = await retry([1, 2, 3], machine({ todayCount: 20 }), exec, { comment: { last } })
    expect(late.entries.map(({ prNumber, status }) => [prNumber, status])).toEqual([[3, 'started'], [2, 'started'], [1, 'waiting']])
    expect(late.entries[2]!.reason).toBe('The last reviews of today are kept for changes with fewer reviews.')
    const early = await retry([1, 2, 3], machine({ todayCount: 10 }), exec, { comment: { last } })
    expect(early.entries.map(({ status }) => status)).toEqual(['started', 'started', 'started'])
  })

  it.each([
    ['the reviews of today are used up', machine({ todayCount: 40 }), /used up/],
    ['a person paused reviews', machine({ paused: true }), /paused/],
    ['the machine takes no reviews', machine({}, { allowedLanes: ['patch'] }), /no reviews/],
    ['the machine has no connection', machine({}, { connected: false }), /not connected/],
    ['every AI program waits for its plan', machine({}, { drivers: [{ id: 'claude', ready: true, cooldownRemainingSec: 60, reviews: true }] }), /ready/],
  ])('starts nothing when %s', async (_, daemon, reason) => {
    const { calls, exec } = gh()
    const result = await retry([1], daemon, exec)
    expect(result.entries).toMatchObject([{ status: 'waiting', reason: expect.stringMatching(reason) }])
    expect(calls).toEqual([])
  })

  it.each([
    ['a comment by somebody else', { login: 'someone' }],
    ['a comment about an older commit', { headSha: 'd'.repeat(40) }],
  ])('ignores %s', async (_, comment) => {
    const { calls, exec } = gh()
    expect((await retry([1], machine(), exec, { comment })).entries).toEqual([])
    expect(calls).toEqual([])
  })

  it('never starts a run of another repository', async () => {
    const { calls, exec } = gh()
    const result = await retry([1], machine(), exec, { comment: { run: 'https://github.com/other/repo/actions/runs/7' } })
    expect(result.entries).toMatchObject([{ status: 'skipped' }])
    expect(calls).toEqual([])
  })

  it.each([
    ['still runs', { status: 'in_progress' }],
    ['was tried five times', { attempt: 5 }],
  ])('leaves a run alone that %s', async (_, run) => {
    const { calls, exec } = gh(run)
    expect((await retry([1], machine(), exec)).entries).toMatchObject([{ status: 'skipped' }])
    expect(reruns(calls)).toEqual([])
  })

  it('starts nothing in a dry run', async () => {
    const { calls, exec } = gh()
    expect((await retry([1], machine(), exec, { dryRun: true })).entries).toMatchObject([{ status: 'would_start' }])
    expect(reruns(calls)).toEqual([])
  })

  it('says what GitHub answered when it refuses', async () => {
    const { exec } = gh({}, { exitCode: 1, stdout: '', stderr: 'HTTP 403: Must have admin rights' })
    const result = await retry([1], machine(), exec)
    expect(result.ok).toBe(false)
    expect(formatReviewRetries(result)).toContain('owner/repo#1 did not start. GitHub said: HTTP 403')
  })

  it('needs the daemon of this machine', async () => {
    let stderr = ''
    const code = await runCli(['retry', '--repos', repo, '--socket', '/nonexistent/pulld.sock'], {
      env: {},
      stdout: () => {},
      stderr: (text) => {
        stderr += text
      },
    })
    expect(code).toBe(1)
    expect(stderr).toMatch(/daemon/)
  })
})
