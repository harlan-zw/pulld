import type { ReviewResult } from './core/result.ts'
import type { GitHubRestHelper } from './github.ts'
import type { TrustedStateAuthorOptions } from './publisher/types.ts'
import type { Result, TaskFailure } from './types.ts'
import { readResultMarker } from './core/result.ts'
import { detectFixForwardTarget, detectRevertTarget } from './finding-scope.ts'
import { githubId, githubObject, parseRepositoryName } from './github-auth.ts'
import { isTrustedBotAuthor, isTrustedStateAuthor } from './publisher/types.ts'
import { extractObserveShadowMarker, extractRepairLineage, formatOverviewMarker, formatReviewedShaMarker } from './review-format.ts'
import { ok } from './types.ts'

export type OutcomeKind = 'clean' | 'reverted' | 'fix_forward' | 'incident' | 'smoke_failed'
export type ObserveShadowDelta = 'agree' | 'would_relax' | 'would_escalate'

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
  /** Classifier observe-mode comparison against the deterministic risk floor when observed in a Pulld overview comment. */
  observeShadow?: ObserveShadowDelta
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
  approvalSampleSize?: number
  /** Legacy field name. GitHub supplies the PR creation time. */
  firstPushToMergeMedianHours: number | null
  /** Legacy field name. Auto-merge can include human approval. */
  zeroHumanMergeShare: number | null
  topAutoMergeBlockers: BlockerCount[]
  observeReviewedCount?: number
  observeWouldRelaxCount?: number
  observeWouldEscalateCount?: number
  /** Count merged PRs with a recorded adverse outcome for each observed decision. */
  observeEscapes?: Record<ObserveShadowDelta, number>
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
 * PR opening to merge, recorded auto-merge share) and top auto-merge blockers by path or reason.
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
      approvalSampleSize: 0,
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

  let observeReviewedCount = 0
  let observeWouldRelaxCount = 0
  let observeWouldEscalateCount = 0
  const observeEscapes = { agree: 0, would_relax: 0, would_escalate: 0 }
  for (const record of records) {
    if (!record.observeShadow)
      continue
    observeReviewedCount++
    if (record.outcome !== 'clean')
      observeEscapes[record.observeShadow]++
    if (record.observeShadow === 'would_relax')
      observeWouldRelaxCount++
    else if (record.observeShadow === 'would_escalate')
      observeWouldEscalateCount++
  }

  return {
    mergedCount,
    reviewRoundsMean: roundsMean,
    reviewRoundsP50: percentile(rounds, 0.5),
    reviewRoundsP95: percentile(rounds, 0.95),
    waitForApprovalMedianHours: waitP50 !== null ? round2(waitP50) : null,
    approvalSampleSize: approvalHours.length,
    firstPushToMergeMedianHours: mergeP50 !== null ? round2(mergeP50) : null,
    zeroHumanMergeShare: round2(autoMergedCount / mergedCount),
    topAutoMergeBlockers,
    ...(observeReviewedCount > 0
      ? { observeReviewedCount, observeWouldRelaxCount, observeWouldEscalateCount, observeEscapes }
      : {}),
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
    const autoMergePct = metrics.zeroHumanMergeShare !== null ? `${Math.round(metrics.zeroHumanMergeShare * 100)}%` : '-'
    const waitStr = metrics.waitForApprovalMedianHours !== null ? `${metrics.waitForApprovalMedianHours}h` : '-'
    const mergeStr = metrics.firstPushToMergeMedianHours !== null ? `${metrics.firstPushToMergeMedianHours}h` : '-'
    lines.push(
      '',
      '| Merged PRs | Rounds (mean / P50 / P95) | Auto-merge recorded | PR opened to approval (P50) | PR opened to merge (P50) |',
      '| --- | --- | --- | --- | --- |',
      `| ${metrics.mergedCount} | ${mean} / ${p50} / ${p95} | ${autoMergePct} | ${waitStr} | ${mergeStr} |`,
    )
    if (metrics.approvalSampleSize !== undefined)
      lines.push('', `Approval timing uses ${metrics.approvalSampleSize} of ${metrics.mergedCount} merged ${metrics.mergedCount === 1 ? 'PR' : 'PRs'}.`)
  }

  if (metrics.observeReviewedCount && metrics.observeReviewedCount > 0) {
    const relax = metrics.observeWouldRelaxCount ?? 0
    const escalate = metrics.observeWouldEscalateCount ?? 0
    const agree = Math.max(0, metrics.observeReviewedCount - relax - escalate)
    const escapes = metrics.observeEscapes
    lines.push(
      '',
      `**Classifier in observe mode** · ${metrics.observeReviewedCount} of ${metrics.mergedCount} merged PRs`,
      '',
      '| Decision | Merged PRs | PRs with later problems |',
      '| --- | ---: | ---: |',
      `| Agreed | ${agree} | ${escapes?.agree ?? '-'} |`,
      `| Would relax | ${relax} | ${escapes?.would_relax ?? '-'} |`,
      `| Would escalate | ${escalate} | ${escapes?.would_escalate ?? '-'} |`,
      '',
      'Problems include linked reverts, follow-up fixes, incidents and failed smoke checks in this window.',
    )
  }

  if (metrics.topAutoMergeBlockers.length > 0) {
    lines.push('', '**Top auto-merge blockers (isolation candidates):**')
    for (const entry of metrics.topAutoMergeBlockers)
      lines.push(`- \`${entry.blocker}\` (${entry.count})`)
  }

  return lines.join('\n')
}

interface MergedChange {
  number: number
  title: string
  body: string
  mergedMs: number
  mergeCommitSha: string
  headSha: string
}

/** Match a remedy only to an earlier PR in the same repository and sample. */
export function linkMergedChanges(repo: string, changes: readonly MergedChange[]) {
  const normalizedRepo = repo.trim().toLowerCase()
  const byNumber = new Map(changes.map(pr => [pr.number, pr]))
  const revertedTargets = new Map<number, number>()
  const fixForwardTargets = new Map<number, number>()
  const remedialPrNumbers = new Set<number>()

  for (const source of changes) {
    const revert = detectRevertTarget(source.title, source.body)
    const target = revert ?? detectFixForwardTarget(source.title, source.body)
    if (!target)
      continue
    remedialPrNumbers.add(source.number)
    if (target.targetRepo && target.targetRepo !== normalizedRepo)
      continue

    const earlier = (pr: MergedChange) => pr.number !== source.number && pr.mergedMs < source.mergedMs
    let match = target.targetPrNumber === undefined ? undefined : byNumber.get(target.targetPrNumber)
    const sha = target.targetSha
    if (sha) {
      const candidates = changes.filter(pr => earlier(pr) && (pr.mergeCommitSha.startsWith(sha) || pr.headSha.startsWith(sha)))
      if (candidates.length > 1) {
        if (!match || !candidates.includes(match))
          continue
      }
      else {
        match = candidates[0] ?? match
      }
    }
    if (!match || !earlier(match))
      continue

    const links = revert ? revertedTargets : fixForwardTargets
    if (!links.has(match.number))
      links.set(match.number, source.number)
  }
  return { revertedTargets, fixForwardTargets, remedialPrNumbers }
}

export interface CollectGitHubOutcomesOptions {
  repo: string
  github: GitHubRestHelper
  windowDays?: number
  maxPages?: number
  autoMergeLabel?: string
  /** Trusted actor/app options used to authenticate canonical Pulld overview comments and bot reviews. */
  trustOptions?: TrustedStateAuthorOptions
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

const OUTCOMES_GRAPHQL_QUERY = `
query PulldFleetOutcomes($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: MERGED, first: 100, after: $cursor, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        number
        title
        body
        createdAt
        mergedAt
        updatedAt
        headRefOid
        mergeCommit {
          oid
        }
        autoMergeRequest {
          enabledAt
        }
        author {
          login
        }
        reviews(first: 50) {
          pageInfo {
            hasNextPage
          }
          nodes {
            state
            submittedAt
            author {
              __typename
              login
            }
          }
        }
        comments(first: 20) {
          pageInfo {
            hasNextPage
          }
          nodes {
            body
            authorAssociation
            author {
              __typename
              login
            }
          }
        }
        tailComments: comments(last: 10) {
          nodes {
            body
            authorAssociation
            author {
              __typename
              login
            }
          }
        }
      }
    }
  }
}
`.trim()

const KNOWN_BLOCKER_LABELS = [
  'protected path',
  'sensitive path',
  'critical change',
  'high risk',
  'fork PR',
  'scope creep',
  'vision check',
] as const

const RISK_RANK: Record<'Contained' | 'Reviewable' | 'Sensitive', number> = {
  Contained: 0,
  Reviewable: 1,
  Sensitive: 2,
}

function graphqlItemToRestTrustItem(item: Record<string, unknown>): Record<string, unknown> {
  const authorObj = githubObject(item.author)
  const typename = typeof authorObj?.__typename === 'string' ? authorObj.__typename : ''
  const rawLogin = typeof authorObj?.login === 'string' ? authorObj.login.trim() : ''
  const restLogin = rawLogin.length > 0
    ? (typename === 'Bot' && !rawLogin.toLowerCase().endsWith('[bot]') ? `${rawLogin}[bot]` : rawLogin)
    : undefined
  return {
    ...(typeof item.authorAssociation === 'string' ? { author_association: item.authorAssociation } : {}),
    ...(restLogin ? { user: { login: restLogin } } : {}),
  }
}

function isTrustedPulldOverviewComment(
  comment: Record<string, unknown>,
  prNumber: number,
  headSha: string,
  trustOptions?: TrustedStateAuthorOptions,
): boolean {
  if (typeof comment.body !== 'string' || !/^[a-f\d]{40}$/.test(headSha))
    return false
  const [overview, reviewed] = comment.body.trimStart().split(/\r?\n/, 2)
  if (overview !== formatOverviewMarker(prNumber) || reviewed !== formatReviewedShaMarker(headSha))
    return false
  return isTrustedStateAuthor(graphqlItemToRestTrustItem(comment), trustOptions)
}

function classifyRiskFloorBlockerReason(rawReason: string): string | undefined {
  const lower = rawReason.trim().toLowerCase()
  if (!lower)
    return undefined
  if (lower.includes('protected path'))
    return 'protected path'
  if (lower.includes('sensitive path'))
    return 'sensitive path'
  if (lower.includes('merge conflict'))
    return 'merge conflicts'
  if (lower.includes('binary'))
    return 'binary file'
  if (lower.includes('delet') && lower.includes('test'))
    return 'test deletion'
  if (lower.includes('no test') || lower.includes('without a test') || lower.includes('missing test'))
    return 'no tests changed'
  if (/\b\d+\s+lines?\b/.test(lower) || (lower.includes('above ') && lower.includes('line')))
    return 'diff size'
  if (/\b\d+\s+files?\b/.test(lower) || (lower.includes('above ') && lower.includes('file')))
    return 'many files'
  if (lower.includes('contained'))
    return 'uncontained path'
  return 'risk floor'
}

interface ParsedPulldOverviewTelemetry {
  verdict: OutcomeRecord['reviewVerdict']
  mergeRisk: OutcomeRecord['mergeRisk']
  pulldRounds: number
  blockedBy: string[]
  observeShadow?: ObserveShadowDelta
}

type ReviewEvidence = Pick<ParsedPulldOverviewTelemetry, 'verdict' | 'mergeRisk'> & { blockedBy: Set<string> }

function addBlockerLabels(text: string, blockedBy: Set<string>): void {
  for (const label of KNOWN_BLOCKER_LABELS) {
    if (text.toLowerCase().includes(label.toLowerCase()))
      blockedBy.add(label)
  }
}

function addRiskReasons(reasons: readonly string[], blockedBy: Set<string>): void {
  for (const reason of reasons) {
    const category = classifyRiskFloorBlockerReason(reason)
    if (category)
      blockedBy.add(category)
  }
}

function storedEvidence(review: ReviewResult): ReviewEvidence {
  const blockedBy = new Set<string>()
  addBlockerLabels(review.flag ?? '', blockedBy)
  if (review.risk !== 'Contained')
    addRiskReasons(review.riskReasons ?? [], blockedBy)
  return {
    verdict: review.result === 'ready' ? 'Ready' : review.result === 'review' ? 'Review' : review.result === 'delicate' ? 'Delicate' : 'Unknown',
    mergeRisk: review.risk ?? 'Unknown',
    blockedBy,
  }
}

/** Comments from releases before the stored result. */
function visibleEvidence(body: string): ReviewEvidence {
  const blockedBy = new Set<string>()
  const headline = /\*\*(Ready|Fast|Review|Delicate|Blocked|Pending)\*\*([^\r\n]*)/i.exec(body)
  addBlockerLabels(headline?.[2] ?? '', blockedBy)
  const word = headline?.[1]?.toLowerCase()

  let mergeRisk: OutcomeRecord['mergeRisk'] = 'Unknown'
  const floor = /\*\*Risk floor:\*\*\s*`(Contained|Reviewable|Sensitive)`([^\r\n]*)/i.exec(body)
  if (floor?.[1]) {
    const normalized = floor[1].toLowerCase()
    mergeRisk = normalized === 'contained' ? 'Contained' : normalized === 'reviewable' ? 'Reviewable' : 'Sensitive'
    const suffix = floor[2] ?? ''
    if (mergeRisk !== 'Contained') {
      const reasons = /\(([^)]+)\)/.exec(suffix)?.[1]
      if (reasons) {
        addRiskReasons(reasons.split(';'), blockedBy)
      }
      else {
        if (/protected path/i.test(suffix))
          blockedBy.add('protected path')
        if (/sensitive path/i.test(suffix))
          blockedBy.add('sensitive path')
      }
    }
  }
  return {
    verdict: word === 'ready' ? 'Ready' : word === 'fast' ? 'Fast' : word === 'review' ? 'Review' : word === 'delicate' ? 'Delicate' : 'Unknown',
    mergeRisk,
    blockedBy,
  }
}

function parsePulldOverviewTelemetry(body: string): ParsedPulldOverviewTelemetry {
  const stored = readResultMarker(body)
  const { verdict, mergeRisk, blockedBy } = stored ? storedEvidence(stored) : visibleEvidence(body)
  const pulldRounds = extractRepairLineage(body).repairRound + 1

  // Only count explicit classifier observe-mode telemetry (canonical marker or explicit observe line), never free-form review prose.
  let observeShadow: ObserveShadowDelta | undefined
  const observeMarker = extractObserveShadowMarker(body)
  if (observeMarker) {
    observeShadow = observeMarker.delta
  }
  else {
    const explicitDelta = /Classifier observe mode: would change merge risk from (Contained|Reviewable|Sensitive) to (Contained|Reviewable|Sensitive)/i.exec(body)
    if (explicitDelta?.[1] && explicitDelta[2]) {
      const fromKey = (explicitDelta[1][0]!.toUpperCase() + explicitDelta[1].slice(1).toLowerCase()) as keyof typeof RISK_RANK
      const toKey = (explicitDelta[2][0]!.toUpperCase() + explicitDelta[2].slice(1).toLowerCase()) as keyof typeof RISK_RANK
      if (RISK_RANK[toKey] < RISK_RANK[fromKey])
        observeShadow = 'would_relax'
      else if (RISK_RANK[toKey] > RISK_RANK[fromKey])
        observeShadow = 'would_escalate'
      else
        observeShadow = 'agree'
    }
  }

  return {
    verdict,
    mergeRisk,
    pulldRounds,
    blockedBy: [...blockedBy],
    ...(observeShadow !== undefined ? { observeShadow } : {}),
  }
}

/**
 * Collects merged PR outcome records from GitHub over a rolling window (zero LLM spend).
 *
 * Uses GitHub GraphQL to collect merged PRs together with review rounds, approval timestamps,
 * and Pulld overview/observe-shadow telemetry in one paginated pass, falling back cleanly
 * to REST `/pulls?state=closed` when GraphQL is unavailable.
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

  interface RawMergedPr extends MergedChange {
    createdAt?: string
    mergedAt: string
    autoMerged: boolean
    reviewRounds?: number
    approvedAt?: string
    reviewVerdict?: OutcomeRecord['reviewVerdict']
    mergeRisk?: OutcomeRecord['mergeRisk']
    blockedBy?: string[]
    observeShadow?: ObserveShadowDelta
  }

  const allMerged: RawMergedPr[] = []
  const seenPrNumbers = new Set<number>()
  let truncated = false
  let usedGraphql = false

  // Try GraphQL first so review rounds, approval latency, blockers, and observe shadow telemetry come in one pass.
  let cursor: string | null = null
  for (let page = 1; page <= maxPages; page++) {
    const gqlRes = await options.github.request('read', '/graphql', {
      method: 'POST',
      repository: options.repo,
      ...(options.signal ? { signal: options.signal } : {}),
      body: {
        query: OUTCOMES_GRAPHQL_QUERY,
        variables: {
          owner: parsedRepo.value.owner,
          name: parsedRepo.value.name,
          cursor,
        },
      },
    })
    const gqlData = gqlRes._tag === 'Ok' ? githubObject(gqlRes.value.data) : null
    const gqlErrors = Array.isArray(gqlData?.errors) && gqlData.errors.length > 0
    const prConn = !gqlErrors ? githubObject(githubObject(githubObject(gqlData?.data)?.repository)?.pullRequests) : null
    const nodes = Array.isArray(prConn?.nodes) ? prConn.nodes : null

    if (gqlRes._tag === 'Err' || gqlErrors || !nodes) {
      if (page === 1) {
        // Fall back to REST when GraphQL is unavailable or unmocked.
        allMerged.length = 0
        seenPrNumbers.clear()
        usedGraphql = false
        break
      }
      // Mid-pagination GraphQL failure: fail closed rather than returning partial window coverage.
      return gqlRes._tag === 'Err'
        ? gqlRes
        : { _tag: 'Err', error: { _tag: 'Transient', message: 'GitHub GraphQL pagination returned an invalid response.' } }
    }

    usedGraphql = true
    let sawWithinWindow = false
    for (const raw of nodes) {
      const obj = githubObject(raw)
      if (!obj || !githubId(obj.number))
        continue
      const updatedAt = typeof obj.updatedAt === 'string' ? Date.parse(obj.updatedAt) : Number.NaN
      if (Number.isFinite(updatedAt) && updatedAt >= cutoffMs)
        sawWithinWindow = true
      if (typeof obj.mergedAt !== 'string')
        continue
      const mergedMs = Date.parse(obj.mergedAt)
      if (!Number.isFinite(mergedMs) || mergedMs < cutoffMs)
        continue
      if (seenPrNumbers.has(obj.number))
        continue
      seenPrNumbers.add(obj.number)

      const createdAt = typeof obj.createdAt === 'string' ? obj.createdAt : undefined
      const createdMs = createdAt ? Date.parse(createdAt) : Number.NaN
      const headSha = typeof obj.headRefOid === 'string' ? obj.headRefOid.trim().toLowerCase() : ''
      const mergeCommitObj = githubObject(obj.mergeCommit)
      const mergeCommitSha = typeof mergeCommitObj?.oid === 'string' ? mergeCommitObj.oid.trim().toLowerCase() : ''
      const autoMerged = obj.autoMergeRequest !== null && obj.autoMergeRequest !== undefined
      const prAuthor = typeof githubObject(obj.author)?.login === 'string'
        ? String(githubObject(obj.author)?.login).trim().toLowerCase()
        : ''

      const reviewsConn = githubObject(obj.reviews)
      const reviewsHasNextPage = githubObject(reviewsConn?.pageInfo)?.hasNextPage === true
      const reviewNodes = Array.isArray(reviewsConn?.nodes) ? reviewsConn.nodes : []
      let reviewPassRounds = 0
      const lastBotCommentMsByLogin = new Map<string, number>()
      let earliestApprovedMs = Number.POSITIVE_INFINITY
      let earliestApprovedIso: string | undefined
      for (const rawReview of reviewNodes) {
        const rev = githubObject(rawReview)
        if (!rev)
          continue
        const state = typeof rev.state === 'string' ? rev.state.toUpperCase() : ''
        const submittedAt = typeof rev.submittedAt === 'string' ? rev.submittedAt : ''
        const submittedMs = Date.parse(submittedAt)
        const reviewerObj = githubObject(rev.author)
        const reviewer = typeof reviewerObj?.login === 'string'
          ? reviewerObj.login.trim().toLowerCase()
          : ''
        if (reviewer.length > 0 && reviewer === prAuthor)
          continue
        if (state === 'CHANGES_REQUESTED' || state === 'APPROVED') {
          reviewPassRounds++
        }
        else if (state === 'COMMENTED' && isTrustedBotAuthor(graphqlItemToRestTrustItem(rev), options.trustOptions)) {
          const prevMs = lastBotCommentMsByLogin.get(reviewer)
          if (prevMs === undefined || !Number.isFinite(submittedMs) || Math.abs(submittedMs - prevMs) >= 60_000) {
            reviewPassRounds++
            if (Number.isFinite(submittedMs))
              lastBotCommentMsByLogin.set(reviewer, submittedMs)
          }
        }
        if (
          state === 'APPROVED'
          && Number.isFinite(submittedMs)
          && (!Number.isFinite(createdMs) || submittedMs >= createdMs)
          && submittedMs < earliestApprovedMs
        ) {
          earliestApprovedMs = submittedMs
          earliestApprovedIso = submittedAt
        }
      }

      const commentsConn = githubObject(obj.comments)
      const commentsHasNextPage = githubObject(commentsConn?.pageInfo)?.hasNextPage === true
      const commentNodes = Array.isArray(commentsConn?.nodes) ? commentsConn.nodes : []
      const tailCommentsConn = githubObject(obj.tailComments)
      const tailCommentNodes = commentsHasNextPage && Array.isArray(tailCommentsConn?.nodes) ? tailCommentsConn.nodes : []
      let overviewTelemetry: ParsedPulldOverviewTelemetry | undefined
      for (const rawComment of [...commentNodes, ...tailCommentNodes]) {
        const comment = githubObject(rawComment)
        if (!comment || !isTrustedPulldOverviewComment(comment, obj.number, headSha, options.trustOptions))
          continue
        overviewTelemetry = parsePulldOverviewTelemetry(String(comment.body ?? ''))
      }

      const pulldRounds = overviewTelemetry?.pulldRounds ?? 0
      // Omit review-pass counts when the GraphQL reviews connection was truncated to avoid silent undercounting.
      const reviewRounds = reviewsHasNextPage
        ? undefined
        : (reviewPassRounds > 0 || pulldRounds > 0 ? Math.max(reviewPassRounds, pulldRounds) : undefined)

      allMerged.push({
        number: obj.number,
        title: typeof obj.title === 'string' ? obj.title : '',
        body: typeof obj.body === 'string' ? obj.body : '',
        ...(createdAt ? { createdAt } : {}),
        mergedAt: obj.mergedAt,
        mergedMs,
        headSha,
        mergeCommitSha,
        autoMerged,
        ...(reviewRounds !== undefined ? { reviewRounds } : {}),
        ...(earliestApprovedIso ? { approvedAt: earliestApprovedIso } : {}),
        ...(overviewTelemetry ? { reviewVerdict: overviewTelemetry.verdict, mergeRisk: overviewTelemetry.mergeRisk } : {}),
        ...(overviewTelemetry && overviewTelemetry.blockedBy.length > 0 ? { blockedBy: overviewTelemetry.blockedBy } : {}),
        ...(overviewTelemetry?.observeShadow ? { observeShadow: overviewTelemetry.observeShadow } : {}),
      })
    }

    const pageInfo = githubObject(prConn?.pageInfo)
    const hasNextPage = pageInfo?.hasNextPage === true
    const endCursor = typeof pageInfo?.endCursor === 'string' && pageInfo.endCursor.length > 0
      ? pageInfo.endCursor
      : null
    if (!sawWithinWindow || !hasNextPage || !endCursor) {
      truncated = false
      break
    }
    if (page === maxPages) {
      truncated = true
      break
    }
    cursor = endCursor
  }

  if (!usedGraphql) {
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
            if (seenPrNumbers.has(obj.number))
              continue
            seenPrNumbers.add(obj.number)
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
    truncated = pageRes.value.truncated
  }

  const { revertedTargets, fixForwardTargets } = linkMergedChanges(options.repo, allMerged)
  const records: OutcomeRecord[] = allMerged.map((pr) => {
    const revertingPr = revertedTargets.get(pr.number)
    const fixForwardPr = fixForwardTargets.get(pr.number)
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
      reviewVerdict: pr.reviewVerdict ?? (pr.autoMerged ? 'Fast' : 'Unknown'),
      mergeRisk: pr.mergeRisk ?? 'Unknown',
      autoMerged: pr.autoMerged,
      ...(pr.reviewRounds !== undefined ? { reviewRounds: pr.reviewRounds } : {}),
      ...(pr.createdAt ? { firstPushAt: pr.createdAt } : {}),
      ...(pr.approvedAt ? { approvedAt: pr.approvedAt } : {}),
      ...(pr.blockedBy ? { blockedBy: pr.blockedBy } : {}),
      ...(pr.observeShadow ? { observeShadow: pr.observeShadow } : {}),
      outcome,
      ...(linkedIncidentRef ? { linkedIncidentRef } : {}),
    }
  })

  return ok({
    records,
    complete: !truncated,
    truncated,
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
    reviewRoundsMean: metrics.reviewRoundsMean,
    reviewRoundsP50: metrics.reviewRoundsP50,
    reviewRoundsP95: metrics.reviewRoundsP95,
    waitForApprovalMedianHours: metrics.waitForApprovalMedianHours,
    approvalSampleSize: metrics.approvalSampleSize,
    zeroHumanMergeShare: metrics.zeroHumanMergeShare,
    firstPushToMergeMedianHours: metrics.firstPushToMergeMedianHours,
    ...(metrics.observeReviewedCount !== undefined
      ? {
          observeReviewedCount: metrics.observeReviewedCount,
          observeWouldRelaxCount: metrics.observeWouldRelaxCount ?? 0,
          observeWouldEscalateCount: metrics.observeWouldEscalateCount ?? 0,
          observeEscapes: metrics.observeEscapes,
        }
      : {}),
  }
  const safeJson = JSON.stringify(payload).replaceAll('-->', '--\\u003e')
  return `<!-- pulld:outcomes-summary:${safeJson} -->`
}

export interface MergedPrWebhookOutcomeInput {
  repo: string
  prNumber: number
  title: string
  body?: string
  headSha: string
  mergedAt: string
  autoMerged?: boolean
  reviewVerdict?: OutcomeRecord['reviewVerdict']
  mergeRisk?: OutcomeRecord['mergeRisk']
}

export interface ApplyMergedPrOutcomeOptions {
  policy?: Partial<CircuitBreakerPolicy>
  /** Immediately trip `pause_auto_merge` when a revert PR merges (default true). */
  tripOnRevertWebhook?: boolean
  /** Maximum rolling records retained per repository (default 200). */
  maxRecords?: number
}

export interface ApplyMergedPrOutcomeResult {
  records: OutcomeRecord[]
  status: CircuitBreakerStatus
  isRevert: boolean
  revertedPrNumber?: number
  trippedOnRevert: boolean
}

/**
 * Pure helper for webhook-driven outer-loop outcome tracking.
 * Records a newly merged PR, links revert PRs back to the target PR when present,
 * and auto-trips `pause_auto_merge` on revert merges so auto-merge pauses immediately.
 */
export function applyMergedPrOutcome(
  existing: readonly OutcomeRecord[],
  merged: MergedPrWebhookOutcomeInput,
  options: ApplyMergedPrOutcomeOptions = {},
): ApplyMergedPrOutcomeResult {
  const maxRecords = Math.max(1, Math.min(1000, Math.round(options.maxRecords ?? 200)))
  const tripOnRevertWebhook = options.tripOnRevertWebhook ?? true
  const repoLower = merged.repo.trim().toLowerCase()
  const revertTarget = detectRevertTarget(merged.title, merged.body ?? '')
  const isSameRepoRevert = revertTarget !== null
    && (revertTarget.targetRepo === undefined || revertTarget.targetRepo.trim().toLowerCase() === repoLower)

  let matchedExistingTarget = false
  const updated: OutcomeRecord[] = existing.map((record) => {
    if (!isSameRepoRevert || record.repo.trim().toLowerCase() !== repoLower)
      return record
    const matchesNumber = revertTarget.targetPrNumber !== undefined && record.prNumber === revertTarget.targetPrNumber
    const matchesSha = revertTarget.targetSha !== undefined
      && record.headSha.trim().toLowerCase().startsWith(revertTarget.targetSha.trim().toLowerCase())
    if (matchesNumber || matchesSha) {
      matchedExistingTarget = true
      return {
        ...record,
        outcome: 'reverted' as const,
        linkedIncidentRef: `#${merged.prNumber}`,
      }
    }
    return record
  })

  const alreadyRecorded = updated.some(
    record => record.repo.trim().toLowerCase() === repoLower && record.prNumber === merged.prNumber,
  )
  if (!alreadyRecorded) {
    updated.push({
      repo: merged.repo,
      prNumber: merged.prNumber,
      headSha: merged.headSha,
      mergedAt: merged.mergedAt,
      reviewVerdict: merged.reviewVerdict ?? (merged.autoMerged ? 'Fast' : 'Unknown'),
      mergeRisk: merged.mergeRisk ?? 'Unknown',
      autoMerged: merged.autoMerged === true,
      outcome: isSameRepoRevert && !matchedExistingTarget ? 'reverted' : 'clean',
      ...(isSameRepoRevert && revertTarget.targetPrNumber !== undefined
        ? { linkedIncidentRef: `#${revertTarget.targetPrNumber}` }
        : {}),
    })
  }

  const trimmed = updated.length > maxRecords ? updated.slice(updated.length - maxRecords) : updated
  let status = evaluateOutcomeCircuitBreaker(trimmed, options.policy)
  let trippedOnRevert = false

  if (isSameRepoRevert && tripOnRevertWebhook) {
    trippedOnRevert = true
    const targetRef = revertTarget.targetPrNumber !== undefined
      ? `#${revertTarget.targetPrNumber}`
      : (revertTarget.targetSha ? revertTarget.targetSha.slice(0, 7) : 'an earlier change')
    const revertReason = `Revert PR #${merged.prNumber} merged (reverts ${targetRef}); pausing auto-merge.`
    const reasons = status.reasons.includes(revertReason)
      ? status.reasons
      : [revertReason, ...status.reasons]
    status = {
      ...status,
      _tag: 'Tripped',
      recommendedAction: 'pause_auto_merge',
      reasons,
    }
  }

  return {
    records: trimmed,
    status,
    isRevert: isSameRepoRevert,
    ...(isSameRepoRevert && revertTarget.targetPrNumber !== undefined ? { revertedPrNumber: revertTarget.targetPrNumber } : {}),
    trippedOnRevert,
  }
}
