import type { SafeOutputProposal, SafeOutputType } from './protocol.ts'
import type { ScrubberOptions } from './scrubber.ts'
import { neutralizeGitHubMarkdown } from './markdown-neutralize.ts'
import { redactSecrets } from './scrubber.ts'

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

const NOTICE_REST = { fix: 'Run the review again.', severity: 'high', confidence: 60 } as const

/** Only the last finding can be the mark, and only in this exact form. An agent can give a real problem the same title. */
function findNotice(findings: Review['findings']): NonNullable<Review['findings']>[number] | undefined {
  const last = findings?.at(-1)
  return last && [NOTICE, NOTICE_WITH_VETO].includes(last.summary) && last.path === undefined
    && last.fix === NOTICE_REST.fix && last.severity === NOTICE_REST.severity && last.confidence === NOTICE_REST.confidence
    ? last
    : undefined
}

/** The reason when only the words around the result are new to us. The review did finish, so say that first. */
export const UNCONFIRMED = 'Claude finished, but we could not confirm the result.'

/** True when nothing is missing from the answer, and only its last words are new to us. */
export function isResultUnconfirmed(reasons: readonly string[] = []): boolean {
  return reasons.length > 0 && reasons.every(reason => reason.startsWith(UNCONFIRMED))
}

/** An agent that copies our notice would lose its request for changes. Its finding stays under a name of its own. */
export function renameCopiedNotice(summary: string): string {
  return [NOTICE, NOTICE_WITH_VETO].includes(summary) ? `From the reviewer: ${summary}` : summary
}

/** True when a person can read this review, also when it lists no problems. */
export function hasAnswer({ findings, body, comments }: Pick<Extract<SafeOutputProposal, { type: 'post_review' }>, 'findings' | 'body' | 'comments'>): boolean {
  return Array.isArray(findings) || body.trim() !== '' || comments.length > 0
}

export function isPartialReview(findings: Review['findings']): boolean {
  return findNotice(findings) !== undefined
}

/** A review has one mark. A second reason goes on its own line. */
export function markPartialReview<T extends Review>(review: T, reason: string): T {
  const { review: plain, reason: earlier } = takePartialMark(review)
  const summary = plain.event === 'REQUEST_CHANGES' ? NOTICE_WITH_VETO : NOTICE
  const notice = { summary, proof: earlier ? `${earlier}\n${reason}` : reason, ...NOTICE_REST }
  return { ...plain, event: 'REQUEST_CHANGES', findings: [...plain.findings ?? [], notice] }
}

/** Returns the review without its mark. `reason` is set only when the review is partial, and such a review approves nothing. */
export function takePartialMark<T extends Review>(review: T): { review: T, reason?: string } {
  const notice = findNotice(review.findings)
  if (!notice)
    return { review }
  return {
    review: {
      ...review,
      event: notice.summary === NOTICE_WITH_VETO ? 'REQUEST_CHANGES' : 'COMMENT',
      findings: review.findings?.slice(0, -1),
    },
    reason: notice.proof,
  }
}

export const PARTIAL_ANSWER_REASON = 'Part of the answer could not be read. Run the review again.'

/** The lines of a reason, safe to publish. The agent wrote these words, so they must not ping a person or close an issue. */
export function readUnreadParts(reason: string | undefined, repository: string, scrubber?: ScrubberOptions): string[] {
  return redactSecrets(reason ?? '', scrubber).split('\n').filter(line => line.trim()).map(line => neutralizeGitHubMarkdown(line, { mode: 'pr-body', repository }))
}

const TEXT_ONLY = new Set<SafeOutputType>(['post_review', 'comment', 'reply_review_comment', 'report_harness_issue'])

/**
 * A partial review can miss a problem, so nothing beside it may merge, label or change the pull request.
 * Where the review is the work, a text without a list of problems is partial too.
 */
export function withoutActions(proposals: SafeOutputProposal[], needsList = false): SafeOutputProposal[] {
  const isPartial = proposals.some(proposal => proposal.type === 'post_review' && (isPartialReview(proposal.findings) || (needsList && !proposal.findings)))
  return isPartial ? proposals.filter(({ type }) => TEXT_ONLY.has(type)) : proposals
}
