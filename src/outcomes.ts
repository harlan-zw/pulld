import type { GitHubRestHelper } from './github.ts'
import type { Result, TaskFailure } from './types.ts'
import { detectFixForwardTarget, detectRevertTarget } from './finding-scope.ts'
import { githubId, githubObject, parseRepositoryName } from './github-auth.ts'
import { ok } from './types.ts'

export type OutcomeKind = 'clean' | 'reverted' | 'fix_forward' | 'incident' | 'smoke_failed'

export interface OutcomeRecord {
  repo: string
  prNumber: number
  headSha: string
  mergedAt: string
  reviewVerdict: 'Fast' | 'Review' | 'Delicate' | 'Ready' | 'Unknown'
  mergeRisk: 'Contained' | 'Reviewable' | 'Sensitive' | 'Unknown'
  autoMerged: boolean
  reviewRounds?: number
  firstPushAt?: string
  approvedAt?: string
  /** Paths or floor reasons that prevented Contained / Fast auto-merge. */
  blockedBy?: readonly string[]
  outcome: OutcomeKind
  linkedIncidentRef?: string
}

export interface CircuitBreakerPolicy {
  /** Maximum reverts per 1,000 merged PRs before tripping (default 5). */
  maxRevertsPerThousand: number
  /** Elevated warning threshold for reverts per 1,000 merged PRs (default 3). */
  elevatedRevertsPerThousand: number
  /** Minimum revert count required before rate-based tripping (default 2). */
  minRevertsToTrip: number
  /** Trip immediately when any auto-merged (0-human) PR is reverted or causes an incident (default true). */
  tripOnAutoMergedEscape: boolean
  /** Maximum combined escape rate (reverts + fix-forwards + incidents + smoke failures) per 1,000 merges before elevating (default 25). */
  elevatedEscapesPerThousand: number
}

export const DEFAULT_CIRCUIT_BREAKER_POLICY: CircuitBreakerPolicy = {
  maxRevertsPerThousand: 5,
  elevatedRevertsPerThousand: 3,
  minRevertsToTrip: 2,
  tripOnAutoMergedEscape: true,
  elevatedEscapesPerThousand: 25,
}

export type CircuitBreakerAction = 'keep' | 'tighten_preset' | 'pause_auto_merge'

export interface CircuitBreakerStatus {
  _tag: 'Ok' | 'Elevated' | 'Tripped'
  totalMerged: number
  reverts: number
  fixForwards: number
  incidents: number
  smokeFailures: number
  autoMergedEscapes: number
  revertsPerThousand: number
  fixForwardsPerThousand: number
  escapesPerThousand: number
  reasons: string[]
  recommendedAction: CircuitBreakerAction
}

export interface BlockerCount {
  blocker: string
  count: number
}

export interface DxFunnelMetrics {
  mergedCount: number
  reviewRoundsMean: number | null
  reviewRoundsP50: number | null
  reviewRoundsP95: number | null
  waitForApprovalMedianHours: number | null
  firstPushToMergeMedianHours: number | null
  zeroHumanMergeShare: number | null
  topAutoMergeBlockers: BlockerCount[]
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0)
    return null
  const clamped = Math.max(0, Math.min(1, p))
  const index = Math.ceil(clamped * sorted.length) - 1
  return sorted[Math.max(0, Math.min(sorted.length - 1, index))] ?? null
}

function hoursBetween(startIso: string | undefined, endIso: string | undefined): number | null {
  if (!startIso || !endIso)
    return null
  const startMs = Date.parse(startIso)
  const endMs = Date.parse(endIso)
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs)
    return null
  return (endMs - startMs) / (1000 * 60 * 60)
}

/**
 * Evaluates outer-loop outcome health and decides whether the auto-merge circuit breaker
 * should stay open (`Ok`), warn (`Elevated`), or pause zero-human auto-merge (`Tripped`).
 */
export function evaluateOutcomeCircuitBreaker(
  records: readonly OutcomeRecord[],
  policy: Partial<CircuitBreakerPolicy> = {},
): CircuitBreakerStatus {
  const effective: CircuitBreakerPolicy = {
    ...DEFAULT_CIRCUIT_BREAKER_POLICY,
    ...policy,
  }

  const totalMerged = records.length
  let reverts = 0
  let fixForwards = 0
  let incidents = 0
  let smokeFailures = 0
  let autoMergedEscapes = 0

  for (const record of records) {
    if (record.outcome === 'reverted')
      reverts++
    else if (record.outcome === 'fix_forward')
      fixForwards++
    else if (record.outcome === 'incident')
      incidents++
    else if (record.outcome === 'smoke_failed')
      smokeFailures++

    if (record.autoMerged && record.outcome !== 'clean')
      autoMergedEscapes++
  }

  const totalEscapes = reverts + fixForwards + incidents + smokeFailures
  const revertsPerThousand = totalMerged > 0 ? round1((reverts / totalMerged) * 1000) : 0
  const fixForwardsPerThousand = totalMerged > 0 ? round1((fixForwards / totalMerged) * 1000) : 0
  const escapesPerThousand = totalMerged > 0 ? round1((totalEscapes / totalMerged) * 1000) : 0

  const reasons: string[] = []
  let tag: 'Ok' | 'Elevated' | 'Tripped' = 'Ok'
  let recommendedAction: CircuitBreakerAction = 'keep'

  if (effective.tripOnAutoMergedEscape && autoMergedEscapes > 0) {
    tag = 'Tripped'
    recommendedAction = 'pause_auto_merge'
    reasons.push(`${autoMergedEscapes} auto-merged PR(s) suffered a post-merge revert or incident.`)
  }

  if (reverts >= effective.minRevertsToTrip && revertsPerThousand > effective.maxRevertsPerThousand) {
    tag = 'Tripped'
    recommendedAction = 'pause_auto_merge'
    reasons.push(`Revert rate ${revertsPerThousand}/1,000 merges (${reverts}/${totalMerged}) exceeds limit ${effective.maxRevertsPerThousand}/1,000.`)
  }
  else if (tag === 'Ok' && reverts > 0 && revertsPerThousand > effective.elevatedRevertsPerThousand) {
    tag = 'Elevated'
    recommendedAction = 'tighten_preset'
    reasons.push(`Revert rate ${revertsPerThousand}/1,000 merges (${reverts}/${totalMerged}) is above warning threshold ${effective.elevatedRevertsPerThousand}/1,000.`)
  }

  if (tag === 'Ok' && totalEscapes >= 2 && escapesPerThousand > effective.elevatedEscapesPerThousand) {
    tag = 'Elevated'
    recommendedAction = 'tighten_preset'
    reasons.push(`Combined escape rate ${escapesPerThousand}/1,000 merges exceeds ${effective.elevatedEscapesPerThousand}/1,000.`)
  }

  return {
    _tag: tag,
    totalMerged,
    reverts,
    fixForwards,
    incidents,
    smokeFailures,
    autoMergedEscapes,
    revertsPerThousand,
    fixForwardsPerThousand,
    escapesPerThousand,
    reasons,
    recommendedAction,
  }
}

/**
 * Computes empirical DX funnel metrics (review rounds P50/P95, wait-for-approval,
 * first-push-to-merge, zero-human share) and top auto-merge blockers by path or reason.
 */
export function computeDxFunnelMetrics(
  records: readonly OutcomeRecord[],
  topBlockersLimit = 8,
): DxFunnelMetrics {
  const mergedCount = records.length
  if (mergedCount === 0) {
    return {
      mergedCount: 0,
      reviewRoundsMean: null,
      reviewRoundsP50: null,
      reviewRoundsP95: null,
      waitForApprovalMedianHours: null,
      firstPushToMergeMedianHours: null,
      zeroHumanMergeShare: null,
      topAutoMergeBlockers: [],
    }
  }

  const rounds = records
    .map(record => record.reviewRounds)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
    .map(value => Math.max(0, Math.round(value)))
    .sort((a, b) => a - b)
  const roundsMean = rounds.length > 0
    ? round2(rounds.reduce((sum, value) => sum + value, 0) / rounds.length)
    : null

  const approvalHours = records
    .map(record => hoursBetween(record.firstPushAt, record.approvedAt))
    .filter((value): value is number => value !== null)
    .sort((a, b) => a - b)

  const pushToMergeHours = records
    .map(record => hoursBetween(record.firstPushAt, record.mergedAt))
    .filter((value): value is number => value !== null)
    .sort((a, b) => a - b)

  const autoMergedCount = records.filter(record => record.autoMerged).length

  const blockerCounts = new Map<string, number>()
  for (const record of records) {
    if (!record.blockedBy)
      continue
    for (const raw of record.blockedBy) {
      const normalized = raw.trim()
      if (!normalized)
        continue
      blockerCounts.set(normalized, (blockerCounts.get(normalized) ?? 0) + 1)
    }
  }

  const topAutoMergeBlockers = [...blockerCounts.entries()]
    .map(([blocker, count]) => ({ blocker, count }))
    .sort((left, right) => right.count - left.count || left.blocker.localeCompare(right.blocker))
    .slice(0, Math.max(1, topBlockersLimit))

  const waitP50 = percentile(approvalHours, 0.5)
  const mergeP50 = percentile(pushToMergeHours, 0.5)

  return {
    mergedCount,
    reviewRoundsMean: roundsMean,
    reviewRoundsP50: percentile(rounds, 0.5),
    reviewRoundsP95: percentile(rounds, 0.95),
    waitForApprovalMedianHours: waitP50 !== null ? round2(waitP50) : null,
    firstPushToMergeMedianHours: mergeP50 !== null ? round2(mergeP50) : null,
    zeroHumanMergeShare: round2(autoMergedCount / mergedCount),
    topAutoMergeBlockers,
  }
}

/** Renders a concise Markdown health section for `pulld digest` and weekly outer-loop reports. */
export function renderOutcomeHealthSection(
  metrics: DxFunnelMetrics,
  breaker: CircuitBreakerStatus,
): string {
  const icon = breaker._tag === 'Tripped' ? '🔴' : breaker._tag === 'Elevated' ? '🟠' : '🟢'
  const lines: string[] = [
    '### Outer loop health & DX funnel',
    '',
    `${icon} **Circuit breaker: ${breaker._tag}** · \`${breaker.revertsPerThousand}\` reverts/1k merges (${breaker.reverts}/${breaker.totalMerged}) · \`${breaker.fixForwardsPerThousand}\` fix-forwards/1k · Action: \`${breaker.recommendedAction}\``,
  ]

  if (breaker.reasons.length > 0) {
    lines.push('')
    for (const reason of breaker.reasons)
      lines.push(`- ${reason}`)
  }

  if (metrics.mergedCount > 0) {
    const p50 = metrics.reviewRoundsP50 ?? '-'
    const p95 = metrics.reviewRoundsP95 ?? '-'
    const mean = metrics.reviewRoundsMean ?? '-'
    const zeroHumanPct = metrics.zeroHumanMergeShare !== null ? `${Math.round(metrics.zeroHumanMergeShare * 100)}%` : '-'
    const waitStr = metrics.waitForApprovalMedianHours !== null ? `${metrics.waitForApprovalMedianHours}h` : '-'
    const mergeStr = metrics.firstPushToMergeMedianHours !== null ? `${metrics.firstPushToMergeMedianHours}h` : '-'
    lines.push(
      '',
      '| Merged PRs | Rounds (mean / P50 / P95) | Zero-human merge | Wait for approval (P50) | Push to merge (P50) |',
      '| --- | --- | --- | --- | --- |',
      `| ${metrics.mergedCount} | ${mean} / ${p50} / ${p95} | ${zeroHumanPct} | ${waitStr} | ${mergeStr} |`,
    )
  }

  if (metrics.topAutoMergeBlockers.length > 0) {
    lines.push('', '**Top auto-merge blockers (isolation candidates):**')
    for (const entry of metrics.topAutoMergeBlockers)
      lines.push(`- \`${entry.blocker}\` (${entry.count})`)
  }

  return lines.join('\n')
}

export interface CollectGitHubOutcomesOptions {
  repo: string
  github: GitHubRestHelper
  windowDays?: number
  maxPages?: number
  autoMergeLabel?: string
  now?: Date
  signal?: AbortSignal
}

export interface CollectGitHubOutcomesResult {
  records: OutcomeRecord[]
  complete: boolean
  truncated: boolean
}

const DEFAULT_OUTCOME_WINDOW_DAYS = 30
const DEFAULT_OUTCOME_MAX_PAGES = 5

/**
 * Collects merged PR outcome records from GitHub over a rolling window (zero LLM spend).
 *
 * Detects post-merge reverts and fix-forward regression PRs via title/body lineage markers
 * so `pulld digest` and outer-loop retros can evaluate the circuit breaker and DX funnel live.
 */
export async function collectGitHubOutcomeRecords(
  options: CollectGitHubOutcomesOptions,
): Promise<Result<CollectGitHubOutcomesResult, TaskFailure>> {
  const parsedRepo = parseRepositoryName(options.repo)
  if (parsedRepo._tag === 'Err')
    return parsedRepo

  const windowDays = Math.max(1, Math.min(90, Math.round(options.windowDays ?? DEFAULT_OUTCOME_WINDOW_DAYS)))
  const maxPages = Math.max(1, Math.min(10, Math.round(options.maxPages ?? DEFAULT_OUTCOME_MAX_PAGES)))
  const nowMs = (options.now ?? new Date()).getTime()
  const cutoffMs = nowMs - windowDays * 24 * 60 * 60 * 1000
  const repoPath = `/repos/${encodeURIComponent(parsedRepo.value.owner)}/${encodeURIComponent(parsedRepo.value.name)}`

  interface RawMergedPr {
    number: number
    title: string
    body: string
    createdAt?: string
    mergedAt: string
    mergedMs: number
    headSha: string
    mergeCommitSha: string
    autoMerged: boolean
  }

  const allMerged: RawMergedPr[] = []
  const pageRes = await options.github.paginate(
    'read',
    `${repoPath}/pulls?state=closed&sort=updated&direction=desc&per_page=100`,
    {
      maxPages,
      repository: options.repo,
      ...(options.signal ? { signal: options.signal } : {}),
      onPage: (items) => {
        let sawWithinWindow = false
        for (const raw of items) {
          const obj = githubObject(raw)
          if (!obj || !githubId(obj.number))
            continue
          const updatedAt = typeof obj.updated_at === 'string' ? Date.parse(obj.updated_at) : Number.NaN
          if (Number.isFinite(updatedAt) && updatedAt >= cutoffMs)
            sawWithinWindow = true
          if (typeof obj.merged_at !== 'string')
            continue
          const mergedMs = Date.parse(obj.merged_at)
          if (!Number.isFinite(mergedMs) || mergedMs < cutoffMs)
            continue
          const headObj = githubObject(obj.head)
          const headSha = typeof headObj?.sha === 'string' ? headObj.sha.trim().toLowerCase() : ''
          const mergeCommitSha = typeof obj.merge_commit_sha === 'string' ? obj.merge_commit_sha.trim().toLowerCase() : ''
          // Require GitHub's recorded auto_merge payload; an opt-in label alone can be merged manually by a human.
          const autoMerged = obj.auto_merge !== null && obj.auto_merge !== undefined
          allMerged.push({
            number: obj.number,
            title: typeof obj.title === 'string' ? obj.title : '',
            body: typeof obj.body === 'string' ? obj.body : '',
            ...(typeof obj.created_at === 'string' ? { createdAt: obj.created_at } : {}),
            mergedAt: obj.merged_at,
            mergedMs,
            headSha,
            mergeCommitSha,
            autoMerged,
          })
        }
        return sawWithinWindow
      },
    },
  )
  if (pageRes._tag === 'Err')
    return pageRes

  const normalizedRepo = `${parsedRepo.value.owner}/${parsedRepo.value.name}`.toLowerCase()
  const byNumber = new Map<number, RawMergedPr>()
  for (const pr of allMerged)
    byNumber.set(pr.number, pr)

  const resolveEarlierTarget = (
    source: RawMergedPr,
    targetRepo: string | undefined,
    targetPrNumber: number | undefined,
    targetSha: string | undefined,
  ): number | undefined => {
    if (targetRepo && targetRepo !== normalizedRepo)
      return undefined
    if (targetSha) {
      const shaLower = targetSha.toLowerCase()
      const mergeMatches = allMerged.filter(candidate =>
        candidate.number !== source.number
        && candidate.mergedMs < source.mergedMs
        && candidate.mergeCommitSha.length > 0
        && candidate.mergeCommitSha.startsWith(shaLower),
      )
      if (mergeMatches.length === 1)
        return mergeMatches[0]!.number
      if (mergeMatches.length > 1)
        return undefined
      const headMatches = allMerged.filter(candidate =>
        candidate.number !== source.number
        && candidate.mergedMs < source.mergedMs
        && candidate.headSha.length > 0
        && candidate.headSha.startsWith(shaLower),
      )
      if (headMatches.length === 1)
        return headMatches[0]!.number
      if (headMatches.length > 1)
        return undefined
    }
    if (targetPrNumber !== undefined) {
      const target = byNumber.get(targetPrNumber)
      if (target && target.number !== source.number && target.mergedMs < source.mergedMs)
        return target.number
    }
    return undefined
  }

  const revertedByPr = new Map<number, number>()
  const fixForwardByPr = new Map<number, number>()
  for (const pr of allMerged) {
    const revertTarget = detectRevertTarget(pr.title, pr.body)
    if (revertTarget) {
      const resolved = resolveEarlierTarget(pr, revertTarget.targetRepo, revertTarget.targetPrNumber, revertTarget.targetSha)
      if (resolved !== undefined && !revertedByPr.has(resolved)) {
        revertedByPr.set(resolved, pr.number)
        continue
      }
    }
    const fixTarget = detectFixForwardTarget(pr.title, pr.body)
    if (fixTarget) {
      const resolved = resolveEarlierTarget(pr, fixTarget.targetRepo, fixTarget.targetPrNumber, fixTarget.targetSha)
      if (resolved !== undefined && !fixForwardByPr.has(resolved))
        fixForwardByPr.set(resolved, pr.number)
    }
  }

  const records: OutcomeRecord[] = allMerged.map((pr) => {
    const revertingPr = revertedByPr.get(pr.number)
    const fixForwardPr = fixForwardByPr.get(pr.number)
    const outcome: OutcomeKind = revertingPr !== undefined
      ? 'reverted'
      : fixForwardPr !== undefined
        ? 'fix_forward'
        : 'clean'
    const linkedIncidentRef = revertingPr !== undefined
      ? `#${revertingPr}`
      : fixForwardPr !== undefined
        ? `#${fixForwardPr}`
        : undefined
    return {
      repo: options.repo,
      prNumber: pr.number,
      headSha: pr.headSha,
      mergedAt: pr.mergedAt,
      reviewVerdict: pr.autoMerged ? 'Fast' : 'Unknown',
      mergeRisk: 'Unknown',
      autoMerged: pr.autoMerged,
      ...(pr.createdAt ? { firstPushAt: pr.createdAt } : {}),
      outcome,
      ...(linkedIncidentRef ? { linkedIncidentRef } : {}),
    }
  })

  return ok({
    records,
    complete: !pageRes.value.truncated,
    truncated: pageRes.value.truncated,
  })
}

/** Formats a compact machine-readable HTML marker with outer-loop telemetry for downstream consumers. */
export function formatOutcomeSummaryMarker(
  metrics: DxFunnelMetrics,
  breaker: CircuitBreakerStatus,
  windowDays = DEFAULT_OUTCOME_WINDOW_DAYS,
): string {
  const payload = {
    windowDays,
    status: breaker._tag,
    recommendedAction: breaker.recommendedAction,
    totalMerged: breaker.totalMerged,
    reverts: breaker.reverts,
    fixForwards: breaker.fixForwards,
    autoMergedEscapes: breaker.autoMergedEscapes,
    revertsPerThousand: breaker.revertsPerThousand,
    zeroHumanMergeShare: metrics.zeroHumanMergeShare,
    firstPushToMergeMedianHours: metrics.firstPushToMergeMedianHours,
  }
  const safeJson = JSON.stringify(payload).replaceAll('-->', '--\\u003e')
  return `<!-- pulld:outcomes-summary:${safeJson} -->`
}
