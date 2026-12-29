import type { ReviewResult } from '../core/result.ts'
import type { GitHubAppAuth } from '../github-auth.ts'
import type { GitHubRestHelper } from '../github.ts'
import type { Result, TaskFailure } from '../types.ts'
import type { TrustedStateAuthorOptions } from './types.ts'
import { stopOwnAutoMerge } from '../action/plan-limit.ts'
import { describeFollowedCheck, openProblemMark } from '../action/show-ending.ts'
import { endReview } from '../core/ending.ts'
import { isFinished } from '../core/result.ts'
import { hasOpenBlocker } from '../core/settle.ts'
import { githubObject } from '../github-auth.ts'
import { followsOpenProblem, reviewComments, selectOverview } from '../review-decision.ts'
import { extractReviewedBaseRef, extractReviewedBaseSha, extractReviewedSha, readFinishedReview, readReviewResult } from '../review-format.ts'
import { err, ok } from '../types.ts'
import { readClosed, readEarlierComment, readReviewThreads, recallProblems } from './earlier.ts'

const REVIEW_CHECK = 'pulld / review'

/**
 * Makes our check on the newest commit follow a problem that a person closed or opened again. GitHub can require this check,
 * and nobody should have to push or pay for a review to get past a problem that is closed.
 * It never turns green here, because only a review can do that. Without a GitHub App there is no check of ours.
 */
export async function followOpenProblems({ github, graphql, appAuth, repoPath, owner, name, prNumber, trustOptions, isOpenedAgain = false }: {
  github: Pick<GitHubRestHelper, 'request' | 'paginate'>
  graphql: Parameters<typeof readReviewThreads>[0]
  appAuth: GitHubAppAuth
  repoPath: string
  owner: string
  name: string
  prNumber: number
  trustOptions: TrustedStateAuthorOptions
  isOpenedAgain?: boolean
}): Promise<Result<void, TaskFailure>> {
  const pull = await github.request('read', `${repoPath}/pulls/${prNumber}`)
  if (pull._tag === 'Err')
    return pull
  const headSha = String(githubObject(githubObject(pull.value.data)?.head)?.sha)
  const listed = await github.request('read', `${repoPath}/commits/${encodeURIComponent(headSha)}/check-runs?check_name=${encodeURIComponent(REVIEW_CHECK)}&per_page=100`)
  if (listed._tag === 'Err')
    return listed
  const runs = githubObject(listed.value.data)?.check_runs
  const [check] = (Array.isArray(runs) ? runs : []).map(githubObject).filter(run => run?.name === REVIEW_CHECK && githubObject(run.app)?.id === appAuth.appId).toSorted((a, b) => Number(b!.id) - Number(a!.id))
  const mark = openProblemMark(prNumber)
  const passes = check?.conclusion === 'success' || check?.conclusion === 'neutral'
  // A running review reads the problems itself. A check that is red for another reason needs a review.
  if (check?.status !== 'completed' || (isOpenedAgain ? !passes : !followsOpenProblem(check.external_id, prNumber) || passes))
    return ok(undefined)

  const [comment, threads] = await Promise.all([readEarlierComment(github, repoPath, prNumber, trustOptions), readReviewThreads(graphql, { owner, name, number: prNumber })])
  // A trusted thread can prove a blocker reopened. Clearing one requires the whole history.
  if (!threads || (!comment && !isOpenedAgain))
    return err({ _tag: 'Transient', message: 'GitHub did not show the last review, so the review check stays as it is.' })
  const comments = comment?.own ?? []
  const entries = reviewComments(comments, prNumber, trustOptions)
  const base = githubObject(githubObject(pull.value.data)?.base)
  // Only completed reviews can be set aside. A retry may retain the last reviewed SHA.
  const older: ReviewResult[] = []
  const active = isOpenedAgain
    ? entries
    : entries.filter(({ body }) => {
        const result = readReviewResult(body)
        const head = extractReviewedSha(body)
        if (!result || !isFinished(result) || result.partial || !head)
          return true
        const ref = extractReviewedBaseRef(body)
        const sha = extractReviewedBaseSha(body)
        if (head === headSha && (!ref || ref === base?.ref) && (!sha || sha === base?.sha))
          return true
        older.push(result)
        return false
      })
  const { selected, current } = selectOverview(active, { headSha, baseRef: String(base?.ref ?? '') })
  const body = selected?.body ?? ''
  const attempt = readReviewResult(body)
  const skipped = entries.length === 1 && attempt?.result === 'skipped' && attempt.skippedCommit === headSha
  if (!isOpenedAgain && (active.length !== 1 || (!current && !skipped) || !base?.ref))
    return ok(undefined)
  const review = readFinishedReview(body)
  // Only our comment knows each problem. Without it, a problem without a thread can still be open.
  if (!review && !isOpenedAgain)
    return ok(undefined)
  // A check that is red with nothing closed is red for a reason that we do not see here.
  const dismissed = new Set(readClosed({ threads, comments, trustOptions }).map(({ id }) => id))
  if (dismissed.size === 0 && !isOpenedAgain)
    return ok(undefined)
  // A stale overview may be the only record of a blocker. Require a dismissal
  // or a verified fix in the current review before releasing the check.
  if (!isOpenedAgain && older.length) {
    const closed = new Set(dismissed)
    for (const problem of review?.problems ?? []) {
      if (problem.state === 'fixed' && problem.commit === headSha)
        closed.add(problem.id)
    }
    if (older.some(prior => hasOpenBlocker({ review: prior, problems: prior.problems, lostBlockers: prior.lostBlockers ?? 0, dismissed: closed })))
      return ok(undefined)
  }
  const openBlocker = hasOpenBlocker({ review, ...recallProblems({ review, threads, trustOptions }), dismissed })
  if (openBlocker !== isOpenedAgain)
    return ok(undefined)

  const readOwnLogin = async () => {
    const app = await appAuth.identity()
    return app._tag === 'Ok' ? `${app.value.slug.replace(/\[bot\]$/i, '')}[bot]` : undefined
  }
  const autoMerge = await stopOwnAutoMerge({ github, repoPath, prNumber, headSha, readOwnLogin })
  const ending = endReview({ reviewer: 'was not needed', needsPerson: true }, { openBlocker, autoMerge })
  const written = await github.request('check', `${repoPath}/check-runs/${check.id}`, {
    method: 'PATCH',
    body: {
      status: 'completed',
      conclusion: ending.check === 'red' ? 'failure' : 'neutral',
      completed_at: new Date().toISOString(),
      external_id: mark,
      output: describeFollowedCheck(ending),
    },
  })
  return written._tag === 'Err' ? written : ok(undefined)
}
