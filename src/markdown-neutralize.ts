/**
 * Neutralizes agent-authored Markdown before it reaches GitHub so outbound text cannot
 * trigger unintended `@mentions`, accidental issue auto-closing, or raw HTML comment injection.
 */

export type MarkdownNeutralizeMode = 'comment' | 'pr-body'

export interface NeutralizeGitHubMarkdownOptions {
  /**
   * `comment`: issue/PR comments and reviews where properly closed inline code spans and fenced
   * code blocks are preserved.
   * `pr-body`: pull request descriptions that GitHub can flatten into squash commit messages, so
   * closing keywords and mentions are defused even inside fenced code blocks and inline code.
   */
  mode: MarkdownNeutralizeMode
  /** When true in `comment` mode, a fenced code block on line 0 is recognized. Defaults to true. */
  startsLine?: boolean
  /**
   * Optional set of canonical issue references (from `extractClosingIssueRefs(currentBody)`)
   * already closed by existing human-authored text so PR conformance edits preserve them.
   */
  allowedClosingRefs?: ReadonlySet<string>
  /** The description has a `[skip review]` line already, and an edit must keep it. */
  keepSkipLine?: boolean
  /**
   * Optional `owner/repo` slug used to canonicalize local `#N` and qualified `owner/repo#N`
   * issue references when comparing against `allowedClosingRefs`.
   */
  repository?: string | undefined
  /**
   * Optional strict HTML comment patterns (e.g. validated automation cooldown/cursor markers in
   * `upsert_issue`) that must remain intact while all other raw `<!--` openers are defused.
   */
  preserveHtmlCommentPatterns?: readonly RegExp[]
}

type Span = readonly [start: number, end: number]

const ZWSP = '\u200B'
// eslint-disable-next-line no-control-regex
const NON_NEWLINE_CONTROL_CHARS = /[\u0000-\u0008\v\f\u000E-\u001F\u007F]/g

function canonicalizeIssueRef(ref: string, repository?: string): string {
  const lower = ref.toLowerCase()
  if (!repository)
    return lower
  const prefix = `${repository.trim().toLowerCase()}#`
  return lower.startsWith(prefix) ? `#${lower.slice(prefix.length)}` : lower
}

/**
 * GitHub closing keywords as whole words, including the Unicode `ﬁ` (\uFB01) ligature.
 */
const CLOSING_KEYWORD = /(?:close[sd]?|(?:fi|\uFB01)x(?:e[sd])?|resolve[sd]?)(?![\p{L}\p{N}])/giu
const ASCII_WORD_CHAR = /[a-z0-9]/i
const IN_TOKEN = /^[./?=+%_-][a-z0-9]/i

const URL_PATTERN = /(?:https?:\/\/|mailto:)[^\s<>()[\]"']+/gi
const EMAIL_PATTERN = /(?<![\w.%+-])[\w.%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi
const SCOPED_NPM_PATTERN = /(?<![\w.%+-])@[a-z0-9~-][a-z0-9._~-]*\/[a-z0-9~-][a-z0-9._~-]*/g
const MENTION_AT_PATTERN = /@(?=[a-z0-9])/gi
const HTML_COMMENT_OPEN = /<!--/g
const SKIP_LINE_OPEN = /^[ \t]*\[(?=skip review\])/gim

const ISSUE_REF_PATTERNS: readonly RegExp[] = [
  /^(?:#|&#0*35;|&#x0*23;|&num;)\d+\b/i,
  /^gh-\d+\b/i,
  /^[\w.-]+\/[\w.-]+(?:#|&#0*35;|&#x0*23;|&num;)\d+\b/i,
  /^(?:https?:\/\/)?(?:www\.)?github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+\b/i,
]

function inSpans(offset: number, spans: readonly Span[]): boolean {
  for (const [start, end] of spans) {
    if (offset >= start && offset < end)
      return true
  }
  return false
}

function collectPatternSpans(text: string, pattern: RegExp): Span[] {
  const spans: Span[] = []
  pattern.lastIndex = 0
  let match = pattern.exec(text)
  while (match !== null) {
    spans.push([match.index, match.index + match[0].length])
    match = pattern.exec(text)
  }
  return spans
}

function isClosingFenceLine(line: string, char: '`' | '~', minLen: number): boolean {
  let i = 0
  while (i < line.length && i < 3 && line[i] === ' ')
    i++
  let run = 0
  while (i < line.length && line[i] === char) {
    run++
    i++
  }
  if (run < minLen)
    return false
  while (i < line.length && (line[i] === ' ' || line[i] === '\t'))
    i++
  return i === line.length
}

function stripBlockPrefixes(line: string): string {
  let pos = 0
  while (pos < line.length) {
    while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t' || line[pos] === '>'))
      pos++
    const ch = line[pos]
    if ((ch === '-' || ch === '+' || ch === '*') && (line[pos + 1] === ' ' || line[pos + 1] === '\t')) {
      pos += 2
      continue
    }
    const ordered = /^\d{1,9}[.)][ \t]/.exec(line.slice(pos, pos + 12))
    if (ordered) {
      pos += ordered[0].length
      continue
    }
    break
  }
  return line.slice(pos)
}

function parseOpeningFence(line: string): { char: '`' | '~', len: number } | null {
  let i = 0
  while (i < line.length && i < 3 && line[i] === ' ')
    i++
  const ch = line[i]
  if (ch !== '`' && ch !== '~')
    return null
  let run = 0
  while (i + run < line.length && line[i + run] === ch)
    run++
  if (run < 3)
    return null
  if (ch === '`' && line.includes('`', i + run))
    return null
  return { char: ch, len: run }
}

/**
 * Locates unambiguous fenced code blocks (` ``` ` / `~~~`), failing closed (returns null) on
 * lone `\r`, unclosed fences, HTML block openers, or ambiguous nested fences.
 */
function findFencedBlocks(text: string, startsLine: boolean, checkHtmlBlocks = true): Span[] | null {
  if (/\r(?!\n)/.test(text))
    return null
  const blocks: Span[] = []
  let open: { start: number, char: '`' | '~', len: number } | null = null
  let offset = 0
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]!
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    const end = offset + raw.length
    if (open) {
      if (isClosingFenceLine(line, open.char, open.len)) {
        blocks.push([open.start, end])
        open = null
      }
    }
    else {
      const canOpen = index > 0 || startsLine
      const opener = canOpen ? parseOpeningFence(line) : null
      if (opener) {
        open = { start: offset, ...opener }
      }
      else {
        const inner = stripBlockPrefixes(line)
        if (inner.startsWith('```') || inner.startsWith('~~~') || (checkHtmlBlocks && /^<[a-z/!?]/i.test(inner)))
          return null
      }
    }
    offset = end + 1
  }
  return open ? null : blocks
}

/**
 * Locates properly closed CommonMark inline code spans outside fenced code blocks.
 * Unmatched backtick runs and spans crossing blank lines are left unprotected.
 */
function findInlineCodeSpans(text: string, fencedBlocks: readonly Span[]): Span[] {
  const spans: Span[] = []
  let i = 0
  while (i < text.length) {
    const fence = fencedBlocks.find(([start, end]) => i >= start && i < end)
    if (fence) {
      i = fence[1]
      continue
    }
    if (text[i] !== '`') {
      i++
      continue
    }
    // CommonMark: a backtick preceded by an odd number of backslashes is escaped and cannot open a code span.
    let backslashes = 0
    while (i - 1 - backslashes >= 0 && text[i - 1 - backslashes] === '\\')
      backslashes++
    if (backslashes % 2 === 1) {
      i++
      continue
    }
    let ticks = 0
    while (i + ticks < text.length && text[i + ticks] === '`')
      ticks++
    let j = i + ticks
    let closedAt = -1
    while (j < text.length) {
      if (inSpans(j, fencedBlocks))
        break
      // Paragraph boundary breaks inline code spans in CommonMark.
      if (text[j] === '\n') {
        let k = j + 1
        while (k < text.length && (text[k] === ' ' || text[k] === '\t' || text[k] === '\r'))
          k++
        if (k < text.length && text[k] === '\n')
          break
      }
      if (text[j] === '`') {
        let run = 0
        while (j + run < text.length && text[j + run] === '`')
          run++
        if (run === ticks) {
          closedAt = j + run
          break
        }
        j += run
        continue
      }
      j++
    }
    if (closedAt !== -1) {
      spans.push([i, closedAt])
      i = closedAt
    }
    else {
      i += ticks
    }
  }
  return spans
}

function normalizeIssueRef(raw: string): string {
  const lower = raw.toLowerCase()
  const hashNum = /^(?:#|&#0*35;|&#x0*23;|&num;)(\d+)$/i.exec(lower)
  if (hashNum)
    return `#${hashNum[1]}`
  const ghNum = /^gh-(\d+)$/i.exec(lower)
  if (ghNum)
    return `#${ghNum[1]}`
  const crossRepo = /^([\w.-]+\/[\w.-]+)(?:#|&#0*35;|&#x0*23;|&num;)(\d+)$/i.exec(lower)
  if (crossRepo)
    return `${crossRepo[1]}#${crossRepo[2]}`
  const urlMatch = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)$/i.exec(lower)
  if (urlMatch)
    return `${urlMatch[1]}#${urlMatch[2]}`
  return lower
}

/**
 * Extracts the normalized issue reference immediately following a closing keyword ending at `end`,
 * or returns `null` when no GitHub auto-closing reference follows.
 */
function extractIssueReferenceAfter(text: string, end: number, mode: 'closing' | 'related' = 'closing'): string | null {
  let pos = end
  const len = text.length

  const skipInlineClose = () => {
    let steps = 0
    while (pos < len && steps < 16) {
      const ch = text[pos]!
      if (ch === '*' || ch === '_' || ch === '~' || ch === '`') {
        pos++
        steps++
        continue
      }
      if (ch === '<' && text[pos + 1] === '/') {
        const closeTag = /^<\/[A-Z][A-Z0-9]{0,15}>/i.exec(text.slice(pos, pos + 20))
        if (closeTag) {
          pos += closeTag[0].length
          steps++
          continue
        }
      }
      break
    }
  }

  skipInlineClose()

  let sawSeparator = false
  let colonScan = pos
  while (colonScan < len && (text[colonScan] === ' ' || text[colonScan] === '\t'))
    colonScan++
  if (colonScan < len && text[colonScan] === ':') {
    pos = colonScan + 1
    sawSeparator = true
    skipInlineClose()
  }

  const wsStart = pos
  while (pos < len && (text[pos] === ' ' || text[pos] === '\t' || text[pos] === '\n' || text[pos] === '\r'))
    pos++
  if (pos > wsStart)
    sawSeparator = true

  if (!sawSeparator || pos >= len)
    return null

  const matchRef = (candidate: string): string | null => {
    for (const pattern of ISSUE_REF_PATTERNS) {
      const match = pattern.exec(candidate)
      if (match)
        return normalizeIssueRef(match[0])
    }
    return null
  }

  // Optional opening inline wrappers, HTML tags, autolink `<`, or markdown link `[label](`
  let wrapperSteps = 0
  while (pos < len && wrapperSteps < 16) {
    const ch = text[pos]!
    if (ch === '*' || ch === '_' || ch === '~' || ch === '`' || ch === '(') {
      pos++
      wrapperSteps++
      continue
    }
    if (ch === '<') {
      const openTag = /^<[A-Z][A-Z0-9]{0,15}(?:\s[^>\n]{0,60})?>/i.exec(text.slice(pos, pos + 80))
      if (openTag) {
        pos += openTag[0].length
        wrapperSteps++
        continue
      }
      pos++
      wrapperSteps++
      continue
    }
    if (ch === '[') {
      const linkLabel = /^\[([^\]\n]{0,200})\]\(/.exec(text.slice(pos, pos + 205))
      if (linkLabel) {
        if (mode === 'closing') {
          const innerRef = matchRef(linkLabel[1]!.trim())
          if (innerRef !== null)
            return innerRef
        }
        pos += linkLabel[0].length
        wrapperSteps++
        continue
      }
      pos++
      wrapperSteps++
      continue
    }
    break
  }

  return matchRef(text.slice(pos, pos + 256))
}

function findCodeRegionsForRefExtraction(text: string): Span[] {
  if (/\r(?!\n)/.test(text))
    return [[0, text.length]]
  const blocks: Span[] = []
  let open: { start: number, char: '`' | '~', len: number, nested: boolean } | null = null
  let inIndentedCode = false
  let prevWasBlank = true
  let offset = 0
  const lines = text.split('\n')
  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    const end = offset + raw.length
    const isBlank = /^[ \t]*$/.test(line)
    if (open) {
      const candidate = open.nested ? stripBlockPrefixes(line) : line
      if (isClosingFenceLine(candidate, open.char, open.len)) {
        blocks.push([open.start, end])
        open = null
      }
      prevWasBlank = false
    }
    else {
      const isIndented = /^(?: {4}|\t)/.test(line)
      if (!isBlank && isIndented && (prevWasBlank || inIndentedCode)) {
        inIndentedCode = true
        blocks.push([offset, end])
        prevWasBlank = false
      }
      else if (isBlank && inIndentedCode) {
        prevWasBlank = true
      }
      else {
        inIndentedCode = false
        const opener = parseOpeningFence(line)
        if (opener) {
          open = { start: offset, ...opener, nested: false }
          prevWasBlank = false
        }
        else {
          const inner = stripBlockPrefixes(line)
          if (inner !== line) {
            const nestedOpener = parseOpeningFence(inner)
            if (nestedOpener)
              open = { start: offset, ...nestedOpener, nested: true }
          }
          prevWasBlank = isBlank
        }
      }
    }
    offset = end + 1
  }
  if (open)
    blocks.push([open.start, text.length])
  return blocks
}

/**
 * Extracts normalized issue references closed by GitHub auto-closing keywords in `text`
 * (e.g. `#42`, `owner/repo#42`), skipping keywords inside URLs or paths.
 */
export function extractClosingIssueRefs(text: string, repository?: string): Set<string> {
  return extractRefsAfterKeywords(text, 'closing', repository)
}

// Review context may reference work without granting permission to close it.
const RELATED_KEYWORD = new RegExp(`${CLOSING_KEYWORD.source}|(?:refs?|related to|relates to|stacked on|follow[- ]up to|reverts?|regression from)\\b`, 'giu')

export function extractRelatedRefs(text: string, repository: string): Set<string> {
  return extractRefsAfterKeywords(text, 'related', repository)
}

function extractRefsAfterKeywords(text: string, mode: 'closing' | 'related', repository?: string): Set<string> {
  const keywords = mode === 'closing' ? CLOSING_KEYWORD : RELATED_KEYWORD
  const refs = new Set<string>()
  if (text.length === 0)
    return refs
  // Normalize away ASCII control chars before scanning so split comment/keyword tokens cannot
  // bypass detection when downstream renderers strip control characters.
  const normalized = text.replace(NON_NEWLINE_CONTROL_CHARS, '')
  // Exclude HTML comments (`<!-- ... -->`) and code blocks/spans so hidden or example text
  // cannot allowlist closing keywords during PR conformance edits.
  const visible = normalized.replace(/<!--[\s\S]*?-->/g, ' ')
  const fences = findCodeRegionsForRefExtraction(visible)
  const codeSpans: Span[] = [...fences, ...findInlineCodeSpans(visible, fences)]
  const urlSpans = collectPatternSpans(visible, URL_PATTERN)
  keywords.lastIndex = 0
  let kwMatch = keywords.exec(visible)
  while (kwMatch !== null) {
    const start = kwMatch.index
    const keyword = kwMatch[0]
    const end = start + keyword.length
    const prevChar = start > 0 ? visible[start - 1]! : ''
    const nextTwo = visible.slice(end, end + 2)
    if (
      !ASCII_WORD_CHAR.test(prevChar)
      && !IN_TOKEN.test(nextTwo)
      && !inSpans(start, urlSpans)
      && !inSpans(start, codeSpans)
    ) {
      const ref = extractIssueReferenceAfter(visible, end, mode)
      if (ref !== null)
        refs.add(canonicalizeIssueRef(ref, repository))
    }
    kwMatch = keywords.exec(visible)
  }
  return refs
}

function insertZeroWidthSpaces(text: string, offsets: ReadonlySet<number>): string {
  if (offsets.size === 0)
    return text
  const sorted = [...offsets].sort((a, b) => a - b)
  let out = ''
  let last = 0
  for (const offset of sorted) {
    out += text.slice(last, offset) + ZWSP
    last = offset
  }
  out += text.slice(last)
  return out
}

/**
 * Neutralizes agent-authored GitHub Markdown by inserting zero-width spaces to defuse
 * unintended `@mentions`, accidental issue auto-closing keywords, and raw HTML comment openers.
 */
export function neutralizeGitHubMarkdown(
  rawText: string,
  options: NeutralizeGitHubMarkdownOptions,
): string {
  if (rawText.length === 0)
    return rawText

  // Strip ASCII control characters before scanning so downstream line/text cleaners cannot
  // re-stitch split `<!--`, `@mention`, or closing-keyword tokens after neutralization.
  const text = rawText.replace(NON_NEWLINE_CONTROL_CHARS, '')
  if (text.length === 0)
    return text

  const commentMode = options.mode === 'comment'
  const fences = findFencedBlocks(text, options.startsLine ?? true)
  const codeSpans: Span[] = fences === null ? [] : [...fences, ...findInlineCodeSpans(text, fences)]
  const protectedCodeSpans = commentMode ? codeSpans : []

  const urlSpans = collectPatternSpans(text, URL_PATTERN)
  const emailSpans = collectPatternSpans(text, EMAIL_PATTERN)
  // A team has the same shape as a package, and GitHub reaches a team only from its own organization.
  // Inside code it is a package, and a person copies it.
  const teams = options.repository ? `@${options.repository.split('/')[0]!.toLowerCase()}/` : undefined
  const scopedPackageSpans = collectPatternSpans(text, SCOPED_NPM_PATTERN)
    .filter(([start]) => teams === undefined || inSpans(start, codeSpans) || !text.slice(start, start + teams.length).toLowerCase().startsWith(teams))

  const insertAt = new Set<number>()

  // 1. Defuse accidental GitHub auto-closing keywords followed by issue references.
  CLOSING_KEYWORD.lastIndex = 0
  let kwMatch = CLOSING_KEYWORD.exec(text)
  while (kwMatch !== null) {
    const start = kwMatch.index
    const keyword = kwMatch[0]
    const end = start + keyword.length
    const prevChar = start > 0 ? text[start - 1]! : ''
    const nextTwo = text.slice(end, end + 2)
    if (
      !ASCII_WORD_CHAR.test(prevChar)
      && !IN_TOKEN.test(nextTwo)
      && !inSpans(start, urlSpans)
      && !(commentMode && inSpans(start, protectedCodeSpans))
    ) {
      const ref = extractIssueReferenceAfter(text, end)
      if (ref !== null && !options.allowedClosingRefs?.has(canonicalizeIssueRef(ref, options.repository)))
        insertAt.add(start + 1)
    }
    kwMatch = CLOSING_KEYWORD.exec(text)
  }

  // 2. Defuse unintended @mentions while preserving emails, scoped npm packages, URLs,
  //    package@version tokens, and (in comment mode) code spans/fenced blocks.
  MENTION_AT_PATTERN.lastIndex = 0
  let atMatch = MENTION_AT_PATTERN.exec(text)
  while (atMatch !== null) {
    const atIndex = atMatch.index
    const prevChar = atIndex > 0 ? text[atIndex - 1]! : ''
    if (
      !ASCII_WORD_CHAR.test(prevChar)
      && !inSpans(atIndex, urlSpans)
      && !inSpans(atIndex, emailSpans)
      && !inSpans(atIndex, scopedPackageSpans)
      && !(commentMode && inSpans(atIndex, protectedCodeSpans))
    ) {
      insertAt.add(atIndex + 1)
    }
    atMatch = MENTION_AT_PATTERN.exec(text)
  }

  // 3. Defuse raw HTML comment openers so agent prose cannot hide content or spoof markers,
  //    while preserving explicitly allowlisted automation markers (e.g. cooldown/cursor markers).
  //    Reserved Pulld markers (`<!-- pulld:...`) are neutralized even inside code spans and fences
  //    because downstream parsers scan raw bot comment bodies for control/dismissal markers.
  const preservedCommentSpans: Span[] = []
  if (options.preserveHtmlCommentPatterns) {
    for (const pattern of options.preserveHtmlCommentPatterns)
      preservedCommentSpans.push(...collectPatternSpans(text, pattern))
  }
  HTML_COMMENT_OPEN.lastIndex = 0
  let commentMatch = HTML_COMMENT_OPEN.exec(text)
  while (commentMatch !== null) {
    const idx = commentMatch.index
    let afterOpen = idx + 4
    while (afterOpen < text.length && /\s/.test(text[afterOpen]!))
      afterOpen++
    const isReservedPulldMarker = text.slice(afterOpen, afterOpen + 6).toLowerCase() === 'pulld:'
    const protectedByCode = commentMode && !isReservedPulldMarker && inSpans(idx, protectedCodeSpans)
    if (!protectedByCode && !inSpans(idx, preservedCommentSpans))
      insertAt.add(idx + 1)
    commentMatch = HTML_COMMENT_OPEN.exec(text)
  }

  // 4. Only a person decides that a pull request gets no review. An agent must never write that line for them.
  if (!commentMode && !options.keepSkipLine) {
    for (const [, end] of collectPatternSpans(text, SKIP_LINE_OPEN))
      insertAt.add(end)
  }

  return insertZeroWidthSpaces(text, insertAt)
}

/**
 * Neutralizes an agent-authored PR or issue title while preserving conventional `fix:` headers
 * that are not immediately followed by an issue reference.
 */
export function neutralizeGitHubTitle(title: string): string {
  return neutralizeGitHubMarkdown(title, { mode: 'pr-body' })
}
