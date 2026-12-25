import type { DiffIndex } from '../finding-scope.ts'
import type { SafeOutputProposal, SafeOutputType } from '../protocol.ts'
import type { Result, Usage } from '../types.ts'
import type { AgentDriver, DriverRunContext, DriverTurnResult } from './types.ts'
import { isDeepStrictEqual } from 'node:util'
import { indexDiffLines, resolveFindingLine } from '../finding-scope.ts'
import { hasAnswer } from '../partial-review.ts'
import { containsNestedProposals, parseJsonSafely } from '../proposal-payload.ts'
import { requiresReviewVerdict } from '../protocol.ts'
import { markLostText, readReviewAnswer } from '../review-answer.ts'
import { scrubProposal } from '../scrubber.ts'
import { err, isPlainObject, ok } from '../types.ts'
import { extractDriverTurnProposals, parseProposalsFromText } from './proposals.ts'
import { readSafeWorkspaceTextFile } from './workspace-file.ts'

type Review = Extract<SafeOutputProposal, { type: 'post_review' }>
export type ReviewTurn = DriverTurnResult & { review: Review }

/** Some CLIs repeat the final answer after emitting one or more complete assistant messages. */
export async function finishAssistantTurn(
  context: DriverRunContext,
  turn: Omit<DriverTurnResult, 'proposals'>,
  messages: readonly string[],
): Promise<Result<DriverTurnResult>> {
  if (requiresReviewVerdict(context.job.trigger, context.job.allowedOutputs)) {
    const final = readReviewAnswer(turn.finalText, false, context.allowPartialReview)?.reviews ?? null
    for (const message of messages) {
      if (message.trim() === turn.finalText)
        continue
      const earlier = readReviewAnswer(message, true, context.allowPartialReview)?.reviews ?? null
      if (earlier?.length === 0)
        continue
      if (earlier?.length !== 1 || !isDeepStrictEqual(earlier, final)) {
        return err({
          _tag: 'Permanent',
          message: 'Assistant messages contain conflicting or incomplete reviews. Inspect the review before continuing.',
          ...(turn.usage ? { usage: turn.usage } : {}),
        })
      }
    }
  }
  const proposals = await extractDriverTurnProposals(context, turn.finalText)
  return ok({ ...turn, proposals })
}

type ReviewResponse
  = | { _tag: 'Complete', review: Review, proposals: SafeOutputProposal[] }
    | { _tag: 'Incomplete' | 'Rejected', reason: string, proposals: SafeOutputProposal[] }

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

function readReview(turn: DriverTurnResult, prNumber: number, localBranch: boolean, allowed: readonly SafeOutputType[], streamedFeedback: boolean, allowPartialReview = false, allowText = false): ReviewResponse {
  let proposals = turn.proposals.filter(p => p.type === 'report_harness_issue' || allowed.includes(p.type))
  if (turn.proposals.some(containsNestedProposals))
    return { _tag: 'Rejected', reason: 'Return one structured review. Do not embed proposals in comments.', proposals }
  // Local branches have no GitHub number. Some providers emit zero as a placeholder.
  const text = localBranch ? turn.finalText.replace(/"prNumber"\s*:\s*0\b/g, `"prNumber": ${prNumber}`) : turn.finalText
  if (!proposals.some(p => p.type === 'post_review')) {
    const parsed = parseProposalsFromText(text, allowed, { allowPartialReview })
    if (parsed._tag === 'Extracted') {
      const supplied = new Set(proposals.map(p => p.type))
      proposals.push(...parsed.proposals.filter(p => !supplied.has(p.type)))
    }
  }
  if (localBranch)
    proposals = proposals.map(p => p.type === 'post_review' && p.prNumber === 0 ? { ...p, prNumber } : p)
  const review = proposals.find(p => p.type === 'post_review')
  if (!review && !streamedFeedback && isEmptyResponseText(text) && turn.proposals.every(p => p.type === 'report_harness_issue'))
    return { _tag: 'Incomplete', reason: 'Return one post_review proposal. An empty proposals array cannot complete the review.', proposals }
  const reason = reviewConflict(text, proposals, prNumber, allowPartialReview, allowText)
  if (reason || !review)
    return { _tag: 'Rejected', reason: reason ?? 'Expected one structured review for this PR with a findings array. Inspect the partial answer.', proposals }
  const complete = allowPartialReview ? keepLostText(proposals, text, allowed) : proposals
  return { _tag: 'Complete', review: complete.find(p => p.type === 'post_review') ?? review, proposals: complete }
}

/** Adds the text that would disappear beside the review to the review itself. Every round of a job needs this. */
export function keepLostText(proposals: SafeOutputProposal[], text: string, allowed: readonly SafeOutputType[]): SafeOutputProposal[] {
  const answer = readReviewAnswer(text, false, true)
  return answer ? proposals.map(proposal => proposal.type === 'post_review' ? markLostText(proposal, answer, allowed) : proposal) : proposals
}

/**
 * A patch verification round can omit the verdict. Any supplied verdict must be unambiguous.
 * With `allowText`, a review can give its text without a list of problems. The publisher names the list as missing.
 */
export function reviewConflict(text: string, proposals: readonly SafeOutputProposal[], prNumber: number, allowPartialReview = false, allowText = false): string | undefined {
  const reviews = proposals.filter(p => p.type === 'post_review')
  const review = reviews[0]
  const candidates = readReviewAnswer(text, false, allowPartialReview)?.reviews ?? null
  if (candidates === null)
    return 'The structured review was cut off or malformed. Inspect the review before continuing.'
  if (!review && !candidates.length)
    return undefined
  if (!review || review.prNumber !== prNumber || !(allowText ? hasAnswer(review) : Array.isArray(review.findings)))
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

async function readReviewPatches(context: DriverRunContext): Promise<DiffIndex[]> {
  const names = [...(context.job.metadata?.incremental === true ? ['.pulld-incremental.patch'] : []), '.pulld-diff.patch']
  const patches = await Promise.all(names.map(name => readSafeWorkspaceTextFile(context.sandbox.workspaceDir, name)))
  return patches.flatMap(patch => patch === null ? [] : [indexDiffLines(patch)])
}

/** The file of each earlier problem that the reviewer was asked about. An answer names only the id. */
async function readEarlierPaths(context: DriverRunContext): Promise<Map<string, string>> {
  const known = parseJsonSafely(await readSafeWorkspaceTextFile(context.sandbox.workspaceDir, '.pulld-context.json') ?? '')
  const problems = isPlainObject(known) && Array.isArray(known.priorFindings) ? known.priorFindings.filter(isPlainObject) : []
  return new Map(problems.flatMap(({ fingerprint, path }) => typeof fingerprint === 'string' && typeof path === 'string' ? [[fingerprint, path] as const] : []))
}

/** Points every finding, and every answer about an earlier problem, at a real source line. The quote is not needed after this step. */
async function locateFindings(review: Review, patches: readonly DiffIndex[], earlierPaths: ReadonlyMap<string, string>, context: DriverRunContext): Promise<Review> {
  // An empty list would claim that nothing was found.
  if (!review.findings)
    return review
  const locate = async (cited: { path: string, line?: number, quote?: string, side?: 'LEFT' | 'RIGHT' }): Promise<number | undefined> => {
    // The workspace can hold the base commit. A changed file has other line numbers there.
    const isHeadFile = context.job.metadata?.snapshotHeadVerified !== false || !patches.some(patch => patch.has(cited.path))
    const headFile = isHeadFile ? await readSafeWorkspaceTextFile(context.sandbox.workspaceDir, cited.path) : null
    return resolveFindingLine(cited, patches, headFile ?? undefined)
  }
  let unconfirmed = 0
  const findings = await Promise.all(review.findings.map(async (finding) => {
    const { quote: _quote, line: cited, ...rest } = finding
    let line = cited
    if (patches.length > 0 && finding.path !== undefined) {
      line = await locate({ ...finding, path: finding.path })
      if (line === undefined && cited !== undefined)
        unconfirmed++
    }
    return { ...rest, ...(line !== undefined ? { line } : {}) }
  }))
  // An answer has no quote. The reviewer cites the same line in the finding, and there the quote gave the right one.
  const priorChecks = await Promise.all((review.priorChecks ?? []).map(async (check) => {
    const { line: cited, ...rest } = check
    const paths = [...earlierPaths].flatMap(([id, path]) => id.startsWith(check.id) ? [path] : [])
    const [path] = paths
    if (patches.length === 0 || cited === undefined || path === undefined || paths.length > 1)
      return check
    const twin = review.findings!.findIndex(finding => finding.path === path && finding.line === cited)
    const line = findings[twin]?.line ?? await locate({ path, line: cited })
    return { ...rest, ...(line !== undefined ? { line } : {}) }
  }))
  if (unconfirmed > 0) {
    context.onEvent({
      type: 'agent.log',
      stream: 'system',
      summary: `Line not confirmed for ${unconfirmed} ${unconfirmed === 1 ? 'finding' : 'findings'}. Showing the file only.`,
    })
  }
  return { ...review, findings, ...(review.priorChecks ? { priorChecks } : {}) }
}

/** Validate every review before publication. Only retry empty, read-only turns. */
export async function runReviewTurn(
  driver: AgentDriver,
  context: DriverRunContext,
  prNumber: number,
  options: {
    freshContext: () => Promise<Result<DriverRunContext>>
    localBranch?: boolean
    /** The publisher can show a review that has text and no list of problems. */
    allowText?: boolean
    onRetry?: () => void
    onDiscard?: (proposals: SafeOutputProposal[]) => Promise<Result<void>>
  },
): Promise<Result<ReviewTurn>> {
  let usage: Usage | undefined
  let correction: string | undefined
  // Read the patch first. A trusted agent may edit its workspace.
  const [patches, earlierPaths] = await Promise.all([readReviewPatches(context), readEarlierPaths(context)])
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
      // Nothing is published yet. A review that writes no patch can start again after a limit, here or with another provider.
      const limited = result.error._tag === 'Capacity' && result.error.limitConfirmed && !context.job.allowedOutputs.includes('propose_patch')
      if ((streamedFeedback || usedTool) && !limited && (result.error._tag === 'Capacity' || result.error._tag === 'ContentPolicy'))
        return err({ _tag: 'Permanent', message: `Review interrupted for PR #${prNumber}. Inspect the partial answer before retrying.`, ...(total ? { usage: total } : {}) })
      return total ? err({ ...result.error, usage: total }) : result
    }
    const turn = result.value
    usage = mergeUsage(usage, turn.usage)
    const allowed = context.job.allowedOutputs
    const response = readReview(turn, prNumber, options.localBranch === true, allowed, streamedFeedback, context.allowPartialReview, options.allowText)
    if (response._tag === 'Complete') {
      const review = await locateFindings(response.review, patches, earlierPaths, context)
      const proposals = response.proposals.map(p => p === response.review ? review : p)
      return ok({ ...turn, proposals, review, ...(usage ? { usage } : {}) })
    }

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
