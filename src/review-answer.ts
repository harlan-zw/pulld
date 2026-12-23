import type { SafeOutputProposal, SafeOutputType } from './protocol.ts'
import { isPartialReview } from './partial-review.ts'
import { containsNestedProposals, containsReviewData, droppedReviewFields, extractBalancedJsonObjects, FENCED_PULLD_PROPOSALS_HEADER_REGEX, parseJsonSafely, reviewKeys } from './proposal-payload.ts'
import { parseSafeOutputProposal, VALID_SAFE_OUTPUTS } from './protocol.ts'
import { repairReview } from './review-findings.ts'
import { isPlainObject } from './types.ts'

const MAX_RECOVERABLE_STRAY_CLOSERS = 2

export function asksForClassification(classifierMode: unknown): boolean {
  return classifierMode === 'observe' || classifierMode === 'enforce'
}

/** The review that this file reads, as every prompt shows it to an agent. */
export function reviewFormat(withClassification: boolean): string {
  const classification = withClassification
    ? '"classification":{"risk":{"level":"low"|"medium"|"high","reason":"<1 sentence>"},"architecture":{"status":"preserved"|"concern"|"violated","reason":"<1 sentence>","invariantsChecked":["<optional>"]},"decisions":{"needsHuman":<bool>,"hasUnverifiedAssumptions":<bool>,"question":"<optional>"},"breakGlass":{"active":<bool>,"trigger":"revert"|"incident_label","reason":"<optional>"}},'
    : ''
  return `{"type":"post_review","prNumber":<int>,"event":"COMMENT","body":"","value":<0-100>,"valueSignals":{"impact":<0-100>,"craft":<0-100>,"proof":<0-100>},"visionFit":"Aligned"|"Reconsider"|"Misaligned","scopeFit":"Focused"|"BatchedFollowUp"|"ScopeCreep"|"WrongPremise",${classification}"findings":[{"summary":"<short title>","proof":"<1-2 factual sentences>","fix":"<1 short imperative sentence>","severity":"critical"|"high"|"medium"|"low","confidence":<0-100>,"path":"<repo-relative file>","line":<int>,"quote":"<exact text of that line>","side":"RIGHT"|"LEFT","scope":"change"|"existing"|"unknown","suggestion":"<optional code>"}],"comments":[]}`
}

/** Agents copy code with real tabs into JSON strings. JSON allows only escaped ones. */
function escapeRawControls(raw: string): string {
  const escapes: Record<string, string> = { '\t': '\\t', '\n': '\\n', '\r': '\\r' }
  return raw.replace(/"[^"\\]*(?:\\.[^"\\]*)*"/g, string => string.replace(/[\t\n\r]/g, control => escapes[control]!))
}

function stripTrailingJsonCommas(raw: string): string {
  let out = ''
  let inString = false
  let escaped = false

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (inString) {
      out += ch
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
      out += ch
      continue
    }

    if (ch === ',') {
      let j = i + 1
      while (j < raw.length && (raw[j] === ' ' || raw[j] === '\t' || raw[j] === '\n' || raw[j] === '\r'))
        j++
      if (raw[j] === '}' || raw[j] === ']')
        continue
    }

    out += ch
  }

  return out
}

function dropStrayClosingDelimiters(raw: string, maxDrops = MAX_RECOVERABLE_STRAY_CLOSERS): string | null {
  const stack: Array<'{' | '['> = []
  let out = ''
  let inString = false
  let escaped = false
  let drops = 0

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (inString) {
      out += ch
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
      out += ch
      continue
    }

    if (ch === '{' || ch === '[') {
      stack.push(ch)
      out += ch
      continue
    }

    if (ch === '}' || ch === ']') {
      const expected = ch === '}' ? '{' : '['
      if (stack.length > 0 && stack[stack.length - 1] === expected) {
        stack.pop()
        out += ch
      }
      else {
        drops++
        if (drops > maxDrops)
          return null
      }
      continue
    }

    out += ch
  }

  if (inString || stack.length > 0 || drops === 0)
    return null

  return out
}

export function parseProposalsJsonWithRecovery(rawJson: string): { proposals: unknown[], recovered: boolean, extraFields: boolean } | null {
  const trimmed = rawJson.trim()
  if (!trimmed)
    return null

  const escaped = escapeRawControls(trimmed)
  const withoutTrailingCommas = stripTrailingJsonCommas(escaped)
  for (const json of [trimmed, escaped, withoutTrailingCommas, dropStrayClosingDelimiters(withoutTrailingCommas)]) {
    const value = json === null ? null : parseJsonSafely(json)
    if (isPlainObject(value) && Array.isArray(value.proposals)) {
      const { proposals, ...extra } = value
      return { proposals: value.proposals, recovered: json !== trimmed, extraFields: droppedReviewFields(extra, {}) }
    }
  }
  return null
}

export function splitProposalFences(text: string): { fencedBlocks: string[], outside: string } {
  const fencedPattern = /^[ \t]*(`{3,}|~{3,})[ \t]*(?:json[ \t]+)?pulld-proposals[ \t]*\r?\n([\s\S]*?)^[ \t]*\1[ \t]*\r?$/gim
  const fencedBlocks: string[] = []
  const outside = text.replace(fencedPattern, (_match, _fence, body: string) => {
    fencedBlocks.push(body)
    return '\n'
  })
  return { fencedBlocks, outside }
}

const reviewField = new RegExp(`["'](?:${[...reviewKeys].join('|')})["']\\s*:`, 'i')
const reviewSignal = /\b(?:post_review|REQUEST_CHANGES|pulld-proposals)\b/i

// Reviews of code quote code, so a brace alone proves nothing. These are the traces of review data that did not parse.
const unquotedReviewField = /[{,\s]`?(?:proposals|findings|severity|confidence|classification|valueSignals|visionFit|scopeFit|worth|needsHuman)`?\s*:/i
const unquotedFindingField = /[{,\s]`?(?:summary|proof|fix|path|line|event|value|type|body)`?\s*:\s*["'`]/i
// The start of a JSON object or of a finding. An escaped quote means JSON inside a string.
const objectStart = /\{\s*(?:\\?["'`“”‘’]|\\u|(?:summary|severity|confidence|proof)\b)/i

function looksLikeReviewData(text: string): boolean {
  return reviewField.test(text) || objectStart.test(text)
    || (text.includes('{') && (text.includes('post_review') || unquotedReviewField.test(text) || unquotedFindingField.test(text)))
}

/** "No REQUEST_CHANGES needed" denies a veto. Any other mention can be one. */
function statesVeto(text: string): boolean {
  return /\bREQUEST_CHANGES\b/i.test(text.replace(/\b(?:no|not)(?: (?:a|any|need to|need for|reason to))? `?REQUEST_CHANGES\b(?!`?\s*:)/gi, ''))
}

type Review = Extract<SafeOutputProposal, { type: 'post_review' }>

/** What a whole answer holds. `others` are the valid proposals beside the reviews. */
export interface ReviewAnswer {
  reviews: Review[]
  others: SafeOutputProposal[]
}

// Review callers must see rejected proposals too. The normal publication parser
// intentionally keeps only valid proposals from the last usable envelope.
export function readReviewAnswer(text: string, progress = false): ReviewAnswer | null {
  // Progress can quote ordinary code. Only parse it when it resembles a verdict.
  if (progress && !reviewSignal.test(text) && !reviewField.test(text) && !text.includes('\\u'))
    return { reviews: [], others: [] }
  const reviews: Review[] = []
  const others: SafeOutputProposal[] = []
  const { fencedBlocks, outside } = splitProposalFences(text)
  // Only prose may contain embedded JSON. A declared output block must parse
  // as one complete envelope, never as a selection of its nested objects.
  if (fencedBlocks.length > 1 || FENCED_PULLD_PROPOSALS_HEADER_REGEX.test(outside))
    return null
  let sawEnvelope = false
  let vetoed = false
  for (const [index, block] of [...fencedBlocks, outside].entries()) {
    const whole = parseProposalsJsonWithRecovery(block)
    if (index < fencedBlocks.length && !whole)
      return null
    let cursor = 0
    const unparsed: string[] = []
    for (const candidate of whole ? [block] : extractBalancedJsonObjects(block)) {
      const envelope = whole ?? parseProposalsJsonWithRecovery(candidate)
      const start = block.indexOf(candidate, cursor)
      unparsed.push(block.slice(cursor, start))
      cursor = start + candidate.length
      if (!envelope) {
        // Keep plain JSON and code examples separate from the surrounding prose.
        const object = parseJsonSafely(candidate)
        if (isPlainObject(object) ? containsReviewData(object) : looksLikeReviewData(candidate))
          return null
        vetoed ||= !isPlainObject(object) && statesVeto(candidate)
        continue
      }
      // Never infer a clean verdict from only the entries the output parser kept.
      if (sawEnvelope || envelope.extraFields)
        return null
      sawEnvelope = true
      for (const proposal of envelope.proposals) {
        if (containsNestedProposals(proposal))
          return null
        if (!isPlainObject(proposal) || typeof proposal.type !== 'string' || !VALID_SAFE_OUTPUTS.has(proposal.type as SafeOutputType))
          return null
        if (proposal.type !== 'post_review') {
          // Some other proposals have their own worth or value fields. Permit
          // only fields their schema consumes. Patch diffs may come from disk.
          const other = parseSafeOutputProposal(proposal)
          if (other._tag === 'Ok' ? droppedReviewFields(proposal, other.value) : containsReviewData(proposal))
            return null
          if (other._tag === 'Ok')
            others.push(other.value)
          continue
        }
        const repaired = repairReview(proposal)
        const parsed = parseSafeOutputProposal(repaired)
        if (parsed._tag === 'Err' || parsed.value.type !== 'post_review')
          return null
        if (droppedReviewFields(repaired, parsed.value))
          return null
        reviews.push(parsed.value)
      }
    }
    // Finished objects were read above. What remains is prose, or data that was cut off.
    unparsed.push(block.slice(cursor))
    if (unparsed.some(looksLikeReviewData))
      return null
    vetoed ||= unparsed.some(statesVeto)
  }
  // Prose may explain a veto that the review states. It must not contradict the review.
  if (vetoed && (reviews.length === 0 || reviews.some(review => review.event !== 'REQUEST_CHANGES')))
    return null
  // A partial review can miss a problem, so nothing beside it may merge or change the pull request.
  return { reviews, others: reviews.some(review => isPartialReview(review.findings)) ? [] : others }
}
