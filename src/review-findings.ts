import type { ReviewFindingProposal } from './protocol.ts'
import { partialNotice } from './partial-review.ts'
import { isBlockingFinding } from './presets/scoring.ts'
import { containsReviewData, containsVerdict, droppedReviewFields } from './proposal-payload.ts'
import { parseSafeOutputProposal } from './protocol.ts'
import { isPlainObject } from './types.ts'

const LIMITS = { summary: 200, proof: 2_000, fix: 1_000 }
// A wrong value here can hide a problem or point at the wrong code, so nobody repairs it.
const CORE_FIELDS = new Set(['summary', 'proof', 'severity', 'confidence', 'path', 'line', 'side'])
const REQUIRED_FIELDS = new Set(['summary', 'proof', 'severity', 'confidence'])
// Optional fields that we know. Without them a finding still says the same.
const EXTRA_FIELDS = new Set(['fix', 'suggestion', 'scope', 'quote'])
// Unknown fields that only repeat the place.
const PLACE_FIELDS = new Set(['endline', 'startline', 'column', 'endcolumn', 'startcolumn', 'id'])
const ALARM_WORDS = /request.?changes|critical|severe|block|must.?fix|do not merge|reject|\bP[01]\b/i

function parseFinding(finding: Record<string, unknown>): ReviewFindingProposal | undefined {
  const parsed = parseSafeOutputProposal({ type: 'post_review', prNumber: 1, event: 'COMMENT', body: '', comments: [], findings: [finding] })
  return parsed._tag === 'Ok' && parsed.value.type === 'post_review' ? parsed.value.findings?.[0] : undefined
}

function isEmpty(value: unknown): boolean {
  return value === null || (typeof value === 'string' && !value.trim())
    || (Array.isArray(value) && value.length === 0) || (isPlainObject(value) && Object.keys(value).length === 0)
}

/** Cuts text that is over the limit, without splitting an emoji. */
function cutText(text: string, limit: number): string {
  if (text.length <= limit)
    return text
  let cut = ''
  for (const { segment } of new Intl.Segmenter().segment(text)) {
    if (cut.length + segment.length >= limit)
      break
    cut += segment
  }
  return `${cut.trimEnd()}…`
}

/** Agents use other names and spellings for the place of a finding. Line 0 means the whole file. */
function readPlace(raw: Record<string, unknown>): Record<string, unknown> {
  const { side, ...finding } = raw
  if (finding.line === 0)
    delete finding.line
  for (const name of ['file', 'filename', 'filePath']) {
    if (typeof finding[name] === 'string' && isEmpty(finding.path ?? null))
      finding.path = finding[name]
    if (finding[name] === finding.path)
      delete finding[name]
  }
  if (typeof side === 'string' && /^(?:left|right)$/i.test(side.trim()))
    finding.side = side.trim().toUpperCase()
  else if (!isEmpty(side ?? null) && !isEmpty(finding.line ?? null))
    finding.side = side
  return finding
}

/** True when an unknown field can hold a verdict or a problem that nobody would see. */
function mayHideProblem(key: string, value: unknown, finding: ReviewFindingProposal): boolean {
  if (/block|verdict/i.test(key) && typeof value === 'boolean')
    return value && !isBlockingFinding(finding)
  return (typeof value !== 'string' && typeof value !== 'number')
    || CORE_FIELDS.has(key.toLowerCase()) || EXTRA_FIELDS.has(key.toLowerCase())
    || ALARM_WORDS.test(`${key} ${value}`) || containsReviewData({ [key]: value })
}

/** Returns the finding without its small faults, or undefined when a fault can change what the review says. */
function repairFinding(raw: unknown, lost: Set<string>): Record<string, unknown> | undefined {
  if (!isPlainObject(raw))
    return undefined
  const core: Record<string, unknown> = {}
  const extras: Record<string, unknown> = {}
  const unknown: [string, unknown][] = []
  for (const [key, value] of Object.entries(readPlace(raw))) {
    if (isEmpty(value) && !REQUIRED_FIELDS.has(key))
      continue
    const text = typeof value === 'string' ? value.trim() : value
    if (CORE_FIELDS.has(key))
      core[key] = text
    else if (EXTRA_FIELDS.has(key))
      extras[key] = key === 'quote' || key === 'suggestion' ? value : text
    else if (!PLACE_FIELDS.has(key.toLowerCase()))
      unknown.push([key, text])
  }

  const { summary, proof } = core
  if (typeof summary !== 'string' || typeof proof !== 'string')
    return undefined
  const isLongTitle = summary.length > LIMITS.summary
  const title = cutText(summary, LIMITS.summary)
  const checked = parseFinding({ ...core, summary: title, proof: proof.slice(0, LIMITS.proof) })
  if (!checked || unknown.some(([key, value]) => mayHideProblem(key, value, checked)))
    return undefined

  // The proof keeps what has no place of its own, so the reader loses nothing.
  const fullProof = [isLongTitle ? summary : '', proof, ...unknown.flatMap(([key, value]) => typeof value === 'boolean' ? [] : [`(${key}: ${String(value)})`])].filter(Boolean).join(' ')
  if (fullProof.length > LIMITS.proof)
    lost.add('a long proof')
  const repaired: Record<string, unknown> = { ...core, summary: title, proof: cutText(fullProof, LIMITS.proof) }

  if (typeof extras.fix === 'string' && extras.fix.length > LIMITS.fix) {
    extras.fix = cutText(extras.fix, LIMITS.fix)
    lost.add('a long fix')
  }
  for (const [key, value] of Object.entries(extras)) {
    if (parseFinding({ ...repaired, [key]: value }))
      repaired[key] = value
    else if (key === 'fix' || key === 'suggestion')
      lost.add(key === 'fix' ? 'a fix' : 'a code suggestion')
  }
  return repaired
}

/** Two long titles can become equal when they are cut. Equal titles in one file share one thread, so number them. */
function separateTitles(findings: Record<string, unknown>[], raw: readonly unknown[]): void {
  const seen = new Map<string, number>()
  findings.forEach((finding, i) => {
    const original = raw[i]
    const key = JSON.stringify([finding.path, finding.summary])
    const count = (seen.get(key) ?? 0) + 1
    seen.set(key, count)
    if (count > 1 && isPlainObject(original) && finding.summary !== (original.summary as string).trim())
      finding.summary = `${cutText(finding.summary as string, LIMITS.summary - 6)} (${count})`
  })
}

const MAX_FINDINGS = 100
const SEVERITIES = ['critical', 'high', 'medium', 'low']
// The parser refuses a review when one of these is wrong.
const REVIEW_FIELDS = new Set(['type', 'prNumber', 'event', 'body', 'comments', 'findings'])

/** Leaves out the optional review fields that we cannot read, and returns their names. */
function removeUnreadableFields(review: Record<string, unknown>): string[] {
  return Object.entries(review).flatMap(([key, value]) => {
    if (REVIEW_FIELDS.has(key) || isEmpty(value) || containsVerdict(value))
      return []
    const parsed = parseSafeOutputProposal({ type: 'post_review', prNumber: 1, event: 'COMMENT', body: '', comments: [], findings: [], [key]: value })
    if (parsed._tag === 'Ok' && !droppedReviewFields({ [key]: value }, parsed.value))
      return []
    delete review[key]
    return [key.slice(0, 40)]
  })
}

/** Marks a review as partial. It keeps a veto, but it approves nothing. */
function markPartial(review: Record<string, unknown>, findings: Record<string, unknown>[], unreadTitles: string[], unreadCount: number, unreadFields: string[]): void {
  const titles = [...unreadTitles]
  // The protocol allows 100 findings, and the notice is one of them. The least severe ones make room.
  const bySeverity = findings.toSorted((a, b) => SEVERITIES.indexOf(String(a.severity)) - SEVERITIES.indexOf(String(b.severity)))
  const surplus = new Set(bySeverity.slice(MAX_FINDINGS - 1))
  titles.push(...[...surplus].map(finding => String(finding.summary)))
  const shown = findings.filter(finding => !surplus.has(finding))
  const count = unreadCount + surplus.size
  const named = titles.slice(0, 10).map(title => `"${title}"`).join(', ')
  const reasons = [
    ...(count > 0 ? [`${count} ${count === 1 ? 'finding' : 'findings'} could not be read${named ? `: ${named}` : ''}.`] : []),
    ...(unreadFields.length > 0 ? [`${unreadFields.length === 1 ? 'A part' : 'Some parts'} of the review could not be read: ${unreadFields.join(', ')}.`] : []),
  ]
  review.findings = [...shown, partialNotice(cutText(reasons.join(' '), LIMITS.proof))]
  if (review.event === 'APPROVE')
    review.event = 'COMMENT'
}

/**
 * Removes small faults from a raw review, so that one of them does not cost the whole review.
 * - The review body names every text that the reader does not see.
 * - A finding or an optional field with a real fault is left out, and the review becomes partial.
 * - A review whose own shape is wrong stays as it is, and the parser refuses it.
 */
export function repairReview(proposal: unknown): unknown {
  if (!isPlainObject(proposal) || proposal.type !== 'post_review' || !Array.isArray(proposal.findings))
    return proposal
  const review = { ...proposal }
  const lost = new Set<string>()
  const findings: Record<string, unknown>[] = []
  const sources: unknown[] = []
  const unreadTitles: string[] = []
  for (const raw of proposal.findings) {
    const finding = repairFinding(raw, lost)
    if (finding) {
      findings.push(finding)
      sources.push(raw)
    }
    else if (isPlainObject(raw) && typeof raw.summary === 'string' && raw.summary.trim()) {
      unreadTitles.push(cutText(raw.summary.trim(), 120))
    }
  }
  separateTitles(findings, sources)
  review.findings = findings
  if (lost.size > 0 && (review.body === undefined || typeof review.body === 'string')) {
    const note = `Pulldemon could not show all of this review. It cut or left out ${[...lost].join(' and ')}.`
    review.body = review.body?.trim() ? `${review.body.trim()} ${note}` : note
  }
  const unreadFields = removeUnreadableFields(review)
  const unreadCount = proposal.findings.length - findings.length
  if (unreadCount > 0 || unreadFields.length > 0)
    markPartial(review, findings, unreadTitles, unreadCount, unreadFields)
  return review
}
