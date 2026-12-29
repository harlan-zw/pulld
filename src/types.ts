import type { PublishedOutput } from './publisher/types.ts'

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
export interface JsonObject { [key: string]: JsonValue }

/** Anchored 0..5 Worth bucket (Reach + User Utility + Vision Fit). */
export type WorthTier = 0 | 1 | 2 | 3 | 4 | 5

/** Continuous 0..100 sub-signals behind calibrated PR value scoring. */
export interface ReviewValueSignals {
  impact: number
  craft: number
  proof: number
}

/** Project vision alignment for a pull request or issue. */
export type VisionFit = 'Aligned' | 'Reconsider' | 'Misaligned'

/** Scope alignment between a pull request diff and its linked issue or goal. */
export type ScopeFit = 'Focused' | 'BatchedFollowUp' | 'ScopeCreep' | 'WrongPremise'

/** Finding severity inside a single pull request review. */
export type ReviewFindingSeverity = 'critical' | 'high' | 'medium' | 'low'

/** Blast-radius and recovery-cost risk bucket for the 4-axis review classifier. */
export type RiskLevel = 'low' | 'medium' | 'high'

/** Architectural invariant assessment for the 4-axis review classifier. */
export type ArchitectureStatus = 'preserved' | 'concern' | 'violated'

/** Verified emergency trigger for break-glass handling. */
export type BreakGlassTrigger = 'revert' | 'incident_label'

/** Structured 4-axis review classification attached to `post_review`. */
export interface FourAxisClassification {
  risk: {
    level: RiskLevel
    reason: string
  }
  architecture: {
    status: ArchitectureStatus
    reason: string
  }
  decisions: {
    needsHuman: boolean
    hasUnverifiedAssumptions?: boolean
    question?: string
  }
  breakGlass?: {
    active: boolean
    trigger?: BreakGlassTrigger
    reason?: string
  }
}

export type ReviewClassification = FourAxisClassification

export interface Usage {
  inputTokens: number
  outputTokens: number
  cachedInputTokens?: number
  costUsd: number | null
}

export interface TaskFailure {
  _tag: 'Configuration' | 'Authorization' | 'Transient' | 'Capacity' | 'ContentPolicy' | 'Permanent'
  message: string
  retryAt?: string
  /** The provider itself reported the limit in its own error data. Words in a log prove nothing. */
  limitConfirmed?: true
  /** The review used its whole time. A new try on the same change can use as much again. */
  outOfTime?: true
  usage?: Usage
  unsafeState?: boolean
  /** The review that GitHub did not take in full. `output` is set when our comment is out. */
  review?: { body: string, output?: PublishedOutput }
}

export type Result<T, E = TaskFailure> = { _tag: 'Ok', value: T } | { _tag: 'Err', error: E }

export interface RepositoryRef {
  id: number
  fullName: string
  installationId: number
}

export interface Actor {
  id: number
  login: string
  kind: 'User' | 'Bot'
}

export const ok = <T>(value: T): Result<T, never> => ({ _tag: 'Ok', value })
export const err = <E = TaskFailure>(error: E): Result<never, E> => ({ _tag: 'Err', error })

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function isJsonValue(value: unknown, depth = 0): value is JsonValue {
  if (depth > 32)
    return false
  if (value === null || typeof value === 'boolean' || typeof value === 'string')
    return true
  if (typeof value === 'number')
    return Number.isFinite(value)
  if (Array.isArray(value))
    return value.every(item => isJsonValue(item, depth + 1))
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null)
      return false
    return Object.entries(value).every(([key, item]) => key !== '__proto__' && isJsonValue(item, depth + 1))
  }
  return false
}
