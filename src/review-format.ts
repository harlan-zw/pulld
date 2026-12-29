import type { FollowedProblem } from './core/follow.ts'
import type { NotReviewed } from './core/render.ts'
import type { ReviewResult, ReviewResultName, StoredProblem } from './core/result.ts'
import type { ReviewBrand, ReviewBranding } from './license.ts'
import type { MergeRiskFloorResult } from './presets/merge-risk.ts'
import type {
  ReviewCommentItem,
  ReviewFindingProposal,
  ReviewScopeFit,
  ReviewValueSignals,
  ReviewVisionFit,
  ReviewWorthTier,
  SafeOutputProposal,
} from './protocol.ts'
import { createHash } from 'node:crypto'
import { renderNotReviewed, renderReviewLabel } from './core/render.ts'
import { blocksMerge, formatProblemMarker, formatResultMarker, isFinished, readProblemMarker, readResultMarker, resultFromWords } from './core/result.ts'
import { isUncheckedBlocker } from './core/settle.ts'
import { formatActionCheckbox } from './interactive-controls.ts'
import { isReviewBrand } from './license.ts'
import { isPartialReview, UNCONFIRMED } from './partial-review.ts'
import {
  hasAdvisoryFindingRisk,
  isBlockingFinding,
  resolvePullRequestValue,
  sanitizeConfidence,
  sanitizeValue,
  sortReviewFindings,
  valueBand,
  worthToValue,
} from './presets/scoring.ts'
import { reviewContextSection } from './review-context.ts'

export type StatusDot = 'work' | 'ready' | 'act' | 'done'

const STATUS_DOTS: Record<StatusDot, string> = {
  work: '⚪',
  ready: '🟢',
  act: '🟠',
  done: '🟣',
}

/** Non-blocking findings below this confidence (or with `low` severity) are counted only, never listed or threaded. */
export const FOLLOW_UP_CONFIDENCE_FLOOR = 60

/** True when a non-blocking finding should be listed in the overview and eligible for an inline thread. */
export function isListedFollowUpFinding(finding: Pick<ReviewFindingProposal, 'severity' | 'confidence'>): boolean {
  if (isBlockingFinding(finding))
    return false
  return finding.severity !== 'low' && sanitizeConfidence(finding.confidence) >= FOLLOW_UP_CONFIDENCE_FLOOR
}

/** Maximum comment body size GitHub accepts, in characters. */
export const GITHUB_BODY_LIMIT = 65_536

const MAX_LINE_CHARS = 240
const MARKER_FRAGMENT_PATTERN = /<!--|-->|🤖/g
const OPTIONAL_FOLLOW_UP_PREFIX = /^(?:(?:optional follow-up[.:]|as an optional follow-up,)\s*)+/i
const REPOSITORY_PATTERN = /^[\w.-]+\/[\w.-]+$/
const SHA_PATTERN = /^[a-f\d]{6,64}$/i
const FINDING_MARKER_REGEX = /<!--\s*pulld:finding:([a-f\d]{64})\s*-->/gi
const DISMISSED_MARKER_REGEX = /<!--\s*pulld:dismissed:([a-f\d]{64})\s*-->/gi
const REVIEWED_SHA_MARKER_REGEX = /^<!--\s*pulld:reviewed-sha:([0-9a-f]{7,40})\s*-->$/i
const REVIEWED_BASE_MARKER_REGEX = /^<!--\s*pulld:reviewed-base:([^\s<>]+)\s*-->$/i
const REPAIR_LINEAGE_MARKER_REGEX = /<!--\s*pulld:repair-round:(\d{1,4})(?::([a-f\d,]*))?\s*-->/i
const OBSERVE_SHADOW_MARKER_REGEX = /<!--\s*pulld:observe-shadow:(\{[^>]+\})\s*-->/i
const SHA256_HEX_REGEX = /^[a-f\d]{64}$/i
export const MAX_REPAIR_LINEAGE_FINGERPRINTS = 50
export const MAX_REPAIR_LINEAGE_ROUND = 1000
const ACTION_FINGERPRINT_LINE_REGEX = /<!--\s*pulld:action:(?:fix|file-issue|dismiss):([\w.-]{1,128})\s*-->/i
const ACTION_MARKER_ANY_REGEX = /<!--\s*pulld:action:/i
const INDENTED_CHECKBOX_PREFIX_REGEX = /^\s*[-*]\s+\[[ x]\]\s/i
const FOLLOW_UP_HEAD_REGEX = /^-\s+`(?:critical|high|medium|low)\s*·\s*\d+%`\s+(\S.*)$/
const FOLLOW_UP_LOCATION_SUFFIX_REGEX = /\s+·\s+(\[`[^`]+`\]\(https:\/\/github\.com\/[^)]+\)|`[^`]+`\s+\(base\))$/
const VISIBLE_BLOCKER_REGEX = /^\d+\. \*\*(?<summary>.+?)\*\* `(?<severity>critical|high|medium|low) · (?<confidence>\d{1,3})%`/
const VISIBLE_FOLLOW_UP_REGEX = /^- `(?<severity>critical|high|medium|low) · (?<confidence>\d{1,3})%` (?<summary>\S.*)$/
const FINDING_LINK_REGEX = /\[`[^`]+`\]\(https:\/\/github\.com\/[^/)]+\/[^/)]+\/blob\/[a-f\d]+\/([^)#]+)(?:#L(\d+))?\)/
const BLOCKING_HEAD_REGEX = /^\d+\.\s+\*\*(.+?)\*\*\s+`(?:critical|high|medium|low)\s*·\s*\d+%`/
const BLOCKING_LOCATION_PREFIX_REGEX = /^(\[`[^`]+`\]\(https:\/\/github\.com\/[^)]+\)|`[^`]+`\s+\(base\))(?:\s+·\s+(\S.*))?$/
const STATUS_HEADLINE_REGEX = /^[⚪🟢🟠🟣🔴]\s+\*\*/u
const LEADING_PULLD_MARKER_REGEX = /^<!--\s*pulld:[^>]+-->$/
const RESOLVED_HEADER_LINE_REGEX = /^🟢\s+\*\*Fixed in\b/u
const FINDING_STATUS_LINE_REGEX = /^[🟠⚪]\s+\*\*(.+?)\*\*(\s+·.*)?$/u
const STRUCK_STATUS_LINE_REGEX = /^~~(.+)~~(\s+·[^~]*)?$/
export const PREVIOUS_HEADLINE_REGEX = /<sub>Previous:[\t ]*([^\t <\r\n][^<\r\n]*)<\/sub>/i
const BLOCKS_MERGE_SUFFIX_REGEX = /\s*·\s*(?:blocks merge\b|Fix before you merge$)/gi

/** Our comment lost them, and no thread holds them. */
export function describeLostBlockers(count: number): string {
  const [problems, checked] = count === 1 ? ['1 problem', 'it was'] : ['some problems', 'they were']
  return `We lost ${problems} of an earlier review and cannot tell if ${checked} checked again. If every earlier problem is fixed, delete this comment and start a new review.`
}

/** Shown when the release that reviewed cannot check earlier problems. The first release that asks about them is 0.30.1. */
export const UPDATE_HINT = 'Update Pulldemon on the machine that runs your reviews to 0.30.1.'
const MAX_CLOSED_LINES = 10
const CLOSED_LABELS = { 'open': 'Still open', 'fixed': 'Fixed', 'not raised': 'Not raised again', 'not checked': 'Not checked on this commit' } as const
const SECTION_OVERHEAD = 400
const FIT_NOTES_RESERVE = 200
const BODY_SAFETY_MARGIN = 64

export type ReviewFindingScope = 'change' | 'existing' | 'unknown'

const FOLLOW_UP_GROUPS: readonly ReviewFindingScope[] = ['change', 'existing', 'unknown']

export interface ReviewFooterOptions {
  backend?: string
  model?: string
  runUrl?: string
  policyUrl?: string
  disclosure?: string
  commitLinkText?: string
  includeMergeNote?: boolean
  commands?: readonly string[]
}

export type IssueTriageOutcome = 'ready' | 'needs_info' | 'needs_spec' | 'duplicate'

export interface IssueTriageCommentInput {
  outcome: IssueTriageOutcome
  duplicateOf?: number
  worth?: number
  ease?: number
  summary?: string
  questions?: readonly string[]
  plan?: string
  showImplementCheckbox?: boolean
  runUrl?: string
  policyUrl?: string
  disclosure?: string
}

export interface ReviewRiskFlag {
  kind: 'delicate' | 'review'
  label: string
  reason?: string
}

/** A review that did not cover the whole change. It shows its findings, but it is never Ready and its commit is never reused. */
export interface PartialReview {
  reason: string
  /** What is missing from the reviewer's answer, one entry for each part. */
  unreadParts?: readonly string[]
  /** Why nobody reviewed the whole change. Missing when only the answer has a gap. */
  gap?: string
  /** Set when this review fails the check of its commit. */
  failedCommit?: string
  /** Set when only the separate security check is missing, with its cause. The reviewer read the whole change. */
  security?: { cause?: string }
  /** Changed files that did not fit in the review. */
  omittedFiles?: readonly string[]
  /** The headline of an earlier review that blocked. A partial review does not clear it. */
  previousBlocked?: string
  /** The stored result behind that headline. */
  previousReview?: ReviewResult
  /** Set when a later run can finish the review. */
  retry?: ReviewRetry
}

const MAX_LISTED_OMITTED_FILES = 10

const PARTIAL_REVIEW_LEAD = '**Partial review.**'
export const NOT_CLEARED_LINE = 'An earlier review blocked this pull request. This review does not clear it.'

/** Says why a review is partial, and names the files that a person still has to read. */
export function describePartialReview(partial: PartialReview): string {
  const files = [...new Set(partial.omittedFiles ?? [])]
  return `${cleanLongLine(partial.reason).replace(/[.\s]+$/, '')}.${files.length > 0 ? ` Left out: ${listFiles(files)}.` : ''}`
}

function listFiles(files: readonly string[]): string {
  const listed = files.slice(0, MAX_LISTED_OMITTED_FILES).map(file => `\`${cleanLine(file).replaceAll('`', '')}\``).join(', ')
  return files.length > MAX_LISTED_OMITTED_FILES ? `${listed} and ${plural(files.length - MAX_LISTED_OMITTED_FILES, 'more file')}` : listed
}

/** Says that nothing proves a full look at a large change. `files` are the ones with a line that we did not see. */
export function describeUnprovenRead(reader: 'reviewer' | 'security check', files: readonly string[]): string {
  return `We could not confirm that ${reader === 'reviewer' ? 'all of it was read' : `the ${reader} read all of it`}.${files.length > 0 ? ` Not read in full: ${listFiles(files)}.` : ''}`
}

const MAX_LISTED_UNREAD_PARTS = 10

/** Names each part of the answer that nobody could read, one on each line. */
export function listUnreadParts({ unreadParts = [] }: PartialReview): string[] {
  const more = unreadParts.length - MAX_LISTED_UNREAD_PARTS
  return [
    ...unreadParts.slice(0, MAX_LISTED_UNREAD_PARTS).map(part => `- ${cleanLongLine(part)}`),
    ...(more > 0 ? [`- ${plural(more, 'more part')} ${more === 1 ? 'is' : 'are'} not shown.`] : []),
  ]
}

/** A partial review does not clear a blocker, so it keeps the result that the earlier comment holds. */
export function keepEarlierBlocker(partial: PartialReview, earlierOverview: string | undefined): PartialReview {
  const previousReview = earlierOverview === undefined ? undefined : readFinishedReview(earlierOverview)
  return previousReview && blocksMerge(previousReview)
    ? { ...partial, previousBlocked: extractStatusHeadline(earlierOverview!) ?? 'Blocked', previousReview }
    : partial
}

const UNREAD_FILE_LABEL = 'file not read'
export const UNCHECKED_PROBLEM_LABEL = 'earlier problem not checked'

/** Names files that a rule left out, in one line. */
export function describeUnreadFiles(files: readonly string[], reason: 'built file' | 'generated file' | 'ignored by this repository' | 'may hold a secret'): string | undefined {
  if (files.length === 0)
    return undefined
  return `Not read: ${listFiles(files)} (${files.length === 1 ? reason : reason.replace('file', 'files')}).`
}

/** The security check reads a change that has no known problem left. A person must know that it still has to run. */
export function describeSkippedSecurityCheck(verdict: string): string {
  return `The separate security check did not run.${verdict === 'blocked' ? ' It runs when these problems are fixed.' : ''}`
}

/** A review that missed a file always asks for a person, so no renderer can call it Ready. */
function partialRiskFlag(input: { riskFlag?: ReviewRiskFlag, partial?: PartialReview, notRead?: string, closedProblems?: readonly StoredProblem[], lostBlockers?: number, asksPerson?: boolean }): ReviewRiskFlag | undefined {
  if (input.riskFlag)
    return input.riskFlag
  if (input.partial)
    return { kind: 'review', label: 'partial review' }
  if (input.notRead)
    return { kind: 'review', label: UNREAD_FILE_LABEL }
  if (input.lostBlockers || input.closedProblems?.some(isUncheckedBlocker))
    return { kind: 'review', label: UNCHECKED_PROBLEM_LABEL }
  return input.asksPerson ? { kind: 'review', label: 'a person must look' } : undefined
}

/**
 * Reads the blocking headline that a partial review did not clear.
 * Reviewer text can imitate these lines, so a comment that names a reviewed commit never counts.
 */
export function extractUnclearedHeadline(overviewBody: string): string | undefined {
  if (extractReviewedSha(overviewBody))
    return undefined
  const lines = overviewBody.split(/\r?\n/)
  const at = lines.indexOf(NOT_CLEARED_LINE)
  return at < 0 ? undefined : /^<sub>Previous: ([^<]+)<\/sub>$/.exec(lines[at + 2] ?? '')?.[1]
}

function partialReviewLines(partial: PartialReview | undefined, blocked: boolean): string[] {
  if (!partial)
    return []
  const earlier = !blocked && partial.previousBlocked
    ? [NOT_CLEARED_LINE, '', `<sub>Previous: ${cleanLine(partial.previousBlocked)}</sub>`, '']
    : []
  const parts = listUnreadParts(partial)
  const text = describePartialReview(partial)
  // "Partial review. Claude finished" would contradict itself.
  const headline = text.startsWith(UNCONFIRMED) ? `**${UNCONFIRMED}**${text.slice(UNCONFIRMED.length)}` : `${PARTIAL_REVIEW_LEAD} ${text}`
  return [headline, '', ...parts, ...(parts.length > 0 ? [''] : []), ...earlier]
}

/** Only the human-facing headline changes. Merge and security checks still use the sensitive floor. */
export function patchReleaseReviewFlag(
  floor: MergeRiskFloorResult,
  review: Extract<SafeOutputProposal, { type: 'post_review' }> | undefined,
): ReviewRiskFlag | undefined {
  const version = floor.packagePatchVersion
  const classification = review?.classification
  if (!version || floor.hasProtectedPaths || !review || review.findings?.length !== 0
    || review.event === 'REQUEST_CHANGES' || review.worth === 5
    || (review.scopeFit && review.scopeFit !== 'Focused') || (review.visionFit && review.visionFit !== 'Aligned')
    || (classification && (classification.risk.level !== 'low' || classification.architecture.status !== 'preserved'
      || classification.decisions.needsHuman || classification.decisions.hasUnverifiedAssumptions))) {
    return
  }
  return {
    kind: 'review',
    label: 'patch release',
    reason: `Only package versions changed. Confirm the packages included in ${version} before release.`,
  }
}

export interface ReviewScoreBreakdown {
  worth?: ReviewWorthTier
  value?: number
  rawValue?: number
  valueSignals?: ReviewValueSignals
  valueAdjustments?: readonly string[]
  visionFit?: ReviewVisionFit
  scopeFit?: ReviewScopeFit
  easeFloor?: number
  risk?: 'Contained' | 'Reviewable' | 'Sensitive'
  riskReasons?: readonly string[]
  preset?: string
  model?: string
  backend?: string
  runUrl?: string
}

export interface RepairLineageState {
  /** Number of automatic repair rounds already dispatched for this pull request. */
  repairRound: number
  /** Normalized 64-char sha256 fingerprints of blocking findings from prior repair rounds. */
  priorBlockingFingerprints: string[]
}

type IdentifiedFinding = ReviewFindingProposal & { id?: string } & Pick<StoredProblem, 'threads' | 'unsure'>

export interface CanonicalReviewInput extends ReviewBranding {
  reviewContext?: string[]
  repository?: string
  headSha?: string
  reviewedBaseSha?: string
  baseRef?: string
  prNumber: number
  /** `id` keeps the first fingerprint of a finding that came back with other words. */
  findings: readonly IdentifiedFinding[]
  worth?: ReviewWorthTier
  value?: number
  valueSignals?: ReviewValueSignals
  valueAdjustments?: readonly string[]
  visionFit?: ReviewVisionFit
  scopeFit?: ReviewScopeFit
  riskFlag?: ReviewRiskFlag
  /** True when the reviewer explicitly emitted `REQUEST_CHANGES`, even with an empty findings list. */
  changesRequested?: boolean
  scoreBreakdown?: ReviewScoreBreakdown
  autoMergeEnabled?: boolean
  summaryNote?: string
  /** Set when the reviewer found only small problems and left them out. */
  leftOutSmaller?: boolean
  backend?: string
  model?: string
  runUrl?: string
  policyUrl?: string
  disclosure?: string
  commands?: readonly string[]
  /** Earlier problems that are no longer open, with the reason. */
  closedProblems?: readonly StoredProblem[]
  /** Problems of other reviewers. The marker keeps those that are gone. */
  followed?: readonly FollowedProblem[]
  /** What the next review needs to know. Nobody sees it. */
  memory?: Pick<ReviewResult, 'about' | 'words' | 'checks' | 'full' | 'reviews' | 'settings' | 'covers' | 'judgement'>
  /** Blocking problems of an earlier review that our comment lost, and that nobody found again. */
  lostBlockers?: number
  /** An older release reviewed, so nobody checked the earlier problems. Say so once. */
  suggestUpdate?: boolean
  showControls?: boolean
  dismissedFingerprints?: ReadonlySet<string>
  repairLineage?: RepairLineageState
  observeShadow?: ObserveShadowMarkerState
  /** Omit the `pulld:reviewed-sha` marker so unverified reviews cannot be reused to skip later runs. */
  omitReviewedShaMarker?: boolean
  partial?: PartialReview
  /** Names the files that a rule left out of the review. Such a review is never Ready. */
  notRead?: string
  /** The words of the comment ask a person for something, so the result must not say more. */
  asksPerson?: boolean
  /** The change needs a separate security check, which did not run because of the problems in this review. */
  securityCheckSkipped?: boolean
}

export interface LegacyReviewInput extends ReviewBranding {
  /** Problems of earlier reviews. This text says nothing about them. */
  closedProblems?: readonly StoredProblem[]
  lostBlockers?: number
  reviewContext?: string[]
  repository?: string
  headSha?: string
  reviewedBaseSha?: string
  baseRef?: string
  prNumber: number
  event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'
  body: string
  comments?: readonly ReviewCommentItem[]
  backend?: string
  model?: string
  runUrl?: string
  policyUrl?: string
  disclosure?: string
  commands?: readonly string[]
  riskFlag?: ReviewRiskFlag
  repairLineage?: RepairLineageState
  /** Omit the `pulld:reviewed-sha` marker so unverified reviews cannot be reused to skip later runs. */
  omitReviewedShaMarker?: boolean
  partial?: PartialReview
  /** Names the files that a rule left out of the review. Such a review is never Ready. */
  notRead?: string
  /** The words of the comment ask a person for something, so the result must not say more. */
  asksPerson?: boolean
  /** The change needs a separate security check, which did not run because of the problems in this review. */
  securityCheckSkipped?: boolean
}

export interface InlineFindingRenderOptions {
  headSha?: string
  disclosure?: string
}

function cleanLongLine(value: string): string {
  return value
    // Normalize line endings (including lone \r) to spaces BEFORE stripping control characters
    // so rendering never deletes \r and reconstructs tokens that were separated during scrubbing.
    .replaceAll(/[\r\n]/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replaceAll(/[\u0000-\u0008\v\f\u000E-\u001F\u007F]/g, '')
    .replaceAll(MARKER_FRAGMENT_PATTERN, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim()
}

function cleanLine(value: string): string {
  return cleanLongLine(value).slice(0, MAX_LINE_CHARS)
}

function cleanText(value: string): string {
  return value
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    // eslint-disable-next-line no-control-regex
    .replaceAll(/[\u0000-\u0008\v\f\u000E-\u001F\u007F]/g, '')
    .replaceAll(MARKER_FRAGMENT_PATTERN, ' ')
    .trim()
}

export function cleanFindingSummary(value: string): string {
  return cleanLine(value)
    .replace(OPTIONAL_FOLLOW_UP_PREFIX, '')
    .replace(/\.+$/, '')
    .trim()
}

function cleanFindingAction(value: string): string {
  return cleanText(value)
    .replace(OPTIONAL_FOLLOW_UP_PREFIX, '')
    .replaceAll(/\s+/g, ' ')
    .trim()
}

/** Escapes Markdown block openers so continuation lines stay inside their list item. */
export function escapeBlockStart(text: string): string {
  return text
    .replace(/^(\d{1,9})([.)]\s)/, '$1\\$2')
    .replace(/^(?:#{1,6}(?:\s|$)|>|[-+*]\s|`{3}|~{3}|<[a-z/!?])/i, '\\$&')
}

function unescapeBlockStart(text: string): string {
  return text
    .replace(/^(\d{1,9})\\([.)]\s)/, '$1$2')
    .replace(/^\\(#{1,6}(?:\s|$)|>|[-+*]\s|`{3}|~{3}|<[a-z/!?])/i, '$1')
}

function validRepository(repository: string | undefined): repository is string {
  return repository !== undefined && REPOSITORY_PATTERN.test(repository)
}

function validSha(sha: string | undefined): sha is string {
  return sha !== undefined && SHA_PATTERN.test(sha)
}

/** First visible line of every canonical comment and inline thread. */
export function statusLine(dot: StatusDot, outcome: string, detail?: string): string {
  return `${STATUS_DOTS[dot]} **${outcome}**${detail === undefined || detail === '' ? '' : ` · ${detail}`}`
}

/** `1 issue`, `2 issues`. */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`
}

/** Short commit SHA in a code span, linked when repository and SHA are valid. */
export function commitLink(repository: string | undefined, sha: string | undefined): string {
  if (!sha || !sha.trim())
    return ''
  const trimmed = sha.trim()
  const short = `\`${trimmed.slice(0, 7).replaceAll('`', '')}\``
  return validRepository(repository) && validSha(trimmed)
    ? `[${short}](https://github.com/${repository}/commit/${trimmed})`
    : short
}

/** Links a finding to its reviewed file and optional line on `headSha`. */
export function findingLocation(
  repository: string | undefined,
  headSha: string | undefined,
  path: string | undefined,
  line?: number | null,
  side?: 'LEFT' | 'RIGHT',
): string {
  if (!path || !validRepository(repository) || !validSha(headSha))
    return ''
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(path) || path.startsWith('/') || path.includes('\\'))
    return ''
  const segments = path.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..'))
    return ''
  const encodedPath = segments
    .map(segment => encodeURIComponent(segment).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`))
    .join('/')
  const hasLine = line !== undefined && line !== null && Number.isSafeInteger(line) && line > 0
  const basename = segments.at(-1)!.replaceAll('`', '')
  // LEFT lines belong to the base commit, not headSha, so avoid pointing to a mismatched head line.
  if (side === 'LEFT')
    return hasLine ? `\`${basename}:${line}\` (base)` : `\`${basename}\` (base)`
  const label = `${basename}${hasLine ? `:${line}` : ''}`
  return `[\`${label}\`](https://github.com/${repository}/blob/${headSha}/${encodedPath}${hasLine ? `#L${line}` : ''})`
}

/** The problems that a release before the stored result listed, with the same ids as its threads and checkboxes. */
/** Anybody who can edit the comment can damage a link in it. */
function decodePath(path: string): string {
  try {
    return decodeURIComponent(path)
  }
  catch {
    return path
  }
}

function readVisibleProblems(overviewBody: string): StoredProblem[] {
  const problems: StoredProblem[] = []
  const lines = overviewBody.split(/\r?\n/)
  for (const [index, line] of lines.entries()) {
    const blocking = VISIBLE_BLOCKER_REGEX.exec(line)
    const row = blocking ?? VISIBLE_FOLLOW_UP_REGEX.exec(line)
    if (!row?.groups)
      continue
    const { summary = '', severity, confidence } = row.groups
    const link = FINDING_LINK_REGEX.exec(blocking ? lines[index + 1] ?? '' : line)
    const finding = {
      summary: cleanFindingSummary(link && !blocking ? summary.slice(0, summary.lastIndexOf(' · [`')) : summary),
      ...(link?.[1] ? { path: decodePath(link[1]) } : {}),
      ...(link?.[2] ? { line: Number(link[2]) } : {}),
    }
    problems.push({ id: findingFingerprint(finding), severity: severity as StoredProblem['severity'], confidence: Number(confidence), ...finding, state: 'open' })
  }
  return problems
}

/** What an inline comment without a hidden result says. Every release writes the rating of a problem in it. */
export function readVisibleFindingStatus(body: string): Pick<StoredProblem, 'summary' | 'severity' | 'confidence'> | undefined {
  const rating = /`(critical|high|medium|low) · (\d{1,3})%`/.exec(body)
  if (!rating)
    return
  const [, summary = ''] = body.split(/\r?\n/)
    .map(line => FINDING_STATUS_LINE_REGEX.exec(line.trim()) ?? STRUCK_STATUS_LINE_REGEX.exec(line.trim()))
    .find(match => match !== null) ?? []
  return { summary: cleanFindingSummary(summary), severity: rating[1] as StoredProblem['severity'], confidence: Number(rating[2]) }
}

/** Stable 64-char sha256 fingerprint across line-number shifts. */
export function findingFingerprint(finding: Pick<ReviewFindingProposal, 'path' | 'summary'>): string {
  const normalizedPath = (finding.path ?? '').trim()
  const normalizedSummary = finding.summary.replaceAll('\u200B', '').toLowerCase().trim()
  return createHash('sha256')
    .update(JSON.stringify([normalizedPath, normalizedSummary]), 'utf8')
    .digest('hex')
}

/**
 * One file can have the same title twice. The first problem keeps the plain fingerprint, which is the only id that older
 * releases know. The others get a number, so that one repair never clears two problems.
 */
export function numberId(fingerprint: string, used: Set<string>): string {
  let id = fingerprint
  for (let number = 2; used.has(id); number++)
    id = createHash('sha256').update(`${fingerprint}:${number}`, 'utf8').digest('hex')
  used.add(id)
  return id
}

export function formatOverviewMarker(prNumber: number): string {
  return `<!-- pulld:overview:pr-${prNumber} -->`
}

export function formatFindingMarker(fingerprint: string): string {
  return `<!-- pulld:finding:${fingerprint.toLowerCase()} -->`
}

export function formatReviewedShaMarker(headSha: string): string {
  return `<!-- pulld:reviewed-sha:${headSha} -->`
}

/** The run that can finish a partial review. */
function runToRetry({ partial, runUrl }: { partial?: PartialReview, runUrl?: string }): { runUrl?: string } {
  const safe = partial?.retry && sanitizeHttpsUrl(runUrl)
  return safe ? { runUrl: safe } : {}
}

function reviewedCommitMarkers(input: CanonicalReviewInput | LegacyReviewInput): string[] {
  // A retry reads its marker from the second line, so it must come first.
  if (input.partial)
    return input.partial.retry ? [formatReviewRetryMarker(input.partial.retry)] : []
  if (input.omitReviewedShaMarker || !input.headSha?.trim())
    return []
  const markers = [formatReviewedShaMarker(input.headSha.trim())]
  if (input.reviewedBaseSha && /^[a-f\d]{40}$/i.test(input.reviewedBaseSha))
    markers.push(`<!-- pulld:reviewed-base-sha:${input.reviewedBaseSha} -->`)
  return markers
}

// Only accept the pair in the overview header, never text inside a finding.
export function extractReviewedBaseSha(body: string): string | undefined {
  return /^<!-- pulld:(?:overview|cli-review):pr-\d+ -->\r?\n<!-- pulld:reviewed-sha:[a-f\d]{40} -->\r?\n<!-- pulld:reviewed-base-sha:([a-f\d]{40}) -->/i.exec(body.trimStart())?.[1]
}

export function normalizeBranchRefName(baseRef: string): string {
  return baseRef
    .trim()
    .replace(/^(?:refs\/remotes\/origin\/|refs\/heads\/|origin\/)/, '')
}

export function formatReviewedBaseMarker(baseRef: string): string {
  const safeBase = baseRef.trim().replace(/[\s<>]/g, '')
  return `<!-- pulld:reviewed-base:${safeBase} -->`
}

function normalizeRepairLineageState(state: RepairLineageState): RepairLineageState {
  const repairRound = Number.isSafeInteger(state.repairRound) && state.repairRound > 0
    ? Math.min(state.repairRound, MAX_REPAIR_LINEAGE_ROUND)
    : 0
  const priorBlockingFingerprints: string[] = []
  const seen = new Set<string>()
  for (const rawFp of state.priorBlockingFingerprints) {
    const trimmed = rawFp.trim().toLowerCase()
    if (!SHA256_HEX_REGEX.test(trimmed) || seen.has(trimmed))
      continue
    seen.add(trimmed)
    priorBlockingFingerprints.push(trimmed)
    if (priorBlockingFingerprints.length >= MAX_REPAIR_LINEAGE_FINGERPRINTS)
      break
  }
  return { repairRound, priorBlockingFingerprints }
}

/** True when repair lineage holds a non-zero round count or prior blocking fingerprints. */
export function hasRepairLineage(state: RepairLineageState | undefined): state is RepairLineageState {
  if (!state)
    return false
  const normalized = normalizeRepairLineageState(state)
  return normalized.repairRound > 0 || normalized.priorBlockingFingerprints.length > 0
}

/** Formats the compact HTML comment marker storing automatic repair round count and prior blocking fingerprints. */
export function formatRepairLineageMarker(state: RepairLineageState): string {
  const normalized = normalizeRepairLineageState(state)
  if (normalized.priorBlockingFingerprints.length === 0)
    return `<!-- pulld:repair-round:${normalized.repairRound} -->`
  return `<!-- pulld:repair-round:${normalized.repairRound}:${normalized.priorBlockingFingerprints.join(',')} -->`
}

/** Extracts automatic repair round lineage from a canonical PR overview comment, ignoring fenced code blocks. */
export function extractRepairLineage(overviewBody: string): RepairLineageState {
  let inFence = false
  for (const rawLine of overviewBody.replaceAll('\r\n', '\n').split('\n')) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence
      continue
    }
    if (inFence)
      continue
    const match = REPAIR_LINEAGE_MARKER_REGEX.exec(rawLine)
    if (!match?.[1])
      continue
    const parsedRound = Number.parseInt(match[1], 10)
    const rawList = match[2] ? match[2].split(',') : []
    return normalizeRepairLineageState({
      repairRound: Number.isSafeInteger(parsedRound) ? parsedRound : 0,
      priorBlockingFingerprints: rawList,
    })
  }
  return { repairRound: 0, priorBlockingFingerprints: [] }
}

export interface ObserveShadowMarkerState {
  mode: 'observe'
  floor: 'Contained' | 'Reviewable' | 'Sensitive'
  shadow: 'Contained' | 'Reviewable' | 'Sensitive'
  delta: 'agree' | 'would_relax' | 'would_escalate'
}

const VALID_OBSERVE_RISK_TAGS = new Set(['Contained', 'Reviewable', 'Sensitive'])
const VALID_OBSERVE_DELTAS = new Set(['agree', 'would_relax', 'would_escalate'])

/** Formats the canonical HTML comment marker storing explicit classifier observe-mode shadow results. */
export function formatObserveShadowMarker(state: ObserveShadowMarkerState): string {
  const payload = JSON.stringify({
    mode: 'observe',
    floor: state.floor,
    shadow: state.shadow,
    delta: state.delta,
  }).replaceAll('-->', '--\\u003e')
  return `<!-- pulld:observe-shadow:${payload} -->`
}

/** Extracts an explicit classifier observe-mode shadow marker from a canonical PR overview comment, ignoring fenced code blocks. */
export function extractObserveShadowMarker(overviewBody: string): ObserveShadowMarkerState | undefined {
  let inFence = false
  for (const rawLine of overviewBody.replaceAll('\r\n', '\n').split('\n')) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence
      continue
    }
    if (inFence)
      continue
    const match = OBSERVE_SHADOW_MARKER_REGEX.exec(rawLine)
    if (!match?.[1])
      continue
    try {
      const parsed = JSON.parse(match[1]) as Record<string, unknown>
      if (
        parsed.mode === 'observe'
        && typeof parsed.floor === 'string' && VALID_OBSERVE_RISK_TAGS.has(parsed.floor)
        && typeof parsed.shadow === 'string' && VALID_OBSERVE_RISK_TAGS.has(parsed.shadow)
        && typeof parsed.delta === 'string' && VALID_OBSERVE_DELTAS.has(parsed.delta)
      ) {
        return {
          mode: 'observe',
          floor: parsed.floor as ObserveShadowMarkerState['floor'],
          shadow: parsed.shadow as ObserveShadowMarkerState['shadow'],
          delta: parsed.delta as ObserveShadowMarkerState['delta'],
        }
      }
    }
    catch {
      // Ignore malformed marker JSON.
    }
  }
  return undefined
}

export function formatTriageMarker(issueNumber: number): string {
  return `<!-- pulld:triage:issue-${issueNumber} -->`
}

export function formatDismissedMarker(fingerprint: string): string {
  return `<!-- pulld:dismissed:${fingerprint.toLowerCase()} -->`
}

/** The finding that our answer to a ticked box closes. That answer starts with the mark, so any other place is only text. */
export function readDismissedMarker(body: string): string | undefined {
  return /^<!-- pulld:dismissed:([a-f\d]{64}) -->\s*(?:\n|$)/i.exec(body.trimStart())?.[1]?.toLowerCase()
}

/** Extracts all dismissed finding fingerprints embedded across comment bodies. Good for a count, and never for a decision. */
export function extractDismissedFingerprints(bodies: readonly string[]): Set<string> {
  const dismissed = new Set<string>()
  for (const body of bodies) {
    DISMISSED_MARKER_REGEX.lastIndex = 0
    let match = DISMISSED_MARKER_REGEX.exec(body)
    while (match !== null) {
      if (match[1])
        dismissed.add(match[1].toLowerCase())
      match = DISMISSED_MARKER_REGEX.exec(body)
    }
  }
  return dismissed
}

/** Reads the summary, optional location, and optional detail for a finding referenced by an action checkbox fingerprint. */
export function extractFindingSummaryByFingerprint(
  overviewBody: string,
  fingerprint: string,
  repository?: string,
): { summary: string, location?: string, fix?: string } | null {
  const targetFp = fingerprint.trim().toLowerCase()
  if (!targetFp || !/^[\w.-]{1,128}$/.test(targetFp))
    return null

  const lines = overviewBody.replaceAll('\r\n', '\n').split('\n')
  let inFence = false
  let markerIdx = -1
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence
      continue
    }
    if (inFence)
      continue
    const match = ACTION_FINGERPRINT_LINE_REGEX.exec(lines[i]!)
    if (match?.[1]?.toLowerCase() === targetFp) {
      markerIdx = i
      break
    }
  }
  if (markerIdx === -1)
    return null
  const visible = readVisibleFinding(lines, markerIdx)
  if (visible)
    return visible
  const stored = readResultMarker(overviewBody)?.problems.find(problem => problem.id === targetFp)
  if (!stored)
    return null
  const location = findingLocation(repository, extractReviewedSha(overviewBody), stored.path, stored.line)
  return { summary: stored.summary, ...(location ? { location } : {}), ...(stored.fix ? { fix: stored.fix } : {}) }
}

/** Reads the finding above its checkbox, as releases up to 0.27 wrote it. */
function readVisibleFinding(lines: readonly string[], markerIdx: number): { summary: string, location?: string, fix?: string } | null {
  let detailLine: string | undefined
  for (let i = markerIdx - 1; i >= 0; i--) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (trimmed === '')
      return null
    if (INDENTED_CHECKBOX_PREFIX_REGEX.test(line) && ACTION_MARKER_ANY_REGEX.test(line))
      continue

    const followUpMatch = FOLLOW_UP_HEAD_REGEX.exec(line)
    if (followUpMatch?.[1]) {
      const rawHead = followUpMatch[1].trim()
      const locMatch = FOLLOW_UP_LOCATION_SUFFIX_REGEX.exec(rawHead)
      const location = locMatch?.[1]
      const summary = (location ? rawHead.slice(0, locMatch.index) : rawHead).trim()
      if (!summary)
        return null
      const cleanedDetail = detailLine ? unescapeBlockStart(detailLine).replace(/^Fix:\s*/i, '').trim() : ''
      return {
        summary,
        ...(location ? { location } : {}),
        ...(cleanedDetail ? { fix: cleanedDetail } : {}),
      }
    }

    const blockingMatch = BLOCKING_HEAD_REGEX.exec(line)
    if (blockingMatch?.[1]) {
      const summary = blockingMatch[1].trim()
      if (!summary)
        return null
      let location: string | undefined
      let fix: string | undefined
      if (detailLine) {
        const unescaped = unescapeBlockStart(detailLine)
        const locPrefix = BLOCKING_LOCATION_PREFIX_REGEX.exec(unescaped)
        if (locPrefix?.[1]) {
          location = locPrefix[1]
          const rest = (locPrefix[2] ?? '').replace(/^Fix:\s*/i, '').trim()
          if (rest)
            fix = rest
        }
        else {
          const cleaned = unescaped.replace(/^Fix:\s*/i, '').trim()
          if (cleaned)
            fix = cleaned
        }
      }
      return {
        summary,
        ...(location ? { location } : {}),
        ...(fix ? { fix } : {}),
      }
    }

    if (/^\s+/.test(line)) {
      if (detailLine === undefined)
        detailLine = trimmed
      continue
    }

    return null
  }
  return null
}

/** Reads one leading `pulld:` HTML comment marker above the visible text. */
function readLeadingMarker(body: string, pattern: RegExp): RegExpExecArray | null {
  for (const line of body.trimStart().split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!LEADING_PULLD_MARKER_REGEX.test(trimmed))
      return null
    const match = pattern.exec(trimmed)
    if (match)
      return match
  }
  return null
}

/** Extracts the reviewed commit SHA embedded in a canonical overview or thread comment. */
export function extractReviewedSha(overviewBody: string): string | undefined {
  return readLeadingMarker(overviewBody, REVIEWED_SHA_MARKER_REGEX)?.[1]?.toLowerCase()
}

/** Extracts the reviewed base branch ref embedded in a canonical overview comment. */
export function extractReviewedBaseRef(overviewBody: string): string | undefined {
  return readLeadingMarker(overviewBody, REVIEWED_BASE_MARKER_REGEX)?.[1]?.trim() || undefined
}

/** Reads the first visible canonical status line as plain concise text. */
export function extractStatusHeadline(overviewBody: string): string | undefined {
  let inFence = false
  for (const rawLine of overviewBody.replaceAll('\r\n', '\n').split('\n')) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence
      continue
    }
    if (inFence || !STATUS_HEADLINE_REGEX.test(trimmed))
      continue
    const plain = cleanLine(
      trimmed
        .replace(/^[⚪🟢🟠🟣🔴]\s+/u, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replaceAll('**', '')
        .replaceAll('`', '')
        .replaceAll('~~', ''),
    )
    return plain.length > 0 ? plain : undefined
  }
  return undefined
}

function withVisibleProblems({ lostBlockers = 0, ...review }: ReviewResult, overviewBody: string): ReviewResult {
  const problems = readVisibleProblems(overviewBody)
  const lost = lostBlockers - problems.filter(isBlockingFinding).length
  return { ...review, problems, ...(lost > 0 ? { lostBlockers: lost } : {}) }
}

/**
 * The stored result, or what the visible words meant when an older release wrote the comment.
 * A person can edit those words. Known words that block win over a softer result, and never the other way.
 */
export function readReviewResult(overviewBody: string): ReviewResult | undefined {
  const stored = readResultMarker(overviewBody)
  const review = resultFromWords(extractStatusHeadline(overviewBody))
  if (stored)
    return review && blocksMerge(review) && !blocksMerge(stored) ? { ...stored, result: review.result } : stored
  if (!review)
    return
  const finished = isFinished(review)
  const read = finished ? withVisibleProblems(review, overviewBody) : review
  const previous = resultFromWords(finished ? extractUnclearedHeadline(overviewBody) : PREVIOUS_HEADLINE_REGEX.exec(overviewBody)?.[1]?.trim())
  return previous && isFinished(previous) ? { ...read, ...(finished ? { partial: true } : {}), previous } : read
}

/** The last review that reached a result. A new run keeps it until it has its own, and a partial review does not clear a blocker. */
export function readFinishedReview(overviewBody: string): ReviewResult | undefined {
  const review = readReviewResult(overviewBody)
  if (!review || !isFinished(review))
    return review?.previous
  const { previous } = review
  if (!review.partial || blocksMerge(review) || !previous || !blocksMerge(previous))
    return review
  // The blocker stands, and the partial review knows the newest state of each problem.
  const known = new Set(review.problems.map(problem => problem.id))
  // A partial review counts again what is lost, and it can find a problem in its thread.
  const { lostBlockers: before = 0, ...finished } = previous
  const lostBlockers = review.lostBlockers ?? before
  return {
    ...finished,
    problems: [...review.problems, ...previous.problems.filter(problem => !known.has(problem.id))],
    ...(review.failedCommit ? { failedCommit: review.failedCommit } : {}),
    ...(lostBlockers > 0 ? { lostBlockers } : {}),
  }
}

/** Extracts all finding fingerprints embedded in a comment body. */
export function extractFindingFingerprints(body: string): string[] {
  const out: string[] = []
  FINDING_MARKER_REGEX.lastIndex = 0
  let match = FINDING_MARKER_REGEX.exec(body)
  while (match !== null) {
    if (match[1])
      out.push(match[1].toLowerCase())
    match = FINDING_MARKER_REGEX.exec(body)
  }
  return out
}

export function cleanDisclosureText(disclosure: string | undefined): string {
  if (!disclosure)
    return ''
  let text = disclosure.trim()
  text = text.replace(/^<sub\b[^>]*>([\s\S]*?)<\/sub>$/i, '$1').trim()
  text = text.replace(/^>\s*/gm, '').trim()
  if ((text.startsWith('_') && text.endsWith('_') && text.length > 2)
    || (text.startsWith('*') && text.endsWith('*') && !text.startsWith('**') && text.length > 2)) {
    text = text.slice(1, -1).trim()
  }
  return cleanLine(text)
}

export function sanitizeHttpsUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl)
    return null
  const trimmed = rawUrl.trim()
  // eslint-disable-next-line no-control-regex
  if (!trimmed.startsWith('https://') || /[\u0000-\u001F\u007F\s()[\]<>]/.test(trimmed))
    return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    return null
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.length === 0 || parsed.username.length > 0 || parsed.password.length > 0)
    return null
  return trimmed
}

const PULLDEMON: ReviewBrand = { name: 'Pulldemon', logoUrl: 'https://pulld.dev/brand/mark-color.svg', url: 'https://pulld.dev' }

function brandLink(brand: ReviewBrand): string {
  const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  return `<a href="${escape(brand.url)}"><img src="${escape(brand.logoUrl)}" width="18" height="18" alt="" align="absmiddle"> <strong>${escape(brand.name)}</strong></a>`
}

/** The words that a key holder asked for. */
export function labelFooter(options: ReviewBranding): string {
  return options.hideBranding && !options.reviewBrand ? cleanDisclosureText(options.customFooter) : ''
}

/** The link after "Automated review by". A paid key removes our name, our mark and our link, or shows the owner's own. */
export function labelBrand(options: ReviewBranding): string {
  const brand = options.reviewBrand && isReviewBrand(options.reviewBrand) ? options.reviewBrand : undefined
  if (options.hideBranding && !brand)
    return ''
  // A space in the link would show its underline beside the mark.
  return brandLink(brand ?? PULLDEMON).replace('width="18" height="18"', 'width="14" height="14" hspace="3"').replace('> <strong>', '>').replace('</strong>', '')
}

/** What to call the program in a sentence. Nothing means our own name, which a paid key can hide. */
export function programName({ hideBranding, reviewBrand }: ReviewBranding): string | undefined {
  return hideBranding ? (reviewBrand && isReviewBrand(reviewBrand) ? reviewBrand.name : 'the review program') : undefined
}

export const DEFAULT_ATTRIBUTION_FOOTER = brandLink(PULLDEMON)

export interface AttributionFooterOptions extends ReviewBranding {
  disclosure?: string
}

/** Formats the single-line attribution footer for PR review summaries, respecting offline white-label licenses. */
export function formatAttributionFooter(options: AttributionFooterOptions = {}): string {
  if (options.hideBranding && isReviewBrand(options.reviewBrand))
    return brandLink(options.reviewBrand)
  const custom = cleanDisclosureText(options.customFooter)
  if (custom.length > 0)
    return `<sub>${custom}</sub>`
  if (options.hideBranding === true)
    return ''
  const existingDisclosure = options.disclosure?.toLowerCase() ?? ''
  if (/\bpulld(?:emon)?\b/.test(existingDisclosure))
    return ''
  return DEFAULT_ATTRIBUTION_FOOTER
}

/** Single subtle `<sub>` footer line at the bottom of a review comment or card. */
export function formatReviewFooter(options: ReviewFooterOptions = {}): string {
  const base = cleanDisclosureText(options.disclosure) || 'Automated review'
  const parts: string[] = [base]
  const backend = options.backend ? cleanLine(options.backend).replaceAll('`', '') : ''
  const model = options.model ? cleanLine(options.model).replaceAll('`', '') : ''
  if (backend)
    parts.push(`\`${backend}\``)
  if (model)
    parts.push(`\`${model}\``)
  const safeRunUrl = sanitizeHttpsUrl(options.runUrl)
  if (safeRunUrl)
    parts.push(`[run logs](${safeRunUrl})`)
  const safePolicyUrl = sanitizeHttpsUrl(options.policyUrl)
  if (safePolicyUrl)
    parts.push(`[AI policy](${safePolicyUrl})`)
  if (options.commitLinkText && options.commitLinkText.trim().length > 0)
    parts.push(options.commitLinkText.trim())
  if (options.commands && options.commands.length > 0) {
    for (const rawCommand of options.commands) {
      const cleaned = cleanLine(rawCommand).replaceAll('`', '')
      if (cleaned.length > 0)
        parts.push(`\`${cleaned}\``)
    }
  }
  if (options.includeMergeNote !== false)
    parts.push('a person merges')
  return `<sub>${parts.join(' · ')}</sub>`
}

/** Keep promotion on the one updated summary. Inline findings carry only the disclosure. */
function formatSummaryFooter(input: ReviewFooterOptions & AttributionFooterOptions): string {
  const attribution = formatAttributionFooter(input)
  const disclosure = formatReviewFooter(input)
  if (!attribution)
    return disclosure
  return attribution.startsWith('<a ')
    ? `${attribution} <sub>·</sub> ${disclosure}`
    : `${disclosure}\n${attribution}`
}

function followUpScope(finding: ReviewFindingProposal): ReviewFindingScope {
  return finding.scope ?? 'unknown'
}

function followUpGroupLabel(group: ReviewFindingScope, baseRef?: string): string {
  switch (group) {
    case 'change':
      return '**In this change.**'
    case 'existing': {
      const cleanRef = baseRef ? cleanLine(baseRef).replaceAll('`', '') : ''
      return cleanRef ? `**Already in \`${cleanRef}\`.**` : '**Already in the base branch.**'
    }
    case 'unknown':
      return '**Not matched to the diff.**'
  }
}

function lineSize(lines: readonly string[]): number {
  return lines.join('\n').length + 1
}

function formatFindingBadge(finding: Pick<ReviewFindingProposal, 'severity' | 'confidence'>): string {
  return `\`${finding.severity} · ${sanitizeConfidence(finding.confidence)}%\``
}

function sortFindings(findings: readonly IdentifiedFinding[]): IdentifiedFinding[] {
  return sortReviewFindings(
    findings.map(finding => ({
      finding,
      severity: finding.severity,
      confidence: finding.confidence,
      path: finding.path ?? '',
      line: finding.line ?? 0,
    })),
  ).map(entry => entry.finding)
}

function joinDetail(...parts: readonly (string | undefined)[]): string | undefined {
  const filtered = parts.filter((part): part is string => part !== undefined && part.length > 0)
  return filtered.length > 0 ? filtered.join(' · ') : undefined
}

function formatBlockingRow(
  repository: string | undefined,
  headSha: string | undefined,
  finding: ReviewFindingProposal,
  index: number,
): string[] {
  const title = cleanFindingSummary(finding.summary)
  const badge = ` ${formatFindingBadge(finding)}`
  const location = findingLocation(repository, headSha, finding.path, finding.line, finding.side)
  const fixText = finding.fix ? cleanFindingAction(finding.fix) : ''
  const detailText = fixText ? `Fix: ${fixText}` : cleanLine(finding.proof)
  const detail = location && detailText
    ? `${location} · ${detailText}`
    : location || detailText
  if (!detail)
    return [`${index + 1}. **${title}**${badge}`]
  return [
    `${index + 1}. **${title}**${badge}  `,
    `   ${escapeBlockStart(detail)}`,
  ]
}

interface FollowUpEntry {
  finding: IdentifiedFinding
  head: string
  detail: string
  controls: readonly string[]
  showDetail: boolean
}

function formatFollowUpEntryLines(entry: FollowUpEntry): string[] {
  return [
    entry.head,
    ...(entry.showDetail && entry.detail !== '' ? [`  ${escapeBlockStart(entry.detail)}`] : []),
    ...entry.controls,
  ]
}

function buildFollowUpSection(
  repository: string | undefined,
  headSha: string | undefined,
  listed: readonly IdentifiedFinding[],
  hiddenCount: number,
  baseRef: string | undefined,
  budget: number,
  showControls: boolean,
): string[] {
  const ordered = FOLLOW_UP_GROUPS.flatMap(group => listed.filter(f => followUpScope(f) === group))
  let room = budget - SECTION_OVERHEAD - FIT_NOTES_RESERVE
  const fitted: FollowUpEntry[] = []

  for (const finding of ordered) {
    const location = findingLocation(repository, headSha, finding.path, finding.line, finding.side)
    const head = `- ${formatFindingBadge(finding)} ${cleanFindingSummary(finding.summary)}${location ? ` · ${location}` : ''}`
    const fixText = finding.fix ? cleanFindingAction(finding.fix) : ''
    const detail = fixText ? `Fix: ${fixText}` : cleanLine(finding.proof)
    const fp = problemId(finding)
    // No Fix box until repairs land reliably. A ticked Fix box in an older comment still works.
    const controls = showControls
      ? [
          `  ${formatActionCheckbox({ kind: 'file-issue', fingerprint: fp }, 'File issue')}`,
          `  ${formatActionCheckbox({ kind: 'dismiss', fingerprint: fp }, 'Dismiss')}`,
        ]
      : []
    const entry: FollowUpEntry = { finding, head, detail, controls, showDetail: false }
    const cost = lineSize(formatFollowUpEntryLines(entry))
    if (cost > room)
      break
    room -= cost
    fitted.push(entry)
  }

  for (const entry of fitted) {
    if (!entry.detail)
      continue
    const added = lineSize(formatFollowUpEntryLines({ ...entry, showDetail: true })) - lineSize(formatFollowUpEntryLines(entry))
    if (added <= room) {
      room -= added
      entry.showDetail = true
    }
  }

  const unlisted = ordered.length - fitted.length
  const groupBlocks = FOLLOW_UP_GROUPS.flatMap((group) => {
    const rows = fitted.filter(entry => followUpScope(entry.finding) === group)
    if (rows.length === 0)
      return []
    return [
      followUpGroupLabel(group, baseRef),
      '',
      ...rows.flatMap(formatFollowUpEntryLines),
      '',
    ]
  })

  return [
    ...(fitted.length === 0
      ? []
      : [
          `<details><summary><b>${plural(fitted.length, 'follow-up')}</b> · none block merge</summary>`,
          '',
          ...groupBlocks,
          '</details>',
          '',
        ]),
    ...(unlisted === 0
      ? []
      : [`<sub>${plural(unlisted, 'more follow-up', 'more follow-ups')} not listed to fit GitHub's size limit.</sub>`, '']),
    ...(hiddenCount === 0
      ? []
      : [`<sub>${plural(hiddenCount, 'low-priority note')} not shown.</sub>`, '']),
  ]
}

const MAX_SCORE_BREAKDOWN_REASONS = 3

function cleanCodeToken(value: string): string {
  return cleanLine(value)
    .replaceAll('`', '')
    .replaceAll(/[<>]/g, '')
    .replaceAll(/\s*[\u2014\u2013]\s*/g, ', ')
    .replaceAll(/\s+-\s+/g, ', ')
    .replaceAll(/\s+/g, ' ')
    .trim()
}

function cleanBreakdownReason(value: string): string {
  return cleanLine(value)
    .replaceAll(/[<>]/g, '')
    .replaceAll(/\s*[\u2014\u2013]\s*/g, ', ')
    .replaceAll(/\s+-\s+/g, ', ')
    .replaceAll(/\s+/g, ' ')
    .replace(/\.+$/, '')
    .trim()
}

function buildScoreBreakdownSection(breakdown: ReviewScoreBreakdown | undefined): string[] {
  if (!breakdown)
    return []

  const preset = breakdown.preset ? cleanCodeToken(breakdown.preset) : ''
  const hasExplicitValue = breakdown.value !== undefined && Number.isFinite(breakdown.value)
  const hasValueSignals = breakdown.valueSignals !== undefined
  const hasEaseFloor = breakdown.easeFloor !== undefined && Number.isFinite(breakdown.easeFloor)

  const hasMeaningfulField = breakdown.worth !== undefined
    || hasExplicitValue
    || hasValueSignals
    || breakdown.visionFit !== undefined
    || breakdown.scopeFit !== undefined
    || breakdown.risk !== undefined
    || hasEaseFloor
    || preset.length > 0

  if (!hasMeaningfulField)
    return []

  const bullets: string[] = []

  const isContinuous = hasValueSignals || (hasExplicitValue && breakdown.worth === undefined)
  const isHardReject = breakdown.worth === 0
    || (hasExplicitValue && sanitizeValue(breakdown.value!) === 0)
    || breakdown.visionFit === 'Misaligned'
    || breakdown.scopeFit === 'WrongPremise'

  if (isContinuous) {
    const resolvedFromSignals = hasValueSignals
      ? resolvePullRequestValue({
          ...(hasExplicitValue ? { value: breakdown.value! } : {}),
          valueSignals: breakdown.valueSignals!,
          ...(breakdown.visionFit !== undefined ? { visionFit: breakdown.visionFit } : {}),
          ...(breakdown.scopeFit !== undefined ? { scopeFit: breakdown.scopeFit } : {}),
          isHardReject,
        })
      : undefined
    const effectiveValue = hasExplicitValue
      ? (isHardReject ? 0 : sanitizeValue(breakdown.value!))
      : resolvedFromSignals?.value
    const valueDetails: string[] = []
    if (effectiveValue !== undefined)
      valueDetails.push(valueBand(effectiveValue))
    if (breakdown.valueSignals) {
      valueDetails.push(
        `impact ${sanitizeValue(breakdown.valueSignals.impact)}`,
        `craft ${sanitizeValue(breakdown.valueSignals.craft)}`,
        `proof ${sanitizeValue(breakdown.valueSignals.proof)}`,
      )
    }
    if (breakdown.visionFit !== undefined)
      valueDetails.push(`vision ${breakdown.visionFit}`)
    if (breakdown.scopeFit !== undefined)
      valueDetails.push(`scope ${breakdown.scopeFit}`)

    const cleanedAdjustments = (breakdown.valueAdjustments ?? resolvedFromSignals?.adjustments ?? [])
      .map(cleanBreakdownReason)
      .filter(Boolean)
    const rawVal = breakdown.rawValue !== undefined && Number.isFinite(breakdown.rawValue)
      ? sanitizeValue(breakdown.rawValue)
      : resolvedFromSignals?.rawValue
    const adjustmentSuffix = cleanedAdjustments.length > 0
      ? (rawVal !== undefined && effectiveValue !== undefined && rawVal !== effectiveValue
          ? `; capped from ${rawVal}: ${cleanedAdjustments.join(', ')}`
          : `; adjusted: ${cleanedAdjustments.join(', ')}`)
      : ''

    if (effectiveValue !== undefined && valueDetails.length > 0)
      bullets.push(`- **Value:** \`V${effectiveValue}\` (${valueDetails.join(' · ')}${adjustmentSuffix})`)
    else if (effectiveValue !== undefined)
      bullets.push(`- **Value:** \`V${effectiveValue}\`${adjustmentSuffix ? ` (${adjustmentSuffix.slice(2)})` : ''}`)
    else if (valueDetails.length > 0)
      bullets.push(`- **Value:** ${valueDetails.join(' · ')}`)
  }
  else {
    const effectiveValue = hasExplicitValue
      ? Math.max(0, Math.min(100, Math.round(breakdown.value!)))
      : breakdown.worth !== undefined
        ? (isHardReject ? 0 : worthToValue(breakdown.worth, breakdown.visionFit ?? 'Aligned'))
        : undefined
    const valueDetails: string[] = []
    if (breakdown.worth !== undefined)
      valueDetails.push(`worth ${breakdown.worth}/5`)
    if (breakdown.visionFit !== undefined)
      valueDetails.push(`vision ${breakdown.visionFit}`)
    if (breakdown.scopeFit !== undefined)
      valueDetails.push(`scope ${breakdown.scopeFit}`)
    if (effectiveValue !== undefined && valueDetails.length > 0)
      bullets.push(`- **Value:** \`V${effectiveValue}\` (${valueDetails.join(' · ')})`)
    else if (effectiveValue !== undefined)
      bullets.push(`- **Value:** \`V${effectiveValue}\``)
    else if (valueDetails.length > 0)
      bullets.push(`- **Value:** ${valueDetails.join(' · ')}`)
  }

  const riskHeadParts: string[] = []
  if (breakdown.risk !== undefined)
    riskHeadParts.push(`\`${breakdown.risk}\``)
  if (hasEaseFloor) {
    const clampedEase = Math.max(0, Math.min(5, Math.round(breakdown.easeFloor!)))
    riskHeadParts.push(`ease ${clampedEase}/5`)
  }
  const reasons: string[] = []
  for (const rawReason of breakdown.riskReasons ?? []) {
    const cleaned = cleanBreakdownReason(rawReason)
    if (cleaned.length > 0 && !reasons.includes(cleaned)) {
      reasons.push(cleaned)
      if (reasons.length >= MAX_SCORE_BREAKDOWN_REASONS)
        break
    }
  }
  const riskHead = riskHeadParts.join(' · ')
  if (riskHead && reasons.length > 0)
    bullets.push(`- **Risk floor:** ${riskHead} (${reasons.join('; ')})`)
  else if (riskHead)
    bullets.push(`- **Risk floor:** ${riskHead}`)
  else if (reasons.length > 0)
    bullets.push(`- **Risk floor:** ${reasons.join('; ')}`)

  const backend = breakdown.backend ? cleanCodeToken(breakdown.backend) : ''
  const model = breakdown.model ? cleanCodeToken(breakdown.model) : ''
  const configParts: string[] = []
  if (preset)
    configParts.push(`preset \`${preset}\``)
  if (backend && model)
    configParts.push(`\`${backend}\` (\`${model}\`)`)
  else if (backend)
    configParts.push(`\`${backend}\``)
  else if (model)
    configParts.push(`\`${model}\``)
  if (configParts.length > 0)
    bullets.push(`- **Config:** ${configParts.join(' · ')}`)

  const safeRunUrl = sanitizeHttpsUrl(breakdown.runUrl)
  if (safeRunUrl)
    bullets.push(`- **Logs:** [View CI run](${safeRunUrl})`)

  if (bullets.length === 0)
    return []

  return [
    '<details><summary>Score breakdown</summary>',
    '',
    ...bullets,
    '',
    '</details>',
    '',
  ]
}

export const REVIEW_CAPACITY_REASONS = ['daemon_busy', 'daemon_offline', 'deferred', 'provider_capacity'] as const
export type ReviewCapacityReason = typeof REVIEW_CAPACITY_REASONS[number]

export interface ReviewRetry {
  headSha: string
  baseSha: string
  baseRef: string
  reason: ReviewCapacityReason
}

function formatReviewRetryMarker(retry: ReviewRetry): string {
  const ref = encodeURIComponent(retry.baseRef).replaceAll('-', '%2D')
  return `<!-- pulld:retry:v1:${retry.reason}:${retry.headSha}:${retry.baseSha}:${ref} -->`
}

const RETRYABLE_RESULTS: ReadonlySet<ReviewResultName> = new Set(['waiting', 'deferred', 'incomplete', 'review', 'delicate'])

export function reviewRetryForRevision(body: string, revision: Omit<ReviewRetry, 'reason'>): ReviewRetry | undefined {
  const marker = body.trimStart().split(/\r?\n/, 2)[1]
  if (!marker?.startsWith('<!-- pulld:retry:v1:') || !revision.baseRef
    || !/^[a-f0-9]{40}$/i.test(revision.headSha) || !/^[a-f0-9]{40}$/i.test(revision.baseSha)) {
    return
  }
  // A partial review can carry a retry, so its results count too.
  const result = readReviewResult(body)?.result
  if (!result || !RETRYABLE_RESULTS.has(result))
    return
  for (const reason of REVIEW_CAPACITY_REASONS) {
    const retry = { ...revision, reason }
    if (marker === formatReviewRetryMarker(retry))
      return retry
  }
}

/** Why there is no result yet. `result` is what our own code reads. */
export type WorkingStatus = Omit<NotReviewed, 'repository' | 'headSha' | 'runUrl' | 'last'> & {
  result: Exclude<ReviewResultName, 'ready' | 'review' | 'delicate' | 'blocked' | 'dismiss'>
}

export type WorkingReviewComment = AttributionFooterOptions & {
  prNumber: number
  repository?: string
  headSha?: string
  lastReviewedSha?: string
  repairLineage?: RepairLineageState
  /** The last finished review. It stays in the comment until this run has its own result. */
  previousReview?: ReviewResult
  runUrl?: string
  policyUrl?: string
  /** Missing while the review runs. */
  status?: WorkingStatus
  retry?: ReviewRetry
}

const deferredReasons = {
  spent: 'daily_budget',
  paused: 'paused',
  limit: 'plan_limit',
} as const

/** Keep the last completed review markers until a new verdict replaces the temporary status. */
export function renderWorkingStatusComment(input: WorkingReviewComment): string {
  const runUrl = sanitizeHttpsUrl(input.runUrl) ?? undefined
  const policyUrl = sanitizeHttpsUrl(input.policyUrl)
  const { result, ...status }: WorkingStatus = input.status ?? { result: 'reviewing', state: 'reviewing' }
  return [
    formatOverviewMarker(input.prNumber),
    ...(input.retry ? [formatReviewRetryMarker(input.retry)] : []),
    ...(input.lastReviewedSha ? [formatReviewedShaMarker(input.lastReviewedSha)] : []),
    ...(hasRepairLineage(input.repairLineage) ? [formatRepairLineageMarker(input.repairLineage!)] : []),
    formatResultMarker({
      result,
      problems: [],
      ...(result === 'deferred' && (status.state === 'spent' || status.state === 'paused' || status.state === 'limit')
        ? { deferredReason: deferredReasons[status.state] }
        : {}),
      ...(status.state === 'declined' && input.headSha ? { skippedCommit: input.headSha, ...(status.skippedFor ? { skippedFor: status.skippedFor } : {}) } : {}),
      ...(runUrl ? { runUrl } : {}),
      ...(input.previousReview ? { previous: input.previousReview } : {}),
    }),
    renderNotReviewed({
      ...status,
      program: programName(input),
      ...(input.repository ? { repository: input.repository } : {}),
      ...(input.headSha ? { headSha: input.headSha } : {}),
      ...(runUrl ? { runUrl } : {}),
      ...(input.previousReview ? { last: input.previousReview } : {}),
    }, renderReviewLabel({
      ...(runUrl ? { runUrl } : {}),
      ...(policyUrl ? { policyUrl } : {}),
      brand: labelBrand(input),
      footer: [cleanDisclosureText(input.disclosure).replace(/^Automated by .*/i, ''), labelFooter(input)].filter(Boolean).join(' · '),
    })),
  ].join('\n')
}

/** Renders the single canonical PR overview comment from structured review findings. */
export function renderCanonicalReviewComment(input: CanonicalReviewInput): string {
  return canonicalReview(input).body
}

export type ReviewVerdict = 'ready' | 'review' | 'delicate' | 'blocked' | 'dismiss'

export function canonicalReview(input: CanonicalReviewInput) {
  const dismissed = input.dismissedFingerprints
  const activeFindings = dismissed && dismissed.size > 0
    ? input.findings.filter(f => !dismissed.has(problemId(f)))
    : input.findings
  const blocking = sortFindings(activeFindings.filter(isBlockingFinding))
  const nonBlocking = activeFindings.filter(f => !isBlockingFinding(f))
  const listedFollowUps = sortFindings(nonBlocking.filter(isListedFollowUpFinding))
  const hiddenCount = nonBlocking.length - listedFollowUps.length
  const advisoryRisk = hasAdvisoryFindingRisk(activeFindings)

  const resolvedFromInput = input.value !== undefined || input.valueSignals !== undefined || input.worth !== undefined
    ? resolvePullRequestValue({
        ...(input.value !== undefined ? { value: input.value } : {}),
        ...(input.valueSignals !== undefined ? { valueSignals: input.valueSignals } : {}),
        ...(input.worth !== undefined ? { worth: input.worth } : {}),
        ...(input.visionFit !== undefined ? { visionFit: input.visionFit } : {}),
        ...(input.scopeFit !== undefined ? { scopeFit: input.scopeFit } : {}),
        blockingFindings: blocking.length,
        advisoryRisk,
      })
    : undefined

  const isHardReject = input.worth === 0
    || input.value === 0
    || (input.value === undefined && input.valueSignals !== undefined && resolvedFromInput?.rawValue === 0)
    || input.visionFit === 'Misaligned'
    || input.scopeFit === 'WrongPremise'

  const breakdownValue = input.scoreBreakdown?.value !== undefined && Number.isFinite(input.scoreBreakdown.value)
    ? sanitizeValue(input.scoreBreakdown.value)
    : undefined

  const effectiveValue = isHardReject
    ? (resolvedFromInput !== undefined || breakdownValue !== undefined ? 0 : undefined)
    : breakdownValue !== undefined
      ? (resolvedFromInput !== undefined ? Math.min(breakdownValue, resolvedFromInput.value) : breakdownValue)
      : resolvedFromInput?.value

  const valueBadge = effectiveValue !== undefined ? `V${effectiveValue}` : undefined

  const riskFlag = partialRiskFlag(input)
  const riskLabel = riskFlag ? cleanLine(riskFlag.label) : ''
  const riskReason = !isHardReject && blocking.length === 0 && riskFlag?.reason
    ? cleanLine(riskFlag.reason)
    : ''

  const verdict: ReviewVerdict = isHardReject
    ? 'dismiss'
    : blocking.length || input.changesRequested
      ? 'blocked'
      : riskFlag?.kind === 'delicate'
        ? 'delicate'
        : riskFlag || advisoryRisk ? 'review' : 'ready'

  const status = verdict === 'dismiss'
    ? statusLine('act', 'Dismissal recommended', valueBadge)
    : blocking.length > 0
      ? statusLine('act', 'Blocked', joinDetail(`${plural(blocking.length, 'issue')} to fix before merge`, valueBadge))
      : input.changesRequested === true
        ? statusLine('act', 'Blocked', joinDetail('changes requested', valueBadge))
        : riskFlag
          ? statusLine(
              'work',
              riskFlag.kind === 'delicate' ? 'Delicate' : 'Review',
              joinDetail(
                riskLabel || undefined,
                listedFollowUps.length > 0 ? plural(listedFollowUps.length, 'follow-up') : undefined,
                valueBadge,
              ),
            )
          : advisoryRisk
            ? statusLine('work', 'Review', joinDetail(listedFollowUps.length > 0 ? plural(listedFollowUps.length, 'follow-up') : undefined, valueBadge))
            : statusLine(
                'ready',
                'Ready',
                joinDetail(
                  input.autoMergeEnabled === true ? 'auto-merge' : undefined,
                  listedFollowUps.length > 0 ? plural(listedFollowUps.length, 'follow-up') : undefined,
                  valueBadge,
                ),
              )

  // The mark of a partly read review is about the review, not about the code.
  const problems = [...[...blocking, ...listedFollowUps].filter(finding => !isPartialReview([finding])).map(storedProblem), ...(input.closedProblems ?? [])]
  const markers: string[] = [
    formatOverviewMarker(input.prNumber),
    ...reviewedCommitMarkers(input),
    ...(input.baseRef && input.baseRef.trim().length > 0 ? [formatReviewedBaseMarker(input.baseRef.trim())] : []),
    ...(hasRepairLineage(input.repairLineage) ? [formatRepairLineageMarker(input.repairLineage!)] : []),
    ...(input.observeShadow ? [formatObserveShadowMarker(input.observeShadow)] : []),
    formatResultMarker({
      result: verdict,
      ...(input.partial ? { partial: true } : {}),
      ...(input.partial?.failedCommit ? { failedCommit: input.partial.failedCommit } : {}),
      ...runToRetry(input),
      ...(riskLabel && (verdict === 'review' || verdict === 'delicate') ? { flag: riskLabel } : {}),
      ...(effectiveValue !== undefined ? { value: effectiveValue } : {}),
      ...(input.scoreBreakdown?.risk ? { risk: input.scoreBreakdown.risk } : {}),
      ...(input.scoreBreakdown?.riskReasons?.length ? { riskReasons: input.scoreBreakdown.riskReasons.slice(0, MAX_SCORE_BREAKDOWN_REASONS).map(cleanBreakdownReason) } : {}),
      problems,
      ...(input.followed?.length ? { followed: [...input.followed] } : {}),
      ...input.memory,
      ...(input.lostBlockers || input.partial ? { lostBlockers: input.lostBlockers ?? 0 } : {}),
      ...unclearedReview(input.partial, verdict),
    }),
  ]

  const previousLines = earlierLines(input, problems)

  const commitRef = commitLink(input.repository, input.headSha)
  const place = commitRef ? ` in ${commitRef}` : ''
  const cleanReviewLine = input.leftOutSmaller && listedFollowUps.length === 0 && blocking.length === 0 && !isHardReject && input.changesRequested !== true
    ? `No important issues found${place}. Claude left out smaller ones.`
    : !isHardReject && blocking.length === 0 && input.changesRequested !== true
        ? listedFollowUps.length === 0 && !riskFlag
          ? (commitRef ? `No issues found in ${commitRef}.` : 'No issues found.')
          : input.partial
            ? `No blocking issues found in the part of ${commitRef || 'the change'} that was reviewed.`
            : (commitRef ? `No blocking issues found in ${commitRef}.` : 'No blocking issues found.')
        : ''
  const riskReasonLine = riskReason ? `Needs human review: ${riskReason}` : ''

  const cleanSummaryNote = input.summaryNote ? cleanLine(input.summaryNote) : ''

  const footer = formatSummaryFooter(input)

  const headerAndSummary: string[] = [
    ...markers,
    status,
    '',
  ]

  const scoreBreakdownLines = buildScoreBreakdownSection(input.scoreBreakdown)
  const below: string[] = [
    ...scoreBreakdownLines,
    ...reviewContextSection(input.reviewContext),
    footer,
  ]

  // Fit blocking rows within GitHub's body limit first so large reviews never fail to publish.
  const summaryLines: string[] = [
    ...previousLines,
    ...(input.suggestUpdate ? [UPDATE_HINT, ''] : []),
    ...(cleanReviewLine ? [cleanReviewLine, ''] : []),
    ...partialReviewLines(input.partial, verdict === 'blocked' || verdict === 'dismiss'),
    ...(input.notRead ? [input.notRead, ''] : []),
    ...(input.securityCheckSkipped ? [describeSkippedSecurityCheck(verdict), ''] : []),
    ...(riskReasonLine ? [riskReasonLine, ''] : []),
    ...(cleanSummaryNote ? [cleanSummaryNote, ''] : []),
  ]

  const maxBlockingRoom = GITHUB_BODY_LIMIT
    - BODY_SAFETY_MARGIN
    - FIT_NOTES_RESERVE
    - lineSize(headerAndSummary)
    - lineSize(summaryLines)
    - lineSize(below)

  const fittedBlockingLines: string[] = []
  let usedBlockingRoom = 0
  let omittedBlocking = 0
  for (let i = 0; i < blocking.length; i++) {
    const row = formatBlockingRow(input.repository, input.headSha, blocking[i]!, i)
    const cost = lineSize(row)
    if (usedBlockingRoom + cost > maxBlockingRoom) {
      omittedBlocking = blocking.length - i
      break
    }
    fittedBlockingLines.push(...row)
    usedBlockingRoom += cost
  }

  const above: string[] = [
    ...headerAndSummary,
    ...(fittedBlockingLines.length > 0 ? [...fittedBlockingLines, ''] : []),
    ...(omittedBlocking > 0
      ? [`<sub>${plural(omittedBlocking, 'more issue', 'more issues')} not listed to fit GitHub's size limit.</sub>`, '']
      : []),
    ...summaryLines,
  ]

  const remainingBudget = GITHUB_BODY_LIMIT - BODY_SAFETY_MARGIN - lineSize(above) - lineSize(below)
  const followUpLines = buildFollowUpSection(
    input.repository,
    input.headSha,
    listedFollowUps,
    hiddenCount,
    input.baseRef,
    remainingBudget,
    input.showControls === true,
  )

  return { header: markers.join('\n'), body: [...above, ...followUpLines, ...below].join('\n'), verdict, blockingCount: blocking.length }
}

/** The id that a problem keeps. Two problems can share a title, so its fingerprint alone is not enough. */
export function problemId(finding: Pick<ReviewFindingProposal, 'id' | 'path' | 'summary'>): string {
  return finding.id ?? findingFingerprint(finding)
}

/** Keeps the earlier blocker, unless this review blocks by itself. */
function unclearedReview(partial: PartialReview | undefined, result: ReviewResultName): Pick<ReviewResult, 'previous'> {
  return partial?.previousReview && !blocksMerge({ result, problems: [] }) ? { previous: partial.previousReview } : {}
}

/** Shown once, however many problems there are. */
export const MIXED_UP_LINE = 'This may be one problem that moved, or two. Both stay open until both are fixed.'

/** One line for each problem of an earlier review, and what nobody can check any more. */
function earlierLines({ closedProblems = [], headSha, lostBlockers }: Pick<LegacyReviewInput, 'closedProblems' | 'headSha' | 'lostBlockers'>, stored: readonly StoredProblem[] = closedProblems): string[] {
  // A problem that was fixed on an earlier commit has had its line already.
  const shown = closedProblems.filter(problem => problem.state !== 'fixed' || problem.commit === headSha)
  const lines = shown.slice(0, MAX_CLOSED_LINES).map(problem => `- ${CLOSED_LABELS[problem.state]} · ${cleanFindingSummary(problem.summary)}`)
  if (shown.length > MAX_CLOSED_LINES)
    lines.push(`- ${shown.length - MAX_CLOSED_LINES} more from earlier reviews`)
  return [
    ...(lines.length > 0 ? [...lines, ''] : []),
    ...(stored.some(problem => problem.unsure) ? [MIXED_UP_LINE, ''] : []),
    ...(lostBlockers ? [describeLostBlockers(lostBlockers), ''] : []),
  ]
}

export function storedProblem(finding: IdentifiedFinding): StoredProblem {
  const why = cleanLine(finding.proof)
  const fix = finding.fix ? cleanFindingAction(finding.fix) : ''
  return {
    id: problemId(finding),
    severity: finding.severity,
    confidence: sanitizeConfidence(finding.confidence),
    summary: cleanFindingSummary(finding.summary),
    ...(finding.path ? { path: finding.path } : {}),
    // A line on the base side does not exist in the reviewed commit.
    ...(finding.line !== undefined && finding.side !== 'LEFT' ? { line: finding.line } : {}),
    ...(why ? { why } : {}),
    ...(fix ? { fix } : {}),
    state: 'open',
    exact: true,
    ...(finding.unsure ? { unsure: true } : {}),
    ...(finding.memory ? { memory: finding.memory } : {}),
    ...(finding.threads?.length ? { threads: finding.threads } : {}),
  }
}

/** The hidden lines for a review that is one text, from a release that sent no list of findings. */
export function legacyReviewHeader(input: LegacyReviewInput): string {
  const riskFlag = partialRiskFlag(input)
  const riskLabel = riskFlag ? cleanLine(riskFlag.label) : ''
  const result = input.event === 'REQUEST_CHANGES'
    ? 'blocked'
    : riskFlag?.kind ?? (input.event === 'APPROVE' ? 'ready' : 'review')

  return [
    formatOverviewMarker(input.prNumber),
    ...reviewedCommitMarkers(input),
    ...(input.baseRef && input.baseRef.trim().length > 0 ? [formatReviewedBaseMarker(input.baseRef.trim())] : []),
    ...(hasRepairLineage(input.repairLineage) ? [formatRepairLineageMarker(input.repairLineage!)] : []),
    formatResultMarker({ result, ...(input.partial ? { partial: true } : {}), ...(input.partial?.failedCommit ? { failedCommit: input.partial.failedCommit } : {}), ...runToRetry(input), ...(riskLabel ? { flag: riskLabel } : {}), problems: [...input.closedProblems ?? []], ...(input.lostBlockers || input.partial ? { lostBlockers: input.lostBlockers ?? 0 } : {}), ...unclearedReview(input.partial, result) }),
  ].join('\n')
}

/** Renders a clean canonical overview comment for legacy unstructured `post_review` payloads. */
export function renderLegacyReviewComment(input: LegacyReviewInput): string {
  const commitRef = commitLink(input.repository, input.headSha)
  const riskFlag = partialRiskFlag(input)
  const riskLabel = riskFlag ? cleanLine(riskFlag.label) : ''
  const riskReason = input.event !== 'REQUEST_CHANGES' && riskFlag?.reason
    ? cleanLine(riskFlag.reason)
    : ''
  const status = input.event === 'REQUEST_CHANGES'
    ? statusLine('act', 'Changes needed', commitRef || undefined)
    : riskFlag
      ? statusLine(
          'work',
          riskFlag.kind === 'delicate' ? 'Delicate' : 'Review',
          joinDetail(riskLabel || undefined, commitRef || undefined),
        )
      : input.event === 'APPROVE'
        ? statusLine('ready', 'Ready', commitRef || undefined)
        : statusLine('work', 'Review', commitRef || undefined)
  const markers = [legacyReviewHeader(input)]

  const footer = formatSummaryFooter(input)

  const cleanedBody = cleanText(input.body) || riskReason
  const commentNotes = (input.comments ?? []).map((item) => {
    const location = findingLocation(input.repository, input.headSha, item.path, item.line)
    const label = location || `\`${cleanLine(item.path)}:${item.line}\``
    return `- ${label} · ${cleanLine(item.body)}`
  })

  const partialLines = [...partialReviewLines(input.partial, input.event === 'REQUEST_CHANGES'), ...(input.notRead ? [input.notRead, ''] : []), ...(input.securityCheckSkipped ? [describeSkippedSecurityCheck(input.event === 'REQUEST_CHANGES' ? 'blocked' : 'review'), ''] : [])]
  const headerLines = [...markers, status, '', ...earlierLines(input), ...partialLines]
  const footerLines = [...reviewContextSection(input.reviewContext), footer]
  const notesBlock = commentNotes.length > 0
    ? [
        `<details><summary><b>${plural(commentNotes.length, 'inline note')}</b></summary>`,
        '',
        ...commentNotes,
        '',
        '</details>',
        '',
      ]
    : []

  const maxBodyChars = Math.max(
    200,
    GITHUB_BODY_LIMIT - BODY_SAFETY_MARGIN - lineSize(headerLines) - lineSize(notesBlock) - lineSize(footerLines),
  )
  const fittedBody = cleanedBody.length > maxBodyChars
    ? `${cleanedBody.slice(0, maxBodyChars - 16).trimEnd()}\n...[truncated]`
    : cleanedBody

  return [
    ...headerLines,
    ...(fittedBody ? [fittedBody, ''] : []),
    ...notesBlock,
    ...footerLines,
  ].join('\n')
}

/** Renders one inline review thread card beside the code. */
export function renderInlineFindingComment(
  finding: IdentifiedFinding,
  options: InlineFindingRenderOptions = {},
): string {
  const fingerprint = problemId(finding)
  const summary = cleanFindingSummary(finding.summary)
  const blocking = isBlockingFinding(finding)
  const proof = cleanText(finding.proof)
  const fixText = finding.fix ? cleanFindingAction(finding.fix) : ''
  const cleanedSuggestion = finding.suggestion
    ? finding.suggestion
        .replaceAll('\r\n', '\n')
        .replaceAll('\r', '\n')
        // eslint-disable-next-line no-control-regex
        .replaceAll(/[\u0000-\u0008\v\f\u000E-\u001F\u007F]/g, '')
    : ''
  const suggestionHasReservedMarker = /<!--\s*pulld:/i.test(cleanedSuggestion)
  const rawSuggestion = suggestionHasReservedMarker
    ? cleanedSuggestion.replaceAll(/(<)(!--\s*pulld:)/gi, '$1\u200B$2')
    : cleanedSuggestion
  const hasSuggestion = rawSuggestion.trim().length > 0 && !rawSuggestion.includes('```')

  const lines: string[] = [
    formatFindingMarker(fingerprint),
    ...(options.headSha && options.headSha.trim().length > 0 ? [formatReviewedShaMarker(options.headSha.trim())] : []),
    formatProblemMarker(storedProblem(finding)),
    statusLine(blocking ? 'act' : 'work', summary, blocking ? 'Fix before you merge' : 'Optional'),
    '',
    proof,
  ]

  if (fixText)
    lines.push('', `**Fix:** ${fixText}`)

  if (hasSuggestion)
    lines.push('', suggestionHasReservedMarker ? '```text' : '```suggestion', rawSuggestion, '```')

  lines.push(
    '',
    formatReviewFooter({
      ...(options.disclosure ? { disclosure: options.disclosure } : {}),
      includeMergeNote: false,
    }),
  )

  return lines.join('\n')
}

/** True when we already wrote on this inline comment that its problem is fixed. */
export function isFixedThread(body: string): boolean {
  // Release 0.26.0 changes only the words, so either sign counts.
  if (readProblemMarker(body)?.state === 'fixed')
    return true
  const visible = body.split(/\r?\n/).map(line => line.trim()).find(line => line !== '' && !LEADING_PULLD_MARKER_REGEX.test(line))
  return visible !== undefined && RESOLVED_HEADER_LINE_REGEX.test(visible)
}

/** Header line added when a finding thread is resolved in a commit. */
export function renderResolvedFindingHeader(repository: string | undefined, commitSha: string): string {
  return statusLine('ready', `Fixed in ${commitLink(repository, commitSha)}`)
}

/** Prepends the resolved header, strikes through the original finding summary, and strips what it asked for. */
export function renderResolvedThreadBody(existingBody: string, commitSha: string, repository?: string): string {
  const header = renderResolvedFindingHeader(repository, commitSha)
  const rawLines = existingBody.replaceAll('\r\n', '\n').split('\n')

  const leadingMarkers: string[] = []
  let idx = 0
  const stored = readProblemMarker(existingBody)
  while (idx < rawLines.length && LEADING_PULLD_MARKER_REGEX.test(rawLines[idx]!.trim())) {
    leadingMarkers.push(stored && rawLines[idx]!.includes('pulld:problem:') ? formatProblemMarker({ ...stored, state: 'fixed', commit: commitSha }) : rawLines[idx]!)
    idx++
  }

  while (idx < rawLines.length && rawLines[idx]!.trim() === '')
    idx++

  if (idx < rawLines.length && RESOLVED_HEADER_LINE_REGEX.test(rawLines[idx]!.trim())) {
    idx++
    while (idx < rawLines.length && rawLines[idx]!.trim() === '')
      idx++
  }

  const remaining = rawLines.slice(idx)
  let inFence = false
  let transformedHeadline = false
  const bodyLines = remaining.map((line) => {
    const trimmed = line.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence
      return line
    }
    if (inFence || transformedHeadline)
      return line
    const match = FINDING_STATUS_LINE_REGEX.exec(trimmed)
    if (match?.[1]) {
      transformedHeadline = true
      const rest = (match[2] ?? '').replaceAll(BLOCKS_MERGE_SUFFIX_REGEX, '')
      return `~~${match[1].trim()}~~${rest}`
    }
    if (trimmed.startsWith('~~')) {
      transformedHeadline = true
      return line.replaceAll(BLOCKS_MERGE_SUFFIX_REGEX, '')
    }
    return line
  })

  while (bodyLines.length > 0 && bodyLines[0]!.trim() === '')
    bodyLines.shift()

  return [
    ...leadingMarkers,
    header,
    ...(bodyLines.length > 0 ? ['', ...bodyLines] : []),
  ].join('\n')
}

function formatFiveScale(label: string, value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value))
    return undefined
  const clamped = Math.max(0, Math.min(5, Math.round(value)))
  return `${label} ${clamped}/5`
}

/** Renders a concise canonical issue triage comment with optional questions, collapsed plan, and action checkbox. */
export function renderIssueTriageComment(input: IssueTriageCommentInput): string {
  const detail = joinDetail(formatFiveScale('worth', input.worth), formatFiveScale('ease', input.ease))
  let status: string
  switch (input.outcome) {
    case 'ready':
      status = statusLine('ready', 'Ready', detail)
      break
    case 'needs_info':
      status = statusLine('act', 'Needs info', detail)
      break
    case 'needs_spec':
      status = statusLine('work', 'Needs spec', detail)
      break
    case 'duplicate': {
      const hasValidDuplicate = input.duplicateOf !== undefined && Number.isSafeInteger(input.duplicateOf) && input.duplicateOf > 0
      status = statusLine('work', hasValidDuplicate ? `Duplicate of #${input.duplicateOf}` : 'Duplicate', detail)
      break
    }
  }

  const lines: string[] = [status]

  const cleanedSummary = input.summary ? cleanText(input.summary) : ''
  if (cleanedSummary)
    lines.push('', cleanedSummary)

  const cleanedQuestions = (input.questions ?? [])
    .map(cleanLine)
    .filter(question => question.length > 0)
  if (cleanedQuestions.length > 0)
    lines.push('', ...cleanedQuestions.map(question => `- ${question}`))

  const cleanedPlan = input.plan ? cleanText(input.plan) : ''
  if (cleanedPlan) {
    lines.push(
      '',
      '<details><summary><b>Implementation plan</b></summary>',
      '',
      cleanedPlan,
      '',
      '</details>',
    )
  }

  if (input.showImplementCheckbox && input.outcome === 'ready')
    lines.push('', '- [ ] Implement this plan <!-- pulld:action:implement-plan -->')

  lines.push(
    '',
    formatReviewFooter({
      ...(input.runUrl ? { runUrl: input.runUrl } : {}),
      ...(input.policyUrl ? { policyUrl: input.policyUrl } : {}),
      ...(input.disclosure ? { disclosure: input.disclosure } : {}),
      includeMergeNote: false,
    }),
  )

  return lines.join('\n')
}
