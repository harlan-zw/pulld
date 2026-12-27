import type { ReviewResult, StoredProblem } from './core/result.ts'
import type { TrustedStateAuthorOptions } from './publisher/types.ts'
import type { ReviewVerdict } from './review-format.ts'
import { blocksMerge, isFinished } from './core/result.ts'
import { githubId, githubObject } from './github-auth.ts'
import { isReviewAuthor } from './publisher/types.ts'
import { extractReviewedBaseRef, extractReviewedBaseSha, extractReviewedSha, formatOverviewMarker, readFinishedReview, readReviewResult } from './review-format.ts'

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
  complete: boolean
  /** Use the configured publisher. An empty object selects GitHub Actions. */
  trust: TrustedStateAuthorOptions
}

interface Blocker {
  commentId: number
  verdict: 'blocked' | 'dismiss'
  problems: readonly StoredProblem[]
}

export type PullRequestReview
  = | { status: 'unverified', reason: string }
    | { status: 'missing' }
    | { status: 'completed', verdict: ReviewVerdict, commentId: number, problems: readonly StoredProblem[], revision: ReviewRevision }
    | { status: 'stale' | 'incomplete' | 'waiting' | 'reviewing' | 'skipped', commentId: number, previousBlocker?: Blocker }

interface Overview {
  body: string
  id?: unknown
  updated_at?: unknown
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
    const matches = (!revision.headSha || head === revision.headSha)
      && (!revision.baseRef || extractReviewedBaseRef(body) === revision.baseRef)
      && (!revision.baseSha || extractReviewedBaseSha(body) === revision.baseSha)
    const current = Boolean(revision.headSha && matches && result && isFinished(result) && !result.partial)
    const time = typeof comment.updated_at === 'string' ? Date.parse(comment.updated_at) : 0
    return { comment, result, current, head, finished: readFinishedReview(body), time: Number.isFinite(time) ? time : 0 }
  }).sort((a, b) => b.time - a.time || Number(b.comment.id ?? 0) - Number(a.comment.id ?? 0))

  const current = candidates.filter(item => item.current)
  const conflict = new Set(current.map(item => item.result?.result)).size > 1
  const verified = current.find(item => blocksMerge(item.result)) ?? current[0]
  // Progress comments can carry the last reviewed SHA and findings. Only a
  // completed review of another commit can safely be ignored as stale.
  const attempt = candidates.find(item => !item.head || !item.result || !isFinished(item.result) || item.result.partial)
  const selected = verified && attempt && attempt.time > verified.time ? attempt : verified ?? candidates[0]
  const previous = selected?.finished && (!selected.finished.partial || blocksMerge(selected.finished))
    ? selected
    : verified ?? candidates.find(item => item.finished && (!item.finished.partial || blocksMerge(item.finished)))
  const blocker = blocksMerge(previous?.finished) ? previous?.comment : undefined
  const history = blocker && (!selected?.finished || selected.finished.partial) ? blocker : selected?.comment
  return { selected: selected?.comment, current: selected?.current, conflict, blocker, history }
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

function priorBlocker(comment: { id: number, body: string } | undefined): Blocker | undefined {
  const review = comment && readFinishedReview(comment.body)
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
  if (!result || !isFinished(result) || result.partial || (result.lostBlockers && !blocksMerge(result)))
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
  const { selected, conflict, blocker } = selectOverview(reviewComments(comments, prNumber, trust), revision)
  if (conflict)
    return { status: 'unverified', reason: 'Reviews disagree about this revision.' }
  if (!selected)
    return { status: 'missing' }
  const { id: commentId, body } = selected
  const result = readReviewResult(body)
  const previousBlocker = priorBlocker(blocker)
  const prior = previousBlocker ? { previousBlocker } : {}
  const verdict = revisionVerdict(body, revision)
  if (verdict === 'stale')
    return { status: 'stale', commentId, ...prior }
  if (verdict !== 'incomplete')
    return { status: 'completed', verdict: verdict.result, commentId, problems: verdict.problems, revision }
  return { status: unfinishedState(result), commentId, ...prior }
}
