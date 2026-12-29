import type { Result, TaskFailure } from '../src/types.ts'
import type { PullRequestEvent, WatchEventTarget } from '../src/watch/events.ts'
import type { OpenPullRequest } from '../src/watch/github.ts'
import type { ReviewFailure, RunWatchOptions, WatchEnd } from '../src/watch/loop.ts'
import type { FinishedReview, WatchState } from '../src/watch/state.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { err, ok } from '../src/types.ts'
import { runWatch } from '../src/watch/loop.ts'
import { createWatchState, readWatchState, resumeWatchState, writeWatchState } from '../src/watch/state.ts'

const REPO = 'acme/app'
const START = new Date(2026, 11, 24, 12, 0, 0).getTime()
const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const sha = (name: string): string => name.padEnd(40, '0')

/** The provider itself said that the plan is used up. */
const LIMIT: ReviewFailure = { _tag: 'Capacity', message: 'limit', limitConfirmed: true }

type Pull = Partial<OpenPullRequest> & { number: number, headSha: string }

/** GitHub and the reviewer, in memory. Time is fake, so a day passes in a moment. */
class World {
  pulls: Pull[] = []
  offline = false
  pollFailure: TaskFailure | undefined
  /** Reviews that started, in order. */
  reviews: { number: number, headSha: string, at: number, end?: 'done' | 'cancelled' }[] = []
  posts: { number: number, headSha: string }[] = []
  /** One comment for each pull request, edited in place. */
  comments = new Map<number, string>()
  polls = 0
  reviewMs = 2 * MINUTE
  onReview: (number: number, headSha: string) => ReviewFailure | undefined = () => undefined
  onPost: () => TaskFailure | undefined = () => undefined

  constructor(readonly path: string) {}

  push(number: number, headSha: string, changes: Partial<OpenPullRequest> = {}): void {
    const pull = { ...this.pulls.find(item => item.number === number), number, headSha: sha(headSha), pushedAt: Date.now(), ...changes }
    this.pulls = [...this.pulls.filter(item => item.number !== number), pull]
  }

  poll: RunWatchOptions['poll'] = async () => {
    this.polls++
    if (this.offline)
      return err({ _tag: 'Transient', message: 'GitHub did not answer.' })
    if (this.pollFailure)
      return err(this.pollFailure)
    return ok({
      _tag: 'Changed',
      pullRequests: this.pulls.map(pull => ({ title: `Change ${pull.number}`, url: `https://github.com/${REPO}/pull/${pull.number}`, draft: false, baseRef: 'main', pushedAt: 0, owner: { _tag: 'Yours' }, ...pull })),
    })
  }

  steps: RunWatchOptions['steps'] = {
    review: async ({ number, headSha, signal }): Promise<Result<FinishedReview, ReviewFailure>> => {
      const entry: World['reviews'][number] = { number, headSha, at: Date.now() }
      this.reviews.push(entry)
      const cancelled = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(resolve, this.reviewMs, false)
        signal.addEventListener('abort', () => {
          clearTimeout(timer)
          resolve(true)
        }, { once: true })
      })
      entry.end = cancelled ? 'cancelled' : 'done'
      if (cancelled)
        return err({ _tag: 'Permanent', message: 'The review was cancelled.' })
      const failure = this.onReview(number, headSha)
      return failure ? err(failure) : ok({ result: { _tag: 'Clear' }, headSha, baseSha: sha('base'), body: `review of ${headSha}` })
    },
    post: async ({ number, headSha }, review) => {
      const failure = this.onPost()
      if (failure)
        return err(failure)
      this.posts.push({ number, headSha })
      this.comments.set(number, review.body)
      return ok({ url: `https://github.com/${REPO}/pull/${number}#issuecomment-${number}` })
    },
  }
}

interface Session { state: WatchState, log: string[], ended: Promise<WatchEnd>, end?: WatchEnd, stop: () => Promise<WatchEnd> }

let dir: string
let world: World
/** GitHub accepts the question and never answers. */
let hang = false
const sessions: Session[] = []

/** Starts the watcher as a new process would: it reads the state file that the last one left. */
function start(options: { dailyLimit?: number, until?: number } = {}): Session {
  const saved = readWatchState(world.path)
  const dailyLimit = options.dailyLimit ?? 20
  const state = saved._tag === 'Ok' && saved.value
    ? resumeWatchState(saved.value, [REPO], dailyLimit, Date.now())
    : createWatchState([REPO], dailyLimit, Date.now())
  const controller = new AbortController()
  const log: string[] = []
  const ended = runWatch({
    state,
    save: next => writeWatchState(world.path, next),
    poll: repository => hang ? new Promise(() => {}) : world.poll(repository),
    steps: world.steps,
    ...(options.until !== undefined ? { until: options.until } : {}),
    signal: controller.signal,
    onEvent: event => log.push(event._tag === 'PullRequest' ? `#${event.pullRequest.number} ${event.pullRequest.headSha.slice(0, 2)} ${event.pullRequest.progress._tag}` : event._tag),
  })
  const session: Session = {
    state,
    log,
    ended,
    stop: async () => {
      controller.abort()
      await vi.advanceTimersByTimeAsync(0)
      return ended
    },
  }
  void ended.then((end) => {
    session.end = end
  })
  sessions.push(session)
  return session
}

const pass = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)
const progress = (session: Session, number = 1) => session.state.pullRequests.find(entry => entry.number === number)?.progress

beforeEach(() => {
  vi.useFakeTimers({ now: START })
  dir = mkdtempSync(join(tmpdir(), 'pulld-watch-'))
  world = new World(join(dir, 'state', 'watch.json'))
  hang = false
})
afterEach(async () => {
  for (const session of sessions.splice(0))
    await session.stop()
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

describe('pulldemon watch: when a review starts', () => {
  it('reviews once, on the last commit, after three pushes in a minute', async () => {
    const session = start()
    await pass(5 * MINUTE)
    world.push(1, 'aa')
    await pass(20 * SECOND)
    world.push(1, 'bb')
    await pass(35 * SECOND)
    world.push(1, 'cc')
    await pass(10 * MINUTE)

    expect(world.reviews.map(review => review.headSha)).toEqual([sha('cc')])
    expect(world.posts).toEqual([{ number: 1, headSha: sha('cc') }])
    expect(progress(session)).toMatchObject({ _tag: 'Reviewed', result: { _tag: 'Clear' } })
  })

  it('starts within two minutes of a push, and never before 90 quiet seconds', async () => {
    start()
    await pass(7 * MINUTE + 31 * SECOND)
    const pushedAt = Date.now()
    world.push(1, 'aa')
    await pass(5 * MINUTE)

    const waited = world.reviews[0]!.at - pushedAt
    expect(waited).toBeGreaterThanOrEqual(90 * SECOND)
    expect(waited).toBeLessThanOrEqual(120 * SECOND)
  })

  it('stops the old review when a new commit arrives, and posts only the new one', async () => {
    world.push(1, 'aa')
    start()
    world.reviewMs = 10 * MINUTE
    await pass(3 * MINUTE)
    world.push(1, 'bb')
    await pass(20 * MINUTE)

    expect(world.reviews).toMatchObject([{ headSha: sha('aa'), end: 'cancelled' }, { headSha: sha('bb'), end: 'done' }])
    expect(world.posts).toEqual([{ number: 1, headSha: sha('bb') }])
  })

  it('reviews again when the target branch changes', async () => {
    world.push(1, 'aa')
    start()
    await pass(10 * MINUTE)
    world.pulls[0]!.baseRef = 'next'
    await pass(10 * MINUTE)
    expect(world.reviews).toHaveLength(2)
  })

  it('runs one review at a time, newest push first', async () => {
    for (const [number, minutes] of [[1, 90], [2, 5], [3, 40]] as const)
      world.push(number, `a${number}`, { pushedAt: START - minutes * MINUTE })
    start()
    await pass(1)
    expect(world.reviews.map(review => review.number)).toEqual([2])
    await pass(10 * MINUTE)
    expect(world.reviews.map(review => review.number)).toEqual([2, 3, 1])
  })

  it('skips drafts, forks and other people, and says why for your own', async () => {
    world.push(1, 'aa', { draft: true })
    world.push(2, 'bb', { owner: { _tag: 'Excluded', reason: 'This pull request comes from a fork.' } })
    world.push(3, 'cc', { owner: { _tag: 'SomeoneElse' } })
    const session = start()
    await pass(HOUR)

    expect(world.reviews).toEqual([])
    expect(progress(session, 1)).toEqual({ _tag: 'Skipped', reason: 'It is a draft. Mark it ready to get a review.' })
    expect(progress(session, 2)).toEqual({ _tag: 'Skipped', reason: 'This pull request comes from a fork.' })
    expect(progress(session, 3)).toBeUndefined()
    expect(session.state.repositories[0]!.others).toBe(1)

    world.push(1, 'aa', { draft: false })
    await pass(10 * MINUTE)
    expect(world.posts).toEqual([{ number: 1, headSha: sha('aa') }])
  })

  it('pays once when a push lands just before the start, and the review covers it', async () => {
    world.push(1, 'aa', { pushedAt: START - HOUR })
    world.reviewMs = 10 * SECOND
    const { review } = world.steps
    world.steps.review = (request) => {
      world.push(1, 'bb')
      return review({ ...request, headSha: sha('bb') })
    }
    const session = start()
    await pass(HOUR)
    expect(world.reviews).toHaveLength(1)
    expect(session.state.pullRequests).toMatchObject([{ headSha: sha('bb'), progress: { _tag: 'Reviewed' } }])
  })

  it('stops when the pull request closes, and says so', async () => {
    world.push(1, 'aa')
    const session = start()
    world.reviewMs = 10 * MINUTE
    await pass(2 * MINUTE)
    world.pulls = []
    await pass(20 * MINUTE)
    expect(world.reviews).toMatchObject([{ end: 'cancelled' }])
    expect(world.posts).toEqual([])
    expect(progress(session)).toMatchObject({ _tag: 'NotReviewed', cause: 'closed' })
  })
})

describe('pulldemon watch: catching up', () => {
  it('reviews a pull request that somebody opened while the machine was off for eight days', async () => {
    const first = start()
    await pass(HOUR)
    await first.stop()
    world.push(1, 'aa')
    vi.setSystemTime(Date.now() + 8 * 24 * HOUR)
    start()
    await pass(HOUR)
    expect(world.posts).toHaveLength(1)
  })

  it('leaves an old pull request alone at the first start, until somebody pushes', async () => {
    world.push(1, 'aa', { pushedAt: START - 30 * 24 * HOUR })
    world.push(2, 'bb', { pushedAt: START - 2 * 24 * HOUR })
    const session = start()
    await pass(HOUR)
    expect(world.reviews.map(review => review.number)).toEqual([2])
    expect(progress(session, 1)).toEqual({ _tag: 'Skipped', reason: 'Its last push is more than 7 days old. Push a commit to get a review.' })
    // A new comment is not a push.
    world.pulls.find(pull => pull.number === 1)!.pushedAt = Date.now()
    await pass(HOUR)
    expect(world.reviews).toHaveLength(1)
    world.push(1, 'cc')
    await pass(HOUR)
    expect(progress(session, 1)).toMatchObject({ _tag: 'Reviewed' })
  })

  it('still reviews an old push when the machine was off for weeks', async () => {
    world.push(1, 'aa', { pushedAt: START - HOUR })
    const first = start()
    await pass(HOUR)
    await first.stop()
    world.push(1, 'bb')
    vi.setSystemTime(Date.now() + 21 * 24 * HOUR)
    start()
    await pass(HOUR)
    expect(world.posts.at(-1)).toEqual({ number: 1, headSha: sha('bb') })
  })

  it('reviews the newest commit of each waiting pull request when the machine returns', async () => {
    world.push(1, 'aa')
    const before = start()
    await pass(5 * MINUTE)
    await before.stop()

    await pass(HOUR)
    world.push(1, 'bb')
    world.push(2, 'cc')
    await pass(HOUR)
    world.push(1, 'dd')
    await pass(HOUR)

    start()
    await pass(10 * MINUTE)
    expect(world.posts.slice(1)).toEqual([{ number: 1, headSha: sha('dd') }, { number: 2, headSha: sha('cc') }])
  })

  it('never reviews a finished commit again after a restart', async () => {
    world.push(1, 'aa')
    await pass(HOUR)
    const first = start()
    await pass(10 * MINUTE)
    await first.stop()
    start()
    await pass(HOUR)
    expect(world.reviews).toHaveLength(1)
  })

  it('starts a review again after the process dies, and leaves one comment', async () => {
    world.push(1, 'aa', { pushedAt: START - HOUR })
    start()
    world.reviewMs = 10 * MINUTE
    await pass(MINUTE)
    // A crash leaves the state file as it was. The old process never writes again.
    const crashed = world
    world = new World(crashed.path)
    world.pulls = crashed.pulls
    crashed.pulls = []
    const saved = readWatchState(world.path)
    expect(saved).toMatchObject({ value: { pullRequests: [{ progress: { _tag: 'Reviewing' } }] } })

    const session = start()
    await pass(10 * MINUTE)
    expect(progress(session)).toMatchObject({ _tag: 'Reviewed' })
    expect(world.comments.size).toBe(1)
  })

  it('counts no attempt when the person stops it', async () => {
    world.push(1, 'aa', { pushedAt: START - HOUR })
    for (let run = 0; run < 5; run++) {
      const session = start()
      await pass(MINUTE)
      expect(await session.stop()).toEqual({ _tag: 'Stopped' })
    }
    const session = start()
    await pass(5 * MINUTE)
    expect(progress(session)).toMatchObject({ _tag: 'Reviewed' })
  })

  it('reports a long gap, so a sleeping machine is never a silent one', async () => {
    const session = start()
    await pass(5 * MINUTE)
    vi.setSystemTime(Date.now() + 3 * HOUR)
    await pass(MINUTE)
    expect(session.log).toContain('Woke')
  })
})

describe('pulldemon watch: when a review cannot run', () => {
  it('waits for a plan limit to reset, posts no failure, then delivers the review', async () => {
    const resetsAt = START + 3 * HOUR + 17 * SECOND
    world.push(1, 'aa')
    world.push(2, 'bb')
    world.onReview = () => Date.now() < resetsAt ? { _tag: 'Capacity', message: 'Claude reached its usage limit.', retryAt: new Date(resetsAt).toISOString() } : undefined
    const session = start()
    await pass(2 * HOUR)

    expect(world.reviews).toHaveLength(1)
    expect(world.posts).toEqual([])
    expect(progress(session)).toMatchObject({ _tag: 'Waiting' })
    expect(session.state.pause).toMatchObject({ kind: 'limit', reason: 'Claude reached its usage limit.' })
    expect(session.state.pause!.until).toBeGreaterThanOrEqual(resetsAt)
    expect(session.log.filter(line => line === '#2 bb Waiting' || line === '#1 aa Waiting')).toHaveLength(2)
    // The limit used no review, so it does not count.
    expect(session.state.today.started).toBe(0)

    await pass(75 * MINUTE)
    expect(world.reviews[1]!.at).toBeGreaterThanOrEqual(resetsAt)
    expect(world.reviews[1]!.at).toBeLessThanOrEqual(resetsAt + MINUTE)
    expect(world.posts).toHaveLength(2)
    expect(session.state.pause).toBeUndefined()
  })

  it('keeps waiting for the same reset after a restart', async () => {
    const resetsAt = START + 3 * HOUR
    world.push(1, 'aa', { pushedAt: START - HOUR })
    world.onReview = () => Date.now() < resetsAt ? { _tag: 'Capacity', message: 'limit', retryAt: new Date(resetsAt).toISOString() } : undefined
    const first = start()
    await pass(10 * MINUTE)
    await first.stop()
    start()
    await pass(HOUR)
    expect(world.reviews).toHaveLength(1)
    await pass(2 * HOUR)
    expect(world.posts).toHaveLength(1)
  })

  it('tries again every 30 minutes when the limit gives no reset time', async () => {
    let limited = true
    world.push(1, 'aa', { pushedAt: START - HOUR })
    world.onReview = () => limited ? LIMIT : undefined
    const session = start()
    await pass(10 * MINUTE)
    expect(session.state.pause).toMatchObject({ kind: 'limitWithoutReset' })
    await pass(80 * MINUTE)
    expect(world.reviews.length).toBeLessThanOrEqual(3)
    limited = false
    await pass(40 * MINUTE)
    expect(world.posts).toHaveLength(1)
  })

  it('never pauses for something that only looks like a limit', async () => {
    world.push(1, 'aa', { pushedAt: START - 3 * HOUR })
    world.push(2, 'bb', { pushedAt: START - HOUR })
    world.onReview = number => number === 2 ? { _tag: 'Capacity', message: 'Snapshot archive exceeds maximum entry count (25000).' } : undefined
    const session = start()
    await pass(5 * MINUTE)
    expect(world.posts).toEqual([{ number: 1, headSha: sha('aa') }])
    await pass(HOUR)
    expect(progress(session, 2)).toMatchObject({ _tag: 'NotReviewed', cause: 'failed', reason: 'Snapshot archive exceeds maximum entry count (25000).' })
    expect(world.reviews.filter(review => review.number === 2)).toHaveLength(3)
  })

  it('never gives up on a limit that the provider confirmed, even without a reset time', async () => {
    const opensAt = START + 5 * 24 * HOUR
    world.push(1, 'aa', { pushedAt: START - HOUR })
    world.push(2, 'bb', { pushedAt: START - 2 * HOUR })
    world.onReview = () => Date.now() < opensAt ? LIMIT : undefined
    start()
    await pass(opensAt - START + HOUR)
    expect(world.posts).toHaveLength(2)
  })

  it('reviews the others while one pull request with a lost login keeps getting pushes', async () => {
    world.push(1, 'aa', { pushedAt: START - 3 * HOUR })
    world.push(2, 'b0', { pushedAt: START - HOUR })
    world.onReview = number => number === 2 ? { _tag: 'Authorization', message: 'Run gh auth login.' } : undefined
    start()
    for (let index = 1; index <= 10; index++) {
      await pass(4 * MINUTE)
      world.push(2, `b${index}`)
    }
    expect(world.posts.map(post => post.number)).toContain(1)
  })

  it('does the same for one pull request that always reports a lost login', async () => {
    world.push(1, 'aa', { pushedAt: START - 3 * HOUR })
    world.push(2, 'bb', { pushedAt: START - HOUR })
    world.onReview = number => number === 2 ? { _tag: 'Authorization', message: 'Run gh auth login.' } : undefined
    const session = start()
    await pass(6 * HOUR)
    expect(progress(session, 1)).toMatchObject({ _tag: 'Reviewed' })
    expect(progress(session, 2)).toMatchObject({ _tag: 'NotReviewed', cause: 'failed' })
  })

  it('never gives up on a limit that names its reset time, however often it returns', async () => {
    world.push(1, 'aa', { pushedAt: START - HOUR })
    world.push(2, 'bb', { pushedAt: START - 2 * HOUR })
    const opensAt = START + 40 * HOUR
    world.onReview = number => number === 1 && Date.now() < opensAt ? { _tag: 'Capacity', message: 'limit', retryAt: new Date(Date.now() + 5 * HOUR).toISOString() } : undefined
    const session = start()
    await pass(48 * HOUR)
    expect(progress(session)).toMatchObject({ _tag: 'Reviewed' })
  })

  it('ignores a reset time that makes no sense', async () => {
    world.push(1, 'aa', { pushedAt: START - HOUR })
    world.onReview = () => ({ _tag: 'Capacity', message: 'limit', limitConfirmed: true, retryAt: 'soon' })
    const session = start()
    await pass(3 * MINUTE)
    expect(session.state.pause).toMatchObject({ kind: 'limitWithoutReset', until: START + 2 * MINUTE + 30 * MINUTE })
  })

  it('pauses on a lost login, and goes on after the person signs in', async () => {
    let signedIn = false
    world.push(1, 'aa', { pushedAt: START - HOUR })
    world.onReview = () => signedIn ? undefined : { _tag: 'Authorization', message: 'Run claude auth login.' }
    const session = start()
    await pass(HOUR)
    expect(session.state.pause).toMatchObject({ kind: 'login', reason: 'Run claude auth login.' })
    expect(progress(session)).toMatchObject({ _tag: 'Waiting' })
    signedIn = true
    await pass(30 * MINUTE)
    expect(world.posts).toHaveLength(1)
  })

  it('tries a failed review three times, then says why it stopped', async () => {
    world.push(1, 'aa', { pushedAt: START - HOUR })
    world.onReview = () => ({ _tag: 'Permanent', message: 'The answer was not valid.' })
    const session = start()
    await pass(2.5 * MINUTE)
    expect(progress(session)).toMatchObject({ _tag: 'Retrying', reason: 'The answer was not valid.', retryAt: START + 3 * MINUTE })
    await pass(5 * HOUR)
    expect(world.reviews).toHaveLength(3)
    expect(progress(session)).toMatchObject({ _tag: 'NotReviewed', reason: 'The answer was not valid.', cause: 'failed' })

    // A new commit gets a new start.
    world.onReview = () => undefined
    world.push(1, 'bb')
    await pass(10 * MINUTE)
    expect(progress(session)).toMatchObject({ _tag: 'Reviewed' })
  })

  it('tries a failed review again after a restart, because the person may have fixed the cause', async () => {
    world.push(1, 'aa', { pushedAt: START - HOUR })
    world.onReview = () => ({ _tag: 'Configuration', message: 'No sandbox.' })
    const first = start()
    await pass(5 * HOUR)
    await first.stop()
    world.onReview = () => undefined
    const session = start()
    await pass(5 * MINUTE)
    expect(progress(session)).toMatchObject({ _tag: 'Reviewed' })
  })

  it('does not repeat a review that the provider refused', async () => {
    world.push(1, 'aa', { pushedAt: START - HOUR })
    world.onReview = () => ({ _tag: 'ContentPolicy', message: 'Claude refused.' })
    const session = start()
    await pass(5 * HOUR)
    expect(world.reviews).toHaveLength(1)
    expect(progress(session)).toMatchObject({ _tag: 'NotReviewed', cause: 'refused' })
  })

  it('pays once for a review that ran out of time, and reads the next commit as usual', async () => {
    world.push(1, 'aa', { pushedAt: START - HOUR })
    world.onReview = () => world.reviews.length <= 1 ? { _tag: 'Transient', message: 'Time ran out after 30 minutes.', outOfTime: true } : undefined
    const session = start()
    await pass(5 * HOUR)
    expect(world.reviews).toHaveLength(1)
    expect(progress(session)).toMatchObject({ _tag: 'NotReviewed', cause: 'failed', reason: 'Time ran out after 30 minutes.' })
    world.push(1, 'bb')
    await pass(HOUR)
    expect(progress(session)).toMatchObject({ _tag: 'Reviewed' })
  })

  it('keeps a finished review when GitHub is down, and pays for it once', async () => {
    let down = true
    world.push(1, 'aa', { pushedAt: START - HOUR })
    world.onPost = () => down ? { _tag: 'Transient', message: 'GitHub did not answer.' } : undefined
    const first = start()
    await pass(10 * MINUTE)
    expect(progress(first)).toMatchObject({ _tag: 'Unposted', reason: 'GitHub did not answer.' })
    await first.stop()

    down = false
    const session = start()
    await pass(2 * HOUR)
    expect(world.reviews).toHaveLength(1)
    expect(world.comments.get(1)).toBe(`review of ${sha('aa')}`)
    expect(progress(session)).toMatchObject({ _tag: 'Reviewed' })
  })

  it('posts a finished review after the pull request closes and opens again', async () => {
    let down = true
    world.push(1, 'aa', { pushedAt: START - HOUR })
    world.onPost = () => down ? { _tag: 'Transient', message: 'GitHub did not answer.' } : undefined
    const session = start()
    await pass(5 * MINUTE)
    const { pulls } = world
    world.pulls = []
    await pass(5 * MINUTE)
    down = false
    world.pulls = pulls
    await pass(2 * MINUTE)
    expect(world.posts).toHaveLength(1)
    expect(world.reviews).toHaveLength(1)
    expect(progress(session)).toMatchObject({ _tag: 'Reviewed', commentUrl: expect.any(String) })
  })

  it('never blames one pull request for a login that locks again and again', async () => {
    // For example a Mac Keychain, which locks after every sleep. The setup check finds it before a review starts.
    const locked = { _tag: 'Authorization', message: 'Your Keychain is locked. Sign in to this Mac.', beforeStart: true } as const
    const session = start()
    for (let round = 1; round <= 5; round++) {
      world.push(1, `a${round}`, { pushedAt: Date.now() - HOUR })
      world.push(2, `b${round}`, { pushedAt: Date.now() - 2 * HOUR })
      const until = Date.now() + 45 * MINUTE
      world.onReview = number => number === 1 && Date.now() < until ? locked : undefined
      await pass(75 * MINUTE)
      expect(progress(session, 1)).toMatchObject({ _tag: 'Reviewed' })
    }
  })

  it('stops at the daily limit, and goes on the next day', async () => {
    for (let number = 1; number <= 5; number++)
      world.push(number, `a${number}`, { pushedAt: START - HOUR })
    const session = start({ dailyLimit: 3 })
    await pass(2 * HOUR)
    expect(world.reviews).toHaveLength(3)
    expect(session.state.today).toEqual({ date: '2026-12-24', started: 3 })
    expect(session.log.filter(line => line === 'DailyLimit')).toHaveLength(1)
    await pass(12 * HOUR)
    expect(world.reviews).toHaveLength(5)
    expect(session.state.today).toEqual({ date: '2026-12-25', started: 2 })
    expect(session.state.finished).toBe(5)
  })

  it('shows why GitHub cannot be read, and starts nothing on old information', async () => {
    world.push(1, 'aa')
    const session = start()
    await pass(30 * SECOND)
    world.offline = true
    await pass(HOUR)
    expect(world.reviews).toEqual([])
    expect(session.state.repositories[0]).toMatchObject({ problem: { reason: 'GitHub did not answer.' } })
    expect(session.log.filter(line => line === 'Repository')).toHaveLength(1)
    world.offline = false
    await pass(5 * MINUTE)
    expect(session.state.repositories[0]!.problem).toBeUndefined()
    expect(world.posts).toHaveLength(1)
  })
})

describe('pulldemon watch: when something else breaks', () => {
  it('stops at once while GitHub hangs, and ends the running review first', async () => {
    world.push(1, 'aa', { pushedAt: START - HOUR })
    world.reviewMs = 10 * MINUTE
    const session = start()
    await pass(30 * SECOND)
    expect(world.reviews).toHaveLength(1)
    hang = true
    await pass(MINUTE)
    await session.stop()
    expect(session.end).toEqual({ _tag: 'Stopped' })
    expect(world.reviews[0]!.end).toBe('cancelled')
  })

  it('is not held back by a clock that was ahead', async () => {
    vi.setSystemTime(START + 10 * HOUR)
    world.push(1, 'aa', { pushedAt: START + 10 * HOUR })
    start()
    await pass(30 * SECOND)
    vi.setSystemTime(START)
    await pass(5 * MINUTE)
    expect(world.posts).toHaveLength(1)
  })

  it('is not held back by a retry or a pause from a clock that was ahead', async () => {
    vi.setSystemTime(START + 10 * HOUR)
    world.push(1, 'aa', { pushedAt: START })
    world.onReview = () => (LIMIT)
    start()
    await pass(3 * MINUTE)
    world.onReview = () => undefined
    vi.setSystemTime(START)
    await pass(HOUR)
    expect(world.posts).toHaveLength(1)
  })

  it('asks GitHub nothing until the time that GitHub gave', async () => {
    const session = start()
    await pass(MINUTE)
    world.pollFailure = { _tag: 'Capacity', message: 'GitHub asked for fewer requests.', retryAt: new Date(START + HOUR).toISOString() }
    await pass(5 * MINUTE)
    const polls = world.polls
    world.pollFailure = undefined
    world.push(1, 'aa')
    await pass(50 * MINUTE)
    expect(world.polls).toBe(polls)
    expect(session.state.repositories[0]!.problem).toEqual({ reason: 'GitHub asked for fewer requests.', retryAt: START + HOUR })
    await pass(10 * MINUTE)
    expect(world.posts).toHaveLength(1)
  })

  it('treats a crash inside the reviewer as a failed review', async () => {
    world.push(1, 'aa', { pushedAt: START - HOUR })
    const session = start()
    world.onReview = () => {
      throw new Error('Boom')
    }
    await pass(2.5 * MINUTE)
    expect(progress(session)).toMatchObject({ _tag: 'Retrying', reason: 'Boom' })
  })

  it('keeps the result when the pull request closes before the comment', async () => {
    world.push(1, 'aa', { pushedAt: START - HOUR })
    world.onPost = () => ({ _tag: 'Permanent', message: 'This pull request is closed.' })
    const session = start()
    await pass(2.5 * MINUTE)
    world.pulls = []
    await pass(5 * MINUTE)
    expect(progress(session)).toMatchObject({ _tag: 'Reviewed', result: { _tag: 'Clear' }, unposted: { body: `review of ${sha('aa')}` } })
    expect(progress(session)).not.toHaveProperty('commentUrl')
  })

  it('stops with an error when it cannot save, because it could pay twice', async () => {
    world.push(1, 'aa', { pushedAt: START - HOUR })
    let full = false
    const failed = runWatch({
      state: createWatchState([REPO], 20, START),
      save: () => {
        if (full)
          throw new Error('No space left on device')
      },
      poll: world.poll,
      steps: world.steps,
      signal: new AbortController().signal,
    })
    const outcome = failed.then(() => 'went on', (error: Error) => error.message)
    await pass(SECOND)
    full = true
    await pass(5 * MINUTE)
    expect(await outcome).toBe('No space left on device')
    expect(world.reviews).toHaveLength(1)
  })
})

describe('pulldemon watch: the trial end', () => {
  it('finishes the running review, then stops for good', async () => {
    const until = START + HOUR
    const session = start({ until })
    await pass(HOUR - 100 * SECOND)
    world.push(1, 'aa', { pushedAt: START })
    world.push(2, 'bb', { pushedAt: START })
    world.reviewMs = 10 * MINUTE
    await pass(HOUR)
    expect(session.end).toEqual({ _tag: 'Ended' })
    expect(world.posts).toHaveLength(1)
  })
})

describe('pulldemon watch: idle cost', () => {
  it('asks GitHub about 60 times in an idle hour', async () => {
    start()
    await pass(HOUR)
    expect(world.polls).toBeGreaterThan(55)
    expect(world.polls).toBeLessThan(66)
  })
})

describe('pulldemon watch: gh event listen wakeups', () => {
  it('cancels a running review immediately when a push event arrives before the next poll', async () => {
    world.push(1, 'aa', { pushedAt: START - HOUR })
    world.reviewMs = 10 * MINUTE
    let emitEvent: ((event: PullRequestEvent) => void) | undefined
    const synced: WatchEventTarget[][] = []
    let closed = false

    const controller = new AbortController()
    const state = createWatchState([REPO], 20, Date.now())
    const ended = runWatch({
      state,
      save: next => writeWatchState(world.path, next),
      poll: world.poll,
      steps: world.steps,
      signal: controller.signal,
      createEventStream: (onEvent) => {
        emitEvent = onEvent
        return {
          sync: targets => synced.push([...targets]),
          close: () => {
            closed = true
          },
        }
      },
    })

    await pass(5 * SECOND)
    expect(world.reviews).toHaveLength(1)
    expect(synced.at(-1)).toEqual([{ repository: REPO, number: 1, url: `https://github.com/${REPO}/pull/1` }])

    // Push arrives 5 seconds into the 60-second poll window; the event stream wakes the loop immediately.
    world.push(1, 'bb')
    emitEvent!({
      type: 'com.github.pull_request.head.changed.v1',
      repository: REPO,
      number: 1,
      url: `https://github.com/${REPO}/pull/1`,
    })
    await pass(1)
    expect(world.reviews[0]!.end).toBe('cancelled')

    controller.abort()
    await pass(0)
    await ended
    expect(closed).toBe(true)
  })

  it('polls only the affected repository on an early event wake', async () => {
    const otherRepo = 'acme/docs'
    const polled: string[] = []
    let emitEvent: ((event: PullRequestEvent) => void) | undefined
    const controller = new AbortController()
    const state = createWatchState([REPO, otherRepo], 20, Date.now())
    const ended = runWatch({
      state,
      save: next => writeWatchState(world.path, next),
      poll: async (repository) => {
        polled.push(repository)
        return repository === REPO ? world.poll(repository) : ok({ _tag: 'Unchanged' })
      },
      steps: world.steps,
      signal: controller.signal,
      createEventStream: (onEvent) => {
        emitEvent = onEvent
        return {
          sync: () => {},
          close: () => {},
        }
      },
    })

    await pass(5 * SECOND)
    expect(polled).toEqual([REPO, otherRepo])
    polled.length = 0

    emitEvent!({
      type: 'com.github.pull_request.state.changed.v1',
      repository: REPO,
      number: 1,
      url: `https://github.com/${REPO}/pull/1`,
    })
    await pass(1)
    expect(polled).toEqual([REPO])

    controller.abort()
    await pass(0)
    await ended
  })

  it('keeps the currently reviewing pull request first in event targets when many PRs are open', async () => {
    for (let number = 1; number <= 12; number++)
      world.push(number, `a${number}`, { pushedAt: START - (20 - number) * MINUTE })
    world.reviewMs = 10 * MINUTE
    const synced: WatchEventTarget[][] = []
    const controller = new AbortController()
    const state = createWatchState([REPO], 20, Date.now())
    const ended = runWatch({
      state,
      save: next => writeWatchState(world.path, next),
      poll: world.poll,
      steps: world.steps,
      signal: controller.signal,
      createEventStream: () => ({
        sync: targets => synced.push([...targets]),
        close: () => {},
      }),
    })

    await pass(5 * SECOND)
    expect(world.reviews).toHaveLength(1)
    expect(synced.at(-1)![0]!.number).toBe(world.reviews[0]!.number)

    controller.abort()
    await pass(0)
    await ended
  })

  it('does not start a review in an unchecked repository after a partial event poll', async () => {
    const otherRepo = 'acme/docs'
    let emitEvent: ((event: PullRequestEvent) => void) | undefined
    const controller = new AbortController()
    const state = createWatchState([REPO, otherRepo], 20, Date.now())
    const docsPull: OpenPullRequest = {
      number: 9,
      title: 'Docs change',
      url: `https://github.com/${otherRepo}/pull/9`,
      draft: false,
      headSha: sha('dd'),
      baseRef: 'main',
      pushedAt: START - 70 * SECOND,
      owner: { _tag: 'Yours' },
    }
    const started: string[] = []
    let delayRepoPoll = false
    const ended = runWatch({
      state,
      save: next => writeWatchState(world.path, next),
      poll: async (repository) => {
        if (repository === REPO && delayRepoPoll)
          await new Promise(resolve => setTimeout(resolve, 2 * SECOND))
        return repository === REPO
          ? ok({ _tag: 'Changed', pullRequests: [] })
          : ok({ _tag: 'Changed', pullRequests: [docsPull] })
      },
      steps: {
        review: async (request) => {
          started.push(request.repository)
          return ok({ result: { _tag: 'Clear' }, headSha: request.headSha, baseSha: sha('base'), body: 'ok' })
        },
        post: async () => ok({}),
      },
      signal: controller.signal,
      createEventStream: (onEvent) => {
        emitEvent = onEvent
        return { sync: () => {}, close: () => {} }
      },
    })

    // First poll discovers docsPull with 20s left in its 90s quiet window.
    // An event for REPO arrives at 19s and REPO's poll finishes at 21s (after docsPull is due),
    // without polling otherRepo.
    await pass(19 * SECOND)
    delayRepoPoll = true
    emitEvent!({
      type: 'com.github.pull_request.head.changed.v1',
      repository: REPO,
      number: 1,
      url: `https://github.com/${REPO}/pull/1`,
    })
    await pass(2 * SECOND)
    expect(started).toEqual([])

    // Once the next full poll checks otherRepo, the review starts cleanly.
    delayRepoPoll = false
    await pass(MINUTE)
    expect(started).toEqual([otherRepo])

    controller.abort()
    await pass(0)
    await ended
  })

  it('still reviews verified pull requests while another pull request has unknown ownership', async () => {
    const started: number[] = []
    let owner2Resolved = false
    const controller = new AbortController()
    const state = createWatchState([REPO], 20, Date.now())
    const ended = runWatch({
      state,
      save: next => writeWatchState(world.path, next),
      poll: async () => ok({
        _tag: 'Changed',
        pullRequests: [
          { number: 1, title: 'Mine', url: `https://github.com/${REPO}/pull/1`, draft: false, headSha: sha('aa'), baseRef: 'main', pushedAt: Date.now() - 2 * MINUTE, owner: { _tag: 'Yours' } },
          { number: 2, title: 'Agent', url: `https://github.com/${REPO}/pull/2`, draft: false, headSha: sha('bb'), baseRef: 'main', pushedAt: Date.now() - 2 * MINUTE, owner: owner2Resolved ? { _tag: 'Yours' } : { _tag: 'Unknown' } },
        ],
      }),
      steps: {
        review: async (request) => {
          started.push(request.number)
          return ok({ result: { _tag: 'Clear' }, headSha: request.headSha, baseSha: sha('base'), body: 'ok' })
        },
        post: async () => ok({ url: 'https://github.com/acme/app/pull/1#issuecomment-1' }),
      },
      signal: controller.signal,
    })

    await pass(SECOND)
    expect(started).toEqual([1])

    owner2Resolved = true
    await pass(MINUTE)
    expect(started).toEqual([1, 2])

    controller.abort()
    await pass(0)
    await ended
  })
})
