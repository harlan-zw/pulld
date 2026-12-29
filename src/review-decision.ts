import type { ReviewResult, StoredProblem } from './core/result.ts'
import type { TrustedStateAuthorOptions } from './publisher/types.ts'
import type { ReviewCapacityReason, ReviewVerdict } from './review-format.ts'
import { openProblemMark } from './action/show-ending.ts'
import { blocksMerge, hasFailedPartial, hasRequestWithoutFinding, isFinished, readResultMarker } from './core/result.ts'
import { githubId, githubObject } from './github-auth.ts'
import { isReviewAuthor } from './publisher/types.ts'
import { extractReviewedBaseRef, extractReviewedBaseSha, extractReviewedSha, formatOverviewMarker, readFinishedReview, readReviewResult, reviewRetryForRevision } from './review-format.ts'

export interface ReviewRevision {
  headSha: string
  baseSha: string
  baseRef: string
}

export type ReviewTarget = { [K in keyof ReviewRevision]?: string | undefined }

export interface PullRequestReviewInput extends ReviewRevision {
  prNumber: number
  /** REST issue comments for this pull request, across all pages. */
  comments: readonly unknown[]
  /** The latest GitHub review check, for the outcome of a repair on a blocked review. */
  checkRun?: unknown
  complete: boolean
  /** Use the configured publisher. An empty object selects GitHub Actions. */
  trust: TrustedStateAuthorOptions
}

interface Blocker {
  commentId: number
  verdict: 'blocked' | 'dismiss'
  problems: readonly StoredProblem[]
}

const outcomes = ['disabled', 'skipped', 'failed', 'no_push', 'pushed'] as const
export type RepairOutcome = typeof outcomes[number]
export type ReviewDelayReason = ReviewCapacityReason | NonNullable<ReviewResult['deferredReason']>

export type PullRequestReview
  = | { status: 'unverified', reason: string }
    | { status: 'missing' }
    | { status: 'completed', verdict: ReviewVerdict, commentId: number, problems: readonly StoredProblem[], revision: ReviewRevision, repair?: RepairOutcome }
    | { status: 'stale' | 'incomplete' | 'waiting' | 'reviewing' | 'skipped', commentId: number, previousBlocker?: Blocker, capacityReason?: ReviewDelayReason }

export function repairMarker(revision: ReviewRevision, prNumber: number, commentId: number, outcome: RepairOutcome, untilClosed: boolean) {
  const mark = untilClosed ? openProblemMark(prNumber) : `pulld:review:pr-${prNumber}`
  return `${mark}:repair:v1:${commentId}:${revision.baseSha}:${encodeURIComponent(revision.baseRef)}:${outcome}`
}

function repairEvidence(id: unknown, prNumber: number) {
  if (typeof id !== 'string')
    return
  const [mark, data, ...rest] = id.split(':repair:v1:')
  const untilClosed = mark === openProblemMark(prNumber)
  if (!data || rest.length || (!untilClosed && mark !== `pulld:review:pr-${prNumber}`))
    return
  const [comment, base, branch, status, ...extra] = data.split(':')
  const outcome = outcomes.find(value => value === status)
  if (!outcome || extra.length || !branch || !/^[1-9]\d*$/.test(comment ?? '') || !/^[a-f\d]{40}$/i.test(base ?? ''))
    return
  return { untilClosed, comment, base, branch, outcome }
}

/** Only an open problem can release a check when a person closes it. */
export function followsOpenProblem(id: unknown, prNumber: number) {
  return id === openProblemMark(prNumber) || repairEvidence(id, prNumber)?.untilClosed === true
}

/** Only the publisher's completed check can describe the repair. Never infer one from a round counter. */
function readRepair(input: PullRequestReviewInput, commentId: number, updatedAt: unknown) {
  const run = githubObject(input.checkRun)
  if (!run || run.name !== 'pulld / review' || run.head_sha !== input.headSha
    || run.status !== 'completed' || run.conclusion !== 'failure'
    || !githubId(input.trust.appId) || githubObject(run.app)?.id !== input.trust.appId) {
    return
  }
  if (typeof updatedAt !== 'string' || typeof run.completed_at !== 'string'
    || !(Date.parse(updatedAt) <= Date.parse(run.completed_at))) {
    return
  }
  const evidence = repairEvidence(run.external_id, input.prNumber)
  if (evidence?.comment === String(commentId) && evidence.base === input.baseSha && evidence.branch === encodeURIComponent(input.baseRef))
    return evidence.outcome
}

interface Overview {
  body: string
  id?: unknown
  updated_at?: unknown
}

/**
 * Read the newest observation of each problem first. Only use the previous
 * results carried by retries to fill gaps in the actual reviews.
 */
function combineHistory(primary: ReviewResult, reviews: ReviewResult[], raised: StoredProblem[]): ReviewResult {
  if (reviews.length < 2 && !raised.length)
    return primary
  const problems = new Map<string, StoredProblem>()
  const lost = reviews.reduce((max, review) => Math.max(max, review.lostBlockers ?? 0), 0)
  for (const problem of [...raised, ...reviews.flatMap(review => review.problems)]) {
    if (!problems.has(problem.id))
      problems.set(problem.id, problem)
  }
  return {
    ...primary,
    problems: [...problems.values()],
    ...(reviews.some(hasRequestWithoutFinding) ? { requestWithoutFinding: true } : {}),
    ...(lost ? { lostBlockers: lost } : {}),
  }
}

/**
 * Select only among comments the caller already trusts. A progress update can
 * describe the latest attempt without replacing the last verified finding.
 */
export function selectOverview<T extends Overview>(comments: readonly T[], revision: ReviewTarget) {
  const candidates = comments.map((comment) => {
    const { body } = comment
    const head = extractReviewedSha(body)
    const result = readReviewResult(body)
    const baseRef = extractReviewedBaseRef(body)
    const baseSha = extractReviewedBaseSha(body)
    const full = Boolean(head && result && isFinished(result) && !result.partial)
    const current = full && head === revision.headSha
      && (!revision.baseRef || baseRef === revision.baseRef)
      && (!revision.baseSha || baseSha === revision.baseSha)
    const time = typeof comment.updated_at === 'string' ? Date.parse(comment.updated_at) : 0
    return { comment, result, current, full, head, baseRef, baseSha, finished: readFinishedReview(body), time: Number.isFinite(time) ? time : 0 }
  }).sort((a, b) => b.time - a.time || Number(b.comment.id ?? 0) - Number(a.comment.id ?? 0))

  const current = candidates.filter(item => item.current)
  const conflict = new Set(current.map(item => item.result?.result)).size > 1
  const verified = current.find(item => blocksMerge(item.result))
    ?? current.find(item => readResultMarker(item.comment.body))
    ?? current[0]
  // GitHub timestamps have second precision. A retry can retain the last
  // reviewed SHA, but only another completed review can clear a blocker.
  const completed = verified ?? candidates.find(item => item.full)
  const completedIndex = completed ? candidates.indexOf(completed) : -1
  const attempts = candidates.filter((item, index) => {
    if (item.full)
      return false
    if (!completed)
      return true
    if (item.time || completed.time)
      return item.time >= completed.time
    // With no timestamps, a lower comment ID can still carry a blocker.
    return index < completedIndex || blocksMerge(item.finished)
  })
  const selected = attempts[0] ?? completed
  // Partial reviews identify a failed check by commit, without certifying the revision.
  const failedPartial = attempts.some(item => hasFailedPartial(item.result, revision.headSha)
    && (!item.baseRef || !revision.baseRef || item.baseRef === revision.baseRef))
  // A push invalidates readiness but leaves the last revision’s open problems.
  const prior = !verified && completed
    ? candidates.filter(item => item.full && item.head === completed.head
      && item.baseSha === completed.baseSha && item.baseRef === completed.baseRef)
    : current
  const evidence = [...prior, ...attempts]
  const blockers = evidence.filter(item => blocksMerge(item.finished))
  const blocking = blockers.find(item => item.finished?.result === 'dismiss') ?? blockers[0]
  const blocker = blocking?.comment
  const history = blocker ?? selected?.comment
  // A partial review can raise a problem again, but it cannot verify a fix.
  // An edit in the same second does not prove which review came last.
  const raised = attempts.flatMap(item => item.result?.partial && (!completed || item.time > completed.time)
    ? item.result.problems.filter(problem => problem.state === 'open')
    : [])
  const remembered = evidence.flatMap(item =>
    item.finished && (item.full || item.result?.partial || item === selected || blocksMerge(item.finished)) ? [item.finished] : [])
  const primary = blocking?.finished ?? selected?.finished ?? completed?.finished
  const combined = primary && combineHistory(primary, remembered, raised)
  // The failed check and the blocker can come from different comments.
  const previous = combined && failedPartial && revision.headSha ? { ...combined, failedCommit: revision.headSha } : combined
  return { selected: selected?.comment, current: selected?.current, conflict, failedPartial, blocker, history, previous }
}

export function reviewComments(comments: readonly unknown[], number: number, trust: TrustedStateAuthorOptions) {
  const marker = formatOverviewMarker(number)
  return comments.flatMap((item) => {
    const raw = githubObject(item)
    if (!raw || !githubId(raw.id) || typeof raw.body !== 'string' || !raw.body.trimStart().startsWith(marker) || !isReviewAuthor(raw, trust))
      return []
    return [{ id: raw.id, body: raw.body, updated_at: raw.updated_at, raw }]
  })
}

function priorBlocker(comment: { id: number } | undefined, review: ReviewResult | undefined): Blocker | undefined {
  if (comment && review && (review.result === 'blocked' || review.result === 'dismiss'))
    return { commentId: comment.id, verdict: review.result, problems: review.problems }
}

function unfinishedState(review: ReviewResult | undefined) {
  switch (review?.result) {
    case 'waiting':
    case 'reviewing':
    case 'skipped':
      return review.result
    default:
      return 'incomplete'
  }
}

/** A partial review can never certify a revision, even with a commit marker. */
export function revisionVerdict(body: string, revision: ReviewRevision) {
  const result = readReviewResult(body)
  const head = extractReviewedSha(body)
  const base = extractReviewedBaseSha(body)
  const branch = extractReviewedBaseRef(body)
  if (!head || !base || !branch || !revision.headSha || !revision.baseSha || !revision.baseRef)
    return 'incomplete'
  if (head !== revision.headSha || base !== revision.baseSha || branch !== revision.baseRef)
    return 'stale'
  if (!result || !isFinished(result) || result.partial)
    return 'incomplete'
  if (result.lostBlockers && !blocksMerge(result))
    return 'incomplete'
  return result
}

/** Read an existing GitHub review without starting a job. This grants no merge authority. */
export function resolvePullRequestReview(input: PullRequestReviewInput): PullRequestReview {
  const { headSha, baseSha, baseRef, prNumber, comments, trust } = input
  if (!input.complete || !Number.isSafeInteger(prNumber) || prNumber < 1 || !baseRef?.trim()
    || ![headSha, baseSha].every(sha => /^[a-f\d]{40}$/i.test(sha))) {
    return { status: 'unverified', reason: 'The revision or comment history is incomplete.' }
  }
  const revision = { headSha, baseSha, baseRef }
  const { selected, conflict, blocker, previous } = selectOverview(reviewComments(comments, prNumber, trust), revision)
  if (conflict)
    return { status: 'unverified', reason: 'Reviews disagree about this revision.' }
  if (!selected)
    return { status: 'missing' }
  const { id: commentId, body } = selected
  const result = readReviewResult(body)
  const previousBlocker = priorBlocker(blocker, previous)
  const prior = previousBlocker ? { previousBlocker } : {}
  const verdict = revisionVerdict(body, revision)
  if (verdict === 'stale')
    return { status: 'stale', commentId, ...prior }
  // The new package contract requires stored evidence for a positive decision.
  // Existing status replies can still describe older comments by their wording.
  if (verdict !== 'incomplete' && !blocksMerge(verdict) && !readResultMarker(body))
    return { status: 'incomplete', commentId, ...prior }
  if (verdict !== 'incomplete') {
    const repair = verdict.result === 'blocked' ? readRepair(input, commentId, selected.updated_at) : undefined
    return { status: 'completed', verdict: verdict.result, commentId, problems: previous?.problems ?? verdict.problems, revision, ...(repair ? { repair } : {}) }
  }
  const retry = reviewRetryForRevision(body, revision)
  const capacityReason = retry?.reason === 'deferred' ? result?.deferredReason ?? retry.reason : retry?.reason
  return { status: unfinishedState(result), commentId, ...prior, ...(capacityReason ? { capacityReason } : {}) }
}
