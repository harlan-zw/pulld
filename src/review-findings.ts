import { parseSafeOutputProposal } from './protocol.ts'
import { redactSecrets } from './scrubber.ts'
import { isPlainObject } from './types.ts'

const LIMITS = { summary: 200, proof: 2_000, fix: 1_000 } as const
const KNOWN_FIELDS = new Set(['summary', 'proof', 'severity', 'confidence', 'path', 'line', 'side', 'fix', 'suggestion', 'scope', 'quote'])
const REQUIRED_FIELDS = new Set(['summary', 'proof', 'severity', 'confidence'])
// A finding says the same without these. Any other unknown field can hold a verdict or a second problem.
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

/** Returns the finding without its small faults, or undefined when only a person can say what it means. */
function repairFinding(raw: unknown, lost: Set<string>): Record<string, unknown> | undefined {
  if (!isPlainObject(raw))
    return undefined
  const finding = { ...raw }
  readPlace(finding)
  for (const [key, value] of Object.entries(finding)) {
    if (isEmpty(value) && !REQUIRED_FIELDS.has(key))
      delete finding[key]
    else if (POSITION_FIELDS.has(key) && typeof value === 'number')
      delete finding[key]
    else if (!KNOWN_FIELDS.has(key))
      return undefined
  }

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

/**
 * Removes small faults from the findings of a raw review, so that one of them does not cost the whole review.
 * The review body names every text that the reader does not see.
 * When a finding has any other fault, the review stays as it is, and the parser refuses it.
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
