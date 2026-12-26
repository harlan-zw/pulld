import { Buffer } from 'node:buffer'
import { isLockfilePath } from './presets/merge-risk.ts'
import { matchesGlob } from './profile.ts'

/** Over this size, nobody can assume that the reviewer read all of the diff. */
export const LARGE_DIFF_CHARS = 120_000

export interface ReviewDiff {
  diff: string
  /** True when part of the change is missing from `diff`. */
  truncated: boolean
  /** Changed files that `diff` leaves out, or shows only in part. */
  omittedFiles: string[]
  /** Built files, and generated files that do not fit. The review must name them, because only a person can check them. */
  skippedFiles: string[]
  /** Every file that the full diff names, with the old name of a rename. */
  files: string[]
  /** Files that the base commit marks as generated. */
  generatedFiles: string[]
  /** `diff` leaves these files out, because they only came with a merge of this branch. `paths` holds old names too. */
  alreadyMerged?: MergedFiles<readonly string[]> & { paths: ReadonlySet<string> }
}

/** Files that a pull request changes only because it merged the default branch. */
export interface MergedFiles<Files> { branch: string, files: Files }

// A bundle costs a lot to read and says little. CI must check that it matches the source.
const BUILT_FILES = new Set(['dist/action.mjs'])
export function isBuiltFile(path: string): boolean {
  return BUILT_FILES.has(path)
}

const DATA_FILE = /\.(?:arb|avif|csv|ftl|gif|ico|jpe?g|json5?|pdf|png|po|pot|strings|svg|tsv|webp|woff2?|xlf|xliff)$/i
// Tools read JSON config from the root folder and from hidden folders. These names count in every folder.
const CONFIG_JSON = /^[^/]+\.json5?$|(?:^|\/)(?:[^/]*\.config|(?:angular|app|biome|composer|deno|devcontainer|firebase|hooks|knip|lerna|manifest|mcp|nest-cli|nx|package|plugin|project|renovate|settings|tasks|tsconfig|turbo|vercel|workspace|wrangler)[^/]*)\.json5?$/i
const HIDDEN_PATH = /(?:^|\/)\./

/** True for data that cannot run in CI or at install. Only an ignored data file can change without a new review. */
export function isInertPath(path: string): boolean {
  return DATA_FILE.test(path) && !CONFIG_JSON.test(path) && !HIDDEN_PATH.test(path) && !isLockfilePath(path) && !matchesGlob(path, '**/dist/**')
}

/** True when a section changes only an ignored data file. A program, a link, a submodule or a second name that is not data needs a review. */
export function isIgnoredDataChange(file: DiffFile, ignorePaths: readonly string[]): boolean {
  const firstHunk = file.section.indexOf('\n@@ ')
  const header = firstHunk < 0 ? file.section : file.section.slice(0, firstHunk)
  return file.path !== undefined
    && [file.path, file.oldPath ?? file.path].every(path => isInertPath(path) && ignorePaths.some(glob => matchesGlob(path, glob)))
    && !/\n(?:(?:new|old|new file|deleted file) mode|index \S+) (?!100644)\d/.test(header)
}

/** Leaves built files out of a diff and returns their names. */
export function leaveOutBuiltFiles(diff: string): Pick<ReviewDiff, 'diff' | 'skippedFiles'> {
  const files = splitDiffFiles(diff)
  // A rename moves another file here, so it stays in the diff under both names.
  const skippedFiles = files.flatMap(file => file.path !== undefined && BUILT_FILES.has(file.path) && file.oldPath === undefined ? file.path : [])
  return skippedFiles.length === 0
    ? { diff, skippedFiles }
    : { diff: files.filter(file => !skippedFiles.includes(file.path ?? '')).map(file => file.section).join(''), skippedFiles }
}

// Drizzle writes a snapshot of the whole database for each migration. Version 1 keeps it beside the SQL.
const GENERATED_GLOBS = ['**/dist/**', '**/*.snap', '**/migrations/meta/*.json', '**/drizzle/meta/*.json', '**/migrations/*/snapshot.json', '**/drizzle/*/snapshot.json']
const TRANSLATION_FILE = /(?:^|\/)(?:i18n|l10n|langs?|languages?|locales?|messages|translations?)\/(?:.+\/)?[^/]+\.(?:arb|ftl|json5?|po|pot|properties|resx|strings|toml|xlf|xliff|ya?ml)$/i

const API_DESCRIPTION = /(?:^|\/)openapi[^/]*\.(?:json|ya?ml)$/i
const GENERATED_FOLDER = /(?:^|\/)(?:generated|__generated__)\//i

/** A file that a tool wrote and that holds only data. Its name is enough here, because nothing in it can run. */
function isGeneratedData(path: string): boolean {
  return isLockfilePath(path)
    || (API_DESCRIPTION.test(path) && !HIDDEN_PATH.test(path))
    || (isInertPath(path) && (GENERATED_FOLDER.test(path) || GENERATED_GLOBS.some(glob => matchesGlob(path, glob))))
}

export function isGeneratedPath(path: string, ignorePaths: readonly string[] = []): boolean {
  return isGeneratedData(path) || [...GENERATED_GLOBS, ...ignorePaths].some(glob => matchesGlob(path, glob))
}

/** What the base branch says about generated files, in `.gitattributes` and in our settings. The pull request cannot change that. */
export function readOwnerMarks({ generatedFiles = [], ignorePaths = [] }: { generatedFiles?: readonly string[] | undefined, ignorePaths?: readonly string[] | undefined }): (path: string) => boolean {
  return path => generatedFiles.includes(path) || ignorePaths.some(glob => matchesGlob(path, glob))
}

/** Git writes a name with special characters in quotes, with each other byte as an octal number. */
function unquoteGitName(name: string): string {
  if (!name.startsWith('"') || !name.endsWith('"') || name.length < 2)
    return name
  const escapes: Record<string, string> = { t: '\t', n: '\n', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v' }
  return Buffer.concat(name.slice(1, -1).split(/(\\[0-7]{3}|\\.)/).map(part =>
    /^\\[0-7]{3}$/.test(part)
      ? Buffer.from([Number.parseInt(part.slice(1), 8)])
      : Buffer.from(part.startsWith('\\') ? escapes[part[1]!] ?? part.slice(1) : part))).toString('utf8')
}

/** Names the file of one section. A rename gets its new name, because that is the file that a reader can open. */
function diffSectionPaths(section: string): { path: string | undefined, oldPath: string | undefined } {
  const firstHunk = section.indexOf('\n@@ ')
  const lines = (firstHunk < 0 ? section.slice(0, 16_384) : section.slice(0, firstHunk)).split('\n')
  const rest = (prefix: string): string | undefined => lines.find(line => line.startsWith(prefix))?.slice(prefix.length).replace(/\t$/, '')
  const value = (prefix: string): string | undefined => {
    const name = rest(prefix)
    return name === undefined ? undefined : unquoteGitName(name)
  }
  const side = (prefix: string): string | undefined => {
    const name = value(prefix)
    return name === undefined || name === '/dev/null' ? undefined : name.slice(2)
  }
  // A binary file or a mode change has the same name on both sides of the header.
  const header = rest('diff --git ')
  const same = header === undefined ? undefined : unquoteGitName(header.slice((header.length + 1) / 2)).slice(2)
  return {
    path: side('+++ ') ?? value('rename to ') ?? value('copy to ') ?? side('--- ') ?? same,
    oldPath: value('rename from '),
  }
}

export interface DiffFile {
  path: string | undefined
  /** The old name of a renamed file. */
  oldPath: string | undefined
  section: string
}

/** Splits a unified diff into one section for each file. Only a newline starts a line in Git, so `^` is not safe here. */
export function splitDiffFiles(diff: string): DiffFile[] {
  return diff.split(/(?<=^|\n)(?=diff --git )/).filter(Boolean).map(section => ({ ...diffSectionPaths(section), section }))
}

function readingRank(path: string | undefined, isGenerated: (path: string) => boolean): number {
  return path === undefined ? 0 : isGenerated(path) ? 2 : TRANSLATION_FILE.test(path) ? 1 : 0
}

/** Puts hand-written files first, then translations, then generated files. Removes duplicates. */
export function readingOrder(paths: readonly string[], isGenerated: (path: string) => boolean = isGeneratedPath): string[] {
  return [...new Set(paths)].sort((a, b) => readingRank(a, isGenerated) - readingRank(b, isGenerated))
}

/**
 * Fits a diff into `maxChars`. Hand-written files come first, then translations, then generated files.
 * Generated files stay in the diff when they fit, because a lockfile can hold a real problem. One that does not fit is
 * left to a person, and nothing is missing from the review then: no new run could ever read it. A program that only
 * looks generated counts as missing, unless the base branch marks it.
 */
export function fitReviewDiff(diff: string, maxChars: number, isMarked: (path: string) => boolean = () => false): Pick<ReviewDiff, 'diff' | 'truncated' | 'omittedFiles' | 'skippedFiles'> {
  if (diff.length <= maxChars)
    return { diff, truncated: false, omittedFiles: [], skippedFiles: [] }
  const files = splitDiffFiles(diff).map(file => ({ ...file, rank: readingRank(file.path, path => isMarked(path) || isGeneratedPath(path)) })).sort((a, b) => a.rank - b.rank)

  const kept: string[] = []
  const omitted: typeof files = []
  let room = maxChars
  for (const file of files) {
    if (file.section.length > room) {
      omitted.push(file)
      continue
    }
    kept.push(file.section)
    room -= file.section.length
  }
  // One file can be larger than the whole limit. Show its start instead of nothing.
  if (kept.length === 0) {
    const clipped = files[0]!.section.slice(0, maxChars)
    kept.push(clipped.slice(0, clipped.lastIndexOf('\n') + 1) || clipped)
  }
  // A rename can move code to such a name.
  const isForPerson = ({ path, oldPath }: DiffFile): boolean => path !== undefined && oldPath === undefined && (isMarked(path) || isGeneratedData(path))
  const missing = omitted.filter(file => !isForPerson(file))
  return {
    diff: kept.join(''),
    truncated: missing.length > 0,
    omittedFiles: missing.flatMap(file => file.path ?? []),
    skippedFiles: omitted.filter(isForPerson).flatMap(file => file.path ?? []),
  }
}

/**
 * Checks that a reviewer got every line of the patch. `reads` holds the text of each look, and a line counts only
 * when it is there in full, under its own number. The files are empty when no look shows a line of the patch.
 */
export function checkPatchReads(diff: string, reads: readonly string[] = []): { isWhole: boolean, unreadFiles: string[] } {
  // Claude Code prints a line without the carriage return of Windows.
  const clean = (line: string): string => line.replace(/\r$/, '')
  const got = new Set<number>()
  const lines = diff.replace(/\n$/, '').split('\n').map(clean)
  for (const row of reads.flatMap(text => text.split('\n'))) {
    const [prefix = '', number] = /^ *(\d+)[\t→]/.exec(row) ?? []
    const index = Number(number) - 1
    if (prefix && lines[index] === clean(row.slice(prefix.length)))
      got.add(index)
  }
  let start = 0
  const unreadFiles = splitDiffFiles(diff).flatMap(({ path, section }) => {
    const first = start
    start += section.replace(/\n$/, '').split('\n').length
    return path !== undefined && got.size > 0 && lines.slice(first, start).some((_, offset) => !got.has(first + offset)) ? path : []
  })
  return { isWhole: got.size === lines.length, unreadFiles }
}

/** A release that only brings the default branch to another one has nothing else, so there the reviewer reads all of it. */
function leaveOutMergedFiles(diff: string, merged: MergedFiles<ReadonlySet<string>> | undefined, isMarked: (path: string) => boolean, keep?: ReadonlySet<string>): Pick<ReviewDiff, 'diff' | 'alreadyMerged'> {
  if (!merged?.files.size)
    return { diff }
  const isMerged = ({ path, oldPath }: DiffFile): boolean => path !== undefined && merged.files.has(path) && merged.files.has(oldPath ?? path)
  const files = splitDiffFiles(diff)
  const own = files.filter(file => !isMerged(file))
  if (own.length === files.length || !own.some(({ path }) => path === undefined || !(isMarked(path) || isGeneratedPath(path))))
    return { diff }
  const isKept = ({ path, oldPath }: DiffFile): boolean => (path !== undefined && keep?.has(path) === true) || (oldPath !== undefined && keep?.has(oldPath) === true)
  const leftOut = files.filter(file => isMerged(file) && !isKept(file))
  return leftOut.length > 0
    ? {
        diff: files.filter(file => !leftOut.includes(file)).map(file => file.section).join(''),
        alreadyMerged: {
          branch: merged.branch,
          files: leftOut.map(file => file.path!),
          paths: new Set(leftOut.flatMap(({ path, oldPath }) => [path!, ...(oldPath ? [oldPath] : [])])),
        },
      }
    : { diff }
}

/** Turns the full diff of a pull request into what the reviewer reads, and accounts for every file in it. */
export function readReviewDiff(fullDiff: string, maxChars: number, options: { ignorePaths?: readonly string[] | undefined, generatedFiles?: string[], merged?: MergedFiles<ReadonlySet<string>> | undefined, keep?: ReadonlySet<string> | undefined } = {}): ReviewDiff {
  const generatedFiles = options.generatedFiles ?? []
  const isMarked = readOwnerMarks({ generatedFiles, ignorePaths: options.ignorePaths })
  const { diff: readable, skippedFiles } = leaveOutBuiltFiles(fullDiff)
  const { diff, ...left } = leaveOutMergedFiles(readable, options.merged, isMarked, options.keep)
  const files = splitDiffFiles(fullDiff).flatMap(file => [
    ...(file.path === undefined ? [] : [file.path]),
    ...(file.oldPath === undefined ? [] : [file.oldPath]),
  ])
  const fitted = fitReviewDiff(diff, maxChars, isMarked)
  return {
    ...fitted,
    skippedFiles: [...skippedFiles, ...fitted.skippedFiles],
    files: [...new Set(files)],
    generatedFiles,
    ...left,
  }
}
