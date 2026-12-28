import type { ReviewResult } from './core/result.ts'
import type { ReviewDiff } from './review-diff.ts'
import type { JsonObject } from './types.ts'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { GIT_DIFF_PATCH, readChangedContent } from './git-diff.ts'
import { isBlockingFinding } from './presets/scoring.ts'
import { isIgnoredDataChange, LARGE_DIFF_CHARS, readingOrder, splitDiffFiles } from './review-diff.ts'
import { isReviewInstructionPath } from './snapshot.ts'

const execFileAsync = promisify(execFile)

/**
 * A later push often adds a few lines to a change that a review read already. The next review then reads those lines,
 * and checks each open problem. The comment of the last review says what it covered. Any doubt means that the whole
 * change is read again.
 */

/** After this many small reviews in a row, the next one reads the whole change. */
export const MAX_SMALL_REVIEWS = 4
/** New lines that are most of the change save too little. */
const MAX_SHARE = 0.6
/** The reviewer pays for each name. */
const MAX_NAMED_BASE_FILES = 100
export const NEW_LINES_FILE = '.pulld-incremental.patch'

/** One hash for the settings that decide how a review reads a change. Another hash means another review. */
export function hashReviewSettings(settings: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(settings)).digest('hex')
}

export type CoveredReview = ReviewResult & Required<Pick<ReviewResult, 'full' | 'settings' | 'covers'>>

/** The last review, if it covered the whole change and a later one can build on it. */
export function findCoveredReview(last: ReviewResult | undefined, settings: string): CoveredReview | undefined {
  const { full, covers } = last ?? {}
  if (!last || !full || !covers || last.settings !== settings || last.omitted || last.lostBlockers)
    return
  // Nobody can check a doubt about the change itself, or a request that names no problem, in a few new lines.
  const namesProblem = last.problems.some(problem => problem.state !== 'fixed' && isBlockingFinding(problem))
  return last.result === 'dismiss' || (last.result === 'blocked' && !namesProblem) ? undefined : { ...last, full, covers, settings }
}

/** These hold words and plans for people. A reviewer reads them, and they do not change how it reviews. */
const TEXT_RULES = new Set(['COPY.md', 'VISION.md', 'GLOSSARY.md'])

/** The commits of a review, and what it read of them. */
export interface ReviewedCommits { head: string, base: string, diff: ReviewDiff }

export interface ChangeSince {
  /** Files of the pull request with something new, also when nobody can read them. Empty when the change is the same. */
  files: string[]
  /** The new lines, in the order of a review. */
  patch: string
  /** Files that only the base branch changed. */
  fromBase: string[]
  /** Only data changed that the settings ignore, such as images. */
  isOnlyIgnoredData: boolean
}

/**
 * Compares what the pull request changes now with what it changed at the last review, file by file.
 *
 * A file is the same only with the same content before and after the change. The same lines at another place are new, and
 * so is a file where a merge dropped what the base branch did. Undefined means that the whole change must be read.
 */
export async function readChangeSince(workspaceDir: string, { last, now, ignorePaths = [] }: {
  last: ReviewedCommits
  now: ReviewedCommits
  ignorePaths?: readonly string[] | undefined
}): Promise<ChangeSince | undefined> {
  const git = (...args: string[]) => execFileAsync('git', args, { cwd: workspaceDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).then(({ stdout }) => stdout)
  const parting = (a: string, b: string) => git('merge-base', a, b).then(sha => sha.trim())
  /** A review names these files and does not read them. */
  const isOnlyNamed = ({ diff }: ReviewedCommits, path: string) => diff.skippedFiles.includes(path) || diff.alreadyMerged?.paths.has(path) === true
  return (async () => {
    // After a rebase or a force push, nobody can say what the last review read.
    if (last.diff.truncated || now.diff.truncated || await parting(last.head, now.head) !== last.head)
      return
    // Nobody can say that all of a large change was read. When it gets smaller, it can be Ready again.
    if (last.diff.diff.length > LARGE_DIFF_CHARS && now.diff.diff.length <= LARGE_DIFF_CHARS)
      return
    const [lastStart, start] = await Promise.all([parting(last.base, last.head), parting(now.base, now.head)])
    const [before, after, since, base] = await Promise.all([
      readChangedContent(workspaceDir, lastStart, last.head),
      readChangedContent(workspaceDir, start, now.head),
      readChangedContent(workspaceDir, last.head, now.head),
      readChangedContent(workspaceDir, last.base, now.base),
    ])
    if ([...base.keys()].some(path => isReviewInstructionPath(path) && !TEXT_RULES.has(path)))
      return
    // The last review can have named a file that this one does not name. Then nobody has read it.
    const isUnread = (path: string) => after.has(path) && isOnlyNamed(last, path) && !isOnlyNamed(now, path)
    const isMerged = (path: string) => now.diff.alreadyMerged?.paths.has(path) === true
    // A pure rename only showed a move on the last review. If the base deleted or rewrote its old path, the file is new now.
    const renamedFrom = (diff: string) => new Map(
      splitDiffFiles(diff).flatMap(({ path, oldPath }) => path !== undefined && oldPath !== undefined ? [[path, oldPath] as const] : []),
    )
    const lastRename = renamedFrom(last.diff.diff)
    const nowRename = renamedFrom(now.diff.diff)
    const lostRename = (path: string) => {
      const from = lastRename.get(path)
      return from !== undefined && after.has(path) && !isMerged(path) && (nowRename.get(path) !== from || base.has(from))
    }
    const files = [...new Set([...before.keys(), ...after.keys()])]
      // A file that left the change with the same content is on the base branch now.
      .filter(path => isUnread(path) || lostRename(path) || (before.get(path) !== after.get(path) && !isMerged(path) && (after.has(path) || since.has(path))))
    const fromBase = [...since.keys()].filter(path => !before.has(path) && !after.has(path) && !isMerged(path))
    if (files.length === 0)
      return { files, patch: '', fromBase, isOnlyIgnoredData: false }

    // With another content on the base branch, the lines since the last review can hide what the merge dropped.
    const baseContent = (content: string | undefined) => content?.split(' ').filter((_, i) => i === 0 || i === 2).join(' ')
    const isWhole = (path: string) => after.has(path) && (isUnread(path) || lostRename(path) || baseContent(before.get(path)) !== baseContent(after.get(path)))
    const [wholePatch, sincePatch] = await Promise.all([git(...GIT_DIFF_PATCH, start, now.head), git(...GIT_DIFF_PATCH, last.head, now.head)])
    const skipped = new Set(now.diff.skippedFiles)
    const pick = (patch: string, isWanted: (path: string) => boolean) => splitDiffFiles(patch)
      .filter(({ path, oldPath }) => !skipped.has(path ?? '') && [path, oldPath].some(name => name !== undefined && files.includes(name) && isWanted(name)))
    const wholeSections = pick(wholePatch, isWhole)
    const wholePaths = new Set(wholeSections.flatMap(({ path, oldPath }) => [path, oldPath].filter((name): name is string => name !== undefined)))
    const sinceSections = pick(sincePatch, path => !isWhole(path))
      .filter(({ path, oldPath }) => !wholePaths.has(path ?? '') && !wholePaths.has(oldPath ?? ''))
    const sections = [...wholeSections, ...sinceSections]
    const shown = new Set(sections.flatMap(({ path, oldPath }) => [path, oldPath]))
    if (files.some(path => after.has(path) && !skipped.has(path) && !shown.has(path)))
      return
    const order = readingOrder(sections.flatMap(({ path }) => path ?? []), path => now.diff.generatedFiles.includes(path))
    const patch = sections.toSorted((a, b) => order.indexOf(a.path!) - order.indexOf(b.path!)).map(({ section }) => section).join('')
    const isOnlyIgnoredData = files.every(path => !skipped.has(path)) && sections.every(file => isIgnoredDataChange(file, ignorePaths))
    return isOnlyIgnoredData || patch.length <= now.diff.diff.length * MAX_SHARE ? { files, patch, fromBase, isOnlyIgnoredData } : undefined
  })().catch(() => undefined)
}

/** What the reviewer finds in `.pulld-context.json` about the last review. */
export function newLinesContext(last: CoveredReview, { fromBase }: ChangeSince): JsonObject {
  return {
    incrementalDiffFile: NEW_LINES_FILE,
    incrementalReview: { sinceHeadSha: last.covers.head, diffFile: NEW_LINES_FILE },
    lastReview: { result: last.result, ...(last.flag ? { flag: last.flag } : {}), ...(last.risk ? { risk: last.risk } : {}) },
    ...(fromBase.length > 0 ? { fromBase: { files: fromBase.slice(0, MAX_NAMED_BASE_FILES), count: fromBase.length } } : {}),
  }
}

/** Added to the usual instructions of a reviewer. */
export function explainNewLines(last: CoveredReview, { fromBase }: ChangeSince): string {
  return [
    `An earlier review read this pull request up to commit ${last.covers.head}. \`${NEW_LINES_FILE}\` holds only what is new since then, so read that file first.`,
    'Review those lines, and any older line whose behavior they change. The files are at the newest commit, and `.pulld-diff.patch` holds the whole change. Look into it when you need it, and do not read all of it again.',
    'Report a problem in an older line only if something new causes it.',
    'Before you call an earlier problem "gone" in a file without new lines, open that file and give the line that shows it.',
    ...(fromBase.length > 0 ? ['`fromBase` in `.pulld-context.json` names files that came with a merge of the base branch. This change must still work with them: look up what it calls there.'] : []),
  ].join('\n')
}
