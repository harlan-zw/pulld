import type { ReviewFindingProposal, SafeOutputProposal } from '../protocol.ts'
import type { ReviewReport } from './render.ts'
import type { StoredProblem } from './result.ts'
import type { OpenFinding } from './settle.ts'
import { indexDiffLines } from '../finding-scope.ts'
import { isBlockingFinding } from '../presets/scoring.ts'
import { splitDiffFiles } from '../review-diff.ts'
import { isListedFollowUpFinding } from '../review-format.ts'
import { fileToRead } from './warn.ts'

type Review = Extract<SafeOutputProposal, { type: 'post_review' }>

export interface FinishedReview {
  repository?: string
  headSha?: string
  review: Review
  open: readonly OpenFinding[]
  closed: readonly StoredProblem[]
  suggestUpdate?: boolean
  /** Missing when nobody counted them. */
  files?: number
  /** The review as one text, from a release that sent no list of findings. */
  prose?: string
  /** Built files that a rule left out. */
  skipped?: readonly string[]
  /** Text by outside people that the reviewer did not get. */
  leftOut?: string
  /** Why a person should look, when nobody has the diff. */
  caution?: string
  uncleared?: boolean
  autoMerge?: boolean
  /** The whole change, before any limit cut it. */
  diffText: string
  partial?: ReviewReport['partial']
  lostAnswer?: string
  linesOnly?: boolean
  checks?: ReviewReport['checks']
  /** The reviewer rates an older bug and a small remark apart, as Claude Code's own review does. */
  ownReview?: boolean
  /** Set when the reviewer read only the lines that came after `since`. */
  newLines?: ReviewReport['newLines']
  /** What an earlier full review said about the change. */
  about?: string
  /** The title of the pull request. A person has read it already. */
  title?: string
  moved?: string
  followed?: ReviewReport['followed']
  followedLeft?: number
  followFailed?: boolean
}

/** Turns a finished review into the few facts that a person needs. */
export function buildReviewReport(input: FinishedReview): ReviewReport {
  const { review, open, closed, diffText } = input
  const lines = indexDiffLines(diffText)
  const quoted = <T extends ReviewFindingProposal>(finding: T): T & { quote?: string } => {
    const quote = finding.path && finding.line ? lines.get(finding.path)?.lines.find(line => line.kind !== 'removed' && line.newLine === finding.line)?.text.trim() : undefined
    return quote ? { ...finding, quote } : finding
  }
  const listed = open.filter(isListedFollowUpFinding)
  // Other reviewers call many small findings "existing", so there the word proves nothing.
  const serious = (finding: ReviewFindingProposal) => finding.severity === 'critical' || finding.severity === 'high'
    || (input.ownReview === true && finding.scope === 'existing')
  const unreadable = splitDiffFiles(diffText).flatMap(({ path, section }) => path && /^(?:Binary files |GIT binary patch)/m.test(section) ? [path] : [])
  const doubt = doubtAbout(review, open.some(isBlockingFinding))
  // A reviewer who saw only new lines can describe only those.
  const change = input.newLines
    ? input.about
    : describesChange(review.body) && !repeatsTitle(review.body, input.title ?? '') ? review.body.trim() : undefined
  const skipped = input.skipped ?? []
  const read = fileToRead(diffText)
    ?? (skipped[0] ? { path: skipped[0], reason: `Pulldemon does not read built files, and ${skipped.length === 1 ? 'this one' : `${skipped.length} of them`} changed.` } : undefined)
  return {
    ...(input.repository ? { repository: input.repository } : {}),
    ...(input.headSha ? { headSha: input.headSha } : {}),
    problems: open.filter(isBlockingFinding).map(quoted),
    possible: listed.filter(serious).map(quoted),
    notes: listed.filter(finding => !serious(finding)),
    earlier: closed,
    ...(input.suggestUpdate ? { suggestUpdate: true } : {}),
    ...(read ? { read } : {}),
    ...(doubt ? { doubt } : {}),
    ...(change ? { change } : {}),
    files: input.files ?? 0,
    ...(input.newLines ? { newLines: input.newLines } : {}),
    ...(unreadable.length + skipped.length > 0 ? { unreadable: [...unreadable, ...skipped] } : {}),
    ...(input.prose !== undefined ? { prose: input.prose } : {}),
    ...(input.leftOut ? { leftOut: input.leftOut } : {}),
    ...(input.caution ? { caution: input.caution } : {}),
    ...(input.uncleared ? { uncleared: true } : {}),
    ...(input.autoMerge ? { autoMerge: true } : {}),
    ...(input.partial ? { partial: input.partial } : {}),
    ...(input.lostAnswer ? { lostAnswer: input.lostAnswer } : {}),
    ...(input.linesOnly ? { linesOnly: true } : {}),
    ...(input.checks ? { checks: input.checks } : {}),
    ...(input.moved ? { moved: input.moved } : {}),
    ...(input.followed?.length ? { followed: input.followed } : {}),
    ...(input.followedLeft ? { followedLeft: input.followedLeft } : {}),
    ...(input.followFailed ? { followFailed: true } : {}),
  }
}

/** A person decides if a change is wanted. A tool must never tell a teammate that their work is worthless. */
function doubtAbout(review: Review, hasProblems: boolean): string | undefined {
  if (review.scopeFit === 'WrongPremise')
    return 'It may solve the wrong problem.'
  if (review.visionFit === 'Misaligned')
    return 'It may not fit what this project is for.'
  if (review.worth === 0 || review.value === 0)
    return 'The reviewer saw no clear use for it.'
  return review.event === 'REQUEST_CHANGES' && !hasProblems ? 'The reviewer asked for changes and named no problem.' : undefined
}

/** Some reviewers put their result here instead. The first line of the comment says that already. */
function describesChange(body: string): boolean {
  const result = /^(?:no|one|two|three|several|\d+) (?:.+ )?(?:findings?|issues?|problems?|blockers?|defects?)\b|\b(?:lgtm|blocking|no findings|before merg(?:e|ing)|looks (?:good|clean|fine))\b/i
  return body.trim() !== '' && !result.test(body.trim())
}

/** Words that carry meaning, without endings, so that "runs exports" and "run export" are the same. */
function stems(text: string): Set<string> {
  const plain = text.replace(/^\w+(?:\([^)]*\))?!?:\s*/, '').toLowerCase()
  return new Set((plain.match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(word => !/^(?:a|an|and|are|be|by|change|for|from|in|is|it|its|now|of|on|or|pr|pull|request|so|that|the|this|to|was|when|with)$/.test(word))
    .map(word => word.replace(/(?:ing|ed|es|s)$/, '')))
}

function repeatsTitle(body: string, title: string): boolean {
  const known = stems(title)
  const said = stems(body)
  return said.size > 0 && [...said].every(word => known.has(word))
}
