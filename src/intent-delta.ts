import type { PullRequestFile } from './presets/merge-risk.ts'
import { isProsePath } from './presets/merge-risk.ts'
import { isProtectedPath, matchesGlob, normalizeRepoRelativePath } from './profile.ts'

export type DiffIntentClass = 'zero_delta' | 'trivial' | 'same_intent' | 'different'

export type IntentDeltaDecision
  = | {
    _tag: 'ShortCircuitReview'
    intentClass: 'zero_delta' | 'trivial'
    reason: string
    carryForwardApproval: boolean
  }
  | {
    _tag: 'IncrementalWithCarryForward'
    intentClass: 'same_intent'
    reason: string
    preserveAutoMergeOnPass: boolean
  }
  | {
    _tag: 'FullReviewRequired'
    intentClass: 'different'
    reason: string
  }

export interface DeterministicIntentDeltaInput {
  /** Unified diff between `lastReviewedSha` and current `headSha`. */
  incrementalDiff: string
  /** Files modified in the incremental push (since `lastReviewedSha`). */
  incrementalFiles?: readonly PullRequestFile[]
  /** Paths already touched in the previously reviewed diff (for scope expansion detection). */
  priorPrPaths?: readonly string[]
  /** True when any file in the incremental diff touches protected or sensitive paths. */
  hasProtectedOrSensitivePaths?: boolean
  /** True when the previous review outcome was Ready/Fast with zero open blocking findings. */
  priorVerdictReady: boolean
  /** Number of open blocking findings remaining from the prior review. */
  priorOpenFindingsCount: number
  /** True when a human already approved or the auto-merge label is present. */
  hasHumanApprovalOrAutoMergeLabel: boolean
  /** Optional repo-configured ignore globs. */
  ignorePaths?: readonly string[]
  /** Optional extra protected path patterns. */
  extraProtectedPaths?: readonly string[]
  /** Max changed code lines eligible for same-intent carry-forward (default 80). */
  maxSameIntentLines?: number
}

const SLASH_COMMENT_EXT_PATTERN = /\.(?:[cm]?[jt]sx?|go|rs|java|c|cc|cpp|h|hpp|cs|swift|kt|scala)$/i
const SLASH_SINGLE_LINE_COMMENT_PATTERN = /^\s*\/\/.*$/
const PURE_WHITESPACE_ONLY_PATTERN = /^\s*$/
const UNCERTAIN_DIFF_LINE_PATTERN = /^(?:old mode |new mode |Binary files |GIT binary patch|rename from |rename to |copy from |copy to |new file mode |deleted file mode |Subproject commit )/

interface ParsedIncrementalStats {
  files: string[]
  semanticAddedLines: number
  semanticRemovedLines: number
  commentOrWhitespaceOnlyChanges: number
  hasUncertainDiffMetadata: boolean
  hasHunk: boolean
}

function isSafeCommentOrWhitespaceLine(content: string, filePath: string | null): boolean {
  if (PURE_WHITESPACE_ONLY_PATTERN.test(content))
    return true
  if (filePath && SLASH_COMMENT_EXT_PATTERN.test(filePath) && SLASH_SINGLE_LINE_COMMENT_PATTERN.test(content))
    return true
  return false
}

function parseIncrementalDiffStats(
  unifiedDiff: string,
  ignorePaths: readonly string[],
  extraProtectedPaths: readonly string[],
): ParsedIncrementalStats {
  const files: string[] = []
  let semanticAddedLines = 0
  let semanticRemovedLines = 0
  let commentOrWhitespaceOnlyChanges = 0
  let hasUncertainDiffMetadata = false
  let hasHunk = false

  let currentFile: string | null = null
  let currentFileIgnored = false
  let inHunk = false

  const lines = unifiedDiff.replaceAll('\r\n', '\n').split('\n')
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      inHunk = false
      currentFile = null
      currentFileIgnored = false
      const match = /^diff --git a\/.+? b\/(.+)$/.exec(line)
      if (match?.[1]) {
        const normalized = normalizeRepoRelativePath(match[1].replace(/^"|"$/g, ''))
        currentFile = normalized
        const isProtected = isProtectedPath(normalized, extraProtectedPaths)
        currentFileIgnored = !isProtected && ignorePaths.some(pattern => matchesGlob(normalized, pattern))
        if (!currentFileIgnored && !files.includes(normalized))
          files.push(normalized)
      }
      continue
    }

    if (currentFileIgnored)
      continue

    if (UNCERTAIN_DIFF_LINE_PATTERN.test(line)) {
      hasUncertainDiffMetadata = true
      continue
    }

    if (line.startsWith('@@ ')) {
      inHunk = true
      hasHunk = true
      continue
    }

    if (!inHunk)
      continue

    if (line.startsWith('+++ ') || line.startsWith('--- '))
      continue

    if (line.startsWith('+')) {
      const content = line.slice(1)
      if (isSafeCommentOrWhitespaceLine(content, currentFile))
        commentOrWhitespaceOnlyChanges++
      else
        semanticAddedLines++
      continue
    }

    if (line.startsWith('-')) {
      const content = line.slice(1)
      if (isSafeCommentOrWhitespaceLine(content, currentFile))
        commentOrWhitespaceOnlyChanges++
      else
        semanticRemovedLines++
    }
  }

  return {
    files,
    semanticAddedLines,
    semanticRemovedLines,
    commentOrWhitespaceOnlyChanges,
    hasUncertainDiffMetadata,
    hasHunk,
  }
}

/**
 * Deterministic intent-delta classifier for follow-up pushes (`pull_request.synchronize`).
 *
 * - `zero_delta` / `trivial`: short-circuits redundant re-review only when the diff is
 *   complete, has no mode/binary/rename/file-lifecycle changes, and proves unchanged semantics.
 * - `same_intent`: runs incremental review and carries forward human approval / auto-merge
 *   when the push stays inside prior scope without touching protected or sensitive paths.
 * - `different`: requires full review and fresh approval.
 */
export function classifyDeterministicIntentDelta(input: DeterministicIntentDeltaInput): IntentDeltaDecision {
  const ignorePaths = input.ignorePaths ?? []
  const extraProtectedPaths = input.extraProtectedPaths ?? []
  const maxSameIntentLines = input.maxSameIntentLines ?? 80

  const stats = parseIncrementalDiffStats(input.incrementalDiff, ignorePaths, extraProtectedPaths)
  const touchedPaths = input.incrementalFiles && input.incrementalFiles.length > 0
    ? input.incrementalFiles.map(file => normalizeRepoRelativePath(file.path))
    : stats.files

  const touchesProtected = input.hasProtectedOrSensitivePaths === true
    || touchedPaths.some(path => isProtectedPath(path, extraProtectedPaths))

  if (touchesProtected) {
    return {
      _tag: 'FullReviewRequired',
      intentClass: 'different',
      reason: 'Follow-up push touches protected or sensitive paths; full review and fresh approval required.',
    }
  }

  if (stats.hasUncertainDiffMetadata) {
    return {
      _tag: 'FullReviewRequired',
      intentClass: 'different',
      reason: 'Follow-up push contains binary, mode, rename, or file add/delete changes; requires full review.',
    }
  }

  if (touchedPaths.length > 0 && !stats.hasHunk) {
    return {
      _tag: 'FullReviewRequired',
      intentClass: 'different',
      reason: 'Follow-up push touched files without inspectable text diff hunks; requires full review.',
    }
  }

  const totalSemanticLines = stats.semanticAddedLines + stats.semanticRemovedLines

  if (touchedPaths.length === 0 && input.incrementalDiff.trim().length === 0) {
    if (input.priorVerdictReady && input.priorOpenFindingsCount === 0) {
      return {
        _tag: 'ShortCircuitReview',
        intentClass: 'zero_delta',
        reason: 'Follow-up push has zero diff since last Ready review; reusing prior verdict.',
        carryForwardApproval: input.hasHumanApprovalOrAutoMergeLabel,
      }
    }
    return {
      _tag: 'IncrementalWithCarryForward',
      intentClass: 'same_intent',
      reason: 'Follow-up push has zero diff, but prior review was not Ready; running incremental verification.',
      preserveAutoMergeOnPass: input.hasHumanApprovalOrAutoMergeLabel,
    }
  }

  if (touchedPaths.length === 0 && input.incrementalDiff.trim().length > 0) {
    return {
      _tag: 'FullReviewRequired',
      intentClass: 'different',
      reason: 'Follow-up push contains unparsed diff content without recognized file headers; requires full review.',
    }
  }

  const allProse = touchedPaths.length > 0 && touchedPaths.every(path => isProsePath(path, extraProtectedPaths))
  if ((totalSemanticLines === 0 || (allProse && totalSemanticLines <= 20)) && input.priorVerdictReady && input.priorOpenFindingsCount === 0) {
    return {
      _tag: 'ShortCircuitReview',
      intentClass: 'trivial',
      reason: totalSemanticLines === 0
        ? 'Follow-up push changes only single-line // comments or whitespace since last Ready review; reusing prior verdict.'
        : 'Follow-up push makes a small prose-only edit since last Ready review; reusing prior verdict.',
      carryForwardApproval: input.hasHumanApprovalOrAutoMergeLabel,
    }
  }

  const hasAddedOrRemovedFile = input.incrementalFiles?.some(
    file => file.status === 'added' || file.status === 'removed' || file.status === 'renamed',
  ) ?? false

  if (hasAddedOrRemovedFile) {
    return {
      _tag: 'FullReviewRequired',
      intentClass: 'different',
      reason: 'Follow-up push adds, removes, or renames files; treating as expanded scope.',
    }
  }

  if (input.priorPrPaths && input.priorPrPaths.length > 0) {
    const priorSet = new Set(input.priorPrPaths.map(normalizeRepoRelativePath))
    const expandedPath = touchedPaths.find(path => !priorSet.has(path))
    if (expandedPath) {
      return {
        _tag: 'FullReviewRequired',
        intentClass: 'different',
        reason: `Follow-up push expands scope into previously untouched file \`${expandedPath}\`.`,
      }
    }
  }

  if (totalSemanticLines > maxSameIntentLines) {
    return {
      _tag: 'FullReviewRequired',
      intentClass: 'different',
      reason: `Follow-up push changes ${totalSemanticLines} semantic lines (above ${maxSameIntentLines}); requires fresh review.`,
    }
  }

  return {
    _tag: 'IncrementalWithCarryForward',
    intentClass: 'same_intent',
    reason: `Follow-up push stays within prior PR scope (${totalSemanticLines} semantic lines); carrying forward approval once incremental review and CI pass.`,
    preserveAutoMergeOnPass: input.hasHumanApprovalOrAutoMergeLabel,
  }
}
