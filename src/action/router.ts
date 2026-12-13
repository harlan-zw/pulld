import type { GitHubRestHelper } from '../github.ts'
import type { ClassifierPolicyDecision } from '../presets/classifier.ts'
import type { EaseTier, MergeRiskFloorResult } from '../presets/merge-risk.ts'
import type { CiEvidenceStatus, PullRequestAssessment } from '../presets/scoring.ts'
import type { AgentBackend, JobTrigger, ReviewFindingProposal, SafeOutputProposal, SafeOutputType, TrustTier } from '../protocol.ts'
import type { RepoPulldConfig } from '../repo-policy.ts'
import type { RepairLineageState, ReviewRiskFlag } from '../review-format.ts'
import type { JsonObject, WorthTier } from '../types.ts'
import { readFile } from 'node:fs/promises'
import { githubId, githubObject } from '../github-auth.ts'
import { evaluateClassifierPolicy } from '../presets/classifier.ts'
import { isLockfilePath, isProsePath, isTestFilePath } from '../presets/merge-risk.ts'
import { assessPullRequest, hasAdvisoryFindingRisk, isBlockingFinding, resolvePullRequestValue, sanitizeConfidence, sortReviewFindings } from '../presets/scoring.ts'
import { isProtectedPath } from '../profile.ts'
import { isTrustedMaintainerAuthor } from '../publisher.ts'
import {
  cleanFindingSummary,
  extractStatusHeadline,
  findingFingerprint,
  formatOverviewMarker,
  formatRepairLineageMarker,
  formatReviewedShaMarker,
  formatReviewFooter,
  hasRepairLineage,
  MAX_REPAIR_LINEAGE_FINGERPRINTS,
} from '../review-format.ts'
import { neutralizeGitHubMarkdown, redactSecrets } from '../scrubber.ts'
import { isJsonValue, isPlainObject } from '../types.ts'

export const ZERO_TOUCH_EVENTS = new Set([
  'pull_request',
  'pull_request_target',
  'pull_request_review_comment',
  'issue_comment',
  'issues',
  'workflow_run',
  'release',
  'check_run',
])

export const DEFAULT_AUTO_MERGE_LABEL = 'harlan-agent-auto-merge'

export type GovernanceCiStatus = 'passed' | 'failed' | 'pending'

export interface HeadCheckRunInput {
  name: string
  status: string
  conclusion: string | null
  appId?: number | null
}

export interface HeadCommitStatusInput {
  context: string
  state: string
}

export interface RequiredCheckSpec {
  context: string
  /** Positive GitHub App / integration ID when required check is pinned to a specific source; omitted means any source. */
  appId?: number
}

/** Required status check contexts on the base branch. `Unknown` means the read failed, so CI can never read passed. */
export type RequiredContextsRead
  = | { _tag: 'Known', contexts: readonly string[], checks?: readonly RequiredCheckSpec[] }
    | { _tag: 'Unknown', reason: string }

export type CheckRunRouteDecision
  = | { _tag: 'Review', checkRunName: string, prNumber?: number, headSha?: string }
    | { _tag: 'Ignore', reason: string }

const PULLD_CHECK_RUN_NAME_PATTERN = /^pulld(?=$|[\s/:_-])/i
const FAILING_CHECK_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale'])
const PASSING_CHECK_CONCLUSIONS = new Set(['success', 'neutral', 'skipped'])

export function isPulldCheckRunName(name: string): boolean {
  const trimmed = name.trim()
  if (!trimmed)
    return false
  return PULLD_CHECK_RUN_NAME_PATTERN.test(trimmed)
}

export function routeCheckRunEvent(eventPayload: JsonObject | undefined): CheckRunRouteDecision {
  const action = typeof eventPayload?.action === 'string' ? eventPayload.action.trim().toLowerCase() : ''
  if (action !== 'rerequested') {
    return {
      _tag: 'Ignore',
      reason: `Ignoring check_run "${action || 'unknown'}" event. Exiting neutrally.`,
    }
  }
  const checkRun = githubObject(eventPayload?.check_run)
  const checkRunName = typeof checkRun?.name === 'string' ? checkRun.name.trim() : ''
  if (!checkRunName || !isPulldCheckRunName(checkRunName)) {
    return {
      _tag: 'Ignore',
      reason: `Ignoring rerequested check_run "${checkRunName || 'unnamed'}" not owned by Pulld. Exiting neutrally.`,
    }
  }

  let prNumber: number | undefined
  if (Array.isArray(checkRun?.pull_requests)) {
    for (const rawPr of checkRun.pull_requests) {
      const prObj = githubObject(rawPr)
      if (githubId(prObj?.number)) {
        prNumber = prObj.number
        break
      }
    }
  }
  const headSha = typeof checkRun?.head_sha === 'string' && checkRun.head_sha.trim().length > 0
    ? checkRun.head_sha.trim()
    : undefined

  return {
    _tag: 'Review',
    checkRunName,
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(headSha ? { headSha } : {}),
  }
}

const PULLD_OWNED_CI_CONTEXTS = new Set([
  'pulld',
  'pulld / review',
  'pulld / repair',
  'pulld / verify',
  'review / pulld',
])

function isPulldOwnedCiContext(name: string): boolean {
  return PULLD_OWNED_CI_CONTEXTS.has(name.trim().toLowerCase())
}

/** Required contexts that GitHub enforces on the base branch, without unpinned Pulld self-checks. */
export function enforcedRequiredContexts(read: RequiredContextsRead): string[] {
  return [...new Set(enforcedRequiredChecks(read).map(check => check.context))]
}

/** Required check specs that GitHub enforces on the base branch, preserving source app pinning when known. */
export function enforcedRequiredChecks(read: RequiredContextsRead, excludePulld = true): RequiredCheckSpec[] {
  if (read._tag === 'Unknown')
    return []
  const raw: readonly RequiredCheckSpec[] = read.checks
    ?? read.contexts.map(context => ({ context }))
  const seen = new Set<string>()
  const out: RequiredCheckSpec[] = []
  for (const item of raw) {
    const context = item.context.trim()
    if (context.length === 0)
      continue
    const appId = typeof item.appId === 'number' && Number.isInteger(item.appId) && item.appId > 0
      ? item.appId
      : undefined
    // Exclude only exact Pulld self-checks; never drop similar names like `pulld-integration`.
    if (excludePulld && isPulldOwnedCiContext(context))
      continue
    const key = `${context}\0${appId ?? ''}`
    if (seen.has(key))
      continue
    seen.add(key)
    out.push(appId !== undefined ? { context, appId } : { context })
  }
  return out
}

function checkRunMatchesSpec(run: { name: string, appId?: number | null }, spec: RequiredCheckSpec): boolean {
  if (run.name.trim() !== spec.context)
    return false
  if (spec.appId === undefined)
    return true
  return typeof run.appId === 'number' && run.appId === spec.appId
}

function commitStatusMatchesSpec(status: { context: string }, spec: RequiredCheckSpec): boolean {
  // Commit status API entries do not carry a GitHub App integration ID, so they cannot satisfy app-pinned checks.
  return spec.appId === undefined && status.context.trim() === spec.context
}

export interface HeadCiAssessment {
  status: GovernanceCiStatus
  /** True only when CI is pending, GitHub enforces required contexts, and every unresolved check is required. */
  pendingBlockedByGitHub: boolean
}

export function computeHeadCiAssessment(input: {
  checkRuns: readonly HeadCheckRunInput[]
  commitStatuses?: readonly HeadCommitStatusInput[]
  requiredContexts: RequiredContextsRead
  /** Label reads identify their own check runs by ID and must retain every required context. */
  excludePulld?: boolean
}): HeadCiAssessment {
  const excludePulld = input.excludePulld ?? true
  const enforcedChecks = enforcedRequiredChecks(input.requiredContexts, excludePulld)
  const include = (name: string) => name.trim().length > 0 && !(excludePulld && isPulldOwnedCiContext(name))
  const externalCheckRuns = input.checkRuns.filter(run => include(run.name))
  const externalStatuses = (input.commitStatuses ?? []).filter(status => include(status.context))
  const passingRuns: Array<{ name: string, appId?: number | null }> = []
  const unresolvedRuns: Array<{ name: string, appId?: number | null }> = []
  const passingStatuses: Array<{ context: string }> = []
  const unresolvedStatuses: Array<{ context: string }> = []

  let hasPending = input.requiredContexts._tag === 'Unknown'
  if (externalCheckRuns.length === 0 && externalStatuses.length === 0)
    hasPending = true

  for (const run of externalCheckRuns) {
    const status = run.status.trim().toLowerCase()
    const conclusion = run.conclusion?.trim().toLowerCase() ?? ''
    if (status === 'completed') {
      if (FAILING_CHECK_CONCLUSIONS.has(conclusion))
        return { status: 'failed', pendingBlockedByGitHub: false }
      if (PASSING_CHECK_CONCLUSIONS.has(conclusion)) {
        passingRuns.push(run)
      }
      else {
        hasPending = true
        unresolvedRuns.push(run)
      }
    }
    else {
      hasPending = true
      unresolvedRuns.push(run)
    }
  }

  for (const status of externalStatuses) {
    const state = status.state.trim().toLowerCase()
    if (state === 'failure' || state === 'error')
      return { status: 'failed', pendingBlockedByGitHub: false }
    if (state === 'success') {
      passingStatuses.push(status)
    }
    else {
      hasPending = true
      unresolvedStatuses.push(status)
    }
  }

  const isRequiredCheckPassing = (spec: RequiredCheckSpec): boolean => {
    const hasPassing = passingRuns.some(run => checkRunMatchesSpec(run, spec))
      || passingStatuses.some(status => commitStatusMatchesSpec(status, spec))
    if (!hasPassing)
      return false
    const hasUnresolved = unresolvedRuns.some(run => checkRunMatchesSpec(run, spec))
      || unresolvedStatuses.some(status => commitStatusMatchesSpec(status, spec))
    return !hasUnresolved
  }

  const hasUnresolvedRequired = enforcedChecks.some(spec => !isRequiredCheckPassing(spec))
  if (hasUnresolvedRequired)
    hasPending = true

  if (!hasPending)
    return { status: 'passed', pendingBlockedByGitHub: false }

  const hasUnresolvedNonRequired
    = unresolvedRuns.some(run => !enforcedChecks.some(spec => checkRunMatchesSpec(run, spec)))
      || unresolvedStatuses.some(status => !enforcedChecks.some(spec => commitStatusMatchesSpec(status, spec)))

  return {
    status: 'pending',
    pendingBlockedByGitHub: input.requiredContexts._tag === 'Known'
      && enforcedChecks.length > 0
      && hasUnresolvedRequired
      && !hasUnresolvedNonRequired,
  }
}

export function computeHeadCiStatus(input: {
  checkRuns: readonly HeadCheckRunInput[]
  commitStatuses?: readonly HeadCommitStatusInput[]
  requiredContexts: RequiredContextsRead
}): GovernanceCiStatus {
  return computeHeadCiAssessment(input).status
}

export function extractLabelNames(rawLabels: unknown): string[] {
  if (!Array.isArray(rawLabels))
    return []
  const labels: string[] = []
  for (const rawLabel of rawLabels) {
    if (typeof rawLabel === 'string') {
      const trimmed = rawLabel.trim()
      if (trimmed.length > 0 && !labels.includes(trimmed))
        labels.push(trimmed)
    }
    else {
      const labelObj = githubObject(rawLabel)
      if (typeof labelObj?.name === 'string') {
        const trimmed = labelObj.name.trim()
        if (trimmed.length > 0 && !labels.includes(trimmed))
          labels.push(trimmed)
      }
    }
  }
  return labels
}

export function hasAutoMergeOptInLabel(
  prLabels: readonly string[] | undefined,
  autoMergeLabel: string = DEFAULT_AUTO_MERGE_LABEL,
): boolean {
  if (!prLabels || prLabels.length === 0)
    return false
  const target = autoMergeLabel.trim().toLowerCase()
  if (!target)
    return false
  return prLabels.some(label => label.trim().toLowerCase() === target)
}

const PREVIOUS_HEADLINE_SUB_REGEX = /<sub>Previous:[\t ]*([^\t <\r\n][^<\r\n]*)<\/sub>/i
const PULLD_STATE_MARKER_PATTERN = /<!--\s*pulld:state:[^>]+-->/i

export function extractEffectivePreviousHeadline(overviewBody: string): string | undefined {
  const headline = extractStatusHeadline(overviewBody)
  if (!headline)
    return undefined
  if (/^(?:Reviewing|Waiting|Skipped|Error)\b/i.test(headline)) {
    const prevMatch = PREVIOUS_HEADLINE_SUB_REGEX.exec(overviewBody)
    return prevMatch?.[1]?.trim() || undefined
  }
  return headline
}

export function renderWorkingStatusComment(input: {
  prNumber: number
  statusText: string
  lastReviewedSha?: string
  repairLineage?: RepairLineageState
  previousHeadline?: string
  runUrl?: string
  policyUrl?: string
  disclosure?: string
}): string {
  const lines: string[] = [
    formatOverviewMarker(input.prNumber),
    ...(input.lastReviewedSha ? [formatReviewedShaMarker(input.lastReviewedSha)] : []),
    ...(hasRepairLineage(input.repairLineage) ? [formatRepairLineageMarker(input.repairLineage!)] : []),
    input.statusText,
  ]
  if (input.previousHeadline)
    lines.push('', `<sub>Previous: ${input.previousHeadline}</sub>`)
  lines.push(
    '',
    formatReviewFooter({
      ...(input.runUrl ? { runUrl: input.runUrl } : {}),
      ...(input.policyUrl ? { policyUrl: input.policyUrl } : {}),
      ...(input.disclosure ? { disclosure: input.disclosure } : {}),
      includeMergeNote: false,
    }),
  )
  return lines.join('\n')
}

export function renderDeterministicCommandReply(
  commandTag: 'Help' | 'Status' | 'Configuration',
  details: {
    repoConfig: RepoPulldConfig
    agent: AgentBackend
    model?: string
    verifyCommand?: string
    inlineFollowUps: boolean
    allowPushToPrBranch: boolean
    autoRepair?: boolean
    protectedPaths?: readonly string[]
    runUrl?: string
    policyUrl?: string
    disclosure?: string
  },
): string {
  const footer = formatReviewFooter({
    disclosure: details.disclosure ?? 'pulld command response',
    ...(details.runUrl ? { runUrl: details.runUrl } : {}),
    ...(details.policyUrl ? { policyUrl: details.policyUrl } : {}),
    includeMergeNote: false,
  })

  if (commandTag === 'Help') {
    return [
      '⚪ **Pulld commands**',
      '',
      '- `@pulld review`: run an incremental pull request review',
      '- `@pulld review full`: run a full pull request diff review',
      '- `@pulld repair <finding>`: propose a verified fix patch',
      '- `@pulld status`: show active repository settings',
      '- `@pulld configuration`: show loaded `.pulld.yaml` policy',
      '- `@pulld help`: list available commands',
      '',
      footer,
    ].join('\n')
  }

  const lines: string[] = [
    commandTag === 'Status' ? '🟢 **Pulld status**' : '⚪ **Pulld configuration**',
    '',
    `- Policy preset: \`${details.repoConfig.policy.name}\``,
    `- Agent: \`${details.agent}\`${details.model ? ` (\`${details.model}\`)` : ''}`,
    `- Verify command: ${details.verifyCommand ? `\`${details.verifyCommand}\`` : 'none'}`,
    `- Inline follow-ups: ${details.inlineFollowUps ? 'enabled' : 'disabled'}`,
    `- Direct PR branch push: ${details.allowPushToPrBranch ? 'enabled' : 'disabled'}`,
    ...(details.autoRepair !== undefined ? [`- Auto-repair: ${details.autoRepair ? 'enabled' : 'disabled'}`] : []),
  ]
  if (commandTag === 'Configuration') {
    const labels = details.repoConfig.policy.labels
    lines.push(
      `- Labels: \`${labels.ready}\`, \`${labels.spec}\`, \`${labels.needsInfo}\``,
      `- Protected paths: ${details.protectedPaths?.length ?? 0} extra rule(s)`,
    )
  }
  lines.push('', footer)
  return lines.join('\n')
}

export function hasPulldStateMarker(body: unknown): boolean {
  return typeof body === 'string' && PULLD_STATE_MARKER_PATTERN.test(body)
}

export function isBotGitHubActor(actor: Record<string, unknown> | null): boolean {
  if (!actor)
    return false
  const actorType = typeof actor.type === 'string' ? actor.type.trim().toLowerCase() : ''
  if (actorType === 'bot')
    return true
  const login = typeof actor.login === 'string' ? actor.login.trim().toLowerCase() : ''
  return login.endsWith('[bot]')
}

export function isTrustedCommentAuthor(eventPayload: JsonObject | undefined, ownerLogin: string): boolean {
  if (!eventPayload)
    return false
  const comment = githubObject(eventPayload.comment)
  if (comment && isTrustedMaintainerAuthor(comment))
    return true
  const sender = githubObject(eventPayload.sender)
  const senderLogin = typeof sender?.login === 'string' ? sender.login.trim() : undefined
  if (senderLogin && senderLogin.toLowerCase() === ownerLogin.toLowerCase())
    return true
  if (sender && isTrustedMaintainerAuthor(sender))
    return true
  return false
}

export async function isTrustedCheckboxEditor(
  eventPayload: JsonObject,
  ownerLogin: string,
  repoPath: string,
  hasGitHubAuth: boolean,
  github: GitHubRestHelper,
): Promise<boolean> {
  const sender = githubObject(eventPayload.sender)
  const comment = githubObject(eventPayload.comment)
  const senderLogin = typeof sender?.login === 'string' ? sender.login.trim() : undefined
  const commentUser = githubObject(comment?.user)
  const commentUserLogin = typeof commentUser?.login === 'string' ? commentUser.login.trim() : undefined

  if (senderLogin && senderLogin.toLowerCase() === ownerLogin.toLowerCase())
    return true
  if (sender && isTrustedMaintainerAuthor(sender))
    return true
  if (sender && typeof sender.author_association === 'string')
    return false
  if (comment && isTrustedMaintainerAuthor(comment) && (!senderLogin || (commentUserLogin !== undefined && commentUserLogin.toLowerCase() === senderLogin.toLowerCase())))
    return true
  if (senderLogin && hasGitHubAuth) {
    const permRes = await github.request('read', `${repoPath}/collaborators/${encodeURIComponent(senderLogin)}/permission`)
    if (permRes._tag === 'Ok') {
      const permission = githubObject(permRes.value.data)?.permission
      if (permission === 'admin' || permission === 'maintain' || permission === 'write')
        return true
    }
  }
  return false
}

export async function isTrustedIssueLabeler(
  eventPayload: JsonObject | undefined,
  ownerLogin: string,
  repoPath: string,
  hasGitHubAuth: boolean,
  github: GitHubRestHelper,
): Promise<boolean> {
  if (!eventPayload)
    return false
  const sender = githubObject(eventPayload.sender)
  if (!sender || isBotGitHubActor(sender))
    return false
  const senderLogin = typeof sender.login === 'string' ? sender.login.trim() : undefined
  if (senderLogin && senderLogin.toLowerCase() === ownerLogin.toLowerCase())
    return true
  if (isTrustedMaintainerAuthor(sender))
    return true
  if (typeof sender.author_association === 'string')
    return false
  const issue = githubObject(eventPayload.issue)
  const issueUser = githubObject(issue?.user)
  const issueUserLogin = typeof issueUser?.login === 'string' ? issueUser.login.trim() : undefined
  if (issue && isTrustedMaintainerAuthor(issue) && senderLogin && issueUserLogin && issueUserLogin.toLowerCase() === senderLogin.toLowerCase())
    return true
  if (senderLogin && hasGitHubAuth) {
    const permRes = await github.request('read', `${repoPath}/collaborators/${encodeURIComponent(senderLogin)}/permission`)
    if (permRes._tag === 'Ok') {
      const permission = githubObject(permRes.value.data)?.permission
      if (permission === 'admin' || permission === 'maintain' || permission === 'write')
        return true
    }
  }
  return false
}

function mapGovernanceCiStatus(status: GovernanceCiStatus): CiEvidenceStatus {
  if (status === 'passed')
    return 'passing'
  if (status === 'failed')
    return 'failing'
  return 'pending'
}

export interface AutoRepairHandoffInput {
  postReview: Extract<SafeOutputProposal, { type: 'post_review' }> | undefined
  prNumber: number | undefined
  trustTier: TrustTier
  isFork?: boolean
  repoConfig: RepoPulldConfig
  autoRepair?: boolean
  allowPushToPrBranch?: boolean
  verifyCommand?: string
  workflowAllowedOutputs?: readonly SafeOutputType[]
  dismissedFingerprints?: ReadonlySet<string>
  repairLineage?: RepairLineageState
  repairHistoryUnavailable?: boolean
  protectedPaths?: readonly string[]
}

export type AutoRepairHandoffDecision
  = | { _tag: 'Skip', reason: string }
    | {
      _tag: 'Dispatch'
      prNumber: number
      round: number
      maxRounds: number
      blockingFindings: ReviewFindingProposal[]
      blockingFingerprints: string[]
      repeatedFingerprints: string[]
    }

function sortBlockingFindings(findings: readonly ReviewFindingProposal[]): ReviewFindingProposal[] {
  return sortReviewFindings(
    findings.map(finding => ({
      finding,
      severity: finding.severity,
      confidence: finding.confidence,
      path: finding.path ?? '',
      line: finding.line ?? 0,
    })),
  ).map(entry => entry.finding)
}

function collectBlockingLineageStats(
  activeFindings: readonly ReviewFindingProposal[] | undefined,
  repairLineage: RepairLineageState | undefined,
): {
  blockingFindings: ReviewFindingProposal[]
  blockingFingerprints: string[]
  repairRound: number
  repeatedFingerprints: string[]
  repeatedBlockingFindings: number
} {
  const repairRound = Math.max(0, Math.trunc(repairLineage?.repairRound ?? 0))
  const blockingFindings = activeFindings !== undefined
    ? sortBlockingFindings(activeFindings.filter(isBlockingFinding))
    : []
  const blockingFingerprints = [...new Set(blockingFindings.map(findingFingerprint))]
  const priorSet = new Set((repairLineage?.priorBlockingFingerprints ?? []).map(fp => fp.trim().toLowerCase()))
  const repeatedFingerprints = repairRound > 0
    ? blockingFingerprints.filter(fp => priorSet.has(fp))
    : []
  return {
    blockingFindings,
    blockingFingerprints,
    repairRound,
    repeatedFingerprints,
    repeatedBlockingFindings: repeatedFingerprints.length,
  }
}

/**
 * Caps LLM `worth: 5` (V100 / critical change) down to `4` (V80) on Contained non-production PRs
 * (pure test/fixture, pure prose/docs, or pure lockfile diffs with zero production source files
 * and no protected/sensitive paths) so routine test fixtures do not escalate to `Delicate`.
 */
/**
 * Caps LLM-inflated `worth: 5` to `4` strictly when the deterministic risk floor is `Contained`
 * with zero protected/sensitive paths AND every touched file before ignore filtering is a pure
 * test/fixture or prose/docs path (never runtime code, dist bundles, config, or lockfiles).
 * Fails closed when the complete unfiltered path list is unavailable.
 */
export function capWorthForNonProductionFloor(
  worth: WorthTier | undefined,
  floor: MergeRiskFloorResult | undefined,
  allChangedPaths?: readonly string[],
): WorthTier | undefined {
  if (worth !== 5 || !floor || !allChangedPaths || allChangedPaths.length === 0)
    return worth
  if (floor.risk._tag !== 'Contained' || floor.hasProtectedPaths || floor.hasSensitivePaths)
    return worth
  const everyPathIsPureTestOrProse = allChangedPaths.every(
    path => !isLockfilePath(path) && (isProsePath(path) || isTestFilePath(path)),
  )
  return everyPathIsPureTestOrProse ? 4 : worth
}

export function evaluatePostReviewGovernance(input: {
  postReview: Extract<SafeOutputProposal, { type: 'post_review' }> | undefined
  floor: MergeRiskFloorResult | undefined
  /** Complete list of touched PR file paths before ignorePaths filtering. */
  allChangedPaths?: readonly string[]
  trustTier: TrustTier
  dismissedFingerprints: ReadonlySet<string>
  repoConfig: RepoPulldConfig
  ciStatus?: GovernanceCiStatus
  /** True only when the base branch has readable required contexts, so GitHub holds the merge until they pass. */
  requiredChecksEnforced?: boolean
  prLabels?: readonly string[]
  autoMergeLabel?: string
  repairLineage?: RepairLineageState
  /** Optional pre-evaluated 4-axis classifier decision; derived automatically when omitted in enforce mode. */
  classifierDecision?: ClassifierPolicyDecision
  /** Optional host/action private details scrubbed from classifier reasons before publishing to GitHub. */
  privateDetails?: readonly string[]
  /** Optional pre-flight flags used when deriving classifierDecision inside governance. */
  hasMergeConflicts?: boolean
  hasBinaryFiles?: boolean
  /** True when preflight could not verify binary diff status from GitHub patches or local git. */
  binaryStatusUnknown?: boolean
  /** True when an ambiguous zero-line file lacked a textual patch and Git binary verification was unavailable. */
  ambiguousBinaryUnverified?: boolean
  /** Non-empty when repository policy layers could not be verified at the PR base commit. */
  basePolicyUnverifiedReason?: string
  isRevert?: boolean
}): {
  riskFlag: ReviewRiskFlag | undefined
  autoMergeAllowed: boolean
  autoMergeDenyReason: string | undefined
  autoMergeOptIn: boolean
  effectiveWorth: WorthTier | undefined
  effectiveValue: number | undefined
  valueAdjustments: string[]
  assessment: PullRequestAssessment | undefined
  blockingCount: number
  repairRound: number
  repeatedBlockingFindings: number
  repeatedFingerprints: string[]
  effectiveFloor: MergeRiskFloorResult | undefined
  classifierDecision: ClassifierPolicyDecision | undefined
  classifierSoftFloorApproved: boolean
  incompleteEnforceEvidenceReason: string | undefined
} {
  const { postReview, floor, trustTier, dismissedFingerprints, repoConfig } = input
  const sanitizeClassifierReason = (raw: string): string => {
    const scrubbed = redactSecrets(raw, input.privateDetails && input.privateDetails.length > 0
      ? { privateDetails: input.privateDetails }
      : {})
    return neutralizeGitHubMarkdown(scrubbed, { mode: 'pr-body' }).trim()
  }
  const ciStatus: GovernanceCiStatus = input.ciStatus ?? 'pending'
  const effectiveAutoMergeLabel = input.autoMergeLabel ?? repoConfig.autoMergeLabel ?? DEFAULT_AUTO_MERGE_LABEL
  const autoMergeOptIn = hasAutoMergeOptInLabel(input.prLabels, effectiveAutoMergeLabel)
  const activeFindings = postReview?.findings !== undefined
    ? (dismissedFingerprints.size > 0
        ? postReview.findings.filter(f => !dismissedFingerprints.has(findingFingerprint(f)))
        : postReview.findings)
    : undefined
  const lineageStats = collectBlockingLineageStats(activeFindings, input.repairLineage)
  const blockingCount = activeFindings !== undefined
    ? lineageStats.blockingFindings.length
    : postReview?.event === 'REQUEST_CHANGES'
      ? 1
      : 0
  const advisoryRisk = activeFindings !== undefined ? hasAdvisoryFindingRisk(activeFindings) : false
  // Enforce mode strictly requires structured `post_review.classification` and explicit `findings` array (never prose fallback).
  const structuredClassification = postReview?.classification
  const enforceModeActive = repoConfig.classifierMode === 'enforce'
  const hasStructuredEnforceEvidence = structuredClassification !== undefined && activeFindings !== undefined
  const incompleteEnforceEvidenceReason: string | undefined = enforceModeActive
    ? (floor === undefined
        ? 'Classifier enforce mode requires a verified merge risk floor.'
        : postReview === undefined
          ? 'Classifier enforce mode requires a structured post_review proposal.'
          : structuredClassification === undefined
            ? 'Classifier enforce mode requires structured post_review classification.'
            : activeFindings === undefined
              ? 'Classifier enforce mode requires structured post_review findings.'
              : undefined)
    : undefined
  const classifierDecision: ClassifierPolicyDecision | undefined = input.classifierDecision
    ?? (floor && enforceModeActive && structuredClassification !== undefined
      ? evaluateClassifierPolicy({
          floor,
          classification: structuredClassification,
          mode: 'enforce',
          ...(input.isRevert ? { isRevert: true } : {}),
          ...(input.prLabels ? { labels: input.prLabels } : {}),
          ...(repoConfig.breakGlassLabels ? { breakGlassLabels: repoConfig.breakGlassLabels } : {}),
          ...(input.hasMergeConflicts ? { hasMergeConflicts: true } : {}),
          ...(input.hasBinaryFiles ? { hasBinaryFiles: true } : {}),
          ...(input.binaryStatusUnknown ? { binaryStatusUnknown: true } : {}),
          ...(activeFindings !== undefined ? { findings: activeFindings } : {}),
          hasExplicitFindings: activeFindings !== undefined,
          blockingCount,
          mergeRiskPolicy: repoConfig.policy.mergeRisk,
        })
      : undefined)

  const classifierEnforced = classifierDecision?.mode === 'enforce' && floor !== undefined && structuredClassification !== undefined
  const classifierRelaxedToContained = classifierEnforced
    && hasStructuredEnforceEvidence
    && input.binaryStatusUnknown !== true
    && floor.risk._tag === 'Reviewable'
    && classifierDecision.effectiveRisk._tag === 'Contained'
    && !floor.hasProtectedPaths
    && !floor.hasSensitivePaths

  const effectiveFloor: MergeRiskFloorResult | undefined = (() => {
    if (!floor || !classifierEnforced)
      return floor
    const effectiveRisk = classifierDecision.effectiveRisk
    if (effectiveRisk._tag === 'Sensitive') {
      const safeReason = sanitizeClassifierReason(effectiveRisk.reason)
      const safeRisk = { _tag: 'Sensitive' as const, reason: safeReason }
      return {
        ...floor,
        risk: safeRisk,
        easeFloor: Math.min(floor.easeFloor, 2) as EaseTier,
        reasons: floor.risk._tag !== 'Sensitive'
          ? [safeReason, ...floor.reasons]
          : floor.reasons,
      }
    }
    if (effectiveRisk._tag === 'Reviewable') {
      const safeReason = sanitizeClassifierReason(effectiveRisk.reason)
      const safeRisk = { _tag: 'Reviewable' as const, reason: safeReason }
      const classifierAddedReviewReason = floor.risk._tag === 'Contained'
        || structuredClassification.decisions.needsHuman
        || structuredClassification.decisions.hasUnverifiedAssumptions === true
        || structuredClassification.architecture.status === 'concern'
        || structuredClassification.risk.level === 'medium'
      return {
        ...floor,
        risk: safeRisk,
        easeFloor: Math.min(floor.easeFloor, 3) as EaseTier,
        reasons: classifierAddedReviewReason
          ? [safeReason, ...floor.reasons]
          : floor.reasons,
      }
    }
    if (classifierRelaxedToContained) {
      const liftedEase: EaseTier = floor.easeFloor === 3
        ? ((floor.prodFiles > 4 || floor.prodLines > 150) ? 4 : 5) as EaseTier
        : floor.easeFloor
      return {
        ...floor,
        risk: effectiveRisk,
        easeFloor: liftedEase,
        reasons: [],
      }
    }
    return floor
  })()

  const classifierRequiresReview = classifierEnforced
    && effectiveFloor?.risk._tag === 'Reviewable'
    && (
      floor.risk._tag === 'Contained'
      || structuredClassification.decisions.needsHuman
      || structuredClassification.decisions.hasUnverifiedAssumptions === true
      || structuredClassification.architecture.status === 'concern'
      || structuredClassification.risk.level === 'medium'
    )

  const enforceHardFloorReviewReason = (() => {
    if (!classifierEnforced || effectiveFloor?.risk._tag !== 'Reviewable' || classifierRequiresReview)
      return undefined
    if (effectiveFloor.hardFloorReasons && effectiveFloor.hardFloorReasons.length > 0)
      return effectiveFloor.hardFloorReasons[0]
    if (effectiveFloor.hasLockfiles || effectiveFloor.lockFiles > 0)
      return 'Lockfile changes require human review.'
    if (advisoryRisk)
      return 'Advisory finding risk requires human review.'
    return effectiveFloor.reasons[0] ?? effectiveFloor.risk.reason
  })()

  const isContinuousValue = postReview?.value !== undefined || postReview?.valueSignals !== undefined
  const worth = isContinuousValue
    ? postReview?.worth
    : capWorthForNonProductionFloor(postReview?.worth, effectiveFloor, input.allChangedPaths)
  const visionFit = postReview?.visionFit
  const scopeFit = postReview?.scopeFit
  const rawContinuousValue = isContinuousValue
    ? resolvePullRequestValue({
      ...(postReview?.value !== undefined ? { value: postReview.value } : {}),
      ...(postReview?.valueSignals !== undefined ? { valueSignals: postReview.valueSignals } : {}),
    }).rawValue
    : undefined
  const isHardReject = worth === 0 || rawContinuousValue === 0 || visionFit === 'Misaligned' || scopeFit === 'WrongPremise'

  const baseAssessmentInput = effectiveFloor
    ? {
        ...(isContinuousValue
          ? {
              ...(postReview?.value !== undefined ? { value: postReview.value } : {}),
              ...(postReview?.valueSignals !== undefined ? { valueSignals: postReview.valueSignals } : {}),
              ...(worth !== undefined ? { worth } : {}),
            }
          : { worth: worth ?? 3 }),
        ...(visionFit !== undefined ? { visionFit } : {}),
        ...(scopeFit !== undefined ? { scopeFit } : {}),
        floor: effectiveFloor,
        ...(activeFindings !== undefined ? { findings: activeFindings } : {}),
        isUntrustedAuthor: trustTier === 'untrusted',
        isFork: trustTier === 'untrusted',
        isProseOnly: effectiveFloor.isProseOnly,
        hasTargetedTest: effectiveFloor.testFiles > 0,
        repairRound: lineageStats.repairRound,
        repeatedBlockingFindings: lineageStats.repeatedBlockingFindings,
        policy: repoConfig.policy,
      }
    : undefined

  const assessment = baseAssessmentInput
    ? assessPullRequest({
        ...baseAssessmentInput,
        ciStatus: mapGovernanceCiStatus(ciStatus),
      })
    : undefined

  const hasExplicitScore = isContinuousValue || worth !== undefined
  const resolvedValue = hasExplicitScore
    ? resolvePullRequestValue({
        ...(postReview?.value !== undefined ? { value: postReview.value } : {}),
        ...(postReview?.valueSignals !== undefined ? { valueSignals: postReview.valueSignals } : {}),
        ...(worth !== undefined ? { worth } : {}),
        ...(visionFit !== undefined ? { visionFit } : {}),
        ...(assessment?.scopeFit !== undefined ? { scopeFit: assessment.scopeFit } : scopeFit !== undefined ? { scopeFit } : {}),
        blockingFindings: blockingCount,
        advisoryRisk,
        ...(isContinuousValue && effectiveFloor?.isProseOnly ? { isProseOnly: true } : {}),
        isHardReject,
      })
    : undefined
  const effectiveValue = resolvedValue?.value
  const valueAdjustments = resolvedValue?.adjustments ?? []
  // GitHub native auto-merge waits only for required checks. Score pending CI as passing only when the base
  // branch enforces required contexts; otherwise nothing holds the merge, so pending CI keeps its real score.
  const effectiveConfidence = baseAssessmentInput
    ? (ciStatus === 'pending' && input.requiredChecksEnforced === true
        ? assessPullRequest({ ...baseAssessmentInput, ciStatus: 'passing' }).confidence
        : (assessment?.confidence ?? 0))
    : 0

  let riskFlag: ReviewRiskFlag | undefined
  if (blockingCount === 0 && !isHardReject) {
    if (effectiveFloor?.hasProtectedPaths) {
      riskFlag = {
        kind: 'delicate',
        label: 'protected path',
        ...(effectiveFloor.reasons[0] ? { reason: effectiveFloor.reasons[0] } : {}),
      }
    }
    else if (effectiveFloor?.hasSensitivePaths) {
      riskFlag = {
        kind: 'delicate',
        label: 'sensitive path',
        ...(effectiveFloor.reasons[0] ? { reason: effectiveFloor.reasons[0] } : {}),
      }
    }
    else if (!isContinuousValue && worth === 5) {
      riskFlag = {
        kind: 'delicate',
        label: 'critical change',
        reason: 'Critical-worth change requires human sign-off.',
      }
    }
    else if (trustTier === 'untrusted') {
      riskFlag = {
        kind: 'review',
        label: 'fork PR',
        reason: 'External fork pull request requires maintainer review.',
      }
    }
    else if (scopeFit === 'ScopeCreep') {
      riskFlag = {
        kind: 'review',
        label: 'scope creep',
        reason: 'Pull request scope extends beyond its stated goal.',
      }
    }
    else if (visionFit === 'Reconsider') {
      riskFlag = {
        kind: 'review',
        label: 'vision check',
        reason: 'Alignment with repository direction needs confirmation.',
      }
    }
    else if (effectiveFloor && (effectiveFloor.risk._tag === 'Sensitive' || effectiveFloor.easeFloor <= 2)) {
      riskFlag = {
        kind: 'delicate',
        label: 'high risk',
        ...(effectiveFloor.reasons[0] ? { reason: effectiveFloor.reasons[0] } : {}),
      }
    }
    else if (incompleteEnforceEvidenceReason !== undefined) {
      riskFlag = {
        kind: 'review',
        label: 'incomplete review',
        reason: incompleteEnforceEvidenceReason,
      }
    }
    else if (input.basePolicyUnverifiedReason) {
      riskFlag = {
        kind: 'review',
        label: 'policy unverified',
        reason: input.basePolicyUnverifiedReason,
      }
    }
    else if (input.ambiguousBinaryUnverified === true || (enforceModeActive && input.binaryStatusUnknown === true)) {
      riskFlag = {
        kind: 'review',
        label: 'binary status unverified',
        reason: 'Binary file status could not be verified for the reviewed commits.',
      }
    }
    else if (classifierRequiresReview && effectiveFloor?.risk._tag === 'Reviewable') {
      const label = structuredClassification?.decisions.needsHuman
        ? 'human decision'
        : structuredClassification?.decisions.hasUnverifiedAssumptions
          ? 'unverified assumptions'
          : structuredClassification?.architecture.status === 'concern'
            ? 'architecture concern'
            : 'medium risk'
      riskFlag = {
        kind: 'review',
        label,
        reason: effectiveFloor.risk.reason,
      }
    }
    else if (enforceHardFloorReviewReason !== undefined) {
      riskFlag = {
        kind: 'review',
        label: effectiveFloor?.hasLockfiles || (effectiveFloor?.lockFiles ?? 0) > 0
          ? 'lockfile change'
          : advisoryRisk
            ? 'advisory findings'
            : 'review required',
        reason: enforceHardFloorReviewReason,
      }
    }
    else if (classifierEnforced && repoConfig.policy.fastMerge.docsAndDepsOnly && effectiveFloor && !effectiveFloor.isProseOnly && effectiveFloor.prodFiles > 0) {
      riskFlag = {
        kind: 'review',
        label: 'production change',
        reason: 'Repository fastMerge.docsAndDepsOnly policy requires human review for production code changes.',
      }
    }
  }

  let autoMergeDenyReason: string | undefined
  if (repoConfig.autoMerge === false && !autoMergeOptIn)
    autoMergeDenyReason = `repository autoMerge is disabled and pull request lacks "${effectiveAutoMergeLabel}" label`
  else if (!effectiveFloor)
    autoMergeDenyReason = 'merge risk floor could not be verified'
  else if (enforceModeActive && structuredClassification === undefined)
    autoMergeDenyReason = 'classifierMode is enforce but structured post_review classification is missing'
  else if (enforceModeActive && activeFindings === undefined)
    autoMergeDenyReason = 'classifierMode is enforce but structured post_review findings are missing'
  else if (input.basePolicyUnverifiedReason)
    autoMergeDenyReason = input.basePolicyUnverifiedReason
  else if (input.ambiguousBinaryUnverified === true || (enforceModeActive && input.binaryStatusUnknown === true))
    autoMergeDenyReason = 'binary file status could not be verified for the reviewed commits'
  else if (effectiveFloor.risk._tag !== 'Contained')
    autoMergeDenyReason = `merge risk is ${effectiveFloor.risk._tag} (${effectiveFloor.reasons[0] ?? effectiveFloor.risk.reason})`
  else if (effectiveFloor.hasProtectedPaths)
    autoMergeDenyReason = 'pull request touches protected paths'
  else if (effectiveFloor.hasSensitivePaths)
    autoMergeDenyReason = 'pull request touches sensitive paths'
  else if (trustTier === 'untrusted')
    autoMergeDenyReason = 'untrusted or external fork pull requests are not eligible'
  else if (ciStatus === 'failed')
    autoMergeDenyReason = 'CI checks failed on pull request head'
  else if (ciStatus !== 'passed' && !(ciStatus === 'pending' && input.requiredChecksEnforced === true))
    autoMergeDenyReason = 'CI checks have not passed on pull request head'
  else if (blockingCount > 0)
    autoMergeDenyReason = `${blockingCount} blocking finding(s) remain`
  else if (advisoryRisk)
    autoMergeDenyReason = 'advisory finding risk requires human review'
  else if (visionFit !== undefined && visionFit !== 'Aligned')
    autoMergeDenyReason = `visionFit is ${visionFit}`
  else if (scopeFit !== undefined && scopeFit !== 'Focused')
    autoMergeDenyReason = `scopeFit is ${scopeFit}`
  else if (isContinuousValue && effectiveValue !== undefined && effectiveValue < 35)
    autoMergeDenyReason = `value V${effectiveValue} is below auto-merge minimum (V35)`
  else if (!isContinuousValue && worth !== undefined && (worth <= 1 || worth >= 5))
    autoMergeDenyReason = `worth ${worth} is outside auto-merge range (2 to 4)`
  else if (repoConfig.policy.fastMerge.docsAndDepsOnly && !effectiveFloor.isProseOnly && effectiveFloor.prodFiles > 0)
    autoMergeDenyReason = 'repository fastMerge.docsAndDepsOnly policy does not allow auto-merging production code changes'
  else if (effectiveFloor.easeFloor < repoConfig.policy.fastMerge.minEase)
    autoMergeDenyReason = `ease floor ${effectiveFloor.easeFloor} is below fastMerge.minEase ${repoConfig.policy.fastMerge.minEase}`
  else if (effectiveConfidence < repoConfig.policy.fastMerge.minConfidence)
    autoMergeDenyReason = `confidence ${effectiveConfidence} is below fastMerge.minConfidence ${repoConfig.policy.fastMerge.minConfidence}`

  const autoMergeAllowed = autoMergeDenyReason === undefined

  return {
    riskFlag,
    autoMergeAllowed,
    autoMergeDenyReason,
    autoMergeOptIn,
    effectiveWorth: worth,
    effectiveValue,
    valueAdjustments,
    assessment,
    blockingCount,
    repairRound: lineageStats.repairRound,
    repeatedBlockingFindings: lineageStats.repeatedBlockingFindings,
    repeatedFingerprints: lineageStats.repeatedFingerprints,
    effectiveFloor,
    classifierDecision,
    classifierSoftFloorApproved: classifierRelaxedToContained && autoMergeAllowed,
    incompleteEnforceEvidenceReason,
  }
}

/**
 * Pure policy-gated decision for handing off blocking PR review findings to a fresh Repair session.
 * Never dispatches on external forks, untrusted tiers, disabled policy flags, protected paths,
 * exhausted round budgets, or repeated blocking findings.
 */
export function evaluateAutoRepairHandoff(input: AutoRepairHandoffInput): AutoRepairHandoffDecision {
  const autoRepairEnabled = input.repoConfig.autoRepair === false
    ? false
    : (input.autoRepair ?? input.repoConfig.autoRepair ?? false)
  if (!autoRepairEnabled)
    return { _tag: 'Skip', reason: 'autoRepair is disabled in repository policy.' }

  const allowPush = input.repoConfig.allowPushToPrBranch === false
    ? false
    : (input.allowPushToPrBranch ?? input.repoConfig.allowPushToPrBranch ?? false)
  if (!allowPush)
    return { _tag: 'Skip', reason: 'allowPushToPrBranch must be enabled for automatic repair.' }

  const effectiveVerify = (input.verifyCommand ?? input.repoConfig.verify ?? '').trim()
  if (effectiveVerify.length === 0)
    return { _tag: 'Skip', reason: 'A verify command is required for automatic repair.' }

  if (input.trustTier !== 'trusted' || input.isFork === true)
    return { _tag: 'Skip', reason: 'Automatic repair is disabled for untrusted or external fork pull requests.' }

  if (input.workflowAllowedOutputs !== undefined && !input.workflowAllowedOutputs.includes('propose_patch'))
    return { _tag: 'Skip', reason: 'Workflow allowedOutputs does not permit propose_patch.' }

  if (input.prNumber === undefined || !Number.isSafeInteger(input.prNumber) || input.prNumber <= 0)
    return { _tag: 'Skip', reason: 'No target pull request number available for automatic repair.' }

  if (!input.postReview)
    return { _tag: 'Skip', reason: 'No post_review proposal available for automatic repair.' }

  const { worth, value, valueSignals, visionFit, scopeFit } = input.postReview
  const hasZeroValue = value === 0
    || (value === undefined && valueSignals !== undefined && resolvePullRequestValue({ valueSignals }).rawValue === 0)
  if (worth === 0 || hasZeroValue || visionFit === 'Misaligned' || scopeFit === 'WrongPremise')
    return { _tag: 'Skip', reason: 'Pull request violates repository vision or premise; skipping automatic repair.' }

  if (visionFit === 'Reconsider')
    return { _tag: 'Skip', reason: 'Pull request visionFit is Reconsider; skipping automatic repair.' }

  const rawFindings = input.postReview.findings ?? []
  const activeFindings = input.dismissedFingerprints && input.dismissedFingerprints.size > 0
    ? rawFindings.filter(f => !input.dismissedFingerprints!.has(findingFingerprint(f)))
    : rawFindings
  const stats = collectBlockingLineageStats(activeFindings, input.repairLineage)
  if (stats.blockingFindings.length === 0)
    return { _tag: 'Skip', reason: 'No blocking findings require repair.' }

  const extraProtected = [
    ...(input.repoConfig.protectedPaths ?? []),
    ...(input.protectedPaths ?? []),
  ]
  const protectedFindingPaths = [...new Set(
    stats.blockingFindings
      .map(f => f.path?.trim())
      .filter((path): path is string => typeof path === 'string' && path.length > 0 && isProtectedPath(path, extraProtected)),
  )]
  if (protectedFindingPaths.length > 0) {
    return {
      _tag: 'Skip',
      reason: `Blocking finding(s) target protected path(s): ${protectedFindingPaths.join(', ')}.`,
    }
  }

  if (input.repairHistoryUnavailable === true)
    return { _tag: 'Skip', reason: 'Prior repair history could not be read; skipping automatic repair.' }

  const maxRounds = Math.max(0, Math.trunc(input.repoConfig.policy.repairMaxRounds))
  const nextRound = stats.repairRound + 1
  if (maxRounds <= 0 || nextRound > maxRounds) {
    return {
      _tag: 'Skip',
      reason: `Automatic repair budget exhausted (${stats.repairRound}/${maxRounds} rounds used).`,
    }
  }

  if (stats.repeatedBlockingFindings > 0) {
    return {
      _tag: 'Skip',
      reason: `Automatic repair stopped because ${stats.repeatedBlockingFindings} blocking finding(s) repeated after round ${stats.repairRound}.`,
    }
  }

  return {
    _tag: 'Dispatch',
    prNumber: input.prNumber,
    round: nextRound,
    maxRounds,
    blockingFindings: stats.blockingFindings,
    blockingFingerprints: stats.blockingFingerprints,
    repeatedFingerprints: stats.repeatedFingerprints,
  }
}

/** Computes the next repair lineage state to persist in the canonical review overview comment. */
export function computeNextRepairLineage(input: {
  prior: RepairLineageState
  handoff: AutoRepairHandoffDecision
  blockingCount: number
}): RepairLineageState {
  if (input.handoff._tag === 'Dispatch') {
    const mergedFingerprints = [...new Set([
      ...input.prior.priorBlockingFingerprints,
      ...input.handoff.blockingFingerprints,
    ])].slice(0, MAX_REPAIR_LINEAGE_FINGERPRINTS)
    return {
      repairRound: input.handoff.round,
      priorBlockingFingerprints: mergedFingerprints,
    }
  }
  if (input.blockingCount === 0 && input.prior.repairRound > 0) {
    return {
      repairRound: input.prior.repairRound,
      priorBlockingFingerprints: [],
    }
  }
  return {
    repairRound: input.prior.repairRound,
    priorBlockingFingerprints: [...input.prior.priorBlockingFingerprints],
  }
}

function cleanPromptText(value: string, maxChars = 400): string {
  return value
    // eslint-disable-next-line no-control-regex
    .replaceAll(/[\u0000-\u0008\u000B-\u001F\u007F]/g, ' ')
    .replaceAll(/[\r\n]+/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars)
}

/** Builds a focused prompt for a fresh Repair session handed off from a read-only PR review. */
export function buildAutoRepairPrompt(input: {
  prNumber: number
  round: number
  maxRounds: number
  blockingFindings: readonly ReviewFindingProposal[]
  priorBlockingFingerprints?: readonly string[]
  repeatedFingerprints?: readonly string[]
  verifyCommand?: string
}): string {
  const lines: string[] = [
    `Automatic repair round ${input.round} of ${input.maxRounds} for pull request #${input.prNumber}.`,
    'Fix only the blocking review findings listed below with the smallest clean change.',
    'Add or update targeted tests for each fix. Never modify protected paths.',
  ]

  const priorRounds = Math.max(0, input.round - 1)
  if (priorRounds > 0) {
    const priorCount = input.priorBlockingFingerprints?.length ?? 0
    lines.push(
      `Prior automatic repair history: ${priorRounds} of ${input.maxRounds} round(s) already completed (${priorCount} prior blocking finding fingerprint(s) tracked). Fix the remaining findings without reintroducing earlier issues.`,
    )
  }

  if (input.repeatedFingerprints && input.repeatedFingerprints.length > 0) {
    lines.push(
      `Recurring finding fingerprints from prior round(s): ${input.repeatedFingerprints.map(fp => fp.slice(0, 12)).join(', ')}.`,
    )
  }

  lines.push('', 'Blocking findings to fix:')
  input.blockingFindings.forEach((finding, idx) => {
    const summary = cleanFindingSummary(finding.summary)
    const confidence = sanitizeConfidence(finding.confidence)
    const fpShort = findingFingerprint(finding).slice(0, 12)
    const location = finding.path
      ? `${cleanPromptText(finding.path, 200)}${finding.line !== undefined ? `:${finding.line}` : ''}`
      : 'unspecified location'
    lines.push(`${idx + 1}. [${finding.severity}, ${confidence}%] ${summary} (${location}, fingerprint ${fpShort})`)
    const proof = cleanPromptText(finding.proof, 360)
    if (proof)
      lines.push(`   Proof: ${proof}`)
    const fix = finding.fix ? cleanPromptText(finding.fix, 360) : ''
    if (fix)
      lines.push(`   Fix: ${fix}`)
  })

  lines.push('')
  if (input.verifyCommand)
    lines.push(`Verify with "${input.verifyCommand}".`)
  lines.push(`Emit the verified patch using propose_patch with targetPrNumber: ${input.prNumber}, or explain any blocker using comment.`)
  return lines.join('\n')
}

export function hasBlockingReviewOutcome(
  proposals: readonly SafeOutputProposal[],
  dismissedFingerprints?: ReadonlySet<string>,
): boolean {
  for (const proposal of proposals) {
    if (proposal.type !== 'post_review')
      continue
    const hasZeroValue = proposal.value === 0
      || (proposal.value === undefined && proposal.valueSignals !== undefined && resolvePullRequestValue({ valueSignals: proposal.valueSignals }).rawValue === 0)
    if (proposal.worth === 0 || hasZeroValue || proposal.visionFit === 'Misaligned' || proposal.scopeFit === 'WrongPremise')
      return true
    if (proposal.findings !== undefined) {
      const active = dismissedFingerprints && dismissedFingerprints.size > 0
        ? proposal.findings.filter(f => !dismissedFingerprints.has(findingFingerprint(f)))
        : proposal.findings
      if (active.some(isBlockingFinding))
        return true
    }
    else if (proposal.event === 'REQUEST_CHANGES') {
      return true
    }
  }
  return false
}

export function inferTriggerFromEvent(eventName: string | undefined): JobTrigger {
  switch (eventName) {
    case 'pull_request':
    case 'pull_request_target':
    case 'check_run':
      return 'pr_review'
    case 'pull_request_review_comment':
      return 'review_comment'
    case 'issue_comment':
      return 'issue_comment'
    case 'issues':
      return 'issue_opened'
    case 'workflow_run':
      return 'ci_failure'
    case 'schedule':
      return 'schedule'
    case 'release':
      return 'post_release'
    default:
      return 'manual'
  }
}

export async function readEventPayload(eventPath: string | undefined): Promise<JsonObject | undefined> {
  if (!eventPath)
    return undefined
  const raw = await readFile(eventPath, 'utf8').catch(() => '')
  if (!raw)
    return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch {
    return undefined
  }
  if (!isPlainObject(parsed) || !isJsonValue(parsed))
    return undefined
  return parsed as JsonObject
}

export function extractEventMetadata(parsed: JsonObject | undefined): {
  prNumber?: number
  issueNumber?: number
  headSha?: string
  baseRef?: string
  defaultBranch?: string
  isFork?: boolean
  prTitle?: string
  prBody?: string
  issueTitle?: string
  issueBody?: string
  commentBody?: string
} {
  if (!parsed)
    return {}

  const pr = isPlainObject(parsed.pull_request) ? parsed.pull_request : null
  const issue = isPlainObject(parsed.issue) ? parsed.issue : null
  const comment = isPlainObject(parsed.comment) ? parsed.comment : null
  const repo = isPlainObject(parsed.repository) ? parsed.repository : null
  const workflowRun = isPlainObject(parsed.workflow_run) ? parsed.workflow_run : null
  const checkRun = isPlainObject(parsed.check_run) ? parsed.check_run : null
  const checkRunPr = checkRun && Array.isArray(checkRun.pull_requests)
    ? (checkRun.pull_requests.find(item => isPlainObject(item) && githubId(item.number)) as Record<string, unknown> | undefined) ?? null
    : null
  const prHead = pr && isPlainObject(pr.head) ? pr.head : null
  const prBase = pr && isPlainObject(pr.base) ? pr.base : null
  const prHeadRepo = prHead && isPlainObject(prHead.repo) ? prHead.repo : null
  const checkRunPrHead = checkRunPr && isPlainObject(checkRunPr.head) ? checkRunPr.head : null
  const checkRunPrBase = checkRunPr && isPlainObject(checkRunPr.base) ? checkRunPr.base : null
  const checkRunPrHeadRepo = checkRunPrHead && isPlainObject(checkRunPrHead.repo) ? checkRunPrHead.repo : null
  const wfHeadRepo = workflowRun && isPlainObject(workflowRun.head_repository) ? workflowRun.head_repository : null

  const prNumber = typeof pr?.number === 'number'
    ? pr.number
    : typeof issue?.number === 'number' && isPlainObject(issue.pull_request)
      ? issue.number
      : typeof checkRunPr?.number === 'number'
        ? checkRunPr.number
        : undefined
  const issueNumber = typeof issue?.number === 'number' && !isPlainObject(issue.pull_request)
    ? issue.number
    : undefined
  const headSha = typeof prHead?.sha === 'string'
    ? prHead.sha
    : typeof checkRun?.head_sha === 'string' && checkRun.head_sha.trim().length > 0
      ? checkRun.head_sha.trim()
      : undefined
  const baseRef = typeof prBase?.ref === 'string'
    ? prBase.ref
    : typeof checkRunPrBase?.ref === 'string'
      ? checkRunPrBase.ref
      : undefined
  const defaultBranch = typeof repo?.default_branch === 'string' && repo.default_branch.trim().length > 0
    ? repo.default_branch.trim()
    : undefined
  const repoFull = typeof repo?.full_name === 'string' && repo.full_name.trim().length > 0
    ? repo.full_name.trim().toLowerCase()
    : undefined
  const repoId = githubId(repo?.id) ? repo.id : undefined
  const headRepoFull = typeof prHeadRepo?.full_name === 'string' && prHeadRepo.full_name.trim().length > 0
    ? prHeadRepo.full_name.trim().toLowerCase()
    : undefined
  const checkRunHeadRepoFull = typeof checkRunPrHeadRepo?.full_name === 'string' && checkRunPrHeadRepo.full_name.trim().length > 0
    ? checkRunPrHeadRepo.full_name.trim().toLowerCase()
    : undefined
  const checkRunHeadRepoId = githubId(checkRunPrHeadRepo?.id) ? checkRunPrHeadRepo.id : undefined
  const wfHeadRepoFull = typeof wfHeadRepo?.full_name === 'string' && wfHeadRepo.full_name.trim().length > 0
    ? wfHeadRepo.full_name.trim().toLowerCase()
    : undefined
  const isPrFork = pr !== null && (!repoFull || !headRepoFull || repoFull !== headRepoFull)
  const isWorkflowRunFork = workflowRun !== null && (!repoFull || !wfHeadRepoFull || repoFull !== wfHeadRepoFull)
  const isCheckRunFork = checkRunPr !== null && (
    (checkRunHeadRepoFull !== undefined && repoFull !== undefined && checkRunHeadRepoFull !== repoFull)
    || (checkRunHeadRepoId !== undefined && repoId !== undefined && checkRunHeadRepoId !== repoId)
  )
  const isFork = isPrFork || isWorkflowRunFork || isCheckRunFork
  const prTitle = typeof pr?.title === 'string' ? pr.title : undefined
  const prBody = typeof pr?.body === 'string' ? pr.body.slice(0, 16_000) : undefined
  const issueTitle = typeof issue?.title === 'string' ? issue.title : undefined
  const issueBody = typeof issue?.body === 'string' ? issue.body.slice(0, 16_000) : undefined
  const commentBody = typeof comment?.body === 'string' ? comment.body.slice(0, 16_000) : undefined

  return {
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(issueNumber !== undefined ? { issueNumber } : {}),
    ...(headSha ? { headSha } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(defaultBranch ? { defaultBranch } : {}),
    ...(isFork ? { isFork } : {}),
    ...(prTitle ? { prTitle } : {}),
    ...(prBody ? { prBody } : {}),
    ...(issueTitle ? { issueTitle } : {}),
    ...(issueBody ? { issueBody } : {}),
    ...(commentBody ? { commentBody } : {}),
  }
}
