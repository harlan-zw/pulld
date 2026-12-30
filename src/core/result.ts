import type { ReviewFindingSeverity, SafeOutputProposal } from '../protocol.ts'
import type { ReviewVerdict } from '../review-format.ts'
import type { FollowedProblem } from './follow.ts'
import { Buffer } from 'node:buffer'
import { isBlockingFinding } from '../presets/scoring.ts'
import { parseReviewClassification, VALID_SCOPE_FITS, VALID_VISION_FITS } from '../protocol.ts'

/**
 * The result of a review, stored out of sight in our own comment.
 * People read the visible words. Code reads this, so the words can change.
 */
/** Without a result, the next reader must look again, so nothing is stored. */
export function rememberChecks(state: string | undefined): Pick<ReviewResult, 'checks'> {
  return state === 'passed' || state === 'failed' || state === 'running' ? { checks: state } : {}
}

export const DEFERRED_REASONS = {
  spent: 'daily_budget',
  kept: 'daily_share',
  paused: 'paused',
  limit: 'plan_limit',
} as const

export interface ReviewResult {
  result: ReviewResultName
  /** Only a deferred review can name the reason the machine put it off. */
  deferredReason?: (typeof DEFERRED_REASONS)[keyof typeof DEFERRED_REASONS]
  /** The review did not read the whole change. It is never `ready`. */
  partial?: true
  /** The commit of a partial review whose check failed. A plan limit must not turn that check grey. */
  failedCommit?: string
  /** The commit that nobody reviewed, because its author asked for that or nobody needs it. Any other `skipped` result is nobody's choice. */
  skippedCommit?: string
  /** `docs`: only documentation changed. Without it, the author asked. */
  skippedFor?: 'docs'
  /** Why a person must look, when the result is `review` or `delicate`. */
  flag?: string
  value?: number
  risk?: 'Contained' | 'Reviewable' | 'Sensitive'
  riskReasons?: string[]
  /** What GitHub had said about the checks when this was written. */
  checks?: 'passed' | 'failed' | 'running'
  /** What the pull request does. A review that reads only new lines cannot know that, so it keeps this. */
  about?: string
  /** Words of an earlier review that asked a person to check something. A review of new lines cannot clear them. */
  words?: string
  /** The last review that read the whole change, and how many smaller ones came after it. */
  full?: { commit: string, since: number }
  /** How many reviews of this pull request finished, with this one. */
  reviews?: number
  /** A hash of the rules, settings and model that reviewed. Another hash asks for a full review. */
  settings?: string
  /** The commits that this review covers. `isSecurityChecked`: a separate security check read the change too. */
  covers?: { head: string, base: string, isSecurityChecked?: true }
  /** What the reviewer thinks of the change as a whole, before any problem counts. A review of new lines can only make it stricter. */
  judgement?: Pick<Extract<SafeOutputProposal, { type: 'post_review' }>, 'value' | 'worth' | 'visionFit' | 'scopeFit' | 'classification'>
  /** The run that writes this comment now. */
  runUrl?: string
  problems: StoredProblem[]
  /** Problems of other reviewers that a check found gone. Nobody pays to check them again. */
  followed?: FollowedProblem[]
  /** Problems left out to fit GitHub's size limit. */
  omitted?: number
  /** How many of those must be fixed before a merge. Until somebody checks them, no later review is ready. */
  lostBlockers?: number
  /** A separate review requested changes without naming a problem that a person can close. */
  requestWithoutFinding?: true
  /** The last finished review, while a later run writes the comment or a partial review did not clear its blocker. */
  previous?: ReviewResult
}

export interface StoredProblem {
  /** Fingerprint from the first time we raised it. It never changes, even when the wording does. */
  id: string
  severity: ReviewFindingSeverity
  confidence: number
  summary: string
  path?: string
  line?: number
  /** Why it matters, in one line. */
  why?: string
  fix?: string
  /** `not raised`: the reviewer could not tell. `not checked`: nobody looked. */
  /** The line in the same file that stops the fault now. */
  proofLine?: number
  state: 'open' | 'fixed' | 'not raised' | 'not checked'
  /** The commit on which a check found that it was gone. */
  commit?: string
  /** The id names only this problem. An older release gives one id to two problems with one title in a file. */
  exact?: true
  /** An older release mixed this place up with another one that has the same title. Both are gone, or none is. */
  unsure?: true
  /** Our comments on the lines of this problem. */
  threads?: number[]
  /** What a person said on another pull request, as the reviewer sees it. */
  memory?: string
}

/** The words that releases before the marker showed. They are the only record in an old comment. */
const WORDS = {
  'Ready': 'ready',
  'Review': 'review',
  'Delicate': 'delicate',
  'Blocked': 'blocked',
  'Changes needed': 'blocked',
  'Dismissal recommended': 'dismiss',
  'Reviewing': 'reviewing',
  'Waiting': 'waiting',
  'Deferred': 'deferred',
  'Skipped': 'skipped',
  'Error': 'error',
  'Review incomplete': 'incomplete',
  'Security pass incomplete': 'incomplete',
} as const

export type ReviewResultName = typeof WORDS[keyof typeof WORDS]

const NAMES: ReadonlySet<unknown> = new Set(Object.values(WORDS))
const FINISHED: ReadonlySet<ReviewResultName> = new Set(['ready', 'review', 'delicate', 'blocked', 'dismiss'])
const SEVERITIES: ReadonlySet<unknown> = new Set(['critical', 'high', 'medium', 'low'])
const STATES: ReadonlySet<unknown> = new Set(['open', 'fixed', 'not raised', 'not checked'])
const RISKS: ReadonlySet<unknown> = new Set(['Contained', 'Reviewable', 'Sensitive'])
/** Room for the marker beside the visible text, in encoded characters. */
export const MAX_MARKER_CHARS = 16_000

export function isFinished(review: ReviewResult): review is ReviewResult & { result: ReviewVerdict } {
  return FINISHED.has(review.result)
}

export function blocksMerge(review: ReviewResult | undefined): boolean {
  return review?.result === 'blocked' || review?.result === 'dismiss'
}

/** A retry keeps the failed check in the previous result until a review replaces it. */
export function hasFailedPartial(review: ReviewResult | undefined, headSha: string | undefined): boolean {
  return Boolean(headSha) && (review?.failedCommit === headSha || review?.previous?.failedCommit === headSha)
}

/** Check each review before combining its findings with another review's. */
export function hasRequestWithoutFinding(review: ReviewResult): boolean {
  return review.result === 'blocked' && (review.requestWithoutFinding === true
    || (!review.lostBlockers && !review.problems.some(problem => problem.state !== 'fixed' && isBlockingFinding(problem))))
}

// Plain base64 has no hyphen. A double hyphen can end an HTML comment.
function encode(name: string, value: unknown): string {
  return `<!-- pulld:${name}:v1:${Buffer.from(JSON.stringify(value), 'utf8').toString('base64')} -->`
}

/** Only the lines above the visible text count. Nothing below them can pretend to be a result. */
function decode(name: string, body: string): Record<string, unknown> | undefined {
  for (const line of body.trimStart().split(/\r?\n/)) {
    if (!/^<!-- pulld:[^>]+ -->$/.test(line.trim()))
      return
    const payload = new RegExp(`^<!-- pulld:${name}:v1:([a-z\\d+/]+=*) -->$`, 'i').exec(line.trim())?.[1]
    if (!payload)
      continue
    try {
      const value: unknown = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'))
      return isRecord(value) ? value : undefined
    }
    catch {
      // A damaged marker is the same as no marker. The caller reads the visible words instead.
      return
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseProblem(value: unknown): StoredProblem | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || !/^[a-f\d]{64}$/.test(value.id)
    || typeof value.summary !== 'string' || !value.summary
    || !SEVERITIES.has(value.severity) || typeof value.confidence !== 'number') {
    return
  }
  return {
    id: value.id,
    severity: value.severity as ReviewFindingSeverity,
    confidence: value.confidence,
    summary: value.summary,
    ...(typeof value.path === 'string' ? { path: value.path } : {}),
    ...(Number.isSafeInteger(value.line) ? { line: value.line as number } : {}),
    ...(Number.isSafeInteger(value.proofLine) ? { proofLine: value.proofLine as number } : {}),
    ...(typeof value.why === 'string' ? { why: value.why } : {}),
    ...(typeof value.fix === 'string' ? { fix: value.fix } : {}),
    state: STATES.has(value.state) ? value.state as StoredProblem['state'] : 'open',
    ...(typeof value.commit === 'string' ? { commit: value.commit } : {}),
    ...(value.exact === true ? { exact: true } : {}),
    ...(value.unsure === true ? { unsure: true } : {}),
    ...(typeof value.memory === 'string' && /^m[a-f\d]{8}$/.test(value.memory) ? { memory: value.memory } : {}),
    ...(Array.isArray(value.threads) ? { threads: value.threads.filter(id => Number.isSafeInteger(id)) } : {}),
  }
}

function parseFollowed(value: unknown): FollowedProblem | undefined {
  if (!isRecord(value) || value.state !== 'gone' || typeof value.id !== 'string' || !/^\d{1,20}$/.test(value.id))
    return
  const { id, author, url, path, problem, line, commit } = value
  if (typeof author !== 'string' || typeof url !== 'string' || !url.startsWith('https://') || typeof path !== 'string' || typeof problem !== 'string')
    return
  return { id, author, url, path, problem, state: 'gone', ...(typeof line === 'number' ? { line } : {}), ...(typeof commit === 'string' ? { commit } : {}) }
}

function isCommit(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f\d]{40}$/i.test(value)
}

function parseCoverage({ covers, judgement }: Record<string, unknown>): Pick<ReviewResult, 'covers' | 'judgement'> {
  const { value, worth, visionFit, scopeFit, classification: raw } = isRecord(judgement) ? judgement : {}
  const classification = raw === undefined ? undefined : parseReviewClassification(raw)
  return {
    ...(isRecord(covers) && isCommit(covers.head) && isCommit(covers.base) ? { covers: { head: covers.head, base: covers.base, ...(covers.isSecurityChecked === true ? { isSecurityChecked: true } : {}) } } : {}),
    ...(isRecord(judgement)
      ? { judgement: {
          ...(Number.isSafeInteger(value) ? { value: value as number } : {}),
          ...(Number.isSafeInteger(worth) && Number(worth) >= 0 && Number(worth) <= 5 ? { worth: worth as 0 | 1 | 2 | 3 | 4 | 5 } : {}),
          ...(VALID_VISION_FITS.has(visionFit as never) ? { visionFit: visionFit as never } : {}),
          ...(VALID_SCOPE_FITS.has(scopeFit as never) ? { scopeFit: scopeFit as never } : {}),
          ...(classification?._tag === 'Ok' ? { classification: classification.value } : {}),
        } }
      : {}),
  }
}

function isFullReview(value: unknown): value is { commit: string, since: number } {
  return isRecord(value) && typeof value.commit === 'string' && /^[a-f\d]{40}$/i.test(value.commit) && Number.isSafeInteger(value.since) && Number(value.since) >= 0
}

function parseResult(value: Record<string, unknown>): ReviewResult | undefined {
  if (!NAMES.has(value.result))
    return
  const previous = isRecord(value.previous) ? parseResult({ ...value.previous, previous: undefined }) : undefined
  const deferredReason = value.result === 'deferred' ? Object.values(DEFERRED_REASONS).find(reason => reason === value.deferredReason) : undefined
  return {
    result: value.result as ReviewResultName,
    ...(deferredReason ? { deferredReason } : {}),
    ...(value.requestWithoutFinding === true ? { requestWithoutFinding: true } : {}),
    ...(value.partial === true ? { partial: true } : {}),
    ...(/^[a-f\d]{40}$/i.test(String(value.failedCommit)) ? { failedCommit: String(value.failedCommit) } : {}),
    ...(/^[a-f\d]{40}$/i.test(String(value.skippedCommit)) ? { skippedCommit: String(value.skippedCommit) } : {}),
    ...(value.skippedFor === 'docs' ? { skippedFor: value.skippedFor } : {}),
    ...(typeof value.flag === 'string' ? { flag: value.flag } : {}),
    ...(Number.isSafeInteger(value.value) ? { value: value.value as number } : {}),
    ...(RISKS.has(value.risk) ? { risk: value.risk as NonNullable<ReviewResult['risk']> } : {}),
    ...(Array.isArray(value.riskReasons) ? { riskReasons: value.riskReasons.filter(reason => typeof reason === 'string') } : {}),
    ...(value.checks === 'passed' || value.checks === 'failed' || value.checks === 'running' ? { checks: value.checks } : {}),
    ...(typeof value.about === 'string' ? { about: value.about } : {}),
    ...(typeof value.words === 'string' ? { words: value.words } : {}),
    ...(isFullReview(value.full) ? { full: { commit: value.full.commit, since: value.full.since } } : {}),
    ...(Number.isSafeInteger(value.reviews) && Number(value.reviews) > 0 ? { reviews: value.reviews as number } : {}),
    ...(typeof value.settings === 'string' && /^[a-f\d]{64}$/.test(value.settings) ? { settings: value.settings } : {}),
    ...parseCoverage(value),
    ...(typeof value.runUrl === 'string' ? { runUrl: value.runUrl } : {}),
    problems: Array.isArray(value.problems) ? value.problems.map(parseProblem).filter(problem => problem !== undefined) : [],
    ...(Array.isArray(value.followed) ? { followed: value.followed.map(parseFollowed).filter(problem => problem !== undefined) } : {}),
    ...(Number.isSafeInteger(value.omitted) ? { omitted: value.omitted as number } : {}),
    ...(Number.isSafeInteger(value.lostBlockers) ? { lostBlockers: value.lostBlockers as number } : {}),
    ...(previous ? { previous } : {}),
  }
}

export function readResultMarker(body: string): ReviewResult | undefined {
  const stored = decode('result', body)
  return stored && parseResult(stored)
}

/** One inline comment about one problem carries that problem. */
export function readProblemMarker(body: string): StoredProblem | undefined {
  return parseProblem(decode('problem', body))
}

export function formatProblemMarker(problem: StoredProblem): string {
  return encode('problem', problem)
}

/** What a person decided about one finding. It stands in our own reply to them, so GitHub is the only place that keeps it. */
export interface StoredDecision {
  /** The id of the finding. */
  id: string
  /** Our comment that started the thread, or the pull request of a ticked box. A copy in another place counts for nothing. */
  thread: number
  /** `dismissed` comes from the box. */
  decision: typeof DECISIONS[number]
  /** The login of the person. */
  by?: string | undefined
  /** What the box was about. A thread shows its own problem. */
  problem?: StoredProblem | undefined
  /** What we fold away on the next pull requests of this repository. */
  remember?: { said?: string | undefined, remark: string, path?: string | undefined } | undefined
}
const DECISIONS = ['on purpose', 'not a problem', 'not now', 'dismissed', 'open again'] as const

export function formatDecisionMarker(decision: StoredDecision): string {
  return encode('decision', decision)
}

export function readDecisionMarker(body: string): StoredDecision | undefined {
  const { id, thread, decision: name, by, problem, remember } = decode('decision', body) ?? {}
  const decision = DECISIONS.find(known => known === name)
  return typeof id === 'string' && /^[a-f\d]{64}$/.test(id) && Number.isSafeInteger(thread) && decision
    ? { id, thread: thread as number, decision, ...(/^[\w-]{1,40}$/.test(String(by)) ? { by: String(by) } : {}), problem: parseProblem(problem), remember: isRecord(remember) ? { remark: String(remember.remark), ...(remember.said !== undefined ? { said: String(remember.said) } : {}), ...(typeof remember.path === 'string' ? { path: remember.path } : {}) } : undefined }
    : undefined
}

/** What a later review misses least goes first: a fixed problem, then an optional note. A blocker goes last. */
function weight(problem: StoredProblem): number {
  return problem.state === 'fixed' ? 0 : isBlockingFinding(problem) ? 2 : 1
}

function withoutLeastProblem(review: ReviewResult): ReviewResult {
  const lowest = Math.min(...review.problems.map(weight))
  const at = review.problems.findLastIndex(problem => weight(problem) === lowest)
  return {
    ...review,
    ...(at >= 0 ? { problems: review.problems.toSpliced(at, 1) } : {}),
    ...(at >= 0 && lowest > 0 ? { omitted: (review.omitted ?? 0) + 1 } : {}),
    ...(at >= 0 && lowest === 2 ? { lostBlockers: (review.lostBlockers ?? 0) + 1 } : {}),
    ...(review.previous ? { previous: withoutLeastProblem(review.previous) } : {}),
  }
}

function withoutLongText(review: ReviewResult): ReviewResult {
  return {
    ...review,
    problems: review.problems.map(({ why: _why, fix: _fix, ...problem }) => problem),
    ...(review.previous ? { previous: withoutLongText(review.previous) } : {}),
  }
}

/** Drops the longer text first, then one problem after the other, until the marker fits. It counts what it drops. */
export function formatResultMarker(review: ReviewResult): string {
  const { followed = [], ...rest } = review
  const gone = followed.filter(problem => problem.state === 'gone')
  let fitted: ReviewResult = gone.length > 0 ? { ...rest, followed: gone } : rest
  let marker = encode('result', fitted)
  // Without this list, the next review only checks those threads once more.
  if (marker.length > MAX_MARKER_CHARS && gone.length > 0) {
    fitted = rest
    marker = encode('result', fitted)
  }
  if (marker.length > MAX_MARKER_CHARS) {
    fitted = withoutLongText(fitted)
    marker = encode('result', fitted)
  }
  while (marker.length > MAX_MARKER_CHARS && (fitted.problems.length > 0 || fitted.previous?.problems.length)) {
    fitted = withoutLeastProblem(fitted)
    marker = encode('result', fitted)
  }
  return marker
}

/** What a visible result line meant before the marker. */
export function resultFromWords(headline: string | undefined): ReviewResult | undefined {
  if (!headline)
    return
  const word = headline.split(' · ')[0]!
  // A running review puts the commit right after the word.
  const result = Object.hasOwn(WORDS, word) ? WORDS[word as keyof typeof WORDS] : /^Reviewing\b/.test(word) ? 'reviewing' : undefined
  if (!result)
    return
  // The score is the last field.
  const value = / · V(100|[1-9]?\d)$/.exec(headline)?.[1]
  // An older release can say how many there were without naming them.
  const blockers = / · (\d+) issues? to fix before merge\b/.exec(headline)?.[1]
  return { result, ...(value ? { value: Number(value) } : {}), problems: [], ...(blockers ? { lostBlockers: Number(blockers) } : {}) }
}
