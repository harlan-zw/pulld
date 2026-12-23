import { Buffer } from 'node:buffer'
import { isLockfilePath } from './presets/merge-risk.ts'
import { matchesGlob } from './profile.ts'

export interface ReviewDiff {
  diff: string
  /** True when part of the change is missing from `diff`. */
  truncated: boolean
  /** Changed files that `diff` leaves out, or shows only in part. */
  omittedFiles: string[]
}

const GENERATED_GLOBS = ['**/dist/**', '**/*.snap', '**/migrations/meta/*.json', '**/drizzle/meta/*.json']
const TRANSLATION_FILE = /(?:^|\/)(?:i18n|l10n|langs?|languages?|locales?|messages|translations?)\/(?:.+\/)?[^/]+\.(?:arb|ftl|json5?|po|pot|properties|resx|strings|toml|xlf|xliff|ya?ml)$/i

export function isGeneratedPath(path: string, ignorePaths: readonly string[] = []): boolean {
  return isLockfilePath(path) || [...GENERATED_GLOBS, ...ignorePaths].some(glob => matchesGlob(path, glob))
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
function diffSectionPath(section: string): string | undefined {
  const firstHunk = section.indexOf('\n@@ ')
  const lines = (firstHunk < 0 ? section.slice(0, 16_384) : section.slice(0, firstHunk)).split('\n')
  const rest = (prefix: string): string | undefined => lines.find(line => line.startsWith(prefix))?.slice(prefix.length).replace(/\t$/, '')
  const value = (prefix: string): string | undefined => {
    const name = rest(prefix)
    return name === undefined ? undefined : unquoteGitName(name)
  }
  for (const name of [value('+++ '), value('--- ')]) {
    if (name !== undefined && name !== '/dev/null')
      return name.slice(2)
  }
  const renamed = value('rename to ') ?? value('copy to ')
  if (renamed !== undefined)
    return renamed
  // A binary file or a mode change has the same name on both sides of the header.
  const header = rest('diff --git ')
  return header === undefined ? undefined : unquoteGitName(header.slice((header.length + 1) / 2)).slice(2)
}

/** Splits a unified diff into one section for each file. Only a newline starts a line in Git, so `^` is not safe here. */
export function splitDiffFiles(diff: string): Array<{ path: string | undefined, section: string }> {
  return diff.split(/(?<=^|\n)(?=diff --git )/).filter(Boolean).map(section => ({ path: diffSectionPath(section), section }))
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
 * Generated files stay in the diff when they fit, because a lockfile can hold a real problem.
 */
export function fitReviewDiff(diff: string, maxChars: number, isGenerated: (path: string) => boolean = isGeneratedPath): ReviewDiff {
  if (diff.length <= maxChars)
    return { diff, truncated: false, omittedFiles: [] }
  const files = splitDiffFiles(diff).map(file => ({ ...file, rank: readingRank(file.path, isGenerated) })).sort((a, b) => a.rank - b.rank)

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
  return {
    diff: kept.join(''),
    truncated: true,
    omittedFiles: omitted.flatMap(file => file.path ?? []),
  }
}
