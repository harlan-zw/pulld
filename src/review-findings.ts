import type { ReviewFindingProposal } from './protocol.ts'
import { markPartialReview } from './partial-review.ts'
import { containsVerdict, droppedReviewFields } from './proposal-payload.ts'
import { parseSafeOutputProposal } from './protocol.ts'
import { redactSecrets } from './scrubber.ts'
import { isPlainObject } from './types.ts'

const LIMITS = { summary: 200, proof: 2_000, fix: 1_000 } as const
const KNOWN_FIELDS = new Set(['summary', 'proof', 'severity', 'confidence', 'path', 'line', 'side', 'fix', 'suggestion', 'scope', 'quote'])
const REQUIRED_FIELDS = new Set(['summary', 'proof', 'severity', 'confidence'])
// A finding says the same without these. Any other unknown field can hold a verdict or a second problem,
// so the finding stays, the reader sees the text of the field, and the review becomes partial.
const POSITION_FIELDS = new Set(['endLine', 'end_line', 'column', 'endColumn', 'end_column', 'startColumn', 'start_column'])

function isValid(finding: Record<string, unknown>): boolean {
  return parseSafeOutputProposal({ type: 'post_review', prNumber: 1, event: 'COMMENT', body: '', comments: [], findings: [finding] })._tag === 'Ok'
}

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && value.length === 0)
}

/**
 * Cuts text that is over the limit. It removes secrets first, because half a key does not look like one,
 * and it ends at a space for the same reason. Undefined means that there is no safe place to cut.
 */
function cutText(text: string, limit: number): string | undefined {
  if (text.length <= limit)
    return text
  const safe = redactSecrets(text)
  if (safe.length <= limit)
    return safe
  const end = safe.slice(0, limit - 1).search(/\s\S*$/)
  return end > 0 ? `${safe.slice(0, end).trimEnd()}…` : undefined
}

/** A field as the reader of a partial review sees it. The cut never leaves half a secret. */
export function fieldText(key: string, value: unknown): string {
  const text = cutText(typeof value === 'string' ? value.trim() : JSON.stringify(value), 160)
  return `${key.slice(0, 40)}: ${text ?? 'a long text'}`
}

function shortTitle(summary: unknown): string {
  const title = typeof summary === 'string' ? cutText(summary.trim(), 120) : undefined
  return title ? `"${title}"` : ''
}

function titleList(summaries: unknown[]): string {
  const titles = summaries.map(shortTitle).filter(Boolean).slice(0, 10)
  return titles.length > 0 ? `: ${titles.join(', ')}` : ''
}

/** Reads the other names and spellings that agents use for the place of a finding. Line 0 means the whole file. */
function readPlace(finding: Record<string, unknown>): void {
  if (finding.line === 0)
    delete finding.line
  for (const [name, aliases] of [['path', ['file', 'filename', 'filePath']], ['line', ['startLine', 'start_line']]] as const) {
    for (const alias of aliases) {
      if (isEmpty(finding[name]))
        finding[name] = finding[alias]
      if (finding[alias] === finding[name])
        delete finding[alias]
    }
  }
  if (typeof finding.side === 'string' && /^\s*(?:left|right)\s*$/i.test(finding.side))
    finding.side = finding.side.trim().toUpperCase()
}

/** Returns the finding without its small faults and unknown fields, or undefined when only a person can say what it means. */
function repairFinding(raw: unknown, lost: Set<string>, unread: string[]): Record<string, unknown> | undefined {
  if (!isPlainObject(raw))
    return undefined
  const finding = { ...raw }
  const unknown: [string, unknown][] = []
  readPlace(finding)
  for (const [key, value] of Object.entries(finding)) {
    if (isEmpty(value) && !REQUIRED_FIELDS.has(key))
      delete finding[key]
    else if (POSITION_FIELDS.has(key) && typeof value === 'number')
      delete finding[key]
    else if (!KNOWN_FIELDS.has(key))
      unknown.push([key, value])
  }
  for (const [key] of unknown)
    delete finding[key]

  for (const [key, name] of [['summary', 'a long title'], ['proof', 'a long proof'], ['fix', 'a long fix']] as const) {
    const value = finding[key]
    if (typeof value !== 'string')
      continue
    const text = value.trim()
    const cut = cutText(text, LIMITS[key])
    if (cut === undefined)
      return undefined
    if (cut !== text)
      lost.add(name)
    finding[key] = cut
  }

  const { fix, suggestion, scope, quote, ...core } = finding
  if (!isValid(core))
    return undefined
  // These only add detail, so the finding is still true without them. The reader hears what is missing.
  for (const [key, value, name] of [['fix', fix, 'a fix'], ['suggestion', suggestion, 'a code suggestion'], ['scope', scope, ''], ['quote', quote, '']] as const) {
    if (value === undefined || isValid({ ...core, [key]: value }))
      continue
    delete finding[key]
    if (name)
      lost.add(name)
  }
  if (unknown.length > 0)
    unread.push(`In ${shortTitle(finding.summary) || 'one finding'}, this could not be read: ${unknown.map(([key, value]) => fieldText(key, value)).join(', ')}.`)
  return finding
}

/** Two long titles can become equal when they are cut. Equal titles in one file share one thread, so number them. */
function separateTitles(findings: Record<string, unknown>[], raw: readonly unknown[]): void {
  const seen = new Map<string, number>()
  findings.forEach((finding, i) => {
    const original = raw[i]
    const key = JSON.stringify([finding.path, finding.summary])
    const count = (seen.get(key) ?? 0) + 1
    seen.set(key, count)
    if (count === 1 || !isPlainObject(original) || finding.summary === String(original.summary).trim())
      return
    const title = cutText(String(finding.summary).replace(/…$/, ''), LIMITS.summary - 7) ?? ''
    finding.summary = `${title.replace(/…$/, '')}… (${count})`
  })
}

const MAX_FINDINGS = 100
const SEVERITIES = ['critical', 'high', 'medium', 'low']
// The parser refuses a review when one of these is wrong.
const REVIEW_FIELDS = new Set(['type', 'prNumber', 'event', 'body', 'comments', 'findings'])
const EVENTS = ['APPROVE', 'COMMENT', 'REQUEST_CHANGES'] as const

/** Leaves out the optional review fields that we cannot read, and returns their text. */
function removeUnreadableFields(review: Record<string, unknown>): string[] {
  return Object.entries(review).flatMap(([key, value]) => {
    if (REVIEW_FIELDS.has(key) || isEmpty(value) || containsVerdict(value))
      return []
    const parsed = parseSafeOutputProposal({ type: 'post_review', prNumber: 1, event: 'COMMENT', body: '', comments: [], findings: [], [key]: value })
    if (parsed._tag === 'Ok' && !droppedReviewFields({ [key]: value }, parsed.value))
      return []
    delete review[key]
    return [fieldText(key, value)]
  })
}

/** The protocol allows 100 findings, and the partial notice is one of them. The least severe ones make room. */
function surplusFindings(findings: Record<string, unknown>[]): Set<Record<string, unknown>> {
  const bySeverity = findings.toSorted((a, b) => SEVERITIES.indexOf(String(a.severity)) - SEVERITIES.indexOf(String(b.severity)))
  return new Set(bySeverity.slice(MAX_FINDINGS - 1))
}

/**
 * Removes small faults from a raw review, so that one of them does not cost the whole review.
 * - The review body names every text that the reader does not see.
 * - With `allowPartial`, a finding or a field that we cannot read is left out and named, and the review is marked as partial.
 * - Any other review stays as it is, and the parser refuses it.
 */
export function repairReview(proposal: unknown, allowPartial = false): unknown {
  if (!isPlainObject(proposal) || proposal.type !== 'post_review' || !Array.isArray(proposal.findings))
    return proposal
  const review = { ...proposal }
  const lost = new Set<string>()
  const unread: string[] = []
  const findings: Record<string, unknown>[] = []
  const sources: unknown[] = []
  const leftOut: unknown[] = []
  for (const raw of proposal.findings) {
    const finding = repairFinding(raw, lost, unread)
    if (finding) {
      findings.push(finding)
      sources.push(raw)
    }
    else {
      leftOut.push(isPlainObject(raw) ? raw.summary : undefined)
    }
  }
  separateTitles(findings, sources)
  review.findings = findings
  if (lost.size > 0 && (review.body === undefined || typeof review.body === 'string')) {
    const note = `Pulldemon could not show all of this review. It cut or left out ${[...lost].join(' and ')}.`
    review.body = review.body?.trim() ? `${review.body.trim()} ${note}` : note
  }

  const fields = allowPartial ? removeUnreadableFields(review) : []
  if (leftOut.length + unread.length + fields.length === 0 && findings.length <= MAX_FINDINGS)
    return review
  const event = EVENTS.find(event => event === proposal.event)
  if (!allowPartial || !event)
    return proposal
  const surplus = surplusFindings(findings)
  const reasons = [
    ...(leftOut.length > 0 ? [`${leftOut.length === 1 ? '1 finding' : `${leftOut.length} findings`} could not be read${titleList(leftOut)}.`] : []),
    ...(surplus.size > 0 ? [`${surplus.size === 1 ? '1 finding is' : `${surplus.size} findings are`} not shown, because the limit is ${MAX_FINDINGS - 1}${titleList([...surplus].map(finding => finding.summary))}.`] : []),
    ...(fields.length > 0 ? [`${fields.length === 1 ? 'A part' : 'Some parts'} of the review could not be read: ${fields.join(', ')}.`] : []),
    ...unread,
  ]
  const shown = findings.filter(finding => !surplus.has(finding)) as unknown as ReviewFindingProposal[]
  return markPartialReview({ ...review, event, findings: shown }, cutText(reasons.join(' '), LIMITS.proof)!)
}
