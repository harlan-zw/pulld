import type { AutomationContext, AutomationScriptReturn } from '../automation.ts'
import type { OutcomeRecord } from '../outcomes.ts'
import type { TrustedStateAuthorOptions } from '../publisher/types.ts'
import { createHash } from 'node:crypto'
import { detectFixForwardTarget, detectRevertTarget } from '../finding-scope.ts'
import { computeDxFunnelMetrics, evaluateOutcomeCircuitBreaker, renderOutcomeHealthSection } from '../outcomes.ts'
import { isTrustedStateAuthor } from '../publisher/types.ts'
import { extractDismissedFingerprints } from '../review-format.ts'

export const secrets = [] as const

export interface EvalDismissedSignal {
  readonly fingerprint: string
  readonly prNumber?: number
  readonly updatedAt: string
  readonly htmlUrl: string
}

export interface EvalEscapeSignal {
  readonly prNumber: number
  readonly title: string
  readonly outcome: 'reverted' | 'fix_forward'
  readonly autoMerged: boolean
  readonly mergedAt: string
  readonly remedialPrNumber?: number
}

const DEFAULT_WINDOW_DAYS = 30
const DEFAULT_MIN_DISMISSALS = 3
const DEFAULT_COOLDOWN_DAYS = 7
const DAY_MS = 86_400_000
const FINGERPRINT_MARKER_KEY = 'eval-fingerprint'

function asObj(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function asPositiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

function parseRepoSlug(repo: string | undefined): { owner: string, name: string } | null {
  const trimmed = repo?.trim() ?? ''
  const parts = trimmed.split('/')
  if (parts.length !== 2 || !parts[0] || !parts[1] || !/^[\w.-]+$/.test(parts[0]) || !/^[\w.-]+$/.test(parts[1]))
    return null
  return { owner: parts[0], name: parts[1] }
}

function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw?.trim())
    return fallback
  const parsed = Number(raw.trim())
  if (!Number.isFinite(parsed))
    return fallback
  return Math.max(min, Math.min(max, Math.round(parsed)))
}

function extractStateMarkerValue(body: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`<!--\\s*pulld:state-data:${escaped}:([^\\n>]+?)\\s*-->`, 'i').exec(body)
  return match?.[1]?.trim() ?? null
}

function extractPrNumberFromIssueUrl(url: string): number | undefined {
  const match = /\/issues\/(\d+)$/.exec(url.trim())
  if (!match?.[1])
    return undefined
  const num = Number(match[1])
  return Number.isSafeInteger(num) && num > 0 ? num : undefined
}

/**
 * Extracts trusted dismissed finding signals from GitHub issue/PR comments,
 * deduplicating by `(prNumber, fingerprint)` so repeated dismissals across different PRs are counted.
 */
export function extractEvalDismissedSignals(
  rawComments: unknown,
  trustOptions?: TrustedStateAuthorOptions,
): EvalDismissedSignal[] {
  if (!Array.isArray(rawComments))
    return []
  const byPrAndFingerprint = new Map<string, EvalDismissedSignal>()
  for (const raw of rawComments) {
    const comment = asObj(raw)
    if (!comment || typeof comment.body !== 'string')
      continue
    if (!isTrustedStateAuthor(comment, trustOptions))
      continue
    const fingerprints = extractDismissedFingerprints([comment.body])
    if (fingerprints.size === 0)
      continue
    const issueUrl = typeof comment.issue_url === 'string' ? comment.issue_url : ''
    const prNumber = extractPrNumberFromIssueUrl(issueUrl)
    const updatedAt = typeof comment.updated_at === 'string' ? comment.updated_at : ''
    const htmlUrl = typeof comment.html_url === 'string' ? comment.html_url : ''
    for (const fp of fingerprints) {
      const key = `${prNumber ?? 'unknown'}:${fp}`
      if (!byPrAndFingerprint.has(key)) {
        byPrAndFingerprint.set(key, {
          fingerprint: fp,
          ...(prNumber !== undefined ? { prNumber } : {}),
          updatedAt,
          htmlUrl,
        })
      }
    }
  }
  return [...byPrAndFingerprint.values()].sort((a, b) =>
    (a.prNumber ?? 0) - (b.prNumber ?? 0) || a.fingerprint.localeCompare(b.fingerprint),
  )
}

/**
 * Computes a deterministic fingerprint for the current outer-loop review health signals.
 */
export function computeEvalReviewFingerprint(input: {
  breakerTag: string
  escapes: readonly EvalEscapeSignal[]
  dismissals: readonly EvalDismissedSignal[]
}): string {
  const lines = [
    `breaker:${input.breakerTag}`,
    ...input.escapes
      .map(item => `escape:${item.prNumber}:${item.outcome}:${item.remedialPrNumber ?? ''}`)
      .sort(),
    ...input.dismissals
      .map(item => `dismiss:${item.prNumber ?? 'unknown'}:${item.fingerprint}`)
      .sort(),
  ]
  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 16)
}

const PAGE_SIZE_FALLBACKS = [25, 10, 5, 1] as const
const MAX_SCAN_ITEMS = 500

function isOversizedOutputError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase()
  return message.includes('maxbuffer')
    || message.includes('output limit')
    || message.includes('output cap')
    || message.includes('exceeded')
    || message.includes('truncated')
    || message.includes('unexpected end of json')
    || message.includes('invalid json')
}

interface PaginatedFetchResult {
  items: unknown[]
  truncated: boolean
}

async function fetchPaginatedGitHubArray(
  gh: AutomationContext['gh'],
  buildPath: (perPage: number, page: number) => string,
  options?: {
    maxItems?: number
    shouldStopAfterPage?: (pageItems: readonly unknown[]) => boolean
  },
): Promise<PaginatedFetchResult> {
  const maxItems = options?.maxItems ?? MAX_SCAN_ITEMS

  for (let sizeIdx = 0; sizeIdx < PAGE_SIZE_FALLBACKS.length; sizeIdx++) {
    const perPage = PAGE_SIZE_FALLBACKS[sizeIdx]!
    const maxPages = Math.ceil(maxItems / perPage)
    const items: unknown[] = []
    let truncated = false
    let needsSmallerPage = false

    for (let page = 1; page <= maxPages; page++) {
      let raw: unknown
      try {
        raw = await gh.json<unknown>(['api', buildPath(perPage, page)])
      }
      catch (error) {
        if (sizeIdx + 1 < PAGE_SIZE_FALLBACKS.length && isOversizedOutputError(error)) {
          needsSmallerPage = true
          break
        }
        throw error
      }
      const pageItems = Array.isArray(raw) ? raw : []
      items.push(...pageItems)
      if (pageItems.length < perPage || options?.shouldStopAfterPage?.(pageItems))
        break
      if (page === maxPages)
        truncated = true
    }

    if (!needsSmallerPage)
      return { items, truncated }
  }

  return { items: [], truncated: true }
}

export default async function evalReview(ctx: AutomationContext): Promise<AutomationScriptReturn> {
  const repo = parseRepoSlug(ctx.repository)
  if (!repo)
    throw new Error(`Invalid repository "${ctx.repository}" for eval-review.`)

  const windowDays = parseBoundedInt(ctx.env?.EVAL_WINDOW_DAYS, DEFAULT_WINDOW_DAYS, 1, 90)
  const minDismissals = parseBoundedInt(ctx.env?.EVAL_MIN_DISMISSALS, DEFAULT_MIN_DISMISSALS, 1, 100)
  const cooldownDays = parseBoundedInt(ctx.env?.EVAL_COOLDOWN_DAYS, DEFAULT_COOLDOWN_DAYS, 0, 90)

  const nowMs = Date.now()
  const cutoffMs = nowMs - windowDays * DAY_MS
  const cutoffIso = new Date(cutoffMs).toISOString()
  const repoPath = `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`
  const repoLower = `${repo.owner}/${repo.name}`.toLowerCase()

  interface MergedPrItem {
    number: number
    title: string
    body: string
    headSha: string
    mergeCommitSha: string
    createdAt?: string
    mergedAt: string
    autoMerged: boolean
  }

  const pullsResult = await fetchPaginatedGitHubArray(
    ctx.gh,
    (perPage, page) => `${repoPath}/pulls?state=closed&sort=updated&direction=desc&per_page=${perPage}&page=${page}`,
    {
      shouldStopAfterPage: (pageItems) => {
        for (const raw of pageItems) {
          const pr = asObj(raw)
          const updatedMs = typeof pr?.updated_at === 'string' ? Date.parse(pr.updated_at) : Number.NaN
          if (Number.isFinite(updatedMs) && updatedMs >= cutoffMs)
            return false
        }
        return true
      },
    },
  )
  const pullsTruncated = pullsResult.truncated

  const merged: MergedPrItem[] = []
  const seenPrNumbers = new Set<number>()
  for (const raw of pullsResult.items) {
    const pr = asObj(raw)
    if (!pr)
      continue
    const number = asPositiveInt(pr.number)
    if (number === null || typeof pr.merged_at !== 'string' || !pr.merged_at)
      continue
    const mergedMs = Date.parse(pr.merged_at)
    if (!Number.isFinite(mergedMs) || mergedMs < cutoffMs)
      continue
    if (seenPrNumbers.has(number))
      continue
    seenPrNumbers.add(number)
    const headObj = asObj(pr.head)
    merged.push({
      number,
      title: typeof pr.title === 'string' ? pr.title : '',
      body: typeof pr.body === 'string' ? pr.body : '',
      headSha: typeof headObj?.sha === 'string' ? headObj.sha.trim().toLowerCase() : '',
      mergeCommitSha: typeof pr.merge_commit_sha === 'string' ? pr.merge_commit_sha.trim().toLowerCase() : '',
      ...(typeof pr.created_at === 'string' ? { createdAt: pr.created_at } : {}),
      mergedAt: pr.merged_at,
      autoMerged: pr.auto_merge !== null && pr.auto_merge !== undefined,
    })
  }

  const matchTargetPrByCommit = (commitSha: string | undefined): number | undefined => {
    const prefix = commitSha?.trim().toLowerCase()
    if (!prefix || prefix.length < 7)
      return undefined
    const matched = merged.find(pr =>
      (pr.mergeCommitSha.length >= prefix.length && pr.mergeCommitSha.startsWith(prefix))
      || (pr.headSha.length >= prefix.length && pr.headSha.startsWith(prefix)),
    )
    return matched?.number
  }

  const revertedTargets = new Map<number, number>()
  const fixForwardTargets = new Map<number, number>()
  for (const pr of merged) {
    const rev = detectRevertTarget(pr.title, pr.body)
    if (rev !== null) {
      if (rev.targetRepo && rev.targetRepo.trim().toLowerCase() !== repoLower)
        continue
      const targetPr = rev.targetPrNumber ?? matchTargetPrByCommit(rev.targetSha)
      if (targetPr !== undefined)
        revertedTargets.set(targetPr, pr.number)
      continue
    }
    const fix = detectFixForwardTarget(pr.title, pr.body)
    if (fix !== null) {
      if (fix.targetRepo && fix.targetRepo.trim().toLowerCase() !== repoLower)
        continue
      const targetPr = fix.targetPrNumber ?? matchTargetPrByCommit(fix.targetSha)
      if (targetPr !== undefined)
        fixForwardTargets.set(targetPr, pr.number)
    }
  }

  const records: OutcomeRecord[] = []
  const escapes: EvalEscapeSignal[] = []
  for (const pr of merged) {
    const revertBy = revertedTargets.get(pr.number)
    const fixBy = fixForwardTargets.get(pr.number)
    const outcome = revertBy !== undefined
      ? 'reverted'
      : fixBy !== undefined
        ? 'fix_forward'
        : 'clean'
    records.push({
      repo: ctx.repository,
      prNumber: pr.number,
      headSha: pr.headSha,
      mergedAt: pr.mergedAt,
      reviewVerdict: 'Unknown',
      mergeRisk: 'Unknown',
      autoMerged: pr.autoMerged,
      ...(pr.createdAt ? { firstPushAt: pr.createdAt } : {}),
      outcome,
    })
    if (outcome !== 'clean') {
      escapes.push({
        prNumber: pr.number,
        title: pr.title.slice(0, 160),
        outcome,
        autoMerged: pr.autoMerged,
        mergedAt: pr.mergedAt,
        ...(revertBy !== undefined ? { remedialPrNumber: revertBy } : fixBy !== undefined ? { remedialPrNumber: fixBy } : {}),
      })
    }
  }

  const commentsResult = await fetchPaginatedGitHubArray(
    ctx.gh,
    (perPage, page) => `${repoPath}/issues/comments?since=${encodeURIComponent(cutoffIso)}&sort=updated&direction=desc&per_page=${perPage}&page=${page}`,
  )
  const commentsTruncated = commentsResult.truncated
  const dismissals = extractEvalDismissedSignals(commentsResult.items, ctx.trustOptions)
  const incompleteStreams = [
    ...(pullsTruncated ? ['pulls'] : []),
    ...(commentsTruncated ? ['issues/comments'] : []),
  ]
  const scanIncomplete = incompleteStreams.length > 0

  const breaker = evaluateOutcomeCircuitBreaker(records)
  const funnel = computeDxFunnelMetrics(records)

  const needsAttention = breaker._tag !== 'Ok' || escapes.length > 0 || dismissals.length >= minDismissals
  if (!needsAttention) {
    if (scanIncomplete) {
      const incompleteFingerprint = computeEvalReviewFingerprint({
        breakerTag: `Incomplete:${incompleteStreams.join(',')}`,
        escapes,
        dismissals,
      })
      if (ctx.stateIssue && cooldownDays > 0) {
        const previousFp = extractStateMarkerValue(ctx.stateIssue.body, FINGERPRINT_MARKER_KEY)
        const updatedMs = ctx.stateIssue.updatedAt ? Date.parse(ctx.stateIssue.updatedAt) : Number.NaN
        if (previousFp === incompleteFingerprint && Number.isFinite(updatedMs) && (nowMs - updatedMs) < cooldownDays * DAY_MS)
          return null
      }
      return {
        upsertStateIssue: true,
        reason: `Incomplete eval-review scan coverage (${incompleteStreams.join(', ')} hit ${MAX_SCAN_ITEMS}-item cap)`,
        title: 'Eval review: incomplete scan coverage',
        body: [
          `<!-- pulld:state-data:${FINGERPRINT_MARKER_KEY}:${incompleteFingerprint} -->`,
          `Eval review stopped early after hitting the ${MAX_SCAN_ITEMS}-item pagination cap on: ${incompleteStreams.map(s => `\`${s}\``).join(', ')}.`,
          'Coverage is incomplete, so missed escapes or dismissed findings may exist beyond the scanned pages.',
          '',
          renderOutcomeHealthSection(funnel, breaker),
          '',
          `Dismissed findings scanned in last ${windowDays}d: ${dismissals.length} (threshold: ${minDismissals}).`,
        ].join('\n'),
      }
    }
    return ctx.stateIssue
      ? {
          closeStateIssue: true,
          title: 'Eval review: healthy',
          body: `${renderOutcomeHealthSection(funnel, breaker)}\n\nDismissed findings in last ${windowDays}d: ${dismissals.length} (threshold: ${minDismissals}).`,
        }
      : null
  }

  const fingerprint = computeEvalReviewFingerprint({
    breakerTag: breaker._tag,
    escapes,
    dismissals,
  })

  if (ctx.stateIssue && cooldownDays > 0) {
    const previousFp = extractStateMarkerValue(ctx.stateIssue.body, FINGERPRINT_MARKER_KEY)
    const updatedMs = ctx.stateIssue.updatedAt ? Date.parse(ctx.stateIssue.updatedAt) : Number.NaN
    if (previousFp === fingerprint && Number.isFinite(updatedMs) && (nowMs - updatedMs) < cooldownDays * DAY_MS)
      return null
  }

  const allowedTools = ctx.allowedTools === undefined
    ? ['pr-list', 'issue-get']
    : ['pr-list', 'issue-get'].filter(name => ctx.allowedTools!.includes(name))

  return {
    prompt: [
      'Inspect `.pulld-context.json` for recent post-merge escapes (reverts, fix-forwards), circuit breaker status, and dismissed review findings.',
      'Identify concrete policy gaps in `.pulld.yaml` (such as missing `sensitivePaths`, `systemProfile.invariants`, or `highCostFailureModes`) or noisy rules in `REVIEW.md`.',
      'Never recommend weakening protected paths or loosening safety floors without replay evidence for supported policy settings.',
      `Update the single tracking issue via \`upsert_issue\` with the exact marker \`<!-- pulld:state-data:${FINGERPRINT_MARKER_KEY}:${fingerprint} -->\` at the top, followed by: (1) the outer-loop health summary, (2) root causes for each escape or dismissal pattern, and (3) exact proposed \`.pulld.yaml\` or \`REVIEW.md\` rules.`,
    ].join(' '),
    context: {
      windowDays,
      minDismissals,
      fingerprint,
      scanIncomplete,
      incompleteStreams,
      healthMarkdown: renderOutcomeHealthSection(funnel, breaker),
      breaker: {
        status: breaker._tag,
        totalMerged: breaker.totalMerged,
        reverts: breaker.reverts,
        fixForwards: breaker.fixForwards,
        autoMergedEscapes: breaker.autoMergedEscapes,
        recommendedAction: breaker.recommendedAction,
        reasons: [...breaker.reasons],
      },
      escapes: escapes.slice(0, 15).map(item => ({
        prNumber: item.prNumber,
        title: item.title,
        outcome: item.outcome,
        autoMerged: item.autoMerged,
        mergedAt: item.mergedAt,
        ...(item.remedialPrNumber !== undefined ? { remedialPrNumber: item.remedialPrNumber } : {}),
      })),
      dismissals: dismissals.slice(0, 20).map(item => ({
        fingerprint: item.fingerprint,
        ...(item.prNumber !== undefined ? { prNumber: item.prNumber } : {}),
        updatedAt: item.updatedAt,
        htmlUrl: item.htmlUrl,
      })),
    },
    allowedTools,
    allowedOutputs: ['upsert_issue'],
    priority: 5,
  }
}
