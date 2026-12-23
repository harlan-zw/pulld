import type { ReviewOutcome } from '../core/render.ts'
import type { Result, TaskFailure } from '../types.ts'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { err, isPlainObject, ok } from '../types.ts'

/** How a finished review ended, in the words of its comment. */
export interface ReviewResult { outcome: ReviewOutcome, headline: string }

export interface FinishedReview {
  result: ReviewResult
  headSha: string
  baseSha: string
  /** The comment text. Kept until GitHub has it, so a finished review is never lost. */
  body: string
}

/** Where one pull request stands. Every value answers "was it reviewed, and if not, why?" */
export type Progress
  /** Ready to review once the branch is quiet, and once the plan and the daily limit allow it. */
  = | { _tag: 'Waiting', pushedAt: number }
    | { _tag: 'Reviewing', startedAt: number }
    | { _tag: 'Retrying', reason: string, retryAt: number }
    /** The review is finished, but GitHub does not have the comment yet. */
    | { _tag: 'Unposted', review: FinishedReview, reason: string, retryAt: number, tries: number }
    /** `unposted` holds a review that ended after the pull request closed. It is posted if the pull request opens again. */
    /** `recheckAt` is set while the checks of the repository still run. The comment gets their result then. */
    | { _tag: 'Reviewed', result: ReviewResult, at: number, commentUrl?: string, unposted?: FinishedReview, recheckAt?: number }
    | { _tag: 'NotReviewed', reason: string, at: number, cause: 'failed' | 'interrupted' | 'refused' | 'closed' }
    /** Pulldemon never tried, for example because it is a draft. */
    | { _tag: 'Skipped', reason: string }

export interface WatchedPullRequest {
  repository: string
  number: number
  title: string
  url: string
  headSha: string
  baseRef: string
  /** Reviews started for this commit. It survives a crash, so a review that kills the process cannot repeat forever. */
  attempts: number
  /** The last lost login. `isCause` means that other reviews worked since then, so this commit is the problem. */
  lostLogin?: { at: number, isCause: boolean }
  progress: Progress
}

export interface WatchedRepository {
  name: string
  checkedAt?: number
  /** Why the last check failed. `retryAt` is set when GitHub said when to come back. */
  problem?: { reason: string, retryAt?: number }
  /** Open pull requests that belong to other people. */
  others: number
  /** The first list is read, so every pull request that is new after it is really new. */
  known?: true
}

export interface WatchState {
  version: 1
  repositories: WatchedRepository[]
  pullRequests: WatchedPullRequest[]
  /** No review starts before `until`. */
  pause?: { kind: 'limit' | 'limitWithoutReset' | 'login', reason: string, until: number }
  today: { date: string, started: number }
  /** The last time that a review gave a result, so the login worked then. */
  workedAt?: number
  dailyLimit: number
  /** Reviews that ended with a result, since the first start. */
  finished: number
}

const MAX_CLOSED_RECORDS = 10
export const MAX_ATTEMPTS = 3
/** Agents push many times in a row. One review for the last push saves the person's plan. */
export const QUIET_MS = 90_000

export function localDate(at: number): string {
  const day = new Date(at)
  return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
}

export function createWatchState(repositories: readonly string[], dailyLimit: number, now: number): WatchState {
  return {
    version: 1,
    repositories: repositories.map(name => ({ name, others: 0 })),
    pullRequests: [],
    today: { date: localDate(now), started: 0 },
    dailyLimit,
    finished: 0,
  }
}

/** Continues from the last run. A review that was running when the process died starts again at once. */
export function resumeWatchState(saved: WatchState, repositories: readonly string[], dailyLimit: number, now: number): WatchState {
  const { pause, today } = saved
  return {
    ...createWatchState(repositories, dailyLimit, now),
    repositories: repositories.map(name => ({ name, others: 0, ...(saved.repositories.some(item => item.name === name && item.known) ? { known: true } : {}) })),
    // Only a reset time that the provider gave is worth keeping. The person may have fixed the rest before this start.
    ...(pause?.kind === 'limit' && pause.until > now ? { pause } : {}),
    ...(today.date === localDate(now) ? { today } : {}),
    finished: saved.finished,
    pullRequests: saved.pullRequests
      .filter(pullRequest => repositories.includes(pullRequest.repository))
      .map((pullRequest) => {
        const { progress, attempts } = pullRequest
        if (progress._tag === 'Reviewing') {
          return attempts >= MAX_ATTEMPTS
            ? { ...pullRequest, progress: { _tag: 'NotReviewed', cause: 'interrupted', at: now, reason: `Pulldemon stopped ${attempts} times during this review.` } }
            : { ...pullRequest, progress: { _tag: 'Waiting', pushedAt: now - QUIET_MS } }
        }
        // The person may have fixed the cause, so a restart tries a failed review again.
        if (progress._tag === 'NotReviewed' && progress.cause === 'failed')
          return { ...pullRequest, attempts: 0, progress: { _tag: 'Waiting', pushedAt: now - QUIET_MS } }
        return pullRequest
      }),
  }
}

/** Keeps every open pull request, and only the newest closed ones. */
export function pruneClosed(state: WatchState, isOpen: (pullRequest: WatchedPullRequest) => boolean): void {
  let closed = 0
  state.pullRequests = state.pullRequests.toReversed().filter(entry => isOpen(entry) || ++closed <= MAX_CLOSED_RECORDS).toReversed()
}

const isTime = (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value)
const isText = (value: unknown): boolean => typeof value === 'string'

const PROGRESS_FIELDS: Record<Progress['_tag'], (progress: Record<string, unknown>) => boolean> = {
  Waiting: progress => isTime(progress.pushedAt),
  Reviewing: progress => isTime(progress.startedAt),
  Retrying: progress => isTime(progress.retryAt) && isText(progress.reason),
  Unposted: progress => isTime(progress.retryAt) && isText(progress.reason) && isPlainObject(progress.review) && isText(progress.review.body),
  Reviewed: progress => isTime(progress.at) && isPlainObject(progress.result) && isText(progress.result.headline),
  NotReviewed: progress => isTime(progress.at) && isText(progress.reason),
  Skipped: progress => isText(progress.reason),
}

function isPullRequest(value: unknown): boolean {
  if (!isPlainObject(value) || !isPlainObject(value.progress) || !isTime(value.number) || !isTime(value.attempts))
    return false
  const { progress } = value
  return [value.repository, value.title, value.url, value.headSha, value.baseRef].every(isText)
    && Object.hasOwn(PROGRESS_FIELDS, String(progress._tag))
    && PROGRESS_FIELDS[progress._tag as Progress['_tag']](progress)
}

/** A person or a full disk can leave anything in this file. A bad entry must not stop the watcher later. */
function isWatchState(value: unknown): boolean {
  return isPlainObject(value)
    && value.version === 1
    && Array.isArray(value.repositories) && value.repositories.every(item => isPlainObject(item) && isText(item.name) && isTime(item.others))
    && Array.isArray(value.pullRequests) && value.pullRequests.every(isPullRequest)
    && isPlainObject(value.today) && isText(value.today.date) && isTime(value.today.started)
    && isTime(value.finished) && isTime(value.dailyLimit)
    && (value.pause === undefined || (isPlainObject(value.pause) && isTime(value.pause.until) && isText(value.pause.reason)))
}

export function readWatchState(path: string): Result<WatchState | undefined, TaskFailure> {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? ok(undefined)
      : err({ _tag: 'Configuration', message: `Can't read ${path}. Check who owns the file.` })
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (isWatchState(parsed))
      return ok(parsed as WatchState)
  }
  catch {
    // Damaged text gets the same answer as an unknown shape.
  }
  return err({ _tag: 'Permanent', message: `${path} is damaged.` })
}

/** Replaces the file in one step, so a crash leaves the old state or the new one. */
export function writeWatchState(path: string, state: WatchState): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const next = `${path}.${process.pid}.tmp`
  writeFileSync(next, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  chmodSync(next, 0o600)
  renameSync(next, path)
}
