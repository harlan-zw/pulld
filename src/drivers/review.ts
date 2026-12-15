import type { SafeOutputProposal } from '../protocol.ts'
import type { Result, Usage } from '../types.ts'
import type { AgentDriver, DriverRunContext, DriverTurnResult } from './types.ts'
import { isDeepStrictEqual } from 'node:util'
import { scrubProposal } from '../scrubber.ts'
import { err, ok } from '../types.ts'
import { parseProposalsFromText, reviewCandidates } from './proposals.ts'

type Review = Extract<SafeOutputProposal, { type: 'post_review' }>
export type ReviewTurn = DriverTurnResult & { review: Review }

type ReviewResponse
  = | { _tag: 'Complete', review: Review, proposals: SafeOutputProposal[] }
    | { _tag: 'Incomplete' | 'Rejected', reason: string, proposals: SafeOutputProposal[] }

// Do not reinterpret scores or classification here. Only an empty placeholder is safe to replace.
function isEmptyReview(review: Review): boolean {
  const { type: _type, prNumber: _prNumber, event, body, comments, findings, ...metadata } = review
  return event === 'COMMENT' && !body.trim() && comments.length === 0
    && !findings?.length && Object.keys(metadata).length === 0
}

function readReview(turn: DriverTurnResult, prNumber: number, localBranch: boolean, allowComments: boolean): ReviewResponse {
  let proposals = turn.proposals.filter(p => p.type === 'post_review' || p.type === 'report_harness_issue' || (allowComments && p.type === 'comment'))
  let reason = 'Return one post_review proposal. An empty proposals array cannot complete the review.'
  // Local branches have no GitHub number. Some providers emit zero as a placeholder.
  const text = localBranch ? turn.finalText.replace(/"prNumber"\s*:\s*0\b/g, `"prNumber": ${prNumber}`) : turn.finalText
  if (!proposals.some(p => p.type === 'post_review')) {
    const parsed = parseProposalsFromText(text, allowComments ? ['post_review', 'comment'] : ['post_review'])
    if (parsed._tag === 'Malformed') {
      reason = 'Use valid JSON inside a pulld-proposals fence.'
    }
    else {
      // Only send fixed review schema diagnostics back to the provider. Never echo raw output.
      reason = parsed.rejectedReasons?.find(r => /^(?:post_review |Review (?:finding|comment) |Each review finding |Invalid review comment)/.test(r)) ?? reason
      if (parsed._tag === 'Extracted') {
        const supplied = new Set(proposals.map(p => p.type))
        proposals.push(...parsed.proposals.filter(p => !supplied.has(p.type)))
      }
    }
  }
  if (localBranch)
    proposals = proposals.map(p => p.type === 'post_review' && p.prNumber === 0 ? { ...p, prNumber } : p)
  const reviews = proposals.filter(p => p.type === 'post_review')
  const review = reviews[0]
  const candidates = reviewCandidates(text)
  if (candidates === null)
    return { _tag: 'Rejected', reason: 'The structured review was cut off or malformed. Inspect the review before continuing.', proposals }
  // Drivers may have scrubbed the typed proposal already. Compare both after the same normalization.
  const candidate = candidates.reviews[0]
  const conflicting = candidate && (!review || !isDeepStrictEqual(scrubProposal(candidate), scrubProposal(review)))
  if (reviews.length > 1 || candidates.reviews.length > 1 || conflicting)
    return { _tag: 'Rejected', reason: 'Return exactly one structured review using post_review.', proposals }
  if (review && review.prNumber === prNumber && Array.isArray(review.findings))
    return { _tag: 'Complete', review, proposals }
  // Consult all output here, including comments omitted by the workflow allowlist.
  const hasFeedback = candidates.hasFeedback || turn.proposals.some(p => p.type !== 'post_review' && p.type !== 'report_harness_issue')
  if (hasFeedback || (review && !isEmptyReview(review)))
    return { _tag: 'Rejected', reason: 'The incomplete structured review contains feedback. Inspect it before continuing.', proposals }
  if (!review)
    return { _tag: 'Incomplete', reason, proposals }
  if (review.prNumber !== prNumber)
    return { _tag: 'Incomplete', reason: `Set prNumber to ${prNumber}.`, proposals }
  return { _tag: 'Incomplete', reason: 'Include a findings array. Use [] for a clean review.', proposals }
}

export function mergeUsage(prev: Usage | undefined, next: Usage | undefined): Usage | undefined {
  if (!next)
    return prev
  if (!prev)
    return next
  const cached = (prev.cachedInputTokens ?? 0) + (next.cachedInputTokens ?? 0)
  const costUsd = prev.costUsd !== null && next.costUsd !== null
    ? prev.costUsd + next.costUsd
    : (prev.costUsd ?? next.costUsd)
  return {
    inputTokens: prev.inputTokens + next.inputTokens,
    outputTokens: prev.outputTokens + next.outputTokens,
    ...(cached > 0 ? { cachedInputTokens: cached } : {}),
    costUsd,
  }
}

/** Retry invalid review output before publication, never an operational failure or a tool-enabled job. */
export async function runReviewTurn(
  driver: AgentDriver,
  context: DriverRunContext,
  prNumber: number,
  options: {
    freshContext: () => Promise<Result<DriverRunContext>>
    localBranch?: boolean
    onRetry?: () => void
    onDiscard?: (proposals: SafeOutputProposal[]) => Promise<Result<void>>
  },
): Promise<Result<ReviewTurn>> {
  let usage: Usage | undefined
  let correction: string | undefined
  while (true) {
    const result = await driver.run(correction ? { ...context, userPrompt: `${context.userPrompt}\n\n${correction}` } : context)
    if (result._tag === 'Err') {
      const total = mergeUsage(usage, result.error.usage)
      return total ? err({ ...result.error, usage: total }) : result
    }
    const turn = result.value
    usage = mergeUsage(usage, turn.usage)
    const response = readReview(turn, prNumber, options.localBranch === true, context.job.allowedOutputs.includes('comment'))
    if (response._tag === 'Complete')
      return ok({ ...turn, proposals: response.proposals, review: response.review, ...(usage ? { usage } : {}) })

    const diagnostics = response.proposals.filter(p => p.type === 'report_harness_issue')
    if (diagnostics.length && options.onDiscard) {
      const discarded = await options.onDiscard(diagnostics)
      if (discarded._tag === 'Err')
        return err({ ...discarded.error, ...(usage ? { usage } : {}) })
    }
    if (response._tag === 'Rejected' || correction || context.signal.aborted || context.toolBroker
      || Object.keys(context.sandbox.mcps).length > 0 || context.job.limits.maxTurns !== undefined) {
      return err({
        _tag: 'Permanent',
        message: `Review incomplete for PR #${prNumber}. ${response.reason}`,
        ...(usage ? { usage } : {}),
      })
    }
    options.onRetry?.()
    const fresh = await options.freshContext()
    if (fresh._tag === 'Err')
      return err({ ...fresh.error, ...(usage ? { usage } : {}) })
    if (context.signal.aborted || fresh.value.signal.aborted)
      return err({ _tag: 'Permanent', message: 'Review cancelled before retry.', ...(usage ? { usage } : {}) })
    context = fresh.value
    context.onEvent({ type: 'agent.log', stream: 'system', summary: `Retrying the review once. ${response.reason}` })
    correction = [
      `Your previous response failed validation. ${response.reason}`,
      `Return one post_review for PR #${prNumber}. Include the findings array, even when empty.`,
    ].join('\n')
  }
}
