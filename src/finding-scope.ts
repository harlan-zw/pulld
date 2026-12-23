export type FindingScope = 'change' | 'existing' | 'unknown'

export interface ScopedFindingInput {
  path?: string
  line?: number
  side?: 'LEFT' | 'RIGHT'
}

export interface RevertTarget {
  targetRepo?: string
  targetPrNumber?: number
  targetSha?: string
}

export interface FixForwardTarget {
  targetRepo?: string
  targetPrNumber?: number
  targetSha?: string
  matchedSignal: string
}

const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const GITHUB_REVERT_TITLE_PATTERN = /^Revert\s+["'\u201C].+["'\u201D]/
const CONVENTIONAL_REVERT_TITLE_PATTERN = /^revert(?:\([^)\r\n]+\))?!?:\s*/i
const REVERTS_PR_REF_PATTERN = /\bReverts\s+([\w.-]+\/[\w.-]+)?#(\d+)\b/i
const REVERTS_PR_URL_PATTERN = /\bReverts\s+https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\b/i
const TITLE_PR_SUFFIX_PATTERN = /\(([\w.-]+\/[\w.-]+)?#(\d+)\)["'\u201D]?$/
const TITLE_PR_NUMBER_PATTERN = /([\w.-]+\/[\w.-]+)?#(\d+)\b/
const REVERTS_COMMIT_SHA_PATTERN = /\bThis reverts commit\s+([0-9a-f]{7,40})\b/i
const FIX_TITLE_PATTERN = /^fix(?:\([^)\r\n]+\))?!?:\s*/i
const FIX_FORWARD_REF_PATTERN = /\b(?:fix(?:es|ed)?\s+(?:regression|bug|breakage)\s+(?:from|in|introduced\s+(?:by|in))|fix[- ]forward(?:\s+(?:for|of|from))?|follow[- ]up\s+fix\s+(?:for|to|from)|regression\s+(?:from|in|after))\s+([\w.-]+\/[\w.-]+)?#(\d+)\b/i
const FIX_FORWARD_URL_PATTERN = /\b(?:fix(?:es|ed)?\s+(?:regression|bug|breakage)\s+(?:from|in|introduced\s+(?:by|in))|fix[- ]forward(?:\s+(?:for|of|from))?|follow[- ]up\s+fix\s+(?:for|to|from)|regression\s+(?:from|in|after))\s+https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\b/i
const FIX_FORWARD_SHA_PATTERN = /\b(?:fix(?:es|ed)?\s+(?:regression|bug)\s+(?:from|in)|regression\s+(?:from|in|after)|fix[- ]forward\s+(?:for|of))\s+(?:commit\s+)?([0-9a-f]{7,40})\b/i

function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2)
    return raw
  const inner = raw.slice(1, -1)
  return inner.replace(/\\([\\"'tnr]|[0-7]{3})/g, (_match, seq: string) => {
    switch (seq) {
      case '\\':
        return '\\'
      case '"':
        return '"'
      case '\'':
        return '\''
      case 't':
        return '\t'
      case 'n':
        return '\n'
      case 'r':
        return '\r'
      default:
        return String.fromCharCode(Number.parseInt(seq, 8))
    }
  })
}

function normalizeRepoPath(rawPath: string): string {
  let normalized = rawPath.trim().replaceAll('\\', '/')
  while (normalized.startsWith('./'))
    normalized = normalized.slice(2)
  while (normalized.startsWith('/'))
    normalized = normalized.slice(1)
  return normalized
}

function parseDiffPath(headerLine: string, prefix: 'a/' | 'b/'): string | null {
  const raw = headerLine.slice(4).trim()
  if (raw === '/dev/null' || raw === '"/dev/null"')
    return null
  const isQuoted = raw.startsWith('"') && raw.endsWith('"')
  let path = isQuoted ? unquoteGitPath(raw) : raw.replace(/\t.*$/, '')
  if (path.startsWith(prefix))
    path = path.slice(prefix.length)
  const normalized = normalizeRepoPath(path)
  return normalized.length > 0 ? normalized : null
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw)
    return undefined
  const parsed = Number.parseInt(raw, 10)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

/** One line of a unified diff, with its row in the patch and its real line number in each version. */
export interface DiffLine {
  kind: 'added' | 'removed' | 'context'
  /** One-based row in the patch file. Agents that read the patch often cite this number. */
  row: number
  oldLine?: number
  newLine?: number
  text: string
}

export interface DiffFile {
  /** A deleted file is listed under its old path. */
  deleted: boolean
  lines: DiffLine[]
}

export type DiffIndex = ReadonlyMap<string, DiffFile>

/** Maps every changed file to its diff lines. */
export function indexDiffLines(unifiedDiff: string): Map<string, DiffFile> {
  const byFile = new Map<string, DiffFile>()
  if (!unifiedDiff)
    return byFile

  const lines = unifiedDiff.replaceAll('\r\n', '\n').split('\n')
  let oldPath: string | null = null
  let file: DiffFile | null = null
  let inHunk = false
  let oldLine = 0
  let newLine = 0
  let oldRemaining = 0
  let newRemaining = 0
  const leaveHunk = (): void => {
    inHunk = false
    oldRemaining = 0
    newRemaining = 0
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!

    if (line.startsWith('diff --git ')) {
      leaveHunk()
      oldPath = null
      file = null
      continue
    }

    const hunkEnded = !inHunk || (oldRemaining <= 0 && newRemaining <= 0)
    if (line.startsWith('--- ') && (hunkEnded || lines[i + 1]?.startsWith('+++ '))) {
      leaveHunk()
      oldPath = parseDiffPath(line, 'a/')
      continue
    }

    if (line.startsWith('+++ ') && hunkEnded) {
      leaveHunk()
      const newPath = parseDiffPath(line, 'b/')
      const path = newPath ?? oldPath
      file = null
      if (path !== null) {
        // A link that becomes a file is a deleted section and then a new one, for the same path.
        file = byFile.get(path) ?? { deleted: true, lines: [] }
        file.deleted &&= newPath === null
        byFile.set(path, file)
      }
      continue
    }

    const hunkMatch = HUNK_HEADER_PATTERN.exec(line)
    if (hunkMatch) {
      inHunk = true
      oldLine = Number.parseInt(hunkMatch[1]!, 10)
      oldRemaining = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1
      newLine = Number.parseInt(hunkMatch[3]!, 10)
      newRemaining = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1
      continue
    }

    if (!inHunk || file === null)
      continue

    const row = i + 1
    const text = line.slice(1)
    if (line.startsWith('+')) {
      file.lines.push({ kind: 'added', row, newLine: newLine++, text })
      newRemaining--
    }
    else if (line.startsWith('-')) {
      file.lines.push({ kind: 'removed', row, oldLine: oldLine++, text })
      oldRemaining--
    }
    else if (line.startsWith(' ') || (line === '' && (oldRemaining > 0 || newRemaining > 0))) {
      file.lines.push({ kind: 'context', row, oldLine: oldLine++, newLine: newLine++, text })
      oldRemaining--
      newRemaining--
    }
  }

  return byFile
}

/** Parses added head line numbers per normalized repo-relative file path from a unified git diff. */
export function parseAddedDiffLines(unifiedDiff: string): Map<string, Set<number>> {
  const addedByFile = new Map<string, Set<number>>()
  for (const [path, file] of indexDiffLines(unifiedDiff)) {
    if (!file.deleted)
      addedByFile.set(path, new Set(file.lines.flatMap(line => line.kind === 'added' ? [line.newLine!] : [])))
  }
  return addedByFile
}

// Agents change spacing when they copy code, so compare the text only.
const comparableText = (text: string): string => text.replace(/\s+/g, ' ').trim()
const MIN_PARTIAL_QUOTE_CHARS = 3

/**
 * Turns the line an agent cited into a source line. Agents that read the patch as a file
 * often cite the row of the patch, so the quoted text decides first and the number second.
 * Returns undefined when neither the patches nor the head file confirm a line.
 */
export function resolveFindingLine(
  finding: ScopedFindingInput & { quote?: string },
  patches: readonly DiffIndex[],
  headFile?: string,
): number | undefined {
  if (!finding.path)
    return undefined
  const path = normalizeRepoPath(finding.path)
  const cited = finding.line
  const onOldSide = finding.side === 'LEFT'
  const sourceText = new Map<number, string>()
  if (!onOldSide)
    headFile?.replace(/\r?\n$/, '').split('\n').forEach((text, i) => sourceText.set(i + 1, text))
  const changed = new Set<number>()
  let citedRow: number | undefined
  for (const patch of patches) {
    for (const diffLine of patch.get(path)?.lines ?? []) {
      const line = onOldSide ? diffLine.oldLine : diffLine.newLine
      if (line === undefined)
        continue
      changed.add(line)
      sourceText.set(line, diffLine.text)
      if (diffLine.row === cited)
        citedRow ??= line
    }
  }

  const quote = comparableText(finding.quote?.split('\n').find(text => text.trim()) ?? '')
  if (quote) {
    // The agent may have copied the diff marker with the line.
    const wanted = new Set([quote, comparableText(quote.replace(/^[+-]/, ''))])
    const linesWhere = (matches: (text: string) => boolean): number[] =>
      [...sourceText].flatMap(([line, text]) => matches(comparableText(text)) ? [line] : [])
    let quoted = linesWhere(text => wanted.has(text))
    if (quoted.length === 0 && quote.length >= MIN_PARTIAL_QUOTE_CHARS)
      quoted = linesWhere(text => [...wanted].some(part => text.includes(part)))
    // A quote that fits no line means that the number cannot be trusted either.
    if (quoted.length < 2)
      return quoted[0]
    if (cited === undefined)
      return undefined
    const near = quoted.includes(cited) ? cited : citedRow ?? cited
    return quoted.reduce((best, line) => Math.abs(line - near) < Math.abs(best - near) ? line : best)
  }

  if (cited === undefined || changed.has(cited))
    return cited
  return citedRow ?? (sourceText.has(cited) ? cited : undefined)
}

/** Classifies whether a finding belongs to the current diff, existing untouched lines, or outside the diff. */
export function classifyFindingScope(
  finding: ScopedFindingInput,
  addedLines: ReadonlyMap<string, ReadonlySet<number>>,
): FindingScope {
  if (finding.side === 'LEFT')
    return 'change'
  if (!finding.path || finding.line === undefined || !Number.isSafeInteger(finding.line) || finding.line <= 0)
    return 'unknown'

  const normalizedPath = normalizeRepoPath(finding.path)
  if (!normalizedPath)
    return 'unknown'

  const fileLines = addedLines.get(normalizedPath)
    ?? (finding.path !== normalizedPath ? addedLines.get(finding.path) : undefined)
  if (fileLines === undefined)
    return 'unknown'

  return fileLines.has(finding.line) ? 'change' : 'existing'
}

/** Detects whether a pull request reverts an earlier PR or commit, returning the target reference if known. */
export function detectRevertTarget(title: string, body?: string): RevertTarget | null {
  const trimmedTitle = title.trim()
  const textBody = body ?? ''

  const isRevertTitle = GITHUB_REVERT_TITLE_PATTERN.test(trimmedTitle)
    || CONVENTIONAL_REVERT_TITLE_PATTERN.test(trimmedTitle)

  const bodyPrMatch = REVERTS_PR_REF_PATTERN.exec(textBody) ?? REVERTS_PR_URL_PATTERN.exec(textBody)
  const prMatch = bodyPrMatch ?? (isRevertTitle
    ? TITLE_PR_SUFFIX_PATTERN.exec(trimmedTitle) ?? TITLE_PR_NUMBER_PATTERN.exec(trimmedTitle)
    : null)
  const targetRepo = prMatch?.[1]?.toLowerCase()
  const targetPrNumber = parsePositiveInt(prMatch?.[2])

  const shaMatch = REVERTS_COMMIT_SHA_PATTERN.exec(textBody)
  const targetSha = shaMatch?.[1]?.toLowerCase()

  if (!isRevertTitle && targetPrNumber === undefined && targetSha === undefined)
    return null

  return {
    ...(targetRepo !== undefined ? { targetRepo } : {}),
    ...(targetPrNumber !== undefined ? { targetPrNumber } : {}),
    ...(targetSha !== undefined ? { targetSha } : {}),
  }
}

/** Detects whether a pull request is a fix-forward addressing a regression from an earlier PR or commit. */
export function detectFixForwardTarget(title: string, body?: string): FixForwardTarget | null {
  if (detectRevertTarget(title, body) !== null)
    return null

  const trimmedTitle = title.trim()
  const textBody = body ?? ''
  const combined = `${trimmedTitle}\n${textBody}`

  const prMatch = FIX_FORWARD_REF_PATTERN.exec(combined) ?? FIX_FORWARD_URL_PATTERN.exec(combined)
  const targetRepo = prMatch?.[1]?.toLowerCase()
  const targetPrNumber = parsePositiveInt(prMatch?.[2])

  const shaMatch = FIX_FORWARD_SHA_PATTERN.exec(combined)
  const targetSha = shaMatch?.[1]?.toLowerCase()

  if (targetPrNumber !== undefined || targetSha !== undefined) {
    return {
      ...(targetRepo !== undefined ? { targetRepo } : {}),
      ...(targetPrNumber !== undefined ? { targetPrNumber } : {}),
      ...(targetSha !== undefined ? { targetSha } : {}),
      matchedSignal: (prMatch?.[0] ?? shaMatch?.[0] ?? 'fix-forward').trim(),
    }
  }

  if (FIX_TITLE_PATTERN.test(trimmedTitle) && /\b(?:regression|fix[- ]forward)\b/i.test(combined)) {
    return {
      matchedSignal: 'fix-regression-title',
    }
  }

  return null
}
