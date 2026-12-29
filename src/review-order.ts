import type { ReviewResult } from './core/result.ts'
import type { MergeRiskFloorResult } from './presets/merge-risk.ts'

/** A change with more new and deleted lines is large. Tests, lockfiles and ignored files do not count. */
const LARGE_CHANGE_LINES = 300
/** After this many finished reviews, the next one of the same pull request can wait. */
const REVIEWS_WITHOUT_WAIT = 2

/** How many reviews of this pull request finished. An older release stored only how many small ones followed the last full one. */
export function countReviews(last: ReviewResult | undefined): number {
  return last ? last.reviews ?? (last.full?.since ?? 0) + 1 : 0
}

export interface ReviewOrderFacts {
  /** A person started this review. A push did not. */
  isAsked: boolean
  /** The check is red until a review finishes, so this review never waits. */
  hasOpenBlocker: boolean
  /** The finished reviews of this pull request. */
  reviews: number
  /** Undefined when GitHub did not list the changed files. */
  floor: Pick<MergeRiskFloorResult, 'hasProtectedPaths' | 'hasSensitivePaths' | 'prodLines'> | undefined
}

/**
 * The place of a review in the queue. The highest number goes first, and a review below 0 can wait for the next day.
 * It uses only facts. The author writes the title and the description, so they never count.
 */
export function orderReview({ isAsked, hasOpenBlocker, reviews, floor }: ReviewOrderFacts): number {
  // The security check of a review that already ran has 15 too.
  if (isAsked)
    return 15
  if (hasOpenBlocker)
    return 14
  if (reviews >= REVIEWS_WITHOUT_WAIT)
    return -1
  if (floor?.hasProtectedPaths || floor?.hasSensitivePaths)
    return 13
  return floor && floor.prodLines > LARGE_CHANGE_LINES ? 12 : 11
}

/** An older Action sends 0 or more for a review, so its reviews never wait. */
export function canWait(priority: number | undefined): boolean {
  return priority !== undefined && priority < 0
}

/** The part of a daily limit that is closed for a review that can wait. */
export function keptStarts(maxJobsPerDay: number): number {
  return Math.floor(maxJobsPerDay / 2)
}
