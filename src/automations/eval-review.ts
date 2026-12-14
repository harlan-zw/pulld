import type { AutomationContext, AutomationScriptReturn } from '../automation.ts'
import type { OutcomeRecord } from '../outcomes.ts'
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
 * Extracts trusted dismissed finding signals from GitHub issue/PR comments.
 */
export function extractEvalDismissedSignals(rawComments: unknown): EvalDismissedSignal[] {
  if (!Array.isArray(rawComments))
    return []
  const byFingerprint = new Map<string, EvalDismissedSignal>()
  for (const raw of rawComments) {
    const comment = asObj(raw)
    if (!comment || typeof comment.body !== 'string')
      continue
    if (!isTrustedStateAuthor(comment))
      continue
    const fingerprints = extractDismissedFingerprints([comment.body])
    if (fingerprints.size === 0)
      continue
    const issueUrl = typeof comment.issue_url === 'string' ? comment.issue_url : ''
    const prNumber = extractPrNumberFromIssueUrl(issueUrl)
    const updatedAt = typeof comment.updated_at === 'string' ? comment.updated_at : ''
    const htmlUrl = typeof comment.html_url === 'string' ? comment.html_url : ''
    for (const fp of fingerprints) {
      if (!byFingerprint.has(fp)) {
        byFingerprint.set(fp, {
          fingerprint: fp,
          ...(prNumber !== undefined ? { prNumber } : {}),
          updatedAt,
          htmlUrl,
        })
      }
    }
  }
  return [...byFingerprint.values()].sort((a, b) => a.fingerprint.localeCompare(b.fingerprint))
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
      .map(item => `dismiss:${item.fingerprint}`)
      .sort(),
  ]
  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 16)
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

  const rawPulls = await ctx.gh.json<unknown>([
    'api',
    `${repoPath}/pulls?state=closed&sort=updated&direction=desc&per_page=100`,
  ])
  const pulls = Array.isArray(rawPulls) ? rawPulls : []

  interface MergedPrItem {
    number: number
    title: string
    body: string
    headSha: string
    createdAt?: string
    mergedAt: string
    autoMerged: boolean
  }

  const merged: MergedPrItem[] = []
  for (const raw of pulls) {
    const pr = asObj(raw)
    if (!pr)
      continue
    const number = asPositiveInt(pr.number)
    if (number === null || typeof pr.merged_at !== 'string' || !pr.merged_at)
      continue
    const mergedMs = Date.parse(pr.merged_at)
    if (!Number.isFinite(mergedMs) || mergedMs < cutoffMs)
      continue
    const headObj = asObj(pr.head)
    merged.push({
      number,
      title: typeof pr.title === 'string' ? pr.title : '',
      body: typeof pr.body === 'string' ? pr.body : '',
      headSha: typeof headObj?.sha === 'string' ? headObj.sha : '',
      ...(typeof pr.created_at === 'string' ? { createdAt: pr.created_at } : {}),
      mergedAt: pr.merged_at,
      autoMerged: pr.auto_merge !== null && pr.auto_merge !== undefined,
    })
  }

  const revertedTargets = new Map<number, number>()
  const fixForwardTargets = new Map<number, number>()
  for (const pr of merged) {
    const rev = detectRevertTarget(pr.title, pr.body)
    if (rev?.targetPrNumber !== undefined) {
      revertedTargets.set(rev.targetPrNumber, pr.number)
      continue
    }
    const fix = detectFixForwardTarget(pr.title, pr.body)
    if (fix?.targetPrNumber !== undefined)
      fixForwardTargets.set(fix.targetPrNumber, pr.number)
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

  const rawComments = await ctx.gh.json<unknown>([
    'api',
    `${repoPath}/issues/comments?since=${encodeURIComponent(cutoffIso)}&per_page=100`,
  ])
  const dismissals = extractEvalDismissedSignals(rawComments)

  const breaker = evaluateOutcomeCircuitBreaker(records)
  const funnel = computeDxFunnelMetrics(records)

  const needsAttention = breaker._tag !== 'Ok' || escapes.length > 0 || dismissals.length >= minDismissals
  if (!needsAttention) {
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
      'Never recommend weakening protected paths or loosening safety floors without replay evidence.',
      `Update the single tracking issue via \`upsert_issue\` with the exact marker \`<!-- pulld:state-data:${FINGERPRINT_MARKER_KEY}:${fingerprint} -->\` at the top, followed by: (1) the outer-loop health summary, (2) root causes for each escape or dismissal pattern, and (3) exact proposed \`.pulld.yaml\` or \`REVIEW.md\` rules verified against \`pulld eval run\`.`,
    ].join(' '),
    context: {
      windowDays,
      minDismissals,
      fingerprint,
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
    ...(allowedTools.length > 0 ? { allowedTools } : {}),
    allowedOutputs: ['upsert_issue', 'comment'],
    priority: 5,
  }
}
