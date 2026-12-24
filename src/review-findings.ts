import type { ReviewFindingProposal, SafeOutputProposal } from './protocol.ts'
import { markPartialReview, renameCopiedNotice } from './partial-review.ts'
import { containsVerdict, droppedReviewFields } from './proposal-payload.ts'
import { parsePriorChecks, parseSafeOutputProposal, parseThreadChecks } from './protocol.ts'
import { redactSecrets } from './scrubber.ts'
import { isPlainObject } from './types.ts'

const LIMITS = { summary: 200, proof: 2_000, fix: 1_000 } as const
const KNOWN_FIELDS = new Set(['summary', 'proof', 'severity', 'confidence', 'path', 'line', 'side', 'fix', 'suggestion', 'scope', 'quote', 'memory'])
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

/** A field as the reader of a partial review sees it, on one line. The cut never leaves half a secret. */
export function fieldText(key: string, value: unknown, limit = 160): string {
  const text = cutText((typeof value === 'string' ? value : JSON.stringify(value)).replace(/\s+/g, ' ').trim(), limit)
  // The caller ends the sentence.
  return `${cutText(key, 40) ?? 'a long name'}: ${text?.replace(/[.\s]+$/, '') ?? 'a long text'}`
}

/** What a reviewer wrote in place of a list, as one sentence. */
export function quoteAnswer({ body, comments }: Pick<Extract<SafeOutputProposal, { type: 'post_review' }>, 'body' | 'comments'>): string {
  const texts = [body, ...comments.map(note => `${note.path}:${note.line} ${note.body}`)]
  return `${fieldText('It wrote', texts.filter(text => text.trim()).join(' '), 1_000)}.`
}

function shortTitle(title: string): string {
  const text = cutText(title.replace(/\s+/g, ' ').trim(), 120)
  return text ? `"${text}"` : 'a long title'
}

/** Names a finding that we cannot read. Its raw text is better than only a count. */
function rawTitle(raw: unknown): string {
  const { summary, title } = isPlainObject(raw) ? raw : { summary: raw }
  const name = [summary, title].find(value => typeof value === 'string' && value.trim())
  // The spaces give a long text a place to cut.
  return shortTitle(typeof name === 'string' ? name : JSON.stringify(raw).replaceAll(',"', ', "'))
}

const SEVERITIES = ['critical', 'high', 'medium', 'low']
const ALARM_WORDS = /critical|severe|urgent|block|must|reject|request.?changes|do not merge|\bhigh\b|\bP[01]\b/i
const MAX_NAMED = 10
// A finding holds the reason, so all of it must fit in 2,000 characters.
const REASON_LIMIT = 1_500

interface Unread {
  text: string
  /** The lowest number comes first, so a long list never hides the text that can block. */
  order: number
}

function unreadText(text: string, severity: unknown, raw: unknown): Unread {
  const rank = SEVERITIES.indexOf(String(severity).toLowerCase())
  return { text, order: (ALARM_WORDS.test(JSON.stringify(raw)) ? 0 : 10) + (rank < 0 ? SEVERITIES.length : rank) }
}

function nameFirst(unread: Unread[]): { texts: string[], more: number } {
  const texts = unread.toSorted((a, b) => a.order - b.order).map(({ text }) => text)
  return { texts: texts.slice(0, MAX_NAMED), more: Math.max(0, texts.length - MAX_NAMED) }
}

function titleList(unread: Unread[]): string {
  const { texts, more } = nameFirst(unread)
  return `${texts.join(', ')}${more > 0 ? ` and ${more} more` : ''}`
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
function repairFinding(raw: unknown, lost: Set<string>, unread: Unread[]): Record<string, unknown> | undefined {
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
  if (unknown.length > 0) {
    const text = `In ${shortTitle(String(finding.summary))}, this could not be read: ${unknown.map(([key, value]) => fieldText(key, value)).join(', ')}.`
    unread.push(unreadText(text, finding.severity, unknown))
  }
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

/** We asked for this list before, and nobody read it. An agent can still write it, also in the wrong place. */
function withoutInvariants(part: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(part)
    .filter(([name]) => name !== 'invariantsChecked')
    .map(([name, value]) => [name, name === 'architecture' && isPlainObject(value) ? withoutInvariants(value) : value]))
}

const CLASSIFICATION_FIELDS = new Set(['risk', 'architecture', 'decisions', 'breakGlass'])

const MAX_FINDINGS = 100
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
    // The parts that we know still count. An unknown one can hold a verdict, so the reader sees it.
    if (key === 'classification' && isPlainObject(value) && parsed._tag === 'Ok' && parsed.value.type === 'post_review' && parsed.value.classification) {
      review[key] = parsed.value.classification
      const unknown = Object.entries(value).filter(([name]) => !CLASSIFICATION_FIELDS.has(name))
      return unknown.length > 0 ? unknown.map(([name, text]) => fieldText(`classification.${name}`, text)) : [fieldText(key, value)]
    }
    delete review[key]
    return [fieldText(key, value)]
  })
}

/** The protocol allows 100 findings, and the partial notice is one of them. The least severe ones make room, and the reason names them. */
export function leaveRoomForNotice<T extends { summary?: unknown, severity?: unknown }>(findings: readonly T[]): { shown: T[], reason?: string } {
  const bySeverity = findings.toSorted((a, b) => SEVERITIES.indexOf(String(a.severity)) - SEVERITIES.indexOf(String(b.severity)))
  const surplus = new Set(bySeverity.slice(MAX_FINDINGS - 1))
  if (surplus.size === 0)
    return { shown: [...findings] }
  const titles = titleList([...surplus].map(finding => unreadText(shortTitle(String(finding.summary)), finding.severity, finding.severity)))
  return {
    shown: findings.filter(finding => !surplus.has(finding)),
    reason: `${surplus.size === 1 ? '1 problem is' : `${surplus.size} problems are`} not shown, because the limit is ${MAX_FINDINGS - 1}: ${titles}.`,
  }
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
  const { priorChecks: answers, threadChecks: others, ...review } = proposal
  const priorChecks = parsePriorChecks(answers)
  if (priorChecks)
    review.priorChecks = priorChecks
  const threadChecks = parseThreadChecks(others)
  if (threadChecks)
    review.threadChecks = threadChecks
  if (isPlainObject(review.classification))
    review.classification = withoutInvariants(review.classification)
  const lost = new Set<string>()
  const unread: Unread[] = []
  const findings: Record<string, unknown>[] = []
  const sources: unknown[] = []
  const leftOut: Unread[] = []
  for (const raw of proposal.findings) {
    const finding = repairFinding(raw, lost, unread)
    if (finding) {
      findings.push(finding)
      sources.push(raw)
    }
    else {
      leftOut.push(unreadText(rawTitle(raw), isPlainObject(raw) ? raw.severity : undefined, raw))
    }
  }
  separateTitles(findings, sources)
  if (allowPartial)
    findings.forEach(finding => finding.summary = renameCopiedNotice(String(finding.summary)))
  review.findings = findings
  if (lost.size > 0 && (review.body === undefined || typeof review.body === 'string')) {
    const note = `Pulldemon could not show all of this review. It cut or left out ${[...lost].join(' and ')}.`
    // The comment cuts a long summary, so the note comes first.
    review.body = review.body?.trim() ? `${note} ${review.body.trim()}` : note
  }

  const fields = allowPartial ? removeUnreadableFields(review) : []
  if (leftOut.length + unread.length + fields.length === 0 && findings.length <= MAX_FINDINGS)
    return review
  const event = EVENTS.find(event => event === proposal.event)
  if (!allowPartial || !event)
    return proposal
  const { shown, reason: notShown } = leaveRoomForNotice(findings)
  const { texts, more } = nameFirst(unread)
  const reasons = [
    ...(leftOut.length > 0 ? [`${leftOut.length === 1 ? '1 problem' : `${leftOut.length} problems`} could not be read in full: ${titleList(leftOut)}.`] : []),
    ...(notShown ? [notShown] : []),
    ...(fields.length > 0 ? [`${fields.length === 1 ? 'A part' : 'Some parts'} of the review could not be read: ${fields.join(', ')}.`] : []),
    ...texts,
    ...(more > 0 ? [`${more} more ${more === 1 ? 'problem has' : 'problems have'} a field that could not be read.`] : []),
  ]
  return markPartialReview({ ...review, event, findings: shown as unknown as ReviewFindingProposal[] }, cutText(reasons.join('\n'), REASON_LIMIT)!)
}
