import type { ActionRunResult, RunActionOptions } from '../action.ts'
import type { GitHubRestHelper } from '../github.ts'
import type { Result, TaskFailure } from '../types.ts'
import { githubId, githubObject, parseRepositoryName } from '../github-auth.ts'
import { createGitHubRestHelper } from '../github.ts'
import { gitHubPolicyReader, loadEffectiveRepoPulldConfigFromReader } from '../repo-policy.ts'
import { extractReviewedBaseRef, extractReviewedBaseSha, extractReviewedSha } from '../review-format.ts'
import { err, ok } from '../types.ts'
import { createReviewLabels, settledReviewLabel } from './review-labels.ts'
import { DEFAULT_AUTO_MERGE_LABEL, readEventPayload } from './router.ts'
import { fetchPullRequestFiles, inspectBotPrComments } from './state.ts'

async function associatedPr(github: GitHubRestHelper, repoPath: string, headSha: string, pulls: unknown) {
  if (!Array.isArray(pulls))
    return
  if (pulls.length > 0)
    return pulls.length === 1 ? githubObject(pulls[0])?.number : undefined

  // A commit can be shared by multiple open pull requests. Never guess which one ran.
  const matches = await github.paginate('read', `${repoPath}/commits/${headSha}/pulls?per_page=100`, {
    requireArray: true,
    maxPages: 1,
  })
  if (matches._tag === 'Err' || matches.value.truncated)
    return
  const open = matches.value.items.map(githubObject).filter(pr => pr?.state === 'open' && githubObject(pr.head)?.sha === headSha)
  return open.length === 1 ? open[0]?.number : undefined
}

// This path runs before relay setup. Never load the checkout or execute a PR task here.
export async function refreshReviewLabel(
  env: NodeJS.ProcessEnv,
  options: Partial<RunActionOptions>,
  log: (message: string) => void,
): Promise<Result<ActionRunResult, TaskFailure>> {
  const skip = (message: string) => ok<ActionRunResult>({
    jobId: 'refresh-review-label',
    status: 'neutral',
    neutralReason: 'no_op',
    message,
    verifyRounds: [],
    proposals: [],
    published: [],
    shouldFail: false,
  })
  const repository = options.repository ?? env.GITHUB_REPOSITORY ?? ''
  const parsed = parseRepositoryName(repository)
  if (parsed._tag === 'Err')
    return parsed
  const event = options.eventPayload ?? await readEventPayload(env.GITHUB_EVENT_PATH)
  const run = githubObject(event?.workflow_run)
  const headSha = run?.head_sha
  if ((options.eventName ?? env.GITHUB_EVENT_NAME) !== 'workflow_run' || event?.action !== 'completed'
    || run?.status !== 'completed' || run.event !== 'pull_request' || options.dryRun
    || githubObject(run.head_repository)?.full_name !== repository
    || typeof headSha !== 'string' || !/^[a-f\d]{40}$/i.test(headSha)) {
    return skip('Refresh requires a completed CI run on a pull request from this repository.')
  }
  const token = options.githubToken ?? env.GITHUB_TOKEN
  if (!token)
    return err({ _tag: 'Configuration', message: 'A GitHub token is required to refresh review labels.' })
  const rawId = env.INPUT_APP_ID?.trim()
  const appId = rawId ? Number(rawId) : undefined
  if (appId !== undefined && !githubId(appId))
    return err({ _tag: 'Configuration', message: 'Use the positive numeric ID of the review App.' })
  const trust = appId ? { appId } : { actorLogin: 'github-actions[bot]' }
  const repoPath = `/repos/${encodeURIComponent(parsed.value.owner)}/${encodeURIComponent(parsed.value.name)}`
  const apiUrl = options.githubApiUrl ?? env.GITHUB_API_URL
  const github = createGitHubRestHelper({
    repository,
    token,
    ...(apiUrl ? { apiUrl } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  })
  const prNumber = await associatedPr(github, repoPath, headSha, run.pull_requests)
  if (!githubId(prNumber))
    return skip('Could not identify one pull request for this CI run.')

  const live = await github.request('read', `${repoPath}/pulls/${prNumber}`)
  const pr = live._tag === 'Ok' ? githubObject(live.value.data) : null
  const base = githubObject(pr?.base)
  const head = githubObject(pr?.head)
  const previous = settledReviewLabel(pr?.labels)
  if (!previous || pr?.state !== 'open' || pr.draft !== false || head?.sha !== headSha
    || githubObject(head.repo)?.full_name !== repository || typeof base?.ref !== 'string' || !base.ref
    || typeof base.sha !== 'string' || !/^[a-f\d]{40}$/i.test(base.sha)) {
    return skip(`PR #${prNumber} has no settled label for this CI run.`)
  }
  const revision = { headSha, baseRef: base.ref, baseSha: base.sha }
  const readReviews = async () => {
    const comments = await inspectBotPrComments(repoPath, prNumber, trust, github, revision)
    if (comments._tag === 'Err' || comments.value.truncated)
      return
    const { overview, conflict, failedPartial } = comments.value
    return { overview, withdrawReady: conflict || failedPartial }
  }
  const reviews = await readReviews()
  const overview = reviews?.overview
  const unverified = () => skip(`No verified review matches the current head and base of PR #${prNumber}.`)
  if (!overview)
    return unverified()
  // A failure can concern this revision even if a retry now heads the comment list.
  if (reviews.withdrawReady) {
    if (previous !== 'pulld:ready')
      return unverified()
  }
  else if (extractReviewedSha(overview.body) !== headSha
    || extractReviewedBaseRef(overview.body) !== base.ref || extractReviewedBaseSha(overview.body) !== base.sha) {
    return unverified()
  }
  // Respect the same auto-merge label exclusion as the review, including nested policies.
  const files = await fetchPullRequestFiles(repoPath, prNumber, github)
  if (files._tag === 'Err' || files.value.truncated || !files.value.files.length)
    return skip('Could not verify the changed files for the review policy.')
  const paths = files.value.files.flatMap(file => file.previousFilename ? [file.path, file.previousFilename] : [file.path])
  const policy = await loadEffectiveRepoPulldConfigFromReader(paths, gitHubPolicyReader(github, repoPath, base.sha))
  if (policy._tag === 'Err')
    return skip('Could not verify the base review policy.')
  const mergeSha = typeof pr.merge_commit_sha === 'string' ? pr.merge_commit_sha : undefined
  const labels = createReviewLabels({
    github,
    repoPath,
    repository,
    prNumber,
    headSha,
    trust,
    log,
    baseRef: base.ref,
    baseSha: base.sha,
    runUrl: undefined,
    signal: options.signal,
    autoMergeLabel: policy.value.autoMergeLabel ?? DEFAULT_AUTO_MERGE_LABEL,
    optionalChecks: policy.value.optionalChecks,
    refresh: { previous, mergeSha, body: overview.body },
  })
  // Reading the base policy takes time. Confirm the evidence before withdrawing Ready.
  if (reviews.withdrawReady && !(await readReviews())?.withdrawReady)
    return unverified()
  const failure = reviews.withdrawReady
    ? await labels.set('pulld:needs-review')
    : await labels.settle(overview.id)
  if (failure)
    return err(failure)
  return ok({
    jobId: 'refresh-review-label',
    status: 'succeeded',
    message: `Checked the review label for PR #${prNumber} at ${headSha.slice(0, 7)}.`,
    verifyRounds: [],
    proposals: [],
    published: [],
    shouldFail: false,
  })
}
