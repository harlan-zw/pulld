import type { Result, TaskFailure } from '../types.ts'
import type { PullRequestEvent, WatchEventStream, WatchEventTarget } from './events.ts'
import type { OpenPullRequest, PollSnapshot } from './github.ts'
import type { FinishedReview, Progress, WatchedPullRequest, WatchedRepository, WatchState } from './state.ts'
import { err } from '../types.ts'
import { localDate, MAX_ATTEMPTS, pruneClosed, QUIET_MS } from './state.ts'
import { compareTurns, dueAt, keepsProgress, LIMIT_WITHOUT_RESET_MS, LOGIN_RETRY_MS, POST_RETRY_MS, RETRY_MS, shortenWaits } from './turns.ts'

export interface ReviewRequest {
  repository: string
  number: number
  url: string
  headSha: string
  baseRef: string
  /** Aborts when a new commit makes this review useless. */
  signal: AbortSignal
}

export type ReviewFailure = TaskFailure & {
  /** This machine was not ready, so no review started. That is never the fault of one pull request. */
  beforeStart?: true
}

/** The two steps that this loop does not own. A failed post never repeats the review. */
export interface WatchSteps {
  review: (request: ReviewRequest) => Promise<Result<FinishedReview, ReviewFailure>>
  post: (request: ReviewRequest, review: FinishedReview) => Promise<Result<{ url?: string }, TaskFailure>>
}

export type WatchEvent
  = | { _tag: 'PullRequest', pullRequest: WatchedPullRequest }
    | { _tag: 'Repository', repository: WatchedRepository }
    | { _tag: 'Paused' }
    /** Every review for today is used, and one more is waiting. */
    | { _tag: 'DailyLimit' }
    /** The first look at GitHub is done, so a quiet screen is not a broken one. */
    | { _tag: 'FirstCheck', open: number }
    | { _tag: 'Woke', sleptMs: number }

export type WatchEnd = { _tag: 'Stopped' } | { _tag: 'Ended' }

export interface RunWatchOptions {
  /** This loop owns and changes it. */
  state: WatchState
  save: (state: WatchState) => void
  poll: (repository: string) => Promise<Result<PollSnapshot, TaskFailure>>
  steps: WatchSteps
  /** The trial end. No review starts after it. */
  until?: number
  signal: AbortSignal
  onEvent?: (event: WatchEvent) => void
  /** Optional `gh event listen` stream that wakes the loop immediately when a watched pull request changes. */
  createEventStream?: (onEvent: (event: PullRequestEvent) => void) => WatchEventStream
}

const MINUTE_MS = 60_000
export const POLL_MS = MINUTE_MS
/** A plan opens a little after its reset time. */
const RESET_MARGIN_MS = MINUTE_MS
const SLOW_DOWN_MS = 5 * MINUTE_MS
const ASLEEP_MS = 5 * MINUTE_MS
/** The first start finds every open pull request. Reviews of forgotten ones would use up the plan. */
const OLD_DAYS = 7
const OLD_REASON = `Its last push is more than ${OLD_DAYS} days old. Push a commit to get a review.`

const keyOf = (pullRequest: { repository: string, number: number }): string => `${pullRequest.repository}#${pullRequest.number}`

const toFailure = (error: unknown): Result<never, TaskFailure> => err({ _tag: 'Permanent', message: error instanceof Error ? error.message : String(error) })

/**
 * Watches the listed repositories and reviews the person's own pull requests, one at a time.
 * Every change goes through `move`, so the state file and the log always agree.
 */
export async function runWatch({ state, save, poll, steps, until, signal, onEvent, createEventStream }: RunWatchOptions): Promise<WatchEnd> {
  const open = new Set<string>()
  const dirtyRepositories = new Set<string>()
  let running: { key: string, controller: AbortController, done: Promise<void> } | undefined
  /** Set when GitHub asks for fewer requests. It covers every repository. */
  let slowDown: { reason: string, retryAt: number } | undefined
  let limitShownOn: string | undefined
  let firstCheck = true
  let nextFullPollAt = 0
  let broken: { error: unknown } | undefined
  let wake = (): void => {}

  const move = (pullRequest: WatchedPullRequest, progress: Progress): void => {
    pullRequest.progress = progress
    save(state)
    onEvent?.({ _tag: 'PullRequest', pullRequest })
  }

  /** Puts an entry back in line. It sends no event, because nothing new happened to the pull request. */
  const requeue = (entry: WatchedPullRequest, now: number): void => {
    entry.attempts--
    entry.progress = { _tag: 'Waiting', pushedAt: now - QUIET_MS }
    save(state)
  }

  const pause = (next: NonNullable<WatchState['pause']>): void => {
    state.pause = next
    save(state)
    onEvent?.({ _tag: 'Paused' })
  }

  const applySnapshot = (repository: WatchedRepository, found: OpenPullRequest[], now: number): void => {
    const yours = found.filter(item => item.owner._tag === 'Yours' || item.owner._tag === 'Excluded')
    const unknown = new Set(found.filter(item => item.owner._tag === 'Unknown').map(item => keyOf({ repository: repository.name, number: item.number })))
    repository.others = found.filter(item => item.owner._tag === 'SomeoneElse').length
    const seen = new Set(yours.map(item => keyOf({ repository: repository.name, number: item.number })))

    for (const item of yours) {
      const key = keyOf({ repository: repository.name, number: item.number })
      open.add(key)
      const known = state.pullRequests.find(entry => keyOf(entry) === key)
      const sameCommit = known?.headSha === item.headSha && known.baseRef === item.baseRef
      const isOld = known ? sameCommit && known.progress._tag === 'Skipped' && known.progress.reason === OLD_REASON : !repository.known && now - item.pushedAt > OLD_DAYS * 24 * 60 * MINUTE_MS
      const skipReason = item.owner._tag === 'Excluded' ? item.owner.reason : item.draft ? 'It is a draft. Mark it ready to get a review.' : isOld ? OLD_REASON : undefined
      if (sameCommit && keepsProgress(known.progress, skipReason)) {
        known.title = item.title
        if (known.progress._tag === 'Reviewed' && known.progress.unposted)
          move(known, { _tag: 'Unposted', review: known.progress.unposted, reason: 'It just opened again.', retryAt: now, tries: 0 })
        continue
      }
      if (running?.key === key)
        running.controller.abort()
      const entry = known ?? { repository: repository.name, number: item.number } as WatchedPullRequest
      Object.assign(entry, { title: item.title, url: item.url, headSha: item.headSha, baseRef: item.baseRef, attempts: 0 })
      if (entry.lostLogin)
        entry.lostLogin.isCause = false
      if (!known)
        state.pullRequests.push(entry)
      move(entry, skipReason === undefined ? { _tag: 'Waiting', pushedAt: Math.min(item.pushedAt, now) } : { _tag: 'Skipped', reason: skipReason })
    }

    repository.known = true

    for (const entry of state.pullRequests.filter(item => item.repository === repository.name && !seen.has(keyOf(item)) && !unknown.has(keyOf(item)))) {
      open.delete(keyOf(entry))
      if (entry.progress._tag === 'Reviewed' || entry.progress._tag === 'NotReviewed')
        continue
      if (running?.key === keyOf(entry))
        running.controller.abort()
      // The review is finished and paid for, so its result stays visible without a comment.
      move(entry, entry.progress._tag === 'Unposted'
        ? { _tag: 'Reviewed', result: entry.progress.review.result, at: now, unposted: entry.progress.review }
        : { _tag: 'NotReviewed', cause: 'closed', at: now, reason: 'It closed before the review finished.' })
    }
    pruneClosed(state, entry => entry.repository !== repository.name || open.has(keyOf(entry)) || unknown.has(keyOf(entry)))
  }

  const setProblem = (repository: WatchedRepository, problem: WatchedRepository['problem']): void => {
    const changed = repository.problem?.reason !== problem?.reason
    if (problem)
      repository.problem = problem
    else
      delete repository.problem
    if (changed)
      onEvent?.({ _tag: 'Repository', repository })
  }

  const check = async (repository: WatchedRepository): Promise<void> => {
    if (slowDown && slowDown.retryAt > Date.now())
      return setProblem(repository, slowDown)
    slowDown = undefined
    const answer = await Promise.race([poll(repository.name), stopped])
    if (!answer)
      return
    const now = Date.now()
    if (answer._tag === 'Err') {
      const { _tag, message, retryAt } = answer.error
      if (_tag === 'Capacity')
        slowDown = { reason: message, retryAt: Math.max(Date.parse(retryAt ?? '') || 0, now + SLOW_DOWN_MS) }
      return setProblem(repository, slowDown ?? { reason: message })
    }
    repository.checkedAt = now
    setProblem(repository, undefined)
    if (answer.value._tag === 'Changed')
      applySnapshot(repository, answer.value.pullRequests, now)
  }

  /** Puts an entry back in line after a stop that is not its fault. It keeps its attempts and its place for today. */
  const stopAll = (entry: WatchedPullRequest, now: number, next: NonNullable<WatchState['pause']>): void => {
    requeue(entry, now)
    state.today.started = Math.max(0, state.today.started - 1)
    pause(next)
  }

  const handleReviewFailure = (entry: WatchedPullRequest, failure: ReviewFailure): void => {
    const now = Date.now()
    const { message: reason } = failure
    const resetsAt = Date.parse(failure.retryAt ?? '')
    if (failure._tag === 'Capacity' && resetsAt > now)
      return stopAll(entry, now, { kind: 'limit', reason, until: resetsAt + RESET_MARGIN_MS })
    if (failure._tag === 'Capacity' && failure.limitConfirmed)
      return stopAll(entry, now, { kind: 'limitWithoutReset', reason, until: now + LIMIT_WITHOUT_RESET_MS })
    if (failure.beforeStart)
      return stopAll(entry, now, { kind: 'login', reason, until: now + LOGIN_RETRY_MS })
    if (failure._tag === 'Authorization') {
      const { at = now, isCause = false } = entry.lostLogin ?? {}
      entry.lostLogin = { at: now, isCause: isCause || (state.workedAt ?? 0) > at }
      if (!entry.lostLogin.isCause)
        return stopAll(entry, now, { kind: 'login', reason, until: now + LOGIN_RETRY_MS })
    }
    if (failure._tag === 'ContentPolicy' || failure.outOfTime || entry.attempts >= MAX_ATTEMPTS)
      move(entry, { _tag: 'NotReviewed', cause: failure._tag === 'ContentPolicy' ? 'refused' : 'failed', at: now, reason: failure.message })
    else
      move(entry, { _tag: 'Retrying', reason: failure.message, retryAt: now + RETRY_MS[entry.attempts - 1]! })
  }

  const run = async (entry: WatchedPullRequest, request: ReviewRequest): Promise<void> => {
    let tries = 0
    let review: FinishedReview
    if (entry.progress._tag === 'Unposted') {
      ({ review, tries } = entry.progress)
    }
    else {
      entry.attempts++
      state.today.started++
      move(entry, { _tag: 'Reviewing', startedAt: Date.now() })
      const answer = await steps.review(request).catch(toFailure)
      if (request.signal.aborted) {
        // A new commit or a closed pull request already moved this entry on. A stop did not.
        if (entry.headSha === request.headSha && entry.progress._tag === 'Reviewing')
          requeue(entry, Date.now())
        return
      }
      if (answer._tag === 'Err')
        return handleReviewFailure(entry, answer.error)
      review = answer.value
      state.finished++
      state.workedAt = Date.now()
      delete entry.lostLogin
      // A push can land between the last check and the start. The review then covers that newer commit.
      entry.headSha = review.headSha
      // Save it before the post, so a crash or an outage cannot lose a finished review.
      entry.progress = { _tag: 'Unposted', review, reason: 'The comment is on its way.', retryAt: Date.now(), tries }
      save(state)
    }
    const posted = await steps.post(request, review).catch(toFailure)
    if (entry.headSha !== review.headSha || entry.progress._tag !== 'Unposted')
      return
    if (posted._tag === 'Ok')
      return move(entry, { _tag: 'Reviewed', result: review.result, at: Date.now(), ...(posted.value.url ? { commentUrl: posted.value.url } : {}) })
    const retryAt = Math.max(Date.now() + POST_RETRY_MS[Math.min(tries, POST_RETRY_MS.length - 1)]!, Date.parse(posted.error.retryAt ?? '') || 0)
    move(entry, { _tag: 'Unposted', review, reason: posted.error.message, retryAt, tries: tries + 1 })
  }

  const startNext = (now: number, checkedRepositories?: ReadonlySet<string>): void => {
    if (running)
      return
    if (state.pause && state.pause.until <= now)
      delete state.pause
    if (state.today.date !== localDate(now))
      state.today = { date: localDate(now), started: 0 }
    const readable = new Set(state.repositories.filter(item => item.problem === undefined && (!checkedRepositories || checkedRepositories.has(item.name))).map(item => item.name))
    const due = state.pullRequests
      .filter(entry => open.has(keyOf(entry)) && readable.has(entry.repository) && (dueAt(entry) ?? Infinity) <= now)
      .sort(compareTurns)
    let next = due.find(entry => entry.progress._tag === 'Unposted')
    if (!next && !state.pause && !(until !== undefined && now >= until)) {
      if (state.today.started < state.dailyLimit) {
        next = due[0]
      }
      else if (due.length > 0 && limitShownOn !== state.today.date) {
        limitShownOn = state.today.date
        onEvent?.({ _tag: 'DailyLimit' })
      }
    }
    if (!next)
      return
    const controller = new AbortController()
    const { repository, number, url, headSha, baseRef } = next
    const done = run(next, { repository, number, url, headSha, baseRef, signal: controller.signal })
      .catch((error: unknown) => {
        // Only a failed save gets here. Going on without a record could pay for the same review forever.
        broken = { error }
      })
      .finally(() => {
        running = undefined
        wake()
      })
    running = { key: keyOf(next), controller, done }
  }

  const rest = async (ms: number): Promise<void> => {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms)
      wake = () => {
        clearTimeout(timer)
        resolve()
      }
      if (signal.aborted)
        wake()
    })
    wake = () => {}
  }

  const eventStream = createEventStream?.((event) => {
    if (signal.aborted)
      return
    if (state.repositories.some(repository => repository.name === event.repository)) {
      dirtyRepositories.add(event.repository)
      wake()
    }
  })

  const syncEventTargets = (): void => {
    if (!eventStream)
      return
    const targets: WatchEventTarget[] = state.pullRequests
      .filter(entry => open.has(keyOf(entry)))
      .toSorted((a, b) => Number(b.progress._tag === 'Reviewing') - Number(a.progress._tag === 'Reviewing') || compareTurns(a, b))
      .map(({ repository, number, url }) => ({ repository, number, url }))
    eventStream.sync(targets)
  }

  const stopped = new Promise<undefined>((resolve) => {
    signal.addEventListener('abort', () => {
      // The AI run costs money, so it ends first. Nothing here waits for GitHub.
      eventStream?.close()
      running?.controller.abort()
      wake()
      resolve(undefined)
    }, { once: true })
  })
  try {
    while (!signal.aborted) {
      if (broken)
        throw broken.error
      // Ask GitHub before every start. A review must never begin on a commit that is already old.
      const loopStarted = Date.now()
      const fullPoll = firstCheck || dirtyRepositories.size === 0 || loopStarted >= nextFullPollAt
      const repositoriesToCheck = fullPoll
        ? state.repositories
        : state.repositories.filter(repository => dirtyRepositories.has(repository.name))
      if (fullPoll)
        dirtyRepositories.clear()
      else
        repositoriesToCheck.forEach(repository => dirtyRepositories.delete(repository.name))
      for (const repository of repositoriesToCheck) {
        if (!signal.aborted)
          await check(repository)
      }
      if (signal.aborted)
        break
      if (firstCheck)
        onEvent?.({ _tag: 'FirstCheck', open: open.size })
      firstCheck = false
      const checked = Date.now()
      nextFullPollAt = fullPoll ? checked + POLL_MS : Math.min(nextFullPollAt, checked + POLL_MS)
      shortenWaits(state, checked)
      startNext(checked, fullPoll ? undefined : new Set(repositoriesToCheck.map(repository => repository.name)))
      syncEventTargets()
      save(state)
      if (!running && until !== undefined && checked >= until)
        return { _tag: 'Ended' }
      if (dirtyRepositories.size > 0)
        continue
      const nextDue = [...state.pullRequests.map(dueAt), state.pause?.until].filter(due => due !== undefined && due > checked) as number[]
      const pollWaitMs = Math.max(0, nextFullPollAt - checked)
      const pauseMs = Math.min(POLL_MS, pollWaitMs, ...nextDue.map(due => due - checked))
      await rest(pauseMs)
      const sleptMs = Date.now() - checked - pauseMs
      if (sleptMs > ASLEEP_MS)
        onEvent?.({ _tag: 'Woke', sleptMs })
    }
  }
  finally {
    eventStream?.close()
    running?.controller.abort()
    await running?.done
  }
  save(state)
  return { _tag: 'Stopped' }
}
