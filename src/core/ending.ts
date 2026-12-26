import type { ReviewCapacityReason, ReviewVerdict } from '../review-format.ts'

/** Why a check is red, although the reviewer did not ask for that. */
export type Hold
  /** A problem of an earlier review is still open. */
  = | 'earlier_problem'
    /** The last review of the same commit was only partial. */
    | 'partial_review'
    | 'unread_history'
    /** The provider did not say that this is a limit. */
    | 'unconfirmed'
    | 'unread_policy'
    /** The settings require a finished review. */
    | 'policy'
    /** GitHub can merge this commit without a person. */
    | 'auto_merge'

/** Who can still merge this pull request without another look, after we turned off what we turned on ourselves. */
export type AutoMergeOwner = 'nobody' | 'a person' | 'another bot' | 'we' | 'unknown'

/** One thing that is missing from a review that a person can still read. `why` is a sentence for the reader, or the cause for the log. */
export type Missing
  /** The reviewer did not get the whole change. We know that before it starts. */
  = | { part: 'change', why: string }
    /** Nobody could read what this repository asks for. We know that before the reviewer starts, too. */
    | { part: 'settings', why: string }
    /** We could not read all of what the reviewer wrote. */
    | { part: 'answer', why: string }
    /** The separate security check. `reason` is set when no machine could do it. */
    | { part: 'security check', why: string, reason?: ReviewCapacityReason | undefined, isConfirmed?: boolean | undefined, retryAt?: string | undefined }
    /** Nobody could confirm that this is the newest commit. */
    | { part: 'commit', why: string }
    /** GitHub did not take our comment. The logs and our check show the review. */
    | { part: 'comment', why: string }

/** Why nobody reviewed the change. `cause` and `remedy` are sentences for the reader. */
export type Stop
  /** No machine takes it now. A later run can review it. */
  = | { why: 'busy' | 'offline' | 'paused' | 'spent' | 'put off' }
    /** The provider stopped this run. */
    | { why: 'limit', isConfirmed: boolean, retryAt?: string | undefined }
    /** The machine waits for the end of a limit that it met before. */
    | { why: 'waits for limit', retryAt?: string | undefined }
    /** The pull request is closed, or it has a newer commit. */
    | { why: 'not needed', cause: string }
    /** GitHub did not show the pull request again. */
    | { why: 'unread', cause: string }
    | { why: 'cancelled' }
    /** This job did not have to give a review, and it gave none. */
    | { why: 'no answer', cause: string }
    /** We could not reach a reviewer. `isRetried`: a second try failed too. */
    | { why: 'unreachable', cause: string, isRetried?: boolean | undefined }
    | { why: 'failed', cause?: string | undefined, remedy?: string | undefined, resets?: string | undefined }

/** What the reviewer did. An answer that a person can read wins over everything else that happened to the run. */
export type ReviewerFacts
  = | {
    reviewer: 'answered'
    missing: readonly Missing[]
    /** The result that our comment shows. */
    verdict?: ReviewVerdict | undefined
    asksForChanges?: boolean | undefined
    /** Something beside the named problems holds the merge, so only a new review can end a red check. */
    needsReview?: boolean | undefined
    /** The review was silent about a blocker of an earlier one. */
    leavesBlocker?: boolean | undefined
    /** A person closed a problem, or nothing proves that all of a large change was read. Then nobody may merge it alone. */
    needsPerson?: boolean | undefined
    /** A smaller problem is open. The review is ready, but a person should see it before the change merges. */
    hasSmallerProblem?: boolean | undefined
  }
  | { reviewer: 'gave no answer', stop: Stop }
  | { reviewer: 'was not asked', because: 'the author asked' | 'only docs' }
  /** The earlier review still holds. `needsPerson` is as above. */
  | { reviewer: 'was not needed', needsPerson?: boolean | undefined }

/** What the pull request brings into every ending. */
export interface PullRequestFacts {
  /** An earlier review found a problem that blocks the merge, and nobody cleared it. */
  openBlocker: boolean
  /** Our own check is on GitHub. Without a GitHub App there is none, and the job is all that GitHub shows. */
  hasCheck: boolean
  autoMerge: AutoMergeOwner
  /** After a plan limit, each of these holds the merge. */
  atLimit?: { isPartial: boolean, isHistoryUnread: boolean, isPolicyUnread: boolean, requiresReview: boolean } | undefined
}

type Label = 'pulld:blocked' | 'pulld:needs-review'

/** Set when the check is red only for a problem that a person can close. */
interface Closable { untilClosed?: true }

/** Without a label, the pull request keeps none. */
interface Unfinished extends Closable { check: 'grey' | 'red', job: 'green' | 'red', label?: Label, hold?: Hold }

/**
 * How one run of a review ended. A run has one ending, and the comment, the check, the label, auto-merge, the job and the
 * outputs all follow it. Only a review of everything can be green, and only that one can merge.
 */
export type ReviewEnding
  /** Without a label, the comment and the checks on the commit decide it. */
  = | { is: 'reviewed', check: 'green' | 'grey' | 'red', job: 'green' | 'red', label?: Label, hold?: 'auto_merge', mayMerge: boolean, /** Green, and still not alone. */ waitsForPerson?: true } & Closable
    | Unfinished & { is: 'partly reviewed', missing: readonly [Missing, ...Missing[]], label: Label, mayMerge: false }
    | Unfinished & { is: 'not reviewed', stop: Stop, mayMerge: false }
    /** Somebody decided that this change needs no review. */
    | Unfinished & { is: 'skipped', because: 'the author asked' | 'only docs', mayMerge: false }
    /** The auto-merge that the earlier review started can stay on. */
    | Unfinished & { is: 'reused', mayMerge: boolean }

export type EndedAs<Name extends ReviewEnding['is']> = Extract<ReviewEnding, { is: Name }>

/**
 * The pull request still needs a review after these, and nobody chose that, so something on GitHub must say it.
 * A pause and a daily budget are the choice of the owner. As with a plan limit, only the comment and a warning say it.
 */
const OWES_REVIEW: ReadonlySet<Stop['why']> = new Set(['busy', 'offline', 'put off', 'unread', 'cancelled'])

function isBlocking(verdict: ReviewVerdict | undefined): boolean {
  return verdict === 'blocked' || verdict === 'dismiss'
}

/** No clear answer counts as yes. */
export function canMergeAlone(autoMerge: AutoMergeOwner): boolean {
  return autoMerge !== 'nobody' && autoMerge !== 'a person'
}

/** A plan limit says nothing about the change, so it holds the merge only for one of these reasons. A person sees the first one. */
function holdAtLimit({ openBlocker, autoMerge, atLimit }: PullRequestFacts, isConfirmed: boolean): Hold | undefined {
  const reasons: [Hold, boolean | undefined][] = [
    ['earlier_problem', openBlocker],
    ['partial_review', atLimit?.isPartial],
    ['unread_history', atLimit?.isHistoryUnread],
    ['unconfirmed', !isConfirmed],
    ['unread_policy', atLimit?.isPolicyUnread],
    ['policy', atLimit?.requiresReview],
    ['auto_merge', canMergeAlone(autoMerge)],
  ]
  return reasons.find(([, applies]) => applies)?.[0]
}

/** Red when something holds the merge. An open blocker always keeps its label. */
function unfinished(hold: Hold | undefined, openBlocker: boolean): Unfinished {
  return {
    check: hold ? 'red' : 'grey',
    job: hold ? 'red' : 'green',
    ...(openBlocker ? { label: 'pulld:blocked' } : {}),
    ...(hold ? { hold } : {}),
  }
}

function endAnswered({ missing: [first, ...rest], verdict, ...review }: Extract<ReviewerFacts, { reviewer: 'answered' }>, pull: PullRequestFacts): ReviewEnding {
  const label = pull.openBlocker || isBlocking(verdict) ? 'pulld:blocked' : 'pulld:needs-review'
  if (first) {
    const missing = [first, ...rest] as const
    const limits = missing.filter(part => part.part === 'security check' && part.reason === 'provider_capacity')
    const isOnlyLimit = limits.length === missing.length
    const hold = isOnlyLimit ? holdAtLimit(pull, limits.every(part => part.part === 'security check' && part.isConfirmed === true)) : undefined
    const color = isOnlyLimit && !hold ? {} : { check: 'red', job: 'red' } as const
    return { is: 'partly reviewed', missing, ...unfinished(hold, pull.openBlocker), ...color, label, mayMerge: false }
  }
  // Another bot can have its own reasons to merge a reviewed change. What we turned on ourselves must end.
  const isUnsafe = pull.autoMerge === 'we' || (review.needsPerson === true && canMergeAlone(pull.autoMerge))
  // The finding decides, and not the word that the reviewer chose for its answer.
  const isRed = isUnsafe || review.asksForChanges === true || isBlocking(verdict)
  return {
    is: 'reviewed',
    // This review read all of the newest commit. Only an older daemon says nothing about an earlier blocker, and that must
    // not hold a change that somebody repaired.
    check: isRed ? 'red' : review.leavesBlocker ? 'grey' : 'green',
    job: isRed ? 'red' : 'green',
    ...(isUnsafe ? { label, hold: 'auto_merge' } : {}),
    mayMerge: verdict === 'ready' && !isRed && !review.leavesBlocker,
    ...(review.hasSmallerProblem ? { waitsForPerson: true } : {}),
  }
}

function endStopped(stop: Stop, pull: PullRequestFacts): ReviewEnding {
  const { openBlocker } = pull
  const hold = stop.why === 'limit'
    ? holdAtLimit(pull, stop.isConfirmed)
    : openBlocker ? 'earlier_problem' : pull.autoMerge === 'we' ? 'auto_merge' : undefined
  const shown = unfinished(hold, openBlocker)
  return {
    is: 'not reviewed',
    stop,
    ...shown,
    ...(stop.why === 'failed' || (stop.why === 'unreachable' && stop.isRetried) ? { check: 'red' } : {}),
    // GitHub Actions has no grey job. Without a check beside it, only a red one says that nobody reviewed the change.
    ...(stop.why === 'failed' || stop.why === 'unreachable' || (OWES_REVIEW.has(stop.why) && !pull.hasCheck) ? { job: 'red' } : {}),
    ...(hold === 'partial_review' ? { label: 'pulld:needs-review' } : {}),
    mayMerge: false,
  }
}

/** Our own auto-merge may start, or stay on. */
export function allowsAutoMerge(ending: ReviewEnding): boolean {
  return ending.mayMerge && !(ending.is === 'reviewed' && ending.waitsForPerson)
}

function decide(facts: ReviewerFacts, pull: PullRequestFacts): ReviewEnding {
  const { openBlocker } = pull
  const earlier = openBlocker ? 'earlier_problem' : undefined
  switch (facts.reviewer) {
    case 'answered':
      return endAnswered(facts, pull)
    case 'gave no answer':
      return endStopped(facts.stop, pull)
    case 'was not asked':
      return { is: 'skipped', because: facts.because, ...unfinished(earlier ?? (canMergeAlone(pull.autoMerge) ? 'auto_merge' : undefined), openBlocker), mayMerge: false }
    case 'was not needed':
      return { is: 'reused', ...unfinished(earlier ?? (facts.needsPerson && canMergeAlone(pull.autoMerge) ? 'auto_merge' : undefined), openBlocker), mayMerge: !openBlocker && !facts.needsPerson }
  }
}

/** The only place that decides how a review ends. */
export function endReview(facts: ReviewerFacts, pull: PullRequestFacts): ReviewEnding {
  const ending = decide(facts, pull)
  if (ending.check !== 'red' || (facts.reviewer === 'answered' && facts.needsReview))
    return ending
  // `dismiss` is about the whole change, so it stays after a person closed each problem.
  const closed = facts.reviewer === 'answered' ? { ...facts, asksForChanges: false, verdict: facts.verdict === 'blocked' ? 'review' as const : facts.verdict } : facts
  return decide(closed, { ...pull, openBlocker: false }).check === 'red' ? ending : { ...ending, untilClosed: true }
}
