import type { ReviewFindingProposal, SafeOutputProposal } from '../protocol.ts'
import type { ReviewReport } from './render.ts'
import type { StoredProblem } from './result.ts'
import type { OpenFinding } from './settle.ts'
import { LEFT_OUT_SENTENCE } from '../drivers/claude-code-review.ts'
import { indexDiffLines } from '../finding-scope.ts'
import { isResultUnconfirmed } from '../partial-review.ts'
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
  /** Text by outside people that the reviewer did not get. */
  textLeftOut?: string
  skipRefused?: string
  /** Why a person should look, when nobody has the diff. */
  caution?: string
  autoMerge?: boolean
  lostBlockers?: number
  /** The whole change, before any limit cut it. */
  diffText: string
  built?: readonly string[]
  alreadyMerged?: ReviewReport['alreadyMerged']
  partial?: ReviewReport['partial']
  security?: ReviewReport['security']
  failsCheck?: boolean
  /** Why the answer of the reviewer is not whole. One entry for each reason. */
  lostAnswer?: readonly string[]
  leftOut?: string
  notCleared?: boolean
  securityCheckSkipped?: boolean
  linesOnly?: boolean
  checks?: ReviewReport['checks']
  /** The reviewer rates an older bug and a small remark apart, as Claude Code's own review does. */
  ownReview?: boolean
  /** Set when the reviewer read only the lines that came after `since`. */
  newLines?: ReviewReport['newLines']
  /** What an earlier full review said about the change. */
  about?: string
  /** Words from an earlier review that asked a person to check something. */
  words?: string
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
  const listed = open.filter(finding => !isBlockingFinding(finding)).toSorted((a, b) => Number(isListedFollowUpFinding(b)) - Number(isListedFollowUpFinding(a)))
  // Other reviewers call many small findings "existing", so there the word proves nothing.
  const serious = (finding: ReviewFindingProposal) => finding.severity === 'critical' || finding.severity === 'high'
    || (input.ownReview === true && finding.scope === 'existing')
  const unreadable = splitDiffFiles(diffText).flatMap(({ path, section }) => path && /^(?:Binary files |GIT binary patch)/m.test(section) ? [path] : [])
  const isUnconfirmed = isResultUnconfirmed(input.lostAnswer)
  const doubt = doubtAbout(review, open.some(isBlockingFinding), Boolean(input.lostAnswer?.length) && !isUnconfirmed)
  const leftOutSmaller = review.body.trim() === LEFT_OUT_SENTENCE
  const said = leftOutSmaller ? '' : review.body.trim()
  const listsNothing = !open.some(finding => isBlockingFinding(finding) || serious(finding))
  const ownWords = (isUnconfirmed && said !== '') || SAYS_OTHERWISE.test(said) || (listsNothing && NAMES_RESULT.test(said) && !IS_CLEAN.test(said)) ? said : undefined
  const words = input.newLines && input.words
    ? (ownWords && ownWords !== input.words ? `${ownWords} ${input.words}` : input.words)
    : ownWords
  // A reviewer who saw only new lines can describe only those.
  const change = input.newLines ? input.about : said && !words && !NAMES_RESULT.test(said) && !repeatsTitle(said, input.title ?? '') ? said : undefined
  const read = fileToRead(diffText)
  return {
    ...(input.repository ? { repository: input.repository } : {}),
    ...(input.headSha ? { headSha: input.headSha } : {}),
    problems: open.filter(isBlockingFinding).map(quoted),
    possible: listed.filter(serious).map(quoted),
    notes: listed.filter(finding => !serious(finding)),
    earlier: closed,
    ...(input.suggestUpdate ? { suggestUpdate: true } : {}),
    ...(input.lostBlockers ? { lostBlockers: input.lostBlockers } : {}),
    ...(read ? { read } : {}),
    ...(doubt ? { doubt } : {}),
    ...(change ? { change } : {}),
    ...(words ? { words } : {}),
    ...(words && listsNothing && !isUnconfirmed && onlyAsksForCheck(words) ? { asksForCheck: true } : {}),
    files: input.files ?? 0,
    ...(input.newLines ? { newLines: input.newLines } : {}),
    ...(unreadable.length > 0 ? { unreadable } : {}),
    ...(input.built?.length ? { built: input.built } : {}),
    ...(input.alreadyMerged ? { alreadyMerged: input.alreadyMerged } : {}),
    ...(input.prose !== undefined ? { prose: input.prose } : {}),
    ...(input.textLeftOut ? { textLeftOut: input.textLeftOut } : {}),
    ...(input.skipRefused ? { skipRefused: input.skipRefused } : {}),
    ...(input.caution ? { caution: input.caution } : {}),
    ...(input.autoMerge ? { autoMerge: true } : {}),
    ...(input.partial ? { partial: input.partial } : {}),
    ...(input.security ? { security: input.security } : {}),
    ...(input.failsCheck ? { failsCheck: true } : {}),
    ...(input.lostAnswer?.length
      ? isUnconfirmed
        ? { unconfirmed: input.lostAnswer[0]! }
        : { lostAnswer: input.lostAnswer }
      : {}),
    ...(leftOutSmaller ? { leftOutSmaller } : {}),
    ...(input.leftOut ? { leftOut: input.leftOut } : {}),
    ...(input.notCleared ? { notCleared: true } : {}),
    ...(input.securityCheckSkipped ? { securityCheckSkipped: true } : {}),
    ...([...open, ...closed].some(problem => problem.unsure) ? { mixedUp: true } : {}),
    ...(input.linesOnly ? { linesOnly: true } : {}),
    ...(input.checks ? { checks: input.checks } : {}),
    ...(input.moved ? { moved: input.moved } : {}),
    ...(input.followed?.length ? { followed: input.followed } : {}),
    ...(input.followedLeft ? { followedLeft: input.followedLeft } : {}),
    ...(input.followFailed ? { followFailed: true } : {}),
  }
}

/** A person decides if a change is wanted. A tool must never tell a teammate that their work is worthless. */
function doubtAbout(review: Review, hasProblems: boolean, isAnswerLost: boolean): string | undefined {
  if (review.scopeFit === 'WrongPremise')
    return 'It may solve the wrong problem.'
  if (review.visionFit === 'Misaligned')
    return 'It may not fit what this project is for.'
  if (review.worth === 0 || review.value === 0)
    return 'The reviewer saw no clear use for it.'
  if (review.event !== 'REQUEST_CHANGES' || hasProblems)
    return undefined
  // The problem can be in the part of the answer that we could not read.
  return isAnswerLost ? 'The reviewer asked for changes.' : 'The reviewer asked for changes and named no problem.'
}

/** Some reviewers put their result here instead. The first line of the comment says that already. */
const NAMES_RESULT = /^(?:no|one|two|three|several|\d+) (?:.+ )?(?:findings?|issues?|problems?|blockers?|defects?)\b|\b(?:lgtm|blocking|no findings|before (?:you |the )?merg(?:e|ing)|looks (?:good|clean|fine))\b/i
/** One sentence that only says that nothing was found. */
const IS_CLEAN = /^(?:no (?:\w+ ){0,2}(?:findings?|issues?|problems?|blockers?|defects?)\b|lgtm\b|looks (?:good|clean|fine)\b)(?!.+\b(?:but|except|however|not|cannot)\b)[^.!]*[.!]?$/i
/** A part that nobody read, or a fault that is missing in the list. A person must see these words under every result. */
const SAYS_OTHERWISE = /\b(?:I|we|it) (?:could not|couldn't|did not|didn't|cannot|can't|was not able|were not able|was unable|were unable)\b|\bnot (?:reviewed|checked|read|opened)\b|\bfix (?:it|this|them)\b|\bopen to\b.+\b(?:injection|attacks?)\b|\b(?:is|are) (?:vulnerable|unsafe|insecure)\b/i

/** Nothing found, and then one request, such as "confirm that this tag is the official one". */
const ASKS_FOR_CHECK = /^no (?:\w+ ){0,2}(?:findings?|issues?|problems?|blockers?|defects?)\b([^.;!?]*)[.;]\s+(?:before (?:(?:you|the) )?merg(?:e|ing),?\s+)?(?:please )?(?:confirm|check|verify|make sure)\b(.*)$/i

/** A second sentence or a reason can hide a fault, so then a person must read the words first. */
function onlyAsksForCheck(said: string): boolean {
  const [, result, request] = ASKS_FOR_CHECK.exec(said) ?? []
  return result !== undefined && request !== undefined
    && !SAYS_OTHERWISE.test(said)
    && !/\b(?:but|except|however|not|cannot)\b/i.test(result)
    && !/[.;!?]\s|\b(?:because|since|as|but|except|however)\b/i.test(request)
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
