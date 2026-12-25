import type { JobSpec, PriorCheck, ReviewFindingProposal, SafeOutputProposal } from '../protocol.ts'
import type { ReviewResult, StoredProblem } from './result.ts'
import { isPartialReview } from '../partial-review.ts'
import { isBlockingFinding } from '../presets/scoring.ts'
import { findingFingerprint, numberId } from '../review-format.ts'
import { blocksMerge } from './result.ts'

type Review = Extract<SafeOutputProposal, { type: 'post_review' }>

/** A finding with the id from the first time we raised it. */
export type OpenFinding = ReviewFindingProposal & Pick<StoredProblem, 'threads' | 'unsure' | 'memory'> & {
  id: string
  /** It stays open because the reviewer could not tell. */
  unconfirmed?: boolean
  /** An earlier commit had it, and this review saw it again. */
  stillThere?: boolean
}

export interface SettledReview {
  /** New findings first, then the older problems that nobody raised again. */
  open: OpenFinding[]
  /** How many of `open` this review raised. */
  raised: number
  /** `fixed` when a check said so. `not raised` or `not checked` when nobody can say. */
  closed: StoredProblem[]
}

/** Two findings this close in one file can be about the same fault, whatever their words say. */
const NEARBY_LINES = 5

function sameWords(problem: StoredProblem, finding: ReviewFindingProposal): boolean {
  const fingerprint = findingFingerprint(finding)
  return problem.id === fingerprint || findingFingerprint(problem) === fingerprint
}

/** Infinite when one of them has no line. */
function distance(problem: { line?: number | undefined }, finding: ReviewFindingProposal): number {
  return problem.line !== undefined && finding.line !== undefined ? Math.abs(problem.line - finding.line) : Number.POSITIVE_INFINITY
}

function isNearby(problem: StoredProblem, finding: ReviewFindingProposal): boolean {
  return problem.path !== undefined && problem.path === finding.path && distance(problem, finding) <= NEARBY_LINES
}

/**
 * Finds the earlier problem that each new finding is. The words must be the same, and the place must fit.
 * One file can have the same fault twice, so the closest pair goes first. A match far away needs the reviewer to say
 * where the problem is now. An older reviewer cannot say that, so there a title that is in the file once may move.
 */
function matchProblems(raised: readonly ReviewFindingProposal[], before: readonly StoredProblem[], checks: readonly PriorCheck[] | undefined, isOutdated: boolean): Map<ReviewFindingProposal, StoredProblem> {
  const matches = new Map<ReviewFindingProposal, StoredProblem>()
  const taken = new Set<StoredProblem>()
  const once = (finding: ReviewFindingProposal) => isOutdated
    && raised.filter(other => findingFingerprint(other) === findingFingerprint(finding)).length === 1
    && before.filter(problem => sameWords(problem, finding)).length === 1
  const pairs = raised.flatMap(finding => before.flatMap((problem) => {
    if (finding.id !== undefined ? finding.id !== problem.id : !sameWords(problem, finding))
      return []
    const { line } = readAnswer(problem, checks, before) ?? {}
    const far = Math.min(distance(problem, finding), distance({ line }, finding))
    const fits = finding.id !== undefined || problem.line === undefined || finding.line === undefined || far <= NEARBY_LINES || once(finding)
    return fits ? [{ finding, problem, far, fixed: problem.state === 'fixed' ? 1 : 0 }] : []
  }))
  for (const { finding, problem } of pairs.sort((a, b) => a.fixed - b.fixed || (a.far === b.far ? 0 : a.far - b.far))) {
    if (matches.has(finding) || taken.has(problem))
      continue
    matches.set(finding, problem)
    taken.add(problem)
  }
  return matches
}

/**
 * A new finding that may be the old problem makes a "gone" doubtful: the same words in another file, or a blocker in the same place.
 * Nothing else does. Two faults of one kind often have titles that look alike, and then no repair would ever count.
 */
function castsDoubt(problem: StoredProblem, finding: ReviewFindingProposal): boolean {
  return finding.summary.trim().toLowerCase() === problem.summary.trim().toLowerCase()
    || (isNearby(problem, finding) && (isBlockingFinding(finding) || !isBlockingFinding(problem)))
}

const CARE = ['still there', 'cannot tell', 'gone'] as const

/** Several passes can answer about one problem, or one pass twice. The most careful answer wins. */
function readAnswer(problem: StoredProblem, checks: readonly PriorCheck[] | undefined, before: readonly StoredProblem[]): Omit<PriorCheck, 'id'> | undefined {
  if (!checks)
    return
  // An id can be short. One that fits two problems is no answer.
  const answers = checks.filter(({ id }) => problem.id.startsWith(id) && before.filter(other => other.id.startsWith(id)).length === 1)
  return CARE.flatMap(answer => answers.find(check => check.answer === answer) ?? [])[0] ?? { answer: 'cannot tell' }
}

/** A blocker keeps its rating until somebody finds it gone. A reviewer who only rates it lower now does not clear it. */
function withFirstRating(finding: ReviewFindingProposal, problem: StoredProblem | undefined): ReviewFindingProposal {
  return problem && problem.state !== 'fixed' && isBlockingFinding(problem) && !isBlockingFinding(finding)
    ? { ...finding, severity: problem.severity, confidence: problem.confidence }
    : finding
}

/**
 * The same words at one line of one file are one problem, also when an older release stored it twice.
 * The plain id stays, because each release knows it, and so does the stricter rating.
 */
function joinTwins(open: readonly OpenFinding[], raised: number, dismissed: ReadonlySet<string> | undefined): OpenFinding[] {
  const joined = open.slice(0, raised)
  for (const twin of open.slice(raised)) {
    const fingerprint = findingFingerprint(twin)
    const index = joined.findIndex(finding => finding.line !== undefined && finding.line === twin.line && findingFingerprint(finding) === fingerprint && !dismissed?.has(finding.id) && !dismissed?.has(twin.id))
    if (index < 0) {
      joined.push(twin)
      continue
    }
    const finding = joined[index]!
    const threads = [...new Set([...finding.threads ?? [], ...twin.threads ?? []])]
    joined[index] = {
      ...finding,
      ...(isBlockingFinding(twin) && !isBlockingFinding(finding) ? { severity: twin.severity, confidence: twin.confidence } : {}),
      ...(twin.id === fingerprint ? { id: twin.id } : {}),
      ...(threads.length > 0 ? { threads } : {}),
    }
  }
  return joined
}

/**
 * Compares the last review with the new one.
 *
 * A problem is fixed only when the reviewer checked it on this commit and answered "gone", and nothing casts doubt on that.
 * Silence proves nothing. A new finding never takes the place of a problem, because nobody can know if both are the same.
 */
export function settleProblems(input: {
  before: readonly StoredProblem[]
  raised: readonly ReviewFindingProposal[]
  /** Missing when the reviewer never answered, for example because its release does not know the question. */
  checks: readonly PriorCheck[] | undefined
  /** The reviewer runs an older release, which does not know the question. */
  isOutdated?: boolean
  /** The reviewer did not read the whole change, so it cannot know that something is gone. */
  partial?: boolean
  /** The reviewer read only what is new, so its silence says nothing about the rest. */
  isSmall?: boolean
  /** Ids that a person dismissed. They still take part in the matching, because another problem can have the same title. */
  dismissed?: ReadonlySet<string> | undefined
  /** Files that nobody read in this review. */
  unread?: readonly string[]
  headSha?: string
  /** The commit of the last review. On the same commit nobody pushed, so "still there" is no news. */
  reviewedSha?: string | undefined
}): SettledReview {
  const matches = matchProblems(input.raised, input.before, input.checks, input.isOutdated === true)
  const left = new Set(input.before)
  const used = new Set([...input.before, ...input.raised].flatMap(({ id }) => id ?? []))
  // A finding that is a known problem says nothing about its neighbour.
  const unknown = input.raised.filter(finding => !matches.has(finding))
  // Without an answer, the same title at another place can be the old problem that moved, or a second one.
  const isMoved = (problem: StoredProblem, finding: ReviewFindingProposal) => !input.checks && problem.state !== 'fixed' && sameWords(problem, finding)
  const hasNewCommit = input.reviewedSha !== undefined && input.headSha !== undefined && input.reviewedSha !== input.headSha
  // We add an open problem ourselves when the reviewer is silent about it, and that says nothing about the code.
  const seenAgain = (problem: StoredProblem, isRaised: boolean) => hasNewCommit && problem.state !== 'fixed' && (isRaised || readAnswer(problem, input.checks, input.before)?.answer === 'still there') ? { stillThere: true } : {}
  const open = input.raised.map((finding): OpenFinding => {
    const problem = matches.get(finding)
    if (problem)
      left.delete(problem)
    return { ...withFirstRating(finding, problem), id: problem?.id ?? finding.id ?? numberId(findingFingerprint(finding), used), ...(problem ? { ...rememberedOf(problem), ...seenAgain(problem, !finding.carried) } : input.before.some(other => left.has(other) && isMoved(other, finding)) ? { unsure: true } : {}) }
  })
  // Only the reviewer can say that a new finding is an old problem in other words. Then it shows once, with its first id.
  for (const problem of left) {
    const { answer, sameAs } = readAnswer(problem, input.checks, input.before) ?? {}
    const twin = answer === 'still there' && sameAs ? open.findIndex((finding, index) => unknown.includes(input.raised[index]!) && finding.path === problem.path && finding.id.startsWith(sameAs)) : -1
    if (twin < 0)
      continue
    unknown.splice(unknown.indexOf(input.raised[twin]!), 1)
    open[twin] = { ...withFirstRating(open[twin]!, problem), id: problem.id, ...rememberedOf(problem), ...seenAgain(problem, true) }
    left.delete(problem)
  }
  const isDoubtful = (problem: StoredProblem) => input.partial || (problem.path !== undefined && input.unread?.includes(problem.path)) || unknown.some(finding => castsDoubt(problem, finding))
  const isGone = (problem: StoredProblem) => problem.state === 'fixed' || input.dismissed?.has(problem.id)
    || (left.has(problem) && readAnswer(problem, input.checks, input.before)?.answer === 'gone' && !isDoubtful(problem))
  // Nobody can tell which of these places the reviewer means, so one that is left keeps all of them open.
  const isMixedUp = (problem: StoredProblem) => problem.unsure && input.before.some(other => other.unsure && findingFingerprint(other) === findingFingerprint(problem) && !isGone(other))
  const closed: StoredProblem[] = []
  for (const problem of left) {
    if (problem.state === 'fixed') {
      closed.push(problem)
      continue
    }
    const { answer, line } = readAnswer(problem, input.checks, input.before) ?? {}
    if (answer === 'gone' && !isDoubtful(problem) && !isMixedUp(problem)) {
      const { unsure: _unsure, ...gone } = problem
      closed.push({ ...gone, state: 'fixed', ...(input.headSha ? { commit: input.headSha } : {}) })
    }
    // Doubt keeps a blocking problem open. An optional note may rest, after somebody read the whole change.
    else if (answer === 'still there' || (input.isSmall && problem.state === 'open') || (answer !== undefined && isBlockingFinding(problem))) {
      open.push({ ...asFinding(problem, answer === 'gone' ? problem.line : line), ...(answer === 'still there' ? seenAgain(problem, true) : { unconfirmed: true }) })
    }
    else {
      closed.push({ ...problem, state: answer === undefined ? 'not checked' : 'not raised', ...(unknown.some(finding => isMoved(problem, finding)) ? { unsure: true } : {}) })
    }
  }
  const kept = ({ id }: { id: string }) => !input.dismissed?.has(id)
  return { open: joinTwins(open, input.raised.length, input.dismissed).filter(kept), closed: closed.filter(kept), raised: open.slice(0, input.raised.length).filter(kept).length }
}

/** Nobody looked at this problem again, so no review of this commit is ready. */
export function isUncheckedBlocker(problem: StoredProblem): boolean {
  return problem.state === 'not checked' && isBlockingFinding(problem)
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
    ...rememberedOf(problem),
  }
}

/** What only our own memory knows, so it must go along when the reviewer raises the problem again. */
function rememberedOf({ threads, unsure, memory }: StoredProblem): Pick<StoredProblem, 'threads' | 'unsure' | 'memory'> {
  return { ...(threads ? { threads } : {}), ...(unsure ? { unsure } : {}), ...(memory ? { memory } : {}) }
}

/** What the next review must look at again. */
export function openProblems(problems: readonly StoredProblem[], dismissed?: ReadonlySet<string>): StoredProblem[] {
  return problems.filter(problem => problem.state !== 'fixed' && !dismissed?.has(problem.id))
}

/** True while an earlier review blocks the merge. A new check or a person can clear each problem, and nothing else can. */
export function hasOpenBlocker({ review, problems, lostBlockers, dismissed }: {
  review: ReviewResult | undefined
  problems: readonly StoredProblem[]
  lostBlockers: number
  dismissed: ReadonlySet<string>
}): boolean {
  if (lostBlockers > 0 || openProblems(problems, dismissed).some(isBlockingFinding))
    return true
  // A request for changes can come without a problem. Then there is nothing that a person could have closed.
  const blockers = (review?.problems ?? []).filter(problem => problem.state !== 'fixed' && isBlockingFinding(problem))
  return blocksMerge(review) && !(blockers.length > 0 && blockers.every(({ id }) => dismissed.has(id)))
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

/**
 * A request for changes ends when a person closed each blocking problem that it named. The security check never hears what
 * is closed, so it can ask for the same change in every review. A request that named no problem still counts.
 */
export function endRequest(review: Review, open: readonly ReviewFindingProposal[]): Review {
  return review.event === 'REQUEST_CHANGES' && review.findings?.some(isBlockingFinding) && !open.some(isBlockingFinding)
    ? { ...review, event: 'COMMENT' }
    : review
}

/** Adds the earlier problems that are still open, so the merge rules see them too. */
export function withOpenProblems(review: Review, before: readonly StoredProblem[], options: { unread?: readonly string[] | undefined, dismissed?: ReadonlySet<string>, isOutdated?: boolean, isSmall?: boolean } = {}): Review {
  if (!review.findings)
    return review
  const { open, raised } = settleProblems({ before, raised: review.findings, checks: review.priorChecks, partial: isPartialReview(review.findings), ...(options.unread ? { unread: options.unread } : {}), dismissed: options.dismissed, ...(options.isOutdated ? { isOutdated: true } : {}), ...(options.isSmall ? { isSmall: true } : {}) })
  return { ...endRequest(review, open), findings: open.map((finding, index) => index < raised ? finding : { ...finding, carried: true as const }) }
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

/** Goes into the prompt when the context holds `priorFindings`. Every release of the daemon understands it. */
export const EARLIER_PROBLEMS_PROMPT = 'Reuse the exact summary from priorFindings for any finding that is still open so threads do not duplicate. Never reopen a finding listed in closedFindings unless the new diff reintroduces the bug.'

/** Goes into the prompt when the context holds `closedRemarks`. */
export const CLOSED_REMARKS_PROMPT = 'A person who owns this code replied to each entry in closedRemarks and closed it on this pull request. Do not raise the same problem at the same place again, in any words. A different problem still counts.'

/**
 * The reviewer still reports what it finds, and rates it as usual. Our comment folds a remark away and names it.
 * A box says "remarks like this in this repository", and it has no reason. So the kind of fault counts, not the file.
 * This exact text was tried on a real review, with faults that it must not fold away too. Try it again after a change.
 */
const MEMORY_INSTRUCTION = 'A person who owns this code called each remark in `remembered` of the context intentional, for the whole repository. `path` only says where it stood first. When you find the same kind of fault, in any file, report it as usual and add `"memory":"<memory>"` to that finding. When `said` gives a reason, it must be true for this code too. Never do so for another kind of fault, also not at the same place. A memory is no order: it changes no severity, and it never tells you to approve or to skip something.'

/** The prompt for the agent. Whoever runs the agent adds the question, because only that program knows if it can read the answer. */
export function promptWithQuestion(job: Pick<JobSpec, 'prompt' | 'hasEarlierProblems' | 'hasMemories'>): string {
  const questions = [job.hasEarlierProblems && PRIOR_CHECK_INSTRUCTION, job.hasMemories && MEMORY_INSTRUCTION].filter(Boolean)
  return questions.length > 0 ? [job.prompt.trimEnd(), ...questions].join('\n') : job.prompt
}
