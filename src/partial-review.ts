import type { SafeOutputProposal } from './protocol.ts'

type Review = Pick<Extract<SafeOutputProposal, { type: 'post_review' }>, 'event' | 'findings'>

/**
 * A review is partial when the agent answered, but we could not read all of it.
 * The daemon marks it in a form that every released relay and Action carries: one extra finding, and the event
 * REQUEST_CHANGES. An Action that does not know the mark then fails its check, also when a person dismisses the finding.
 * A reader calls `takePartialMark`, so the notice is never shown as a problem in the code.
 */
const NOTICE = 'Part of this review could not be read'
// The mark takes the place of the event, so the title keeps what the reviewer asked for.
const NOTICE_WITH_VETO = 'Part of this review could not be read, and the reviewer asks for changes'

export function isPartialReview(findings: Review['findings']): boolean {
  return findings?.some(({ summary }) => summary === NOTICE || summary === NOTICE_WITH_VETO) === true
}

export function markPartialReview<T extends Review>(review: T, reason: string): T {
  const summary = review.event === 'REQUEST_CHANGES' ? NOTICE_WITH_VETO : NOTICE
  const notice = { summary, proof: reason, fix: 'Run the review again.', severity: 'high', confidence: 60 } as const
  return { ...review, event: 'REQUEST_CHANGES', findings: [...review.findings ?? [], notice] }
}

/** Returns the review without its mark. `reason` is set only when the review is partial, and such a review approves nothing. */
export function takePartialMark<T extends Review>(review: T): { review: T, reason?: string } {
  const notices = review.findings?.filter(finding => isPartialReview([finding])) ?? []
  if (notices.length === 0)
    return { review }
  return {
    review: {
      ...review,
      event: notices.some(({ summary }) => summary === NOTICE_WITH_VETO) ? 'REQUEST_CHANGES' : 'COMMENT',
      findings: review.findings?.filter(finding => !notices.includes(finding)),
    },
    reason: notices.map(notice => notice.proof).join(' '),
  }
}
