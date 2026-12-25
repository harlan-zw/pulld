import type { ActionRunResult } from '../action.ts'
import type { ReviewCapacityReason, ReviewVerdict } from '../review-format.ts'
import type { Result } from '../types.ts'
import { REVIEW_CAPACITY_REASONS } from '../review-format.ts'

const retryableReasons: readonly string[] = [...REVIEW_CAPACITY_REASONS, 'unverified']

export type ReviewReport
  = | { status: 'reused', sha: string, reason: 'same_head' | 'ignored_changes' | 'same_change' }
    | { status: 'completed', sha: string, verdict: ReviewVerdict, blockingCount: number }
    | { status: 'incomplete', sha: string, reason: 'author_asked' | 'only_docs' | 'closed' | 'head_changed' | 'base_changed' | 'unverified' | 'partial_review' | ReviewCapacityReason }

export function reviewOutputs(result: Result<ActionRunResult>) {
  const value = result._tag === 'Ok' ? result.value : undefined
  const report = value?.review
  const valid = report && /^[a-f0-9]{40}$/i.test(report.sha)
  const completed = valid && report.status === 'completed' && value.status === 'succeeded' ? report : undefined
  const reason = completed
    ? ''
    : report
      ? valid && report.status !== 'completed' ? report.reason : 'unverified'
      : value?.neutralReason ?? (value?.status === 'succeeded' ? 'no_review' : value?.status ?? 'error')

  return {
    'review-status': completed ? 'completed' : valid && report.status === 'reused' ? 'reused' : value?.neutralReason || reason === 'no_review' ? 'skipped' : 'incomplete',
    'reviewed-sha': valid ? report.sha : '',
    'review-verdict': completed?.verdict ?? '',
    'blocking-count': completed ? String(completed.blockingCount) : '',
    'review-reason': reason,
    'review-retryable': String(retryableReasons.includes(reason)),
  }
}
