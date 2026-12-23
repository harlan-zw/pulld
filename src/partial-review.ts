import type { ReviewFindingProposal } from './protocol.ts'

/**
 * A review is partial when the agent answered, but we could not read all of it.
 * The daemon sends that as one extra finding, so every relay version carries it. The severity and
 * confidence keep an Action that does not know the notice from calling the review Ready.
 * A reader takes the notice out of the list, so nobody can dismiss it or see it as a problem in the code.
 */
const NOTICE_SUMMARY = 'Part of this review could not be read'

export function partialNotice(reason: string): ReviewFindingProposal {
  return { summary: NOTICE_SUMMARY, proof: reason, fix: 'Run the review again.', severity: 'high', confidence: 60 }
}

export function isPartialReview(findings: readonly Pick<ReviewFindingProposal, 'summary'>[] | undefined): boolean {
  return findings?.some(finding => finding.summary === NOTICE_SUMMARY) === true
}

/** Splits the notice from the real findings. `reason` is set only when the review is partial. */
export function takePartialNotice<Finding extends Pick<ReviewFindingProposal, 'summary' | 'proof'>>(
  findings: readonly Finding[],
): { findings: Finding[], reason?: string } {
  const notices = findings.filter(finding => isPartialReview([finding]))
  const reason = [...new Set(notices.map(notice => notice.proof))].join(' ')
  return { findings: findings.filter(finding => !notices.includes(finding)), ...(reason ? { reason } : {}) }
}
