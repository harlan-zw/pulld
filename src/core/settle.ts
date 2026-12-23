import type { PriorCheck, ReviewFindingProposal, SafeOutputProposal } from '../protocol.ts'
import type { ReviewResult, StoredProblem } from './result.ts'
import { isPartialReview } from '../partial-review.ts'
import { isBlockingFinding } from '../presets/scoring.ts'
import { findingFingerprint } from '../review-format.ts'

type Review = Extract<SafeOutputProposal, { type: 'post_review' }>

/** A finding with the id from the first time we raised it. */
export type OpenFinding = ReviewFindingProposal & {
  id: string
  /** It stays open because the reviewer could not tell. */
  unconfirmed?: boolean
}

export interface SettledReview {
  open: OpenFinding[]
  /** `fixed` when a check said so. `not raised` or `not checked` when nobody can say. */
  closed: StoredProblem[]
}

/** Two findings this close in one file are about the same place, whatever their words say. */
const NEARBY_LINES = 5

function sameWords(problem: StoredProblem, finding: ReviewFindingProposal): boolean {
  const fingerprint = findingFingerprint(finding)
  return problem.id === fingerprint || findingFingerprint(problem) === fingerprint
}

function distance(problem: StoredProblem, finding: ReviewFindingProposal): number {
  return problem.path !== undefined && problem.path === finding.path && problem.line !== undefined && finding.line !== undefined
    ? Math.abs(problem.line - finding.line)
    : Number.POSITIVE_INFINITY
}

/**
 * Compares the last review with the new one.
 *
 * A problem is fixed only when the reviewer checked it on this commit and answered "gone".
 * Silence proves nothing. Neither does a finding in the same place with other words.
 */
export function settleProblems(input: {
  before: readonly StoredProblem[]
  raised: readonly ReviewFindingProposal[]
  /** Missing when the reviewer never answered, for example because its release does not know the question. */
  checks: readonly PriorCheck[] | undefined
  /** The reviewer did not read the whole change, so it cannot know that something is gone. */
  partial?: boolean
  headSha?: string
}): SettledReview {
  const left = new Set(input.before)
  const known = new Map<ReviewFindingProposal, StoredProblem>()
  const claim = (finding: ReviewFindingProposal, problem: StoredProblem | undefined) => {
    if (problem) {
      known.set(finding, problem)
      left.delete(problem)
    }
  }
  for (const finding of input.raised)
    claim(finding, [...left].find(problem => sameWords(problem, finding)))
  for (const finding of input.raised.filter(finding => !known.has(finding))) {
    const near = [...left].filter(problem => distance(problem, finding) <= NEARBY_LINES)
    claim(finding, near.sort((a, b) => distance(a, finding) - distance(b, finding))[0])
  }

  const open = input.raised.map(finding => ({ ...finding, id: known.get(finding)?.id ?? findingFingerprint(finding) }))
  const closed: StoredProblem[] = []
  for (const problem of left) {
    if (problem.state === 'fixed') {
      closed.push(problem)
      continue
    }
    const check = input.checks?.find(({ id }) => problem.id.startsWith(id) && input.before.filter(other => other.id.startsWith(id)).length === 1)
    const answer = check?.answer ?? (input.checks ? 'cannot tell' : undefined)
    const contradicted = input.raised.some(finding => distance(problem, finding) <= NEARBY_LINES)
    if (answer === 'gone' && !contradicted && !input.partial)
      closed.push({ ...problem, state: 'fixed', ...(input.headSha ? { commit: input.headSha } : {}) })
    // Doubt keeps a blocking problem open. An optional note may rest.
    else if (answer === 'still there' || (answer !== undefined && isBlockingFinding(problem)))
      open.push({ ...asFinding(problem, check?.line), ...(answer === 'still there' ? {} : { unconfirmed: true }) })
    else
      closed.push({ ...problem, state: answer === undefined ? 'not checked' : 'not raised' })
  }
  return { open, closed }
}

function asFinding(problem: StoredProblem, line = problem.line): OpenFinding {
  return {
    id: problem.id,
    summary: problem.summary,
    proof: problem.why ?? problem.summary,
    severity: problem.severity,
    confidence: problem.confidence,
    ...(problem.fix ? { fix: problem.fix } : {}),
    ...(problem.path ? { path: problem.path } : {}),
    ...(line !== undefined ? { line } : {}),
  }
}

/** What the next review must look at again. */
export function openProblems(review: ReviewResult | undefined, dismissed: ReadonlySet<string> = new Set()): StoredProblem[] {
  return (review?.problems ?? []).filter(problem => problem.state !== 'fixed' && !dismissed.has(problem.id))
}

/** What the reviewer gets to know about an earlier problem. */
export function priorFindingContext(problem: StoredProblem) {
  return {
    fingerprint: problem.id,
    ...(problem.path ? { path: problem.path } : {}),
    ...(problem.line !== undefined ? { line: problem.line } : {}),
    summary: problem.summary,
    ...(problem.why ? { proof: problem.why } : {}),
  }
}

/** Adds the earlier problems that are still open, so the merge rules see them too. */
export function withOpenProblems(review: Review, before: readonly StoredProblem[]): Review {
  if (!review.findings || !review.priorChecks)
    return review
  const { open } = settleProblems({ before, raised: review.findings, checks: review.priorChecks, partial: isPartialReview(review.findings) })
  return { ...review, findings: open.map(({ id: _id, unconfirmed: _unconfirmed, ...finding }) => finding) }
}

/** What the three answers mean. The same for our own problems and for those of others. */
export const CHECK_RULES = [
  '"gone" only when you read the lines that now stop the fault, or searched for the faulty code and found nothing. Follow the original failure through the new code, then try the next closest case.',
  '"still there" when the fault can still happen, or when only part of it was fixed.',
  '"cannot tell" for everything else. It needs a run, a live service or a setting that you cannot see.',
  'A new test, a commit title, a resolved thread or a reply that says fixed proves nothing. One wrong "gone" does more harm than ten "cannot tell".',
]

/** Asks the reviewer about each earlier problem. The answers come back in `priorChecks`. */
export const PRIOR_CHECK_INSTRUCTION = [
  'Then check every entry in priorFindings against the newest commit and answer each one in `priorChecks` on your post_review: `"priorChecks":[{"id":"<fingerprint>","answer":"gone"|"still there"|"cannot tell","line":<int>}]`.',
  // This exact text was tried on 47 problems with known answers. Try it again after a change.
  ...CHECK_RULES.map(rule => rule.startsWith('"still there"') ? `${rule} Report it in findings too, with the same summary.` : rule),
].join('\n')
