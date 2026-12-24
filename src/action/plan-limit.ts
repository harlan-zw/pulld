import type { AutoMergeOwner, Hold } from '../core/ending.ts'
import type { GitHubRestHelper } from '../github.ts'
import type { WorkingStatus } from '../review-format.ts'
import { MAY_MERGE } from '../core/render.ts'
import { githubObject } from '../github-auth.ts'

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

/** Reads as `24 December at 23:00 UTC`. Rounds up, because a retry before the reset fails again. */
export function formatResetTime(retryAt: string | undefined, now: number = Date.now()): string | undefined {
  const at = Date.parse(retryAt ?? '')
  if (!Number.isFinite(at) || at <= now)
    return undefined
  const date = new Date(Math.ceil(at / 60_000) * 60_000)
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} at ${date.toISOString().slice(11, 16)} UTC`
}

const HOLD_REASONS: Record<Hold, string | undefined> = {
  unconfirmed: 'The provider did not confirm the limit',
  earlier_problem: 'The last review found a problem',
  partial_review: 'The last review of this commit was only partial',
  unread_history: 'The earlier review could not be read',
  unread_policy: 'The review rules of this repository could not be read',
  policy: 'This repository requires a finished review',
  auto_merge: undefined,
}

export interface PlanLimit {
  status: WorkingStatus
  cause: string
  /** The same facts as one text, for the check. */
  summary: string
  /** Why a review with findings is only partial. */
  partialReason: string
}

/** Without a `hold`, the check is grey, because a limit says nothing about the change. */
export function describePlanLimit(options: { retryAt?: string | undefined, hold?: Hold | undefined, now?: number }): PlanLimit {
  const { hold } = options
  const resets = formatResetTime(options.retryAt, options.now)
  const reason = hold && HOLD_REASONS[hold]
  const cause = 'The plan that runs reviews here reached its limit.'
  const facts = [
    ...(resets ? [`The limit resets on ${resets}.`] : []),
    reason ? `${reason}, so the review check fails until a review finishes.` : hold ? 'The review check fails until a review finishes.' : 'This review will not block your merge.',
    ...(hold === 'auto_merge' ? [MAY_MERGE] : []),
  ].join(' ')
  return {
    cause,
    status: {
      result: 'incomplete',
      state: 'limit',
      ...(resets ? { resets } : {}),
      ...(reason ? { effect: `${reason}, so the review check fails until a review finishes.` } : {}),
      ...(hold ? { blocks: true } : {}),
      ...(hold === 'auto_merge' ? { autoMergeMayBeOn: true } : {}),
    },
    summary: `${cause} ${facts} Run the review again after the ${resets ? 'reset' : 'limit resets'}.`,
    partialReason: `The security check did not finish. ${cause} ${facts}`,
  }
}

const STATUS_LINE = /^[⚪🟡🟢🟠🟣🔴]\s+\*\*/u
const NOTE_MARKER = '<!-- pulld:newest-stopped -->'
const OLD_NOTE_START = '<sub>The newest review stopped. '

/** Shows the earlier review again, with its problems, and says under the result why there is no newer one. */
export function noteOnEarlierReview(body: string, resets: string | undefined): string {
  const lines = body.split(/\r?\n/).filter(line => !line.endsWith(NOTE_MARKER) && !line.startsWith(OLD_NOTE_START))
  const found = lines.findIndex(line => STATUS_LINE.test(line))
  // Our hidden lines stay first, because the next run finds the comment by them.
  const status = found >= 0 ? found : lines.findLastIndex(line => line.startsWith('<!--'))
  const note = [
    'The newest review stopped, because the plan that runs reviews here reached its limit.',
    'This is the last finished one.',
    'The review check fails until a review finishes.',
    `Run it again after ${resets ?? 'the limit resets'}.`,
  ].join(' ')
  const rest = lines.slice(status + 1)
  return [...lines.slice(0, status + 1), '', `${note} ${NOTE_MARKER}`, '', ...rest].join('\n').replaceAll(/\n{3,}/g, '\n\n')
}

const DISABLE_AUTO_MERGE = `mutation($pullRequestId: ID!) {
  disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) {
    pullRequest { autoMergeRequest { enabledAt } }
  }
}`

/**
 * GitHub keeps auto-merge on after a push, so it could merge a commit that nobody reviewed, or one with a problem.
 * Turns off the auto-merge that Pulldemon turned on for an earlier commit. A person's choice stays.
 * Returns who can still merge the pull request without another look.
 */
export async function stopOwnAutoMerge(options: {
  github: Pick<GitHubRestHelper, 'request'>
  repoPath: string
  prNumber: number
  /** The commit of this run. A newer one has a run of its own, and that one decides about auto-merge. */
  headSha: string | undefined
  readOwnLogin: () => Promise<string | undefined>
}): Promise<AutoMergeOwner> {
  const { github, repoPath, prNumber, headSha } = options
  const read = await github.request('read', `${repoPath}/pulls/${prNumber}`)
  const pr = read._tag === 'Ok' ? githubObject(read.value.data) : null
  if (!pr)
    return 'unknown'
  const autoMerge = githubObject(pr.auto_merge)
  const newest = githubObject(pr.head)?.sha
  if (!autoMerge || (headSha && typeof newest === 'string' && newest.toLowerCase() !== headSha.toLowerCase()))
    return 'nobody'
  const owner = githubObject(autoMerge.enabled_by)
  const ownLogin = await options.readOwnLogin()
  if (String(owner?.login).toLowerCase() !== ownLogin?.toLowerCase())
    return owner?.type === 'User' ? 'a person' : ownLogin ? 'another bot' : 'unknown'
  const disabled = await github.request('review', '/graphql', {
    method: 'POST',
    body: { query: DISABLE_AUTO_MERGE, variables: { pullRequestId: pr.node_id } },
  })
  const payload = disabled._tag === 'Ok' ? githubObject(disabled.value.data) : null
  const updated = githubObject(githubObject(githubObject(payload?.data)?.disablePullRequestAutoMerge)?.pullRequest)
  return updated !== null && !payload?.errors && updated.autoMergeRequest === null ? 'nobody' : 'we'
}
