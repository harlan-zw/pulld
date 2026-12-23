import type { ReviewFindingProposal, SafeOutputProposal, SafeOutputType } from '../protocol.ts'
import type { Result, Usage } from '../types.ts'
import type { ReviewAnswer } from './proposals.ts'
import type { AgentDriver, DriverRunContext, DriverTurnResult } from './types.ts'
import { isDeepStrictEqual } from 'node:util'
import { containsNestedProposals } from '../proposal-payload.ts'
import { requiresReviewVerdict } from '../protocol.ts'
import { scrubProposal } from '../scrubber.ts'
import { err, ok } from '../types.ts'
import { extractDriverTurnProposals, parseProposalsFromText, readReviewAnswer } from './proposals.ts'

type Review = Extract<SafeOutputProposal, { type: 'post_review' }>
export type ReviewTurn = DriverTurnResult & { review: Review }

/** Some CLIs repeat the final answer after emitting one or more complete assistant messages. */
export async function finishAssistantTurn(
  context: DriverRunContext,
  turn: Omit<DriverTurnResult, 'proposals'>,
  messages: readonly string[],
): Promise<Result<DriverTurnResult>> {
  let unreadReviewData = false
  if (requiresReviewVerdict(context.job.trigger, context.job.allowedOutputs)) {
    const final = readReviewAnswer(turn.finalText)
    for (const message of messages) {
      if (message.trim() === turn.finalText)
        continue
      const earlier = readReviewAnswer(message, true)
      unreadReviewData ||= earlier?.unread === true
      if (earlier?.reviews.length === 0)
        continue
      if (earlier?.reviews.length !== 1 || !isDeepStrictEqual(earlier.reviews, final?.reviews)) {
        return err({
          _tag: 'Permanent',
          message: 'Assistant messages contain conflicting or incomplete reviews. Inspect the review before continuing.',
          ...(turn.usage ? { usage: turn.usage } : {}),
        })
      }
    }
  }
  const proposals = await extractDriverTurnProposals(context, turn.finalText)
  return ok({ ...turn, proposals, ...(unreadReviewData ? { unreadReviewData } : {}) })
}

type ReviewResponse
  = | { _tag: 'Complete', review: Review, proposals: SafeOutputProposal[] }
    | { _tag: 'Incomplete' | 'Rejected', reason: string, proposals: SafeOutputProposal[] }

const MAX_FINDINGS = 100
// This severity and confidence do not block a merge, but they never let a review say Ready.
const UNREAD_NOTICE: ReviewFindingProposal = {
  summary: 'Part of this review could not be read',
  proof: 'The agent wrote more review data outside this review. That part was cut off or malformed, so a problem may be missing here.',
  fix: 'Run the review again.',
  severity: 'high',
  confidence: 60,
}

// A retry replaces the entire answer. Require positive evidence that it was empty.
function isEmptyResponseText(raw: string, logSummary = false): boolean {
  const text = raw.trim()
  if (!text)
    return true
  // HTTP and Agy replace line breaks with spaces in log summaries.
  const fence = logSummary
    ? /^(`{3,}|~{3,})(?:[ \t]*(?:pulld-proposals|json))?\s+(\{[^{}]*\})\s+\1$/i.exec(text)
    : /^(`{3,}|~{3,})[ \t]*(?:(?:pulld-proposals|json)[ \t]*)?\r?\n([\s\S]*?)\r?\n\1$/i.exec(text)
  // Match the entire envelope so duplicate keys, prose and other fields cannot be dropped.
  return /^\{\s*"proposals"\s*:\s*\[\s*\]\s*\}$/.test(fence?.[2]?.trim() ?? text)
}

function readReview(turn: DriverTurnResult, prNumber: number, localBranch: boolean, allowed: readonly SafeOutputType[], streamedFeedback: boolean): ReviewResponse {
  let proposals = turn.proposals.filter(p => p.type === 'report_harness_issue' || allowed.includes(p.type))
  if (turn.proposals.some(containsNestedProposals))
    return { _tag: 'Rejected', reason: 'Return one structured review. Do not embed proposals in comments.', proposals }
  // Local branches have no GitHub number. Some providers emit zero as a placeholder.
  const text = localBranch ? turn.finalText.replace(/"prNumber"\s*:\s*0\b/g, `"prNumber": ${prNumber}`) : turn.finalText
  if (!proposals.some(p => p.type === 'post_review')) {
    const parsed = parseProposalsFromText(text, allowed)
    if (parsed._tag === 'Extracted') {
      const supplied = new Set(proposals.map(p => p.type))
      proposals.push(...parsed.proposals.filter(p => !supplied.has(p.type)))
    }
  }
  if (localBranch)
    proposals = proposals.map(p => p.type === 'post_review' && p.prNumber === 0 ? { ...p, prNumber } : p)
  const answer = readReviewAnswer(text)
  // The parser above reads the last block. When that one is bad, an earlier block can still hold the finished review.
  if (answer?.reviews.length === 1 && !proposals.some(p => p.type === 'post_review'))
    proposals.push(answer.reviews[0]!)
  const review = proposals.find(p => p.type === 'post_review')
  if (!review && !streamedFeedback && isEmptyResponseText(text) && turn.proposals.every(p => p.type === 'report_harness_issue'))
    return { _tag: 'Incomplete', reason: 'Return one post_review proposal. An empty proposals array cannot complete the review.', proposals }
  const reason = findConflict(answer, proposals, prNumber)
  if (reason || !review)
    return { _tag: 'Rejected', reason: reason ?? 'Expected one structured review for this PR with a findings array. Inspect the partial answer.', proposals }
  if (!answer?.unread && !turn.unreadReviewData)
    return { _tag: 'Complete', review, proposals }
  // Show the finished review, but approve nothing and drop every other action.
  const partial: Review = {
    ...review,
    event: review.event === 'APPROVE' ? 'COMMENT' : review.event,
    // The findings are folded in a comment. The body is not.
    body: `${UNREAD_NOTICE.summary}. ${UNREAD_NOTICE.fix} ${review.body}`.trim(),
    findings: [...(review.findings ?? []).slice(0, MAX_FINDINGS - 1), UNREAD_NOTICE],
  }
  return { _tag: 'Complete', review: partial, proposals: [partial, ...proposals.filter(p => p.type === 'report_harness_issue')] }
}

const CUT_OFF = 'The structured review was cut off or malformed. Inspect the review before continuing.'

/** A patch verification round can omit the verdict. Any supplied verdict must be unambiguous. */
export function reviewConflict(text: string, proposals: readonly SafeOutputProposal[], prNumber: number): string | undefined {
  const answer = readReviewAnswer(text)
  return answer?.unread ? CUT_OFF : findConflict(answer, proposals, prNumber)
}

function findConflict(answer: ReviewAnswer | null, proposals: readonly SafeOutputProposal[], prNumber: number): string | undefined {
  const reviews = proposals.filter(p => p.type === 'post_review')
  const review = reviews[0]
  if (answer === null)
    return 'The answer holds a second verdict outside its structured review. Inspect the review before continuing.'
  const candidates = answer.reviews
  if (answer.unread && candidates.length === 0)
    return CUT_OFF
  if (!review && !candidates.length)
    return undefined
  if (!review || review.prNumber !== prNumber || !Array.isArray(review.findings))
    return 'Expected one structured review for this PR with a findings array. Inspect the partial answer.'
  // Drivers may have scrubbed the typed proposal already. Compare both after the same normalization.
  const candidate = candidates[0]
  const conflicting = candidate && !isDeepStrictEqual(scrubProposal(candidate), scrubProposal(review))
  if (reviews.length > 1 || candidates.length > 1 || conflicting)
    return 'Return exactly one structured review using post_review.'
  return undefined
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

/** Validate every review before publication. Only retry empty, read-only turns. */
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
    let usedTool = false
    const { onEvent, userPrompt } = context
    const result = await driver.run({
      ...context,
      userPrompt: correction ? `${userPrompt}\n\n${correction}` : userPrompt,
      onEvent(event) {
        if (event.type === 'agent.log' && event.stream === 'tool')
          usedTool = true
        if (event.type === 'agent.log' && event.stream === 'text' && !isEmptyResponseText(event.summary, true))
          streamedFeedback = true
        onEvent(event)
      },
    })
    if (result._tag === 'Err') {
      const total = mergeUsage(usage, result.error.usage)
      if ((streamedFeedback || usedTool) && (result.error._tag === 'Capacity' || result.error._tag === 'ContentPolicy'))
        return err({ _tag: 'Permanent', message: `Review interrupted for PR #${prNumber}. Inspect the partial answer before retrying.`, ...(total ? { usage: total } : {}) })
      return total ? err({ ...result.error, usage: total }) : result
    }
    const turn = result.value
    usage = mergeUsage(usage, turn.usage)
    const allowed = context.job.allowedOutputs
    const response = readReview(turn, prNumber, options.localBranch === true, allowed, streamedFeedback)
    if (response._tag === 'Complete')
      return ok({ ...turn, proposals: response.proposals, review: response.review, ...(usage ? { usage } : {}) })

    const diagnostics = response.proposals.filter(p => p.type === 'report_harness_issue')
    if (diagnostics.length && options.onDiscard) {
      const discarded = await options.onDiscard(diagnostics)
      if (discarded._tag === 'Err')
        return err({ ...discarded.error, ...(usage ? { usage } : {}) })
    }
    const readOnly = allowed.every(type => type === 'post_review' || type === 'comment' || type === 'report_harness_issue')
    if (!readOnly || usedTool || response._tag === 'Rejected' || correction || context.signal.aborted || context.toolBroker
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
