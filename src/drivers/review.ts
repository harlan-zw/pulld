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

// A retry replaces the entire answer. Require positive evidence that it was empty.
function isEmptyResponseText(raw: string): boolean {
  const text = raw.trim()
  if (!text)
    return true
  const fence = /^(`{3,}|~{3,})[ \t]*(?:(?:pulld-proposals|json)[ \t]*)?\r?\n([\s\S]*?)\r?\n\1$/i.exec(text)
  // Match the entire envelope so duplicate keys, prose and other fields cannot be dropped.
  return /^\{\s*"proposals"\s*:\s*\[\s*\]\s*\}$/.test(fence?.[2]?.trim() ?? text)
}

function readReview(turn: DriverTurnResult, prNumber: number, localBranch: boolean, allowComments: boolean, streamedFeedback: boolean): ReviewResponse {
  let proposals = turn.proposals.filter(p => p.type === 'post_review' || p.type === 'report_harness_issue' || (allowComments && p.type === 'comment'))
  // Local branches have no GitHub number. Some providers emit zero as a placeholder.
  const text = localBranch ? turn.finalText.replace(/"prNumber"\s*:\s*0\b/g, `"prNumber": ${prNumber}`) : turn.finalText
  if (!proposals.some(p => p.type === 'post_review')) {
    const parsed = parseProposalsFromText(text, allowComments ? ['post_review', 'comment'] : ['post_review'])
    if (parsed._tag === 'Extracted') {
      const supplied = new Set(proposals.map(p => p.type))
      proposals.push(...parsed.proposals.filter(p => !supplied.has(p.type)))
    }
  }
  if (localBranch)
    proposals = proposals.map(p => p.type === 'post_review' && p.prNumber === 0 ? { ...p, prNumber } : p)
  const reviews = proposals.filter(p => p.type === 'post_review')
  const review = reviews[0]
  if (!review && !streamedFeedback && isEmptyResponseText(text) && turn.proposals.every(p => p.type === 'report_harness_issue'))
    return { _tag: 'Incomplete', reason: 'Return one post_review proposal. An empty proposals array cannot complete the review.', proposals }
  if (!review || review.prNumber !== prNumber || !Array.isArray(review.findings))
    return { _tag: 'Rejected', reason: 'Expected one structured review for this PR with a findings array. Inspect the partial answer.', proposals }
  const candidates = reviewCandidates(text)
  if (candidates === null)
    return { _tag: 'Rejected', reason: 'The structured review was cut off or malformed. Inspect the review before continuing.', proposals }
  // Drivers may have scrubbed the typed proposal already. Compare both after the same normalization.
  const candidate = candidates[0]
  const conflicting = candidate && !isDeepStrictEqual(scrubProposal(candidate), scrubProposal(review))
  if (reviews.length > 1 || candidates.length > 1 || conflicting)
    return { _tag: 'Rejected', reason: 'Return exactly one structured review using post_review.', proposals }
  return { _tag: 'Complete', review, proposals }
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
    // Some drivers stream assistant messages that are absent from the final answer.
    let streamedFeedback = false
    const { onEvent, userPrompt } = context
    const result = await driver.run({
      ...context,
      userPrompt: correction ? `${userPrompt}\n\n${correction}` : userPrompt,
      onEvent(event) {
        if (event.type === 'agent.log' && event.stream === 'text' && !isEmptyResponseText(event.summary))
          streamedFeedback = true
        onEvent(event)
      },
    })
    if (result._tag === 'Err') {
      const total = mergeUsage(usage, result.error.usage)
      if (streamedFeedback && (result.error._tag === 'Capacity' || result.error._tag === 'ContentPolicy'))
        return err({ _tag: 'Permanent', message: `Review interrupted for PR #${prNumber}. Inspect the partial answer before retrying.`, ...(total ? { usage: total } : {}) })
      return total ? err({ ...result.error, usage: total }) : result
    }
    const turn = result.value
    usage = mergeUsage(usage, turn.usage)
    const response = readReview(turn, prNumber, options.localBranch === true, context.job.allowedOutputs.includes('comment'), streamedFeedback)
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
