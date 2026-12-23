import type { SafeOutputType } from './protocol.ts'
import { VALID_SAFE_OUTPUTS } from './protocol.ts'
import { isPlainObject } from './types.ts'

export const FENCED_PULLD_PROPOSALS_HEADER_REGEX = /^[ \t]*(?:`{3,}|~{3,})[ \t]*(?:json[ \t]+)?pulld-proposals\b/im

// Keep the same verdict vocabulary for decoded objects and incomplete messages.
export const reviewKeys = new Set([
  'proposals',
  'findings',
  'event',
  'classification',
  'severity',
  'confidence',
  'proof',
  'worth',
  'value',
  'valueSignals',
  'visionFit',
  'scopeFit',
  'risk',
  'architecture',
  'decisions',
  'needsHuman',
  'hasUnverifiedAssumptions',
  'breakGlass',
])
// A bare JSON example in prose is fine unless it contains a misplaced verdict.
export function containsReviewData(value: unknown): boolean {
  const pending = [value]
  while (pending.length > 0) {
    const item = pending.pop()
    if (isPlainObject(item)) {
      if (item.type === 'post_review' || Object.keys(item).some(key => reviewKeys.has(key))) {
        return true
      }
      for (const child of Object.values(item))
        pending.push(child)
    }
    else if (Array.isArray(item)) {
      for (const child of item)
        pending.push(child)
    }
  }
  return false
}

// The protocol normalizes optional fields. A review cannot silently drop data
// from a comment, finding or classification when accepting a verdict.
export function droppedReviewFields(raw: unknown, parsed: unknown): boolean {
  if (Array.isArray(raw))
    return !Array.isArray(parsed) || raw.some((value, index) => droppedReviewFields(value, parsed[index]))
  if (!isPlainObject(raw))
    return false
  if (!isPlainObject(parsed))
    return true
  return Object.entries(raw).some(([key, value]) => {
    if (Object.hasOwn(parsed, key))
      return droppedReviewFields(value, parsed[key])
    // The protocol omits empty optional values after validation.
    return value !== null && !(typeof value === 'string' && !value.trim()) && !(Array.isArray(value) && !value.length)
  })
}

function isReviewFinding(value: unknown): boolean {
  return isPlainObject(value) && 'severity' in value && 'confidence' in value
}

/** True when a decoded value holds a proposal, a whole finding or a request for changes at any depth. */
export function containsVerdict(object: unknown): boolean {
  const pending = [object]
  while (pending.length) {
    const item = pending.pop()
    if (!isPlainObject(item) && !Array.isArray(item))
      continue
    if (isPlainObject(item)) {
      // A misplaced review can stand alone or sit inside another JSON object.
      if (item.type === 'post_review' || item.event === 'REQUEST_CHANGES')
        return true
      if (isReviewFinding(item) && 'summary' in item && 'proof' in item)
        return true
      if (Array.isArray(item.findings) && ('prNumber' in item || item.findings.some(isReviewFinding)))
        return true
      if (Array.isArray(item.proposals)) {
        for (const entry of item.proposals) {
          if (!isPlainObject(entry))
            continue
          if ('findings' in entry || (typeof entry.type === 'string' && VALID_SAFE_OUTPUTS.has(entry.type as SafeOutputType)))
            return true
        }
      }
    }
    for (const child of Object.values(item))
      pending.push(child)
  }
  return false
}

function commentContainsProposals(body: unknown): boolean {
  if (typeof body !== 'string')
    return false
  if (FENCED_PULLD_PROPOSALS_HEADER_REGEX.test(body))
    return true
  // Decode complete examples separately. A partial envelope can precede or
  // follow an unrelated JSON example in the same comment.
  let cursor = 0
  const unparsed: string[] = []
  for (const text of extractBalancedJsonObjects(body)) {
    const start = body.indexOf(text, cursor)
    unparsed.push(body.slice(cursor, start))
    cursor = start + text.length
    const decoded = parseJsonSafely(text)
    if (decoded === null)
      unparsed.push(text)
    else if (containsVerdict(decoded))
      return true
  }
  unparsed.push(body.slice(cursor))
  return unparsed.some((part) => {
    const decoded = part.replace(/\\u([\da-f]{4})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    // Only scan incomplete JSON here. Complete examples use the structural check above.
    const keys = new Set(Array.from(decoded.matchAll(/["'](summary|proof|severity|confidence|findings|prNumber)["']\s*:/g), match => match[1]))
    if ((keys.has('severity') && keys.has('confidence'))
      || (keys.has('summary') && keys.has('proof'))
      || (keys.has('findings') && (keys.has('prNumber') || keys.has('severity')))) {
      return true
    }
    return /[{,]\s*["']?proposals["']?\s*:\s*\[/.test(decoded)
      || /[{,]\s*(?:"type"\s*:\s*"post_review"|"event"\s*:\s*"REQUEST_CHANGES")/.test(decoded)
  })
}

/** A proposal inside a comment is neither publishable text nor a reliable verdict. */
export function containsNestedProposals(proposal: unknown): boolean {
  if (!isPlainObject(proposal))
    return false
  if (proposal.type !== 'comment' && proposal.type !== 'post_review' && proposal.type !== 'reply_review_comment')
    return false
  return commentContainsProposals(proposal.body) || (Array.isArray(proposal.comments)
    && proposal.comments.some(comment => isPlainObject(comment) && commentContainsProposals(comment.body)))
}

// JSON.parse keeps the last value for repeated keys. Scan valid JSON before
// trusting its verdict, including escaped spellings and nested findings.
function hasDuplicateKeys(raw: string): boolean {
  const scopes: Set<string>[] = []
  for (const match of raw.matchAll(/[{}]|("(?:[^"\\]|\\.)*")(?:\s*:)?/g)) {
    const token = match[0]
    if (token === '{') {
      scopes.push(new Set())
    }
    else if (token === '}') {
      scopes.pop()
    }
    else if (token.endsWith(':')) {
      const keys = scopes.at(-1)!
      const key = JSON.parse(match[1]!) as string
      if (keys.has(key))
        return true
      keys.add(key)
    }
  }
  return false
}

export function parseJsonSafely(raw: string): unknown {
  try {
    const value: unknown = JSON.parse(raw)
    return hasDuplicateKeys(raw) ? null : value
  }
  catch {
    return null
  }
}

export function extractBalancedJsonObjects(text: string): string[] {
  const candidates: string[] = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
      }
      else if (ch === '\\') {
        escaped = true
      }
      else if (ch === '"') {
        inString = false
      }
      continue
    }

    if (ch === '"') {
      inString = true
      continue
    }

    if (ch === '{') {
      if (depth === 0)
        start = i
      depth++
    }
    else if (ch === '}') {
      if (depth > 0) {
        depth--
        if (depth === 0 && start !== -1) {
          candidates.push(text.slice(start, i + 1))
          start = -1
        }
      }
    }
  }

  return candidates
}
