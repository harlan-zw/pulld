import type { ReviewFindingProposal } from './protocol.ts'
import { isBlockingFinding } from './presets/scoring.ts'
import { containsReviewData } from './proposal-payload.ts'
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

/** Cuts text without splitting an emoji. */
function cutText(text: string, limit: number): string {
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
  const title = isLongTitle ? cutText(summary, LIMITS.summary) : summary
  const checked = parseFinding({ ...core, summary: title, proof: proof.slice(0, LIMITS.proof) })
  if (!checked || unknown.some(([key, value]) => mayHideProblem(key, value, checked)))
    return undefined

  // The proof keeps what has no place of its own, so the reader loses nothing.
  const fullProof = [isLongTitle ? summary : '', proof, ...unknown.flatMap(([key, value]) => typeof value === 'boolean' ? [] : [`(${key}: ${String(value)})`])].filter(Boolean).join(' ')
  if (fullProof.length > LIMITS.proof)
    lost.add('a long proof')
  const repaired: Record<string, unknown> = { ...core, summary: title, proof: fullProof.length > LIMITS.proof ? cutText(fullProof, LIMITS.proof) : fullProof }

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

/**
 * Removes small faults from the findings of a raw review, so that one of them does not cost the whole review.
 * The review body names every text that the reader does not see.
 * When a finding has a real fault, the review stays as it is, and the parser refuses it.
 */
export function repairReviewFindings(proposal: unknown): unknown {
  if (!isPlainObject(proposal) || proposal.type !== 'post_review' || !Array.isArray(proposal.findings))
    return proposal
  const lost = new Set<string>()
  const findings: Record<string, unknown>[] = []
  for (const raw of proposal.findings) {
    const finding = repairFinding(raw, lost)
    if (!finding)
      return proposal
    findings.push(finding)
  }
  separateTitles(findings, proposal.findings)
  if (lost.size === 0 || (proposal.body !== undefined && typeof proposal.body !== 'string'))
    return { ...proposal, findings }
  const note = `Pulldemon could not show all of this review. It cut or left out ${[...lost].join(' and ')}.`
  return { ...proposal, body: proposal.body?.trim() ? `${proposal.body.trim()} ${note}` : note, findings }
}
