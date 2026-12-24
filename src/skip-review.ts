import type { EndedAs, PullRequestFacts, ReviewEnding } from './core/ending.ts'
import type { GitHubRestHelper } from './github.ts'
import type { MergeRiskFloorResult, PullRequestFile } from './presets/merge-risk.ts'
import type { WorkingReviewComment, WorkingStatus } from './review-format.ts'
import type { Result } from './types.ts'
import { stopOwnAutoMerge } from './action/plan-limit.ts'
import { canMergeAlone, endReview } from './core/ending.ts'
import { notReviewedHeadline, renderNotReviewed } from './core/render.ts'
import { instructionLines } from './github-commands.ts'
import { neutralizeGitHubMarkdown } from './markdown-neutralize.ts'
import { isKnownInsideAuthor, isOwnApp } from './outside-authors.ts'
import { isProsePath } from './presets/merge-risk.ts'
import { renderWorkingStatusComment } from './review-format.ts'
import { ok } from './types.ts'

const MAX_REASON_CHARS = 120
/** Programs read many `.txt` files, such as `robots.txt`, and an agent follows the files of a skill and of a prompt. */
const READ_BY_PROGRAMS = /\.txt$|(?:^|\/)(?:skills|prompts)\//i

/** The words after `[skip review]`, when the description has that line as an instruction. */
export function readSkipLine(description: unknown): { reason: string } | undefined {
  for (const line of instructionLines(typeof description === 'string' ? description : '')) {
    const found = /^ {0,3}\[skip review\](?:\s(.*))?$/i.exec(line)
    if (found)
      return { reason: found[1]?.trim() ?? '' }
  }
}

/** One short line of plain text. It cannot mention anybody, show a picture, hide text or end our quote. */
export function cleanSkipReason(reason: string): string {
  const plain = neutralizeGitHubMarkdown(reason.replaceAll(/[*[\]<>`~|\\]/g, '').replaceAll('"', '\''), { mode: 'pr-body' })
  const chars = [...plain.replaceAll(/\s+/g, ' ').trim()]
  return chars.length > MAX_REASON_CHARS ? `${chars.slice(0, MAX_REASON_CHARS).join('').replace(/\s\S*$/, '')}...` : chars.join('')
}

export type SkipDecision
  = | { _tag: 'NotAsked' }
    | { _tag: 'Skip', reason: string }
    /** The review runs, and the comment says why. */
    | { _tag: 'Refused', why: string }

/**
 * Decides if the author of `pull` can have no review. Pass the pull request as GitHub has it now, so that a line that is
 * gone has no effect. Only a person who can push, or an App of the owner, can ask. For everybody else, the line is only text.
 * Leave out `rules` when nobody could read all of the settings on the base branch, all changed files or the earlier result.
 */
export async function decideSkip(
  pull: Record<string, unknown>,
  repository: Parameters<typeof isOwnApp>[1],
  rules: { allowed: boolean, floor: MergeRiskFloorResult } | undefined,
): Promise<SkipDecision> {
  const line = readSkipLine(pull.body)
  if (!line || !(await isKnownInsideAuthor(pull, repository) || await isOwnApp(pull.user, repository)))
    return { _tag: 'NotAsked' }
  const refuse = (why: string): SkipDecision => ({ _tag: 'Refused', why: `The author asked to skip this review. ${why}` })
  if (!rules)
    return refuse('We could not check if this repository allows that.')
  if (!rules.allowed)
    return refuse('The settings of this repository do not allow that.')
  // Nobody may skip these alone. A proven patch bump changes only a number.
  const { floor } = rules
  if ((floor.hasProtectedPaths || floor.hasSensitivePaths) && !floor.packagePatchVersion)
    return refuse(`A change to ${/`[^`]+`/.exec(floor.reasons[0] ?? '')?.[0] ?? 'one of these files'} always gets one.`)
  return { _tag: 'Skip', reason: cleanSkipReason(line.reason) }
}

/**
 * True when people are the only readers of every changed file. A rule file is always a protected path, so it never counts.
 * Files that the settings ignore count here too, because nobody looks at this change.
 */
export function changesOnlyDocs(files: readonly PullRequestFile[], floor: Pick<MergeRiskFloorResult, 'hasProtectedPaths' | 'hasSensitivePaths'>): boolean {
  return files.length > 0 && !floor.hasProtectedPaths && !floor.hasSensitivePaths
    && files.every(file => [file.path, file.previousFilename ?? file.path].every(path => isProsePath(path) && !READ_BY_PROGRAMS.test(path)))
}

/** Says on the pull request that nobody reviewed this commit. The ending tells if that holds the merge. */
export async function publishSkip({ github, repoPath, overviewId, readOwnLogin, reason, because, openBlocker, hasCheck, ...comment }: WorkingReviewComment & Pick<WorkingStatus, 'reason'> & {
  github: Pick<GitHubRestHelper, 'request'>
  repoPath: string
  /** Our comment, when there is one. */
  overviewId: number | undefined
  readOwnLogin: () => Promise<string | undefined>
  because: EndedAs<'skipped'>['because']
} & Pick<PullRequestFacts, 'openBlocker' | 'hasCheck'>): Promise<Result<{ ending: ReviewEnding, title: string, summary: string }>> {
  const { prNumber, previousReview, repository, headSha, runUrl } = comment
  const autoMerge = await stopOwnAutoMerge({ github, repoPath, prNumber, headSha, readOwnLogin })
  const ending = endReview({ reviewer: 'was not asked', because }, { openBlocker, hasCheck, autoMerge })
  const status: WorkingStatus = {
    result: 'skipped',
    state: 'declined',
    ...(reason ? { reason } : {}),
    ...(because === 'only docs' ? { skippedFor: 'docs' } : {}),
    blocks: ending.check === 'red',
    autoMergeMayBeOn: canMergeAlone(autoMerge),
  }
  const written = await github.request('comment', overviewId === undefined ? `${repoPath}/issues/${prNumber}/comments` : `${repoPath}/issues/comments/${overviewId}`, {
    method: overviewId === undefined ? 'POST' : 'PATCH',
    body: { body: renderWorkingStatusComment({ ...comment, status }) },
  })
  if (written._tag === 'Err')
    return written
  const text = renderNotReviewed({ ...status, ...(repository ? { repository } : {}), ...(headSha ? { headSha } : {}), ...(runUrl ? { runUrl } : {}), ...(previousReview ? { last: previousReview } : {}) }, '')
  return ok({ ending, title: notReviewedHeadline(status), summary: text.slice(text.indexOf('\n')).trim() })
}
