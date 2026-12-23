import type { ReviewFindingProposal } from './protocol.ts'
import { isBlockingFinding } from './presets/scoring.ts'
import { containsReviewData } from './proposal-payload.ts'
import { parseSafeOutputProposal } from './protocol.ts'
import { isPlainObject } from './types.ts'

const TEXT_LIMITS: Record<string, number> = { summary: 200, proof: 2_000, fix: 1_000 }
// A wrong value here can hide a problem or point at the wrong code, so nobody repairs it.
const CORE_FIELDS = new Set(['summary', 'proof', 'severity', 'confidence', 'path', 'line'])
const REQUIRED_FIELDS = new Set(['summary', 'proof', 'severity', 'confidence'])

function parseFinding(finding: Record<string, unknown>): ReviewFindingProposal | undefined {
  const parsed = parseSafeOutputProposal({ type: 'post_review', prNumber: 1, event: 'COMMENT', body: '', comments: [], findings: [finding] })
  return parsed._tag === 'Ok' && parsed.value.type === 'post_review' ? parsed.value.findings?.[0] : undefined
}

/** An empty optional field says nothing. Agents also write line 0 for a whole file. */
function saysNothing(key: string, value: unknown): boolean {
  return !REQUIRED_FIELDS.has(key)
    && (value === null || (typeof value === 'string' && !value.trim()) || (key === 'line' && value === 0))
}

/** True when an unknown field can change the verdict, such as a nested review or a blocking mark. */
function canChangeVerdict(key: string, value: unknown, finding: ReviewFindingProposal): boolean {
  if (/block|verdict/i.test(key))
    return value !== false && !(value === true && isBlockingFinding(finding))
  return containsReviewData({ [key]: value })
}

function repairFinding(raw: unknown, notes: Set<string>): unknown {
  if (!isPlainObject(raw))
    return raw
  const core: Record<string, unknown> = {}
  const others: [string, unknown][] = []
  for (const [key, value] of Object.entries(raw)) {
    if (saysNothing(key, value))
      continue
    const limit = TEXT_LIMITS[key]
    const isLong = limit !== undefined && typeof value === 'string' && value.length > limit
    if (isLong)
      notes.add(`Shortened "${key}"`)
    const text = isLong ? `${value.slice(0, limit - 1)}…` : value
    if (CORE_FIELDS.has(key))
      core[key] = text
    else
      others.push([key, text])
  }
  const parsedCore = parseFinding(core)
  if (!parsedCore)
    return raw
  const repaired = { ...core }
  for (const [key, value] of others) {
    const parsed = parseFinding({ ...core, [key]: value })
    if (parsed && Object.hasOwn(parsed, key))
      repaired[key] = value
    else if (canChangeVerdict(key, value, parsedCore))
      return raw
    else
      notes.add(`Ignored "${key.slice(0, 40)}"`)
  }
  return repaired
}

/**
 * Removes small faults from the findings of a raw review, so that one of them does not cost the whole review.
 * A finding with a real fault stays as it is, and the parser refuses it.
 */
export function repairReviewFindings(proposal: unknown): { proposal: unknown, notes: string[] } {
  if (!isPlainObject(proposal) || proposal.type !== 'post_review' || !Array.isArray(proposal.findings))
    return { proposal, notes: [] }
  const notes = new Set<string>()
  const findings = proposal.findings.map(finding => repairFinding(finding, notes))
  return { proposal: { ...proposal, findings }, notes: [...notes] }
}
