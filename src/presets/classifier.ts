import type { ArchitectureStatus, BreakGlassTrigger, FourAxisClassification, Result, RiskLevel, TaskFailure } from '../types.ts'
import type { MergeRisk, MergeRiskFloorResult, MergeRiskPolicy } from './merge-risk.ts'
import type { ScoringFindingInput } from './scoring.ts'
import { err, isPlainObject, ok } from '../types.ts'
import { hasAdvisoryFindingRisk, isBlockingFinding } from './scoring.ts'

export type { ArchitectureStatus, BreakGlassTrigger, FourAxisClassification, RiskLevel }

export type ClassifierMode = 'observe' | 'enforce'

export type ProductType = 'cli' | 'web' | 'api' | 'library' | 'worker' | 'monorepo' | 'docs' | 'service'

export interface SystemRiskProfile {
  /** Product category describing blast radius and rollback profile. */
  productType?: ProductType
  /** Short plain-English description of what this codebase or folder ships. */
  description?: string
  /** High-cost failure modes where a missed bug is expensive to recover from. */
  highCostFailureModes?: string[]
  /** Architectural invariants that changes must preserve. */
  invariants?: string[]
}

export interface ClassifierPolicyInput {
  floor: MergeRiskFloorResult
  classification?: FourAxisClassification
  mode: ClassifierMode
  isRevert?: boolean
  labels?: readonly string[]
  breakGlassLabels?: readonly string[]
  hasMergeConflicts?: boolean
  hasBinaryFiles?: boolean
  /** True when binary file status could not be verified from GitHub patches or git numstat. */
  binaryStatusUnknown?: boolean
  /** Findings from review; any blocking or advisory finding prevents Reviewable -> Contained relaxation. */
  findings?: ReadonlyArray<Pick<ScoringFindingInput, 'severity' | 'confidence'>>
  /** When explicitly false in enforce mode, prevents relaxing Reviewable -> Contained without structured findings. */
  hasExplicitFindings?: boolean
  /** Explicit blocking finding count; prevents Reviewable -> Contained relaxation when > 0. */
  blockingCount?: number
  /** Active max changed files limit used for the 2x hard relaxation ceiling. */
  maximumChangedFiles?: number
  /** Active max changed lines limit used for the 2x hard relaxation ceiling. */
  maximumChangedLines?: number
  /** Optional merge risk policy providing maximumChangedFiles and maximumChangedLines for the 2x hard ceiling. */
  mergeRiskPolicy?: Pick<MergeRiskPolicy, 'maximumChangedFiles' | 'maximumChangedLines'>
}

export interface ClassifierPolicyDecision {
  /** Mode evaluated (`observe` logs shadow results without changing the active gate). */
  mode: ClassifierMode
  /** Effective merge risk enforced by the gate. */
  effectiveRisk: MergeRisk
  /** Merge risk that the 4-axis classifier would produce when enforced. */
  shadowRisk: MergeRisk
  /** True when `shadowRisk._tag` differs from `floor.risk._tag`. */
  wouldChangeGate: boolean
  /** True when Break glass is active for a verified revert or incident label (never bypasses immutable protected paths). */
  breakGlassActive: boolean
  breakGlassTrigger?: 'revert' | 'incident_label'
  /** True when non-essential gates (such as `requireTestChange` or `prConformance`) may relax under Break glass. */
  relaxNonEssentialGates: boolean
  reasons: string[]
}

export const DEFAULT_BREAK_GLASS_LABELS: readonly string[] = ['incident', 'break-glass']

const VALID_PRODUCT_TYPES = new Set<ProductType>([
  'cli',
  'web',
  'api',
  'library',
  'worker',
  'monorepo',
  'docs',
  'service',
])

const VALID_CLASSIFIER_MODES = new Set<ClassifierMode>(['observe', 'enforce'])
const MAX_PROFILE_DESCRIPTION_CHARS = 2048
const MAX_PROFILE_ITEMS = 32
const MAX_PROFILE_ITEM_CHARS = 280

function configError(message: string): TaskFailure {
  return { _tag: 'Configuration', message }
}

function parseProfileStringList(raw: unknown, field: string): Result<string[], TaskFailure> {
  if (!Array.isArray(raw) || raw.length > MAX_PROFILE_ITEMS)
    return err(configError(`${field} must be an array of at most ${MAX_PROFILE_ITEMS} strings.`))
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0 || item.length > MAX_PROFILE_ITEM_CHARS)
      return err(configError(`${field} entries must be non-empty strings up to ${MAX_PROFILE_ITEM_CHARS} chars.`))
    const trimmed = item.trim()
    if (!out.includes(trimmed))
      out.push(trimmed)
  }
  return ok(out)
}

export function parseClassifierMode(raw: unknown, field = 'classifierMode'): Result<ClassifierMode, TaskFailure> {
  if (typeof raw !== 'string' || !VALID_CLASSIFIER_MODES.has(raw.trim() as ClassifierMode))
    return err(configError(`${field} must be "observe" or "enforce".`))
  return ok(raw.trim() as ClassifierMode)
}

export function parseSystemRiskProfile(raw: unknown, field = 'systemProfile'): Result<SystemRiskProfile, TaskFailure> {
  if (!isPlainObject(raw))
    return err(configError(`${field} must be an object.`))

  const allowedKeys = new Set(['productType', 'description', 'highCostFailureModes', 'invariants'])
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key))
      return err(configError(`Unknown ${field} option: "${key}".`))
  }

  const profile: SystemRiskProfile = {}
  if (raw.productType !== undefined) {
    if (typeof raw.productType !== 'string' || !VALID_PRODUCT_TYPES.has(raw.productType.trim() as ProductType))
      return err(configError(`${field}.productType must be one of: ${[...VALID_PRODUCT_TYPES].join(', ')}.`))
    profile.productType = raw.productType.trim() as ProductType
  }
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string' || raw.description.trim().length === 0 || raw.description.length > MAX_PROFILE_DESCRIPTION_CHARS)
      return err(configError(`${field}.description must be a non-empty string up to ${MAX_PROFILE_DESCRIPTION_CHARS} chars.`))
    profile.description = raw.description.trim()
  }
  if (raw.highCostFailureModes !== undefined) {
    const parsed = parseProfileStringList(raw.highCostFailureModes, `${field}.highCostFailureModes`)
    if (parsed._tag === 'Err')
      return parsed
    profile.highCostFailureModes = parsed.value
  }
  if (raw.invariants !== undefined) {
    const parsed = parseProfileStringList(raw.invariants, `${field}.invariants`)
    if (parsed._tag === 'Err')
      return parsed
    profile.invariants = parsed.value
  }
  return ok(profile)
}

export function mergeSystemRiskProfiles(
  base: SystemRiskProfile | undefined,
  override: SystemRiskProfile | undefined,
): SystemRiskProfile | undefined {
  if (!base && !override)
    return undefined
  if (!base)
    return { ...override }
  if (!override)
    return { ...base }
  const highCostFailureModes = [...new Set([
    ...(base.highCostFailureModes ?? []),
    ...(override.highCostFailureModes ?? []),
  ])]
  const invariants = [...new Set([
    ...(base.invariants ?? []),
    ...(override.invariants ?? []),
  ])]
  return {
    ...(override.productType ?? base.productType ? { productType: override.productType ?? base.productType } : {}),
    ...(override.description ?? base.description ? { description: override.description ?? base.description } : {}),
    ...(highCostFailureModes.length > 0 ? { highCostFailureModes } : {}),
    ...(invariants.length > 0 ? { invariants } : {}),
  }
}

function hasBreakGlassLabel(labels: readonly string[] | undefined, breakGlassLabels: readonly string[]): boolean {
  if (!labels || labels.length === 0)
    return false
  const allowed = new Set(breakGlassLabels.map(label => label.trim().toLowerCase()).filter(Boolean))
  return labels.some(label => allowed.has(label.trim().toLowerCase()))
}

const MERGE_RISK_RANK: Record<MergeRisk['_tag'], number> = {
  Contained: 0,
  Reviewable: 1,
  Sensitive: 2,
}

/**
 * Evaluates the 4-axis classifier (`risk`, `architecture`, `decisions`, `breakGlass`)
 * alongside the deterministic floor.
 *
 * Hard security invariants (`hasProtectedPaths`, `hasSensitivePaths`, merge conflicts, binary diffs)
 * are monotonically pinned at `Sensitive` and never relaxed in any mode, including `enforce` and `breakGlass`.
 */
export function evaluateClassifierPolicy(input: ClassifierPolicyInput): ClassifierPolicyDecision {
  const reasons: string[] = []
  const breakGlassLabels = input.breakGlassLabels ?? DEFAULT_BREAK_GLASS_LABELS
  const labelTriggered = hasBreakGlassLabel(input.labels, breakGlassLabels)
  const breakGlassTrigger: 'revert' | 'incident_label' | undefined = input.isRevert
    ? 'revert'
    : labelTriggered
      ? 'incident_label'
      : undefined
  const breakGlassActive = breakGlassTrigger !== undefined && !input.floor.hasProtectedPaths

  if (breakGlassTrigger !== undefined && input.floor.hasProtectedPaths)
    reasons.push('Break glass requested, but immutable protected paths always require human review.')
  else if (breakGlassActive)
    reasons.push(`Break glass active (${breakGlassTrigger === 'revert' ? 'verified revert' : 'incident label'}): non-essential gates relaxed; CI and post-merge smoke remain required.`)

  const findingsBlockingCount = input.findings ? input.findings.filter(isBlockingFinding).length : 0
  const effectiveBlockingCount = Math.max(input.blockingCount ?? 0, findingsBlockingCount)
  const advisoryRisk = input.findings ? hasAdvisoryFindingRisk(input.findings) : false

  const maxFiles = input.maximumChangedFiles ?? input.mergeRiskPolicy?.maximumChangedFiles
  const maxLines = input.maximumChangedLines ?? input.mergeRiskPolicy?.maximumChangedLines
  const exceedsHardFileCeiling = typeof maxFiles === 'number' && Number.isFinite(maxFiles) && maxFiles > 0 && input.floor.prodFiles > maxFiles * 2
  const exceedsHardLineCeiling = typeof maxLines === 'number' && Number.isFinite(maxLines) && maxLines > 0 && input.floor.prodLines > maxLines * 2

  const hasHardSensitiveMin = input.floor.hasProtectedPaths
    || input.floor.hasSensitivePaths
    || input.floor.risk._tag === 'Sensitive'
    || input.hasMergeConflicts === true
    || input.hasBinaryFiles === true

  const hardSensitiveRisk: MergeRisk | undefined = hasHardSensitiveMin
    ? (input.floor.risk._tag === 'Sensitive'
        ? input.floor.risk
        : {
            _tag: 'Sensitive',
            reason: input.hasMergeConflicts
              ? 'Pull request has merge conflicts.'
              : input.hasBinaryFiles
                ? 'Binary file changes require manual review.'
                : input.floor.reasons[0] ?? (input.floor.hasProtectedPaths
                  ? 'Protected paths require human review.'
                  : 'Sensitive paths require human review.'),
          })
    : undefined

  const hasNonEmptyDiff = input.floor.prodFiles > 0 || input.floor.testFiles > 0 || input.floor.lockFiles > 0
  const hasHardFloorReasons = (input.floor.hardFloorReasons?.length ?? 0) > 0

  let relaxationBlocker: string | undefined
  if (hasHardSensitiveMin)
    relaxationBlocker = hardSensitiveRisk?.reason ?? 'Hard security floor prevents relaxation.'
  else if (!hasNonEmptyDiff)
    relaxationBlocker = 'Pull request changes no inspectable files.'
  else if (input.mode === 'enforce' && input.hasExplicitFindings === false)
    relaxationBlocker = 'Structured post_review findings are required before relaxing merge risk in enforce mode.'
  else if (input.floor.hasLockfiles === true || input.floor.lockFiles > 0)
    relaxationBlocker = 'Lockfile changes cannot be relaxed to Contained by classifier mode.'
  else if (input.binaryStatusUnknown === true)
    relaxationBlocker = 'Binary file status could not be verified for the reviewed commits.'
  else if (effectiveBlockingCount > 0)
    relaxationBlocker = `${effectiveBlockingCount} blocking finding(s) prevent relaxing merge risk to Contained.`
  else if (advisoryRisk)
    relaxationBlocker = 'Advisory finding risk prevents relaxing merge risk to Contained.'
  else if (exceedsHardFileCeiling)
    relaxationBlocker = `Changed production files (${input.floor.prodFiles}) exceed the 2x hard ceiling (${maxFiles! * 2}).`
  else if (exceedsHardLineCeiling)
    relaxationBlocker = `Changed production lines (${input.floor.prodLines}) exceed the 2x hard ceiling (${maxLines! * 2}).`
  else if (hasHardFloorReasons)
    relaxationBlocker = input.floor.hardFloorReasons![0]

  const canRelaxToContained = relaxationBlocker === undefined

  let shadowRisk: MergeRisk = hardSensitiveRisk ?? input.floor.risk

  if (input.floor.hasProtectedPaths || input.hasMergeConflicts || input.hasBinaryFiles) {
    shadowRisk = hardSensitiveRisk!
  }
  else if (input.classification) {
    const c = input.classification
    let candidateRisk: MergeRisk = shadowRisk
    if (c.risk.level === 'high' || c.architecture.status === 'violated') {
      const reason = c.architecture.status === 'violated'
        ? `Architecture invariant violated: ${c.architecture.reason}`
        : `Classifier rated risk high: ${c.risk.reason}`
      candidateRisk = { _tag: 'Sensitive', reason }
      reasons.push(reason)
    }
    else if (c.decisions.needsHuman || c.decisions.hasUnverifiedAssumptions === true) {
      const reason = c.decisions.needsHuman
        ? (c.decisions.question
            ? `Human decision required: ${c.decisions.question}`
            : 'Classifier flagged a design or product decision requiring human input.')
        : 'Classifier flagged unverified assumptions requiring human review.'
      candidateRisk = { _tag: 'Reviewable', reason }
      reasons.push(reason)
    }
    else if (c.risk.level === 'medium' || c.architecture.status === 'concern') {
      const reason = c.architecture.status === 'concern'
        ? `Architecture concern: ${c.architecture.reason}`
        : `Classifier rated risk medium: ${c.risk.reason}`
      candidateRisk = { _tag: 'Reviewable', reason }
      reasons.push(reason)
    }
    else if (c.risk.level === 'low' && c.architecture.status === 'preserved') {
      if (canRelaxToContained) {
        candidateRisk = { _tag: 'Contained' }
        if (input.floor.risk._tag !== 'Contained')
          reasons.push(`Classifier confirmed low risk and preserved invariants (${c.risk.reason}); soft size/path floor would relax to Contained.`)
      }
      else if (input.floor.risk._tag === 'Reviewable' && relaxationBlocker) {
        reasons.push(`Classifier low-risk relaxation blocked: ${relaxationBlocker}`)
      }
    }

    // Enforce monotonicity: never downgrade below Sensitive when hard sensitive floor is active.
    if (hardSensitiveRisk && MERGE_RISK_RANK[candidateRisk._tag] < MERGE_RISK_RANK.Sensitive)
      shadowRisk = hardSensitiveRisk
    else
      shadowRisk = candidateRisk
  }
  else if (breakGlassActive && canRelaxToContained && input.floor.risk._tag === 'Reviewable') {
    shadowRisk = { _tag: 'Contained' }
  }

  const effectiveRisk: MergeRisk = input.mode === 'enforce'
    ? shadowRisk
    : input.floor.risk

  const wouldChangeGate = shadowRisk._tag !== input.floor.risk._tag

  if (input.mode === 'observe' && wouldChangeGate)
    reasons.push(`Classifier observe mode: would change merge risk from ${input.floor.risk._tag} to ${shadowRisk._tag}.`)

  return {
    mode: input.mode,
    effectiveRisk,
    shadowRisk,
    wouldChangeGate,
    breakGlassActive,
    ...(breakGlassTrigger ? { breakGlassTrigger } : {}),
    relaxNonEssentialGates: breakGlassActive,
    reasons,
  }
}

export const BREAK_GLASS_INSTRUCTION = 'Break glass is active: prioritize safety-critical defects and rollback regressions; skip non-essential style or conformance nits.'

/** Builds concise review instructions for the 4-axis classifier grounded in the repository's System Profile. */
export function buildFourAxisClassifierPrompt(
  profile?: SystemRiskProfile,
  options?: { breakGlassActive?: boolean, mode?: ClassifierMode },
): string {
  const lines: string[] = []
  if (profile?.productType || profile?.description) {
    const header = profile.productType ? `System profile (${profile.productType})` : 'System profile'
    lines.push(`${header}: ${profile.description ?? 'Evaluate change against repository blast radius and invariants.'}`)
  }
  if (profile?.highCostFailureModes && profile.highCostFailureModes.length > 0)
    lines.push(`High-cost failure modes: ${profile.highCostFailureModes.join('; ')}.`)
  if (profile?.invariants && profile.invariants.length > 0)
    lines.push(`Architectural invariants to preserve: ${profile.invariants.join('; ')}.`)

  lines.push(
    'Classify this PR in the structured `classification` field on `post_review` (keep `body` empty `""`) across 4 axes: (1) risk (low/medium/high blast radius and recovery cost), (2) architecture (preserved/concern/violated against invariants), (3) decisions (whether a human trade-off or product decision is being made), and (4) breakGlass (incident or revert urgency).',
  )
  if (options?.breakGlassActive)
    lines.push(BREAK_GLASS_INSTRUCTION)
  if (options?.mode === 'observe')
    lines.push('Classifier policy mode is observe (shadow): report classification objectively without forcing extra findings.')
  else if (options?.mode === 'enforce')
    lines.push('Classifier policy mode is enforce: classification directly governs merge risk and auto-merge eligibility; set decisions.hasUnverifiedAssumptions when key assumptions are unverified.')
  return lines.join(' ')
}

/**
 * Extracts a structured 4-axis classification from a Pulld observe-mode review summary.
 * Only invoke when the repository is explicitly configured for classifier observe mode.
 */
export function parseClassifierSummaryFromBody(body: string): FourAxisClassification | undefined {
  const trimmed = body.trim()
  if (!trimmed)
    return undefined
  const hasRiskCue = /\b(?:risk\s+(?:is\s+)?(?:low|medium|high)|(?:low|medium|high)\s+risk)\b/i.test(trimmed)
  const hasAxisCue = /\b(?:architecture|break[\s-]?glass)\b/i.test(trimmed)
  if (!hasRiskCue || !hasAxisCue)
    return undefined

  const level: RiskLevel = /\b(?:risk\s+(?:is\s+)?high|high\s+risk)\b/i.test(trimmed)
    ? 'high'
    : /\b(?:risk\s+(?:is\s+)?medium|medium\s+risk)\b/i.test(trimmed)
      ? 'medium'
      : 'low'

  const archStatus: ArchitectureStatus = /\barchitecture[^.\n]*violat/i.test(trimmed)
    ? 'violated'
    : /\barchitecture[^.\n]*concern/i.test(trimmed)
      ? 'concern'
      : 'preserved'

  const noDecision = /\b(?:no\s+(?:human\s+)?decision|decisions?\s+(?:not\s+required|none))\b/i.test(trimmed)
  const needsHuman = !noDecision && /\b(?:human\s+decision|decision\s+required|product\s+decision|policy\s+decision)\b/i.test(trimmed)

  return {
    risk: { level, reason: `Classifier summary rated risk ${level}.` },
    architecture: { status: archStatus, reason: `Classifier summary rated architecture ${archStatus}.` },
    decisions: { needsHuman },
  }
}

/**
 * Resolves the 4-axis classification for a `post_review` proposal, preferring the
 * structured `classification` field and falling back to legacy prose parsing on `body`.
 */
export function resolveReviewClassification(
  classification: FourAxisClassification | undefined,
  body: string,
): FourAxisClassification | undefined {
  return classification ?? parseClassifierSummaryFromBody(body)
}
