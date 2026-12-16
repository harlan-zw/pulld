import type { GitHubRestHelper } from '../github.ts'
import type { TrustedStateAuthorOptions } from '../publisher.ts'
import type { RequiredContextsRead } from './router.ts'
import { githubObject } from '../github-auth.ts'
import { isReviewAuthor } from '../publisher/types.ts'
import { extractReviewedBaseRef, extractReviewedBaseSha, extractReviewedSha, extractStatusHeadline } from '../review-format.ts'
import { computeHeadCiAssessment, isBlockingReviewHeadline } from './router.ts'
import { fetchHeadCiEvidence, fetchRequiredContexts, inspectBotPrComments } from './state.ts'

interface StatusSource {
  github: GitHubRestHelper
  repoPath: string
  trust: TrustedStateAuthorOptions
  runUrl: string | undefined
}

type CiStatus = 'passed' | 'failed' | 'pending' | 'unverified' | 'missing'
type Evidence = Awaited<ReturnType<typeof fetchHeadCiEvidence>>

function reviewJob(run: Evidence['checkRuns'][number]) {
  return run.isActions && /(?:^| \/ )(?:pulld|fork-review|retarget-stack)$/i.test(run.name)
}

// The fleet digest, label poller and status command must count the same checks.
export async function readReviewCi(
  source: StatusSource & { headSha: string, repository?: string, requiredContexts?: RequiredContextsRead },
  base: string,
  mergeSha: string | undefined,
  reviewCheckId?: number,
  workingRunUrl?: string,
): Promise<{ ci: CiStatus, running: boolean, head: Evidence }> {
  const { github, repoPath, headSha, trust: { appId }, runUrl, repository } = source
  const [requiredContexts, head, merge] = await Promise.all([
    source.requiredContexts ?? fetchRequiredContexts(repoPath, base, github, repository),
    fetchHeadCiEvidence(repoPath, headSha, github, repository),
    mergeSha && mergeSha !== headSha ? fetchHeadCiEvidence(repoPath, mergeSha, github, repository) : undefined,
  ])
  // Reused reviews have no current check ID. Pair earlier App checks with their Actions jobs.
  type Run = typeof head.checkRuns[number]
  const ownReview = (run: Run) => (reviewCheckId !== undefined && run.id === reviewCheckId)
    || (appId !== undefined && run.appId === appId && run.name === 'pulld / review')
  const reviewUrls = new Set([runUrl, workingRunUrl].filter(Boolean))
  for (const run of [...head.checkRuns, ...(merge?.checkRuns ?? [])]) {
    if (ownReview(run) && run.detailsUrl)
      reviewUrls.add(run.detailsUrl)
  }
  const external = (run: Run) => !ownReview(run)
    && !(reviewJob(run) && run.detailsUrl && reviewUrls.has(run.detailsUrl.split('/job/')[0]!))
  // Select the test merge only when it has CI of its own. Preserve all required contexts.
  const counts = (run: Run) => external(run)
    || (requiredContexts._tag === 'Known' && requiredContexts.contexts.includes(run.name.trim()))
  const evidence = merge && (merge.checkRuns.some(counts) || merge.commitStatuses.length) ? merge : head
  const checkRuns = evidence.checkRuns.filter(counts)
  const { commitStatuses } = evidence
  const { status: ci } = computeHeadCiAssessment({ checkRuns, commitStatuses, requiredContexts, excludePulld: false })
  if (ci === 'failed')
    return { ci, running: false, head }
  if (!evidence.readComplete || merge?.readComplete === false || requiredContexts._tag === 'Unknown')
    return { ci: 'unverified', running: false, head }
  // An ambiguous review name alone cannot prove CI ran.
  const hasCI = commitStatuses.length > 0 || checkRuns.some(run => external(run) && !reviewJob(run) && run.name !== 'pulld / review')
  if (mergeSha && ci === 'passed' && hasCI)
    return { ci, running: false, head }
  const running = checkRuns.some(run => run.status !== 'completed') || commitStatuses.some(s => s.state === 'pending')
  return { ci: hasCI ? 'pending' : 'missing', running, head }
}

interface StatusRequest extends StatusSource {
  prNumber: number
}

async function readRevision({ github, repoPath, prNumber }: StatusRequest): Promise<Revision | undefined> {
  const res = await github.request('read', `${repoPath}/pulls/${prNumber}`)
  if (res._tag === 'Err')
    return
  const pr = githubObject(res.value.data)
  const headSha = githubObject(pr?.head)?.sha
  const baseSha = githubObject(pr?.base)?.sha
  const base = githubObject(pr?.base)?.ref
  if (pr?.state !== 'open' || typeof base !== 'string' || !base
    || typeof headSha !== 'string' || !/^[a-f\d]{40}$/i.test(headSha)
    || typeof baseSha !== 'string' || !/^[a-f\d]{40}$/i.test(baseSha)) {
    return
  }
  const merge = pr.merge_commit_sha
  const mergeSha = typeof merge === 'string' && /^[a-f\d]{40}$/i.test(merge) ? merge : undefined
  return { headSha, base, baseSha, mergeSha }
}

interface Revision {
  headSha: string
  base: string
  baseSha: string
  mergeSha: string | undefined
}

function workingRun(body: string) {
  if (!extractStatusHeadline(body)?.startsWith('Reviewing'))
    return
  const link = /\[view run\]\((https:\/\/[^)\s]+\/actions\/runs\/([1-9]\d*))\)/.exec(body)
  return link ? { url: link[1], id: link[2] } : undefined
}

async function readVerdict(source: StatusRequest, revision: Revision, body: string, head: Evidence) {
  const headline = extractStatusHeadline(body)
  if (headline?.startsWith('Waiting'))
    return 'waiting'
  if (headline?.startsWith('Reviewing')) {
    // A cancelled job can leave its working comment behind. Query only this repository's runs.
    const link = workingRun(body)
    if (!link)
      return 'unverified'
    const res = await source.github.request('read', `${source.repoPath}/actions/runs/${link.id}`)
    if (res._tag === 'Err') {
      // Some job tokens can read checks but cannot read workflow runs.
      const jobs = head.checkRuns.filter(job => reviewJob(job) && job.detailsUrl?.startsWith(`${link.url}/job/`))
      return head.readComplete && jobs.length > 0 && jobs.every(job => job.status === 'completed' && job.conclusion === 'cancelled')
        ? 'cancelled'
        : 'unverified'
    }
    const run = githubObject(res.value.data)
    if (!run || run.html_url !== link.url || run.head_sha !== revision.headSha)
      return 'unverified'
    if (run.status === 'completed')
      return run.conclusion === 'cancelled' ? 'cancelled' : 'incomplete'
    return run.status === 'in_progress' || run.status === 'queued' ? 'in progress' : 'unverified'
  }
  const verdict = reviewForRevision(body, revision)
  return isBlockingReviewHeadline(verdict) ? 'Blocked' : verdict
}

export function reviewForRevision(body: string, revision: Pick<Revision, 'headSha' | 'base' | 'baseSha'>) {
  const headSha = extractReviewedSha(body)
  const baseSha = extractReviewedBaseSha(body)
  const base = extractReviewedBaseRef(body)
  if (!headSha || !baseSha || !base || !revision.headSha || !revision.baseSha || !revision.base)
    return 'incomplete'
  if (headSha !== revision.headSha || base !== revision.base || baseSha !== revision.baseSha)
    return 'stale'
  const verdict = extractStatusHeadline(body)?.split(' · ')[0]
  if (verdict === 'Dismissal recommended')
    return verdict
  if (isBlockingReviewHeadline(verdict))
    return 'Blocked'
  return verdict === 'Ready' || verdict === 'Review' || verdict === 'Delicate' ? verdict : 'incomplete'
}

function nextStep(review: string, ci: CiStatus) {
  if (review === 'waiting')
    return 'Retry the review when a Pulld daemon is available.'
  if (review === 'in progress')
    return 'Wait for the review.'
  if (review === 'unverified')
    return 'Check the review run in GitHub Actions.'
  if (review === 'Blocked')
    return 'Address the findings before merging.'
  if (review !== 'Ready' && review !== 'Review' && review !== 'Delicate')
    return 'Request a current review with `@pulld review`.'
  if (ci === 'failed')
    return 'Fix the failing checks.'
  if (ci === 'unverified')
    return 'Check read access to checks, commit statuses and branch rules.'
  if (ci === 'missing')
    return 'Check that CI ran on this change.'
  if (ci === 'pending')
    return 'Wait for CI and the test merge commit.'
  return review === 'Ready' ? 'Check remaining GitHub merge requirements.' : 'Ask a maintainer to review the change.'
}

export async function readPullRequestStatus(source: StatusRequest): Promise<string> {
  const { github, repoPath, prNumber, trust } = source
  const revision = await readRevision(source)
  if (!revision)
    return 'Could not verify an open pull request. Check the pull request and read access.'
  const { headSha, base, mergeSha } = revision
  const comments = await inspectBotPrComments(repoPath, prNumber, trust, github)
  const overview = comments._tag === 'Ok' && !comments.value.truncated ? comments.value.overview : undefined
  const working = overview && workingRun(overview.body)
  const { ci, head } = await readReviewCi({ ...source, headSha }, base, mergeSha, undefined, working?.url)
  const review = overview ? await readVerdict(source, revision, overview.body, head) : overview === null ? 'unavailable' : 'unverified'
  const changed = 'The pull request or review changed. Run `@pulld status` again.'
  if (overview) {
    const res = await github.request('comment', `${repoPath}/issues/comments/${overview.id}`)
    const current = res._tag === 'Ok' ? githubObject(res.value.data) : null
    if (!current || !isReviewAuthor(current, trust) || current.body !== overview.body)
      return changed
  }
  const fresh = await readRevision(source)
  if (!fresh || fresh.headSha !== headSha || fresh.base !== base || fresh.baseSha !== revision.baseSha || fresh.mergeSha !== mergeSha)
    return changed
  const verdict = review === 'Review' ? 'maintainer needed' : review
  return [`\`${headSha.slice(0, 7)}\` · Review: ${verdict} · CI: ${ci}`, '', nextStep(review, ci)].join('\n')
}
