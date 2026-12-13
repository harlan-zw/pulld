import type { GitHubRestHelper } from '../github.ts'
import type { TrustedStateAuthorOptions } from '../publisher.ts'
import { githubObject } from '../github-auth.ts'
import { isTrustedBotAuthor } from '../publisher.ts'
import { extractReviewedBaseRef, extractReviewedBaseSha, extractReviewedSha, extractStatusHeadline, formatOverviewMarker } from '../review-format.ts'
import { computeHeadCiAssessment, extractLabelNames } from './router.ts'
import { fetchHeadCiEvidence, fetchRequiredContexts } from './state.ts'

// pulld:review and pulld:repair are maintainer commands. Never add or remove them.
const labels = {
  'pulld:working': { color: '1d76db', description: 'Pulld is reviewing, repairing or waiting for checks.' },
  'pulld:ready': { color: '0e8a16', description: 'Pulld marked this revision ready and CI passed.' },
  'pulld:needs-review': { color: 'fb8c00', description: 'Check the review or CI before merging.' },
  'pulld:blocked': { color: 'd73a4a', description: 'A review finding or failed check blocks this change.' },
}

type Label = keyof typeof labels

interface ReviewTarget {
  github: GitHubRestHelper
  repoPath: string
  prNumber: number
  headSha: string
  baseRef: string | undefined
  baseSha: string | undefined
  repository: string
  runUrl: string | undefined
  trust: TrustedStateAuthorOptions
  autoMergeLabel: string
  log: (message: string) => void
  signal: AbortSignal | undefined
}

function isStatusLabel(name: string): name is Label {
  return Object.hasOwn(labels, name)
}

export function createReviewLabels(target: ReviewTarget) {
  const { github, repoPath, prNumber, headSha, signal } = target
  const warn = (message: string) => target.log(`[pulld] system: Warning: PR #${prNumber} status label: ${message}`)
  const issueLabels = `${repoPath}/issues/${prNumber}/labels`
  const current = async () => {
    const res = await github.request('read', `${repoPath}/pulls/${prNumber}`)
    if (res._tag === 'Err') {
      warn(res.error.message)
      return
    }
    const pr = githubObject(res.value.data)
    const base = githubObject(pr?.base)?.ref
    if (pr?.state !== 'open' || githubObject(pr.head)?.sha !== headSha
      || typeof base !== 'string' || !base || (target.baseRef && target.baseRef !== base) || !Array.isArray(pr.labels)) {
      return
    }
    const headRepo = githubObject(githubObject(pr.head)?.repo)?.full_name
    // Fork and draft pushes do not trigger a new review. Do not leave a persistent verdict.
    const eligible = pr.draft !== true && typeof headRepo === 'string'
      && headRepo.toLowerCase() === target.repository.toLowerCase()
      && (!target.baseSha || target.baseSha === githubObject(pr.base)?.sha)
    const mergeSha = typeof pr.merge_commit_sha === 'string' && /^[a-f\d]{40}$/i.test(pr.merge_commit_sha)
      ? pr.merge_commit_sha
      : undefined
    return { base, eligible, mergeSha, names: extractLabelNames(pr.labels).map(name => name.toLowerCase()).filter(isStatusLabel) }
  }

  const readOverview = async (id: number) => {
    const res = await github.request('comment', `${repoPath}/issues/comments/${id}`)
    if (res._tag === 'Err') {
      warn(res.error.message)
      return
    }
    const comment = githubObject(res.value.data)
    if (comment && isTrustedBotAuthor(comment, target.trust) && typeof comment.body === 'string'
      && comment.body.trimStart().startsWith(formatOverviewMarker(prNumber))) {
      return comment.body
    }
    warn('Cannot verify the published review.')
  }

  const remove = async (label: Label) => {
    const result = await github.request('comment', `${issueLabels}/${encodeURIComponent(label)}`, { method: 'DELETE' })
    if (result._tag === 'Ok' || result.error.status === 404)
      return true
    warn(result.error.message)
    return false
  }

  // A second review can replace the verdict on the same commit while we read CI or create a label.
  const set = async (next: Label | null, expectedBase?: string, checkedMerge?: string, review?: { id: number, body: string }) => {
    if (isStatusLabel(target.autoMergeLabel.trim().toLowerCase()))
      return warn('A status label is configured for auto-merge. Skipping status updates.')
    const live = await current()
    if (!live || (expectedBase && live.base !== expectedBase))
      return
    if (!live.eligible)
      next = null
    if (next === 'pulld:ready' && (!checkedMerge || checkedMerge !== live.mergeSha))
      next = 'pulld:working'
    for (const old of live.names) {
      if (old === next)
        continue
      if (review && await readOverview(review.id) !== review.body)
        return
      if (!await remove(old))
        return
    }
    if (!next || live.names.includes(next))
      return
    const definition = `${repoPath}/labels/${encodeURIComponent(next)}`
    const found = await github.request('comment', definition)
    if (found._tag === 'Err') {
      if (found.error.status !== 404)
        return warn(found.error.message)
      const created = await github.request('comment', `${repoPath}/labels`, { method: 'POST', body: { name: next, ...labels[next] } })
      if (created._tag === 'Err' && (created.error.status !== 422 || (await github.request('comment', definition))._tag === 'Err'))
        return warn(created.error.message)
    }
    // The head may have changed during label creation.
    const fresh = await current()
    if (!fresh?.eligible || fresh.base !== live.base || fresh.names.length > 0 || (next === 'pulld:ready' && fresh.mergeSha !== checkedMerge))
      return
    if (review && await readOverview(review.id) !== review.body)
      return
    const added = await github.request('comment', issueLabels, { method: 'POST', body: { labels: [next] } })
    if (added._tag === 'Err')
      return warn(added.error.message)
    // GitHub cannot condition a label write on the revision or comment version.
    if (next === 'pulld:ready' && review) {
      const [after, body] = await Promise.all([current(), readOverview(review.id)])
      if (!after?.eligible || after.base !== live.base || after.mergeSha !== checkedMerge
        || after.names.some(name => name !== next) || body !== review.body) {
        await remove(next)
      }
    }
  }

  const settle = async (overviewId: number, reviewCheckId?: number) => {
    for (let attempt = 0; !signal?.aborted; attempt++) {
      const live = await current()
      if (!live)
        return
      if (!live.eligible)
        return set(null)
      const body = await readOverview(overviewId)
      if (!body)
        return set(null, live.base)
      const publish = (label: Label | null) => set(label, live.base, live.mergeSha, { id: overviewId, body })
      if (extractReviewedSha(body) !== headSha || (extractReviewedBaseRef(body) ?? live.base) !== live.base)
        return
      if (!target.baseSha || extractReviewedBaseSha(body) !== target.baseSha)
        return publish(null)
      const verdict = extractStatusHeadline(body)?.split(' · ')[0]
      if (verdict === 'Blocked' || verdict === 'Changes needed' || verdict === 'Dismissal recommended')
        return publish('pulld:blocked')
      if (verdict !== 'Ready' && verdict !== 'Delicate' && verdict !== 'Review')
        return

      const [requiredContexts, head, merge] = await Promise.all([
        fetchRequiredContexts(repoPath, live.base, github),
        fetchHeadCiEvidence(repoPath, headSha, github),
        live.mergeSha && live.mergeSha !== headSha ? fetchHeadCiEvidence(repoPath, live.mergeSha, github) : undefined,
      ])
      // Reused reviews have no current check ID. Pair earlier App checks with their Actions jobs.
      type Run = typeof head.checkRuns[number]
      const ownReview = (run: Run) => (reviewCheckId !== undefined && run.id === reviewCheckId)
        || (target.trust.appId !== undefined && run.appId === target.trust.appId && run.name === 'pulld / review')
      const reviewUrls = new Set(target.runUrl ? [target.runUrl] : [])
      for (const run of [...head.checkRuns, ...(merge?.checkRuns ?? [])]) {
        if (ownReview(run) && run.detailsUrl)
          reviewUrls.add(run.detailsUrl)
      }
      const reviewJob = (run: Run) => run.isActions && /(?:^| \/ )(?:pulld|fork-review|retarget-stack)$/i.test(run.name)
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
        return publish('pulld:blocked')
      if (!evidence.readComplete || merge?.readComplete === false || requiredContexts._tag === 'Unknown') {
        warn('Could not verify CI. Check read access to checks, commit statuses and branch rules.')
        return publish('pulld:needs-review')
      }
      // A previous installation can leave a review behind. An ambiguous name alone cannot prove CI ran.
      const hasCI = commitStatuses.length > 0 || checkRuns.some(run => external(run) && !reviewJob(run) && run.name !== 'pulld / review')
      if (live.mergeSha && ci === 'passed' && hasCI)
        return publish(verdict === 'Ready' ? 'pulld:ready' : 'pulld:needs-review')
      if (attempt === 0)
        await publish(verdict === 'Ready' ? 'pulld:working' : 'pulld:needs-review')
      const running = checkRuns.some(run => run.status !== 'completed') || commitStatuses.some(s => s.state === 'pending')
      // Only wait for observed activity. Missing CI cannot establish readiness.
      if (!running || attempt >= 8)
        return
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', finish)
          resolve()
        }
        const timer = setTimeout(finish, 30_000)
        signal?.addEventListener('abort', finish, { once: true })
      })
    }
  }
  return { set, settle }
}
