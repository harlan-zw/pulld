import type { EndedAs, Missing, ReviewEnding, Stop } from '../core/ending.ts'
import type { ReviewResult } from '../core/result.ts'
import type { PartialReview, ReviewCapacityReason, ReviewRetry, ReviewVerdict, WorkingStatus } from '../review-format.ts'
import type { ReviewReport } from './review-outputs.ts'
import { MAY_MERGE, notReviewedHeadline } from '../core/render.ts'
import { PARTIAL_ANSWER_REASON } from '../partial-review.ts'
import { describePartialReview, listUnreadParts } from '../review-format.ts'
import { describePlanLimit, formatResetTime } from './plan-limit.ts'

/** What our comment and our own code call each of them. */
const STOPPED: Record<Stop['why'], Pick<WorkingStatus, 'result' | 'state'> & { reason?: Exclude<ReviewCapacityReason, 'provider_capacity'> | 'no_op' }> = {
  'busy': { result: 'waiting', state: 'busy', reason: 'daemon_busy' },
  'offline': { result: 'waiting', state: 'waiting', reason: 'daemon_offline' },
  'paused': { result: 'deferred', state: 'paused', reason: 'deferred' },
  'spent': { result: 'deferred', state: 'spent', reason: 'deferred' },
  'put off': { result: 'deferred', state: 'busy', reason: 'deferred' },
  'waits for limit': { result: 'deferred', state: 'limit', reason: 'deferred' },
  'limit': { result: 'incomplete', state: 'limit' },
  'not needed': { result: 'skipped', state: 'skipped', reason: 'no_op' },
  'unread': { result: 'skipped', state: 'failed', reason: 'no_op' },
  'cancelled': { result: 'error', state: 'failed' },
  'no answer': { result: 'skipped', state: 'failed' },
  'unreachable': { result: 'error', state: 'failed' },
  'failed': { result: 'incomplete', state: 'failed' },
}

/** Why a machine put a review off, as it names the reason itself. */
const PUT_OFF: Record<string, 'paused' | 'spent'> = { paused: 'paused', daily_budget: 'spent' }

function waitForLimit(text: string): Extract<Stop, { why: 'waits for limit' }> {
  return { why: 'waits for limit', retryAt: /\d{4}-\S+Z/.exec(text)?.[0] }
}

export function readPutOff({ reason, summary }: { reason: string, summary: string }): Stop {
  if (reason === 'daily_share')
    return { why: 'spent', isKept: true }
  return reason === 'plan_limit' ? waitForLimit(summary) : { why: PUT_OFF[reason] ?? 'put off' }
}

/** Why no machine takes a review, when all of them are paused. A machine names its plan limit. The pause of a person has no reason. */
export function readPause(reason: string | undefined): { why: 'paused' } | Extract<Stop, { why: 'waits for limit' }> {
  return reason && /\blimit\b/i.test(reason) ? waitForLimit(reason) : { why: 'paused' }
}

/** Why there is no review, as the outputs of the Action name it. */
export function stopReason(stop: Stop) {
  return STOPPED[stop.why].reason
}

function find<Part extends Missing['part']>(missing: readonly Missing[], part: Part) {
  return missing.find((one): one is Extract<Missing, { part: Part }> => one.part === part)
}

/** Set when a later run can finish the review of the same commit. */
export function retryReason(ending: ReviewEnding): ReviewCapacityReason | undefined {
  if (ending.is === 'partly reviewed')
    return find(ending.missing, 'security check')?.reason
  if (ending.is !== 'not reviewed')
    return
  const reason = stopReason(ending.stop)
  return ending.stop.why === 'limit' ? 'provider_capacity' : reason === 'no_op' ? undefined : reason
}

/** The words of our comment when there is no review to show. */
export function describeStop({ stop, check, job, hold }: EndedAs<'not reviewed'>): WorkingStatus {
  const { result, state } = STOPPED[stop.why]
  if (stop.why === 'limit')
    return describePlanLimit({ retryAt: stop.retryAt, hold }).status
  const resets = stop.why === 'waits for limit' ? formatResetTime(stop.retryAt) : stop.why === 'failed' ? stop.resets : undefined
  return {
    result,
    state: stop.why === 'spent' && stop.isKept ? 'kept' : state,
    ...('cause' in stop && stop.cause ? { cause: stop.cause } : {}),
    ...('remedy' in stop && stop.remedy ? { remedy: stop.remedy } : {}),
    ...(resets ? { resets } : {}),
    // The job can hold the merge too, so the text never denies that.
    ...(check === 'red' || job === 'red' ? { blocks: true } : {}),
    ...(hold === 'auto_merge' ? { autoMergeMayBeOn: true } : {}),
  }
}

const CAPACITY_CAUSES: Partial<Record<ReviewCapacityReason, string>> = {
  daemon_offline: 'the machine that runs reviews here is offline',
  daemon_busy: 'the machine that runs reviews here is busy',
  deferred: 'the machine that runs reviews here put it off',
}

/** The facts that our comment needs beside the ending of a partial review. */
interface PartialFacts {
  headSha: string
  omittedFiles: readonly string[]
  /** The earlier review that blocked the merge. This one does not clear it. */
  previousReview?: ReviewResult
  previousBlocked?: string
  retry?: ReviewRetry
}

/** What our comment says about a partial review. Undefined when only the settings are missing, because they have a line of their own. */
export function describeGap(ending: EndedAs<'partly reviewed'>, { headSha, omittedFiles, previousReview, previousBlocked, retry }: PartialFacts): PartialReview | undefined {
  const { missing } = ending
  const unreadParts = missing.flatMap(part => part.part === 'answer' ? [part.why] : [])
  const change = find(missing, 'change')
  const security = find(missing, 'security check')
  if (!change && !security && unreadParts.length === 0)
    return
  const limit = security?.reason === 'provider_capacity' ? describePlanLimit({ retryAt: security.retryAt, hold: ending.hold }) : undefined
  // The rest of the text about a limit says that the merge is free. With another gap, that is not true.
  const isAlone = missing.length === 1
  const cause = limit ? isAlone ? limit.partialReason.replace(/^The security check did not finish\. /, '') : limit.cause : security?.reason && CAPACITY_CAUSES[security.reason]
  const gap = change?.why
    ?? (security && (limit
      ? isAlone ? limit.partialReason : 'The security check did not finish'
      : ['The security check did not finish', cause].filter(Boolean).join(', because ')))
  return {
    reason: [gap, unreadParts.length > 0 ? PARTIAL_ANSWER_REASON : undefined].flatMap(reason => reason?.replace(/[.\s]+$/, '') ?? []).join('. '),
    ...(gap ? { gap } : {}),
    unreadParts,
    ...(ending.check === 'red' ? { failedCommit: headSha } : {}),
    // The reviewer read all of the change, so the text must not say that a part is missing.
    ...(security && !change && omittedFiles.length === 0 ? { security: cause ? { cause: `${cause.charAt(0).toUpperCase()}${cause.slice(1).replace(/\.$/, '')}.` } : {} } : {}),
    omittedFiles,
    ...(previousBlocked ? { previousBlocked } : {}),
    ...(previousReview ? { previousReview } : {}),
    ...(retry ? { retry } : {}),
  }
}

export interface CheckText {
  title: string
  summary: string
}

/** The hidden mark of a check that is red only for an open problem on this pull request. A person can close that problem without a push. */
export function openProblemMark(prNumber: number): string {
  return `pulld:open-problem:pr-${prNumber}`
}
const AUTO_MERGE_CHECK: CheckText = { title: 'Auto-merge may still be on.', summary: 'Could not confirm that auto-merge is off. Turn it off before you merge.' }

/** The check after a person closed or opened a problem. No reviewer ran, so it is never green. */
export function describeFollowedCheck({ check, hold }: ReviewEnding): CheckText {
  if (hold === 'auto_merge')
    return AUTO_MERGE_CHECK
  return check === 'red'
    ? { title: 'Fix the problems of the last review.', summary: 'A closed problem is open again. This check fails while a blocking problem is open.' }
    : { title: 'Please run the review again.', summary: 'A person closed the last problem of this review. Look at the change before you merge it.' }
}

/** GitHub Actions shows this beside a green job. The job has no grey, and a plan limit may not block a merge. */
export function describeWarning(ending: EndedAs<'not reviewed'>): string {
  return `::warning title=Not reviewed::${notReviewedHeadline(describeStop(ending))}`
}

/** Our check says the same as the comment. It also holds the technical detail. */
export function describeStoppedCheck(ending: EndedAs<'not reviewed'>, detail: string, showsEarlier: boolean): CheckText {
  const { stop, hold } = ending
  const status = describeStop(ending)
  return {
    title: showsEarlier && hold === 'earlier_problem' ? 'Fix the problems of the last review.' : notReviewedHeadline(status),
    summary: stop.why === 'limit'
      ? describePlanLimit({ retryAt: stop.retryAt, hold }).summary
      : [detail, hold === 'earlier_problem' && 'The last review found a problem, so the review check fails until a review finishes.', hold === 'auto_merge' && MAY_MERGE].filter(Boolean).join(' '),
  }
}

/** What only the run knows about a complete review. */
interface ReviewedFacts {
  /** The first line of our comment. */
  title: string | undefined
  /** The review names a problem that blocks the merge. */
  namesBlocker: boolean
  /** Why GitHub kept auto-merge on. */
  unsafeMerge: string | undefined
  /** What happens to the problems next. */
  repair: string
  /** Why the check stays red after a person closed each problem. Undefined when it does not. */
  needsReview?: string | undefined
  /** Why the rules ask a person to look. Undefined when they do not ask. */
  risk: string | undefined
}

export function describeReviewedCheck({ check, hold }: ReviewEnding, { title, namesBlocker, unsafeMerge, repair, needsReview, risk }: ReviewedFacts): CheckText {
  if (hold)
    return { ...AUTO_MERGE_CHECK, ...(unsafeMerge ? { summary: unsafeMerge } : {}) }
  // A red check alone stops nothing, so the text says who decides that.
  if (namesBlocker)
    return { title: title ?? 'Fix the problems before you merge.', summary: `This check fails while a blocking problem is open. GitHub stops the merge only when the repository requires this check. ${repair}${needsReview ? ` A closed problem is not enough here, because ${needsReview}. Start a new review then.` : ''}` }
  if (check === 'red')
    return { title: title ?? 'Please check that you want this change.', summary: 'The reviewer does not want this change as it is. It names no problem that you can close, so push a change or start a new review.' }
  if (check === 'grey')
    return { title: title ?? 'Please check the earlier problem.', summary: 'This review found no new blocking problem. It did not check an earlier one that blocks the merge. A person must look, or start a new review.' }
  return { title: title ?? (risk === undefined ? 'No problems found.' : 'Please read this change yourself.'), summary: ['No problem blocks the merge.', risk].filter(Boolean).join(' ') }
}

/** `title` is the first line of our comment, and `again` says how to start another run. */
export function describePartialCheck(ending: EndedAs<'partly reviewed'>, partial: PartialReview | undefined, title: string | undefined, again: string): CheckText {
  const { missing, hold } = ending
  const security = find(missing, 'security check')
  if (security) {
    return {
      title: 'The security check did not finish.',
      summary: security.reason === 'provider_capacity' && missing.length === 1
        ? describePlanLimit({ retryAt: security.retryAt, hold }).summary
        : `${security.why}. ${again} once the dedicated security pass can complete.`,
    }
  }
  const settings = find(missing, 'settings')
  if (settings)
    return { title: 'The review rules of this repository could not be read.', summary: `${settings.why} ${again} once base policy can be verified.` }
  return {
    title: title ?? 'Please read the rest yourself.',
    summary: partial
      ? [`${describePartialReview(partial)}${find(missing, 'change') ? ' Read the files that were left out, or split the pull request.' : ''}`, ...listUnreadParts(partial)].join('\n')
      : '',
  }
}

/** What the outputs of the Action say. They have no word for a partial review, so it counts as incomplete. */
export function reportEnding(ending: ReviewEnding, sha: string, shown?: { verdict?: ReviewVerdict | undefined, blockingCount?: number | undefined }): ReviewReport | undefined {
  switch (ending.is) {
    case 'reviewed':
      return ending.hold || !shown?.verdict || shown.blockingCount === undefined
        ? { status: 'incomplete', sha, reason: 'partial_review' }
        : { status: 'completed', sha, verdict: shown.verdict, blockingCount: shown.blockingCount }
    case 'partly reviewed':
      return { status: 'incomplete', sha, reason: retryReason(ending) ?? 'partial_review' }
    case 'skipped':
      return { status: 'incomplete', sha, reason: ending.because === 'only docs' ? 'only_docs' : 'author_asked' }
    case 'not reviewed':
      return ending.stop.why === 'limit' || ending.stop.why === 'no answer'
        ? { status: 'incomplete', sha, reason: ending.stop.why === 'limit' ? 'provider_capacity' : 'partial_review' }
        : undefined
    case 'reused':
  }
}
