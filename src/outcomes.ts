export type OutcomeKind = 'clean' | 'reverted' | 'fix_forward' | 'incident' | 'smoke_failed'

export interface OutcomeRecord {
  repo: string
  prNumber: number
  headSha: string
  mergedAt: string
  reviewVerdict: 'Fast' | 'Review' | 'Delicate' | 'Ready' | 'Unknown'
  mergeRisk: 'Contained' | 'Reviewable' | 'Sensitive' | 'Unknown'
  autoMerged: boolean
  reviewRounds: number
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
    .map(record => Math.max(0, Math.round(record.reviewRounds)))
    .sort((a, b) => a - b)
  const roundsMean = round2(rounds.reduce((sum, value) => sum + value, 0) / rounds.length)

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
