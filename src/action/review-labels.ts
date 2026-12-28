import type { GitHubRestHelper } from '../github.ts'
import type { TrustedStateAuthorOptions } from '../publisher.ts'
import { blocksMerge, isFinished } from '../core/result.ts'
import { stopWaiting, updateChecks, waitsForChecks } from '../core/update-checks.ts'
import { githubObject } from '../github-auth.ts'
import { isReviewAuthor } from '../publisher/types.ts'
import { extractReviewedBaseRef, extractReviewedBaseSha, extractReviewedSha, formatOverviewMarker, readReviewResult } from '../review-format.ts'
import { readReviewCi } from './review-status.ts'
import { extractLabelNames } from './router.ts'

// pulld:review and pulld:repair are maintainer commands. Never add or remove them.
const labels = {
  'pulld:working': { color: '1d76db', description: 'Pulldemon is reviewing, repairing or waiting for checks.' },
  'pulld:ready': { color: '0e8a16', description: 'Pulldemon marked this revision ready and CI passed.' },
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
  /** Checks that the base branch calls optional. */
  optionalChecks: readonly string[] | undefined
  refresh?: { previous: Label, mergeSha: string | undefined, body: string }
  log: (message: string) => void
  signal: AbortSignal | undefined
}

function isStatusLabel(name: string): name is Label {
  return Object.hasOwn(labels, name)
}

export function settledReviewLabel(raw: unknown) {
  if (!Array.isArray(raw))
    return
  const names = extractLabelNames(raw).map(name => name.toLowerCase()).filter(isStatusLabel)
  if (names.length === 1 && names[0] !== 'pulld:working')
    return names[0]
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
    if (comment && isReviewAuthor(comment, target.trust) && typeof comment.body === 'string'
      && comment.body.trimStart().startsWith(formatOverviewMarker(prNumber))) {
      return comment.body
    }
    warn('Cannot verify the published review.')
  }

  const remove = async (label: Label) => {
    const result = await github.request('comment', `${issueLabels}/${encodeURIComponent(label)}`, { method: 'DELETE' })
    if (result._tag === 'Err' && result.error.status !== 404) {
      warn(result.error.message)
      return result.error
    }
  }

  // A second review can replace the verdict on the same commit while we read CI or create a label.
  const set = async (next: Label | null, expectedBase?: string, checkedMerge?: string, review?: { id: number, body: string }) => {
    if (isStatusLabel(target.autoMergeLabel.trim().toLowerCase()))
      return warn('A status label is configured for auto-merge. Skipping status updates.')
    const live = await current()
    if (!live || (expectedBase && live.base !== expectedBase))
      return
    // A CI completion must not take ownership from a new review or repair.
    if (target.refresh && (!live.eligible || !next || live.mergeSha !== target.refresh.mergeSha
      || live.names.length !== 1 || live.names[0] !== target.refresh.previous)) {
      return
    }
    if (!live.eligible)
      next = null
    if (next === 'pulld:ready' && (!checkedMerge || checkedMerge !== live.mergeSha))
      next = 'pulld:needs-review'
    for (const old of live.names) {
      if (old === next)
        continue
      if (review && await readOverview(review.id) !== review.body)
        return
      const failure = await remove(old)
      if (failure)
        return failure
    }
    if (!next || live.names.includes(next))
      return
    const definition = `${repoPath}/labels/${encodeURIComponent(next)}`
    const found = await github.request('comment', definition)
    if (found._tag === 'Err') {
      if (found.error.status !== 404) {
        warn(found.error.message)
        return found.error
      }
      const created = await github.request('comment', `${repoPath}/labels`, { method: 'POST', body: { name: next, ...labels[next] } })
      if (created._tag === 'Err' && (created.error.status !== 422 || (await github.request('comment', definition))._tag === 'Err')) {
        warn(created.error.message)
        return created.error
      }
    }
    // The head may have changed during label creation.
    const fresh = await current()
    if (!fresh?.eligible || fresh.base !== live.base || fresh.names.length > 0 || (next === 'pulld:ready' && fresh.mergeSha !== checkedMerge))
      return
    if (review && await readOverview(review.id) !== review.body)
      return
    const added = await github.request('comment', issueLabels, { method: 'POST', body: { labels: [next] } })
    if (added._tag === 'Err') {
      warn(added.error.message)
      return added.error
    }
    // GitHub cannot condition a label write on the revision or comment version.
    if (next === 'pulld:ready' && review) {
      const [after, body] = await Promise.all([current(), readOverview(review.id)])
      if (!after?.eligible || after.base !== live.base || after.mergeSha !== checkedMerge
        || after.names.some(name => name !== next) || body !== review.body) {
        return remove(next)
      }
    }
  }

  /** The comment says what the checks said, without another review. Returns the text that is there now. */
  const writeChecks = async (id: number, body: string, next: string | undefined): Promise<string> => {
    // Another run can write its own review while we read the checks.
    if (next === undefined || await readOverview(id) !== body)
      return body
    const written = await github.request('comment', `${repoPath}/issues/comments/${id}`, { method: 'PATCH', body: { body: next } })
    if (written._tag === 'Err')
      warn(`Could not write the result of the checks. ${written.error.message}`)
    return written._tag === 'Ok' ? next : body
  }

  const settle = async (overviewId: number, reviewCheckId?: number) => {
    for (let attempt = 0; !signal?.aborted; attempt++) {
      const live = await current()
      if (!live)
        return
      if (!live.eligible)
        return set(null)
      const body = await readOverview(overviewId)
      if (target.refresh && (body !== target.refresh.body || live.mergeSha !== target.refresh.mergeSha))
        return
      if (!body)
        return set(null, live.base)
      let shown = body
      const publish = (label: Label | null) => set(label, live.base, live.mergeSha, { id: overviewId, body: shown })
      if (extractReviewedSha(body) !== headSha || (extractReviewedBaseRef(body) ?? live.base) !== live.base)
        return
      if (!target.baseSha || extractReviewedBaseSha(body) !== target.baseSha)
        return publish(null)
      const review = readReviewResult(body)
      if (!review || !isFinished(review))
        return
      const ready = review.result === 'ready'
      const blocked = blocksMerge(review)
      const waits = waitsForChecks(body)
      if (blocked && !waits)
        return publish('pulld:blocked')

      const { ci, running, checks } = await readReviewCi(target, live.base, live.mergeSha, reviewCheckId)
      // A refresh runs again after the next workflow, so it leaves a waiting comment alone.
      const lastTry = !target.refresh && (blocked || !running || attempt >= 8)
      if (waits)
        shown = await writeChecks(overviewId, body, checks && checks.state !== 'running' ? updateChecks(body, checks) : lastTry ? stopWaiting(body) : undefined)
      // A problem keeps its label whatever the checks say, so do not hold the runner for them.
      if (blocked)
        return publish('pulld:blocked')
      if (ci === 'failed')
        return publish('pulld:blocked')
      if (ci === 'unverified') {
        warn('Could not verify CI. Check read access to checks, commit statuses and branch rules.')
        return publish('pulld:needs-review')
      }
      if (ci === 'passed')
        return publish(ready ? 'pulld:ready' : 'pulld:needs-review')
      // Show working only while this run can still refresh the label.
      if (target.refresh || !running || attempt >= 8)
        return publish('pulld:needs-review')
      if (attempt === 0)
        await publish(ready ? 'pulld:working' : 'pulld:needs-review')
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
