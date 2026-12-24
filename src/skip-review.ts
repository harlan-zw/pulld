import type { GitHubRestHelper } from './github.ts'
import type { MergeRiskFloorResult } from './presets/merge-risk.ts'
import type { WorkingReviewComment, WorkingStatus } from './review-format.ts'
import type { Result } from './types.ts'
import { stopOwnAutoMerge } from './action/plan-limit.ts'
import { notReviewedHeadline, renderNotReviewed } from './core/render.ts'
import { instructionLines } from './github-commands.ts'
import { neutralizeGitHubMarkdown } from './markdown-neutralize.ts'
import { isKnownInsideAuthor, isOwnApp } from './outside-authors.ts'
import { renderWorkingStatusComment } from './review-format.ts'
import { ok } from './types.ts'

const MAX_REASON_CHARS = 120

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

/** Says on the pull request that nobody reviewed this commit. `blocks` tells if the check must hold the merge. */
export async function publishSkip({ github, repoPath, overviewId, ownLogin, reason, isBlocked, ...comment }: WorkingReviewComment & {
  github: Pick<GitHubRestHelper, 'request'>
  repoPath: string
  /** Our comment, when there is one. */
  overviewId: number | undefined
  ownLogin: string | undefined
  reason: string
  /** An earlier review found a problem that is still open. */
  isBlocked: boolean
}): Promise<Result<{ blocks: boolean, title: string, summary: string }>> {
  const { prNumber, previousReview, repository, headSha, runUrl } = comment
  // A grey check lets GitHub merge, so an auto-merge that we turned on for an earlier commit must end here.
  const isStopped = await stopOwnAutoMerge({ github, repoPath, prNumber, ownLogin })
  const blocks = isBlocked || !isStopped
  const status: WorkingStatus = { result: 'skipped', state: 'declined', reason, blocks, autoMergeMayBeOn: !isStopped }
  const written = await github.request('comment', overviewId === undefined ? `${repoPath}/issues/${prNumber}/comments` : `${repoPath}/issues/comments/${overviewId}`, {
    method: overviewId === undefined ? 'POST' : 'PATCH',
    body: { body: renderWorkingStatusComment({ ...comment, status }) },
  })
  if (written._tag === 'Err')
    return written
  const text = renderNotReviewed({ ...status, ...(repository ? { repository } : {}), ...(headSha ? { headSha } : {}), ...(runUrl ? { runUrl } : {}), ...(previousReview ? { last: previousReview } : {}) }, '')
  return ok({ blocks, title: notReviewedHeadline(status), summary: text.slice(text.indexOf('\n')).trim() })
}
