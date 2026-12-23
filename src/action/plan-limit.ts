import type { GitHubRestHelper } from '../github.ts'
import type { TrustedStateAuthorOptions } from '../publisher/types.ts'
import { githubObject } from '../github-auth.ts'
import { isReviewAuthor } from '../publisher/types.ts'

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

/** Reads as `24 December at 23:00 UTC`. Rounds up, because a retry before the reset fails again. */
export function formatResetTime(retryAt: string | undefined, now: number = Date.now()): string | undefined {
  const at = Date.parse(retryAt ?? '')
  if (!Number.isFinite(at) || at <= now)
    return undefined
  const date = new Date(Math.ceil(at / 60_000) * 60_000)
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} at ${date.toISOString().slice(11, 16)} UTC`
}

export type MergeHold = 'none' | 'auto_merge_unconfirmed'

export interface PlanLimit {
  hold: MergeHold
  comment: string
  summary: string
  /** Grey, so a limit never blocks a merge. Red only when an unreviewed commit could merge by itself. */
  conclusion: 'neutral' | 'failure'
}

/** Status readers use the first line of the comment, so the result name stays there. */
export function describePlanLimit(options: { result: string, retryAt?: string | undefined, hold: MergeHold, now?: number }): PlanLimit {
  const reset = formatResetTime(options.retryAt, options.now)
  const cause = 'The agent provider reached its usage limit.'
  const next = [
    ...(reset ? [`The limit resets on ${reset}.`] : []),
    options.hold === 'none'
      ? 'This limit does not block your merge.'
      : 'Could not confirm that auto-merge is off. Turn it off before you merge.',
    `Request a new review after the ${reset ? 'reset' : 'limit resets'}.`,
  ].join(' ')
  return {
    hold: options.hold,
    comment: `⚪ **${options.result}** · ${cause}\n\n${next}`,
    summary: `${cause} ${next}`,
    conclusion: options.hold === 'none' ? 'neutral' : 'failure',
  }
}

const DISABLE_AUTO_MERGE = `mutation($pullRequestId: ID!) {
  disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) {
    pullRequest { autoMergeRequest { enabledAt } }
  }
}`

/**
 * A grey check satisfies a required check, so GitHub could merge a commit that nobody reviewed.
 * Turn off the auto-merge that Pulldemon turned on for an earlier commit. A person's choice stays.
 */
export async function stopOwnAutoMerge(options: {
  github: Pick<GitHubRestHelper, 'request'>
  repoPath: string
  prNumber: number
  trust: TrustedStateAuthorOptions
}): Promise<MergeHold> {
  const { github, repoPath, prNumber, trust } = options
  const read = await github.request('read', `${repoPath}/pulls/${prNumber}`)
  const pr = read._tag === 'Ok' ? githubObject(read.value.data) : null
  if (!pr)
    return 'auto_merge_unconfirmed'
  const autoMerge = githubObject(pr.auto_merge)
  if (!autoMerge || !isReviewAuthor({ user: autoMerge.enabled_by }, trust))
    return 'none'
  const disabled = await github.request('review', '/graphql', {
    method: 'POST',
    body: { query: DISABLE_AUTO_MERGE, variables: { pullRequestId: pr.node_id } },
  })
  const payload = disabled._tag === 'Ok' ? githubObject(disabled.value.data) : null
  const updated = githubObject(githubObject(githubObject(payload?.data)?.disablePullRequestAutoMerge)?.pullRequest)
  return updated && !payload?.errors && updated.autoMergeRequest === null ? 'none' : 'auto_merge_unconfirmed'
}
