import { isLockfilePath } from './presets/merge-risk.ts'
import { matchesGlob } from './profile.ts'
import { extractPatchPaths } from './publisher/patch.ts'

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

function diffSectionPath(section: string): string | undefined {
  const firstHunk = section.indexOf('\n@@ ')
  // The new name comes last, so a rename names the file that a reader can open.
  return extractPatchPaths(firstHunk < 0 ? section.slice(0, 4096) : section.slice(0, firstHunk)).at(-1)
}

/** Splits a unified diff into one section for each file. Every line inside a hunk starts with a marker, so headers are safe to match. */
export function splitDiffFiles(diff: string): Array<{ path: string | undefined, section: string }> {
  return diff.split(/^(?=diff --git )/m).filter(Boolean).map(section => ({ path: diffSectionPath(section), section }))
}

/**
 * Fits a diff into `maxChars`. Hand-written files come first, then translations, then generated files.
 * Generated files stay in the diff when they fit, because a lockfile can hold a real problem.
 */
export function fitReviewDiff(diff: string, maxChars: number, isGenerated: (path: string) => boolean = isGeneratedPath): ReviewDiff {
  if (diff.length <= maxChars)
    return { diff, truncated: false, omittedFiles: [] }
  const rank = (path: string | undefined): number =>
    path === undefined ? 0 : isGenerated(path) ? 2 : TRANSLATION_FILE.test(path) ? 1 : 0
  const files = splitDiffFiles(diff).map(file => ({ ...file, rank: rank(file.path) })).sort((a, b) => a.rank - b.rank)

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
