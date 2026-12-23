import type { Progress, WatchedPullRequest, WatchState } from './state.ts'
import { QUIET_MS } from './state.ts'

/** Who goes next, and when. The loop follows these rules, and `status` explains them. */

const MINUTE_MS = 60_000
export const RETRY_MS = [MINUTE_MS, 10 * MINUTE_MS]
export const POST_RETRY_MS = [MINUTE_MS, 10 * MINUTE_MS, 60 * MINUTE_MS]
export const LIMIT_WITHOUT_RESET_MS = 30 * MINUTE_MS
/** The check is free, so a person who signs in does not wait long. */
export const LOGIN_RETRY_MS = 5 * MINUTE_MS

/** Asks for the checks of a repository again. It costs a few GitHub calls and no AI run. */
export const RECHECK_MS = [MINUTE_MS, 15 * MINUTE_MS] as const

/** When a pull request may start its next step, or undefined when nothing is left to do. */
export function dueAt({ progress }: WatchedPullRequest): number | undefined {
  if (progress._tag === 'Waiting')
    return progress.pushedAt + QUIET_MS
  if (progress._tag === 'Reviewed')
    return progress.recheckAt
  return progress._tag === 'Retrying' || progress._tag === 'Unposted' ? progress.retryAt : undefined
}

/** Newest push first. A pull request that lost the login goes last, because it may be the cause. */
export function compareTurns(a: WatchedPullRequest, b: WatchedPullRequest): number {
  return Number(a.lostLogin !== undefined) - Number(b.lostLogin !== undefined) || (dueAt(b) ?? 0) - (dueAt(a) ?? 0)
}

/** True when the same commit needs no new decision. `skipReason` says why it must not be reviewed now. */
export function keepsProgress(progress: Progress, skipReason: string | undefined): boolean {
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

/** A clock that was ahead leaves times that never come. Nothing waits longer than its own rule allows. */
export function shortenWaits({ pullRequests, pause }: WatchState, now: number): void {
  for (const { progress } of pullRequests) {
    if (progress._tag === 'Waiting')
      progress.pushedAt = Math.min(progress.pushedAt, now)
    else if (progress._tag === 'Retrying')
      progress.retryAt = Math.min(progress.retryAt, now + RETRY_MS.at(-1)!)
    else if (progress._tag === 'Unposted')
      progress.retryAt = Math.min(progress.retryAt, now + POST_RETRY_MS.at(-1)!)
    else if (progress._tag === 'Reviewed' && progress.recheckAt !== undefined)
      progress.recheckAt = Math.min(progress.recheckAt, now + RECHECK_MS[1])
  }
  // The provider names the end of a plan limit, so that time stays as it is.
  if (pause && pause.kind !== 'limit')
    pause.until = Math.min(pause.until, now + (pause.kind === 'login' ? LOGIN_RETRY_MS : LIMIT_WITHOUT_RESET_MS))
}
