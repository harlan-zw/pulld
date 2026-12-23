import type { OutcomeRecord } from 'pulldemon'
import type { AutomationContext, AutomationScriptReturn, RunAutomationScriptOptions, RunBuiltinAutomationOptions } from 'pulldemon/automation'
import type { BuiltinAutomationModule } from 'pulldemon/automations'
import type { PulldDaemonOptions } from 'pulldemon/daemon'
import type { ClaudeAuthenticationOptions } from 'pulldemon/drivers'
import type { GitHubClient } from 'pulldemon/github'
import type { EaseTier, IssueScore, PresetBucket, PullRequestAssessment, PullRequestVerdict, ReviewPolicy, ScopeFit, VisionFit, WorthTier } from 'pulldemon/presets'
import type { PulldPlugin } from 'pulldemon/profile'
import type { JobSpec } from 'pulldemon/protocol'
import type { SafePublisherOptions } from 'pulldemon/publisher'
import type { PulldToolRegistry } from 'pulldemon/tools'
import { collectGitHubOutcomeRecords, computeDxFunnelMetrics, DEFAULT_CIRCUIT_BREAKER_POLICY, definePulldPlugin, evaluateOutcomeCircuitBreaker, loadEffectiveRepoPulldConfig, ok } from 'pulldemon'
import { loadRepoToolModule, runAutomationModule, runAutomationScript, runBuiltinAutomationModule } from 'pulldemon/automation'
import { BUILTIN_AUTOMATION_ROUTINES, resolveBuiltinAutomation } from 'pulldemon/automations'
import { startPulldDaemon } from 'pulldemon/daemon'
import { checkClaudeAuthentication, createDefaultDrivers } from 'pulldemon/drivers'
import { createGitHubClient, createGitHubRestHelper } from 'pulldemon/github'
import { assessPullRequest, BUILTIN_REVIEW_POLICIES, evaluateIssueScore, evaluateMergeRiskFloor, isPresetBucket, parseReviewPolicyYaml, sanitizeConfidence, sanitizeValue, selectEffectiveModelTier } from 'pulldemon/presets'
import { parseJobSpec } from 'pulldemon/protocol'
import { createSafeOutputsPublisher } from 'pulldemon/publisher'
import { createBuiltinReadTools, createPulldToolRegistry, definePulldTool } from 'pulldemon/tools'

const plugin: PulldPlugin = definePulldPlugin({
  name: 'public-type-consumer',
  identity: {
    actorLogin: 'consumer[bot]',
    gitName: 'consumer[bot]',
    gitEmail: 'consumer[bot]@users.noreply.github.com',
  },
  authorizeJob: () => ok(undefined),
})

// @ts-expect-error Plugin names require strings.
const invalidPlugin: PulldPlugin = definePulldPlugin({ name: 123 })

export function daemon(options: Omit<PulldDaemonOptions, 'drivers' | 'plugin'>) {
  return startPulldDaemon({
    ...options,
    drivers: createDefaultDrivers(),
    plugin,
  })
}

export function publisher(options: SafePublisherOptions) {
  return createSafeOutputsPublisher(options)
}

export function parseJob(raw: unknown) {
  return parseJobSpec(raw)
}

export function github(auth: GitHubClient['auth']) {
  return createGitHubClient({ auth })
}

export function claudeAuthentication(config: ClaudeAuthenticationOptions) {
  return checkClaudeAuthentication(config)
}

export function inspectJob(job: JobSpec) {
  return ok(job.id)
}

export function evaluatePreset(yamlText: string): ReviewPolicy | null {
  const parsed = parseReviewPolicyYaml(yamlText)
  if (parsed._tag === 'Err')
    return null
  const policy: ReviewPolicy = parsed.value
  const floor = evaluateMergeRiskFloor([], policy.mergeRisk)
  void assessPullRequest({ worth: 3, floor, ciStatus: 'passing', policy })
  void selectEffectiveModelTier(policy, {
    ease: floor.easeFloor,
    worth: 3,
    hasProtectedPaths: floor.hasProtectedPaths,
    hasSensitivePaths: floor.hasSensitivePaths,
    isTrivial: floor.isProseOnly,
  })
  return policy
}

export function createTools(): PulldToolRegistry {
  const custom = definePulldTool<{ tag: string }>({
    name: 'custom-read',
    description: 'Read custom metadata.',
    access: 'read',
    parseInput: raw => ok({ tag: typeof raw.tag === 'string' ? raw.tag : 'latest' }),
    run: async input => ok(input.tag),
  })
  return createPulldToolRegistry([...createBuiltinReadTools(), custom])
}

export function runAutomation(options: RunAutomationScriptOptions) {
  return runAutomationScript(options)
}

export function runAutomationMod(options: RunAutomationScriptOptions) {
  return runAutomationModule(options)
}

export function runBuiltinAutomation(options: RunBuiltinAutomationOptions) {
  return runBuiltinAutomationModule(options)
}

export function getBuiltinRoutine(name: string): BuiltinAutomationModule | undefined {
  return BUILTIN_AUTOMATION_ROUTINES.length > 0 ? resolveBuiltinAutomation(name) : undefined
}

export function loadToolsModule(workspaceDir: string, scriptPath: string) {
  return loadRepoToolModule({ workspaceDir, scriptPath })
}

export function checkAutomationHandler(ctx: AutomationContext): AutomationScriptReturn {
  return ctx.stateIssue ? null : { prompt: 'Inspect repository.' }
}

// A published dashboard imports the names below. Removing one breaks it on its next update.
export interface DashboardTypes {
  ease: EaseTier
  worth: WorthTier
  preset: PresetBucket
  verdict: PullRequestVerdict
  scopeFit: ScopeFit
  visionFit: VisionFit
  score: Pick<IssueScore, 'value' | 'worth' | 'ease' | 'confidence' | 'visionFit' | 'reason' | 'shortLabel' | 'face'>
  assessment: Pick<PullRequestAssessment, 'value' | 'worth' | 'ease' | 'confidence' | 'visionFit' | 'reason' | 'verdict' | 'scopeFit'>
}

export function scoreIssue(confidence: number): DashboardTypes['score'] {
  return evaluateIssueScore({
    kind: 'bug',
    worth: 4,
    confidence: sanitizeConfidence(confidence),
    ease: 4,
    hasSufficientContext: true,
  })
}

export function dashboardPolicy(preset: string, value: number) {
  return { policy: isPresetBucket(preset) ? BUILTIN_REVIEW_POLICIES[preset] : null, value: sanitizeValue(value) }
}

export async function collectOutcomes(repo: string, token: string): Promise<OutcomeRecord[]> {
  const collected = await collectGitHubOutcomeRecords({ repo, github: createGitHubRestHelper({ repository: repo, token }) })
  return collected._tag === 'Ok' ? collected.value.records : []
}

export function summarizeOutcomes(records: readonly OutcomeRecord[]) {
  return {
    metrics: computeDxFunnelMetrics(records),
    breaker: evaluateOutcomeCircuitBreaker(records),
    minimum: DEFAULT_CIRCUIT_BREAKER_POLICY.minRevertsToTrip,
  }
}

/** The offline review of a pull request reads its policy this way. */
export async function readBasePolicy(repoDir: string, paths: readonly string[], commitSha: string) {
  const config = await loadEffectiveRepoPulldConfig(repoDir, undefined, paths, { commitSha })
  return config._tag === 'Ok' ? { policy: config.value.policy, protectedPaths: config.value.protectedPaths } : null
}

void invalidPlugin
