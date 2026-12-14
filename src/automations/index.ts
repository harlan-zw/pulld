import type { AutomationHandler } from '../automation.ts'
import type { ToolArgSpec } from '../protocol.ts'
import * as d1QueryReviewMod from './d1-query-review.ts'
import * as dailyCheckinMod from './daily-checkin.ts'
import * as evalReviewMod from './eval-review.ts'
import * as perfReviewMod from './perf-review.ts'
import * as securityAuditMod from './security-audit.ts'
import * as sentryMod from './sentry.ts'
import * as seoReviewMod from './seo-review.ts'
import * as vitalsReviewMod from './vitals-review.ts'

export const BUILTIN_AUTOMATION_ROUTINES = [
  'perf-review',
  'seo-review',
  'vitals-review',
  'd1-query-review',
  'sentry',
  'security-audit',
  'eval-review',
  'daily-checkin',
] as const

export type BuiltinAutomationRoutineName = (typeof BUILTIN_AUTOMATION_ROUTINES)[number]

export interface BuiltinAutomationToolDefinition {
  readonly description: string
  readonly access?: 'read'
  readonly args?: Readonly<Record<string, ToolArgSpec>>
  readonly secrets?: readonly string[]
  readonly timeoutMs?: number
  readonly requiresWorkspaceLock?: boolean
  readonly run: (input: any, ctx: any) => unknown | Promise<unknown>
}

export interface BuiltinAutomationModule {
  readonly name: BuiltinAutomationRoutineName
  readonly secrets: readonly string[]
  readonly tools?: Readonly<Record<string, BuiltinAutomationToolDefinition>>
  readonly default: AutomationHandler
}

export const perfReviewAutomation: BuiltinAutomationModule = {
  name: 'perf-review',
  secrets: perfReviewMod.secrets,
  default: perfReviewMod.default,
}

export const seoReviewAutomation: BuiltinAutomationModule = {
  name: 'seo-review',
  secrets: seoReviewMod.secrets,
  tools: seoReviewMod.tools,
  default: seoReviewMod.default,
}

export const vitalsReviewAutomation: BuiltinAutomationModule = {
  name: 'vitals-review',
  secrets: vitalsReviewMod.secrets,
  tools: vitalsReviewMod.tools,
  default: vitalsReviewMod.default,
}

export const d1QueryReviewAutomation: BuiltinAutomationModule = {
  name: 'd1-query-review',
  secrets: d1QueryReviewMod.secrets,
  tools: d1QueryReviewMod.tools,
  default: d1QueryReviewMod.default,
}

export const sentryAutomation: BuiltinAutomationModule = {
  name: 'sentry',
  secrets: sentryMod.secrets,
  tools: sentryMod.tools,
  default: sentryMod.default,
}

export const securityAuditAutomation: BuiltinAutomationModule = {
  name: 'security-audit',
  secrets: securityAuditMod.secrets,
  tools: securityAuditMod.tools,
  default: securityAuditMod.default,
}

export const dailyCheckinAutomation: BuiltinAutomationModule = {
  name: 'daily-checkin',
  secrets: dailyCheckinMod.secrets,
  default: dailyCheckinMod.default,
}

export const evalReviewAutomation: BuiltinAutomationModule = {
  name: 'eval-review',
  secrets: evalReviewMod.secrets,
  default: evalReviewMod.default,
}

export const BUILTIN_AUTOMATIONS: Readonly<Record<BuiltinAutomationRoutineName, BuiltinAutomationModule>> = {
  'perf-review': perfReviewAutomation,
  'seo-review': seoReviewAutomation,
  'vitals-review': vitalsReviewAutomation,
  'd1-query-review': d1QueryReviewAutomation,
  'sentry': sentryAutomation,
  'security-audit': securityAuditAutomation,
  'eval-review': evalReviewAutomation,
  'daily-checkin': dailyCheckinAutomation,
}

export function isBuiltinAutomationRoutine(routine: string): routine is BuiltinAutomationRoutineName {
  const normalized = routine.trim().toLowerCase()
  return Object.hasOwn(BUILTIN_AUTOMATIONS, normalized)
}

export function resolveBuiltinAutomation(routine: string): BuiltinAutomationModule | undefined {
  const normalized = routine.trim().toLowerCase()
  if (!Object.hasOwn(BUILTIN_AUTOMATIONS, normalized))
    return undefined
  return BUILTIN_AUTOMATIONS[normalized as BuiltinAutomationRoutineName]
}

export {
  d1QueryReviewMod as d1QueryReview,
  dailyCheckinMod as dailyCheckin,
  evalReviewMod as evalReview,
  perfReviewMod as perfReview,
  securityAuditMod as securityAudit,
  sentryMod as sentry,
  seoReviewMod as seoReview,
  vitalsReviewMod as vitalsReview,
}
