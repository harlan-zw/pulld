import type { GitHubRestHelper } from '../github.ts'
import type { TrustedStateAuthorOptions } from '../publisher.ts'
import { githubObject } from '../github-auth.ts'
import { isTrustedBotAuthor } from '../publisher.ts'
import { extractReviewedBaseRef, extractReviewedSha, extractStatusHeadline, formatOverviewMarker } from '../review-format.ts'
import { computeHeadCiAssessment, extractLabelNames } from './router.ts'
import { fetchHeadCiEvidence, fetchRequiredContexts } from './state.ts'

// pulld:review and pulld:repair are maintainer commands. Never add or remove them.
const labels = {
  'pulld:working': { color: '1d76db', description: 'Pulld is reviewing, repairing or waiting for checks.' },
  'pulld:ready': { color: '0e8a16', description: 'Pulld marked this revision ready and CI passed.' },
  'pulld:needs-review': { color: 'fb8c00', description: 'Pulld needs a maintainer to review this change.' },
  'pulld:blocked': { color: 'd73a4a', description: 'A review finding or failed check blocks this change.' },
}

type Label = keyof typeof labels

interface ReviewTarget {
  github: GitHubRestHelper
  repoPath: string
  prNumber: number
  headSha: string
  baseRef: string | undefined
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
    if (pr?.state !== 'open' || pr.draft === true || githubObject(pr.head)?.sha !== headSha
      || typeof base !== 'string' || !base || (target.baseRef && target.baseRef !== base) || !Array.isArray(pr.labels)) {
      return
    }
    return { base, names: extractLabelNames(pr.labels).map(name => name.toLowerCase()).filter(isStatusLabel) }
  }

  // Remove stale states before adding the new one. Never replace the entire label set.
  const set = async (next: Label | null, expectedBase?: string) => {
    if (isStatusLabel(target.autoMergeLabel.trim().toLowerCase()))
      return warn('A status label is configured for auto-merge. Skipping status updates.')
    const live = await current()
    if (!live || (expectedBase && live.base !== expectedBase))
      return
    for (const old of live.names) {
      if (old === next)
        continue
      const removed = await github.request('comment', `${issueLabels}/${encodeURIComponent(old)}`, { method: 'DELETE' })
      if (removed._tag === 'Err' && removed.error.status !== 404)
        return warn(removed.error.message)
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
    if (!fresh || fresh.base !== live.base || fresh.names.length > 0)
      return
    const added = await github.request('comment', issueLabels, { method: 'POST', body: { labels: [next] } })
    if (added._tag === 'Err')
      warn(added.error.message)
  }

  const settle = async (overviewId: number, reviewCheckId?: number) => {
    const live = await current()
    if (!live)
      return
    for (let attempt = 0; !signal?.aborted; attempt++) {
      const res = await github.request('comment', `${repoPath}/issues/comments/${overviewId}`)
      if (res._tag === 'Err') {
        warn(res.error.message)
        return set(null)
      }
      const comment = githubObject(res.value.data)
      const body = comment?.body
      if (!comment || !isTrustedBotAuthor(comment, target.trust) || typeof body !== 'string'
        || !body.trimStart().startsWith(formatOverviewMarker(prNumber))) {
        warn('Cannot verify the published review.')
        return set(null, live.base)
      }
      if (extractReviewedSha(body) !== headSha || (extractReviewedBaseRef(body) ?? live.base) !== live.base)
        return
      const verdict = extractStatusHeadline(body)?.split(' · ')[0]
      if (verdict === 'Blocked' || verdict === 'Changes needed' || verdict === 'Dismissal recommended')
        return set('pulld:blocked', live.base)
      if (verdict !== 'Ready' && verdict !== 'Delicate' && verdict !== 'Review')
        return

      const [requiredContexts, evidence] = await Promise.all([
        fetchRequiredContexts(repoPath, live.base, github),
        fetchHeadCiEvidence(repoPath, headSha, github),
      ])
      // A different app or workflow may use the same names. Keep all branch requirements.
      const checkRuns = evidence.checkRuns.filter((run) => {
        if (reviewCheckId !== undefined && run.id === reviewCheckId)
          return false
        return !(target.runUrl && run.actionsUrl?.startsWith(`${target.runUrl}/job/`)
          && /(?:^| \/ )(?:pulld|fork-review|retarget-stack)$/i.test(run.name))
      })
      const { commitStatuses } = evidence
      const { status: ci } = computeHeadCiAssessment({ checkRuns, commitStatuses, requiredContexts, excludePulld: false })
      if (ci === 'failed')
        return set('pulld:blocked', live.base)
      if (evidence.readComplete && ci === 'passed')
        return set(verdict === 'Ready' ? 'pulld:ready' : 'pulld:needs-review', live.base)
      if (attempt === 0)
        await set(verdict === 'Ready' ? 'pulld:working' : 'pulld:needs-review', live.base)
      const running = checkRuns.some(run => run.status !== 'completed') || commitStatuses.some(s => s.state === 'pending')
      if (!evidence.readComplete || requiredContexts._tag === 'Unknown') {
        warn('Could not verify CI. Check read access to checks, commit statuses and branch rules.')
        return
      }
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
      if (!(await current()))
        return
    }
  }
  return { set, settle }
}
