import type { ReviewFindingProposal } from '../protocol.ts'
import type { StoredDecision, StoredProblem } from './result.ts'
import { isBlockingFinding } from '../presets/scoring.ts'
import { findingFingerprint, numberId, problemId } from '../review-format.ts'
import { sentence } from './render.ts'

/** One thing that a person decided about a finding, with the time that GitHub gave it. */
export interface FindingStep {
  at: string
  decision: StoredDecision['decision']
  by?: string | undefined
  url?: string | undefined
}

/**
 * A finding is open until a person closes it, and it can open again. This is the only place that decides which one it is.
 * The next review, the thread, our comment, the label and auto-merge all follow it.
 */
export type FindingState = { is: 'open' } | ({ is: 'closed', decision: Exclude<StoredDecision['decision'], 'open again'> } & Pick<FindingStep, 'by' | 'url'>)

/** The newest decision wins. */
export function findingState(steps: readonly FindingStep[]): FindingState {
  const newest = steps.toSorted((a, b) => a.at.localeCompare(b.at)).at(-1)
  return !newest || newest.decision === 'open again'
    ? { is: 'open' }
    : { is: 'closed', decision: newest.decision, by: newest.by, url: newest.url }
}

/** A finding that is closed on this pull request. */
export interface ClosedFinding extends Omit<Extract<FindingState, { is: 'closed' }>, 'is'> {
  id: string
  /** Missing for a box that an older release answered, when the finding has no thread. */
  problem?: StoredProblem | undefined
  /** The line of code that we meant. */
  code?: string | undefined
}

/** A person can stop a finding from blocking. They cannot make the pull request ready with that, so somebody must look. */
export function closedBlockers(closed: readonly ClosedFinding[]): (ClosedFinding & { problem: StoredProblem })[] {
  return closed.flatMap(one => one.problem && isBlockingFinding(one.problem) ? [{ ...one, problem: one.problem }] : [])
}

/** The one line that stays in our comment. */
export function describeClosed({ decision, by, url, problem }: Omit<ClosedFinding, 'id'>): string {
  return `Closed${by ? ` by ${by}` : ''}, ${decision}: ${sentence(problem?.summary ?? 'An earlier problem')}${url ? ` See [the thread](${url}).` : ''}`
}

const RANKS = ['low', 'medium', 'high', 'critical']
const NEARBY_LINES = 5
const squash = (code: string) => code.replaceAll(/\s+/g, '')

/**
 * True when a new finding with the same title in the same file is the closed one. A worse one is not, wherever it is.
 *
 * Lines move with each push. GitHub moves the line of a thread along, so that is the line that counts here. When GitHub lost
 * it, the code on the line decides: `code` is the text at the new finding. A small remark needs no place, because
 * little can go wrong there.
 */
export function isStillClosed(finding: ReviewFindingProposal, { problem, code: meant }: ClosedFinding, code?: string): boolean {
  if (!problem)
    return true
  if (RANKS.indexOf(finding.severity) > RANKS.indexOf(problem.severity) || (isBlockingFinding(finding) && !isBlockingFinding(problem)))
    return false
  if (RANKS.indexOf(finding.severity) < 2 || finding.line === undefined || problem.line === undefined)
    return true
  return Math.abs(finding.line - problem.line) <= NEARBY_LINES || Boolean(meant && code && squash(meant) === squash(code))
}

/** Gives an id of its own to each finding that only looks like a closed one. Everything after this goes by the id. */
export function separateFromClosed(findings: readonly ReviewFindingProposal[], closed: readonly ClosedFinding[], codeAt: (finding: ReviewFindingProposal) => string | undefined): ReviewFindingProposal[] {
  const used = new Set(closed.map(({ id }) => id))
  return findings.map((finding) => {
    const match = closed.find(({ id }) => id === problemId(finding))
    return match ? { ...finding, id: isStillClosed(finding, match, codeAt(finding)) ? match.id : numberId(findingFingerprint(finding), used) } : finding
  })
}
