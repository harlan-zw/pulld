import type { Result, TaskFailure } from '../types.ts'
import type { OpenPullRequest, PollSnapshot } from './github.ts'
import type { FinishedReview, Progress, WatchedPullRequest, WatchedRepository, WatchState } from './state.ts'
import { err } from '../types.ts'
import { localDate, MAX_ATTEMPTS, pruneClosed } from './state.ts'

export interface ReviewRequest {
  repository: string
  number: number
  url: string
  headSha: string
  baseRef: string
  /** Aborts when a new commit makes this review useless. */
  signal: AbortSignal
}

/** The two steps that this loop does not own. A failed post never repeats the review. */
export interface WatchSteps {
  review: (request: ReviewRequest) => Promise<Result<FinishedReview, TaskFailure>>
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
}

const MINUTE_MS = 60_000
export const POLL_MS = MINUTE_MS
/** Agents push many times in a row. One review for the last push saves the person's plan. */
export const QUIET_MS = 90_000
const RETRY_MS = [MINUTE_MS, 10 * MINUTE_MS]
const LIMIT_WITHOUT_RESET_MS = 30 * MINUTE_MS
const LOGIN_RETRY_MS = 15 * MINUTE_MS
/** A plan opens a little after its reset time. */
const RESET_MARGIN_MS = MINUTE_MS
const POST_RETRY_MS = [MINUTE_MS, 10 * MINUTE_MS, 60 * MINUTE_MS]
const SLOW_DOWN_MS = 5 * MINUTE_MS
const ASLEEP_MS = 5 * MINUTE_MS

const keyOf = (pullRequest: { repository: string, number: number }): string => `${pullRequest.repository}#${pullRequest.number}`

const toFailure = (error: unknown): Result<never, TaskFailure> => err({ _tag: 'Permanent', message: error instanceof Error ? error.message : String(error) })

/** True when the same commit needs no new decision. `skipReason` says why it must not be reviewed now. */
function keepsProgress(progress: Progress, skipReason: string | undefined): boolean {
  switch (progress._tag) {
    case 'Skipped':
      return progress.reason === skipReason
    case 'Waiting':
    case 'Retrying':
      return skipReason === undefined
    case 'NotReviewed':
      return progress.cause !== 'closed'
    case 'Reviewing':
    case 'Unposted':
    case 'Reviewed':
      return true
  }
}

/**
 * Watches the listed repositories and reviews the person's own pull requests, one at a time.
 * Every change goes through `move`, so the state file and the log always agree.
 */
export async function runWatch({ state, save, poll, steps, until, signal, onEvent }: RunWatchOptions): Promise<WatchEnd> {
  const open = new Set<string>()
  let running: { key: string, controller: AbortController, done: Promise<void> } | undefined
  /** Set when GitHub asks for fewer requests. It covers every repository. */
  let slowDown: { reason: string, retryAt: number } | undefined
  let limitShownOn: string | undefined
  let firstCheck = true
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

  /** When this pull request may start its next step, or undefined when nothing is left to do. */
  const dueAt = ({ progress }: WatchedPullRequest): number | undefined => {
    if (progress._tag === 'Waiting')
      return progress.pushedAt + QUIET_MS
    return progress._tag === 'Retrying' || progress._tag === 'Unposted' ? progress.retryAt : undefined
  }

  const pause = (next: NonNullable<WatchState['pause']>): void => {
    state.pause = next
    save(state)
    onEvent?.({ _tag: 'Paused' })
  }

  const applySnapshot = (repository: WatchedRepository, found: OpenPullRequest[], now: number): void => {
    const yours = found.filter(item => item.owner._tag !== 'SomeoneElse')
    repository.others = found.length - yours.length
    const seen = new Set(yours.map(item => keyOf({ repository: repository.name, number: item.number })))

    for (const item of yours) {
      const key = keyOf({ repository: repository.name, number: item.number })
      open.add(key)
      const skipReason = item.owner._tag === 'Excluded' ? item.owner.reason : item.draft ? 'It is a draft. Mark it ready to get a review.' : undefined
      const known = state.pullRequests.find(entry => keyOf(entry) === key)
      if (known?.headSha === item.headSha && known.baseRef === item.baseRef && keepsProgress(known.progress, skipReason)) {
        known.title = item.title
        continue
      }
      if (running?.key === key)
        running.controller.abort()
      const entry = known ?? { repository: repository.name, number: item.number } as WatchedPullRequest
      Object.assign(entry, { title: item.title, url: item.url, headSha: item.headSha, baseRef: item.baseRef, attempts: 0 })
      if (!known)
        state.pullRequests.push(entry)
      move(entry, skipReason === undefined ? { _tag: 'Waiting', pushedAt: Math.min(item.pushedAt, now) } : { _tag: 'Skipped', reason: skipReason })
    }

    for (const entry of state.pullRequests.filter(item => item.repository === repository.name && !seen.has(keyOf(item)))) {
      open.delete(keyOf(entry))
      if (entry.progress._tag === 'Reviewed' || entry.progress._tag === 'NotReviewed')
        continue
      if (running?.key === keyOf(entry))
        running.controller.abort()
      // The review is finished and paid for, so its result stays visible without a comment.
      move(entry, entry.progress._tag === 'Unposted'
        ? { _tag: 'Reviewed', result: entry.progress.review.result, at: now }
        : { _tag: 'NotReviewed', cause: 'closed', at: now, reason: 'It closed before the review finished.' })
    }
    pruneClosed(state, entry => entry.repository !== repository.name || open.has(keyOf(entry)))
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
    const answer = await poll(repository.name)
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

  const handleReviewFailure = (entry: WatchedPullRequest, failure: TaskFailure): void => {
    const now = Date.now()
    if (failure._tag === 'Capacity' || failure._tag === 'Authorization') {
      // Nothing is wrong with this pull request, so it keeps its attempts and its place for today.
      requeue(entry, now)
      state.today.started = Math.max(0, state.today.started - 1)
      const resetsAt = Date.parse(failure.retryAt ?? '')
      if (failure._tag === 'Authorization')
        pause({ kind: 'login', reason: failure.message, until: now + LOGIN_RETRY_MS })
      else if (resetsAt > now)
        pause({ kind: 'limit', reason: failure.message, until: resetsAt + RESET_MARGIN_MS })
      else
        pause({ kind: 'limitWithoutReset', reason: failure.message, until: now + LIMIT_WITHOUT_RESET_MS })
      return
    }
    if (failure._tag === 'ContentPolicy' || entry.attempts >= MAX_ATTEMPTS)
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

  const startNext = (now: number): void => {
    if (running)
      return
    if (state.pause && state.pause.until <= now)
      delete state.pause
    if (state.today.date !== localDate(now))
      state.today = { date: localDate(now), started: 0 }
    const readable = new Set(state.repositories.filter(item => item.problem === undefined).map(item => item.name))
    const due = state.pullRequests
      .filter(entry => open.has(keyOf(entry)) && readable.has(entry.repository) && (dueAt(entry) ?? Infinity) <= now)
      .sort((a, b) => dueAt(b)! - dueAt(a)!)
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

  signal.addEventListener('abort', () => wake(), { once: true })
  try {
    while (!signal.aborted) {
      if (broken)
        throw broken.error
      // Ask GitHub before every start. A review must never begin on a commit that is already old.
      for (const repository of state.repositories)
        await check(repository)
      if (signal.aborted)
        break
      if (firstCheck)
        onEvent?.({ _tag: 'FirstCheck', open: open.size })
      firstCheck = false
      const checked = Date.now()
      startNext(checked)
      if (!running && until !== undefined && checked >= until) {
        state.endedAt = checked
        save(state)
        return { _tag: 'Ended' }
      }
      save(state)
      const nextDue = state.pullRequests.map(dueAt).filter(due => due !== undefined && due > checked) as number[]
      const pauseMs = Math.min(POLL_MS, ...nextDue.map(due => due - checked))
      await rest(pauseMs)
      const sleptMs = Date.now() - checked - pauseMs
      if (sleptMs > ASLEEP_MS)
        onEvent?.({ _tag: 'Woke', sleptMs })
    }
  }
  finally {
    running?.controller.abort()
    await running?.done
  }
  save(state)
  return { _tag: 'Stopped' }
}
