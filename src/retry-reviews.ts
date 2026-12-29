import type { DaemonControlStatus } from './daemon.ts'
import type { FleetDigestOptions, FleetDigestResult } from './fleet.ts'
import type { ServiceExecFn } from './service.ts'
import type { Result, TaskFailure } from './types.ts'
import { parseFleetReposList, runFleetDigest } from './fleet.ts'
import { canWait, keptStarts } from './review-order.ts'
import { isPlainObject, ok } from './types.ts'

/** A review can start a second job for its security check. */
const JOBS_PER_REVIEW = 2
/** A review that failed this often needs a person. GitHub counts the attempts, so no file here has to. */
const MAX_ATTEMPTS = 5

export type RetryStatus = 'started' | 'would_start' | 'waiting' | 'skipped' | 'failed'

export interface RetryEntry {
  repo: string
  prNumber: number
  status: RetryStatus
  reason: string
  runUrl?: string
}

export interface ReviewRetriesResult {
  ok: boolean
  entries: RetryEntry[]
  /** What the scan could not read. A pull request can be missing from `entries` because of it. */
  warnings: string[]
}

export interface RunReviewRetriesOptions extends Pick<FleetDigestOptions, 'token' | 'actorLogin' | 'appId' | 'githubApiUrl' | 'fetch' | 'signal'> {
  repos: string | readonly string[] | undefined
  /** What the daemon of this machine says about itself. */
  daemon: DaemonControlStatus
  exec: ServiceExecFn
  dryRun?: boolean
}

/** How many reviews this machine can start now, or why it can start none. */
function readRoom(daemon: DaemonControlStatus): { reviews: number, /** Of those, how many may go to a review that can wait. */ thatCanWait: number, reason: string } {
  const none = (reason: string) => ({ reviews: 0, thatCanWait: 0, reason })
  const lane = daemon.lanes.review
  if (!daemon.connected || daemon.draining)
    return none('The daemon of this machine is not connected.')
  if (!daemon.allowedLanes.includes('review'))
    return none('This machine does no reviews.')
  if (lane.paused)
    return none('Reviews are paused on this machine.')
  if (!daemon.drivers.some(driver => driver.ready && driver.reviews !== false && !driver.cooldownRemainingSec))
    return none('No AI program on this machine is ready for a review.')
  if (lane.maxJobsPerDay !== null && lane.maxJobsPerDay - lane.todayCount < JOBS_PER_REVIEW)
    return none('The reviews for today are used up.')
  const max = lane.maxJobsPerDay
  const room = (kept: number) => Math.max(0, Math.min(max === null ? Infinity : Math.floor((max - kept - lane.todayCount) / JOBS_PER_REVIEW), lane.maxConcurrency - lane.active, daemon.maxConcurrency - daemon.activeJobs))
  return { reviews: room(0), thatCanWait: room(max === null ? 0 : keptStarts(max)), reason: 'This machine is busy. The next retry can start it.' }
}

function readRunId(repo: string, runUrl: string | undefined): string | undefined {
  const [, name, id] = /^https:\/\/[^/]+\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)$/.exec(runUrl ?? '') ?? []
  return name?.toLowerCase() === repo.toLowerCase() ? id : undefined
}

async function startAgain(exec: ServiceExecFn, retry: FleetDigestResult['retryablePrs'][number], isDryRun: boolean): Promise<Pick<RetryEntry, 'status' | 'reason'>> {
  const gh = async (args: string[]) => Promise.resolve().then(() => exec('gh', args)).catch((error: unknown) => ({ exitCode: 1, stdout: '', stderr: error instanceof Error ? error.message : String(error) }))
  const failed = (answer: { stdout: string, stderr: string }) => ({ status: 'failed' as const, reason: `GitHub said: ${(answer.stderr || answer.stdout).trim().split('\n')[0]?.slice(0, 200) || 'no reason given'}` })
  const id = readRunId(retry.repo, retry.runUrl)
  if (!id)
    return { status: 'skipped', reason: 'The comment names no GitHub Actions run. Ask for a review on the pull request.' }

  const seen = await gh(['run', 'view', id, '--repo', retry.repo, '--json', 'status,attempt'])
  if (seen.exitCode !== 0)
    return failed(seen)
  const run: unknown = await Promise.resolve(seen.stdout).then(JSON.parse).catch(() => undefined)
  if (!isPlainObject(run) || typeof run.attempt !== 'number')
    return failed({ stdout: '', stderr: 'its answer about the run is not readable' })
  if (run.status !== 'completed')
    return { status: 'skipped', reason: 'Its run is still going.' }
  if (run.attempt >= MAX_ATTEMPTS)
    return { status: 'skipped', reason: `Its run was tried ${run.attempt} times. Look at the run.` }
  if (isDryRun)
    return { status: 'would_start', reason: 'This machine has room.' }
  const started = await gh(['run', 'rerun', id, '--repo', retry.repo])
  return started.exitCode === 0 ? { status: 'started', reason: 'This machine has room again.' } : failed(started)
}

/** Starts the reviews that nobody did because no machine had room. GitHub Actions runs them, so no code runs here. */
export async function runReviewRetries({ repos, daemon, exec, dryRun: isDryRun = false, ...github }: RunReviewRetriesOptions): Promise<Result<ReviewRetriesResult, TaskFailure>> {
  const digest = await runFleetDigest({ ...github, repos: parseFleetReposList(repos), dryRun: true })
  if (digest._tag === 'Err')
    return digest
  const room = readRoom(daemon)
  const entries: RetryEntry[] = []
  let started = 0
  // A second start of a run counts as a person who asks, so the part that the daemon keeps must hold here too.
  for (const retry of digest.value.retryablePrs.toSorted((a, b) => b.priority - a.priority)) {
    const { status, reason } = started >= room.reviews
      ? { status: 'waiting' as const, reason: room.reason }
      : canWait(retry.priority) && started >= room.thatCanWait
        ? { status: 'waiting' as const, reason: 'The last reviews of today are kept for changes with fewer reviews.' }
        : await startAgain(exec, retry, isDryRun)
    if (status === 'started' || status === 'would_start')
      started++
    entries.push({ repo: retry.repo, prNumber: retry.prNumber, status, reason, ...(retry.runUrl ? { runUrl: retry.runUrl } : {}) })
  }
  return ok({ ok: entries.every(entry => entry.status !== 'failed'), entries, warnings: digest.value.warnings })
}

const STATUS_WORDS: Record<RetryStatus, string> = {
  started: 'started again',
  would_start: 'would start again',
  waiting: 'waits',
  skipped: 'left alone',
  failed: 'did not start',
}

export function formatReviewRetries({ entries, warnings }: ReviewRetriesResult): string {
  return [
    ...(entries.length === 0 ? ['No review waits for a machine.'] : entries.map(({ repo, prNumber, status, reason }) => `${repo}#${prNumber} ${STATUS_WORDS[status]}. ${reason}`)),
    ...warnings.map(warning => `Warning: ${warning}`),
  ].join('\n').concat('\n')
}
