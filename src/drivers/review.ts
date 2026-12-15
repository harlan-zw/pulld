import type { SafeOutputProposal } from '../protocol.ts'
import type { Result, Usage } from '../types.ts'
import type { AgentDriver, DriverRunContext, DriverTurnResult } from './types.ts'
import { err, ok } from '../types.ts'
import { parseProposalsFromText } from './proposals.ts'

type Review = Extract<SafeOutputProposal, { type: 'post_review' }>
export type ReviewTurn = DriverTurnResult & { review: Review }

export function validateReview(proposals: readonly SafeOutputProposal[], prNumber: number): Result<Review, string> {
  const reviews = proposals.filter(p => p.type === 'post_review')
  const review = reviews[0]
  if (!review || reviews.length !== 1)
    return err('Return exactly one structured review using post_review.')
  if (review.prNumber !== prNumber)
    return err(`Set prNumber to ${prNumber}.`)
  if (!Array.isArray(review.findings))
    return err('Include a findings array. Use [] for a clean review.')
  return ok(review)
}

function readReview(turn: DriverTurnResult, prNumber: number, localBranch: boolean): Result<Review, string> {
  if (turn.proposals.some(p => p.type === 'post_review')) {
    const proposals = localBranch
      ? turn.proposals.map(p => p.type === 'post_review' && p.prNumber === 0 ? { ...p, prNumber } : p)
      : turn.proposals
    return validateReview(proposals, prNumber)
  }

  // Local branches have no GitHub number. Some providers emit zero as a placeholder.
  const text = localBranch ? turn.finalText.replace(/"prNumber"\s*:\s*0\b/g, `"prNumber": ${prNumber}`) : turn.finalText
  const parsed = parseProposalsFromText(text, ['post_review'])
  if (parsed._tag === 'Malformed')
    return err('Use valid JSON inside a pulld-proposals fence.')
  if (parsed._tag === 'Empty') {
    // Only send fixed review schema diagnostics back to the provider. Never echo raw output.
    const reason = parsed.rejectedReasons?.find(r => /^(?:post_review |Review (?:finding|comment) |Each review finding |Invalid review comment)/.test(r))
    return err(reason ?? 'Return one post_review proposal. An empty proposals array cannot complete the review.')
  }
  return validateReview(parsed.proposals, prNumber)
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
  options: { localBranch?: boolean, onRetry?: () => void } = {},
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
    const review = readReview(turn, prNumber, options.localBranch === true)
    if (review._tag === 'Ok') {
      const proposals = [review.value, ...turn.proposals.filter(p => p.type === 'report_harness_issue')]
      return ok({ ...turn, proposals, review: review.value, ...(usage ? { usage } : {}) })
    }

    if (correction || context.signal.aborted || context.toolBroker || Object.keys(context.sandbox.mcps).length > 0 || context.job.limits.maxTurns === 1) {
      return err({
        _tag: 'Permanent',
        message: `Review incomplete for PR #${prNumber}. ${review.error}`,
        ...(usage ? { usage } : {}),
      })
    }
    options.onRetry?.()
    context.onEvent({ type: 'agent.log', stream: 'system', summary: `Retrying the review once. ${review.error}` })
    correction = [
      `Your previous response failed validation. ${review.error}`,
      `Return one post_review for PR #${prNumber}. Include the findings array, even when empty.`,
    ].join('\n')
  }
}
