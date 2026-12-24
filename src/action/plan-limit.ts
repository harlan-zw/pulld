import type { GitHubRestHelper } from '../github.ts'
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

/** Why a limit still blocks the merge. Without a reason, the check is grey. */
export type LimitBlock = 'unconfirmed' | 'earlier_problem' | 'partial_review' | 'unread_history' | 'unread_policy' | 'policy' | 'auto_merge'

const BLOCK_REASON: Record<LimitBlock, string> = {
  unconfirmed: 'The provider did not confirm the limit, so the check stays red.',
  earlier_problem: 'An earlier review found a problem. The check stays red until a new review finishes.',
  partial_review: 'The last review of this commit was only partial, so the check stays red.',
  unread_history: 'Could not read the earlier review, so the check stays red.',
  unread_policy: 'Could not read the review policy of this repository, so the check stays red.',
  policy: 'This repository requires a finished review (`classifierMode: enforce`), so the check stays red.',
  auto_merge: 'Could not confirm that auto-merge is off. Turn it off.',
}

export interface PlanLimit {
  block: LimitBlock | undefined
  comment: string
  summary: string
  /** Fits in the one line that a partial review has for its reason. */
  partialReason: string
  conclusion: 'neutral' | 'failure'
}

/** Status readers use the first line of the comment, so the result name stays there. */
export function describePlanLimit(options: {
  result: string
  retryAt?: string | undefined
  block?: LimitBlock | undefined
  now?: number
  /** Another reason than a limit, with its own next step. */
  cause?: string
}): PlanLimit {
  const { block } = options
  const reset = formatResetTime(options.retryAt, options.now)
  const cause = options.cause ?? 'The agent provider reached its usage limit.'
  const facts = [
    ...(reset ? [`The limit resets on ${reset}.`] : []),
    block ? BLOCK_REASON[block] : `This ${options.cause ? 'check' : 'limit'} does not block your merge.`,
  ].join(' ')
  const next = options.cause ? `${facts}${block === 'auto_merge' ? ' Then run the review again.' : ''}` : `${facts} Request a new review after the ${reset ? 'reset' : 'limit resets'}.`
  return {
    block,
    comment: `${block ? '🔴' : '⚪'} **${options.result}** · ${cause}\n\n${next}`,
    summary: `${cause} ${next}`,
    partialReason: `The security review did not finish. ${cause} ${facts}`,
    conclusion: block ? 'failure' : 'neutral',
  }
}

const STATUS_LINE = /^[⚪🟢🟠🟣🔴]\s+\*\*/u
const NOTE_START = '<sub>The newest review stopped. '

/** Shows the earlier review again, with its problems, and says under the result why there is no newer one. */
export function noteOnEarlierReview(body: string, limit: PlanLimit): string {
  const lines = body.split(/\r?\n/).filter(line => !line.startsWith(NOTE_START))
  const status = lines.findIndex(line => STATUS_LINE.test(line))
  return [...lines.slice(0, status + 1), `${NOTE_START}${limit.summary}</sub>`, ...lines.slice(status + 1)].join('\n')
}

const DISABLE_AUTO_MERGE = `mutation($pullRequestId: ID!) {
  disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) {
    pullRequest { autoMergeRequest { enabledAt } }
  }
}`

/**
 * A grey check satisfies a required check, so GitHub could merge a commit that nobody reviewed.
 * Turns off the auto-merge that Pulldemon turned on for an earlier commit. A person's choice stays.
 * Returns false when auto-merge may still be on without a person behind it.
 */
export async function stopOwnAutoMerge(options: {
  github: Pick<GitHubRestHelper, 'request'>
  repoPath: string
  prNumber: number
  ownLogin: string | undefined
}): Promise<boolean> {
  const { github, repoPath, prNumber, ownLogin } = options
  const read = await github.request('read', `${repoPath}/pulls/${prNumber}`)
  const pr = read._tag === 'Ok' ? githubObject(read.value.data) : null
  if (!pr)
    return false
  const autoMerge = githubObject(pr.auto_merge)
  if (!autoMerge)
    return true
  const owner = githubObject(autoMerge.enabled_by)
  if (!ownLogin || String(owner?.login).toLowerCase() !== ownLogin.toLowerCase())
    return owner?.type === 'User'
  const disabled = await github.request('review', '/graphql', {
    method: 'POST',
    body: { query: DISABLE_AUTO_MERGE, variables: { pullRequestId: pr.node_id } },
  })
  const payload = disabled._tag === 'Ok' ? githubObject(disabled.value.data) : null
  const updated = githubObject(githubObject(githubObject(payload?.data)?.disablePullRequestAutoMerge)?.pullRequest)
  return updated !== null && !payload?.errors && updated.autoMergeRequest === null
}
