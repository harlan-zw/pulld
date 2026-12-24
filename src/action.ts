import type { LimitBlock, PlanLimit } from './action/plan-limit.ts'
import type { ReviewReport } from './action/review-outputs.ts'
import type { RequiredContextsRead } from './action/router.ts'
import type { CapturedPullRequestDiff, LoadStateIssueOptions, PullRequestDiffContext, ReviewFileList, StateIssueComment, StateIssueContext } from './action/state.ts'
import type { BuildVerifyEnvOptions, EnsureVerifyDependenciesOptions, VerifyExecutionInput, VerifyExecutionResult, VerifyRoundSummary } from './action/verify.ts'
import type { ClosedFinding } from './core/closing.ts'
import type { Memory } from './core/memory.ts'
import type { ReportedChecks } from './core/render.ts'
import type { ReviewResult, StoredProblem } from './core/result.ts'
import type { GitHubAppAuth } from './github-auth.ts'
import type { ClassifierMode, ClassifierPolicyDecision } from './presets/classifier.ts'
import type { MergeRiskFloorResult, PullRequestFile } from './presets/merge-risk.ts'
import type { PublisherIdentity } from './profile.ts'
import type {
  AgentBackend,
  ConcreteAgentBackend,
  JobEvent,
  JobSpec,
  JobTerminalStatus,
  JobTrigger,
  ModelTier,
  RelayToClientFrame,
  SafeOutputProposal,
  SafeOutputType,
  ToolDescriptor,
  ToolRequestFrame,
  TrustTier,
} from './protocol.ts'
import type { PublishedOutput, SafeOutputsPublisher, TrustedStateAuthorOptions } from './publisher.ts'
import type { ReviewFacts } from './publisher/review-comment.ts'
import type { ZeroTouchEventInput } from './repo-policy.ts'
import type { ObserveShadowMarkerState, PartialReview, RepairLineageState, ReviewCapacityReason, ReviewRetry, ReviewRiskFlag, ReviewScoreBreakdown, WorkingStatus } from './review-format.ts'
import type { SkipDecision } from './skip-review.ts'
import type { AnyPulldTool, PulldToolExecutionResult, PulldToolRegistry } from './tools.ts'
import type { ArchitectureStatus, FourAxisClassification, JsonObject, Result, RiskLevel, TaskFailure, Usage } from './types.ts'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFile, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { evaluateMainHealthGate, fetchDefaultBranchHealth } from './action/baseline.ts'
import { describePlanLimit, formatResetTime, noteOnEarlierReview, stopOwnAutoMerge } from './action/plan-limit.ts'
import { refreshReviewLabel } from './action/refresh-label.ts'
import { createReviewLabels } from './action/review-labels.ts'
import { readPullRequestStatus, readReviewCi } from './action/review-status.ts'
import {
  buildAutoRepairPrompt,
  computeNextRepairLineage,
  DEFAULT_AUTO_MERGE_LABEL,
  evaluateAutoRepairHandoff,
  evaluatePostReviewGovernance,
  extractEffectivePreviousHeadline,
  extractEventMetadata,
  extractLabelNames,
  hasAutoMergeOptInLabel,
  hasBlockingReviewOutcome,
  hasPulldStateMarker,
  inferTriggerFromEvent,
  isBotGitHubActor,
  isTrustedCheckboxEditor,
  isTrustedCommentAuthor,
  isTrustedIssueLabeler,
  readEventPayload,
  renderDeterministicCommandReply,
  routeCheckRunEvent,
  ZERO_TOUCH_EVENTS,
} from './action/router.ts'
import {
  buildPatchPullRequestFiles,
  buildPullRequestDiffContext,
  capturePullRequestDiffText,
  collectPullRequestFilesFromGit,
  computeIncrementalReviewDiff,
  fetchHeadCiAssessment,
  fetchHeadCiStatus,
  fetchIssueTriageEase,
  fetchOpenBotPriorFindings,
  fetchPullRequestDiffFromGitHub,
  fetchPullRequestFiles,
  fetchRelatedWork,
  fetchRequiredContexts,
  findOpenPullRequestByHeadSha,
  formatStatePromptInstructions,
  inspectBotPrComments,
  isWorkspaceCheckedOutAtSha,
  loadStateIssue,
  toStateIssueJson,
  verifyPendingCiBlockedByGitHub,
} from './action/state.ts'
import {
  buildVerifyEnv,
  buildVerifyInvocation,
  computePatchVerifyFreezeKey,
  defaultVerifyPatch,
  ensureVerifyDependencies,
  normalizeActionBaseBranch,
  resolvePatchVerifyChain,
  resolveTrustedGitHubServerOrigin,
} from './action/verify.ts'
import {
  evaluateBuiltInRoutineGate,
  getDefaultMonitorAllowedTools,
  loadRepoToolModule,
  readRepoFilePinnedToBaseRef,
  resolveGitBaseRefCommit,
  runAutomationModule,
  runBuiltinAutomationModule,
} from './automation.ts'
import { resolveBuiltinAutomation } from './automations/index.ts'
import { closedBlockers } from './core/closing.ts'
import { notReviewedHeadline } from './core/render.ts'
import { replyQuestion } from './core/reply.ts'
import { blocksMerge } from './core/result.ts'
import { CLOSED_REMARKS_PROMPT, EARLIER_PROBLEMS_PROMPT, isUncheckedBlocker, openProblems, priorFindingContext, settleProblems, withOpenProblems } from './core/settle.ts'
import { encodeSealedSnapshot, formatSnapshotAad, sealBytes } from './crypto.ts'
import { MALFORMED_PROPOSALS_DIAGNOSTIC } from './drivers/proposals.ts'
import { detectFixForwardTarget, detectRevertTarget } from './finding-scope.ts'
import { verifyGitCommitRangeBinaryStatus } from './git-diff.ts'
import {
  createGitHubAppAuth,
  githubId,
  githubObject,
  parseRepositoryName,
} from './github-auth.ts'
import { parseGitHubCommand } from './github-commands.ts'
import { createGitHubRestHelper } from './github.ts'
import { classifyDeterministicIntentDelta } from './intent-delta.ts'
import { detectCheckedControls } from './interactive-controls.ts'
import { chooseAnotherProgram, readRefusal } from './job-refusal.ts'
import { licenseWarning, resolvePulldLicense, reviewBranding } from './license.ts'
import { machineEnv, withMachinePrograms } from './machine-program.ts'
import { allowsOutsideAuthor, isInsideAuthor, isKnownInsideAuthor, isOwnApp } from './outside-authors.ts'
import { PARTIAL_ANSWER_REASON, readUnreadParts, takePartialMark } from './partial-review.ts'
import {
  checkPrConformance,
  DISCLOSURE_LINE_PATTERN,
  fetchCommunityProfilePrTemplate,
  formatPrConformancePromptInstructions,
  formatPrPatchDisclosure,
  formatPrPatchPromptInstructions,
  isPrConformanceAuthorAllowed,
  loadRepoPrTemplate,
  PR_CONFORMANCE_DEFAULT_TEMPLATE,
  resolvePrConformanceAuthors,
} from './pr-conformance.ts'
import { BREAK_GLASS_INSTRUCTION, buildFourAxisClassifierPrompt, evaluateClassifierPolicy, resolveReviewClassification } from './presets/classifier.ts'
import { evaluateMergeRiskFloor } from './presets/merge-risk.ts'
import { selectEffectiveModelTier } from './presets/policy.ts'
import { detectImplementationDrift, isBlockingFinding, resolvePullRequestValue } from './presets/scoring.ts'
import { evaluateCveDependencyFastTrack, mergeFindingsPreferringStricter, shouldRunDedicatedSecurityPass } from './presets/security.ts'
import { probeBwrapAvailable } from './process-runner.ts'
import { POOL_NAME_PATTERN } from './profile.ts'
import { createProgressProjector, DEFAULT_PROGRESS_MIN_INTERVAL_MS } from './progress.ts'
import { containsNestedProposals } from './proposal-payload.ts'
import {
  clampAllowedOutputsForTrustTier,
  clampAllowedToolsForTrustTier,
  isValidGitBranchRef,
  isValidStateKey,
  isValidToolName,
  LONG_WAIT_MS,
  MAX_ALLOWED_TOOLS,
  MAX_SNAPSHOT_BYTES,
  MAX_TOOL_ERROR_CHARS,
  MAX_TOOL_OUTPUT_CHARS,
  MAX_VERIFY_OUTPUT_CHARS,
  normalizeStateKey,
  parseRelayToClientFrame,
  requiresReviewVerdict,
  UNTRUSTED_ALLOWED_OUTPUTS,
  VALID_BACKENDS,
  VALID_MODEL_TIERS,
  VALID_SAFE_OUTPUTS,
  VALID_TRIGGERS,
  VALID_TRUST_TIERS,
} from './protocol.ts'
import {
  createSafeOutputsPublisher,
  extractPatchPaths,
  isAuthorizedExistingPatchPr,
  isTrustedBotAuthor,
  MAX_STATE_ISSUE_PAGES,
  resolvePatchBranchName,
  validateProposalPolicy,
} from './publisher.ts'
import { closedContext, followRenames, keepApart, readClosed, readEarlierComment, readRenames, readReviewThreads, recallProblems } from './publisher/earlier.ts'
import { answerBox, memoryContext, readMemories } from './publisher/memory.ts'
import { readReplyThread } from './publisher/reply.ts'
import {
  autoMergeEligibilityInstruction,
  combineEffectiveRepoPulldConfigs,
  defaultRepoPulldConfig,
  describeUnknownSettings,
  gitHubPolicyReader,
  loadEffectiveRepoPulldConfig,
  loadEffectiveRepoPulldConfigFromReader,
  loadRepoPulldConfig,
  resolveZeroTouchDefaults,
  TRIAGE_TRIGGER_LABEL,
} from './repo-policy.ts'
import { reviewContext } from './review-context.ts'
import { fitReviewDiff, isGeneratedPath, LARGE_DIFF_CHARS, readingOrder } from './review-diff.ts'
import {
  describePartialReview,
  describeUnprovenRead,
  describeUnreadFiles,
  extractFindingSummaryByFingerprint,
  extractRepairLineage,
  extractReviewedBaseRef,
  extractReviewedBaseSha,
  extractReviewedSha,
  findingFingerprint,
  formatReviewFooter,
  hasRepairLineage,
  listUnreadParts,
  normalizeBranchRefName,
  problemId,
  readFinishedReview,
  readReviewResult,
  renderWorkingStatusComment,
  UNCHECKED_PROBLEM_LABEL,
} from './review-format.ts'
import { redactSecrets, scrubProposal, truncateOutput } from './scrubber.ts'
import { changesOnlyDocs, decideSkip, publishSkip } from './skip-review.ts'
import { buildStrippedSnapshot } from './snapshot.ts'
import {
  createBuiltinReadTools,
  createPulldToolRegistry,
  isReservedPlatformSecretKey,
  isValidToolSecretKey,
  scrubToolText,
  toToolDescriptor,
} from './tools.ts'
import { err, isJsonValue, isPlainObject, ok } from './types.ts'

export { buildVerifyEnv, buildVerifyInvocation, ensureVerifyDependencies, loadStateIssue }
export type {
  BuildVerifyEnvOptions,
  EnsureVerifyDependenciesOptions,
  LoadStateIssueOptions,
  StateIssueComment,
  StateIssueContext,
  VerifyExecutionInput,
  VerifyExecutionResult,
  VerifyRoundSummary,
}

const execFileAsync = promisify(execFile)

type PatchProposal = Extract<SafeOutputProposal, { type: 'propose_patch' }>
type HarnessIssueProposal = Extract<SafeOutputProposal, { type: 'report_harness_issue' }>

export interface ActionWebSocketOptions {
  headers?: Record<string, string>
}

export interface ActionWebSocket {
  readonly readyState: number
  send: (data: string) => void
  close: (code?: number, reason?: string) => void
  addEventListener: (type: 'open' | 'message' | 'close' | 'error', listener: (event: unknown) => void) => void
  removeEventListener?: (type: 'open' | 'message' | 'close' | 'error', listener: (event: unknown) => void) => void
}

export interface AgentTraceEntry {
  stream: string
  summary: string
}

export interface RunActionOptions {
  relayUrl: string
  /** Optional relay pool name forwarded via `x-pulld-pool` header and `?pool=` WS query param. */
  pool?: string
  repository: string
  headSha: string
  /** A person started this run of GitHub Actions again, so they want its result. */
  isRestarted?: boolean
  prompt?: string
  promptFile?: string
  trigger?: JobTrigger
  trustTier?: TrustTier
  agent?: AgentBackend
  model?: string
  modelTier?: ModelTier
  allowedOutputs?: readonly SafeOutputType[]
  allowedTools?: readonly string[]
  toolFiles?: readonly string[]
  toolSecrets?: Readonly<Record<string, string>>
  scriptEnv?: Readonly<Record<string, string>>
  toolRegistry?: PulldToolRegistry
  maxToolCalls?: number
  baseRef?: string
  /** Optional pinned base commit SHA expected across multi-pass PR reviews (fails closed if live base moved). */
  expectedBaseSha?: string
  baseRefIsLiteralBranch?: boolean
  prNumber?: number
  issueNumber?: number
  workspaceDir?: string
  skipSnapshot?: boolean
  contextJson?: JsonObject
  verifyCommand?: string
  /** When true (Plane 2 execution), require a configured verify command before publishing patches. */
  requireVerify?: boolean
  lazyVerifyDeps?: boolean
  requireBwrap?: boolean
  maxVerifyRounds?: number
  timeoutSec?: number
  maxTurns?: number
  waitForDaemonSec?: number
  queueWaitSec?: number
  priority?: number
  stateKey?: string
  idempotencyKey?: string
  metadata?: JsonObject
  dryRun?: boolean
  inlineFollowUps?: boolean
  allowPushToPrBranch?: boolean
  autoRepair?: boolean
  /** Set false to disable dispatching an isolated second security review turn. */
  dedicatedSecurityPass?: boolean
  /** Internal flag marking a recursive dedicated security pass turn so it never recurses. */
  isSecurityPass?: boolean
  requirePatchTargetPrNumber?: number
  postWorkingComment?: boolean
  eventName?: string
  eventPayload?: JsonObject
  runUrl?: string
  aiPolicyUrl?: string
  /** Optional offline Ed25519 white-label license key (`PULLD_LICENSE_KEY`). */
  licenseKey?: string
  /** Optional Ed25519 public key PEM override for verifying `licenseKey` in tests or private deployments. */
  licensePublicKeyPem?: string
  /** Optional daemon E2EE X25519 public key (`pulld_pk_v1.<base64url>`) for zero-knowledge snapshot encryption. */
  encryptionPublicKey?: string
  /** Minimum interval between live PR progress status updates in milliseconds (default 8000ms). */
  progressMinIntervalMs?: number
  /** Optional clock override for live progress projection (defaults to `Date.now`). */
  progressNow?: () => number
  automationScript?: string
  routine?: string
  protectedPaths?: readonly string[]
  privateDetails?: readonly string[]
  relayToken?: string
  oidcRequestUrl?: string
  oidcRequestToken?: string
  oidcAudience?: string
  githubToken?: string
  appPrivateKey?: string
  githubApiUrl?: string
  githubServerUrl?: string
  appAuth?: GitHubAppAuth
  identity?: PublisherIdentity
  /** Separate review publisher for read-only PR status replies. */
  statusReviewAppId?: number
  publisher?: SafeOutputsPublisher
  reportReview?: boolean
  summaryPath?: string
  maxReconnects?: number
  reconnectDelayMs?: number
  maxReconnectDelayMs?: number
  keepaliveIntervalMs?: number
  fetch?: typeof globalThis.fetch
  createWebSocket?: (url: string, options?: ActionWebSocketOptions) => ActionWebSocket
  runVerify?: (input: VerifyExecutionInput) => Promise<VerifyExecutionResult>
  onLog?: (line: string) => void
  signal?: AbortSignal
}

export interface AutoRepairRunSummary {
  jobId: string
  round: number
  maxRounds: number
  status: JobTerminalStatus | 'neutral' | 'error'
  pushedToPrBranch: boolean
  message?: string
  published: PublishedOutput[]
  verifyRounds: VerifyRoundSummary[]
}

export interface DeferredCompletionInfo {
  reason: string
  summary: string
}

/** A plan limit has its own text, with the time of the reset. */
const CAPACITY_CAUSES: Partial<Record<ReviewCapacityReason, string>> = {
  daemon_offline: 'the machine that runs reviews here is offline',
  daemon_busy: 'the machine that runs reviews here is busy',
  deferred: 'the machine that runs reviews here put it off',
}
/** What the first line of the comment does not say about a security check that stopped. */
function describeStoppedSecurityCheck(limit: PlanLimit | undefined, reason: ReviewCapacityReason | undefined): { cause?: string } {
  const cause = limit ? limit.partialReason.replace(/^The security check did not finish\. /, '') : reason && CAPACITY_CAUSES[reason]
  return cause ? { cause: `${cause.charAt(0).toUpperCase()}${cause.slice(1).replace(/\.$/, '')}.` } : {}
}

/** The label asks a person to look when no check passed, so the text must not be green either. */
function describeCi({ ci, checks, optional }: Awaited<ReturnType<typeof readReviewCi>>): ReportedChecks {
  return checks ?? { state: ci === 'passed' ? 'skipped' : ci === 'unverified' ? 'unread' : 'none', ...(optional?.length ? { optional } : {}) }
}
const UNREAD_PULL_REQUEST = 'The pull request could not be read again before the review.'
/** Why a machine put a review off, in the words of the comment. */
const DEFERRED_STATES: Record<string, WorkingStatus['state']> = { paused: 'paused', daily_budget: 'spent', plan_limit: 'limit' }
const DEFERRED_COMPLETION_MESSAGE_RE = /^\[pulld:deferred:([\w-]+)\]\s*(\S[\s\S]*)$/i

export function parseDeferredCompletionMessage(message: string | undefined): DeferredCompletionInfo | null {
  if (!message)
    return null
  const match = DEFERRED_COMPLETION_MESSAGE_RE.exec(message.trim())
  if (!match)
    return null
  const reason = match[1]!.toLowerCase()
  const summary = match[2]!.trim()
  if (!reason || !summary)
    return null
  return { reason, summary }
}

interface JobUsage {
  backend?: ConcreteAgentBackend
  usage?: Usage
}

interface FollowUpUsage {
  security?: JobUsage & { blockingOutcome: 'introduced' | 'unchanged' | 'incomplete' }
  repair?: JobUsage
}

export interface ActionRunResult {
  review?: ReviewReport
  jobId: string
  status: JobTerminalStatus | 'neutral'
  neutralReason?: Exclude<ReviewCapacityReason, 'provider_capacity'> | 'relay_unconfigured' | 'no_op'
  failureReason?: 'provider_capacity'
  /** The provider itself reported the limit. */
  limitConfirmed?: true
  /** ISO time when the provider limit resets, when the provider reports one. */
  retryAt?: string
  deferredReason?: string
  /** Says which text the review did not get, and why. */
  textLeftOut?: string
  backend?: ConcreteAgentBackend
  model?: string
  message?: string
  /** Usage for this job alone. */
  usage?: Usage
  /** Each entry represents an attempted follow-up, even when usage is unavailable. */
  followUpUsage?: FollowUpUsage
  verifyRounds: VerifyRoundSummary[]
  proposals: SafeOutputProposal[]
  published: PublishedOutput[]
  diffTruncated?: boolean
  diffComplete?: boolean
  autoRepair?: AutoRepairRunSummary
  shouldFail: boolean
}

export async function mintGitHubOidcToken(options: {
  requestUrl: string
  requestToken: string
  audience: string
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}): Promise<Result<string, TaskFailure>> {
  const fetchFn = options.fetch ?? globalThis.fetch
  let url: URL
  try {
    url = new URL(options.requestUrl)
  }
  catch {
    return err({ _tag: 'Configuration', message: 'Invalid ACTIONS_ID_TOKEN_REQUEST_URL.' })
  }
  url.searchParams.set('audience', options.audience)

  const response = await Promise.resolve().then(() => fetchFn(url.toString(), {
    method: 'GET',
    headers: {
      authorization: `Bearer ${options.requestToken}`,
      accept: 'application/json',
    },
    signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
  })).then(ok, () => err<TaskFailure>({
    _tag: 'Transient',
    message: 'Failed to contact GitHub Actions OIDC token endpoint.',
  }))
  if (response._tag === 'Err')
    return response
  if (!response.value.ok) {
    return err({
      _tag: 'Authorization',
      message: `GitHub Actions OIDC endpoint returned HTTP ${response.value.status}. Ensure id-token: write permission is granted.`,
    })
  }
  const body = await response.value.json().then(ok, () => err<TaskFailure>({
    _tag: 'Permanent',
    message: 'GitHub Actions OIDC endpoint returned invalid JSON.',
  }))
  if (body._tag === 'Err')
    return body
  if (!isPlainObject(body.value) || typeof body.value.value !== 'string' || body.value.value.trim().length === 0) {
    return err({
      _tag: 'Authorization',
      message: 'GitHub Actions OIDC response did not contain a token value.',
    })
  }
  return ok(body.value.value)
}

function toWebSocketBase(relayUrl: string): Result<string, TaskFailure> {
  let parsed: URL
  try {
    parsed = new URL(relayUrl)
  }
  catch {
    return err({ _tag: 'Configuration', message: `Invalid relayUrl: ${relayUrl}.` })
  }
  if (parsed.protocol === 'https:')
    parsed.protocol = 'wss:'
  else if (parsed.protocol === 'http:')
    parsed.protocol = 'ws:'
  else if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:')
    return err({ _tag: 'Configuration', message: `Unsupported relayUrl protocol: ${parsed.protocol}.` })
  return ok(parsed.toString().replace(/\/+$/, ''))
}

function relayOrigin(relayUrl: string): Result<string, TaskFailure> {
  try {
    return ok(new URL(relayUrl).origin)
  }
  catch {
    return err({ _tag: 'Configuration', message: `Invalid relayUrl: ${relayUrl}.` })
  }
}

function deduplicateFinalProposals(proposals: readonly SafeOutputProposal[]): SafeOutputProposal[] {
  const lastUpsertIndexByKey = new Map<string, number>()
  for (let i = 0; i < proposals.length; i++) {
    const proposal = proposals[i]!
    if (proposal.type === 'upsert_issue') {
      const key = normalizeStateKey(proposal.stateKey) || proposal.stateKey.trim()
      lastUpsertIndexByKey.set(key, i)
    }
  }
  return proposals.filter((proposal, index) => {
    if (proposal.type !== 'upsert_issue')
      return true
    const key = normalizeStateKey(proposal.stateKey) || proposal.stateKey.trim()
    return lastUpsertIndexByKey.get(key) === index
  })
}

function decodeWsMessageData(data: unknown): string | null {
  if (typeof data === 'string')
    return data
  if (Buffer.isBuffer(data))
    return data.toString('utf8')
  if (data instanceof ArrayBuffer)
    return Buffer.from(data).toString('utf8')
  if (ArrayBuffer.isView(data))
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
  return null
}

function parseRelayClientFrame(raw: string): RelayToClientFrame | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch {
    return null
  }
  return parseRelayToClientFrame(parsed)
}

const MAX_AGENT_TRACE_ENTRIES = 100
const MAX_AGENT_TRACE_BYTES = 12 * 1024
const MAX_AGENT_TRACE_LINE_CHARS = 400

function sanitizeHttpsRunUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl)
    return undefined
  const trimmed = rawUrl.trim()
  // eslint-disable-next-line no-control-regex
  if (!trimmed.startsWith('https://') || /[\u0000-\u001F\u007F\s]/.test(trimmed))
    return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    return undefined
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.length === 0 || parsed.username.length > 0 || parsed.password.length > 0)
    return undefined
  return trimmed
}

function cleanAgentTraceEntry(entry: AgentTraceEntry, privateDetails?: readonly string[]): AgentTraceEntry {
  const stream = entry.stream.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'log'
  const scrubbed = redactSecrets(
    entry.summary,
    privateDetails ? { privateDetails } : {},
  )
  const summary = scrubbed
    // eslint-disable-next-line no-control-regex
    .replaceAll(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    .replaceAll(/[\r\n]+/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .replaceAll('```', '\'\'\'')
    .trim()
    .slice(0, MAX_AGENT_TRACE_LINE_CHARS)
  return { stream, summary }
}

function renderAgentTraceDetails(
  trace: readonly AgentTraceEntry[],
  privateDetails?: readonly string[],
): string | undefined {
  if (trace.length === 0)
    return undefined
  const maxHeaderBytes = Buffer.byteLength('<details><summary>Agent trace (100 steps)</summary>\n\n````text\n', 'utf8')
  const footer = '\n````\n</details>'
  const footerBytes = Buffer.byteLength(footer, 'utf8')
  const budget = MAX_AGENT_TRACE_BYTES - maxHeaderBytes - footerBytes

  const lines: string[] = []
  let usedBytes = 0
  for (const rawEntry of trace) {
    if (lines.length >= MAX_AGENT_TRACE_ENTRIES)
      break
    const cleaned = cleanAgentTraceEntry(rawEntry, privateDetails)
    if (cleaned.summary.length === 0)
      continue
    const line = `[${cleaned.stream}] ${cleaned.summary}`
    const lineBytes = Buffer.byteLength(lines.length === 0 ? line : `\n${line}`, 'utf8')
    if (usedBytes + lineBytes > budget)
      break
    lines.push(line)
    usedBytes += lineBytes
  }

  if (lines.length === 0)
    return undefined
  const stepLabel = lines.length === 1 ? '1 step' : `${lines.length} steps`
  return `<details><summary>Agent trace (${stepLabel})</summary>\n\n\`\`\`\`text\n${lines.join('\n')}${footer}`
}

function sanitizeHarnessIssueText(text: string, privateDetails?: readonly string[], maxChars = 1_000): string {
  const scrubbed = redactSecrets(
    text,
    privateDetails && privateDetails.length > 0 ? { privateDetails } : {},
  )
  return scrubbed
    // eslint-disable-next-line no-control-regex
    .replaceAll(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    .replaceAll(/[\r\n]+/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars)
}

function renderHarnessIssuesDetails(
  issues: readonly HarnessIssueProposal[],
  privateDetails?: readonly string[],
): string | undefined {
  if (issues.length === 0)
    return undefined
  const lines = issues.map((issue) => {
    const summary = sanitizeHarnessIssueText(issue.summary, privateDetails, 500)
    const details = issue.details ? sanitizeHarnessIssueText(issue.details, privateDetails, 1_000) : ''
    return details
      ? `- \`${issue.category}\`: ${summary} (${details})`
      : `- \`${issue.category}\`: ${summary}`
  })
  return `### Harness Issues\n\n${lines.join('\n')}`
}

function reportedJobUsage(result: Result<ActionRunResult, TaskFailure>) {
  const backend = result._tag === 'Ok' ? result.value.backend : undefined
  const usage = result._tag === 'Ok' ? result.value.usage : result.error.usage
  return { ...(backend ? { backend } : {}), ...(usage ? { usage } : {}) }
}

function formatUsage(usage: Usage): string {
  const cached = usage.cachedInputTokens !== undefined ? ` (${usage.cachedInputTokens} cached)` : ''
  const cost = usage.costUsd !== null ? ` ($${usage.costUsd.toFixed(4)})` : ''
  return `${usage.inputTokens} in / ${usage.outputTokens} out${cached}${cost}`
}

function reviewUsageLines(primary: string | undefined, usage: Usage | undefined, followUps: FollowUpUsage): string[] {
  const jobs = [{ label: 'Primary', backend: primary, usage }]
  for (const [label, job] of Object.entries(followUps))
    jobs.push({ label: label === 'security' ? 'Security' : 'Repair', backend: job.backend, usage: job.usage })
  const lines = jobs.map(job =>
    [job.label, job.backend, job.usage ? formatUsage(job.usage) : 'Usage unavailable'].filter(Boolean).join(' · '))
  if (followUps.security) {
    const descriptions = {
      introduced: 'Security pass introduced a review blocker',
      unchanged: 'Security pass added no review blocker',
      incomplete: 'Security pass incomplete',
    }
    lines.push(descriptions[followUps.security.blockingOutcome])
  }
  const reports = jobs.flatMap(job => job.usage ?? [])
  if (reports.length === jobs.length) {
    const input = reports.reduce((sum, report) => sum + report.inputTokens, 0)
    const output = reports.reduce((sum, report) => sum + report.outputTokens, 0)
    lines.push(`Reported total · ${input} in / ${output} out`)
  }
  return lines
}

export function formatActionSummaryMarkdown(
  result: ActionRunResult,
  trace?: readonly AgentTraceEntry[],
): string {
  const lines: string[] = [
    '## Pulldemon Run Summary',
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Job ID | \`${result.jobId}\` |`,
    `| Status | **${result.status}**${result.neutralReason ? ` (${result.neutralReason})` : ''} |`,
  ]
  if (result.backend)
    lines.push(`| Backend | \`${result.backend}\`${result.model ? ` (\`${result.model}\`)` : ''} |`)
  if (result.textLeftOut)
    lines.push(`| Review context | ${result.textLeftOut} |`)
  if (result.verifyRounds.length > 0) {
    const passed = result.verifyRounds.filter(r => r.passed).length
    lines.push(`| Verify rounds | ${result.verifyRounds.length} (${passed} passed) |`)
  }
  if (result.autoRepair) {
    const pushedNote = result.autoRepair.pushedToPrBranch ? ', pushed fix to PR branch' : ''
    lines.push(`| Auto-repair | Round ${result.autoRepair.round}/${result.autoRepair.maxRounds} (**${result.autoRepair.status}**${pushedNote}) |`)
  }
  if (result.followUpUsage)
    lines.push(`| Usage | ${reviewUsageLines(result.backend, result.usage, result.followUpUsage).join('<br>')} |`)
  else if (result.usage)
    lines.push(`| Usage | ${formatUsage(result.usage)} |`)
  if (result.published.length > 0) {
    lines.push('', '### Published Outputs', '')
    for (const item of result.published) {
      switch (item.type) {
        case 'comment':
          lines.push(`- Comment #${item.id} (${item.updated ? 'updated' : 'created'})${item.url ? `: ${item.url}` : ''}`)
          break
        case 'post_review':
          lines.push(`- Review #${item.id}${item.url ? `: ${item.url}` : ''}`)
          break
        case 'reply_review_comment':
          lines.push(`- Review reply #${item.id} on PR #${item.prNumber} (comment #${item.commentId})${item.url ? `: ${item.url}` : ''}`)
          break
        case 'set_labels':
          lines.push(`- Labels on #${item.number}: +${item.added.length} / -${item.removed.length}`)
          break
        case 'create_issue':
          lines.push(`- Issue #${item.number} (${item.created ? 'created' : 'existing'})${item.url ? `: ${item.url}` : ''}`)
          break
        case 'upsert_issue':
          if (item.number > 0)
            lines.push(`- State issue #${item.number} (\`${item.stateKey}\`, ${item.action})${item.url ? `: ${item.url}` : ''}`)
          else
            lines.push(`- State issue \`${item.stateKey}\` (${item.action})`)
          break
        case 'propose_patch':
          if (item.pushedToPrBranch) {
            lines.push(`- Patch pushed to PR #${item.prNumber} on \`${item.branch}\`${item.url ? `: ${item.url}` : ''}`)
          }
          else {
            const baseSuffix = item.baseBranch && item.baseBranch !== 'main' && item.baseBranch !== 'master'
              ? ` -> \`${item.baseBranch}\``
              : ''
            lines.push(`- Patch PR #${item.prNumber} on \`${item.branch}\`${baseSuffix} (${item.draft ? 'draft' : 'ready'})${item.url ? `: ${item.url}` : ''}`)
          }
          break
        case 'enable_auto_merge':
          lines.push(`- Auto-merge on PR #${item.prNumber} (\`${item.mergeMethod}\`, ${item.enabled ? 'enabled' : 'disabled'})`)
          break
        case 'triage_issue': {
          const labelsPart = item.labels.length > 0 ? `, labels: ${item.labels.join(', ')}` : ''
          lines.push(`- Issue triage on #${item.issueNumber} (${item.updated ? 'updated' : 'created'}${labelsPart})${item.url ? `: ${item.url}` : ''}`)
          break
        }
        case 'update_pr':
          lines.push(`- PR #${item.prNumber} metadata (${item.updated ? 'updated' : 'unchanged'})${item.url ? `: ${item.url}` : ''}`)
          break
        case 'report_harness_issue': {
          const summary = sanitizeHarnessIssueText(item.summary, undefined, 500)
          const details = item.details ? sanitizeHarnessIssueText(item.details, undefined, 1_000) : ''
          lines.push(`- Harness issue (\`${item.category}\`): ${summary}${details ? `: ${details}` : ''}`)
          break
        }
      }
    }
  }
  const publishedHarnessCount = result.published.filter(item => item.type === 'report_harness_issue').length
  if (publishedHarnessCount === 0) {
    const harnessProposals = result.proposals.filter(
      (proposal): proposal is HarnessIssueProposal => proposal.type === 'report_harness_issue',
    )
    const harnessBlock = renderHarnessIssuesDetails(harnessProposals)
    if (harnessBlock)
      lines.push('', harnessBlock)
  }
  if (result.message)
    lines.push('', result.message)
  const traceBlock = trace && trace.length > 0 ? renderAgentTraceDetails(trace) : undefined
  if (traceBlock)
    lines.push('', traceBlock)
  lines.push('')
  return lines.join('\n')
}

async function writeSummaryIfConfigured(
  summaryPath: string | undefined,
  result: ActionRunResult,
  trace?: readonly AgentTraceEntry[],
): Promise<void> {
  if (!summaryPath || summaryPath.trim().length === 0)
    return
  await appendFile(summaryPath, formatActionSummaryMarkdown(result, trace), 'utf8').catch(() => {
    // Summary file writes are informational and must not fail the action.
  })
}

const MAX_RELAY_ERROR_DETAIL_CHARS = 300
const MAX_RELAY_ERROR_BODY_BYTES = 64 * 1024

async function readRelayError(
  response: Response,
  privateDetails?: readonly string[],
): Promise<{ code: string, detail: string | null } | null> {
  const rawText = await response.text().catch(() => {
    // Unreadable error response body falls back to HTTP status only.
    return ''
  })
  if (!rawText || rawText.length > MAX_RELAY_ERROR_BODY_BYTES)
    return null
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  }
  catch {
    // Non-JSON relay error body (for example proxy HTML) falls back to HTTP status only.
    return null
  }
  if (!isPlainObject(parsed))
    return null
  const errorObj = isPlainObject(parsed.error) ? parsed.error : null
  const rawMessage = typeof errorObj?.message === 'string'
    ? errorObj.message
    : typeof parsed.message === 'string'
      ? parsed.message
      : ''
  const rawCode = typeof errorObj?.code === 'string' ? errorObj.code : ''
  const cleanMessage = rawMessage
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleanMessage)
    return { code: rawCode, detail: null }
  const cleanCode = rawCode
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const combined = cleanCode ? `[${cleanCode}] ${cleanMessage}` : cleanMessage
  const scrubbed = redactSecrets(
    combined,
    privateDetails && privateDetails.length > 0 ? { privateDetails } : {},
  )
  const detail = scrubbed.length <= MAX_RELAY_ERROR_DETAIL_CHARS
    ? scrubbed
    : `${scrubbed.slice(0, MAX_RELAY_ERROR_DETAIL_CHARS - 1).trimEnd()}…`
  return { code: rawCode, detail }
}

function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted)
      return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

const SNAPSHOT_UPLOAD_RETRY_DELAYS_MS = [1_000, 3_000]

/**
 * A gateway can fail once, or time out after the relay stored the snapshot. The relay never replaces a stored
 * snapshot, so each try needs its own address.
 */
async function uploadSnapshot(options: {
  snapshotId: string
  endpoint: (snapshotId: string) => string
  send: (endpoint: string) => Promise<Response>
  signal: AbortSignal | undefined
  log: (message: string) => void
}): Promise<Result<{ endpoint: string, response: Response }>> {
  const signal = options.signal ?? new AbortController().signal
  // A gateway that never answers can hold each try for minutes. Leave time to post a finished review.
  const retryUntil = Date.now() + 120_000
  for (let attempt = 0; ; attempt++) {
    const endpoint = options.endpoint(attempt === 0 ? options.snapshotId : `${options.snapshotId}-${attempt + 1}`)
    const sent = await Promise.resolve().then(() => options.send(endpoint)).then(ok, () => err<TaskFailure>({
      _tag: 'Transient',
      message: 'Failed to upload stripped snapshot to relay.',
    }))
    const status = sent._tag === 'Ok' ? sent.value.status : undefined
    const delayMs = SNAPSHOT_UPLOAD_RETRY_DELAYS_MS[attempt]
    if (delayMs !== undefined && Date.now() < retryUntil && !signal.aborted && (status === undefined || [502, 503, 504].includes(status))) {
      options.log(`[pulld] system: Snapshot upload failed (${status === undefined ? 'network error' : `HTTP ${status}`}). Trying again in ${delayMs / 1000}s.`)
      await waitForRetry(delayMs, signal)
      if (!signal.aborted)
        continue
    }
    return sent._tag === 'Ok' ? ok({ endpoint, response: sent.value }) : sent
  }
}

async function registerRelayJob(options: {
  send: (signal: AbortSignal) => Promise<Response>
  timeoutSec: number
  signal: AbortSignal | undefined
  privateDetails: readonly string[]
  log: (message: string) => void
}): Promise<Result<Response, TaskFailure & { conclusion: 'failure' | 'neutral', githubDown?: { retryAt?: string } }>> {
  const budgetMs = Math.max(1, Math.floor(Math.min(options.timeoutSec, 30) * 1000))
  const deadline = Date.now() + budgetMs
  // Limit retry scheduling only. The relay may already have accepted an in-flight POST.
  const signal = options.signal ?? new AbortController().signal
  for (let attempt = 0; ; attempt++) {
    let response: Response
    try {
      signal.throwIfAborted()
      response = await options.send(signal)
    }
    catch {
      if (options.signal?.aborted)
        return err({ _tag: 'Permanent', conclusion: 'neutral', message: 'Relay job registration was cancelled.' })
      return err({
        _tag: 'Transient',
        conclusion: attempt > 0 ? 'failure' : 'neutral',
        message: 'Failed to register job with relay.',
      })
    }
    if (response.ok || response.status === 503)
      return ok(response)

    const failure = await readRelayError(response, options.privateDetails)
    const githubUnavailable = response.status === 502 && failure?.code === 'github_unavailable'
    const retryAfter = response.headers.get('retry-after')
    if (githubUnavailable) {
      const delayMs = retryAfter && /^[1-9]\d*$/.test(retryAfter) ? Number(retryAfter) * 1000 : 0
      const retryAt = Date.now() + delayMs
      if (attempt === 0 && delayMs > 0 && retryAt < deadline) {
        options.log(`[pulld] system: GitHub could not verify the pull request. Retrying registration in ${retryAfter}s.`)
        await waitForRetry(delayMs, signal)
        if (Date.now() < deadline)
          continue
      }
      // Never copy relay-provided prose into GitHub comments or check summaries.
      const resets = delayMs <= 86_400_000 ? formatResetTime(new Date(retryAt).toISOString()) : undefined
      return err({
        _tag: 'Transient',
        conclusion: 'failure',
        githubDown: resets ? { retryAt: resets } : {},
        message: `[github_unavailable] GitHub could not verify the pull request. Rerun the workflow ${resets ? `after ${resets}` : 'later'}.`,
      })
    }
    const status = response.status
    return err({
      _tag: status >= 500 ? 'Transient' : status === 401 || status === 403 ? 'Authorization' : 'Permanent',
      conclusion: attempt > 0 ? 'failure' : 'neutral',
      message: failure?.detail
        ? `Relay job registration failed with HTTP ${status}: ${failure.detail}`
        : `Relay job registration failed with HTTP ${status}.`,
    })
  }
}

export async function runAction(options: RunActionOptions): Promise<Result<ActionRunResult, TaskFailure>> {
  return runActionWithContext(options)
}

// Only the primary pass can supply these inputs. Never accept them from job metadata.
interface PreparedReview {
  repository: string
  prNumber: number
  baseSha: string
  headSha: string
  fileList: ReviewFileList
  patch: CapturedPullRequestDiff
}

async function runActionWithContext(options: RunActionOptions, generated?: PullRequestDiffContext, prepared?: PreparedReview): Promise<Result<ActionRunResult, TaskFailure>> {
  const fetchFn = options.fetch ?? globalThis.fetch
  const log = options.onLog ?? ((line: string) => {
    process.stdout.write(`${line}\n`)
  })
  const parsedRepo = parseRepositoryName(options.repository)
  if (parsedRepo._tag === 'Err')
    return parsedRepo

  const relayBase = options.relayUrl.trim().replace(/\/+$/, '')
  const originResult = relayOrigin(relayBase)
  if (originResult._tag === 'Err')
    return originResult
  const wsBaseResult = toWebSocketBase(relayBase)
  if (wsBaseResult._tag === 'Err')
    return wsBaseResult

  const rawPool = options.pool?.trim()
  let effectivePool: string | undefined
  if (rawPool !== undefined && rawPool.length > 0) {
    if (!POOL_NAME_PATTERN.test(rawPool))
      return err({ _tag: 'Configuration', message: 'Invalid pool name. Use 1 to 64 letters, digits, dots, underscores, or hyphens.' })
    effectivePool = rawPool
  }

  if (options.priority !== undefined && (!Number.isSafeInteger(options.priority) || options.priority < -1000 || options.priority > 1000))
    return err({ _tag: 'Configuration', message: 'priority must be an integer between -1000 and 1000.' })

  const rawStateKey = options.stateKey ? normalizeStateKey(options.stateKey) : ''
  const stateKey = rawStateKey && rawStateKey !== 'none' ? rawStateKey : undefined
  if (stateKey !== undefined && !isValidStateKey(stateKey))
    return err({ _tag: 'Configuration', message: `Invalid stateKey: "${options.stateKey ?? ''}".` })

  const derivedAppAuth = options.appAuth ?? (
    options.identity?.appId && options.identity?.privateKey
      ? createGitHubAppAuth({
          appId: options.identity.appId,
          privateKey: options.identity.privateKey,
          fetch: fetchFn,
          ...(options.githubApiUrl ? { apiUrl: options.githubApiUrl } : {}),
        })
      : undefined
  )
  const actionPrivateDetails: string[] = []
  const addActionPrivateDetail = (value: string | undefined): void => {
    const trimmed = value?.trim()
    if (trimmed && trimmed.length >= 4 && !actionPrivateDetails.includes(trimmed))
      actionPrivateDetails.push(trimmed)
  }
  for (const detail of options.privateDetails ?? [])
    addActionPrivateDetail(detail)
  addActionPrivateDetail(options.githubToken)
  addActionPrivateDetail(options.appPrivateKey)
  addActionPrivateDetail(options.identity?.privateKey)
  addActionPrivateDetail(options.relayToken)
  addActionPrivateDetail(options.oidcRequestToken)
  if (options.toolSecrets) {
    for (const secretValue of Object.values(options.toolSecrets))
      addActionPrivateDetail(secretValue)
  }
  const currentScrubOpts = () => (actionPrivateDetails.length > 0 ? { privateDetails: actionPrivateDetails } : {})
  const repoPath = `/repos/${encodeURIComponent(parsedRepo.value.owner)}/${encodeURIComponent(parsedRepo.value.name)}`
  const hasGitHubAuth = Boolean(derivedAppAuth || options.githubToken?.trim())
  const githubHelper = createGitHubRestHelper({
    repository: options.repository,
    ...(options.githubToken ? { token: options.githubToken } : {}),
    ...(derivedAppAuth ? { appAuth: derivedAppAuth } : {}),
    ...(options.githubApiUrl ? { apiUrl: options.githubApiUrl } : {}),
    fetch: fetchFn,
    fallbackToTokenOnReadError: true,
    ...(options.signal ? { signal: options.signal } : {}),
  })
  const githubRest = githubHelper.request

  const askGitHub = async (query: string, variables: Record<string, unknown>) => {
    const read = await githubRest('review', '/graphql', { method: 'POST', body: { query, variables } })
    return read._tag === 'Ok' ? ok(githubObject(githubObject(read.value.data)?.data)) : read
  }
  const readThreads = async (number: number) => readReviewThreads(askGitHub, { owner: parsedRepo.value.owner, name: parsedRepo.value.name, number })

  const isDedicatedBotLogin = (login: string): boolean => {
    const normalized = login.trim().toLowerCase()
    return normalized.endsWith('[bot]') && normalized !== 'github-actions[bot]'
  }
  let resolvedIdentity: PublisherIdentity | undefined = options.identity
  let resolvedIdentityIsVerifiedBot = Boolean(
    options.identity?.actorLogin && isDedicatedBotLogin(options.identity.actorLogin),
  )
  let botIdentityLookupAttempted = false
  const ensureBotIdentityResolved = async (): Promise<void> => {
    if (botIdentityLookupAttempted)
      return
    botIdentityLookupAttempted = true
    if (options.identity?.actorLogin?.trim())
      return
    if (derivedAppAuth) {
      const appIdentity = await derivedAppAuth.identity(options.signal).catch(() =>
        err<TaskFailure>({ _tag: 'Transient', message: 'GitHub App identity lookup failed.' }),
      )
      if (appIdentity._tag === 'Ok') {
        const slug = appIdentity.value.slug.trim()
        if (slug.length > 0) {
          const actorLogin = slug.toLowerCase().endsWith('[bot]') ? slug : `${slug}[bot]`
          resolvedIdentity = {
            ...(resolvedIdentity ?? {}),
            actorLogin,
          }
          resolvedIdentityIsVerifiedBot = isDedicatedBotLogin(actorLogin)
        }
      }
      return
    }
    if (!options.githubToken?.trim())
      return
    const userRes = await githubRest('read', '/user')
    if (userRes._tag === 'Ok' && userRes.value.status === 200) {
      const userObj = githubObject(userRes.value.data)
      const login = typeof userObj?.login === 'string' ? userObj.login.trim() : ''
      if (login.length > 0) {
        resolvedIdentity = {
          ...(options.identity ?? {}),
          actorLogin: login,
        }
        resolvedIdentityIsVerifiedBot = userObj?.type === 'Bot' && isDedicatedBotLogin(login)
      }
    }
    // Best-effort: GITHUB_TOKEN installation tokens cannot call /user and default to github-actions[bot].
  }

  const getTrustOptions = (): TrustedStateAuthorOptions => {
    const trustAppId = derivedAppAuth?.appId ?? resolvedIdentity?.appId
    return {
      ...(resolvedIdentity?.actorLogin ? { actorLogin: resolvedIdentity.actorLogin } : {}),
      ...(trustAppId !== undefined ? { appId: trustAppId } : {}),
    }
  }

  // Load repository `.pulld.yaml` defaults (best-effort fallback to balanced defaults).
  // Pin to baseRef (or PR base / default branch) whenever available so PR checkouts cannot self-authorize policy.
  const createGitHubPolicyFileReader = (commitSha: string) => gitHubPolicyReader(githubHelper, repoPath, commitSha)

  const payloadPrForPolicy = githubObject(options.eventPayload?.pull_request)
  const payloadIssueForPolicy = githubObject(options.eventPayload?.issue)
  const normalizedEventNameForPolicy = options.eventName?.trim().toLowerCase()
  const isPrPolicyTarget = options.trigger === 'pr_review'
    || options.prNumber !== undefined
    || payloadPrForPolicy !== null
    || normalizedEventNameForPolicy === 'pull_request'
    || normalizedEventNameForPolicy === 'pull_request_target'
    || normalizedEventNameForPolicy === 'pull_request_review_comment'
    || Boolean(payloadIssueForPolicy && githubObject(payloadIssueForPolicy.pull_request))
  const payloadBaseRef = typeof githubObject(payloadPrForPolicy?.base)?.ref === 'string'
    ? (githubObject(payloadPrForPolicy?.base)!.ref as string).trim() || undefined
    : undefined
  const rawPayloadBaseSha = typeof githubObject(payloadPrForPolicy?.base)?.sha === 'string'
    ? (githubObject(payloadPrForPolicy?.base)!.sha as string).trim()
    : ''
  const payloadBaseSha = /^[0-9a-f]{40}$/i.test(rawPayloadBaseSha) ? rawPayloadBaseSha : undefined
  const payloadDefaultBranch = isPlainObject(options.eventPayload?.repository) && typeof options.eventPayload.repository.default_branch === 'string'
    ? options.eventPayload.repository.default_branch.trim() || undefined
    : undefined
  const trimmedOptionsBaseRef = options.baseRef?.trim() || undefined
  const explicitPolicyBaseRef = trimmedOptionsBaseRef || payloadBaseRef
  const effectivePolicyBaseRef = explicitPolicyBaseRef || payloadDefaultBranch
  const policyBaseRefIsLiteralBranch = options.baseRefIsLiteralBranch ?? (
    effectivePolicyBaseRef !== undefined && (
      trimmedOptionsBaseRef === undefined
      || trimmedOptionsBaseRef === payloadBaseRef
      || trimmedOptionsBaseRef === payloadDefaultBranch
    )
  )
  const effectivePolicyBaseBranch = effectivePolicyBaseRef
    ? (policyBaseRefIsLiteralBranch ? effectivePolicyBaseRef.trim() : normalizeBranchRefName(effectivePolicyBaseRef))
    : undefined
  const explicitPolicyBaseBranch = explicitPolicyBaseRef
    ? (policyBaseRefIsLiteralBranch ? explicitPolicyBaseRef.trim() : normalizeBranchRefName(explicitPolicyBaseRef))
    : undefined
  const rawExpectedBaseSha = options.expectedBaseSha?.trim() ?? ''
  const verifiedExpectedBaseShaOption = /^[0-9a-f]{40}$/i.test(rawExpectedBaseSha) ? rawExpectedBaseSha : undefined
  const verifiedPayloadBaseSha = verifiedExpectedBaseShaOption
    ?? (payloadBaseSha && (!payloadBaseRef || !explicitPolicyBaseBranch || payloadBaseRef === explicitPolicyBaseBranch)
      ? payloadBaseSha
      : undefined)
  let repoConfig = defaultRepoPulldConfig()
  let repoConfigPinnedToBaseRef = false
  let verifiedPolicyBaseSha: string | undefined
  let verifiedPrBaseSha: string | undefined = verifiedPayloadBaseSha
  if (options.workspaceDir) {
    if (verifiedPayloadBaseSha !== undefined) {
      let pinnedCommitConfig = await loadRepoPulldConfig(options.workspaceDir, undefined, { commitSha: verifiedPayloadBaseSha })
      if (pinnedCommitConfig._tag === 'Err' && hasGitHubAuth)
        pinnedCommitConfig = await loadEffectiveRepoPulldConfigFromReader([], createGitHubPolicyFileReader(verifiedPayloadBaseSha))
      if (pinnedCommitConfig._tag === 'Ok') {
        repoConfig = pinnedCommitConfig.value
        repoConfigPinnedToBaseRef = true
        verifiedPolicyBaseSha = verifiedPayloadBaseSha
      }
      else {
        log(`[pulld] system: Warning: failed to load .pulld.yaml from verified PR base commit ${verifiedPayloadBaseSha.slice(0, 7)} (${pinnedCommitConfig.error.message}) Falling back without enforce authorization.`)
        if (effectivePolicyBaseRef) {
          const branchConfig = await loadRepoPulldConfig(
            options.workspaceDir,
            effectivePolicyBaseRef,
            policyBaseRefIsLiteralBranch ? { literalBranchName: true } : undefined,
          )
          if (branchConfig._tag === 'Ok') {
            repoConfig = branchConfig.value
            repoConfigPinnedToBaseRef = true
          }
        }
      }
    }
    else if (effectivePolicyBaseRef !== undefined) {
      const loadedConfig = await loadRepoPulldConfig(
        options.workspaceDir,
        effectivePolicyBaseRef,
        policyBaseRefIsLiteralBranch ? { literalBranchName: true } : undefined,
      )
      if (loadedConfig._tag === 'Ok') {
        repoConfig = loadedConfig.value
        repoConfigPinnedToBaseRef = true
      }
      else {
        log(`[pulld] system: Warning: failed to load .pulld.yaml (${loadedConfig.error.message}) Falling back to default policy.`)
      }
    }
    else if (!isPrPolicyTarget) {
      const loadedConfig = await loadRepoPulldConfig(options.workspaceDir)
      if (loadedConfig._tag === 'Ok')
        repoConfig = loadedConfig.value
      else
        log(`[pulld] system: Warning: failed to load .pulld.yaml (${loadedConfig.error.message}) Falling back to default policy.`)
    }
  }

  const repoPolicyTrusted = !options.workspaceDir || repoConfigPinnedToBaseRef
  if (repoConfig.classifierMode === 'enforce' && (!repoPolicyTrusted || (verifiedPayloadBaseSha !== undefined && verifiedPolicyBaseSha !== verifiedPayloadBaseSha))) {
    repoConfig = { ...repoConfig, classifierMode: 'observe' }
    log('[pulld] system: Clamping classifierMode from enforce to observe because .pulld.yaml was not loaded from the verified PR base commit.')
  }
  let automationVerifyCommand: string | undefined
  let automationAgent: AgentBackend | undefined
  let automationModel: string | undefined
  let automationAllowedOutputsExplicit = false
  let zeroTouchPromptInput: Omit<ZeroTouchEventInput, 'config'> | undefined
  let effectiveVerifyCommand = options.verifyCommand?.trim() || repoConfig.verify || undefined
  let effectiveInlineFollowUps = options.inlineFollowUps ?? repoConfig.inlineFollowUps ?? false
  let effectiveAllowPushToPrBranch = (repoPolicyTrusted && repoConfig.allowPushToPrBranch === false)
    ? false
    : (options.allowPushToPrBranch ?? (repoPolicyTrusted ? repoConfig.allowPushToPrBranch : undefined) ?? false)
  let effectiveAutoRepair = (repoPolicyTrusted && repoConfig.autoRepair === false)
    ? false
    : (options.autoRepair ?? (repoPolicyTrusted ? repoConfig.autoRepair : undefined) ?? false)
  let allowPushForAutoRepair = (repoPolicyTrusted && repoConfig.allowPushToPrBranch === false)
    ? false
    : (options.allowPushToPrBranch ?? (repoPolicyTrusted ? repoConfig.allowPushToPrBranch : undefined) ?? false)
  let verifyForAutoRepair = options.verifyCommand?.trim() || (repoPolicyTrusted ? repoConfig.verify : undefined) || undefined
  // Only the root policy on the base branch can let outside text in.
  const outsideAuthors = repoPolicyTrusted ? repoConfig.outsideAuthors : undefined
  let effectiveAgent: AgentBackend = (options.agent && options.agent !== 'auto')
    ? options.agent
    : (repoConfig.agent ?? options.agent ?? 'auto')
  let effectiveModel = options.model?.trim() || repoConfig.model || undefined
  const refreshPolicyDerivedOptions = (trusted: boolean): void => {
    effectiveVerifyCommand = options.verifyCommand?.trim() || automationVerifyCommand || repoConfig.verify || undefined
    effectiveInlineFollowUps = options.inlineFollowUps ?? repoConfig.inlineFollowUps ?? false
    effectiveAllowPushToPrBranch = (trusted && repoConfig.allowPushToPrBranch === false)
      ? false
      : (options.allowPushToPrBranch ?? (trusted ? repoConfig.allowPushToPrBranch : undefined) ?? false)
    effectiveAutoRepair = (trusted && repoConfig.autoRepair === false)
      ? false
      : (options.autoRepair ?? (trusted ? repoConfig.autoRepair : undefined) ?? false)
    allowPushForAutoRepair = (trusted && repoConfig.allowPushToPrBranch === false)
      ? false
      : (options.allowPushToPrBranch ?? (trusted ? repoConfig.allowPushToPrBranch : undefined) ?? false)
    verifyForAutoRepair = options.verifyCommand?.trim() || automationVerifyCommand || (trusted ? repoConfig.verify : undefined) || undefined
    effectiveAgent = automationAgent
      ?? ((options.agent && options.agent !== 'auto') ? options.agent : undefined)
      ?? repoConfig.agent
      ?? options.agent
      ?? 'auto'
    effectiveModel = automationModel || options.model?.trim() || repoConfig.model || undefined
  }
  const mergedProtectedPaths = [...new Set([
    ...(options.protectedPaths ?? []),
    ...(repoConfig.protectedPaths ?? []),
  ])]
  let effectiveProtectedPaths = mergedProtectedPaths.length > 0 ? mergedProtectedPaths : undefined
  const effectivePostWorkingComment = options.postWorkingComment !== false
  const safeRunUrl = sanitizeHttpsRunUrl(options.runUrl)
  const effectivePolicyUrl = options.aiPolicyUrl?.trim() || repoConfig.aiPolicyUrl || undefined

  const jobId = `job-${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const normalizedEventName = options.eventName?.trim().toLowerCase()
  const eventPayload = options.eventPayload
  const eventAction = typeof eventPayload?.action === 'string' ? eventPayload.action.trim().toLowerCase() : undefined
  const payloadIssue = githubObject(eventPayload?.issue)
  const payloadPr = githubObject(eventPayload?.pull_request)
  const payloadComment = githubObject(eventPayload?.comment)
  const payloadIssueNumber = githubId(payloadIssue?.number) ? payloadIssue.number : undefined
  const isPayloadPrComment = Boolean(payloadIssue && githubObject(payloadIssue.pull_request))
  let effectivePrNumber = options.prNumber ?? (githubId(payloadPr?.number) ? payloadPr.number : (isPayloadPrComment ? payloadIssueNumber : undefined))
  const effectiveIssueNumber = options.issueNumber ?? (!isPayloadPrComment ? payloadIssueNumber : undefined)
  const commentTargetNumber = effectivePrNumber ?? effectiveIssueNumber ?? payloadIssueNumber
  let resolvedCheckRunPr: Record<string, unknown> | null = null
  let checkRunHeadIsFork = false
  // Required status checks on the PR base branch gate head CI. An unknown base keeps CI pending.
  const readCiRequiredContexts = async (): Promise<RequiredContextsRead> => {
    let prBase = [payloadPr, resolvedCheckRunPr].map(pr => githubObject(pr?.base)?.ref).find(ref => typeof ref === 'string' && ref.trim().length > 0)
    if (prBase === undefined && effectivePrNumber !== undefined) {
      const prRes = await githubRest('read', `${repoPath}/pulls/${effectivePrNumber}`)
      prBase = prRes._tag === 'Ok' ? githubObject(githubObject(prRes.value.data)?.base)?.ref : undefined
    }
    return fetchRequiredContexts(repoPath, typeof prBase === 'string' ? prBase : undefined, githubHelper)
  }

  const returnNeutralNoOp = async (message: string, review?: ReviewReport): Promise<Result<ActionRunResult, TaskFailure>> => {
    const neutral: ActionRunResult = {
      jobId,
      status: 'neutral',
      neutralReason: 'no_op',
      ...(review ? { review } : {}),
      message,
      verifyRounds: [],
      proposals: [],
      published: [],
      shouldFail: false,
    }
    log(`[pulld] system: ${message}`)
    await writeSummaryIfConfigured(options.summaryPath, neutral)
    return ok(neutral)
  }

  let effectivePrompt = options.prompt?.trim() ?? ''
  let resolvedTrigger: JobTrigger | undefined = options.trigger
  let resolvedOutputs: readonly SafeOutputType[] | undefined = options.allowedOutputs && options.allowedOutputs.length > 0
    ? options.allowedOutputs
    : undefined
  let effectivePriority = options.priority
  let effectiveContextJson: JsonObject | undefined = options.contextJson ? { ...options.contextJson } : undefined
  let forceFullReview = false
  let outsideIssue = false
  let textLeftOut: string | undefined
  let leftOutNote: string | undefined
  let skipRefused: string | undefined
  const authorSource = { owner: parsedRepo.value.owner, repoPath, github: hasGitHubAuth ? githubHelper : undefined }

  // With a personal token, our comment belongs to a person, so GitHub starts a run for it. That run would answer itself.
  if (eventAction === 'created' && typeof payloadComment?.body === 'string' && /^<!-- pulld:[^>]+-->\s*$/m.test(payloadComment.body))
    return returnNeutralNoOp('Ignoring a comment by Pulldemon itself. Exiting neutrally.')

  // Zero-LLM `@pulld` command router & 1-click checkbox router on `issue_comment` when prompt is empty.
  if (normalizedEventName === 'issue_comment' && effectivePrompt.length === 0) {
    const commentBody = typeof payloadComment?.body === 'string' ? payloadComment.body : ''
    if (eventAction === 'edited') {
      if (!payloadComment)
        return returnNeutralNoOp('Ignoring edited comment not owned by Pulldemon bot. Exiting neutrally.')

      const changesObj = githubObject(eventPayload?.changes)
      const bodyChanges = githubObject(changesObj?.body)
      const beforeBody = typeof bodyChanges?.from === 'string' ? bodyChanges.from : ''
      const checkedControls = detectCheckedControls(beforeBody, commentBody)
      if (checkedControls.length === 0)
        return returnNeutralNoOp('Comment edit did not check a Pulldemon action control. Exiting neutrally.')

      await ensureBotIdentityResolved()
      if (!isTrustedBotAuthor(payloadComment, getTrustOptions()))
        return returnNeutralNoOp('Ignoring edited comment not owned by Pulldemon bot. Exiting neutrally.')

      const trustedEditor = eventPayload
        ? await isTrustedCheckboxEditor(eventPayload, parsedRepo.value.owner, repoPath, hasGitHubAuth, githubHelper)
        : false
      if (!trustedEditor)
        return returnNeutralNoOp('Ignoring interactive control check from non-maintainer actor. Exiting neutrally.')

      const control = checkedControls[0]!
      if (control.kind === 'fix') {
        const parts = [
          `Fix the review finding matching fingerprint \`${control.fingerprint}\` with the smallest clean change and targeted tests.`,
        ]
        if (effectiveVerifyCommand)
          parts.push(`Verify with "${effectiveVerifyCommand}".`)
        parts.push('Emit the verified patch using propose_patch, or explain any blocker using comment.')
        effectivePrompt = parts.join(' ')
        resolvedOutputs = resolvedOutputs ?? ['propose_patch', 'comment']
        resolvedTrigger = resolvedTrigger ?? 'repair'
        effectivePriority = effectivePriority ?? 15
        effectiveContextJson = {
          ...(effectiveContextJson ?? {}),
          interactiveControl: { kind: 'fix', fingerprint: control.fingerprint },
        }
      }
      else if (control.kind === 'implement-plan') {
        const parts = [
          'Implement the approved plan from this issue with a focused, minimal change and targeted tests.',
        ]
        if (effectiveVerifyCommand)
          parts.push(`Verify with "${effectiveVerifyCommand}".`)
        parts.push('Open a pull request using propose_patch, or report any blocking ambiguity via comment.')
        effectivePrompt = parts.join(' ')
        resolvedOutputs = resolvedOutputs ?? ['propose_patch', 'comment']
        resolvedTrigger = resolvedTrigger ?? (isPayloadPrComment ? 'repair' : 'issue_opened')
        effectivePriority = effectivePriority ?? 10
        effectiveContextJson = {
          ...(effectiveContextJson ?? {}),
          interactiveControl: { kind: 'implement-plan' },
        }
      }
      else if (control.kind === 'file-issue') {
        const findingDetails = extractFindingSummaryByFingerprint(commentBody, control.fingerprint, options.repository)
        const issueTitle = findingDetails
          ? `Follow-up: ${findingDetails.summary}`.slice(0, 256)
          : `Follow-up finding (${control.fingerprint.slice(0, 12)})`
        const issueBodyLines: string[] = [
          ...(findingDetails?.summary ? [`**Finding:** ${findingDetails.summary}`] : []),
          ...(findingDetails?.location ? [`**Location:** ${findingDetails.location}`] : []),
          ...(findingDetails?.fix ? [`**Suggested fix:** ${findingDetails.fix}`] : []),
          ...(effectivePrNumber !== undefined ? [`**Source:** PR #${effectivePrNumber}`] : []),
          `**Fingerprint:** \`${control.fingerprint}\``,
        ]
        const publishedItems: PublishedOutput[] = []
        if (hasGitHubAuth && !options.dryRun) {
          const issuePublisher = createSafeOutputsPublisher({
            repository: options.repository,
            allowedOutputs: ['create_issue'],
            ...(options.githubToken ? { token: options.githubToken } : {}),
            ...(derivedAppAuth ? { appAuth: derivedAppAuth } : {}),
            ...(resolvedIdentity ? { identity: resolvedIdentity } : {}),
            ...(actionPrivateDetails.length > 0 ? { privateDetails: actionPrivateDetails } : {}),
            idempotencyKey: `followup-${control.fingerprint}`,
            fetch: fetchFn,
            ...(options.githubApiUrl ? { apiUrl: options.githubApiUrl } : {}),
          })
          const createdRes = await issuePublisher.publish({
            type: 'create_issue',
            title: issueTitle,
            body: issueBodyLines.join('\n\n'),
          }, options.signal)
          if (createdRes._tag === 'Err')
            return createdRes
          publishedItems.push(createdRes.value)
          if (createdRes.value.type === 'create_issue' && commentTargetNumber !== undefined) {
            const issueNum = createdRes.value.number
            const issueUrl = createdRes.value.url
            const filedLine = issueUrl
              ? `🟣 **Filed** · #${issueNum} (${issueUrl})`
              : `🟣 **Filed** · #${issueNum}`
            const posted = await githubRest('comment', `${repoPath}/issues/${commentTargetNumber}/comments`, {
              method: 'POST',
              body: {
                body: `${filedLine}\n\n${formatReviewFooter({
                  disclosure: options.identity?.disclosure ?? 'Pulldemon interactive control',
                  ...(safeRunUrl ? { runUrl: safeRunUrl } : {}),
                  ...(effectivePolicyUrl ? { policyUrl: effectivePolicyUrl } : {}),
                  includeMergeNote: false,
                })}`,
              },
            })
            if (posted._tag === 'Ok') {
              const obj = githubObject(posted.value.data)
              const id = githubId(obj?.id) ? obj.id : 0
              const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
              publishedItems.push({ type: 'comment', id, ...(url ? { url } : {}), updated: false })
            }
            else {
              log(`[pulld] system: Warning: failed to post filed issue acknowledgement: ${posted.error.message}`)
            }
          }
        }
        const result: ActionRunResult = {
          jobId,
          status: 'succeeded',
          message: `Filed follow-up issue for finding ${control.fingerprint} without LLM spend.`,
          verifyRounds: [],
          proposals: [],
          published: publishedItems,
          shouldFail: false,
        }
        log(`[pulld] system: ${result.message}`)
        await writeSummaryIfConfigured(options.summaryPath, result)
        return ok(result)
      }
      else if (control.kind === 'dismiss' || control.kind === 'remember') {
        const publishedItems: PublishedOutput[] = []
        if (hasGitHubAuth && commentTargetNumber !== undefined && !options.dryRun) {
          const trust = getTrustOptions()
          const sender = githubObject(eventPayload?.sender)
          const [comments, threads] = await Promise.all([readEarlierComment(githubHelper, repoPath, commentTargetNumber, trust), readThreads(commentTargetNumber)])
          const posted = await answerBox({ github: githubHelper, repoPath, prNumber: commentTargetNumber, trustOptions: trust }, control, {
            comment: payloadComment,
            closed: readClosed({ threads, comments: comments?.own ?? [], trustOptions: trust }),
            person: { login: String(sender?.login ?? ''), isPerson: sender?.type === 'User' },
            footer: formatReviewFooter({
              disclosure: options.identity?.disclosure ?? 'Pulldemon interactive control',
              ...(safeRunUrl ? { runUrl: safeRunUrl } : {}),
              ...(effectivePolicyUrl ? { policyUrl: effectivePolicyUrl } : {}),
              includeMergeNote: false,
            }),
          })
          if (posted._tag === 'Err')
            log(`[pulld] system: Warning: failed to post dismissed finding marker: ${posted.error.message}`)
          else if (posted.value)
            publishedItems.push({ type: 'comment', ...posted.value, updated: false })
        }
        const result: ActionRunResult = {
          jobId,
          status: 'succeeded',
          message: `Dismissed finding ${control.fingerprint} without LLM spend.`,
          verifyRounds: [],
          proposals: [],
          published: publishedItems,
          shouldFail: false,
        }
        log(`[pulld] system: ${result.message}`)
        await writeSummaryIfConfigured(options.summaryPath, result)
        return ok(result)
      }
      else {
        const ackText = `⚪ **Release noted** · \`${control.bump}\` release checkbox recorded.`
        if (hasGitHubAuth && commentTargetNumber !== undefined && !options.dryRun) {
          const posted = await githubRest('comment', `${repoPath}/issues/${commentTargetNumber}/comments`, {
            method: 'POST',
            body: {
              body: `${ackText}\n\n${formatReviewFooter({
                disclosure: options.identity?.disclosure ?? 'Pulldemon interactive control',
                ...(safeRunUrl ? { runUrl: safeRunUrl } : {}),
                ...(effectivePolicyUrl ? { policyUrl: effectivePolicyUrl } : {}),
                includeMergeNote: false,
              })}`,
            },
          })
          if (posted._tag === 'Err')
            log(`[pulld] system: Warning: failed to post checkbox acknowledgement: ${posted.error.message}`)
        }
        return returnNeutralNoOp(`Handled interactive control "${control.kind}" deterministically without LLM spend.`)
      }
    }
    else if (!eventAction || eventAction === 'created') {
      let parsedCommand = parseGitHubCommand(commentBody, 'pulld')
      if (parsedCommand._tag === 'Ignored') {
        if (!isTrustedCommentAuthor(eventPayload, parsedRepo.value.owner))
          return returnNeutralNoOp('No @pulld command found in comment. Exiting neutrally.')
        if (/@[a-z0-9]/i.test(commentBody)) {
          await ensureBotIdentityResolved()
          const configuredHandle = resolvedIdentity?.actorLogin?.replace(/\[bot\]$/i, '').trim()
          if (configuredHandle && configuredHandle.toLowerCase() !== 'pulld')
            parsedCommand = parseGitHubCommand(commentBody, configuredHandle)
        }
      }

      if (parsedCommand._tag === 'Ignored')
        return returnNeutralNoOp('No @pulld command found in comment. Exiting neutrally.')

      if (!isTrustedCommentAuthor(eventPayload, parsedRepo.value.owner))
        return returnNeutralNoOp('Ignoring @pulld command from non-maintainer actor. Exiting neutrally.')

      if (parsedCommand._tag === 'Unknown') {
        if (parsedCommand.text.trim().toLowerCase() === 'repair') {
          const defaults = resolveZeroTouchDefaults({
            eventName: 'issue_comment',
            commandKind: 'repair',
            config: repoConfig,
          })
          if (!defaults)
            return returnNeutralNoOp('Repair command did not match an active default. Exiting neutrally.')
          effectivePrompt = defaults.prompt
          resolvedTrigger = resolvedTrigger ?? defaults.trigger
          resolvedOutputs = resolvedOutputs ?? defaults.allowedOutputs
          effectivePriority = effectivePriority ?? defaults.priority
        }
        else {
          return returnNeutralNoOp(`Unrecognized @pulld command "${parsedCommand.text}". Exiting neutrally.`)
        }
      }
      else {
        const command = parsedCommand.command
        if (command._tag === 'Help' || command._tag === 'Status' || command._tag === 'Configuration') {
          let prStatus: string | undefined
          if (command._tag === 'Status' && isPayloadPrComment && effectivePrNumber !== undefined && hasGitHubAuth && !options.dryRun) {
            if (!options.statusReviewAppId)
              await ensureBotIdentityResolved()
            prStatus = await readPullRequestStatus({
              github: githubHelper,
              repoPath,
              prNumber: effectivePrNumber,
              trust: options.statusReviewAppId ? { appId: options.statusReviewAppId } : getTrustOptions(),
              runUrl: safeRunUrl,
              optionalChecks: repoPolicyTrusted ? repoConfig.optionalChecks : undefined,
            })
          }
          const replyBody = renderDeterministicCommandReply(command._tag, {
            ...(prStatus ? { prStatus } : {}),
            repoConfig,
            agent: effectiveAgent,
            ...(effectiveModel ? { model: effectiveModel } : {}),
            ...(effectiveVerifyCommand ? { verifyCommand: effectiveVerifyCommand } : {}),
            inlineFollowUps: effectiveInlineFollowUps,
            allowPushToPrBranch: effectiveAllowPushToPrBranch,
            autoRepair: effectiveAutoRepair,
            ...(effectiveProtectedPaths ? { protectedPaths: effectiveProtectedPaths } : {}),
            ...(safeRunUrl ? { runUrl: safeRunUrl } : {}),
            ...(effectivePolicyUrl ? { policyUrl: effectivePolicyUrl } : {}),
            ...(options.identity?.disclosure ? { disclosure: options.identity.disclosure } : {}),
          })
          const deterministicPublished: PublishedOutput[] = []
          if (hasGitHubAuth && commentTargetNumber !== undefined && !options.dryRun) {
            const posted = await githubRest('comment', `${repoPath}/issues/${commentTargetNumber}/comments`, {
              method: 'POST',
              body: { body: replyBody },
            })
            if (posted._tag === 'Ok') {
              const obj = githubObject(posted.value.data)
              const id = githubId(obj?.id) ? obj.id : 0
              const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
              deterministicPublished.push({ type: 'comment', id, ...(url ? { url } : {}), updated: false })
            }
            else {
              log(`[pulld] system: Warning: failed to post @pulld ${command._tag.toLowerCase()} reply: ${posted.error.message}`)
            }
          }
          const result: ActionRunResult = {
            jobId,
            status: 'succeeded',
            message: `Handled @pulld ${command._tag.toLowerCase()} deterministically without LLM spend.`,
            verifyRounds: [],
            proposals: [],
            published: deterministicPublished,
            shouldFail: false,
          }
          log(`[pulld] system: ${result.message}`)
          await writeSummaryIfConfigured(options.summaryPath, result)
          return ok(result)
        }

        if (command._tag === 'Pause' || command._tag === 'Resume' || command._tag === 'Cancel')
          return returnNeutralNoOp(`Control command @pulld ${command._tag.toLowerCase()} acknowledged without LLM spend.`)

        if (command._tag === 'Review') {
          forceFullReview = command.full
          const reviewDefaultsInput: Omit<ZeroTouchEventInput, 'config'> = {
            eventName: 'issue_comment',
            commandKind: command.full ? 'review full' : 'review',
          }
          const defaults = resolveZeroTouchDefaults({
            ...reviewDefaultsInput,
            config: repoConfig,
          })
          if (!defaults)
            return returnNeutralNoOp('Review command did not match an active default. Exiting neutrally.')
          zeroTouchPromptInput = reviewDefaultsInput
          effectivePrompt = defaults.prompt
          resolvedTrigger = resolvedTrigger ?? defaults.trigger
          resolvedOutputs = resolvedOutputs ?? defaults.allowedOutputs
          effectivePriority = effectivePriority ?? defaults.priority
        }
        else if (command._tag === 'Repair') {
          const defaults = resolveZeroTouchDefaults({
            eventName: 'issue_comment',
            commandKind: 'repair',
            config: repoConfig,
          })
          if (!defaults)
            return returnNeutralNoOp('Repair command did not match an active default. Exiting neutrally.')
          effectivePrompt = `${defaults.prompt} Focus specifically on finding "${command.finding}".`
          resolvedTrigger = resolvedTrigger ?? defaults.trigger
          resolvedOutputs = resolvedOutputs ?? defaults.allowedOutputs
          effectivePriority = effectivePriority ?? defaults.priority
        }
        else if (command._tag === 'Run') {
          effectivePrompt = `Run the "${command.workflow}" Pulldemon workflow for this thread and report concrete results.`
          resolvedTrigger = resolvedTrigger ?? 'issue_comment'
          resolvedOutputs = resolvedOutputs ?? ['comment', 'propose_patch']
          effectivePriority = effectivePriority ?? 10
        }
      }
    }
    else {
      return returnNeutralNoOp(`Ignoring issue_comment "${eventAction}" event. Exiting neutrally.`)
    }
  }
  else if (normalizedEventName && ZERO_TOUCH_EVENTS.has(normalizedEventName) && (effectivePrompt.length === 0 || resolvedOutputs === undefined)) {
    if (normalizedEventName === 'check_run') {
      const checkDecision = routeCheckRunEvent(eventPayload)
      if (checkDecision._tag === 'Ignore')
        return returnNeutralNoOp(checkDecision.reason)

      forceFullReview = true
      if (effectivePrNumber === undefined && checkDecision.prNumber !== undefined)
        effectivePrNumber = checkDecision.prNumber

      if (effectivePrNumber === undefined && hasGitHubAuth) {
        const lookupSha = checkDecision.headSha ?? options.headSha
        const prRes = await findOpenPullRequestByHeadSha(repoPath, lookupSha, githubHelper)
        if (prRes._tag === 'Err') {
          log(`[pulld] system: Warning: failed to resolve open PR for check_run head ${lookupSha.slice(0, 7)}: ${prRes.error.message}`)
        }
        else if (prRes.value && githubId(prRes.value.number)) {
          resolvedCheckRunPr = prRes.value
          effectivePrNumber = prRes.value.number
          const headRepo = githubObject(githubObject(prRes.value.head)?.repo)
          const headFullName = typeof headRepo?.full_name === 'string' ? headRepo.full_name.trim() : ''
          if (headFullName.length > 0 && headFullName.toLowerCase() !== options.repository.toLowerCase())
            checkRunHeadIsFork = true
        }
      }

      if (effectivePrNumber === undefined)
        return returnNeutralNoOp('No open pull request found for rerequested Pulldemon check run. Exiting neutrally.')
    }
    if (normalizedEventName === 'issues' && effectivePrompt.length === 0) {
      if (hasPulldStateMarker(payloadIssue?.body) || hasPulldStateMarker(effectiveContextJson?.issueBody))
        return returnNeutralNoOp('Ignoring Pulldemon state tracking issue. Exiting neutrally.')

      const payloadSender = githubObject(eventPayload?.sender)
      if (isBotGitHubActor(payloadSender))
        return returnNeutralNoOp('Ignoring issues event triggered by bot actor. Exiting neutrally.')

      const issueUser = githubObject(payloadIssue?.user)
      if (eventAction === 'opened' && isBotGitHubActor(issueUser))
        return returnNeutralNoOp('Ignoring issue opened by bot actor. Exiting neutrally.')

      const triageRequested = eventAction === 'labeled' && String(githubObject(eventPayload?.label)?.name).trim().toLowerCase() === TRIAGE_TRIGGER_LABEL
      if (eventAction === 'opened' || triageRequested) {
        const inside = await isInsideAuthor(payloadIssue ?? {}, authorSource)
        if (inside._tag === 'Err' && !triageRequested && !allowsOutsideAuthor(outsideAuthors, issueUser?.login))
          return returnNeutralNoOp(`Could not check whether the author belongs to the repository. ${inside.error.message} Re-run the workflow to try again.`)
        outsideIssue = inside._tag === 'Err' || !inside.value
        if (outsideIssue && !triageRequested && !allowsOutsideAuthor(outsideAuthors, issueUser?.login))
          return returnNeutralNoOp(`The author is outside the repository. A maintainer can add the \`${TRIAGE_TRIGGER_LABEL}\` label to start triage.`)
      }
    }
    if (normalizedEventName === 'pull_request_review_comment' && effectivePrompt.length === 0) {
      if (eventAction && eventAction !== 'created')
        return returnNeutralNoOp(`Ignoring pull_request_review_comment "${eventAction}" event. Exiting neutrally.`)

      const payloadSender = githubObject(eventPayload?.sender)
      if (isBotGitHubActor(payloadSender))
        return returnNeutralNoOp('Ignoring pull request review comment from bot actor. Exiting neutrally.')

      if (!isTrustedCommentAuthor(eventPayload, parsedRepo.value.owner))
        return returnNeutralNoOp('Ignoring pull request review comment from non-maintainer actor. Exiting neutrally.')

      await ensureBotIdentityResolved()
      const reviewCommentBody = typeof payloadComment?.body === 'string' ? payloadComment.body : ''
      const configuredHandle = resolvedIdentity?.actorLogin?.replace(/\[bot\]$/i, '').trim()
      const escapedHandle = configuredHandle ? configuredHandle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : ''
      const hasBotMention = parseGitHubCommand(reviewCommentBody, 'pulld')._tag !== 'Ignored'
        || /@pulld\b/i.test(reviewCommentBody)
        || (escapedHandle.length > 0 && new RegExp(`@${escapedHandle}\\b`, 'i').test(reviewCommentBody))

      let isReplyToBotComment = false
      if (!hasBotMention) {
        const inReplyToId = githubId(payloadComment?.in_reply_to_id) ? payloadComment.in_reply_to_id : undefined
        if (inReplyToId !== undefined && hasGitHubAuth) {
          const parentRes = await githubRest('review', `${repoPath}/pulls/comments/${inReplyToId}`)
          if (parentRes._tag === 'Ok') {
            const parentObj = githubObject(parentRes.value.data)
            if (parentObj && isTrustedBotAuthor(parentObj, getTrustOptions()))
              isReplyToBotComment = true
          }
        }
      }

      if (!hasBotMention && !isReplyToBotComment)
        return returnNeutralNoOp('Ignoring human-to-human pull request review comment without @pulld mention or bot parent. Exiting neutrally.')
    }
    const labelObj = githubObject(eventPayload?.label)
    const labelName = typeof labelObj?.name === 'string' ? labelObj.name : undefined
    const eventDefaultsInput: Omit<ZeroTouchEventInput, 'config'> = {
      eventName: normalizedEventName,
      ...(eventAction ? { eventAction } : {}),
      ...(labelName ? { labelName } : {}),
    }
    const defaults = resolveZeroTouchDefaults({
      ...eventDefaultsInput,
      config: repoConfig,
    })
    if (defaults === null) {
      if (effectivePrompt.length === 0)
        return returnNeutralNoOp(`Event "${normalizedEventName}"${eventAction ? ` (${eventAction})` : ''} does not trigger Pulldemon work. Exiting neutrally.`)
    }
    else {
      if (normalizedEventName === 'issues' && eventAction === 'labeled' && effectivePrompt.length === 0) {
        if ((options.trustTier ?? 'trusted') !== 'trusted')
          return returnNeutralNoOp('Ignoring issues labeled event with untrusted trustTier. Exiting neutrally.')
        const trustedLabeler = await isTrustedIssueLabeler(eventPayload, parsedRepo.value.owner, repoPath, hasGitHubAuth, githubHelper)
        if (!trustedLabeler)
          return returnNeutralNoOp('Ignoring issues labeled event from non-maintainer actor. Exiting neutrally.')
      }
      if (effectivePrompt.length === 0) {
        zeroTouchPromptInput = eventDefaultsInput
        effectivePrompt = defaults.prompt
      }
      if (resolvedOutputs === undefined)
        resolvedOutputs = defaults.allowedOutputs
      if (resolvedTrigger === undefined)
        resolvedTrigger = defaults.trigger
      if (effectivePriority === undefined)
        effectivePriority = defaults.priority
    }
  }

  const automationScript = options.automationScript?.trim() || undefined
  const routineName = options.routine?.trim() || undefined
  const promptFile = options.promptFile?.trim() || undefined
  const eventDefaultBranch = isPlainObject(eventPayload?.repository) && typeof eventPayload.repository.default_branch === 'string'
    ? eventPayload.repository.default_branch.trim() || undefined
    : undefined
  const trustedModuleRef = await resolveTrustedModuleRef(options.workspaceDir, options.baseRef, eventDefaultBranch)

  let sessionBwrapAvailable: boolean | undefined
  const resolveSessionBwrapAvailable = async (): Promise<boolean> => {
    if (sessionBwrapAvailable === undefined)
      sessionBwrapAvailable = await probeBwrapAvailable()
    return sessionBwrapAvailable
  }

  if (effectivePrompt.length === 0 && promptFile) {
    if (!options.workspaceDir)
      return err({ _tag: 'Configuration', message: 'workspaceDir is required to read prompt-file.' })
    const pinnedPrompt = await readRepoFilePinnedToBaseRef(
      options.workspaceDir,
      promptFile,
      trustedModuleRef,
      { label: 'prompt-file' },
    )
    if (pinnedPrompt._tag === 'Err')
      return pinnedPrompt
    effectivePrompt = pinnedPrompt.value.content.trim()
  }

  if (effectivePrompt.length === 0 && !automationScript && !routineName)
    return err({ _tag: 'Configuration', message: 'prompt or prompt-file is required.' })

  await ensureBotIdentityResolved()
  const trustOptions = getTrustOptions()

  // Enrich revert pull requests and inline review comment replies.
  if (normalizedEventName === 'pull_request' || normalizedEventName === 'pull_request_target') {
    const prTitle = typeof payloadPr?.title === 'string'
      ? payloadPr.title
      : typeof effectiveContextJson?.prTitle === 'string'
        ? effectiveContextJson.prTitle
        : ''
    const prBody = typeof payloadPr?.body === 'string'
      ? payloadPr.body
      : typeof effectiveContextJson?.prBody === 'string'
        ? effectiveContextJson.prBody
        : undefined
    const revertTarget = prTitle || prBody ? detectRevertTarget(prTitle, prBody) : null
    if (revertTarget !== null) {
      effectiveContextJson = {
        ...(effectiveContextJson ?? {}),
        revertTarget: {
          ...(revertTarget.targetPrNumber !== undefined ? { targetPrNumber: revertTarget.targetPrNumber } : {}),
          ...(revertTarget.targetSha ? { targetSha: revertTarget.targetSha } : {}),
        },
      }
      if (options.priority === undefined)
        effectivePriority = Math.min(1000, (effectivePriority ?? 10) + 10)
    }
    else {
      const fixForwardTarget = prTitle || prBody ? detectFixForwardTarget(prTitle, prBody) : null
      if (fixForwardTarget !== null) {
        effectiveContextJson = {
          ...(effectiveContextJson ?? {}),
          fixForwardTarget: {
            ...(fixForwardTarget.targetPrNumber !== undefined ? { targetPrNumber: fixForwardTarget.targetPrNumber } : {}),
            ...(fixForwardTarget.targetSha ? { targetSha: fixForwardTarget.targetSha } : {}),
            matchedSignal: fixForwardTarget.matchedSignal,
          },
        }
      }
    }
  }

  if (normalizedEventName === 'pull_request_review_comment' && payloadComment) {
    const commentId = githubId(payloadComment.id) ? payloadComment.id : undefined
    const inReplyToId = githubId(payloadComment.in_reply_to_id) ? payloadComment.in_reply_to_id : undefined
    const commentPath = typeof payloadComment.path === 'string' ? payloadComment.path : undefined
    const commentLine = typeof payloadComment.line === 'number' && Number.isSafeInteger(payloadComment.line)
      ? payloadComment.line
      : typeof payloadComment.original_line === 'number' && Number.isSafeInteger(payloadComment.original_line)
        ? payloadComment.original_line
        : undefined
    const commentBody = typeof payloadComment.body === 'string' ? payloadComment.body.slice(0, 16_000) : undefined
    const commentUser = githubObject(payloadComment.user)
    const commentAuthor = typeof commentUser?.login === 'string' ? commentUser.login : undefined
    const replyTargetId = inReplyToId ?? commentId

    effectiveContextJson = {
      ...(effectiveContextJson ?? {}),
      reviewComment: {
        ...(commentId !== undefined ? { id: commentId } : {}),
        ...(inReplyToId !== undefined ? { inReplyToId } : {}),
        ...(commentPath ? { path: commentPath } : {}),
        ...(commentLine !== undefined ? { line: commentLine } : {}),
        ...(commentBody ? { body: commentBody } : {}),
        ...(commentAuthor ? { author: commentAuthor } : {}),
      },
    }
    const thread = commentId !== undefined && effectivePrNumber !== undefined && hasGitHubAuth
      ? await readReplyThread({ github: githubHelper, repoPath, prNumber: effectivePrNumber, commentId, trustOptions }, options.signal)
      : ok(undefined)
    if (thread._tag === 'Err')
      log(`[pulld] system: Warning: failed to read the thread, so this reply can close nothing: ${thread.error.message}`)
    if (thread._tag === 'Ok' && thread.value) {
      effectivePrompt = `${effectivePrompt.trimEnd()}\n\n${replyQuestion({ repository: options.repository, prNumber: effectivePrNumber!, thread: thread.value })}`
    }
    else if (!/\breply_review_comment\b/i.test(effectivePrompt)) {
      const targetDetail = replyTargetId !== undefined ? ` using \`commentId: ${replyTargetId}\`` : ''
      effectivePrompt = `${effectivePrompt.trimEnd()}\n\nReply directly to the inline pull request review comment via \`reply_review_comment\`${targetDetail}.`
    }
  }

  // A comment on a pull request carries the same words under the names of an issue.
  const textAuthor = payloadPr ?? (isPayloadPrComment ? payloadIssue : undefined)
  const textKeys = ['prTitle', 'prBody', ...(isPayloadPrComment ? ['issueTitle', 'issueBody'] : [])]
  const leaveOutText = (): void => {
    const context = Object.fromEntries(Object.entries(effectiveContextJson ?? {}).filter(([key]) => !textKeys.includes(key)))
    effectiveContextJson = { ...context, prText: 'Left out. The author is outside the repository.' }
    // A deleted account has no login.
    const login = String(githubObject(textAuthor?.user)?.login ?? '').replace(/[^\w[\]-]/g, '').slice(0, 64)
    leftOutNote = `The title and description were left out, because ${login ? `${login} is not in \`outsideAuthors\`` : 'the author is outside the repository'}`
    textLeftOut = `Title and description left out · ${login ? `${login} is not in outsideAuthors` : 'the author is outside the repository'}`
    log(`[pulld] system: ${textLeftOut}.`)
    if (/\[bot\]$/i.test(login) && allowsOutsideAuthor(outsideAuthors, login.replace(/\[bot\]$/i, '')))
      log(`[pulld] system: Warning: outsideAuthors lists this account without [bot]. Write ${login}.`)
  }
  const isOutsideAuthor = async (author: Record<string, unknown>): Promise<boolean> =>
    !allowsOutsideAuthor(outsideAuthors, githubObject(author.user)?.login) && !await isKnownInsideAuthor(author, authorSource)
  // Words from outside that this job can get, because a maintainer asked for them or an own App wrote them.
  let hasOutsideText = false
  if (textAuthor && textKeys.some(key => effectiveContextJson?.[key] !== undefined) && await isOutsideAuthor(textAuthor)) {
    const isAskedFor = (normalizedEventName !== 'pull_request' && normalizedEventName !== 'pull_request_target')
      || (eventAction === 'labeled' && await isTrustedIssueLabeler(eventPayload, parsedRepo.value.owner, repoPath, hasGitHubAuth, githubHelper))
    hasOutsideText = isAskedFor || await isOwnApp(textAuthor.user, authorSource)
    if (!hasOutsideText)
      leaveOutText()
  }

  const isExternalFork = checkRunHeadIsFork || extractEventMetadata(eventPayload, options.repository).isFork === true
  // Outside text never reaches an agent that can write.
  let trustTier: TrustTier = isExternalFork || outsideIssue ? 'untrusted' : (options.trustTier ?? 'trusted')
  const effectivePrLabels = extractLabelNames(
    payloadPr?.labels ?? resolvedCheckRunPr?.labels ?? (isPayloadPrComment ? payloadIssue?.labels : undefined),
  )
  const workflowAllowedOutputs: readonly SafeOutputType[] | undefined = options.allowedOutputs && options.allowedOutputs.length > 0
    ? clampAllowedOutputsForTrustTier(options.allowedOutputs, trustTier)
    : undefined
  const explicitTargetNumbers = [effectivePrNumber, effectiveIssueNumber].filter((n): n is number => n !== undefined)
  const allowedTargetNumbers: readonly number[] | undefined = explicitTargetNumbers.length > 0
    ? [...new Set(explicitTargetNumbers)]
    : trustTier === 'untrusted'
      ? []
      : undefined

  let stateIssue: StateIssueContext | null = null
  if (stateKey) {
    const loadedState = await loadStateIssue({
      repository: options.repository,
      stateKey,
      ...(options.githubToken ? { token: options.githubToken } : {}),
      ...(derivedAppAuth ? { appAuth: derivedAppAuth } : {}),
      ...(resolvedIdentity ? { identity: resolvedIdentity } : {}),
      ...(options.githubApiUrl ? { githubApiUrl: options.githubApiUrl } : {}),
      fetch: fetchFn,
      ...(options.signal ? { signal: options.signal } : {}),
    })
    if (loadedState._tag === 'Err') {
      log(`[pulld] system: Warning: failed to load state issue for "${stateKey}": ${loadedState.error.message} Proceeding without prior state.`)
    }
    else {
      stateIssue = loadedState.value
      if (stateIssue)
        log(`[pulld] system: Loaded open state issue #${stateIssue.number} for "${stateKey}" (${stateIssue.comments.length} comment(s)).`)
      else
        log(`[pulld] system: No open state issue found for "${stateKey}".`)
    }

    effectiveContextJson = {
      ...(effectiveContextJson ?? {}),
      stateIssue: stateIssue ? toStateIssueJson(stateIssue) : { stateKey, number: null },
    }
  }

  const handleCloseStateIssueDecision = async (decision: {
    reason?: string
    title?: string
    body?: string
  }): Promise<Result<ActionRunResult, TaskFailure>> => {
    if (workflowAllowedOutputs !== undefined && !workflowAllowedOutputs.includes('upsert_issue')) {
      return err({
        _tag: 'Authorization',
        message: 'Closing state issue requires "upsert_issue" in workflow allowedOutputs.',
      })
    }
    if (!stateKey || !stateIssue)
      return returnNeutralNoOp(decision.reason ?? 'No open state issue exists to close. Exiting neutrally.')

    const closedOutputs: PublishedOutput[] = []
    if (!options.dryRun) {
      const statePublisher = options.publisher ?? createSafeOutputsPublisher({
        repository: options.repository,
        allowedOutputs: ['upsert_issue'],
        ...(options.githubToken ? { token: options.githubToken } : {}),
        ...(derivedAppAuth ? { appAuth: derivedAppAuth } : {}),
        ...(resolvedIdentity ? { identity: resolvedIdentity } : {}),
        ...(actionPrivateDetails.length > 0 ? { privateDetails: actionPrivateDetails } : {}),
        allowedStateKey: stateKey,
        fetch: fetchFn,
        ...(options.githubApiUrl ? { apiUrl: options.githubApiUrl } : {}),
      })
      const closedRes = await statePublisher.publish({
        type: 'upsert_issue',
        stateKey,
        title: decision.title ?? stateIssue.title,
        body: decision.body ?? 'All items resolved.',
        state: 'closed',
      }, options.signal)
      if (closedRes._tag === 'Err')
        return closedRes
      closedOutputs.push(closedRes.value)
    }

    const result: ActionRunResult = {
      jobId,
      status: 'succeeded',
      message: decision.reason ?? `Closed state issue #${stateIssue.number} for "${stateKey}" without LLM spend.`,
      verifyRounds: [],
      proposals: [],
      published: closedOutputs,
      shouldFail: false,
    }
    log(`[pulld] system: ${result.message}`)
    await writeSummaryIfConfigured(options.summaryPath, result)
    return ok(result)
  }

  const handleUpsertStateIssueDecision = async (decision: {
    reason?: string
    title: string
    body: string
    preserveBodyWithMarker?: { key: string, value: string | null }
  }): Promise<Result<ActionRunResult, TaskFailure>> => {
    if (workflowAllowedOutputs !== undefined && !workflowAllowedOutputs.includes('upsert_issue')) {
      return err({
        _tag: 'Authorization',
        message: 'Updating state issue requires "upsert_issue" in workflow allowedOutputs.',
      })
    }
    if (!stateKey)
      return returnNeutralNoOp(decision.reason ?? 'No stateKey configured for state issue update. Exiting neutrally.')

    const upsertedOutputs: PublishedOutput[] = []
    if (!options.dryRun) {
      const statePublisher = options.publisher ?? createSafeOutputsPublisher({
        repository: options.repository,
        allowedOutputs: ['upsert_issue'],
        ...(options.githubToken ? { token: options.githubToken } : {}),
        ...(derivedAppAuth ? { appAuth: derivedAppAuth } : {}),
        ...(resolvedIdentity ? { identity: resolvedIdentity } : {}),
        ...(actionPrivateDetails.length > 0 ? { privateDetails: actionPrivateDetails } : {}),
        allowedStateKey: stateKey,
        fetch: fetchFn,
        ...(options.githubApiUrl ? { apiUrl: options.githubApiUrl } : {}),
      })
      const upsertedRes = await statePublisher.publish({
        type: 'upsert_issue',
        stateKey,
        title: decision.title,
        body: decision.body,
        state: 'open',
        ...(decision.preserveBodyWithMarker ? { preserveBodyWithMarker: decision.preserveBodyWithMarker } : {}),
      }, options.signal)
      if (upsertedRes._tag === 'Err')
        return upsertedRes
      upsertedOutputs.push(upsertedRes.value)
    }

    const result: ActionRunResult = {
      jobId,
      status: 'succeeded',
      message: decision.reason ?? `Updated state issue for "${stateKey}" without LLM spend.`,
      verifyRounds: [],
      proposals: [],
      published: upsertedOutputs,
      shouldFail: false,
    }
    log(`[pulld] system: ${result.message}`)
    await writeSummaryIfConfigured(options.summaryPath, result)
    return ok(result)
  }

  // Codemode automation script, built-in script routine, or built-in zero-token routine gate.
  const workflowAllowedTools: readonly string[] | undefined = options.allowedTools !== undefined
    ? clampAllowedToolsForTrustTier(options.allowedTools, trustTier)
    : undefined
  let resolvedAllowedTools: readonly string[] | undefined = options.allowedTools
  const customLoadedTools: AnyPulldTool[] = []

  let validatedScriptEnv: Readonly<Record<string, string>> | undefined
  if (options.scriptEnv && Object.keys(options.scriptEnv).length > 0) {
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(options.scriptEnv)) {
      const checked = validateScriptEnvKey(key)
      if (checked._tag === 'Err')
        return checked
      out[key] = value
    }
    validatedScriptEnv = out
  }

  const builtinAutomation = !automationScript && routineName
    ? resolveBuiltinAutomation(routineName)
    : undefined

  if (automationScript || builtinAutomation) {
    const automationLabel = automationScript ? 'automationScript' : `built-in routine "${builtinAutomation!.name}"`
    if (trustTier !== 'trusted')
      return err({ _tag: 'Authorization', message: `${automationLabel} requires trustTier "trusted".` })
    if (!options.workspaceDir)
      return err({ _tag: 'Configuration', message: `workspaceDir is required to execute ${automationLabel}.` })

    let automationToken = options.githubToken?.trim() || undefined
    if (!automationToken && derivedAppAuth) {
      const cred = await derivedAppAuth.token(options.repository, 'read', options.signal)
      if (cred._tag === 'Ok')
        automationToken = cred.value.token
    }

    const scriptBwrap = await resolveSessionBwrapAvailable()
    const derivedAppIdNum = derivedAppAuth ? Number(derivedAppAuth.appId) : Number.NaN
    const automationTrustOptions = (resolvedIdentity?.actorLogin || (Number.isSafeInteger(derivedAppIdNum) && derivedAppIdNum > 0))
      ? {
          ...(resolvedIdentity?.actorLogin ? { actorLogin: resolvedIdentity.actorLogin } : {}),
          ...(Number.isSafeInteger(derivedAppIdNum) && derivedAppIdNum > 0 ? { appId: derivedAppIdNum } : {}),
        }
      : undefined
    const commonAutomationOptions = {
      workspaceDir: options.workspaceDir,
      repository: options.repository,
      headSha: options.headSha,
      ...(stateKey ? { stateKey } : {}),
      ...(workflowAllowedTools !== undefined ? { allowedTools: workflowAllowedTools } : {}),
      ...(automationTrustOptions ? { trustOptions: automationTrustOptions } : {}),
      stateIssue,
      ...(automationToken ? { githubToken: automationToken } : {}),
      ...(validatedScriptEnv ? { scriptEnv: validatedScriptEnv } : {}),
      ...(options.toolSecrets ? { toolSecrets: options.toolSecrets } : {}),
      strictToolSecrets: true,
      bwrapAvailable: scriptBwrap,
      ...(actionPrivateDetails.length > 0 ? { privateDetails: actionPrivateDetails } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      log: (msg: string) => log(`[pulld] automation: ${msg}`),
      ...(options.signal ? { signal: options.signal } : {}),
    }
    const scriptRes = automationScript
      ? await runAutomationModule({
          ...commonAutomationOptions,
          scriptPath: automationScript,
          ...(trustedModuleRef ? { baseRef: trustedModuleRef } : {}),
        })
      : await runBuiltinAutomationModule({
          ...commonAutomationOptions,
          routine: builtinAutomation!.name,
          module: builtinAutomation!,
        })
    if (scriptRes._tag === 'Err')
      return scriptRes

    customLoadedTools.push(...scriptRes.value.tools)
    const decision = scriptRes.value.decision
    if (decision._tag === 'Skip')
      return returnNeutralNoOp(decision.reason ? `Automation skipped: ${decision.reason}` : `${automationScript ? 'Automation script' : `Built-in routine "${builtinAutomation!.name}"`} returned skip. Exiting neutrally.`)
    if (decision._tag === 'CloseStateIssue')
      return handleCloseStateIssueDecision(decision)
    if (decision._tag === 'UpsertStateIssue')
      return handleUpsertStateIssueDecision(decision)

    effectivePrompt = automationScript
      ? decision.prompt
      : (effectivePrompt.length > 0 ? effectivePrompt : decision.prompt)
    if (decision.context) {
      effectiveContextJson = {
        ...(effectiveContextJson ?? {}),
        ...decision.context,
      }
    }
    if (decision.allowedOutputs) {
      automationAllowedOutputsExplicit = true
      if (workflowAllowedOutputs !== undefined) {
        const disallowed = decision.allowedOutputs.filter(output => !workflowAllowedOutputs.includes(output))
        const intersected = decision.allowedOutputs.filter(output => workflowAllowedOutputs.includes(output))
        if (disallowed.length > 0 || intersected.length === 0) {
          return err({
            _tag: 'Authorization',
            message: `${automationLabel} requested disallowed output(s): ${disallowed.length > 0 ? disallowed.join(', ') : 'none'}.`,
          })
        }
        resolvedOutputs = intersected
      }
      else {
        resolvedOutputs = decision.allowedOutputs
      }
    }
    if (decision.allowedTools !== undefined) {
      if (workflowAllowedTools !== undefined) {
        const disallowedTools = decision.allowedTools.filter(tool => !workflowAllowedTools.includes(tool))
        if (disallowedTools.length > 0) {
          return err({
            _tag: 'Authorization',
            message: `${automationLabel} requested disallowed tool(s): ${disallowedTools.join(', ')}.`,
          })
        }
        resolvedAllowedTools = decision.allowedTools
      }
      else {
        resolvedAllowedTools = decision.allowedTools
      }
    }
    if (decision.priority !== undefined)
      effectivePriority = decision.priority
    if (decision.agent) {
      automationAgent = decision.agent
      effectiveAgent = decision.agent
    }
    if (decision.model) {
      automationModel = decision.model
      effectiveModel = decision.model
    }
    if (decision.verify) {
      automationVerifyCommand = decision.verify
      if (!options.verifyCommand?.trim())
        effectiveVerifyCommand = decision.verify
    }
  }
  else if (routineName) {
    const failedRuns = Array.isArray(effectiveContextJson?.failedRuns)
      ? effectiveContextJson.failedRuns
      : undefined
    const openPullRequests = Array.isArray(effectiveContextJson?.openPullRequests)
      ? effectiveContextJson.openPullRequests
      : undefined
    const outdatedDependencies = effectiveContextJson !== undefined && 'outdatedDependencies' in effectiveContextJson
      ? effectiveContextJson.outdatedDependencies
      : undefined
    const gateDecision = evaluateBuiltInRoutineGate({
      routine: routineName,
      hasOpenStateIssue: stateIssue !== null,
      ...(failedRuns !== undefined ? { failedRuns } : {}),
      ...(openPullRequests !== undefined ? { openPullRequests } : {}),
      ...(outdatedDependencies !== undefined ? { outdatedDependencies } : {}),
    })
    if (gateDecision?._tag === 'Skip')
      return returnNeutralNoOp(gateDecision.reason ? `Routine "${routineName}" skipped: ${gateDecision.reason}` : `Routine "${routineName}" skipped. Exiting neutrally.`)
    if (gateDecision?._tag === 'CloseStateIssue')
      return handleCloseStateIssueDecision(gateDecision)
  }

  if (effectivePrompt.length === 0)
    return err({ _tag: 'Configuration', message: 'prompt or prompt-file is required.' })

  const requestedOutputs = resolvedOutputs && resolvedOutputs.length > 0
    ? resolvedOutputs
    : (['comment', 'post_review'] as const)
  let allowedOutputs = clampAllowedOutputsForTrustTier(requestedOutputs, trustTier)
  if (allowedOutputs.length === 0)
    return err({ _tag: 'Configuration', message: 'No permitted outputs remain for this trustTier.' })

  if (stateKey) {
    effectivePrompt = `${effectivePrompt.trimEnd()}\n\n${formatStatePromptInstructions(stateKey, stateIssue, allowedOutputs.includes('upsert_issue'))}`
  }

  const trigger: JobTrigger = resolvedTrigger ?? inferTriggerFromEvent(options.eventName)
  const reviewOnly = trigger === 'pr_review' && workflowAllowedOutputs?.length === 1 && workflowAllowedOutputs[0] === 'post_review'
  const rerunInstruction = reviewOnly ? 'Re-run the workflow' : 'Re-run `@pulld review`'

  // PR Steward default-branch health gate: pause PR CI repair when main is already failing on the same check.
  if (
    (trigger === 'ci_failure' || (trigger === 'repair' && normalizedEventName === 'workflow_run'))
    && hasGitHubAuth
    && !options.dryRun
    && effectivePrNumber !== undefined
  ) {
    const baseBranchName = normalizeActionBaseBranch(options.baseRef) ?? 'main'
    const baseHealthRes = await fetchDefaultBranchHealth(githubHelper, repoPath, baseBranchName, options.signal)
    if (baseHealthRes._tag === 'Ok') {
      const workflowRunObj = githubObject(eventPayload?.workflow_run)
      const workflowName = typeof workflowRunObj?.name === 'string' ? workflowRunObj.name.trim() : ''
      const gate = evaluateMainHealthGate({
        defaultBranchHealth: baseHealthRes.value,
        ...(workflowName ? { prFailingChecks: [workflowName] } : {}),
      })
      if (gate._tag === 'PauseForBaseline') {
        log(`[pulld] system: ${gate.reason} (stateKey=${gate.stateKey}, base=${gate.baseSha.slice(0, 7)})`)
        return returnNeutralNoOp(gate.reason)
      }
    }
  }
  // Keep PR reviews strictly read-only even when the workflow allowlist includes propose_patch for Repair handoff.
  if (trigger === 'pr_review' && allowedOutputs.includes('propose_patch') && allowedOutputs.includes('post_review'))
    allowedOutputs = allowedOutputs.filter(output => output !== 'propose_patch')
  let effectiveAutoMergeLabel = repoConfig.autoMergeLabel ?? DEFAULT_AUTO_MERGE_LABEL

  // PR pre-flight deterministic merge risk floor and modelTier routing.
  let mergeRiskFloor: MergeRiskFloorResult | undefined
  let reviewFiles: PullRequestFile[] | undefined
  let verifiedFileList: ReviewFileList | undefined
  let preparedPatch: CapturedPullRequestDiff | undefined
  let liveReviewPr: Record<string, unknown> | null = null
  let completeFileList = false
  let allPrChangedPaths: string[] | undefined
  let preFlightHasMergeConflicts = false
  let preFlightHasBinaryFiles = false
  let preFlightBinaryStatusUnknown = false
  let preFlightAmbiguousBinaryUnverified = false
  let basePolicyUnverifiedReason: string | undefined
  let breakGlassRelaxNonEssential = false
  let pendingSecurityPass: Extract<ReturnType<typeof shouldRunDedicatedSecurityPass>, { _tag: 'Run' }> | undefined
  let verifiedReviewInputs = false
  let effectiveModelTier: ModelTier | undefined = options.modelTier
  let allowedPrConformanceAuthors: readonly string[] | undefined
  let allowImplicitOwnedPatchPrConformance = false
  const agentTrace: AgentTraceEntry[] = []
  let agentTraceBytes = 0
  const isDedicatedSecurityPass = Boolean(
    options.isSecurityPass
    || options.metadata?.securityPass === true
    || options.metadata?.passType === 'security',
  )
  /** The mode that the job carries. Without one, the daemon does not show the format of a classification. */
  const jobClassifierMode = (): ClassifierMode | undefined => trigger === 'pr_review'
    && !isDedicatedSecurityPass
    && allowedOutputs.includes('post_review')
    && (repoConfig.classifierMode !== undefined || repoConfig.systemProfile !== undefined)
    ? (repoConfig.classifierMode ?? 'observe')
    : undefined
  const isPrPreFlight = trigger === 'pr_review'
    || (trigger === 'repair' && effectivePrNumber !== undefined)
    || (effectivePrNumber !== undefined && (normalizedEventName === 'pull_request' || normalizedEventName === 'pull_request_target'))
  if (isPrPreFlight) {
    const rawPayloadHeadSha = typeof githubObject(payloadPr?.head)?.sha === 'string'
      ? (githubObject(payloadPr?.head)!.sha as string).trim()
      : ''
    const verifiedPayloadHeadSha = /^[0-9a-f]{40}$/i.test(rawPayloadHeadSha) ? rawPayloadHeadSha : undefined
    let prBaseSha: string | undefined = verifiedPayloadBaseSha
    let preListHeadSha: string | undefined = verifiedPayloadHeadSha
    let livePrBaseSha: string | undefined
    let livePrHeadSha: string | undefined
    let livePrMetaVerified = false
    const fetchLivePrMeta = async (populateBaseSha = false): Promise<boolean> => {
      livePrBaseSha = undefined
      livePrHeadSha = undefined
      livePrMetaVerified = false
      if (!hasGitHubAuth || effectivePrNumber === undefined)
        return false
      const prBaseMetaRes = await githubRest('read', `${repoPath}/pulls/${effectivePrNumber}`)
      if (prBaseMetaRes._tag !== 'Ok')
        return false
      const fetchedPrObj = githubObject(prBaseMetaRes.value.data)
      const fetchedPrBase = githubObject(fetchedPrObj?.base)
      const fetchedBaseRef = typeof fetchedPrBase?.ref === 'string' ? fetchedPrBase.ref.trim() : ''
      const fetchedBaseSha = typeof fetchedPrBase?.sha === 'string' ? fetchedPrBase.sha.trim() : ''
      if (/^[0-9a-f]{40}$/i.test(fetchedBaseSha) && (!explicitPolicyBaseBranch || !fetchedBaseRef || fetchedBaseRef === explicitPolicyBaseBranch)) {
        livePrBaseSha = fetchedBaseSha
        if (populateBaseSha && prBaseSha === undefined)
          prBaseSha = fetchedBaseSha
        if (verifiedPrBaseSha === undefined)
          verifiedPrBaseSha = fetchedBaseSha
      }
      const fetchedHeadSha = typeof githubObject(fetchedPrObj?.head)?.sha === 'string'
        ? (githubObject(fetchedPrObj?.head)!.sha as string).trim()
        : ''
      if (/^[0-9a-f]{40}$/i.test(fetchedHeadSha))
        livePrHeadSha = fetchedHeadSha
      livePrMetaVerified = livePrBaseSha !== undefined && livePrHeadSha !== undefined
      liveReviewPr = livePrMetaVerified && livePrHeadSha?.toLowerCase() === options.headSha.toLowerCase()
        ? fetchedPrObj
        : null
      return livePrMetaVerified
    }
    if ((prBaseSha === undefined || preListHeadSha === undefined) && resolvedCheckRunPr) {
      const checkRunBase = githubObject(resolvedCheckRunPr.base)
      const checkRunBaseRef = typeof checkRunBase?.ref === 'string' ? checkRunBase.ref.trim() : ''
      const checkRunBaseSha = typeof checkRunBase?.sha === 'string' ? checkRunBase.sha.trim() : ''
      if (prBaseSha === undefined && /^[0-9a-f]{40}$/i.test(checkRunBaseSha) && (!explicitPolicyBaseBranch || !checkRunBaseRef || checkRunBaseRef === explicitPolicyBaseBranch))
        prBaseSha = checkRunBaseSha
      const checkRunHeadSha = typeof githubObject(resolvedCheckRunPr.head)?.sha === 'string'
        ? (githubObject(resolvedCheckRunPr.head)!.sha as string).trim()
        : ''
      if (preListHeadSha === undefined && /^[0-9a-f]{40}$/i.test(checkRunHeadSha))
        preListHeadSha = checkRunHeadSha
    }
    let preListBaseMatches = true
    if ((prBaseSha === undefined || preListHeadSha === undefined) && options.workspaceDir) {
      await fetchLivePrMeta(true)
      if (preListHeadSha === undefined && livePrHeadSha !== undefined)
        preListHeadSha = livePrHeadSha
      if (prBaseSha !== undefined && livePrBaseSha !== undefined && livePrBaseSha.toLowerCase() !== prBaseSha.toLowerCase())
        preListBaseMatches = false
    }
    const preListBaseSha = prBaseSha
    const preListVerified = preListBaseMatches
      && preListBaseSha !== undefined
      && preListHeadSha !== undefined
      && preListHeadSha.toLowerCase() === options.headSha.toLowerCase()

    let collectedFiles: ReviewFileList | null = null
    let fileListMatchesReviewedCommits = true
    if (hasGitHubAuth && effectivePrNumber !== undefined) {
      const matchingReview = prepared && preListVerified && options.workspaceDir
        && prepared.repository === options.repository && prepared.prNumber === effectivePrNumber
        && prepared.baseSha === preListBaseSha && prepared.headSha === options.headSha
        ? prepared
        : undefined
      const filesRes = matchingReview
        ? ok(matchingReview.fileList)
        : await fetchPullRequestFiles(repoPath, effectivePrNumber, githubHelper)
      if (filesRes._tag === 'Ok') {
        collectedFiles = filesRes.value
        if (options.workspaceDir) {
          // Require a verified base and head both before and after `/pulls/{n}/files`; fail closed if missing or changed.
          const refreshed = await fetchLivePrMeta(false)
          const headMatchesFileList = preListVerified
            && refreshed
            && livePrHeadSha !== undefined
            && livePrHeadSha.toLowerCase() === options.headSha.toLowerCase()
          const baseMatchesFileList = preListVerified
            && refreshed
            && livePrBaseSha !== undefined
            && livePrBaseSha.toLowerCase() === preListBaseSha.toLowerCase()
          fileListMatchesReviewedCommits = headMatchesFileList && baseMatchesFileList
          if (fileListMatchesReviewedCommits)
            preparedPatch = matchingReview?.patch
        }
        if (!collectedFiles.hasBinaryFiles && collectedFiles.files.length > 0 && !collectedFiles.allFilesHaveTextPatch) {
          if (!livePrMetaVerified)
            await fetchLivePrMeta()
          const headMatchesFileList = livePrMetaVerified
            && livePrHeadSha !== undefined
            && livePrHeadSha.toLowerCase() === options.headSha.toLowerCase()
          const baseMatchesFileList = livePrMetaVerified
            && prBaseSha !== undefined
            && livePrBaseSha !== undefined
            && livePrBaseSha.toLowerCase() === prBaseSha.toLowerCase()
          const gitBinaryStatus = fileListMatchesReviewedCommits && headMatchesFileList && baseMatchesFileList
            ? await verifyGitCommitRangeBinaryStatus(
                options.workspaceDir,
                prBaseSha,
                options.headSha,
              )
            : 'unknown'
          if (gitBinaryStatus === 'binary') {
            collectedFiles = { ...collectedFiles, hasBinaryFiles: true }
          }
          else if (gitBinaryStatus === 'unknown') {
            preFlightBinaryStatusUnknown = true
            if (collectedFiles.hasAmbiguousZeroLineFiles)
              preFlightAmbiguousBinaryUnverified = true
          }
        }
      }
      else {
        log(`[pulld] system: Warning: failed to fetch pull request files for merge risk floor: ${filesRes.error.message}`)
      }
    }
    else if (!hasGitHubAuth && !options.skipSnapshot && options.workspaceDir) {
      collectedFiles = await collectPullRequestFilesFromGit(options.workspaceDir, options.baseRef)
    }

    let allPolicyLayersVerifiedOnBaseCommit = false
    const fileListComplete = collectedFiles !== null && collectedFiles.truncated !== true && fileListMatchesReviewedCommits
    reviewFiles = collectedFiles?.files
    completeFileList = fileListComplete
    const touchedPathsForPolicy = collectedFiles !== null
      ? collectedFiles.files.flatMap(file => (file.previousFilename ? [file.path, file.previousFilename] : [file.path]))
      : []
    const applyLoadedRepoConfig = (loaded: typeof repoConfig, mergeWithExisting = false, trusted = true): void => {
      repoConfig = mergeWithExisting ? combineEffectiveRepoPulldConfigs([repoConfig, loaded]) : loaded
      effectiveAutoMergeLabel = repoConfig.autoMergeLabel ?? DEFAULT_AUTO_MERGE_LABEL
      const refreshedProtected = [...new Set([
        ...(mergeWithExisting ? (effectiveProtectedPaths ?? []) : []),
        ...(options.protectedPaths ?? []),
        ...(repoConfig.protectedPaths ?? []),
      ])]
      effectiveProtectedPaths = refreshedProtected.length > 0 ? refreshedProtected : undefined
      refreshPolicyDerivedOptions(trusted)
      if (zeroTouchPromptInput && !stateKey && !automationScript && !routineName) {
        const refreshedDefaults = resolveZeroTouchDefaults({
          ...zeroTouchPromptInput,
          config: repoConfig,
        })
        if (refreshedDefaults)
          effectivePrompt = refreshedDefaults.prompt
      }
    }
    if (options.workspaceDir) {
      let loadedFromBaseCommit = false
      if (prBaseSha !== undefined) {
        let layeredRes = collectedFiles !== null
          ? await loadEffectiveRepoPulldConfig(
              options.workspaceDir,
              undefined,
              touchedPathsForPolicy,
              { commitSha: prBaseSha },
            )
          : await loadRepoPulldConfig(options.workspaceDir, undefined, { commitSha: prBaseSha })
        if (layeredRes._tag === 'Err' && hasGitHubAuth) {
          // Zero-checkout fork workflows and shallow clones may lack prBaseSha in local git:
          // load root + nested `.pulld.yaml` layers directly from GitHub Contents API pinned to prBaseSha.
          layeredRes = await loadEffectiveRepoPulldConfigFromReader(
            collectedFiles !== null ? touchedPathsForPolicy : [],
            createGitHubPolicyFileReader(prBaseSha),
          )
        }
        if (layeredRes._tag === 'Ok') {
          applyLoadedRepoConfig(layeredRes.value, false, fileListComplete)
          verifiedPolicyBaseSha = prBaseSha
          allPolicyLayersVerifiedOnBaseCommit = fileListComplete
          loadedFromBaseCommit = true
        }
        else {
          basePolicyUnverifiedReason = `Repository policy could not be verified at PR base commit ${prBaseSha.slice(0, 7)}.`
          if (!effectivePolicyBaseRef)
            applyLoadedRepoConfig(defaultRepoPulldConfig(), false, false)
          else
            refreshPolicyDerivedOptions(false)
          log(`[pulld] system: Warning: failed to load repository policy layers from verified PR base commit ${prBaseSha.slice(0, 7)} (${layeredRes.error.message}).`)
        }
      }
      else if (hasGitHubAuth && effectivePrNumber !== undefined) {
        basePolicyUnverifiedReason = 'PR base commit SHA could not be verified before loading repository policy.'
        if (!effectivePolicyBaseRef)
          applyLoadedRepoConfig(defaultRepoPulldConfig(), false, false)
        else
          refreshPolicyDerivedOptions(false)
        log(`[pulld] system: Warning: ${basePolicyUnverifiedReason}`)
      }
      if (collectedFiles === null && hasGitHubAuth && effectivePrNumber !== undefined) {
        basePolicyUnverifiedReason = basePolicyUnverifiedReason
          ?? 'Pull request files could not be listed to verify nested repository policy.'
        refreshPolicyDerivedOptions(false)
      }
      else if (collectedFiles?.truncated === true && hasGitHubAuth && effectivePrNumber !== undefined) {
        basePolicyUnverifiedReason = basePolicyUnverifiedReason
          ?? 'Pull request file list was truncated; nested repository policy could not be fully verified.'
        refreshPolicyDerivedOptions(false)
      }
      else if (!fileListMatchesReviewedCommits && hasGitHubAuth && effectivePrNumber !== undefined) {
        basePolicyUnverifiedReason = basePolicyUnverifiedReason
          ?? 'Pull request file list did not match the reviewed base and head commits; nested repository policy could not be verified.'
        refreshPolicyDerivedOptions(false)
      }
      if (!loadedFromBaseCommit && effectivePolicyBaseRef && collectedFiles !== null && touchedPathsForPolicy.length > 0) {
        // Merge fallback branch overrides with strictest-wins semantics so previously verified root protections are never discarded.
        const nestedRes = await loadEffectiveRepoPulldConfig(
          options.workspaceDir,
          effectivePolicyBaseRef,
          touchedPathsForPolicy,
          { literalBranchName: policyBaseRefIsLiteralBranch },
        )
        if (nestedRes._tag === 'Ok') {
          applyLoadedRepoConfig(nestedRes.value, true, false)
        }
        else {
          basePolicyUnverifiedReason = basePolicyUnverifiedReason ?? 'Nested repository policy could not be loaded from the base branch.'
          refreshPolicyDerivedOptions(false)
          log(`[pulld] system: Warning: failed to load nested .pulld.yaml layers (${nestedRes.error.message}).`)
        }
      }
      else if (!loadedFromBaseCommit && !effectivePolicyBaseRef) {
        // Never trust working-tree `.pulld.yaml` when neither baseRef nor verified PR base commit could load policy.
        applyLoadedRepoConfig(defaultRepoPulldConfig(), false, false)
      }
    }
    verifiedReviewInputs = allPolicyLayersVerifiedOnBaseCommit && verifiedPolicyBaseSha !== undefined
      && collectedFiles !== null && collectedFiles.files.length > 0
    if (verifiedReviewInputs && collectedFiles && hasGitHubAuth)
      verifiedFileList = collectedFiles
    if (options.workspaceDir && repoConfig.classifierMode === 'enforce' && !allPolicyLayersVerifiedOnBaseCommit) {
      // Allow enforce mode to fail closed on missing floor when root was verified on prBaseSha and only file list failed.
      if (!(collectedFiles === null && verifiedPolicyBaseSha !== undefined && verifiedPolicyBaseSha === prBaseSha)) {
        repoConfig = { ...repoConfig, classifierMode: 'observe' }
        log('[pulld] system: Clamping classifierMode from enforce to observe because all policy layers could not be loaded from the verified PR base commit.')
      }
    }

    if (trigger === 'pr_review' && workflowAllowedOutputs === undefined && !automationAllowedOutputsExplicit) {
      const verifiedLabelOptIn = trustTier === 'trusted'
        && effectivePrNumber !== undefined
        && hasAutoMergeOptInLabel(effectivePrLabels, effectiveAutoMergeLabel)
      const shouldAllowAutoMerge = trustTier === 'trusted'
        && !basePolicyUnverifiedReason
        && (repoConfig.autoMerge === true || verifiedLabelOptIn)
      if (shouldAllowAutoMerge) {
        if (!allowedOutputs.includes('enable_auto_merge'))
          allowedOutputs = [...allowedOutputs, 'enable_auto_merge']
        if (verifiedLabelOptIn && !/\benable_auto_merge\b/i.test(effectivePrompt))
          effectivePrompt = `${effectivePrompt.trimEnd()}\n\n${autoMergeEligibilityInstruction(repoConfig.classifierMode)}`
      }
      else if (allowedOutputs.includes('enable_auto_merge')) {
        allowedOutputs = allowedOutputs.filter(output => output !== 'enable_auto_merge')
      }
    }

    if (collectedFiles !== null) {
      const hasMergeConflicts = payloadPr?.mergeable_state === 'dirty'
        || effectiveContextJson?.mergeable_state === 'dirty'
        || effectiveContextJson?.mergeableState === 'dirty'
      allPrChangedPaths = collectedFiles.files.flatMap(file => (
        file.previousFilename ? [file.path, file.previousFilename] : [file.path]
      ))
      preFlightHasMergeConflicts = hasMergeConflicts
      preFlightHasBinaryFiles = collectedFiles.hasBinaryFiles
      mergeRiskFloor = evaluateMergeRiskFloor(collectedFiles.files, repoConfig.policy.mergeRisk, {
        ...(effectiveProtectedPaths ? { extraProtectedPaths: effectiveProtectedPaths } : {}),
        ...(repoConfig.policy.mergeRisk.ignorePaths ? { ignorePaths: repoConfig.policy.mergeRisk.ignorePaths } : {}),
        ...(hasMergeConflicts ? { hasMergeConflicts: true } : {}),
        ...(collectedFiles.hasBinaryFiles ? { hasBinaryFiles: true } : {}),
      })

      const classifierDecision = evaluateClassifierPolicy({
        floor: mergeRiskFloor,
        mode: repoConfig.classifierMode ?? 'observe',
        isRevert: Boolean(effectiveContextJson?.revertTarget),
        labels: effectivePrLabels,
        ...(repoConfig.breakGlassLabels ? { breakGlassLabels: repoConfig.breakGlassLabels } : {}),
        ...(hasMergeConflicts ? { hasMergeConflicts: true } : {}),
        ...(collectedFiles.hasBinaryFiles ? { hasBinaryFiles: true } : {}),
        ...(preFlightBinaryStatusUnknown ? { binaryStatusUnknown: true } : {}),
        mergeRiskPolicy: repoConfig.policy.mergeRisk,
      })
      breakGlassRelaxNonEssential = classifierDecision.relaxNonEssentialGates

      const prTitleForCve = typeof payloadPr?.title === 'string'
        ? payloadPr.title
        : typeof effectiveContextJson?.prTitle === 'string'
          ? effectiveContextJson.prTitle
          : ''
      const prBodyForCve = typeof payloadPr?.body === 'string'
        ? payloadPr.body
        : typeof effectiveContextJson?.prBody === 'string'
          ? effectiveContextJson.prBody
          : undefined
      const cveStructurePrecheck = evaluateCveDependencyFastTrack({
        title: prTitleForCve,
        ...(prBodyForCve ? { body: prBodyForCve } : {}),
        labels: effectivePrLabels,
        files: collectedFiles.files,
        isTrustedAuthor: trustTier === 'trusted',
        hasProtectedPaths: mergeRiskFloor.hasProtectedPaths,
        ciPassing: true,
      })
      const cveFastTrack = cveStructurePrecheck._tag === 'Eligible' && hasGitHubAuth && trigger === 'pr_review'
        ? evaluateCveDependencyFastTrack({
            title: prTitleForCve,
            ...(prBodyForCve ? { body: prBodyForCve } : {}),
            labels: effectivePrLabels,
            files: collectedFiles.files,
            isTrustedAuthor: trustTier === 'trusted',
            hasProtectedPaths: mergeRiskFloor.hasProtectedPaths,
            ciPassing: (await fetchHeadCiStatus(repoPath, options.headSha, githubHelper, await readCiRequiredContexts())) === 'passed',
          })
        : { _tag: 'Ineligible' as const, reason: cveStructurePrecheck._tag === 'Ineligible' ? cveStructurePrecheck.reason : 'GitHub CI verification unavailable.' }

      if (
        trigger === 'pr_review'
        && trustTier === 'trusted'
        && cveFastTrack._tag === 'Eligible'
        && workflowAllowedOutputs === undefined
        && !automationAllowedOutputsExplicit
        && !allowedOutputs.includes('enable_auto_merge')
      ) {
        allowedOutputs = [...allowedOutputs, 'enable_auto_merge']
        log(`[pulld] system: ${cveFastTrack.reason} Enabling CVE fast-track auto-merge.`)
      }

      const autoMergeOptIn = hasAutoMergeOptInLabel(effectivePrLabels, effectiveAutoMergeLabel)
      const repoAllowsAutoMerge = repoConfig.autoMerge !== false || autoMergeOptIn
      // The tier says only how the job runs. A review of our own change can be `untrusted` too, so ask GitHub who wrote it.
      const pull = liveReviewPr ?? payloadPr ?? resolvedCheckRunPr
      // The payload of a comment names no head, so a fork shows only here. A deleted fork has no name.
      const comesFromFork = isExternalFork || githubObject(pull?.head)?.repo === null
        || extractEventMetadata({ pull_request: pull as JsonObject | null }, options.repository).isFork === true
      const isOurs = async () => pull ? await isKnownInsideAuthor(pull, authorSource) || await isOwnApp(pull.user, authorSource) : trustTier === 'trusted'
      const securityDecision = shouldRunDedicatedSecurityPass({
        reviewers: repoConfig.policy.reviewers,
        files: collectedFiles.files,
        floor: mergeRiskFloor,
        isAutoMergeCandidate: repoAllowsAutoMerge && (
          allowedOutputs.includes('enable_auto_merge')
          || repoConfig.autoMerge === true
          || autoMergeOptIn
        ),
        isCveFastTrack: cveFastTrack._tag === 'Eligible',
        isExternalFork: comesFromFork,
        isOutsideAuthor: !comesFromFork && repoConfig.policy.reviewers.includes('security') && !await isOurs(),
        ...(effectiveProtectedPaths ? { protectedPaths: effectiveProtectedPaths } : {}),
        ...(repoConfig.systemProfile ? { systemProfile: repoConfig.systemProfile } : {}),
      })

      effectiveContextJson = {
        ...(effectiveContextJson ?? {}),
        mergeRiskFloor: {
          risk: mergeRiskFloor.risk._tag,
          easeFloor: mergeRiskFloor.easeFloor,
          reasons: [...mergeRiskFloor.reasons],
          isProseOnly: mergeRiskFloor.isProseOnly,
          hasSensitivePaths: mergeRiskFloor.hasSensitivePaths,
          hasProtectedPaths: mergeRiskFloor.hasProtectedPaths,
        },
        classifierPolicy: {
          mode: classifierDecision.mode,
          effectiveRisk: classifierDecision.effectiveRisk._tag,
          shadowRisk: classifierDecision.shadowRisk._tag,
          wouldChangeGate: classifierDecision.wouldChangeGate,
          breakGlassActive: classifierDecision.breakGlassActive,
          ...(classifierDecision.breakGlassTrigger ? { breakGlassTrigger: classifierDecision.breakGlassTrigger } : {}),
          reasons: [...classifierDecision.reasons],
        },
        securityPass: securityDecision._tag === 'Run'
          ? { status: 'run', reasons: [...securityDecision.reasons] }
          : { status: 'skip', reason: securityDecision.reason },
        ...(cveFastTrack._tag === 'Eligible'
          ? {
              cveFastTrack: {
                eligible: true,
                advisories: [...cveFastTrack.advisories],
                reason: cveFastTrack.reason,
              },
            }
          : {}),
        ...(repoConfig.sourcePolicyFiles?.some(path => path !== '.pulld.yaml')
          ? { policyFiles: [...repoConfig.sourcePolicyFiles] }
          : {}),
      }

      if (trigger === 'pr_review' && classifierDecision.breakGlassActive && !isDedicatedSecurityPass) {
        const mode = jobClassifierMode()
        const instruction = mode
          ? buildFourAxisClassifierPrompt(repoConfig.systemProfile, { breakGlassActive: true, mode })
          : BREAK_GLASS_INSTRUCTION
        effectivePrompt = `${effectivePrompt.trimEnd()}\n\n${instruction}`
      }
      if (trigger === 'pr_review' && securityDecision._tag === 'Run' && !options.isSecurityPass) {
        pendingSecurityPass = securityDecision
      }

      if (trigger === 'pr_review' && !effectiveModel) {
        effectiveModelTier = selectEffectiveModelTier(repoConfig.policy, {
          ease: mergeRiskFloor.easeFloor,
          worth: 3,
          hasProtectedPaths: mergeRiskFloor.hasProtectedPaths,
          hasSensitivePaths: mergeRiskFloor.hasSensitivePaths,
          isExternalFork,
          trustTier,
          isTrivial: mergeRiskFloor.isProseOnly || mergeRiskFloor.prodFiles === 0,
        })
      }
    }
  }

  // The security pass and a repair read the same settings again.
  const unknownSettings = options.isSecurityPass || options.requirePatchTargetPrNumber !== undefined ? undefined : describeUnknownSettings(repoConfig.unknownSettings)
  if (unknownSettings)
    log(`[pulld] system: Warning: ${unknownSettings}`)

  // Route issue triage and scheduled ci-review scans through modelTier instead of defaulting every non-PR job to flagship.
  if (!effectiveModel && effectiveModelTier === undefined) {
    const isIssueTriage = trigger === 'issue_opened'
      && allowedOutputs.includes('triage_issue')
      && !allowedOutputs.includes('propose_patch')
    const isCiReviewScan = trigger === 'schedule'
      && routineName?.trim().toLowerCase() === 'ci-review'
    if (isIssueTriage || isCiReviewScan) {
      effectiveModelTier = repoConfig.policy.preset === 'frugal' || repoConfig.policy.preset === 'rapid'
        ? 'fast'
        : 'standard'
    }
  }

  const prConformanceOptions = typeof repoConfig.prConformance === 'object' && repoConfig.prConformance !== null
    ? repoConfig.prConformance
    : undefined
  const templateBaseRef = verifiedPolicyBaseSha ?? verifiedPayloadBaseSha ?? effectivePolicyBaseRef ?? options.baseRef
  const loadLocalPrTemplatePinned = async (): Promise<string | null> => {
    if (!options.workspaceDir)
      return null
    // On PR jobs, never fall back to reading an unpinned PR head checkout template.
    if (isPrPreFlight && !templateBaseRef)
      return null
    return loadRepoPrTemplate(options.workspaceDir, templateBaseRef, prConformanceOptions?.template)
  }
  let resolvedPrTemplateText: string | null | undefined
  const resolveEffectivePrTemplateText = async (): Promise<string | null> => {
    if (resolvedPrTemplateText !== undefined)
      return resolvedPrTemplateText
    const localTemplate = await loadLocalPrTemplatePinned()
    if (localTemplate !== null) {
      resolvedPrTemplateText = localTemplate
      return localTemplate
    }
    if (hasGitHubAuth) {
      const communityTemplate = await fetchCommunityProfilePrTemplate({
        owner: parsedRepo.value.owner,
        repo: parsedRepo.value.name,
        ...(options.githubApiUrl ? { apiBaseUrl: options.githubApiUrl } : {}),
        request: async (apiPath) => {
          const res = await githubRest('read', apiPath)
          return res._tag === 'Ok' ? { ok: true, data: res.value.data } : { ok: false }
        },
      })
      if (communityTemplate !== null) {
        resolvedPrTemplateText = communityTemplate
        return communityTemplate
      }
    }
    resolvedPrTemplateText = null
    return null
  }

  /** True when this job has a right that a job for strangers never has, or when its review can end in a merge. */
  const canActAlone = async (): Promise<boolean> => {
    if (basePolicyUnverifiedReason || resolvedAllowedTools?.length || allowedOutputs.some(output => !UNTRUSTED_ALLOWED_OUTPUTS.includes(output)))
      return true
    if (!allowedOutputs.includes('post_review') || effectivePrNumber === undefined)
      return false
    // Somebody can add the label or turn on auto-merge after the event. No clear answer counts as yes.
    const live = await githubRest('read', `${repoPath}/pulls/${effectivePrNumber}`)
    const pr = live._tag === 'Ok' ? githubObject(live.value.data) : null
    return pr?.auto_merge !== null || !Array.isArray(pr.labels) || hasAutoMergeOptInLabel(extractLabelNames(pr.labels), effectiveAutoMergeLabel)
  }
  if (hasOutsideText && await canActAlone())
    leaveOutText()

  // Owner/bot PR conformance pre-flight: enable `update_pr` only when trusted, configured, author-allowed, non-break-glass, and non-conforming.
  if (trigger === 'pr_review' && trustTier === 'trusted' && effectivePrNumber !== undefined && repoConfig.prConformance && !breakGlassRelaxNonEssential && !isDedicatedSecurityPass) {
    await ensureBotIdentityResolved()
    const payloadPrUser = githubObject(payloadPr?.user)
    let prAuthor = typeof payloadPrUser?.login === 'string' && payloadPrUser.login.trim().length > 0
      ? payloadPrUser.login.trim()
      : undefined
    let prTitle = typeof payloadPr?.title === 'string'
      ? payloadPr.title
      : typeof effectiveContextJson?.prTitle === 'string'
        ? effectiveContextJson.prTitle
        : undefined
    let prBody = typeof payloadPr?.body === 'string'
      ? payloadPr.body
      : payloadPr?.body === null
        ? ''
        : typeof effectiveContextJson?.prBody === 'string'
          ? effectiveContextJson.prBody
          : undefined
    const payloadPrHead = githubObject(payloadPr?.head)
    const payloadHeadRepo = githubObject(payloadPrHead?.repo)
    const payloadHeadFullName = typeof payloadHeadRepo?.full_name === 'string' ? payloadHeadRepo.full_name.trim() : ''
    let prHeadRef = typeof payloadPrHead?.ref === 'string' && payloadPrHead.ref.trim().length > 0
      ? payloadPrHead.ref.trim()
      : undefined
    let prRecordForOwnership: Record<string, unknown> | undefined = payloadPr ?? undefined
    let isForkPr = payloadHeadFullName.length > 0 && payloadHeadFullName.toLowerCase() !== options.repository.toLowerCase()

    const needsBotOwnershipMeta = Boolean(
      prAuthor
      && isDedicatedBotLogin(prAuthor)
      && (prHeadRef === undefined || typeof payloadPrHead?.sha !== 'string'),
    )
    if (!isForkPr && hasGitHubAuth && (prAuthor === undefined || prTitle === undefined || prBody === undefined || needsBotOwnershipMeta)) {
      const prMetaRes = await githubRest('read', `${repoPath}/pulls/${effectivePrNumber}`)
      if (prMetaRes._tag === 'Ok') {
        const fetchedPr = githubObject(prMetaRes.value.data)
        if (fetchedPr) {
          prRecordForOwnership = fetchedPr
          const fetchedHead = githubObject(fetchedPr.head)
          const fetchedHeadRepo = githubObject(fetchedHead?.repo)
          const fetchedHeadFullName = typeof fetchedHeadRepo?.full_name === 'string' ? fetchedHeadRepo.full_name.trim() : ''
          if (fetchedHeadFullName && fetchedHeadFullName.toLowerCase() !== options.repository.toLowerCase())
            isForkPr = true
          if (typeof fetchedHead?.ref === 'string' && fetchedHead.ref.trim().length > 0)
            prHeadRef = fetchedHead.ref.trim()
          if (prAuthor === undefined) {
            const fetchedUser = githubObject(fetchedPr.user)
            if (typeof fetchedUser?.login === 'string' && fetchedUser.login.trim().length > 0)
              prAuthor = fetchedUser.login.trim()
          }
          if (prTitle === undefined && typeof fetchedPr.title === 'string')
            prTitle = fetchedPr.title
          if (prBody === undefined) {
            if (typeof fetchedPr.body === 'string')
              prBody = fetchedPr.body
            else if (fetchedPr.body === null)
              prBody = ''
          }
        }
      }
      else {
        log(`[pulld] system: Warning: failed to fetch PR #${effectivePrNumber} metadata for conformance check: ${prMetaRes.error.message}`)
      }
    }

    const authorAllowedByList = isPrConformanceAuthorAllowed(prAuthor, parsedRepo.value.owner, repoConfig.prConformance)
    const hasExplicitConformanceAuthors = typeof repoConfig.prConformance === 'object'
      && Array.isArray(repoConfig.prConformance.authors)
      && repoConfig.prConformance.authors.length > 0
    const authorAllowedAsOwnedPatchPr = !authorAllowedByList
      && !hasExplicitConformanceAuthors
      && resolvedIdentityIsVerifiedBot
      && Boolean(prAuthor && isDedicatedBotLogin(prAuthor))
      && prRecordForOwnership !== undefined
      && prHeadRef !== undefined
      && isAuthorizedExistingPatchPr(prRecordForOwnership, {
        repository: options.repository,
        branchName: prHeadRef,
      }, getTrustOptions())
    if (
      !isForkPr && prTitle !== undefined && (authorAllowedByList || authorAllowedAsOwnedPatchPr)
      && !(await isOutsideAuthor(prRecordForOwnership ?? {}) && await canActAlone())
    ) {
      const resolvedPrBody = prBody ?? ''
      const templateText = await resolveEffectivePrTemplateText()
      const conformance = checkPrConformance({
        title: prTitle,
        body: resolvedPrBody,
        templateText,
        ...(prConformanceOptions?.conventionalTitle !== undefined ? { conventionalTitle: prConformanceOptions.conventionalTitle } : {}),
        ...(prConformanceOptions?.forbidVerificationSection !== undefined ? { forbidVerificationSection: prConformanceOptions.forbidVerificationSection } : {}),
      })
      if (!conformance.conforms) {
        if (!allowedOutputs.includes('update_pr'))
          allowedOutputs = [...allowedOutputs, 'update_pr']
        allowedPrConformanceAuthors = resolvePrConformanceAuthors(
          parsedRepo.value.owner,
          repoConfig.prConformance,
        )
        allowImplicitOwnedPatchPrConformance = authorAllowedAsOwnedPatchPr
        effectiveContextJson = {
          ...(effectiveContextJson ?? {}),
          prConformance: {
            violations: conformance.violations.map(violation => ({
              field: violation.field,
              code: violation.code,
              message: violation.message,
            })),
            currentTitle: prTitle,
            currentBody: resolvedPrBody,
          },
        }
        // The policy lists this author for title and description fixes, so the agent gets the text after all.
        textLeftOut = undefined
        leftOutNote = undefined
        const identityConformanceDisclosure = resolvedIdentity?.disclosure && DISCLOSURE_LINE_PATTERN.test(resolvedIdentity.disclosure)
          ? resolvedIdentity.disclosure.trim()
          : undefined
        const customConformanceDisclosure = prConformanceOptions?.disclosure?.trim()
        const conformanceDisclosure = customConformanceDisclosure
          || (effectivePolicyUrl
            ? formatPrPatchDisclosure({
                ...(identityConformanceDisclosure ? { disclosure: identityConformanceDisclosure } : {}),
                policyUrl: effectivePolicyUrl,
              })
            : identityConformanceDisclosure)
        effectivePrompt = `${effectivePrompt.trimEnd()}\n\n${formatPrConformancePromptInstructions({
          prNumber: effectivePrNumber,
          title: prTitle,
          body: resolvedPrBody,
          violations: conformance.violations,
          template: conformance.effectiveTemplate,
          ...(conformanceDisclosure ? { disclosure: conformanceDisclosure } : {}),
          ...(prConformanceOptions?.conventionalTitle !== undefined ? { conventionalTitle: prConformanceOptions.conventionalTitle } : {}),
          ...(prConformanceOptions?.forbidVerificationSection !== undefined ? { forbidVerificationSection: prConformanceOptions.forbidVerificationSection } : {}),
        })}`
        log(`[pulld] system: PR #${effectivePrNumber} failed ${conformance.violations.length} PR conformance check(s); enabling update_pr.`)
      }
    }
  }

  // For jobs that open or update PRs via `propose_patch` (excluding direct-push repair jobs),
  // supply the effective PR template and description contract so opened PRs conform on first publish.
  if (allowedOutputs.includes('propose_patch') && options.requirePatchTargetPrNumber === undefined) {
    const templateText = repoConfig.prConformance
      ? await resolveEffectivePrTemplateText()
      : await loadLocalPrTemplatePinned()
    const effectiveTemplate = templateText && templateText.trim().length > 0
      ? templateText.trim()
      : (repoConfig.prConformance ? PR_CONFORMANCE_DEFAULT_TEMPLATE : null)
    if (effectiveTemplate !== null) {
      const identityDisclosure = resolvedIdentity?.disclosure && DISCLOSURE_LINE_PATTERN.test(resolvedIdentity.disclosure)
        ? resolvedIdentity.disclosure.trim()
        : undefined
      const configuredDisclosure = prConformanceOptions?.disclosure ?? identityDisclosure
      effectivePrompt = `${effectivePrompt.trimEnd()}\n\n${formatPrPatchPromptInstructions({
        template: effectiveTemplate,
        ...(configuredDisclosure ? { disclosure: configuredDisclosure } : {}),
        ...(effectivePolicyUrl ? { policyUrl: effectivePolicyUrl } : {}),
        ...(effectiveIssueNumber !== undefined ? { issueNumber: effectiveIssueNumber } : {}),
        ...(prConformanceOptions?.conventionalTitle !== undefined ? { conventionalTitle: prConformanceOptions.conventionalTitle } : {}),
        ...(prConformanceOptions?.forbidVerificationSection !== undefined ? { forbidVerificationSection: prConformanceOptions.forbidVerificationSection } : {}),
      })}`
    }
  }

  const trustedRepoLicenseKey = repoPolicyTrusted ? repoConfig.licenseKey : undefined
  const envLicensePublicKeyPem = process.env.PULLD_LICENSE_PUBLIC_KEY?.trim() || undefined
  const resolvedLicense = resolvePulldLicense({
    ...(options.licenseKey ? { envKey: options.licenseKey } : {}),
    ...(trustedRepoLicenseKey ? { repoConfigKey: trustedRepoLicenseKey } : {}),
    ...(options.licensePublicKeyPem ? { publicKeyPem: options.licensePublicKeyPem } : {}),
    ...(envLicensePublicKeyPem ? { envPublicKeyPem: envLicensePublicKeyPem } : {}),
  })
  if (options.licenseKey)
    addActionPrivateDetail(options.licenseKey)
  if (trustedRepoLicenseKey)
    addActionPrivateDetail(trustedRepoLicenseKey)
  const warning = licenseWarning(resolvedLicense)
  if (warning && !options.isSecurityPass)
    log(`[pulld] ${warning}`)
  const branding = reviewBranding(resolvedLicense)

  // Load prior review state and publish the initial review status.
  let lastReviewedSha: string | undefined
  let lastReviewedBaseRef: string | undefined
  let previousHeadline: string | undefined
  let previousReview: ReviewResult | undefined
  let checksEarlier = false
  let hasEarlierProblems = false
  let earlierProblems: StoredProblem[] = []
  let lostBlockers = 0
  let priorRepairLineage: RepairLineageState = { repairRound: 0, priorBlockingFingerprints: [] }
  let priorOverviewLookupFailed = false
  let workingCommentId: number | undefined
  let workingRunMarker: string | undefined
  let checkRunId: number | undefined
  let dismissedFingerprints: Set<string> = new Set()
  /** What people called intentional on other pull requests. */
  let memories: Memory[] = []
  /** What people closed on this pull request, as GitHub shows it now. */
  let closed: ClosedFinding[] = []
  const updateClosed = (threads: readonly unknown[] | undefined, comments: readonly Record<string, unknown>[]) => {
    closed = readClosed({ threads, comments, trustOptions })
    dismissedFingerprints = new Set(closed.map(({ id }) => id))
  }
  let incrementalDiffText: string | undefined
  let backend: ConcreteAgentBackend | undefined
  let model: string | undefined
  let terminalUsage: Usage | undefined
  let ruleFiles: string[] | undefined
  let failureReason: ActionRunResult['failureReason']
  let limit: Pick<ActionRunResult, 'limitConfirmed' | 'retryAt'> = {}
  let earlierBlockedReview: string | undefined
  let earlierPartialReview: string | undefined
  let partialOnThisCommit = false
  const followUpUsage: FollowUpUsage = {}
  let reportedHarnessIssues: HarnessIssueProposal[] = []

  // The outer review owns status during its automatic repair and security passes.
  const reviewLabels = !reviewOnly && hasGitHubAuth && !options.dryRun && !options.isSecurityPass
    && effectivePrNumber !== undefined && /^[a-f\d]{40}$/i.test(options.headSha)
    && ((trigger === 'pr_review' && allowedOutputs.includes('post_review'))
      || (trigger === 'repair' && options.requirePatchTargetPrNumber === undefined && allowedOutputs.includes('propose_patch')))
    ? createReviewLabels({
        github: githubHelper,
        repoPath,
        prNumber: effectivePrNumber,
        headSha: options.headSha,
        baseRef: explicitPolicyBaseBranch,
        baseSha: verifiedPolicyBaseSha,
        repository: options.repository,
        runUrl: safeRunUrl,
        trust: trustOptions,
        autoMergeLabel: effectiveAutoMergeLabel,
        optionalChecks: repoConfig.optionalChecks,
        log,
        signal: options.signal,
      })
    : undefined
  if (trigger === 'repair')
    await reviewLabels?.set('pulld:working')

  const readOwnLogin = async (): Promise<string | undefined> => {
    // The configured bot name is only a display name, so ask GitHub who we are.
    if (derivedAppAuth) {
      const app = await derivedAppAuth.identity(options.signal)
      return app._tag === 'Ok' ? `${app.value.slug.replace(/\[bot\]$/i, '')}[bot]` : undefined
    }
    const user = await githubRest('read', '/user')
    const login = user._tag === 'Ok' ? githubObject(user.value.data)?.login : undefined
    return typeof login === 'string' ? login : 'github-actions[bot]'
  }
  // The label was set by the last finished review, so it still counts when the comments cannot be read.
  const hasEarlierBlocker = (): boolean => blocksMerge(previousReview) || lostBlockers > 0
    || openProblems(earlierProblems, dismissedFingerprints).some(isBlockingFinding) || (priorOverviewLookupFailed && effectivePrLabels.includes('pulld:blocked'))

  /** Ends the run without a reviewer. An open problem of an earlier review keeps the check and the job red. */
  const endWithoutReview = async (blocked: boolean, title: string, message: string, review: ReviewReport): Promise<Result<ActionRunResult>> => {
    if (derivedAppAuth && !options.dryRun) {
      const createdCheck = await githubRest('check', `${repoPath}/check-runs`, {
        method: 'POST',
        body: {
          name: 'pulld / review',
          head_sha: options.headSha,
          status: 'completed',
          conclusion: blocked ? 'failure' : 'neutral',
          completed_at: new Date().toISOString(),
          ...(safeRunUrl ? { details_url: safeRunUrl } : {}),
          output: { title, summary: message },
        },
      })
      if (createdCheck._tag === 'Err')
        log(`[pulld] system: Warning: failed to post Check Run "pulld / review": ${createdCheck.error.message}`)
    }
    if (!blocked)
      return returnNeutralNoOp(message, review)
    const result: ActionRunResult = { jobId, review, status: 'failed', message, verifyRounds: [], proposals: [], published: [], shouldFail: true }
    log(`[pulld] system: ${message}`)
    await writeSummaryIfConfigured(options.summaryPath, result)
    return ok(result)
  }

  const reusePreviousReview = async (sinceSha: string, code: Extract<ReviewReport, { status: 'reused' }>['reason'], reason: string, skippedFiles: readonly string[] = []): Promise<Result<ActionRunResult>> => {
    if (sinceSha !== options.headSha)
      await reviewLabels?.set(null)
    const blocked = blocksMerge(previousReview)
    const verdict = blocked ? `The review of ${sinceSha.slice(0, 7)} still requires changes. Push a fix for a new review.` : reason
    const message = [verdict, describeUnreadFiles(skippedFiles, 'ignored by this repository')].filter(Boolean).join(' ')
    return endWithoutReview(blocked, blocked ? 'Fix the problems of the last review.' : 'Nothing new to review.', message, { status: 'reused', sha: sinceSha, reason: code })
  }

  const willUploadSnapshot = !options.skipSnapshot && Boolean(options.workspaceDir)
  if (trigger === 'pr_review' && effectivePrNumber !== undefined && hasGitHubAuth) {
    const inspectedRes = await inspectBotPrComments(repoPath, effectivePrNumber, trustOptions, githubHelper)
    let existingOverview: { id: number, body: string } | null = null
    if (inspectedRes._tag === 'Ok') {
      existingOverview = inspectedRes.value.overview
      if (inspectedRes.value.truncated)
        priorOverviewLookupFailed = true
    }
    else {
      priorOverviewLookupFailed = true
      log(`[pulld] system: Warning: failed to inspect prior review comments: ${inspectedRes.error.message}`)
    }

    const ownComments = inspectedRes._tag === 'Ok' ? inspectedRes.value.own : []
    // Without a comment of ours, there was no review before, and so no thread.
    const threads = ownComments.length > 0 ? await readThreads(effectivePrNumber) : undefined
    updateClosed(threads, ownComments)
    const closedRemarks = closedContext(closed)
    // The security check looks at everything again. Nobody tells it what to leave out.
    if (closedRemarks.length > 0 && !isDedicatedSecurityPass) {
      effectiveContextJson = { ...effectiveContextJson, closedRemarks }
      effectivePrompt = `${effectivePrompt.trimEnd()}\n\n${CLOSED_REMARKS_PROMPT}`
    }
    const priorFindingsRes = await fetchOpenBotPriorFindings(
      repoPath,
      effectivePrNumber,
      trustOptions,
      dismissedFingerprints,
      githubHelper,
    )
    if (dismissedFingerprints.size > 0 && !isDedicatedSecurityPass) {
      effectiveContextJson = {
        ...(effectiveContextJson ?? {}),
        closedFindings: [...dismissedFingerprints],
      }
    }

    let priorOpenFindingsCount = 0
    previousReview = existingOverview ? readFinishedReview(existingOverview.body) : undefined
    if (existingOverview || (priorFindingsRes._tag === 'Ok' && priorFindingsRes.value.length > 0)) {
      const recalled = recallProblems({ review: previousReview, threads: threads ?? await readThreads(effectivePrNumber), trustOptions })
      earlierProblems = recalled.problems
      lostBlockers = recalled.lostBlockers
    }
    const priorFindings = new Map<string, JsonObject>()
    for (const problem of openProblems(earlierProblems, dismissedFingerprints))
      priorFindings.set(problem.id, priorFindingContext(problem))
    if (priorFindingsRes._tag === 'Ok') {
      priorOpenFindingsCount = priorFindingsRes.value.length
      for (const entry of priorFindingsRes.value) {
        priorFindings.set(entry.fingerprint, {
          fingerprint: entry.fingerprint,
          ...(entry.path ? { path: entry.path } : {}),
          ...(entry.line !== undefined ? { line: entry.line } : {}),
          ...(entry.summary ? { summary: entry.summary } : {}),
          // GitHub can only give the first line of an outdated thread. What we know is newer.
          ...priorFindings.get(entry.fingerprint),
        })
      }
    }
    if (priorFindings.size > 0) {
      effectiveContextJson = { ...(effectiveContextJson ?? {}), priorFindings: [...priorFindings.values()] }
      effectivePrompt = `${effectivePrompt.trimEnd()}\n\n${EARLIER_PROBLEMS_PROMPT}`
      hasEarlierProblems = true
    }
    if (priorFindingsRes._tag === 'Err') {
      log(`[pulld] system: Warning: failed to inspect prior inline review findings: ${priorFindingsRes.error.message}`)
    }

    if (existingOverview) {
      lastReviewedSha = extractReviewedSha(existingOverview.body)
      lastReviewedBaseRef = extractReviewedBaseRef(existingOverview.body)
      previousHeadline = extractEffectivePreviousHeadline(existingOverview.body)
      if (blocksMerge(readReviewResult(existingOverview.body)))
        earlierBlockedReview = existingOverview.body
      const shown = readReviewResult(existingOverview.body)
      // A run that stopped halfway keeps the earlier result inside its own.
      partialOnThisCommit = [shown, shown?.previous].some(review => review?.failedCommit === options.headSha)
      if (shown?.failedCommit === options.headSha)
        earlierPartialReview = existingOverview.body
      priorRepairLineage = extractRepairLineage(existingOverview.body)
      if (hasRepairLineage(priorRepairLineage)) {
        effectiveContextJson = {
          ...(effectiveContextJson ?? {}),
          repairLineage: {
            repairRound: priorRepairLineage.repairRound,
            priorBlockingFingerprints: [...priorRepairLineage.priorBlockingFingerprints],
          },
        }
        if (priorRepairLineage.repairRound >= repoConfig.policy.repairMaxRounds) {
          effectivePrompt = `${effectivePrompt.trimEnd()}\n\nConvergence cap reached (${priorRepairLineage.repairRound}/${repoConfig.policy.repairMaxRounds} repair rounds). If blocking defects persist, recommend stepping back and reconsidering the approach instead of another automated fix round.`
        }
      }
    }

    const isAutomaticPrEvent = normalizedEventName === 'pull_request' || normalizedEventName === 'pull_request_target'
    const prBaseTargetChanged = Boolean(
      (effectivePolicyBaseBranch && lastReviewedBaseRef && lastReviewedBaseRef !== effectivePolicyBaseBranch)
      || (options.eventPayload?.action === 'edited' && isPlainObject(options.eventPayload?.changes) && 'base' in options.eventPayload.changes),
    )
    // An old overview cannot prove that today's required passes ran.
    const sameHead = lastReviewedSha?.toLowerCase() === options.headSha.toLowerCase()
    // Even an artifact-only push needs a new review when the base moved.
    const currentBaseSha = verifiedPrBaseSha ?? verifiedPolicyBaseSha
    const reviewBaseChanged = currentBaseSha && existingOverview
      && extractReviewedBaseSha(existingOverview.body) !== currentBaseSha
    const needsFreshEvidence = reviewBaseChanged
      || (dismissedFingerprints.size > 0 && blocksMerge(previousReview))
      || isDedicatedSecurityPass
      || (pendingSecurityPass && options.dedicatedSecurityPass !== false)
      || repoConfig.classifierMode === 'enforce'
    const canReuse = !forceFullReview && !prBaseTargetChanged && !basePolicyUnverifiedReason && !needsFreshEvidence
    // A label is a person who asks for a review now.
    const skip: SkipDecision = isAutomaticPrEvent && eventAction !== 'labeled' && allowedOutputs.includes('post_review')
      ? await decideSkip(liveReviewPr ?? payloadPr ?? {}, authorSource, verifiedReviewInputs && mergeRiskFloor && !priorOverviewLookupFailed
          ? { allowed: repoConfig.allowSkipReview !== false, floor: mergeRiskFloor }
          : undefined)
      : { _tag: 'NotAsked' }
    // A second start of the same run is a person who asks for a review now too. An open problem needs one.
    const onlyDocs = skip._tag !== 'Skip' && repoConfig.skipProseOnly === true && isAutomaticPrEvent && eventAction !== 'labeled' && !options.isRestarted
      && allowedOutputs.includes('post_review') && !isDedicatedSecurityPass && verifiedReviewInputs
      && !priorOverviewLookupFailed && priorFindingsRes._tag === 'Ok' && priorFindings.size === 0 && !hasEarlierBlocker()
      && reviewFiles !== undefined && mergeRiskFloor !== undefined && changesOnlyDocs(reviewFiles, mergeRiskFloor)
    const skipsReview = skip._tag === 'Skip' || onlyDocs
    if (lastReviewedSha && isAutomaticPrEvent && sameHead && (canReuse || skipsReview)) {
      if (existingOverview && verifiedReviewInputs && verifiedPolicyBaseSha && lastReviewedBaseRef === explicitPolicyBaseBranch)
        await reviewLabels?.settle(existingOverview.id)
      else
        await reviewLabels?.set(null)
      return reusePreviousReview(lastReviewedSha, 'same_head', `Head ${options.headSha.slice(0, 7)} already reviewed. No reviewable changes since last review.`)
    }
    if (skipsReview) {
      if (options.dryRun)
        return returnNeutralNoOp(onlyDocs ? 'Only documentation changed.' : 'The author asked for no review.')
      const isBlocked = hasEarlierBlocker()
      await reviewLabels?.set(isBlocked ? 'pulld:blocked' : null)
      const posted = await publishSkip({
        ...branding,
        github: githubHelper,
        repoPath,
        prNumber: effectivePrNumber,
        overviewId: existingOverview?.id,
        ownLogin: await readOwnLogin(),
        ...(skip._tag === 'Skip' ? { reason: skip.reason } : { skippedFor: 'docs' }),
        isBlocked,
        repository: options.repository,
        headSha: options.headSha,
        ...(lastReviewedSha ? { lastReviewedSha } : {}),
        ...(hasRepairLineage(priorRepairLineage) ? { repairLineage: priorRepairLineage } : {}),
        ...(previousReview ? { previousReview } : {}),
        ...(safeRunUrl ? { runUrl: safeRunUrl } : {}),
        ...(effectivePolicyUrl ? { policyUrl: effectivePolicyUrl } : {}),
        ...(options.identity?.disclosure ? { disclosure: options.identity.disclosure } : {}),
      })
      if (posted._tag === 'Err')
        return posted
      return endWithoutReview(posted.value.blocks, posted.value.title, posted.value.summary, { status: 'incomplete', sha: options.headSha, reason: onlyDocs ? 'only_docs' : 'author_asked' })
    }
    if (skip._tag === 'Refused') {
      skipRefused = skip.why
      log(`[pulld] system: ${skipRefused}`)
    }
    if (lastReviewedSha && canReuse) {
      if (options.workspaceDir) {
        const incrementalResult = await computeIncrementalReviewDiff(options.workspaceDir, lastReviewedSha, {
          headSha: options.headSha,
          ...(repoConfig.policy.mergeRisk.ignorePaths ? { ignorePaths: repoConfig.policy.mergeRisk.ignorePaths } : {}),
        })
        if (
          incrementalResult._tag === 'NoReviewableChanges'
          && isAutomaticPrEvent
          && !mergeRiskFloor?.hasProtectedPaths
          && !mergeRiskFloor?.hasSensitivePaths
        ) {
          return reusePreviousReview(lastReviewedSha, 'ignored_changes', `Only ignored data files changed since ${lastReviewedSha.slice(0, 7)}.`, incrementalResult.skippedFiles)
        }
        if (incrementalResult._tag === 'Diff') {
          const candidateIncrementalDiff = incrementalResult.diff
          const priorVerdictReady = previousReview?.result === 'ready'
          const intentDecision = classifyDeterministicIntentDelta({
            incrementalDiff: candidateIncrementalDiff,
            diffTruncated: incrementalResult.truncated,
            hasProtectedOrSensitivePaths: Boolean(mergeRiskFloor?.hasProtectedPaths || mergeRiskFloor?.hasSensitivePaths),
            priorVerdictReady,
            priorOpenFindingsCount,
            hasHumanApprovalOrAutoMergeLabel: hasAutoMergeOptInLabel(effectivePrLabels, effectiveAutoMergeLabel),
            ...(effectiveProtectedPaths ? { extraProtectedPaths: effectiveProtectedPaths } : {}),
          })
          if (intentDecision._tag === 'ShortCircuitReview' && incrementalResult.builtFiles.length === 0 && isAutomaticPrEvent && repoConfig.reuseApprovalOnSameIntent !== false) {
            return reusePreviousReview(lastReviewedSha, 'same_intent', `${intentDecision.reason} Skipped redundant re-review (0 LLM spend).`, incrementalResult.skippedFiles)
          }
          if (intentDecision._tag === 'FullReviewRequired' || incrementalResult.truncated) {
            effectiveContextJson = {
              ...(effectiveContextJson ?? {}),
              intentDelta: {
                intentClass: intentDecision.intentClass,
                decision: intentDecision._tag,
                reason: intentDecision.reason,
              },
            }
          }
          else if (willUploadSnapshot) {
            incrementalDiffText = candidateIncrementalDiff
            effectiveContextJson = {
              ...(effectiveContextJson ?? {}),
              incrementalDiffFile: '.pulld-incremental.patch',
              incrementalReview: {
                sinceHeadSha: lastReviewedSha,
                diffFile: '.pulld-incremental.patch',
              },
              intentDelta: {
                intentClass: intentDecision.intentClass,
                decision: intentDecision._tag,
                reason: intentDecision.reason,
              },
            }
            const carryForwardNote = intentDecision._tag === 'IncrementalWithCarryForward' && repoConfig.reuseApprovalOnSameIntent !== false
              ? ' Verify whether this delta stays within prior review intent and scope so prior approval or auto-merge can carry forward without a new human round.'
              : ''
            effectivePrompt = `${effectivePrompt.trimEnd()}\n\nIncremental review: focus on changes since \`${lastReviewedSha.slice(0, 7)}\`. Read \`.pulld-incremental.patch\` first and re-verify prior findings.${carryForwardNote}`
          }
        }
      }
    }

    // The security check looks at everything again, so it gets none of them.
    if (!isDedicatedSecurityPass) {
      const read = await readMemories({ github: githubHelper, graphql: askGitHub, repoPath, owner: parsedRepo.value.owner, name: parsedRepo.value.name, prNumber: effectivePrNumber, trustOptions })
      if (read._tag === 'Err')
        log(`[pulld] system: Warning: failed to read the memories of this repository, so this review folds nothing away: ${read.error.message}`)
      memories = read._tag === 'Ok' ? read.value : []
      if (memories.length > 0)
        effectiveContextJson = { ...effectiveContextJson, remembered: memoryContext(memories) }
    }

    await reviewLabels?.set('pulld:working')
    if (effectivePostWorkingComment && !options.dryRun) {
      workingRunMarker = `<!-- pulld:working-run:${options.headSha.trim().slice(0, 12)}:${randomUUID().slice(0, 8)} -->`
      const workingReview = renderWorkingStatusComment({
        ...branding,
        repository: options.repository,
        headSha: options.headSha,
        ...(lastReviewedSha ? { lastReviewedSha } : {}),
        ...(hasRepairLineage(priorRepairLineage) ? { repairLineage: priorRepairLineage } : {}),
        prNumber: effectivePrNumber,
        ...(options.runUrl ? { runUrl: options.runUrl } : {}),
        ...(effectivePolicyUrl ? { policyUrl: effectivePolicyUrl } : {}),
        ...(previousReview ? { previousReview } : {}),
        ...(options.identity?.disclosure ? { disclosure: options.identity.disclosure } : {}),
      })
      const [overviewMarker, ...overviewLines] = workingReview.split('\n')
      const workingBody = [overviewMarker, workingRunMarker, ...overviewLines].join('\n')
      if (existingOverview) {
        const patched = await githubRest('comment', `${repoPath}/issues/comments/${existingOverview.id}`, {
          method: 'PATCH',
          body: { body: workingBody },
        })
        if (patched._tag === 'Ok')
          workingCommentId = existingOverview.id
        else
          log(`[pulld] system: Warning: failed to update Reviewing status comment: ${patched.error.message}`)
      }
      else {
        const created = await githubRest('comment', `${repoPath}/issues/${effectivePrNumber}/comments`, {
          method: 'POST',
          body: { body: workingBody },
        })
        if (created._tag === 'Ok') {
          const obj = githubObject(created.value.data)
          if (githubId(obj?.id))
            workingCommentId = obj.id
        }
        else {
          log(`[pulld] system: Warning: failed to post Reviewing status comment: ${created.error.message}`)
        }
      }
    }

    if (derivedAppAuth && !options.dryRun) {
      const createdCheck = await githubRest('check', `${repoPath}/check-runs`, {
        method: 'POST',
        body: {
          name: 'pulld / review',
          head_sha: options.headSha,
          status: 'in_progress',
          ...(safeRunUrl ? { details_url: safeRunUrl } : {}),
          output: {
            title: 'Reviewing pull request',
            summary: 'Pulldemon is reviewing this pull request.',
          },
        },
      })
      if (createdCheck._tag === 'Ok') {
        const obj = githubObject(createdCheck.value.data)
        if (githubId(obj?.id))
          checkRunId = obj.id
      }
      else {
        log(`[pulld] system: Warning: failed to create Check Run "pulld / review": ${createdCheck.error.message}`)
      }
    }
  }

  const reviewRetryFor = (reason: ReviewCapacityReason | undefined): { retry: ReviewRetry } | Record<string, never> =>
    reason && requiresReviewVerdict(trigger, allowedOutputs) && verifiedReviewInputs && verifiedPolicyBaseSha && explicitPolicyBaseBranch
    && /^[a-f0-9]{40}$/i.test(options.headSha)
      ? { retry: { reason, headSha: options.headSha, baseSha: verifiedPolicyBaseSha, baseRef: explicitPolicyBaseBranch } }
      : {}

  const updateWorkingCommentStatus = async (status: WorkingStatus, reason?: ReviewCapacityReason, body?: string): Promise<void> => {
    if (workingCommentId === undefined || effectivePrNumber === undefined || workingRunMarker === undefined)
      return
    const commentPath = `${repoPath}/issues/comments/${workingCommentId}`
    let current = await githubRest('comment', commentPath, { method: 'GET' })
    if (current._tag === 'Err' && current.error._tag === 'Transient')
      current = await githubRest('comment', commentPath, { method: 'GET' })
    if (current._tag === 'Err') {
      log(`[pulld] system: Warning: skipped status comment update (could not verify current comment): ${current.error.message}`)
      return
    }
    const currentBody = githubObject(current.value.data)?.body
    if (typeof currentBody !== 'string' || !currentBody.includes(workingRunMarker))
      return
    const statusBody = body ?? renderWorkingStatusComment({
      ...branding,
      prNumber: effectivePrNumber,
      repository: options.repository,
      headSha: options.headSha,
      status,
      ...reviewRetryFor(reason),
      ...(lastReviewedSha ? { lastReviewedSha } : {}),
      ...(hasRepairLineage(priorRepairLineage) ? { repairLineage: priorRepairLineage } : {}),
      ...(previousReview ? { previousReview } : {}),
      ...(safeRunUrl ? { runUrl: safeRunUrl } : {}),
      ...(effectivePolicyUrl ? { policyUrl: effectivePolicyUrl } : {}),
      ...(options.identity?.disclosure ? { disclosure: options.identity.disclosure } : {}),
    })
    const patched = await githubRest('comment', commentPath, {
      method: 'PATCH',
      body: { body: statusBody },
    })
    if (patched._tag === 'Err')
      log(`[pulld] system: Warning: failed to update status comment: ${patched.error.message}`)
  }

  const updateInProgressCheckRun = async (statusLine: string): Promise<void> => {
    if (checkRunId === undefined)
      return
    const patched = await githubRest('check', `${repoPath}/check-runs/${checkRunId}`, {
      method: 'PATCH',
      body: {
        status: 'in_progress',
        ...(safeRunUrl ? { details_url: safeRunUrl } : {}),
        output: {
          title: 'Reviewing pull request',
          summary: statusLine,
        },
      },
    })
    if (patched._tag === 'Err')
      log(`[pulld] system: Warning: failed to update Check Run "pulld / review": ${patched.error.message}`)
  }

  const progressNow = options.progressNow ?? (() => Date.now())
  const progressProjector = checkRunId !== undefined
    ? createProgressProjector({
        minIntervalMs: options.progressMinIntervalMs ?? DEFAULT_PROGRESS_MIN_INTERVAL_MS,
        now: progressNow,
        // Wait one full interval after creating the Check Run.
        initialLastEmitAtMs: progressNow(),
        onEmit: payload => updateInProgressCheckRun(payload.statusLine),
        onError: (error) => {
          const msg = error instanceof Error ? error.message : String(error)
          log(`[pulld] system: Warning: failed to project live progress: ${msg}`)
        },
      })
    : undefined

  const completeCheckRun = async (conclusion: 'success' | 'neutral' | 'failure', title: string, summary: string): Promise<boolean> => {
    await progressProjector?.stop()
    if (checkRunId === undefined || !derivedAppAuth)
      return true
    const provider = backend && model ? `${backend} (${model})` : backend ?? model
    const summaryParts: string[] = [summary]
    if (reportedHarnessIssues.length > 0)
      summaryParts.push(`Reported ${reportedHarnessIssues.length} harness issue(s).`)
    if (followUpUsage.security || followUpUsage.repair)
      summaryParts.push(...reviewUsageLines(provider, terminalUsage, followUpUsage))
    else if (provider || terminalUsage)
      summaryParts.push([provider, terminalUsage && formatUsage(terminalUsage)].filter(Boolean).join(' · '))
    const fullSummary = summaryParts.join('\n\n')
    const harnessText = renderHarnessIssuesDetails(
      reportedHarnessIssues,
      actionPrivateDetails.length > 0 ? actionPrivateDetails : undefined,
    )
    const traceText = renderAgentTraceDetails(agentTrace, actionPrivateDetails.length > 0 ? actionPrivateDetails : undefined)
    const combinedCheckText = [harnessText, traceText].filter((part): part is string => Boolean(part)).join('\n\n')
    const patched = await githubRest('check', `${repoPath}/check-runs/${checkRunId}`, {
      method: 'PATCH',
      body: {
        status: 'completed',
        conclusion,
        completed_at: new Date().toISOString(),
        ...(safeRunUrl ? { details_url: safeRunUrl } : {}),
        output: {
          title,
          summary: fullSummary,
          ...(combinedCheckText ? { text: combinedCheckText } : {}),
        },
      },
    })
    if (patched._tag === 'Err') {
      log(`[pulld] system: Warning: failed to complete Check Run "pulld / review": ${patched.error.message}`)
      return false
    }
    return true
  }

  /** `blocks` also covers a job that ends red beside a grey check. */
  const failedReview = (cause?: string, result: WorkingStatus['result'] = 'error'): WorkingStatus => ({ result, state: 'failed', ...(cause ? { cause } : {}), blocks: true })
  const securityStopped = failedReview('The security check did not finish.', 'incomplete')
  const answerMissing = failedReview('The reviewer left out an answer that this repository requires.', 'incomplete')
  const noAnswer: WorkingStatus = { result: 'skipped', state: 'failed', cause: 'The reviewer gave no answer.' }
  const brokenTool = failedReview('A tool setting of this repository does not work.')

  /** The comment is for everyone. The check also holds the technical detail. */
  const stopReview = async (
    status: WorkingStatus,
    detail: string,
    conclusion: 'neutral' | 'failure' = 'neutral',
    retryReason?: ReviewCapacityReason,
  ): Promise<void> => {
    await progressProjector?.stop()
    await updateWorkingCommentStatus(status, retryReason)
    await completeCheckRun(conclusion, notReviewedHeadline(status), detail)
    await reviewLabels?.set(null)
  }

  const MAX_METADATA_PR_DIFF_CHARS = 64_000
  const effectiveDiffBaseSha = verifiedPolicyBaseSha ?? verifiedPrBaseSha ?? verifiedPayloadBaseSha
  const needsReviewDiff = trigger === 'pr_review' || allowedOutputs.includes('post_review')
  const { ignorePaths } = repoConfig.policy.mergeRisk
  let capturedDiff = preparedPatch
  if (!capturedDiff && options.workspaceDir && (effectiveDiffBaseSha || options.baseRef) && needsReviewDiff) {
    const pinned = generated?.pinned
    capturedDiff = pinned && pinned.baseSha === effectiveDiffBaseSha && pinned.headSha === options.headSha
      ? pinned.patch
      : await capturePullRequestDiffText(options.workspaceDir, options.baseRef, {
          ...(effectiveDiffBaseSha ? { baseSha: effectiveDiffBaseSha } : {}),
          headSha: options.headSha,
          ...(ignorePaths ? { ignorePaths } : {}),
        })
  }
  // A shallow checkout has no base commit, so ask GitHub for the diff.
  if (!capturedDiff && allowedOutputs.includes('post_review') && hasGitHubAuth) {
    capturedDiff = await fetchPullRequestDiffFromGitHub({
      repoPath,
      ...(effectivePrNumber !== undefined ? { prNumber: effectivePrNumber } : {}),
      ...(effectiveDiffBaseSha ? { baseSha: effectiveDiffBaseSha } : {}),
      headSha: options.headSha,
      ...(ignorePaths ? { ignorePaths } : {}),
      github: githubHelper,
      ...(options.githubApiUrl ? { apiUrl: options.githubApiUrl } : {}),
      fetch: fetchFn,
      ...(options.signal ? { signal: options.signal } : {}),
    })
  }
  // Only GitHub's own file list can confirm that a pull request changes nothing.
  const changedPaths = completeFileList ? reviewFiles?.map(file => file.path) : undefined
  if (capturedDiff && capturedDiff.files.length === 0 && changedPaths?.length !== 0)
    capturedDiff = undefined
  // The same list catches a file that the diff lacks for any reason.
  const unlistedFiles = capturedDiff && changedPaths ? changedPaths.filter(path => !capturedDiff!.files.includes(path)) : []
  const diffText = capturedDiff?.diff
  const baseMetadata: JsonObject | undefined = options.metadata
    ? (isDedicatedSecurityPass && 'incremental' in options.metadata
        ? Object.fromEntries(Object.entries(options.metadata).filter(([key]) => key !== 'incremental'))
        : options.metadata)
    : undefined
  const includeMetadataPrDiff = !willUploadSnapshot && allowedOutputs.includes('post_review') && capturedDiff !== undefined
  const isGenerated = (path: string): boolean => capturedDiff?.generatedFiles.includes(path) === true || isGeneratedPath(path, ignorePaths)
  const fitDiff = (diff: string, maxChars: number) => fitReviewDiff(diff, maxChars, isGenerated)
  const metadataFit = includeMetadataPrDiff ? fitDiff(capturedDiff!.diff, MAX_METADATA_PR_DIFF_CHARS) : undefined
  const metadataPrDiffTruncated = allowedOutputs.includes('post_review')
    && (capturedDiff?.truncated === true || metadataFit?.truncated === true)
  const metadataPrDiff = metadataFit?.diff
  const fallbackDiffCap = 64 * 1024
  const rawContextDiff = typeof effectiveContextJson?.diff === 'string' && effectiveContextJson.diff.trim().length > 0
    ? effectiveContextJson.diff
    : undefined
  const contextFit = rawContextDiff !== undefined ? fitDiff(rawContextDiff, fallbackDiffCap) : undefined
  const contextDiff = contextFit?.diff
  const snapshotHasPinnedDiff = willUploadSnapshot && capturedDiff !== undefined
  const usesContextFallbackDiff = !snapshotHasPinnedDiff
    && metadataPrDiff === undefined
    && allowedOutputs.includes('post_review')
    && contextDiff !== undefined
    && baseMetadata?.prDiff === undefined
  const effectivePrDiff = metadataPrDiff ?? (usesContextFallbackDiff ? contextDiff : undefined)
  const effectivePrDiffTruncated = metadataPrDiffTruncated
    || baseMetadata?.prDiffTruncated === true
    || (usesContextFallbackDiff && contextFit?.truncated === true)
  const hasExplicitMetadataPrDiff = typeof baseMetadata?.prDiff === 'string' && baseMetadata.prDiff.trim().length > 0
  const securityDiffTruncated = capturedDiff?.truncated === true || effectivePrDiffTruncated
  const omittedDiffFiles = readingOrder([
    ...unlistedFiles,
    ...(capturedDiff?.omittedFiles ?? []),
    ...(metadataFit?.omittedFiles ?? []),
    ...(usesContextFallbackDiff ? contextFit?.omittedFiles ?? [] : []),
  ], isGenerated)
  const unreadFiles = describeUnreadFiles(capturedDiff?.skippedFiles ?? [], 'built file')
  const isLargeChange = (diffText ?? baseMetadata?.prDiff?.toString() ?? '').length > LARGE_DIFF_CHARS
  const notRead = [unreadFiles, isLargeChange ? describeUnprovenRead('reviewer', []) : undefined].filter(Boolean).join(' ') || undefined
  const securityDiffDelivered = willUploadSnapshot
    ? snapshotHasPinnedDiff
    : (metadataPrDiff !== undefined || hasExplicitMetadataPrDiff)
  const securityDiffIncompleteReason = securityDiffTruncated
    ? 'PR diff was truncated; complete diff coverage is required for security review.'
    : !securityDiffDelivered || unlistedFiles.length > 0
        ? 'Complete pinned PR diff could not be captured; complete diff coverage is required for security review.'
        : undefined
  const partialDiffReason = securityDiffTruncated
    ? 'The diff is too large to review in full'
    : unlistedFiles.length > 0
      ? 'The diff does not contain every changed file'
      : willUploadSnapshot
        ? 'The review had no diff to read. If the checkout is shallow, set `fetch-depth: 0` in the `actions/checkout` step'
        : 'GitHub did not return the diff. Run the workflow again. If the pull request is very large, split it'
  if (isDedicatedSecurityPass && securityDiffIncompleteReason) {
    const failure: TaskFailure = {
      _tag: 'Permanent',
      message: securityDiffIncompleteReason,
    }
    await stopReview(failedReview(securityDiffTruncated ? 'The change is too large for the security check.' : 'GitHub did not return the change for the security check.', 'incomplete'), failure.message, 'failure')
    return err(failure)
  }

  const reviewedPr = isPayloadPrComment && payloadIssueNumber === effectivePrNumber
    ? payloadIssue
    : payloadPr ?? resolvedCheckRunPr ?? liveReviewPr
  const relatedWork = trigger === 'pr_review' && !isDedicatedSecurityPass && allowedOutputs.includes('post_review')
    && effectivePrNumber !== undefined && hasGitHubAuth
    && (willUploadSnapshot || (!effectivePrDiffTruncated && baseMetadata?.prContext === undefined))
    ? await fetchRelatedWork({
        repository: options.repository,
        repoPath,
        prNumber: effectivePrNumber,
        text: [reviewedPr?.title ?? effectiveContextJson?.prTitle, reviewedPr?.body ?? effectiveContextJson?.prBody]
          .filter(value => typeof value === 'string')
          .join('\n'),
        github: githubHelper,
        privateDetails: actionPrivateDetails,
        ...(options.signal ? { signal: options.signal } : {}),
        log,
      })
    : []
  const snapshotExtraFiles: Record<string, string> = {}
  if (diffText) {
    snapshotExtraFiles['.pulld-diff.patch'] = diffText
    effectiveContextJson = {
      ...(effectiveContextJson ?? {}),
      ...(effectiveDiffBaseSha ? { baseSha: effectiveDiffBaseSha } : {}),
      ...(/^[a-f\d]{40}$/i.test(options.headSha.trim()) ? { headSha: options.headSha.trim() } : {}),
      diffFile: '.pulld-diff.patch',
      ...(capturedDiff!.omittedFiles.length > 0 ? { diffOmittedFiles: capturedDiff!.omittedFiles } : {}),
      ...(capturedDiff!.skippedFiles.length > 0 ? { diffSkippedFiles: capturedDiff!.skippedFiles } : {}),
    }
  }
  if (incrementalDiffText)
    snapshotExtraFiles['.pulld-incremental.patch'] = incrementalDiffText

  // 1. Resolve relay auth token (GitHub Actions OIDC preferred, static token fallback).
  let relayAuthToken = options.relayToken?.trim() ?? ''
  if (!relayAuthToken && options.oidcRequestUrl && options.oidcRequestToken) {
    const audience = options.oidcAudience?.trim() || originResult.value
    const oidc = await mintGitHubOidcToken({
      requestUrl: options.oidcRequestUrl,
      requestToken: options.oidcRequestToken,
      audience,
      fetch: fetchFn,
      ...(options.signal ? { signal: options.signal } : {}),
    })
    if (oidc._tag === 'Err') {
      await stopReview(failedReview('The review service did not accept the sign-in.'), oidc.error.message)
      return oidc
    }
    relayAuthToken = oidc.value
  }

  const relayHeaders: Record<string, string> = {
    ...(relayAuthToken ? { authorization: `Bearer ${relayAuthToken}` } : {}),
    ...(effectivePool ? { 'x-pulld-pool': effectivePool } : {}),
  }
  addActionPrivateDetail(relayAuthToken)

  // 2. Build and upload stripped snapshot unless skipped.
  let strippedEntries = 0
  let snapshotUrl: string | undefined
  let snapshotHeadVerified: boolean | undefined
  if (!options.skipSnapshot && options.workspaceDir) {
    snapshotHeadVerified = await isWorkspaceCheckedOutAtSha(options.workspaceDir, options.headSha)
    const encryptionPublicKey = options.encryptionPublicKey?.trim()
    const snapshotMaxBytes = encryptionPublicKey
      ? Math.floor((MAX_SNAPSHOT_BYTES - 4096) * 3 / 4)
      : undefined
    // Git can clip the generated preview. Keep custom context and the repair input intact.
    let snapshotContext = effectiveContextJson
    if (relatedWork.length)
      snapshotContext = { ...snapshotContext, relatedWork }
    const generatedDiff = generated?.diff
    if (trigger === 'pr_review' && generatedDiff && generatedDiff === snapshotContext?.diff
      && capturedDiff && !capturedDiff.truncated && capturedDiff.diff.startsWith(generatedDiff)) {
      snapshotContext = { ...snapshotContext }
      delete snapshotContext.diff
    }
    const built = await buildStrippedSnapshot({
      workspaceDir: options.workspaceDir,
      ...(effectivePolicyBaseRef ? { baseRef: effectivePolicyBaseRef, baseRefIsLiteralBranch: policyBaseRefIsLiteralBranch } : {}),
      ...(snapshotContext ? { contextJson: snapshotContext } : {}),
      ...(Object.keys(snapshotExtraFiles).length > 0 ? { extraFiles: snapshotExtraFiles } : {}),
      ...(snapshotMaxBytes !== undefined ? { maxBytes: snapshotMaxBytes } : {}),
    })
    if (built._tag === 'Err') {
      await stopReview(failedReview('The repository could not be copied for the review.'), built.error.message)
      return built
    }

    strippedEntries = built.value.strippedFiles.length
    let uploadBody: Uint8Array = new Uint8Array(built.value.archive)
    let uploadContentType = 'application/gzip'
    if (encryptionPublicKey) {
      const aad = formatSnapshotAad(jobId, options.repository)
      const sealed = sealBytes(uploadBody, encryptionPublicKey, aad)
      if (sealed._tag === 'Err') {
        await stopReview(failedReview('The repository could not be copied for the review.'), sealed.error.message)
        return sealed
      }
      uploadBody = new Uint8Array(encodeSealedSnapshot(sealed.value))
      uploadContentType = 'application/octet-stream'
    }
    const uploadRes = await uploadSnapshot({
      snapshotId: `snap-${jobId}`,
      endpoint: id => `${relayBase}/v1/snapshots/${encodeURIComponent(id)}`,
      send: endpoint => fetchFn(endpoint, {
        method: 'PUT',
        headers: {
          ...relayHeaders,
          'content-type': uploadContentType,
        },
        body: uploadBody as BodyInit,
        ...(options.signal ? { signal: options.signal } : {}),
      }),
      signal: options.signal,
      log,
    })
    if (uploadRes._tag === 'Err') {
      await stopReview(failedReview('The repository could not be sent to the review.'), uploadRes.error.message)
      return uploadRes
    }
    const { endpoint: uploadEndpoint, response: uploadResponse } = uploadRes.value
    if (!uploadResponse.ok) {
      const detail = (await readRelayError(uploadResponse, actionPrivateDetails))?.detail
      const failure: TaskFailure = {
        _tag: uploadResponse.status >= 500 ? 'Transient' : uploadResponse.status === 401 || uploadResponse.status === 403 ? 'Authorization' : 'Permanent',
        message: detail
          ? `Relay snapshot upload failed with HTTP ${uploadResponse.status}: ${detail}`
          : `Relay snapshot upload failed with HTTP ${uploadResponse.status}.`,
      }
      await stopReview(failedReview('The repository could not be sent to the review.'), failure.message)
      return err(failure)
    }
    const uploadJson = await uploadResponse.json().catch(() => null)
    if (isPlainObject(uploadJson) && typeof uploadJson.snapshotUrl === 'string')
      snapshotUrl = uploadJson.snapshotUrl
    else if (isPlainObject(uploadJson) && typeof uploadJson.url === 'string')
      snapshotUrl = uploadJson.url
    else
      snapshotUrl = uploadEndpoint
    log(`[pulld] system: Uploaded stripped snapshot (${built.value.includedFiles} files, ${built.value.bytes} bytes, ${built.value.strippedFiles.length} stripped).`)
  }

  if (options.toolFiles && options.toolFiles.length > 0) {
    if (trustTier !== 'trusted') {
      log('[pulld] system: Skipping custom tool files for untrusted job.')
    }
    else {
      if (!options.workspaceDir) {
        const failure: TaskFailure = { _tag: 'Configuration', message: 'workspaceDir is required to load custom tool files.' }
        await stopReview(brokenTool, failure.message)
        return err(failure)
      }
      const toolBwrap = await resolveSessionBwrapAvailable()
      for (const toolFile of options.toolFiles) {
        const trimmedFile = toolFile.trim()
        if (!trimmedFile)
          continue
        const loaded = await loadRepoToolModule({
          scriptPath: trimmedFile,
          workspaceDir: options.workspaceDir,
          ...(trustedModuleRef ? { baseRef: trustedModuleRef } : {}),
          bwrapAvailable: toolBwrap,
          ...(options.signal ? { signal: options.signal } : {}),
        })
        if (loaded._tag === 'Err') {
          await stopReview(brokenTool, loaded.error.message)
          return loaded
        }
        customLoadedTools.push(...loaded.value.tools)
      }
    }
  }

  // 3. Register job via POST /v1/jobs.
  const maxToolCalls = options.maxToolCalls ?? 20
  const defaultRoutineTools = resolvedAllowedTools === undefined && !automationScript && routineName
    ? getDefaultMonitorAllowedTools(routineName)
    : undefined
  let allowedTools = clampAllowedToolsForTrustTier(resolvedAllowedTools ?? defaultRoutineTools, trustTier)
    // These two could look up the words that were left out.
    .filter(tool => leftOutNote === undefined || (tool !== 'issue-get' && tool !== 'pr-list'))
  let resolvedToolRegistry: PulldToolRegistry | null = options.toolRegistry ?? null

  if (trustTier === 'trusted' && (customLoadedTools.length > 0 || allowedTools.length > 0)) {
    if (!resolvedToolRegistry) {
      try {
        resolvedToolRegistry = createPulldToolRegistry([
          ...createBuiltinReadTools(),
          ...customLoadedTools,
        ])
      }
      catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        await stopReview(brokenTool, message)
        return err({ _tag: 'Configuration', message })
      }
    }
    else if (customLoadedTools.length > 0) {
      const existingTools = resolvedToolRegistry.list()
        .map(summary => resolvedToolRegistry!.get(summary.name))
        .filter((tool): tool is AnyPulldTool => tool !== undefined)
      try {
        resolvedToolRegistry = createPulldToolRegistry([
          ...existingTools,
          ...customLoadedTools,
        ])
      }
      catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        await stopReview(brokenTool, message)
        return err({ _tag: 'Configuration', message })
      }
    }
  }

  let toolDescriptors: ToolDescriptor[] = []
  if (allowedTools.length > 0 && resolvedToolRegistry) {
    const missingTools = allowedTools.filter(toolName => !resolvedToolRegistry!.get(toolName))
    if (missingTools.length > 0) {
      const failure: TaskFailure = {
        _tag: 'Configuration',
        message: `Unknown allowed tool(s): ${missingTools.join(', ')}. Register them via automation tools or the tools input.`,
      }
      await stopReview(brokenTool, failure.message)
      return err(failure)
    }
    const summariesByName = new Map(resolvedToolRegistry.list().map(summary => [summary.name, summary]))
    toolDescriptors = allowedTools.flatMap((toolName) => {
      const summary = summariesByName.get(toolName)
      return summary ? [toToolDescriptor(summary)] : []
    })
  }

  const effectiveClassifierMode = jobClassifierMode()
  const allowIncrementalCoverage = Boolean(incrementalDiffText) && !isDedicatedSecurityPass
  const fallbackPrContext: JsonObject | undefined = allowedOutputs.includes('post_review') && effectivePrNumber !== undefined
    ? {
        prNumber: effectivePrNumber,
        headSha: options.headSha,
        ...(options.baseRef ? { baseRef: options.baseRef } : {}),
        ...(typeof effectiveContextJson?.prTitle === 'string' ? { prTitle: effectiveContextJson.prTitle } : {}),
        ...(typeof effectiveContextJson?.diffStat === 'string' ? { diffStat: effectiveContextJson.diffStat } : {}),
        ...(!willUploadSnapshot && relatedWork.length
          ? { relatedWork: relatedWork.map(({ number, kind, state }) => ({ number, kind, state })) }
          : {}),
        // A review without a snapshot has no context file, as for a fork. The question needs its list.
        ...(Array.isArray(effectiveContextJson?.priorFindings) ? { priorFindings: effectiveContextJson.priorFindings.slice(0, 100) } : {}),
        ...(Array.isArray(effectiveContextJson?.closedRemarks) ? { closedRemarks: effectiveContextJson.closedRemarks } : {}),
        ...(memories.length > 0 ? { remembered: memoryContext(memories) } : {}),
        ...(Array.isArray(effectiveContextJson?.closedFindings) ? { closedFindings: effectiveContextJson.closedFindings.slice(0, 100) } : {}),
      }
    : undefined
  const queuedAt = Date.now()
  const mergedMetadata: JsonObject = {
    ...(baseMetadata ?? {}),
    ...(trigger === 'pr_review' && !isDedicatedSecurityPass ? { reviewRunId: jobId, queuedAt } : {}),
    ...(effectiveClassifierMode !== undefined ? { classifierMode: effectiveClassifierMode } : {}),
    ...(allowIncrementalCoverage ? { incremental: true } : {}),
    ...(effectivePrDiff !== undefined ? { prDiff: effectivePrDiff } : {}),
    ...(effectivePrDiffTruncated ? { prDiffTruncated: true } : {}),
    ...(snapshotHeadVerified !== undefined ? { snapshotHeadVerified } : {}),
    // The daemon removes every instruction file from a review archive that does not say this.
    ...(snapshotUrl ? { instructionsFromBase: effectivePolicyBaseRef !== undefined } : {}),
    ...(fallbackPrContext !== undefined && baseMetadata?.prContext === undefined
      ? { prContext: fallbackPrContext }
      : {}),
  }
  const effectiveMetadata: JsonObject | undefined = Object.keys(mergedMetadata).length > 0
    ? mergedMetadata
    : undefined

  if (
    options.requireVerify
    && allowedOutputs.includes('propose_patch')
    && !effectiveVerifyCommand
    && (trigger === 'repair' || effectiveMetadata?.plane === 2)
  ) {
    return err({
      _tag: 'Configuration',
      message: 'A verification command is required before publishing Plane 2 patches. Set the verify input or configure verify in base .pulld.yaml.',
    })
  }

  const jobSpec: JobSpec = {
    id: jobId,
    repo: {
      owner: parsedRepo.value.owner,
      name: parsedRepo.value.name,
      headSha: options.headSha,
      ...(options.baseRef ? { baseRef: options.baseRef } : {}),
      ...(effectivePrNumber !== undefined ? { prNumber: effectivePrNumber } : {}),
      ...(effectiveIssueNumber !== undefined ? { issueNumber: effectiveIssueNumber } : {}),
    },
    trigger,
    trustTier,
    prompt: effectivePrompt,
    ...(snapshotUrl ? { snapshotUrl } : {}),
    backend: effectiveAgent,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    ...(effectiveModelTier ? { modelTier: effectiveModelTier } : {}),
    allowedOutputs,
    ...(allowedTools.length > 0 ? { allowedTools } : {}),
    ...(toolDescriptors.length > 0 ? { toolDescriptors } : {}),
    limits: {
      timeoutSec: options.timeoutSec ?? 900,
      ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
      ...(options.maxVerifyRounds !== undefined ? { maxVerifyRounds: options.maxVerifyRounds } : {}),
      ...(allowedTools.length > 0 ? { maxToolCalls } : {}),
    },
    ...(effectivePriority !== undefined ? { priority: effectivePriority } : {}),
    ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(effectiveMetadata ? { metadata: effectiveMetadata } : {}),
    ...(allowedOutputs.includes('post_review') ? { readsPartialReview: true } : {}),
    ...(hasEarlierProblems ? { hasEarlierProblems: true } : {}),
    ...(memories.length > 0 ? { hasMemories: true } : {}),
  }

  const registrationBody = JSON.stringify(jobSpec)
  const registerRes = await registerRelayJob({
    send: signal => fetchFn(`${relayBase}/v1/jobs`, {
      method: 'POST',
      headers: { ...relayHeaders, 'content-type': 'application/json' },
      body: registrationBody,
      signal,
    }),
    signal: options.signal,
    timeoutSec: jobSpec.limits.timeoutSec,
    privateDetails: actionPrivateDetails,
    log,
  })
  if (registerRes._tag === 'Err') {
    const { conclusion, githubDown, ...failure } = registerRes.error
    const status = githubDown
      ? { ...failedReview('GitHub could not confirm this pull request.', 'incomplete'), ...(githubDown.retryAt ? { resets: githubDown.retryAt } : {}) }
      : failedReview('The review service did not take this review.')
    await stopReview(status, failure.message, conclusion)
    return err(failure)
  }

  const finishWaiting = async (id: string, reason: 'daemon_offline' | 'daemon_busy', rounds: VerifyRoundSummary[], waitSec?: number) => {
    const busy = reason === 'daemon_busy'
    const retry = busy
      ? 'Re-run the workflow on the latest commit when a slot opens.'
      : 'Re-run the workflow on the latest commit when the daemon reconnects.'
    const detail = waitSec === undefined
      ? 'No daemon is currently connected to the relay.'
      : `No daemon claimed the job within ${waitSec}s.`
    const message = `${busy ? 'Daemon busy. ' : ''}${detail} ${retry}`
    await stopReview({ result: 'waiting', state: busy ? 'busy' : 'waiting' }, message, 'neutral', reason)
    const neutral: ActionRunResult = {
      jobId: id,
      status: 'neutral',
      neutralReason: reason,
      message,
      verifyRounds: rounds,
      proposals: [],
      published: [],
      shouldFail: false,
    }
    log(`[pulld] system: ${message}`)
    await writeSummaryIfConfigured(options.summaryPath, neutral, agentTrace)
    return ok(neutral)
  }

  if (registerRes.value.status === 503)
    return finishWaiting(jobId, 'daemon_offline', [])

  const registerJson = await registerRes.value.json().catch(() => null)
  const relayJob = isPlainObject(registerJson) && isPlainObject(registerJson.job) ? registerJson.job : registerJson
  let toolClientToken: string | undefined
  if (isPlainObject(relayJob)) {
    if (relayJob.trustTier === 'untrusted' && trustTier !== 'untrusted') {
      trustTier = 'untrusted'
      allowedOutputs = clampAllowedOutputsForTrustTier(allowedOutputs, 'untrusted')
      allowedTools = []
      log('[pulld] system: Relay downgraded job trustTier to untrusted; clamped local allowedOutputs and allowedTools.')
    }
    if (Array.isArray(relayJob.allowedOutputs)) {
      const relaySet = new Set(
        relayJob.allowedOutputs.filter((item): item is SafeOutputType => typeof item === 'string' && VALID_SAFE_OUTPUTS.has(item as SafeOutputType)),
      )
      allowedOutputs = allowedOutputs.filter(output => relaySet.has(output))
    }
    if (Array.isArray(relayJob.allowedTools)) {
      const relayToolSet = new Set(
        relayJob.allowedTools.filter((item): item is string => typeof item === 'string' && isValidToolName(item)),
      )
      allowedTools = clampAllowedToolsForTrustTier(
        allowedTools.filter(tool => relayToolSet.has(tool)),
        trustTier,
      )
    }
    if (typeof relayJob.toolClientToken === 'string' && relayJob.toolClientToken.trim().length > 0 && trustTier === 'trusted') {
      toolClientToken = relayJob.toolClientToken.trim()
      addActionPrivateDetail(toolClientToken)
    }
  }
  const relayConnectedWorkers = isPlainObject(registerJson) && typeof registerJson.connectedWorkers === 'number'
    ? registerJson.connectedWorkers
    : isPlainObject(relayJob) && typeof relayJob.connectedWorkers === 'number'
      ? relayJob.connectedWorkers
      : undefined
  const relayIncompatibleWorkers = isPlainObject(registerJson) && typeof registerJson.incompatibleWorkers === 'number'
    ? registerJson.incompatibleWorkers
    : isPlainObject(relayJob) && typeof relayJob.incompatibleWorkers === 'number'
      ? relayJob.incompatibleWorkers
      : 0
  const daemonOnlineAtQueue = relayConnectedWorkers !== undefined && relayConnectedWorkers > 0
  const offlineWaitSec = options.waitForDaemonSec ?? 30
  const effectiveClaimWaitSec = daemonOnlineAtQueue
    ? (options.queueWaitSec ?? Math.min(options.timeoutSec ?? 900, Math.max(offlineWaitSec, 300)))
    : offlineWaitSec
  // Keep the original queue position. Submitting another job could start two reviews.
  const retryWaitSec = daemonOnlineAtQueue && options.queueWaitSec === undefined
    && requiresReviewVerdict(trigger, allowedOutputs) && !isDedicatedSecurityPass
    && hasGitHubAuth && !options.dryRun && effectivePrNumber !== undefined
    && effectiveDiffBaseSha && explicitPolicyBaseBranch
    ? Math.min(300, jobSpec.limits.timeoutSec - effectiveClaimWaitSec)
    : 0
  // A security pass that stops here would turn its finished review red.
  const canBeStale = trigger === 'pr_review' && !isDedicatedSecurityPass && hasGitHubAuth && effectivePrNumber !== undefined
  let retriedClaim = false
  let stoppedReview: string | undefined
  const checkQueuedReview = async () => {
    const res = await githubRest('read', `${repoPath}/pulls/${effectivePrNumber}`)
    if (res._tag === 'Err')
      return UNREAD_PULL_REQUEST
    const pr = githubObject(res.value.data)
    const base = githubObject(pr?.base)
    if (pr?.state !== 'open' || pr.draft !== false)
      return 'The pull request is closed or a draft.'
    if (githubObject(pr.head)?.sha !== options.headSha || base?.sha !== effectiveDiffBaseSha || base?.ref !== explicitPolicyBaseBranch)
      return 'The pull request has changed since. Its newest commit needs its own review.'
  }
  /** Reads the pull request again when a machine takes a review that waited. No answer does not stop the review. */
  const checkTakenReview = async () => {
    const res = await githubRest('read', `${repoPath}/pulls/${effectivePrNumber}`)
    const pr = res._tag === 'Ok' ? githubObject(res.value.data) : undefined
    if (pr?.state === 'closed')
      return 'The pull request is closed.'
    const head = githubObject(pr?.head)?.sha
    if (typeof head === 'string' && head.toLowerCase() !== options.headSha.toLowerCase())
      return 'The pull request has changed since. Its newest commit needs its own review.'
  }

  const effectiveJobId = isPlainObject(registerJson) && typeof registerJson.id === 'string'
    ? registerJson.id
    : isPlainObject(registerJson) && isPlainObject(registerJson.job) && typeof registerJson.job.id === 'string'
      ? registerJson.job.id
      : jobId
  log(
    daemonOnlineAtQueue
      ? `[pulld] system: Dispatched job ${effectiveJobId} (${trigger}, ${trustTier}; ${relayConnectedWorkers} daemon(s) online, waiting up to ${effectiveClaimWaitSec}s for a slot); streaming events...`
      : `[pulld] system: Dispatched job ${effectiveJobId} (${trigger}, ${trustTier}); streaming events...`,
  )

  // 4. Stream job events over WebSocket with afterSeq reconnect + warm in-runner verify loop.
  const createWs = options.createWebSocket ?? ((url: string, wsOptions?: ActionWebSocketOptions) => {
    const NodeWebSocket = WebSocket as unknown as new (targetUrl: string, init?: ActionWebSocketOptions) => ActionWebSocket
    return wsOptions?.headers ? new NodeWebSocket(url, wsOptions) : new NodeWebSocket(url)
  })
  const waitForDaemonMs = Math.max(100, effectiveClaimWaitSec * 1000)
  const maxReconnects = options.maxReconnects ?? 5
  const reconnectDelayMs = options.reconnectDelayMs ?? 500
  const maxReconnectDelayMs = Math.max(reconnectDelayMs, options.maxReconnectDelayMs ?? 15_000)
  const keepaliveIntervalMs = options.keepaliveIntervalMs ?? 25_000
  const verifyCommand = effectiveVerifyCommand
  const verifyExecutor = options.runVerify ?? defaultVerifyPatch

  let lastSeq = 0
  let claimed = false
  let terminalStatus: JobTerminalStatus | undefined
  let terminalMessage: string | undefined
  let neutralOffline = false
  let activeSocket: ActionWebSocket | null = null

  let currentProposalRound = 0
  let nonPatchProposals: SafeOutputProposal[] = []
  let roundPatchProposals: PatchProposal[] = []
  let verifiedPatchProposals: PatchProposal[] = []
  const verifiedBaseCommits = new Map<string, string>()
  const verifiedExpectedBaseBranches = new Map<string, string>()
  const frozenVerifiedPatches = new Map<string, { round: number, output: string, resolvedBaseSha?: string }>()
  let workspaceHasRunVerify = false
  const trustedGitHubServerOrigin = resolveTrustedGitHubServerOrigin(options.githubServerUrl, options.githubApiUrl)
  let patchVerified = false
  const verifyRounds: VerifyRoundSummary[] = []
  let malformedProposalsSummary: string | undefined
  let pendingVerifyRound: number | null = null
  let pendingVerifyTimer: ReturnType<typeof setTimeout> | undefined
  const defaultBaseBranch = normalizeActionBaseBranch(options.baseRef)
  const VERIFY_BATCH_SETTLE_MS = 200

  let socketToolsBound = false
  const unackedVerifyResults = new Map<number, string>()
  const unackedToolResults = new Map<string, string>()
  const sendFrame = (frame: unknown, sendOpts?: { queueIfDisconnected?: boolean, requiresToolsBound?: boolean }): void => {
    const serialized = JSON.stringify(frame)
    const tag = isPlainObject(frame) ? frame._tag : undefined
    if (tag === 'ClientVerifyResult' && typeof (frame as { round?: unknown }).round === 'number')
      unackedVerifyResults.set((frame as { round: number }).round, serialized)
    else if (tag === 'ToolResult' && typeof (frame as { callId?: unknown }).callId === 'string')
      unackedToolResults.set((frame as { callId: string }).callId, serialized)

    if (sendOpts?.requiresToolsBound && !socketToolsBound)
      return

    if (activeSocket && activeSocket.readyState === 1) {
      try {
        activeSocket.send(serialized)
      }
      catch {
        // Socket transitioned out of OPEN mid-send; retained in unacked map until acknowledged by Relay.
      }
    }
  }

  const maxInvalidToolCalls = 20
  let toolCallCount = 0
  let invalidToolCallCount = 0
  let cachedToolGithubToken: string | undefined = options.githubToken?.trim() || undefined
  let resolvedToolTokenOnce = cachedToolGithubToken !== undefined
  let inFlightToolToken: Promise<string | undefined> | null = null
  const toolAbortController = new AbortController()
  const pendingToolRequests = new Set<Promise<void>>()
  // Serialize verification patch checkout mutations against workspace-reading tools
  // (such as deps-outdated) while letting network-only tools run lock-free.
  let workspaceLockTail: Promise<void> = Promise.resolve()
  const withWorkspaceLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = workspaceLockTail
    let release!: () => void
    workspaceLockTail = new Promise<void>((resolveLock) => {
      release = resolveLock
    })
    await prev
    try {
      return await fn()
    }
    finally {
      release()
    }
  }

  const resolveToolGithubToken = async (): Promise<string | undefined> => {
    if (resolvedToolTokenOnce)
      return cachedToolGithubToken
    if (!derivedAppAuth) {
      resolvedToolTokenOnce = true
      return cachedToolGithubToken
    }
    if (inFlightToolToken)
      return inFlightToolToken
    inFlightToolToken = derivedAppAuth
      .token(options.repository, 'read', toolAbortController.signal)
      .then((cred) => {
        if (cred._tag === 'Ok') {
          cachedToolGithubToken = cred.value.token
          resolvedToolTokenOnce = true
          addActionPrivateDetail(cred.value.token)
          return cachedToolGithubToken
        }
        return undefined
      })
      .catch(() => {
        // Transient token mint failure must not be permanently cached so later tool calls can retry.
        return undefined
      })
      .finally(() => {
        inFlightToolToken = null
      })
    return inFlightToolToken
  }

  const handleToolRequest = async (frame: ToolRequestFrame): Promise<void> => {
    if (frame.jobId !== effectiveJobId)
      return

    const sendToolResult = (result: PulldToolExecutionResult): void => {
      const scrubOpts = currentScrubOpts()
      log(`[pulld] tool-broker: ${frame.tool} -> ${result.ok ? 'ok' : 'err'}`)
      if (result.ok) {
        sendFrame({
          _tag: 'ToolResult',
          type: 'tool.result',
          jobId: effectiveJobId,
          callId: frame.callId,
          ok: true,
          output: truncateOutput(scrubToolText(result.output, scrubOpts), MAX_TOOL_OUTPUT_CHARS),
        }, { queueIfDisconnected: true, requiresToolsBound: true })
      }
      else {
        sendFrame({
          _tag: 'ToolResult',
          type: 'tool.result',
          jobId: effectiveJobId,
          callId: frame.callId,
          ok: false,
          error: truncateOutput(scrubToolText(result.error, scrubOpts), MAX_TOOL_ERROR_CHARS),
        }, { queueIfDisconnected: true, requiresToolsBound: true })
      }
    }

    if (trustTier !== 'trusted') {
      sendToolResult({ ok: false, error: 'Brokered tools are disabled for untrusted jobs.' })
      return
    }
    if (!allowedTools.includes(frame.tool)) {
      sendToolResult({ ok: false, error: `Tool "${frame.tool}" is not allowed for this job.` })
      return
    }

    if (!resolvedToolRegistry)
      resolvedToolRegistry = createPulldToolRegistry(createBuiltinReadTools())

    const toolDef = resolvedToolRegistry.get(frame.tool)
    if (toolDef) {
      const validation = toolDef.validateInput(frame.args)
      if (validation._tag === 'Err') {
        if (invalidToolCallCount >= maxInvalidToolCalls) {
          sendToolResult({ ok: false, error: `Maximum invalid tool argument attempts (${maxInvalidToolCalls}) exceeded for this job.` })
          return
        }
        invalidToolCallCount += 1
        sendToolResult({ ok: false, error: validation.error.message, validationError: true })
        return
      }
    }

    if (toolCallCount >= maxToolCalls) {
      sendToolResult({ ok: false, error: `Maximum brokered tool call limit (${maxToolCalls}) exceeded for this job.` })
      return
    }
    toolCallCount += 1
    progressProjector?.recordToolCall()

    const toolGithubToken = await resolveToolGithubToken()
    const toolBwrap = await resolveSessionBwrapAvailable()
    const executeTool = (): Promise<PulldToolExecutionResult> => resolvedToolRegistry!.execute(frame.tool, frame.args, {
      repository: options.repository,
      workspaceDir: options.workspaceDir ?? process.cwd(),
      ...(toolGithubToken ? { githubToken: toolGithubToken } : {}),
      ...(validatedScriptEnv ? { scriptEnv: validatedScriptEnv } : {}),
      ...(options.toolSecrets ? { toolSecrets: options.toolSecrets } : {}),
      strictToolSecrets: true,
      bwrapAvailable: toolBwrap,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(actionPrivateDetails.length > 0 ? { privateDetails: actionPrivateDetails } : {}),
      signal: toolAbortController.signal,
    })

    const result = toolDef?.requiresWorkspaceLock !== false
      ? await withWorkspaceLock(executeTool)
      : await executeTool()

    if (!result.ok && result.validationError === true) {
      toolCallCount = Math.max(0, toolCallCount - 1)
      invalidToolCallCount += 1
    }

    sendToolResult(result)
  }

  let eventQueue: Promise<void> = Promise.resolve()

  const clearPendingVerifyTimer = (): void => {
    if (pendingVerifyTimer !== undefined) {
      clearTimeout(pendingVerifyTimer)
      pendingVerifyTimer = undefined
    }
  }

  const resolvePatchPathsBasePolicy = async (
    patchDiffs: readonly string[],
  ): Promise<
    | { ok: true, protectedPaths?: string[], allowPushToPrBranch: boolean }
    | { ok: false, reason: string }
  > => {
    const patchPaths = [...new Set(patchDiffs.flatMap(diff => extractPatchPaths(diff)))]
    if (!options.workspaceDir || patchPaths.length === 0) {
      return {
        ok: true,
        ...(effectiveProtectedPaths ? { protectedPaths: effectiveProtectedPaths } : {}),
        allowPushToPrBranch: effectiveAllowPushToPrBranch && !basePolicyUnverifiedReason,
      }
    }
    const pinnedCommitSha = verifiedPolicyBaseSha ?? verifiedPayloadBaseSha
    if (!pinnedCommitSha) {
      if (isPrPreFlight && hasGitHubAuth && effectivePrNumber !== undefined)
        return { ok: false, reason: basePolicyUnverifiedReason ?? 'PR base commit SHA could not be verified before checking patch paths.' }
      return {
        ok: true,
        ...(effectiveProtectedPaths ? { protectedPaths: effectiveProtectedPaths } : {}),
        allowPushToPrBranch: effectiveAllowPushToPrBranch && !basePolicyUnverifiedReason,
      }
    }
    const combinedTouched = [...new Set([...(allPrChangedPaths ?? []), ...patchPaths])]
    let layeredRes = await loadEffectiveRepoPulldConfig(
      options.workspaceDir,
      undefined,
      combinedTouched,
      { commitSha: pinnedCommitSha },
    )
    if (layeredRes._tag === 'Err' && hasGitHubAuth) {
      layeredRes = await loadEffectiveRepoPulldConfigFromReader(
        combinedTouched,
        createGitHubPolicyFileReader(pinnedCommitSha),
      )
    }
    if (layeredRes._tag !== 'Ok') {
      return {
        ok: false,
        reason: `Repository policy for proposed patch paths could not be verified at base commit ${pinnedCommitSha.slice(0, 7)}.`,
      }
    }
    const combinedConfig = combineEffectiveRepoPulldConfigs([repoConfig, layeredRes.value])
    const combinedProtected = [...new Set([
      ...(effectiveProtectedPaths ?? []),
      ...(options.protectedPaths ?? []),
      ...(combinedConfig.protectedPaths ?? []),
    ])]
    const allowPush = combinedConfig.allowPushToPrBranch === false
      ? false
      : (options.allowPushToPrBranch ?? combinedConfig.allowPushToPrBranch ?? false) && !basePolicyUnverifiedReason
    return {
      ok: true,
      ...(combinedProtected.length > 0 ? { protectedPaths: combinedProtected } : {}),
      allowPushToPrBranch: allowPush,
    }
  }

  const flushPendingVerify = async (): Promise<void> => {
    clearPendingVerifyTimer()
    if (!verifyCommand || pendingVerifyRound === null || roundPatchProposals.length === 0)
      return

    const round = pendingVerifyRound
    const batch = [...roundPatchProposals]
    pendingVerifyRound = null

    const passedOutputs: string[] = []
    const frozenPassedLabels: string[] = []
    const batchPinnedBaseCommits = new Map<string, string>()
    const batchExpectedBaseBranches = new Map<string, string>()
    const exactBaseRefIndices = new Set<number>()
    const destinationBranchByIndex = new Map<number, string>()
    const seenDirectPushPrNumbers = new Set<number>()
    const seenDestinationBranches = new Set<string>()
    const resolvedBatch: PatchProposal[] = []
    const failVerifyRound = (message: string, failOpts?: { retryable?: boolean }): void => {
      const outputTail = truncateOutput(scrubToolText(message, currentScrubOpts()), MAX_VERIFY_OUTPUT_CHARS)
      patchVerified = false
      verifiedPatchProposals = []
      verifiedBaseCommits.clear()
      verifiedExpectedBaseBranches.clear()
      verifyRounds.push({ round, passed: false, outputTail })
      sendFrame({
        _tag: 'ClientVerifyResult',
        jobId: effectiveJobId,
        round,
        passed: false,
        outputTail,
        ...(failOpts?.retryable === false ? { retryable: false } : {}),
      }, { queueIfDisconnected: true })
    }
    if (basePolicyUnverifiedReason) {
      failVerifyRound(`Blocked by unverified repository policy: ${basePolicyUnverifiedReason}`, { retryable: false })
      return
    }
    const batchPatchPolicy = await resolvePatchPathsBasePolicy(batch.map(patch => patch.diff))
    if (!batchPatchPolicy.ok) {
      failVerifyRound(`Blocked by policy: ${batchPatchPolicy.reason}`)
      return
    }
    if (options.requirePatchTargetPrNumber !== undefined && !batchPatchPolicy.allowPushToPrBranch) {
      failVerifyRound('Blocked by policy: allowPushToPrBranch is disabled for one or more paths modified by this repair patch.')
      return
    }
    for (let i = 0; i < batch.length; i++) {
      const rawPatch = batch[i]!
      let effectivePatch = rawPatch
      if (options.requirePatchTargetPrNumber !== undefined && rawPatch.targetPrNumber !== options.requirePatchTargetPrNumber) {
        failVerifyRound(`Blocked by policy: propose_patch must set targetPrNumber to #${options.requirePatchTargetPrNumber} for automatic repair.`)
        return
      }
      const resolvedBranch = resolvePatchBranchName(rawPatch.branchName, rawPatch.title, effectiveJobId)
      const isDirectPush = rawPatch.targetPrNumber !== undefined && batchPatchPolicy.allowPushToPrBranch
      // If pushing directly to a PR head branch, authorize targetPrNumber and resolve its exact head ref before verification.
      if (isDirectPush) {
        if (allowedTargetNumbers !== undefined && !allowedTargetNumbers.includes(rawPatch.targetPrNumber!)) {
          failVerifyRound(`Blocked by protected path policy: propose_patch target #${rawPatch.targetPrNumber} is not permitted for this job.`)
          return
        }
        if (seenDirectPushPrNumbers.has(rawPatch.targetPrNumber!)) {
          failVerifyRound(`Multiple patches in one round cannot target the same PR #${rawPatch.targetPrNumber} for direct push.`)
          return
        }
        seenDirectPushPrNumbers.add(rawPatch.targetPrNumber!)
        if (hasGitHubAuth) {
          const targetPrRes = await githubRest('read', `${repoPath}/pulls/${rawPatch.targetPrNumber}`)
          if (targetPrRes._tag === 'Err') {
            failVerifyRound(`Failed to resolve target PR #${rawPatch.targetPrNumber} before verify: ${targetPrRes.error.message}`)
            return
          }
          const prObj = githubObject(targetPrRes.value.data)
          const pinnedTargetNonRetryable = options.requirePatchTargetPrNumber !== undefined ? { retryable: false } : undefined
          if (!prObj || prObj.state !== 'open') {
            failVerifyRound(`Target PR #${rawPatch.targetPrNumber} is not open.`, pinnedTargetNonRetryable)
            return
          }
          const headObj = githubObject(prObj.head)
          const headRepoObj = githubObject(headObj?.repo)
          const headRepoFullName = typeof headRepoObj?.full_name === 'string' ? headRepoObj.full_name.trim() : ''
          if (headRepoFullName.toLowerCase() !== options.repository.toLowerCase()) {
            failVerifyRound(`Target PR #${rawPatch.targetPrNumber} is from a fork and cannot be pushed to directly.`, pinnedTargetNonRetryable)
            return
          }
          const targetHeadRef = typeof headObj?.ref === 'string' && isValidGitBranchRef(headObj.ref.trim())
            ? headObj.ref.trim()
            : undefined
          if (!targetHeadRef) {
            failVerifyRound(`Target PR #${rawPatch.targetPrNumber} did not return a valid head branch ref.`, pinnedTargetNonRetryable)
            return
          }
          if (options.requirePatchTargetPrNumber !== undefined) {
            const targetHeadSha = typeof headObj?.sha === 'string' ? headObj.sha.trim() : ''
            if (!targetHeadSha || targetHeadSha.toLowerCase() !== options.headSha.toLowerCase()) {
              failVerifyRound(`Target PR #${rawPatch.targetPrNumber} head moved from reviewed commit ${options.headSha.slice(0, 7)}; aborting automatic repair.`, { retryable: false })
              return
            }
            batchPinnedBaseCommits.set(targetHeadRef, targetHeadSha)
          }
          destinationBranchByIndex.set(i, targetHeadRef)
          exactBaseRefIndices.add(i)
          effectivePatch = { ...rawPatch, baseBranch: targetHeadRef }
        }
      }
      // Whenever the branch-publishing path is used and baseBranch is omitted, resolve any existing open PR's base
      // before verification so verification and publishing use the exact same parent branch.
      else if (rawPatch.baseBranch === undefined && hasGitHubAuth) {
        const existingRes = await githubHelper.paginate(
          'read',
          `${repoPath}/pulls?state=open&head=${encodeURIComponent(`${parsedRepo.value.owner}:${resolvedBranch}`)}&per_page=100`,
          { maxPages: MAX_STATE_ISSUE_PAGES, requireArray: true },
        )
        if (existingRes._tag === 'Err') {
          failVerifyRound(`Failed to look up existing PR base for "${resolvedBranch}" before verify: ${existingRes.error.message}`)
          return
        }
        if (existingRes.value.truncated) {
          failVerifyRound(`Open pull request lookup for "${resolvedBranch}" was truncated; refusing to reuse branch before verify.`)
          return
        }
        const openPrs = existingRes.value.items
          .map(githubObject)
          .filter((item): item is Record<string, unknown> => item !== null && githubId(item.number))
        if (openPrs.length > 0)
          await ensureBotIdentityResolved()
        const unauthorizedPr = openPrs.find(pr => !isAuthorizedExistingPatchPr(pr, {
          repository: options.repository,
          branchName: resolvedBranch,
        }, getTrustOptions()))
        if (unauthorizedPr && githubId(unauthorizedPr.number)) {
          failVerifyRound(`Refusing to replace branch "${resolvedBranch}" on existing open PR #${unauthorizedPr.number}: pull request is not owned by Pulldemon.`)
          return
        }
        const existingPr = openPrs[0]
        const existingBaseObj = existingPr ? githubObject(existingPr.base) : null
        const existingBaseRef = typeof existingBaseObj?.ref === 'string' && isValidGitBranchRef(existingBaseObj.ref.trim())
          ? existingBaseObj.ref.trim()
          : undefined
        if (existingBaseRef) {
          batchExpectedBaseBranches.set(resolvedBranch, existingBaseRef)
          if (existingBaseRef !== defaultBaseBranch) {
            exactBaseRefIndices.add(i)
            effectivePatch = { ...rawPatch, baseBranch: existingBaseRef }
          }
        }
        else {
          batchExpectedBaseBranches.set(resolvedBranch, defaultBaseBranch)
        }
      }
      const finalDestinationBranch = destinationBranchByIndex.get(i) ?? resolvedBranch
      if (seenDestinationBranches.has(finalDestinationBranch)) {
        failVerifyRound(`Multiple patches in one round cannot target the same destination branch "${finalDestinationBranch}".`)
        return
      }
      seenDestinationBranches.add(finalDestinationBranch)
      resolvedBatch.push(effectivePatch)
    }

    for (let i = 0; i < resolvedBatch.length; i++) {
      if (basePolicyUnverifiedReason) {
        failVerifyRound(`Blocked by unverified repository policy: ${basePolicyUnverifiedReason}`, { retryable: false })
        return
      }
      const patch = resolvedBatch[i]!
      const policy = validateProposalPolicy(patch, {
        allowedOutputs,
        ...(batchPatchPolicy.protectedPaths ? { protectedPaths: batchPatchPolicy.protectedPaths } : {}),
        ...(options.requirePatchTargetPrNumber !== undefined ? { requirePatchTargetPrNumber: options.requirePatchTargetPrNumber } : {}),
      })
      if (policy._tag === 'Err') {
        const message = resolvedBatch.length === 1
          ? `Blocked by protected path policy: ${policy.error.message}`
          : `Patch ${i + 1} ("${patch.title}") failed verify: blocked by protected path policy: ${policy.error.message}`
        const outputTail = truncateOutput(scrubToolText(message, currentScrubOpts()), MAX_VERIFY_OUTPUT_CHARS)
        patchVerified = false
        verifiedPatchProposals = []
        verifiedBaseCommits.clear()
        verifyRounds.push({ round, passed: false, outputTail })
        log(`[pulld] system: Verify round ${round} blocked by policy: ${policy.error.message}`)
        sendFrame({
          _tag: 'ClientVerifyResult',
          jobId: effectiveJobId,
          round,
          passed: false,
          outputTail,
        }, { queueIfDisconnected: true })
        return
      }

      const isDirectPush = patch.targetPrNumber !== undefined && batchPatchPolicy.allowPushToPrBranch
      if (repoConfig.prConformance && !isDirectPush) {
        const templateText = await resolveEffectivePrTemplateText()
        const conformance = checkPrConformance({
          title: patch.title,
          body: patch.body,
          templateText,
          ...(prConformanceOptions?.conventionalTitle !== undefined ? { conventionalTitle: prConformanceOptions.conventionalTitle } : {}),
          ...(prConformanceOptions?.forbidVerificationSection !== undefined ? { forbidVerificationSection: prConformanceOptions.forbidVerificationSection } : {}),
        })
        if (!conformance.conforms) {
          const violationList = conformance.violations
            .map(violation => `- [${violation.field}:${violation.code}] ${violation.message}`)
            .join('\n')
          const message = resolvedBatch.length === 1
            ? `PR conformance check failed:\n${violationList}\nFix the propose_patch title and body to match the repository PR template.`
            : `Patch ${i + 1} ("${patch.title}") failed PR conformance check:\n${violationList}\nFix the propose_patch title and body to match the repository PR template.`
          failVerifyRound(message)
          return
        }
      }

      if (!options.workspaceDir) {
        failVerifyRound('Cannot run verify command without workspaceDir.', { retryable: false })
        return
      }

      const chain = resolvePatchVerifyChain(resolvedBatch, i, defaultBaseBranch, effectiveJobId, exactBaseRefIndices, destinationBranchByIndex)
      const existingPinnedSha = chain.remoteBaseRef ? batchPinnedBaseCommits.get(chain.remoteBaseRef) : undefined
      const destinationBranch = destinationBranchByIndex.get(i) ?? resolvePatchBranchName(patch.branchName, patch.title, effectiveJobId)
      const ancestorDiffs = chain.ancestorProposals.map(ancestor => ancestor.diff)
      const freezeKey = computePatchVerifyFreezeKey({
        verifyCommand,
        headSha: options.headSha,
        destinationBranch,
        ...(patch.targetPrNumber !== undefined ? { targetPrNumber: patch.targetPrNumber } : {}),
        ...(patch.branchName !== undefined ? { branchName: patch.branchName } : {}),
        ...(patch.baseBranch !== undefined ? { baseBranch: patch.baseBranch } : {}),
        title: patch.title,
        body: patch.body,
        ...(patch.draft !== undefined ? { draft: patch.draft } : {}),
        ...(chain.remoteBaseRef ? { remoteBaseRef: chain.remoteBaseRef } : {}),
        ...(existingPinnedSha ? { pinnedBaseSha: existingPinnedSha } : {}),
        ancestorDiffs,
        patchDiff: patch.diff,
        ...(batchPatchPolicy.protectedPaths ? { protectedPaths: batchPatchPolicy.protectedPaths } : {}),
        ...(options.requireBwrap === true ? { requireBwrap: true } : {}),
        allowPushToPrBranch: batchPatchPolicy.allowPushToPrBranch,
      })
      const cachedOutcome = freezeKey ? frozenVerifiedPatches.get(freezeKey) : undefined
      const frozenOutcome = cachedOutcome && cachedOutcome.round < round ? cachedOutcome : undefined
      const label = resolvedBatch.length > 1 ? ` (patch ${i + 1}/${resolvedBatch.length}: ${patch.title})` : ''
      const safeLabel = label.replace(/\r?\n/g, ' ').replaceAll('::', ': :')
      let outcome: VerifyExecutionResult
      let storedOrReusedFrozen = false
      if (frozenOutcome) {
        log(`[pulld] system: Verify round ${round}${safeLabel} reused frozen verified result.`)
        outcome = {
          passed: true,
          output: frozenOutcome.output,
          ...(frozenOutcome.resolvedBaseSha ? { resolvedBaseSha: frozenOutcome.resolvedBaseSha } : {}),
        }
        storedOrReusedFrozen = true
      }
      else {
        const canFreezeOnPristineWorkspace = !workspaceHasRunVerify && ancestorDiffs.length === 0
        let verifyGitAuthToken: string | undefined
        if (chain.remoteBaseRef && !existingPinnedSha && trustedGitHubServerOrigin) {
          if (derivedAppAuth) {
            const cred = await derivedAppAuth.token(options.repository, 'read', options.signal)
            if (cred._tag === 'Ok') {
              verifyGitAuthToken = cred.value.token
              addActionPrivateDetail(verifyGitAuthToken)
            }
          }
          else if (options.githubToken?.trim()) {
            verifyGitAuthToken = options.githubToken.trim()
          }
        }
        if (verifyExecutor === defaultVerifyPatch && sessionBwrapAvailable === undefined)
          sessionBwrapAvailable = await probeBwrapAvailable()
        log(`[pulld] system: Running verify round ${round}${safeLabel}: ${verifyCommand}`)
        progressProjector?.transition('verify_round', { verifyRound: round })
        workspaceHasRunVerify = true
        outcome = await withWorkspaceLock(() => verifyExecutor({
          round,
          proposal: patch,
          ...(chain.ancestorProposals.length > 0 ? { ancestorProposals: chain.ancestorProposals } : {}),
          ...(chain.remoteBaseRef ? { baseRef: chain.remoteBaseRef } : {}),
          ...(existingPinnedSha ? { pinnedBaseSha: existingPinnedSha } : {}),
          repository: options.repository,
          ...(trustedGitHubServerOrigin ? { githubServerUrl: trustedGitHubServerOrigin } : {}),
          ...(verifyGitAuthToken ? { gitAuthToken: verifyGitAuthToken } : {}),
          ...(effectiveProtectedPaths ? { protectedPaths: effectiveProtectedPaths } : {}),
          verifyCommand,
          workspaceDir: options.workspaceDir!,
          ...(verifyExecutor === defaultVerifyPatch && sessionBwrapAvailable !== undefined ? { bwrapAvailable: sessionBwrapAvailable } : {}),
          ...(verifyExecutor === defaultVerifyPatch && options.requireBwrap === true ? { requireBwrap: true } : {}),
          ...(verifyExecutor === defaultVerifyPatch && options.lazyVerifyDeps === true ? { ensureDeps: true } : {}),
          ...(verifyExecutor === defaultVerifyPatch ? { onLog: log } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        }))
        if (outcome.passed && freezeKey && canFreezeOnPristineWorkspace) {
          frozenVerifiedPatches.set(freezeKey, {
            round,
            output: outcome.output,
            ...(outcome.resolvedBaseSha ? { resolvedBaseSha: outcome.resolvedBaseSha } : {}),
          })
          storedOrReusedFrozen = true
        }
      }
      if (!outcome.passed) {
        const frozenPrefix = resolvedBatch.length > 1 && frozenPassedLabels.length > 0
          ? `Frozen verified patch(es) (keep unchanged to skip re-verification): ${frozenPassedLabels.join(', ')}\n`
          : ''
        const detail = resolvedBatch.length === 1
          ? outcome.output
          : `${frozenPrefix}Patch ${i + 1} ("${patch.title}") failed verify:\n${outcome.output}`
        const outputTail = truncateOutput(scrubToolText(detail, currentScrubOpts()), MAX_VERIFY_OUTPUT_CHARS)
        patchVerified = false
        verifiedPatchProposals = []
        verifiedBaseCommits.clear()
        verifiedExpectedBaseBranches.clear()
        verifyRounds.push({ round, passed: false, outputTail })
        const preview = outputTail
          .split(/\r?\n/)
          .map(line => line.trim())
          .filter(Boolean)
          .slice(0, 2)
          .join(' | ')
          .replaceAll('::', ': :')
          .slice(0, 240)
        log(`[pulld] system: Verify round ${round}${safeLabel} failed${preview ? `: ${preview}` : '.'}`)
        sendFrame({
          _tag: 'ClientVerifyResult',
          jobId: effectiveJobId,
          round,
          passed: false,
          outputTail,
        }, { queueIfDisconnected: true })
        return
      }
      if (chain.remoteBaseRef && !existingPinnedSha && outcome.resolvedBaseSha)
        batchPinnedBaseCommits.set(chain.remoteBaseRef, outcome.resolvedBaseSha)
      if (storedOrReusedFrozen)
        frozenPassedLabels.push(`Patch ${i + 1} ("${patch.title}")`)
      passedOutputs.push(resolvedBatch.length === 1 ? outcome.output : `Patch ${i + 1} ("${patch.title}"):\n${outcome.output}`)
    }

    const outputTail = truncateOutput(scrubToolText(passedOutputs.join('\n\n'), currentScrubOpts()), MAX_VERIFY_OUTPUT_CHARS)
    verifiedBaseCommits.clear()
    for (const [branch, sha] of batchPinnedBaseCommits)
      verifiedBaseCommits.set(branch, sha)
    verifiedExpectedBaseBranches.clear()
    for (const [branch, expectedBase] of batchExpectedBaseBranches)
      verifiedExpectedBaseBranches.set(branch, expectedBase)
    verifiedPatchProposals = batch
    patchVerified = true
    verifyRounds.push({ round, passed: true, outputTail })
    log(`[pulld] system: Verify round ${round} passed.`)
    sendFrame({
      _tag: 'ClientVerifyResult',
      jobId: effectiveJobId,
      round,
      passed: true,
      outputTail,
    }, { queueIfDisconnected: true })
  }

  const schedulePendingVerify = (round: number): void => {
    pendingVerifyRound = round
    clearPendingVerifyTimer()
    pendingVerifyTimer = setTimeout(() => {
      pendingVerifyTimer = undefined
      eventQueue = eventQueue.then(() => flushPendingVerify())
    }, VERIFY_BATCH_SETTLE_MS)
  }

  const handleEvent = async (event: JobEvent): Promise<void> => {
    switch (event.type) {
      case 'job.queued':
        progressProjector?.ingestEvent(event)
        log(`[pulld] system: Queued job ${event.jobId} for ${event.repo} (${event.trustTier}).`)
        break

      case 'job.claimed':
        claimed = true
        backend = event.backend
        model = event.model
        checksEarlier = event.asksEarlier === true
        progressProjector?.ingestEvent(event)
        log(`[pulld] system: Claimed by daemon ${event.daemonId} using ${event.backend}${event.model ? ` (${event.model})` : ''}.`)
        break

      case 'agent.log': {
        claimed = true
        progressProjector?.ingestEvent(event)
        const scrubbedSummary = scrubToolText(event.summary, currentScrubOpts())
        if (agentTrace.length < MAX_AGENT_TRACE_ENTRIES) {
          const cleaned = cleanAgentTraceEntry({ stream: event.stream, summary: scrubbedSummary })
          if (cleaned.summary.length > 0) {
            const entryBytes = Buffer.byteLength(`[${cleaned.stream}] ${cleaned.summary}\n`, 'utf8')
            if (agentTraceBytes + entryBytes <= MAX_AGENT_TRACE_BYTES - 128) {
              agentTrace.push(cleaned)
              agentTraceBytes += entryBytes
            }
          }
        }
        if (event.stream === 'system' && scrubbedSummary.startsWith('Malformed pulld-proposals JSON'))
          malformedProposalsSummary = scrubbedSummary
        log(`[pulld] ${event.stream}: ${scrubbedSummary}`)
        break
      }

      case 'job.proposal': {
        claimed = true
        if (event.round < currentProposalRound)
          break
        if (event.round > currentProposalRound) {
          await flushPendingVerify()
          currentProposalRound = event.round
          // Verification can replace a patch, but it cannot withdraw an earlier review.
          nonPatchProposals = trigger === 'pr_review' ? nonPatchProposals.filter(p => p.type === 'post_review') : []
          roundPatchProposals = []
          verifiedPatchProposals = []
          verifiedBaseCommits.clear()
          verifiedExpectedBaseBranches.clear()
          patchVerified = false
        }
        const proposal = event.proposal
        if (proposal.type === 'propose_patch') {
          if (verifyCommand) {
            roundPatchProposals.push(proposal)
            patchVerified = false
            verifiedPatchProposals = []
            schedulePendingVerify(event.round)
          }
          else if (options.requireVerify) {
            log('[pulld] system: Refusing unverified patch proposal because verification is required and no verify command is configured.')
          }
          else {
            const policy = validateProposalPolicy(proposal, {
              allowedOutputs,
              ...(effectiveProtectedPaths ? { protectedPaths: effectiveProtectedPaths } : {}),
              ...(options.requirePatchTargetPrNumber !== undefined ? { requirePatchTargetPrNumber: options.requirePatchTargetPrNumber } : {}),
            })
            if (policy._tag === 'Ok') {
              roundPatchProposals.push(proposal)
              verifiedPatchProposals.push(proposal)
              patchVerified = true
            }
            else {
              log(`[pulld] system: Ignoring policy-blocked patch proposal: ${policy.error.message}`)
            }
          }
        }
        else if (containsNestedProposals(proposal)) {
          malformedProposalsSummary = MALFORMED_PROPOSALS_DIAGNOSTIC
          log(`[pulld] system: ${MALFORMED_PROPOSALS_DIAGNOSTIC}`)
        }
        else {
          nonPatchProposals.push(proposal)
        }
        break
      }

      case 'job.round_ready':
        claimed = true
        if (event.round >= currentProposalRound && pendingVerifyRound === event.round)
          await flushPendingVerify()
        break

      case 'job.verify_result':
        claimed = true
        progressProjector?.ingestEvent(event)
        log(`[pulld] system: Verify round ${event.round} result recorded (${event.passed ? 'passed' : 'failed'}).`)
        break

      case 'job.completed':
        claimed = true
        await flushPendingVerify()
        progressProjector?.ingestEvent(event)
        terminalStatus = event.status
        failureReason = event.failureReason
        limit = { ...(event.limitConfirmed ? { limitConfirmed: true } : {}), ...(event.retryAt ? { retryAt: event.retryAt } : {}) }
        terminalMessage = event.message
        terminalUsage = event.usage
        ruleFiles = event.ruleFiles
        log(`[pulld] system: Job completed with status "${event.status}"${event.message ? `: ${event.message}` : ''}.`)
        break
    }
  }

  const streamResult = await new Promise<Result<void, TaskFailure>>((resolveStream) => {
    let finished = false
    let reconnects = 0
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined
    let keepaliveTimer: ReturnType<typeof setInterval> | undefined

    const clearKeepaliveTimer = () => {
      if (keepaliveTimer !== undefined) {
        clearInterval(keepaliveTimer)
        keepaliveTimer = undefined
      }
    }

    const startKeepaliveTimer = (socket: ActionWebSocket) => {
      clearKeepaliveTimer()
      if (keepaliveIntervalMs <= 0)
        return
      keepaliveTimer = setInterval(() => {
        if (finished || activeSocket !== socket || socket.readyState !== 1)
          return
        sendFrame({ _tag: 'ClientPing', ts: Date.now() })
      }, keepaliveIntervalMs)
      keepaliveTimer.unref?.()
    }

    const refreshRelayTokenForReconnect = async () => {
      if (options.relayToken?.trim() || !options.oidcRequestUrl || !options.oidcRequestToken)
        return
      const audience = options.oidcAudience?.trim() || originResult.value
      const refreshed = await mintGitHubOidcToken({
        requestUrl: options.oidcRequestUrl,
        requestToken: options.oidcRequestToken,
        audience,
        fetch: fetchFn,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      if (refreshed._tag === 'Ok') {
        relayAuthToken = refreshed.value
        addActionPrivateDetail(relayAuthToken)
      }
    }

    const finish = (result: Result<void, TaskFailure>) => {
      if (finished)
        return
      finished = true
      toolAbortController.abort()
      clearPendingVerifyTimer()
      clearKeepaliveTimer()
      clearTimeout(daemonTimer)
      if (reconnectTimer)
        clearTimeout(reconnectTimer)
      socketToolsBound = false
      unackedVerifyResults.clear()
      unackedToolResults.clear()
      options.signal?.removeEventListener('abort', onAbort)
      if (activeSocket) {
        const sock = activeSocket
        activeSocket = null
        try {
          sock.close(1000, 'done')
        }
        catch {
          // Socket may already be closed.
        }
      }
      resolveStream(result)
    }

    const onAbort = () => {
      sendFrame({ _tag: 'ClientCancel', jobId: effectiveJobId, reason: 'Action aborted by signal.' })
      finish(err({ _tag: 'Permanent', message: 'Pulldemon action was cancelled.' }))
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    const stopWaiting = () => {
      if (claimed || finished)
        return
      neutralOffline = true
      sendFrame({ _tag: 'ClientCancel', jobId: effectiveJobId, reason: 'No daemon claimed job within wait timeout.' })
      finish(ok(undefined))
    }
    const verifyQueuedReview = async (check: () => Promise<string | undefined> = checkQueuedReview) => {
      const reason = await check()
      if (finished || !reason)
        return
      stoppedReview = reason
      sendFrame({ _tag: 'ClientCancel', jobId: effectiveJobId, reason })
      finish(ok(undefined))
    }
    let daemonTimer = setTimeout(() => {
      if (claimed || finished)
        return
      if (retryWaitSec <= 0)
        return stopWaiting()
      retriedClaim = true
      daemonTimer = setTimeout(stopWaiting, retryWaitSec * 1000)
      // Serialize with incoming claims, including claims that race the GitHub read.
      eventQueue = eventQueue.then(() => verifyQueuedReview()).then(() => {
        if (!finished)
          log(`[pulld] system: Daemon busy. Keeping the same review queued for up to ${retryWaitSec}s more.`)
      })
    }, waitForDaemonMs)

    const replayUnackedFrames = (socket: ActionWebSocket, frames: Iterable<string>) => {
      for (const serialized of frames) {
        if (activeSocket !== socket || socket.readyState !== 1)
          break
        try {
          socket.send(serialized)
        }
        catch {
          break
        }
      }
    }

    const connect = () => {
      if (finished)
        return
      socketToolsBound = false
      const params = new URLSearchParams({
        jobId: effectiveJobId,
        afterSeq: String(lastSeq),
        cancelOnDisconnect: '1',
        ...(effectivePool ? { pool: effectivePool } : {}),
      })

      const wsUrl = `${wsBaseResult.value}/ws/client?${params.toString()}`
      const wsHeaders: Record<string, string> = {
        ...(relayAuthToken ? { authorization: `Bearer ${relayAuthToken}` } : {}),
        ...(effectivePool ? { 'x-pulld-pool': effectivePool } : {}),
      }
      const socket = Object.keys(wsHeaders).length > 0
        ? createWs(wsUrl, { headers: wsHeaders })
        : createWs(wsUrl)
      activeSocket = socket

      socket.addEventListener('open', () => {
        if (finished || activeSocket !== socket)
          return
        sendFrame({
          _tag: 'ClientSubscribe',
          jobId: effectiveJobId,
          afterSeq: lastSeq,
          cancelOnDisconnect: true,
          ...(trustTier === 'trusted' && allowedTools.length > 0 && toolClientToken
            ? { supportsTools: true, toolClientToken }
            : {}),
        })
        replayUnackedFrames(socket, unackedVerifyResults.values())
        startKeepaliveTimer(socket)
      })

      socket.addEventListener('message', (msgEvent) => {
        if (finished || activeSocket !== socket)
          return
        const rawData = isPlainObject(msgEvent) ? msgEvent.data : (msgEvent as { data?: unknown })?.data
        const text = decodeWsMessageData(rawData)
        if (!text)
          return
        const frame = parseRelayClientFrame(text)
        if (!frame)
          return
        if (frame._tag === 'RelayPong') {
          reconnects = 0
          return
        }
        if (frame._tag === 'RelayAck') {
          reconnects = 0
          if (frame.kind === 'verify_result' && frame.round !== undefined)
            unackedVerifyResults.delete(frame.round)
          else if (frame.kind === 'tool_result' && frame.callId !== undefined)
            unackedToolResults.delete(frame.callId)
          return
        }
        if (frame._tag === 'RelayEvent') {
          reconnects = 0
          if (frame.event.type === 'job.verify_result')
            unackedVerifyResults.delete(frame.event.round)
          if (frame.event.seq <= lastSeq)
            return
          lastSeq = frame.event.seq
          const event = frame.event
          // Stop the queue timer when the claim arrives. GitHub verification may finish later.
          const wasTakenLate = event.type === 'job.claimed' && canBeStale && Date.now() - queuedAt > LONG_WAIT_MS
          if ((retriedClaim && event.type !== 'job.queued') || wasTakenLate)
            clearTimeout(daemonTimer)
          eventQueue = eventQueue.then(async () => {
            if (retriedClaim && !claimed && event.type !== 'job.queued' && !finished)
              await verifyQueuedReview()
            else if (wasTakenLate && !claimed && !finished)
              await verifyQueuedReview(checkTakenReview)
            if ((!retriedClaim && !stoppedReview) || !finished)
              await handleEvent(event)
            if (event.type === 'job.completed')
              finish(ok(undefined))
          })
        }
        else if (frame._tag === 'RelayReplayDone') {
          reconnects = 0
          if (frame.lastSeq > lastSeq)
            lastSeq = frame.lastSeq
          if (frame.toolsBound === true && !socketToolsBound) {
            socketToolsBound = true
            replayUnackedFrames(socket, unackedToolResults.values())
          }
          if (frame.state === 'succeeded' || frame.state === 'failed' || frame.state === 'cancelled') {
            eventQueue = eventQueue.then(async () => {
              await flushPendingVerify()
              if (!terminalStatus)
                terminalStatus = frame.state as JobTerminalStatus
              finish(ok(undefined))
            })
          }
        }
        else if (frame._tag === 'ToolRequest') {
          reconnects = 0
          if (!socketToolsBound) {
            socketToolsBound = true
            replayUnackedFrames(socket, unackedToolResults.values())
          }
          const reqPromise = handleToolRequest(frame)
            .catch((error: unknown) => {
              const msg = error instanceof Error ? error.message : String(error)
              log(`[pulld] tool-broker: unexpected error handling ${frame.tool}: ${scrubToolText(msg, currentScrubOpts())}`)
            })
            .finally(() => {
              pendingToolRequests.delete(reqPromise)
            })
          pendingToolRequests.add(reqPromise)
        }
        else if (frame._tag === 'RelayError') {
          log(`[pulld] system: Relay error: ${frame.message}`)
        }
      })

      socket.addEventListener('error', () => {
        // Error is followed by close; reconnect is handled in close listener.
      })

      socket.addEventListener('close', () => {
        if (finished || activeSocket !== socket)
          return
        activeSocket = null
        socketToolsBound = false
        clearKeepaliveTimer()
        if (terminalStatus) {
          eventQueue = eventQueue.then(() => finish(ok(undefined)))
          return
        }
        if (reconnects < maxReconnects) {
          reconnects++
          const delayMs = Math.min(maxReconnectDelayMs, reconnectDelayMs * (2 ** (reconnects - 1)))
          log(`[pulld] system: WebSocket disconnected at seq ${lastSeq}; reconnecting (${reconnects}/${maxReconnects}) in ${delayMs}ms...`)
          reconnectTimer = setTimeout(() => {
            reconnectTimer = undefined
            void refreshRelayTokenForReconnect().finally(() => {
              if (!finished)
                connect()
            })
          }, delayMs)
        }
        else {
          finish(err({ _tag: 'Transient', message: 'Relay WebSocket disconnected before job completed.' }))
        }
      })
    }

    connect()
  })

  await eventQueue
  if (pendingToolRequests.size > 0)
    await Promise.allSettled([...pendingToolRequests])

  if (streamResult._tag === 'Err') {
    await stopReview(failedReview('The connection to the review was lost.'), streamResult.error.message)
    return streamResult
  }

  if (neutralOffline) {
    if (!daemonOnlineAtQueue && relayIncompatibleWorkers > 0) {
      const incompatibleMessage = redactSecrets(
        `Connected worker(s) (${relayIncompatibleWorkers}) cannot run ${trustTier} jobs for backend "${effectiveAgent}"${effectiveModel ? ` (model "${effectiveModel}")` : ''}; no compatible worker claimed the job within ${offlineWaitSec}s.`,
        { privateDetails: actionPrivateDetails },
      )
      const remedy = [
        'No machine that runs reviews here may take this one.',
        ...(effectiveAgent === 'auto' && !effectiveModel ? [] : [chooseAnotherProgram({ backend: effectiveAgent, ...(effectiveModel ? { model: effectiveModel } : {}) })]),
        trustTier === 'untrusted' ? 'Enable Claude Code, OpenCode or a local model on that machine.' : 'Run "pulldemon status" on that machine.',
      ].join(' ')
      await stopReview({ ...failedReview(undefined, 'incomplete'), remedy }, incompatibleMessage, 'failure')
      const failed: ActionRunResult = {
        jobId: effectiveJobId,
        status: 'failed',
        message: incompatibleMessage,
        verifyRounds,
        proposals: [],
        published: [],
        shouldFail: true,
      }
      log(`[pulld] system: ${failed.message}`)
      await writeSummaryIfConfigured(options.summaryPath, failed, agentTrace)
      return ok(failed)
    }

    const waited = effectiveClaimWaitSec + (retriedClaim ? retryWaitSec : 0)
    return finishWaiting(effectiveJobId, daemonOnlineAtQueue ? 'daemon_busy' : 'daemon_offline', verifyRounds, waited)
  }

  if (retriedClaim || stoppedReview) {
    const reason = stoppedReview ?? await checkQueuedReview()
    if (reason) {
      await stopReview({ result: 'skipped', state: reason === UNREAD_PULL_REQUEST ? 'failed' : 'skipped', cause: reason }, reason)
      return returnNeutralNoOp(reason)
    }
  }

  const assembledProposals: SafeOutputProposal[] = [...nonPatchProposals]
  if (patchVerified && verifiedPatchProposals.length > 0)
    assembledProposals.push(...verifiedPatchProposals)
  let finalProposals = deduplicateFinalProposals(assembledProposals)

  let finalStatus: JobTerminalStatus = terminalStatus ?? 'failed'
  // The relay may narrow permissions. It cannot remove the requested review requirement.
  const requiresReview = requiresReviewVerdict(trigger, jobSpec.allowedOutputs)

  // A clean verdict cannot supersede malformed output, even in a secondary pass.
  if (requiresReview && finalStatus === 'succeeded' && malformedProposalsSummary) {
    finalStatus = 'failed'
    terminalMessage = malformedProposalsSummary
  }
  // Older daemons can emit multiple passes. Require evidence from each before consolidation.
  else if (requiresReview && finalStatus === 'succeeded' && !options.dryRun && !options.isSecurityPass) {
    const reviews = finalProposals.filter(proposal => proposal.type === 'post_review')
    if (!reviews.length || reviews.some(review => review.prNumber !== effectivePrNumber || !Array.isArray(review.findings))) {
      finalStatus = 'failed'
      terminalMessage = 'Review incomplete. The daemon did not return a structured review for this pull request.'
    }
  }

  if (finalStatus === 'cancelled') {
    const deferredInfo = parseDeferredCompletionMessage(terminalMessage)
    if (deferredInfo) {
      const resets = deferredInfo.reason === 'plan_limit' ? formatResetTime(/\d{4}-\S+Z/.exec(deferredInfo.summary)?.[0]) : undefined
      await stopReview({ result: 'deferred', state: DEFERRED_STATES[deferredInfo.reason] ?? 'busy', ...(resets ? { resets } : {}) }, deferredInfo.summary, 'neutral', 'deferred')
      const neutral: ActionRunResult = {
        jobId: effectiveJobId,
        status: 'neutral',
        neutralReason: 'deferred',
        deferredReason: deferredInfo.reason,
        ...(backend ? { backend } : {}),
        ...(model ? { model } : {}),
        message: deferredInfo.summary,
        ...(terminalUsage ? { usage: terminalUsage } : {}),
        verifyRounds,
        proposals: [],
        published: [],
        shouldFail: false,
      }
      log(`[pulld] system: Job deferred (${deferredInfo.reason}): ${deferredInfo.summary}. Exiting neutrally.`)
      await writeSummaryIfConfigured(options.summaryPath, neutral, agentTrace)
      return ok(neutral)
    }
  }

  // Issue-to-PR implementation drift guard: force draft PR if diff risk dropped sharply from triaged ease.
  if (finalStatus === 'succeeded' && effectiveIssueNumber !== undefined && hasGitHubAuth && finalProposals.some(p => p.type === 'propose_patch')) {
    const easeRes = await fetchIssueTriageEase(repoPath, effectiveIssueNumber, trustOptions, githubHelper)
    if (easeRes._tag === 'Err') {
      log(`[pulld] system: Warning: failed to inspect issue #${effectiveIssueNumber} triage comments for drift guard: ${easeRes.error.message}`)
    }
    else if (easeRes.value !== null) {
      const initialEase = easeRes.value
      for (let i = 0; i < finalProposals.length; i++) {
        const proposal = finalProposals[i]!
        if (proposal.type !== 'propose_patch')
          continue
        const patchFiles = buildPatchPullRequestFiles(proposal.diff)
        const patchFloor = evaluateMergeRiskFloor(patchFiles, repoConfig.policy.mergeRisk, {
          ...(effectiveProtectedPaths ? { extraProtectedPaths: effectiveProtectedPaths } : {}),
          ...(repoConfig.policy.mergeRisk.ignorePaths ? { ignorePaths: repoConfig.policy.mergeRisk.ignorePaths } : {}),
        })
        const drift = detectImplementationDrift({
          linkedIssueEase: initialEase,
          diffEaseFloor: patchFloor.easeFloor,
        })
        if (drift._tag === 'DemoteToSpec') {
          const warning = `> **Implementation drift detected:** ${drift.reason} Opened as draft for maintainer review.`
          finalProposals[i] = {
            ...proposal,
            draft: true,
            body: proposal.body.trim().length > 0 ? `${warning}\n\n${proposal.body}` : warning,
          }
          log(`[pulld] system: Implementation drift detected on issue #${effectiveIssueNumber}: ${drift.reason} Forcing draft PR.`)
        }
      }
    }
  }

  const published: PublishedOutput[] = []
  let postReviewGovernance: ReturnType<typeof evaluatePostReviewGovernance> | undefined
  let uncheckedBlocker = false
  let autoRepairSummary: AutoRepairRunSummary | undefined
  let skippedRepairReason: string | undefined
  let autoMergeUnsafeStateReason: string | undefined

  const rawHarnessIssues = finalProposals.filter(
    (proposal): proposal is HarnessIssueProposal => proposal.type === 'report_harness_issue',
  )
  reportedHarnessIssues = rawHarnessIssues.map((proposal) => {
    const scrubbed = scrubProposal(proposal, currentScrubOpts()) as HarnessIssueProposal
    const cleanSummary = sanitizeHarnessIssueText(scrubbed.summary, actionPrivateDetails, 500)
    const cleanDetails = scrubbed.details ? sanitizeHarnessIssueText(scrubbed.details, actionPrivateDetails, 1_000) : undefined
    log(`[pulld] harness-issue: [${scrubbed.category}] ${cleanSummary}${cleanDetails ? ` (${cleanDetails})` : ''}`)
    return {
      type: 'report_harness_issue',
      category: scrubbed.category,
      summary: cleanSummary,
      ...(cleanDetails ? { details: cleanDetails } : {}),
    }
  })

  if (requiresReview && finalStatus === 'failed')
    finalProposals = reportedHarnessIssues

  const securityPassRequired = trigger === 'pr_review'
    && pendingSecurityPass !== undefined
    && !options.isSecurityPass
    && options.dedicatedSecurityPass !== false
    && (allowedOutputs.includes('post_review') || allowedOutputs.includes('enable_auto_merge'))
  let securityPassIncompleteReason: string | undefined
  let securityCheckSkipped = false
  let securityCapacityReason: ReviewCapacityReason | undefined
  let partialReview: PartialReview | undefined
  // What is missing from an agent's answer. The daemon sends it in the mark of a partial review.
  const unreadParts: string[] = []
  const takeUnreadParts = (marked: Extract<SafeOutputProposal, { type: 'post_review' }>): typeof marked => {
    const { review, reason } = takePartialMark(marked)
    unreadParts.push(...readUnreadParts(reason, options.repository, { privateDetails: actionPrivateDetails }))
    return review
  }
  // A plan limit says nothing about the change. It ends grey and never fails the job, unless there is a reason to hold the merge.
  let planLimit: PlanLimit | undefined
  /** False when auto-merge may still be on without a person behind it. */
  const stopAutoMerge = async (): Promise<boolean> => options.dryRun || effectivePrNumber === undefined || !hasGitHubAuth
    || await stopOwnAutoMerge({ github: githubHelper, repoPath, prNumber: effectivePrNumber, ownLogin: await readOwnLogin() })
  const readPlanLimit = async (reported: typeof limit): Promise<PlanLimit> => {
    const merges = await stopAutoMerge()
    const reasons: [LimitBlock, boolean][] = [
      ['earlier_problem', hasEarlierBlocker()],
      ['partial_review', partialOnThisCommit],
      ['unread_history', priorOverviewLookupFailed],
      ['unconfirmed', !reported.limitConfirmed],
      ['unread_policy', basePolicyUnverifiedReason !== undefined],
      ['policy', repoConfig.classifierMode === 'enforce'],
      ['auto_merge', !merges],
    ]
    return describePlanLimit({ retryAt: reported.retryAt, block: reasons.find(([, applies]) => applies)?.[0] })
  }
  let securityFailureCheckCompleted = false
  let securityFailureStatusUpdated = false
  const enforceReviewEvidenceRequired = trigger === 'pr_review'
    && !options.isSecurityPass
    && repoConfig.classifierMode === 'enforce'
    && allowedOutputs.includes('post_review')
  let enforceIncompleteReason: string | undefined
  let lacksOnlyClassification = false
  let enforceFailureCheckCompleted = false
  let enforceFailureStatusUpdated = false
  if (finalStatus === 'succeeded' && !options.dryRun && securityPassRequired && finalProposals.length === 0) {
    securityPassIncompleteReason = 'primary review emitted no structured post_review verdict before required security pass'
    log(`[pulld] system: Warning: ${securityPassIncompleteReason}; withholding review verdict and auto-merge.`)
  }
  if (
    finalStatus === 'succeeded'
    && !options.dryRun
    && enforceReviewEvidenceRequired
    && !securityPassIncompleteReason
    && finalProposals.length === 0
  ) {
    enforceIncompleteReason = mergeRiskFloor === undefined
      ? 'Classifier enforce mode requires a verified merge risk floor.'
      : 'Classifier enforce mode requires a structured post_review proposal.'
    log(`[pulld] system: Warning: ${enforceIncompleteReason} Withholding review verdict and auto-merge.`)
  }
  if (finalStatus === 'succeeded' && !options.dryRun && finalProposals.length > 0) {
    // A person can reply while the review runs.
    if (trigger === 'pr_review' && effectivePrNumber !== undefined && hasGitHubAuth && finalProposals.some(proposal => proposal.type === 'post_review')) {
      const [comments, threads] = await Promise.all([inspectBotPrComments(repoPath, effectivePrNumber, trustOptions, githubHelper), readThreads(effectivePrNumber)])
      if (comments._tag === 'Ok')
        updateClosed(threads, comments.value.own)
    }
    // Take each mark before two reviews become one. A mark also sets the event, and nothing may read that as a request for changes.
    finalProposals = finalProposals.map(proposal => proposal.type === 'post_review' ? takeUnreadParts(proposal) : proposal)
    const postReviewProposals = finalProposals.filter(
      (proposal): proposal is Extract<SafeOutputProposal, { type: 'post_review' }> => proposal.type === 'post_review',
    )
    const targetReviewPrNumber = effectivePrNumber ?? postReviewProposals[0]?.prNumber
    const samePrReviews = targetReviewPrNumber !== undefined
      ? postReviewProposals.filter(proposal => proposal.prNumber === targetReviewPrNumber)
      : []
    const allowLegacyProseClassification = repoConfig.classifierMode !== 'enforce'
    const scrubActionPostReview = (
      proposal: Extract<SafeOutputProposal, { type: 'post_review' }>,
    ): Extract<SafeOutputProposal, { type: 'post_review' }> =>
      scrubProposal(
        proposal,
        actionPrivateDetails.length > 0 ? { privateDetails: actionPrivateDetails } : {},
      ) as Extract<SafeOutputProposal, { type: 'post_review' }>

    let postReviewProposal: Extract<SafeOutputProposal, { type: 'post_review' }> | undefined = samePrReviews[0]
    let primaryHasUnstructuredReview = postReviewProposal !== undefined && postReviewProposal.findings === undefined
    if (trigger === 'pr_review' && samePrReviews.length > 1) {
      // Consolidate duplicate post_review proposals for the same PR while preserving every merge veto and finding.
      const consolidated = consolidatePrPostReviews(samePrReviews, { allowLegacyProseClassification })
      postReviewProposal = consolidated.proposal
      primaryHasUnstructuredReview = consolidated.hasUnstructured
      let kept = false
      for (let i = finalProposals.length - 1; i >= 0; i--) {
        const p = finalProposals[i]!
        if (p.type === 'post_review' && p.prNumber === consolidated.proposal.prNumber) {
          if (!kept) {
            finalProposals[i] = consolidated.proposal
            kept = true
          }
          else {
            finalProposals.splice(i, 1)
          }
        }
      }
    }
    // Every pass can answer about an earlier problem, so add the open ones again after the passes are joined.
    const renames = readRenames(reviewFiles, capturedDiff?.diff)
    const currentProblems = followRenames(earlierProblems, renames)
    const addOpenProblems = async (review: Extract<SafeOutputProposal, { type: 'post_review' }>) => withOpenProblems(review.findings ? { ...review, findings: await keepApart(githubHelper, repoPath, options.headSha, review.findings, closed) } : review, currentProblems, { isOutdated: !checksEarlier, unread: capturedDiff?.skippedFiles, dismissed: dismissedFingerprints })
    const primaryReview = postReviewProposal && scrubActionPostReview(postReviewProposal)
    if (postReviewProposal !== undefined && primaryReview !== undefined) {
      const scrubbedPrimary = await addOpenProblems(primaryReview)
      const primaryIdx = finalProposals.indexOf(postReviewProposal)
      if (primaryIdx >= 0)
        finalProposals[primaryIdx] = scrubbedPrimary
      postReviewProposal = scrubbedPrimary
    }

    // In enforce mode, require structured classification and findings from the primary review
    // before running or merging the dedicated security pass so the secondary pass cannot backfill it.
    // With only the view of the risk missing, the findings are still worth reading. The review is partial, so it is never Ready.
    lacksOnlyClassification = enforceReviewEvidenceRequired && mergeRiskFloor !== undefined
      && postReviewProposal?.findings !== undefined && samePrReviews.some(review => review.classification === undefined)
    if (lacksOnlyClassification && unreadParts.length === 0)
      unreadParts.push('The reviewer did not say how risky this change is, and this repository requires that.')
    const primaryMissingEnforceEvidence = enforceReviewEvidenceRequired && !lacksOnlyClassification
      && (
        mergeRiskFloor === undefined
        || postReviewProposal === undefined
        || postReviewProposal.findings === undefined
      )
    if (primaryMissingEnforceEvidence && !securityPassIncompleteReason) {
      enforceIncompleteReason = mergeRiskFloor === undefined
        ? 'Classifier enforce mode requires a verified merge risk floor.'
        : postReviewProposal === undefined
          ? 'Classifier enforce mode requires a structured post_review proposal.'
          : 'Classifier enforce mode requires structured post_review findings from the primary review.'
    }

    // Risk-gated dedicated second security turn: runs in an isolated turn when primary review
    // passed with zero blocking findings, merging any discovered security findings before governance/auto-merge.
    const primaryAlreadyBlocked = postReviewProposal !== undefined
      && hasBlockingReviewOutcome([postReviewProposal], dismissedFingerprints)
    securityCheckSkipped = securityPassRequired && primaryAlreadyBlocked
    // A person must run this review again, so a second pass now would only cost.
    if (securityPassRequired && !primaryAlreadyBlocked && lacksOnlyClassification)
      unreadParts.push('The separate security check did not run. It runs with the next review.')
    if (securityPassRequired && pendingSecurityPass !== undefined && !primaryAlreadyBlocked && !enforceIncompleteReason && !lacksOnlyClassification) {
      if (securityDiffIncompleteReason) {
        securityPassIncompleteReason = securityDiffIncompleteReason
        log(`[pulld] system: Warning: ${securityPassIncompleteReason}; withholding review verdict and auto-merge.`)
      }
      else if (postReviewProposal === undefined || postReviewProposal.findings === undefined || primaryHasUnstructuredReview) {
        securityPassIncompleteReason = 'primary review emitted no complete structured post_review verdict before required security pass'
        log(`[pulld] system: Warning: ${securityPassIncompleteReason}; withholding review verdict and auto-merge.`)
      }
      else {
        log(`[pulld] system: Running dedicated security pass (${pendingSecurityPass.reasons.join(', ')})...`)
        progressProjector?.transition('security_pass')
        const securityExpectedBaseSha = verifiedPolicyBaseSha ?? verifiedPayloadBaseSha
        const securityInputs = verifiedFileList && verifiedPolicyBaseSha && effectivePrNumber !== undefined
          && capturedDiff && !capturedDiff.truncated
          ? {
              repository: options.repository,
              prNumber: effectivePrNumber,
              headSha: options.headSha,
              baseSha: verifiedPolicyBaseSha,
              fileList: verifiedFileList,
              patch: capturedDiff,
            }
          : undefined
        const securityRes = await runActionWithContext({
          relayUrl: options.relayUrl,
          ...(effectivePool ? { pool: effectivePool } : {}),
          repository: options.repository,
          headSha: options.headSha,
          prompt: `${pendingSecurityPass.prompt}\n\nEmit a structured post_review proposal containing only concrete, verifiable security findings (or an empty findings array if no security vulnerability exists).`,
          trigger: 'pr_review',
          trustTier,
          agent: effectiveAgent,
          ...(effectiveModel ? { model: effectiveModel } : {}),
          allowedOutputs: ['post_review', 'comment'],
          ...(effectivePolicyBaseRef ? { baseRef: effectivePolicyBaseRef, baseRefIsLiteralBranch: policyBaseRefIsLiteralBranch } : {}),
          ...(securityExpectedBaseSha ? { expectedBaseSha: securityExpectedBaseSha } : {}),
          ...(effectivePrNumber !== undefined ? { prNumber: effectivePrNumber } : {}),
          ...(options.workspaceDir ? { workspaceDir: options.workspaceDir } : {}),
          ...(options.skipSnapshot !== undefined ? { skipSnapshot: options.skipSnapshot } : {}),
          ...(effectiveContextJson ? { contextJson: Object.fromEntries(Object.entries(effectiveContextJson).filter(([key]) => !['closedRemarks', 'closedFindings', 'remembered'].includes(key))) } : {}),
          metadata: {
            reviewRunId: jobId,
            ...(hasExplicitMetadataPrDiff ? { prDiff: baseMetadata!.prDiff! } : {}),
            ...(hasExplicitMetadataPrDiff && baseMetadata?.prDiffTruncated === true ? { prDiffTruncated: true } : {}),
          },
          dryRun: true,
          isSecurityPass: true,
          dedicatedSecurityPass: false,
          postWorkingComment: false,
          autoRepair: false,
          ...(options.timeoutSec !== undefined ? { timeoutSec: options.timeoutSec } : {}),
          ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
          ...(options.waitForDaemonSec !== undefined ? { waitForDaemonSec: options.waitForDaemonSec } : {}),
          ...(options.queueWaitSec !== undefined ? { queueWaitSec: options.queueWaitSec } : {}),
          priority: Math.max(effectivePriority ?? 10, 15),
          ...(effectiveProtectedPaths ? { protectedPaths: effectiveProtectedPaths } : {}),
          ...(actionPrivateDetails.length > 0 ? { privateDetails: actionPrivateDetails } : {}),
          ...(options.relayToken ? { relayToken: options.relayToken } : {}),
          ...(options.oidcRequestUrl ? { oidcRequestUrl: options.oidcRequestUrl } : {}),
          ...(options.oidcRequestToken ? { oidcRequestToken: options.oidcRequestToken } : {}),
          ...(options.oidcAudience ? { oidcAudience: options.oidcAudience } : {}),
          ...(options.encryptionPublicKey ? { encryptionPublicKey: options.encryptionPublicKey } : {}),
          ...(options.githubToken ? { githubToken: options.githubToken } : {}),
          ...(options.appPrivateKey ? { appPrivateKey: options.appPrivateKey } : {}),
          ...(options.githubApiUrl ? { githubApiUrl: options.githubApiUrl } : {}),
          ...(options.githubServerUrl ? { githubServerUrl: options.githubServerUrl } : {}),
          ...(derivedAppAuth ? { appAuth: derivedAppAuth } : {}),
          ...(resolvedIdentity ? { identity: resolvedIdentity } : {}),
          ...(safeRunUrl ? { runUrl: safeRunUrl } : {}),
          ...(effectivePolicyUrl ? { aiPolicyUrl: effectivePolicyUrl } : {}),
          ...(options.maxReconnects !== undefined ? { maxReconnects: options.maxReconnects } : {}),
          ...(options.reconnectDelayMs !== undefined ? { reconnectDelayMs: options.reconnectDelayMs } : {}),
          fetch: fetchFn,
          ...(options.createWebSocket ? { createWebSocket: options.createWebSocket } : {}),
          onLog: log,
          ...(options.signal ? { signal: options.signal } : {}),
        }, generated?.diff ? { diff: generated.diff } : undefined, securityInputs)
        followUpUsage.security = { ...reportedJobUsage(securityRes), blockingOutcome: 'incomplete' }
        if (securityRes._tag === 'Err') {
          securityPassIncompleteReason = `dedicated security pass failed: ${securityRes.error.message}`
          log(`[pulld] system: Warning: ${securityPassIncompleteReason}; withholding review verdict and auto-merge.`)
        }
        else if (securityRes.value.status !== 'succeeded' || securityRes.value.shouldFail) {
          const reason = securityRes.value.failureReason ?? securityRes.value.neutralReason
          if (reason === 'daemon_busy' || reason === 'daemon_offline' || reason === 'deferred' || reason === 'provider_capacity') {
            securityCapacityReason = reason
            securityPassIncompleteReason = {
              daemon_busy: 'The daemon is busy',
              daemon_offline: 'No daemon is online',
              deferred: 'The daemon deferred the security pass',
              provider_capacity: 'The agent provider reached its usage limit',
            }[reason]
            if (reason === 'provider_capacity')
              planLimit = await readPlanLimit(securityRes.value)
          }
          else {
            securityPassIncompleteReason = securityRes.value.status !== 'succeeded'
              ? `dedicated security pass ended with status "${securityRes.value.status}"`
              : `dedicated security pass failed verification${securityRes.value.message ? `: ${securityRes.value.message}` : ''}`
          }
          log(`[pulld] system: Warning: ${securityPassIncompleteReason}; withholding review verdict and auto-merge.`)
        }
        else {
          const secReviews = securityRes.value.proposals.filter(
            (proposal): proposal is Extract<SafeOutputProposal, { type: 'post_review' }> => proposal.type === 'post_review',
          )
          const matchingSecReview = secReviews.length === 1 && secReviews[0]!.prNumber === postReviewProposal.prNumber
            ? secReviews[0]!
            : undefined
          if (securityRes.value.diffTruncated === true || securityRes.value.diffComplete !== true || securityDiffIncompleteReason !== undefined) {
            securityPassIncompleteReason = securityDiffIncompleteReason
              ?? 'dedicated security pass did not verify complete pinned PR diff coverage'
            log(`[pulld] system: Warning: ${securityPassIncompleteReason}; withholding review verdict and auto-merge.`)
          }
          else if (!matchingSecReview || matchingSecReview.findings === undefined) {
            securityPassIncompleteReason = secReviews.length > 1
              ? `dedicated security pass emitted ${secReviews.length} post_review proposals instead of one structured verdict`
              : 'dedicated security pass returned no structured post_review verdict for this PR'
            log(`[pulld] system: Warning: ${securityPassIncompleteReason}; withholding review verdict and auto-merge.`)
          }
          else {
            const merged = await addOpenProblems(scrubActionPostReview(
              consolidatePrPostReviews([primaryReview ?? postReviewProposal, takeUnreadParts(matchingSecReview)], { allowLegacyProseClassification }).proposal,
            ))
            const idx = finalProposals.indexOf(postReviewProposal)
            if (idx >= 0)
              finalProposals[idx] = merged
            postReviewProposal = merged
            followUpUsage.security.blockingOutcome = hasBlockingReviewOutcome([merged], dismissedFingerprints) ? 'introduced' : 'unchanged'
          }
        }
      }
    }
    // Always post a finished review. When it does not cover the whole change, post it as partial:
    // it shows its findings, never reads as Ready, and never merges. It fails the check unless a plan limit is the only cause.
    if (postReviewProposal !== undefined && (securityDiffIncompleteReason || securityPassIncompleteReason || unreadParts.length > 0)
      && (!securityPassIncompleteReason || (postReviewProposal.findings !== undefined && !primaryHasUnstructuredReview))) {
      const gap = securityDiffIncompleteReason
        ? partialDiffReason
        : securityPassIncompleteReason && planLimit
          ? unreadParts.length > 0 ? 'The security check did not finish' : planLimit.partialReason
          : securityPassIncompleteReason && ['The security check did not finish', securityCapacityReason && CAPACITY_CAUSES[securityCapacityReason]].filter(Boolean).join(', because ')
      partialReview = {
        reason: [gap, unreadParts.length > 0 ? PARTIAL_ANSWER_REASON : undefined]
          .flatMap(reason => reason?.replace(/[.\s]+$/, '') ?? [])
          .join('. '),
        ...(gap ? { gap } : {}),
        unreadParts,
        ...(planLimit?.conclusion !== 'neutral' || unreadParts.length > 0 ? { failedCommit: options.headSha } : {}),
        // The reviewer read all of the change, so the text must not say that a part is missing.
        ...(securityPassIncompleteReason && !securityDiffIncompleteReason && omittedDiffFiles.length === 0 ? { security: describeStoppedSecurityCheck(planLimit, securityCapacityReason) } : {}),
        omittedFiles: omittedDiffFiles,
        ...(previousReview && blocksMerge(previousReview) ? { previousBlocked: previousHeadline ?? 'Blocked', previousReview } : {}),
        ...reviewRetryFor(securityCapacityReason),
      }
    }
    // Fail closed: complete the check as failed before any other publication, and withhold auto-merge.
    if (securityPassIncompleteReason) {
      await progressProjector?.stop()
      if (!partialReview) {
        postReviewProposal = undefined
        if (workingCommentId !== undefined) {
          await updateWorkingCommentStatus(planLimit?.status ?? securityStopped, securityCapacityReason)
          securityFailureStatusUpdated = true
        }
      }
      // After a plan limit, the findings decide the check, so it completes with them.
      if (!planLimit) {
        securityFailureCheckCompleted = await completeCheckRun(
          'failure',
          'The security check did not finish.',
          `${securityPassIncompleteReason}. ${rerunInstruction} once the dedicated security pass can complete.`,
        )
      }
    }
    const autoMergeProposals = securityPassIncompleteReason || partialReview
      ? []
      : finalProposals.filter(
          (proposal): proposal is Extract<SafeOutputProposal, { type: 'enable_auto_merge' }> => proposal.type === 'enable_auto_merge',
        )
    const headRequiredContexts: RequiredContextsRead = autoMergeProposals.length > 0 && hasGitHubAuth
      ? await readCiRequiredContexts()
      : { _tag: 'Unknown', reason: 'no auto-merge proposal' }
    const headCiAssessment = autoMergeProposals.length > 0 && hasGitHubAuth
      ? await fetchHeadCiAssessment(repoPath, options.headSha, githubHelper, headRequiredContexts)
      : { status: 'pending' as const, pendingBlockedByGitHub: false }
    let effectiveCiStatus = headCiAssessment.status
    let effectiveRequiredChecksEnforced = false
    if (effectiveCiStatus === 'pending' && headCiAssessment.pendingBlockedByGitHub && effectivePrNumber !== undefined && hasGitHubAuth) {
      const verifiedBlock = await verifyPendingCiBlockedByGitHub(
        repoPath,
        effectivePrNumber,
        options.headSha,
        githubHelper,
        headRequiredContexts,
      )
      if (verifiedBlock.failed)
        effectiveCiStatus = 'failed'
      else
        effectiveRequiredChecksEnforced = verifiedBlock.blocked
    }
    const postReviewClassifierMode: ClassifierMode | undefined = repoConfig.classifierMode
      ?? (repoConfig.systemProfile !== undefined ? 'observe' : undefined)
    // Enforce mode accepts structured classification only; observe mode retains legacy prose fallback for shadow telemetry.
    const postReviewClassification = postReviewProposal
      ? (postReviewClassifierMode === 'enforce'
          ? postReviewProposal.classification
          : resolveReviewClassification(postReviewProposal.classification, postReviewProposal.body))
      : undefined
    const postReviewActiveFindings = postReviewProposal?.findings !== undefined
      ? (dismissedFingerprints.size > 0
          ? postReviewProposal.findings.filter(f => !dismissedFingerprints.has(problemId(f)))
          : postReviewProposal.findings)
      : undefined
    const postReviewClassifierDecision: ClassifierPolicyDecision | undefined = mergeRiskFloor
      && postReviewProposal
      && postReviewClassifierMode !== undefined
      && postReviewClassification !== undefined
      ? evaluateClassifierPolicy({
          floor: mergeRiskFloor,
          classification: postReviewClassification,
          mode: postReviewClassifierMode,
          isRevert: Boolean(effectiveContextJson?.revertTarget),
          labels: effectivePrLabels,
          ...(repoConfig.breakGlassLabels ? { breakGlassLabels: repoConfig.breakGlassLabels } : {}),
          ...(preFlightHasMergeConflicts ? { hasMergeConflicts: true } : {}),
          ...(preFlightHasBinaryFiles ? { hasBinaryFiles: true } : {}),
          ...(preFlightBinaryStatusUnknown ? { binaryStatusUnknown: true } : {}),
          ...(postReviewActiveFindings !== undefined ? { findings: postReviewActiveFindings } : {}),
          hasExplicitFindings: postReviewActiveFindings !== undefined,
          ...(postReviewProposal.event === 'REQUEST_CHANGES' ? { blockingCount: 1 } : {}),
          mergeRiskPolicy: repoConfig.policy.mergeRisk,
        })
      : undefined

    const decided = evaluatePostReviewGovernance({
      postReview: postReviewProposal,
      floor: mergeRiskFloor,
      ...(allPrChangedPaths ? { allChangedPaths: allPrChangedPaths } : {}),
      trustTier,
      isExternalFork,
      dismissedFingerprints,
      repoConfig: lacksOnlyClassification ? { ...repoConfig, classifierMode: 'observe' } : repoConfig,
      ciStatus: effectiveCiStatus,
      requiredChecksEnforced: effectiveRequiredChecksEnforced,
      ...(effectivePrLabels.length > 0 ? { prLabels: effectivePrLabels } : {}),
      ...(repoConfig.autoMergeLabel ? { autoMergeLabel: repoConfig.autoMergeLabel } : {}),
      repairLineage: priorRepairLineage,
      ...(postReviewClassifierDecision ? { classifierDecision: postReviewClassifierDecision } : {}),
      ...(actionPrivateDetails.length > 0 ? { privateDetails: actionPrivateDetails } : {}),
      ...(preFlightHasMergeConflicts ? { hasMergeConflicts: true } : {}),
      ...(preFlightHasBinaryFiles ? { hasBinaryFiles: true } : {}),
      ...(preFlightBinaryStatusUnknown ? { binaryStatusUnknown: true } : {}),
      ...(preFlightAmbiguousBinaryUnverified ? { ambiguousBinaryUnverified: true } : {}),
      ...(basePolicyUnverifiedReason ? { basePolicyUnverifiedReason } : {}),
      ...(effectiveContextJson?.revertTarget ? { isRevert: true } : {}),
    })
    uncheckedBlocker = lostBlockers > 0
      || settleProblems({ before: currentProblems, raised: postReviewProposal?.findings ?? [], checks: postReviewProposal?.priorChecks, isOutdated: !checksEarlier, dismissed: dismissedFingerprints }).closed.some(isUncheckedBlocker)
    const hasClosedBlocker = closedBlockers(closed).length > 0
    // A file that nobody read can run code, and a blocker that nobody checked can still be there. A person must look before the merge.
    const hold = notRead
      ? { reason: notRead, label: unreadFiles ? 'file not read' : 'large change' }
      : uncheckedBlocker
        ? { reason: 'An earlier problem was not checked on this commit.', label: UNCHECKED_PROBLEM_LABEL }
        // A person can stop a problem from blocking. That never merges anything by itself.
        : hasClosedBlocker ? { reason: 'A person closed a problem on this pull request.', label: 'closed problem' } : undefined
    const governance: typeof decided = hold && postReviewProposal
      ? {
          ...decided,
          autoMergeAllowed: false,
          autoMergeDenyReason: decided.autoMergeDenyReason ?? hold.reason,
          ...(decided.riskFlag || decided.blockingCount > 0 || decided.changesRequested ? {} : { riskFlag: { kind: 'review' as const, label: hold.label } }),
        }
      : decided
    postReviewGovernance = governance
    // Pulldemon can have turned on auto-merge for an earlier and smaller commit.
    if ((isLargeChange || hasClosedBlocker) && postReviewProposal && !await stopAutoMerge())
      autoMergeUnsafeStateReason = 'Could not confirm that auto-merge is off. Turn it off before you merge.'

    // Fail closed: when classifierMode: enforce lacks required structured classification or findings,
    // fail the check run and withhold post_review (no Ready verdict or reviewed-SHA marker) and auto-merge.
    if (enforceReviewEvidenceRequired && !securityPassIncompleteReason && (enforceIncompleteReason || governance.incompleteEnforceEvidenceReason)) {
      enforceIncompleteReason = enforceIncompleteReason ?? governance.incompleteEnforceEvidenceReason
      log(`[pulld] system: Warning: ${enforceIncompleteReason} Withholding review verdict and auto-merge.`)
      postReviewProposal = undefined
      partialReview = undefined
      await progressProjector?.stop()
      if (workingCommentId !== undefined) {
        await updateWorkingCommentStatus(answerMissing)
        enforceFailureStatusUpdated = true
      }
      enforceFailureCheckCompleted = await completeCheckRun(
        'failure',
        notReviewedHeadline(answerMissing),
        `${enforceIncompleteReason} ${rerunInstruction} once structured review evidence can complete.`,
      )
    }

    const payloadPrHead = githubObject(payloadPr?.head)
    const payloadHeadRepo = githubObject(payloadPrHead?.repo)
    const payloadHeadFullName = typeof payloadHeadRepo?.full_name === 'string' ? payloadHeadRepo.full_name.trim() : ''
    const checkRunHeadRepo = githubObject(githubObject(resolvedCheckRunPr?.head)?.repo)
    const checkRunHeadFullName = typeof checkRunHeadRepo?.full_name === 'string' ? checkRunHeadRepo.full_name.trim() : ''
    const knownHeadFullName = payloadHeadFullName || checkRunHeadFullName
    let isForkPr = isExternalFork || (payloadPrHead !== null && payloadPrHead.repo === null)

    // Require positive same-repository evidence before dispatching automatic repair.
    if (!isForkPr && knownHeadFullName.length === 0 && trigger === 'pr_review' && effectiveAutoRepair && trustTier === 'trusted') {
      let verifiedSameRepo = false
      if (hasGitHubAuth && effectivePrNumber !== undefined) {
        const prMetaRes = await githubRest('read', `${repoPath}/pulls/${effectivePrNumber}`)
        if (prMetaRes._tag === 'Ok') {
          const prObj = githubObject(prMetaRes.value.data)
          const fetchedHeadRepo = githubObject(githubObject(prObj?.head)?.repo)
          const fetchedHeadFullName = typeof fetchedHeadRepo?.full_name === 'string' ? fetchedHeadRepo.full_name.trim() : ''
          if (prObj?.state === 'open' && fetchedHeadFullName.length > 0 && fetchedHeadFullName.toLowerCase() === options.repository.toLowerCase())
            verifiedSameRepo = true
        }
      }
      if (!verifiedSameRepo)
        isForkPr = true
    }

    const autoRepairHandoff = basePolicyUnverifiedReason
      ? { _tag: 'Skip' as const, reason: basePolicyUnverifiedReason }
      : trigger === 'pr_review'
        ? evaluateAutoRepairHandoff({
            postReview: postReviewProposal,
            prNumber: effectivePrNumber,
            trustTier,
            isFork: isForkPr,
            repoConfig,
            autoRepair: effectiveAutoRepair,
            allowPushToPrBranch: allowPushForAutoRepair,
            verifyCommand: verifyForAutoRepair ?? '',
            ...(workflowAllowedOutputs !== undefined ? { workflowAllowedOutputs } : {}),
            dismissedFingerprints,
            repairLineage: priorRepairLineage,
            ...(priorOverviewLookupFailed ? { repairHistoryUnavailable: true } : {}),
            ...(effectiveProtectedPaths ? { protectedPaths: effectiveProtectedPaths } : {}),
          })
        : { _tag: 'Skip' as const, reason: `Trigger "${trigger}" does not hand off to automatic repair.` }

    const nextRepairLineage = computeNextRepairLineage({
      prior: priorRepairLineage,
      handoff: autoRepairHandoff,
      blockingCount: governance.blockingCount,
    })

    const reviewScoreBreakdown: ReviewScoreBreakdown | undefined = postReviewProposal
      ? (() => {
          const isContinuousValue = postReviewProposal.value !== undefined || postReviewProposal.valueSignals !== undefined
          const worth = isContinuousValue
            ? postReviewProposal.worth
            : (governance.effectiveWorth ?? postReviewProposal.worth)
          const visionFit = postReviewProposal.visionFit
          const scopeFit = postReviewProposal.scopeFit
          const value = governance.effectiveValue
          const rawValue = isContinuousValue
            ? resolvePullRequestValue({
              ...(postReviewProposal.value !== undefined ? { value: postReviewProposal.value } : {}),
              ...(postReviewProposal.valueSignals !== undefined ? { valueSignals: postReviewProposal.valueSignals } : {}),
            }).rawValue
            : undefined
          const valueSignals = postReviewProposal.valueSignals
          const valueAdjustments = governance.valueAdjustments.length > 0 ? [...governance.valueAdjustments] : undefined
          return {
            ...(worth !== undefined ? { worth } : {}),
            ...(value !== undefined ? { value } : {}),
            ...(rawValue !== undefined && value !== undefined && rawValue !== value ? { rawValue } : {}),
            ...(valueSignals !== undefined ? { valueSignals } : {}),
            ...(valueAdjustments !== undefined ? { valueAdjustments } : {}),
            ...(visionFit !== undefined ? { visionFit } : {}),
            ...(scopeFit !== undefined ? { scopeFit } : {}),
            ...(governance.effectiveFloor ?? mergeRiskFloor
              ? (() => {
                  const displayFloor = (governance.effectiveFloor ?? mergeRiskFloor)!
                  return {
                    easeFloor: displayFloor.easeFloor,
                    risk: displayFloor.risk._tag,
                    ...(displayFloor.reasons.length > 0 ? { riskReasons: [...displayFloor.reasons] } : {}),
                  }
                })()
              : {}),
            ...(repoConfig.policy.name ? { preset: repoConfig.policy.name } : {}),
            ...(backend ? { backend } : {}),
            ...(model ? { model } : {}),
            ...(safeRunUrl ? { runUrl: safeRunUrl } : {}),
          }
        })()
      : undefined

    const rawMainProposals = finalProposals
      .filter(
        proposal => proposal.type !== 'enable_auto_merge'
          && proposal.type !== 'update_pr'
          && proposal.type !== 'report_harness_issue'
          && (!basePolicyUnverifiedReason || proposal.type !== 'propose_patch')
          && (((!securityPassIncompleteReason || partialReview) && !enforceIncompleteReason) || proposal.type !== 'post_review'),
      )
      .map((proposal) => {
        if (proposal.type !== 'post_review')
          return proposal
        const nextWorth = governance.effectiveWorth !== undefined && proposal.worth !== governance.effectiveWorth
          ? governance.effectiveWorth
          : proposal.worth
        const nextValue = governance.effectiveValue !== undefined
          && (proposal.value !== undefined || proposal.valueSignals !== undefined)
          && proposal.value !== governance.effectiveValue
          ? governance.effectiveValue
          : proposal.value
        if (nextWorth === proposal.worth && nextValue === proposal.value)
          return proposal
        return {
          ...proposal,
          ...(nextWorth !== undefined ? { worth: nextWorth } : {}),
          ...(nextValue !== undefined ? { value: nextValue } : {}),
        }
      })
    const proposedPatchesToPublish = rawMainProposals.filter(
      (proposal): proposal is PatchProposal => proposal.type === 'propose_patch',
    )
    let dropDisallowedPatches = false
    if (proposedPatchesToPublish.length > 0) {
      const publishPatchPolicy = await resolvePatchPathsBasePolicy(proposedPatchesToPublish.map(patch => patch.diff))
      if (!publishPatchPolicy.ok) {
        basePolicyUnverifiedReason = basePolicyUnverifiedReason ?? publishPatchPolicy.reason
        effectiveAllowPushToPrBranch = false
        dropDisallowedPatches = true
        log(`[pulld] system: Warning: ${publishPatchPolicy.reason} Dropping propose_patch output(s).`)
      }
      else {
        if (publishPatchPolicy.protectedPaths)
          effectiveProtectedPaths = publishPatchPolicy.protectedPaths
        effectiveAllowPushToPrBranch = publishPatchPolicy.allowPushToPrBranch
        if (options.requirePatchTargetPrNumber !== undefined && !publishPatchPolicy.allowPushToPrBranch) {
          dropDisallowedPatches = true
          log('[pulld] system: Warning: allowPushToPrBranch is disabled for one or more paths modified by this repair patch. Dropping propose_patch output(s).')
        }
      }
    }
    const mainProposals = dropDisallowedPatches
      ? rawMainProposals.filter(proposal => proposal.type !== 'propose_patch')
      : rawMainProposals
    const updatePrProposals = finalProposals.filter(
      (proposal): proposal is Extract<SafeOutputProposal, { type: 'update_pr' }> => proposal.type === 'update_pr',
    )

    const observeShadowMarker: ObserveShadowMarkerState | undefined = (() => {
      const observeModeActive = repoConfig.classifierMode === 'observe'
        || (repoConfig.systemProfile !== undefined && repoConfig.classifierMode !== 'enforce')
      if (!observeModeActive || !mergeRiskFloor || !postReviewClassifierDecision)
        return undefined
      const rank = { Contained: 0, Reviewable: 1, Sensitive: 2 } as const
      const floorTag = mergeRiskFloor.risk._tag
      const shadowTag = postReviewClassifierDecision.shadowRisk._tag
      const delta: ObserveShadowMarkerState['delta'] = rank[shadowTag] < rank[floorTag]
        ? 'would_relax'
        : rank[shadowTag] > rank[floorTag]
          ? 'would_escalate'
          : 'agree'
      return { mode: 'observe', floor: floorTag, shadow: shadowTag, delta }
    })()

    await progressProjector?.stop()
    const reviewFacts: ReviewFacts = {
      ...(reviewFiles ?? capturedDiff?.files ? { files: (reviewFiles ?? capturedDiff!.files).length } : {}),
      ...(typeof payloadPr?.title === 'string' ? { title: payloadPr.title } : {}),
      ...(snapshotUrl === undefined || snapshotHeadVerified === false ? { linesOnly: true } : {}),
      ...(leftOutNote ? { leftOut: leftOutNote } : {}),
      ...(skipRefused ? { skipRefused } : {}),
      gap: basePolicyUnverifiedReason ? 'Some settings in `.pulld.yaml` could not be read.' : (preFlightAmbiguousBinaryUnverified || (preFlightBinaryStatusUnknown && repoConfig.classifierMode === 'enforce') ? 'GitHub did not say which files are binary' : undefined),
      ...(isLargeChange ? { unproven: describeUnprovenRead('reviewer', []) } : {}),
      checks: postReviewProposal && hasGitHubAuth && explicitPolicyBaseBranch
        ? describeCi(await readReviewCi({ github: githubHelper, repoPath, headSha: options.headSha, trust: trustOptions, runUrl: safeRunUrl, repository: options.repository, optionalChecks: repoConfig.optionalChecks }, explicitPolicyBaseBranch, undefined, checkRunId))
        : undefined,
    }
    const publisherBaseSha = verifiedPolicyBaseSha ?? verifiedPayloadBaseSha
    const buildPublisher = (extra: {
      riskFlag?: ReviewRiskFlag
      scoreBreakdown?: ReviewScoreBreakdown
      autoMergeEnabled?: boolean
      repairLineage?: RepairLineageState
      observeShadow?: ObserveShadowMarkerState
      classifierMode?: ClassifierMode
      classifierSoftFloorApproved?: boolean
      hasBinaryFiles?: boolean
    } = {}): SafeOutputsPublisher =>
      options.publisher ?? createSafeOutputsPublisher({
        repository: options.repository,
        allowedOutputs,
        ...(options.githubToken ? { token: options.githubToken } : {}),
        ...(derivedAppAuth ? { appAuth: derivedAppAuth } : {}),
        ...(resolvedIdentity ? { identity: resolvedIdentity } : {}),
        ...branding,
        ...(effectiveProtectedPaths ? { protectedPaths: effectiveProtectedPaths } : {}),
        ...(actionPrivateDetails.length > 0 ? { privateDetails: actionPrivateDetails } : {}),
        ...(stateKey ? { allowedStateKey: stateKey } : {}),
        ...(allowedTargetNumbers !== undefined ? { allowedTargetNumbers } : {}),
        ...(options.requirePatchTargetPrNumber !== undefined ? { requirePatchTargetPrNumber: options.requirePatchTargetPrNumber } : {}),
        ...(normalizedEventName === 'pull_request_review_comment' && githubId(payloadComment?.id) ? { replyTo: { commentId: payloadComment.id, isTrusted: trustTier === 'trusted' } } : {}),
        ...(allowedPrConformanceAuthors ? { allowedPrConformanceAuthors } : {}),
        ...(allowImplicitOwnedPatchPrConformance ? { allowImplicitOwnedPatchPrConformance: true } : {}),
        ...(options.workspaceDir ? { workspaceDir: options.workspaceDir } : {}),
        ...(effectivePolicyBaseRef ? { baseRef: effectivePolicyBaseRef, baseRefIsLiteralBranch: policyBaseRefIsLiteralBranch } : {}),
        reviewContext: reviewContext({
          source: snapshotUrl ? 'Workspace snapshot' : securityDiffDelivered ? 'Diff only' : 'PR metadata',
          head: options.headSha,
          base: effectiveDiffBaseSha,
          files: reviewFiles,
          relatedWork,
          rules: ruleFiles,
          policies: repoConfig.sourcePolicyFiles,
          limitations: [
            ...(textLeftOut ? [textLeftOut] : []),
            ...(!completeFileList ? ['File list unverified'] : []),
            ...(securityDiffIncompleteReason ? [securityDiffTruncated ? 'Partial diff' : 'Pinned diff unavailable'] : []),
            ...(snapshotHeadVerified === false ? ['Workspace does not match the head commit'] : []),
            ...(strippedEntries ? [`Snapshot entries omitted · ${strippedEntries}`] : []),
            ...(basePolicyUnverifiedReason ? ['Base policy unverified'] : []),
          ],
        }),
        ...(publisherBaseSha ? { baseSha: publisherBaseSha } : {}),
        ...(verifiedReviewInputs && verifiedPolicyBaseSha && trigger === 'pr_review' ? { reviewedBaseSha: verifiedPolicyBaseSha } : {}),
        ...(verifiedBaseCommits.size > 0 ? { verifiedBaseCommits } : {}),
        ...(verifiedExpectedBaseBranches.size > 0 ? { verifiedExpectedBaseBranches } : {}),
        headSha: options.headSha,
        ...(backend ? { backend } : {}),
        ...(model ? { model } : {}),
        ...(safeRunUrl ? { runUrl: safeRunUrl } : {}),
        ...(effectivePolicyUrl ? { policyUrl: effectivePolicyUrl } : {}),
        ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
        inlineFollowUps: effectiveInlineFollowUps,
        allowPushToPrBranch: effectiveAllowPushToPrBranch && !basePolicyUnverifiedReason,
        ...(diffText ? { diffText } : {}),
        ...(dismissedFingerprints.size > 0 ? { dismissedFingerprints, closed } : {}),
        ...(hasRepairLineage(extra.repairLineage) ? { repairLineage: extra.repairLineage } : {}),
        ...(extra.observeShadow ? { observeShadow: extra.observeShadow } : {}),
        ...(reviewOnly ? { showControls: false } : trigger === 'pr_review' ? { showControls: true, remembers: trustTier === 'trusted', memories, commands: ['@pulld review'] } : {}),
        ...(extra.riskFlag ? { riskFlag: extra.riskFlag } : {}),
        ...(extra.scoreBreakdown ? { scoreBreakdown: extra.scoreBreakdown } : {}),
        ...(extra.autoMergeEnabled === true ? { autoMergeEnabled: true } : {}),
        ...(extra.classifierMode ? { classifierMode: extra.classifierMode } : {}),
        ...(extra.classifierSoftFloorApproved === true ? { classifierSoftFloorApproved: true } : {}),
        ...(extra.hasBinaryFiles === true ? { hasBinaryFiles: true } : {}),
        ...(basePolicyUnverifiedReason ? { omitReviewedShaMarker: true } : {}),
        ...(partialReview ? { partial: partialReview } : {}),
        ...(checksEarlier ? {} : { outdatedReviewer: true }),
        ...(notRead ? { notRead } : {}),
        facts: reviewFacts,
        ...(capturedDiff?.skippedFiles?.length ? { unreadFiles: capturedDiff.skippedFiles } : {}),
        renames,
        ...(securityCheckSkipped ? { securityCheckSkipped } : {}),
        mergeRiskPolicy: repoConfig.policy.mergeRisk,
        reviewPolicy: repoConfig.policy,
        jobId: effectiveJobId,
        fetch: fetchFn,
        ...(options.githubApiUrl ? { apiUrl: options.githubApiUrl } : {}),
      })

    if (mainProposals.length > 0) {
      log(`[pulld] system: Publishing ${mainProposals.length} safe output(s)...`)
      const mainPublisher = buildPublisher({
        ...(governance.riskFlag ? { riskFlag: governance.riskFlag } : {}),
        ...(reviewScoreBreakdown ? { scoreBreakdown: reviewScoreBreakdown } : {}),
        ...(hasRepairLineage(nextRepairLineage) ? { repairLineage: nextRepairLineage } : {}),
        ...(observeShadowMarker ? { observeShadow: observeShadowMarker } : {}),
      })
      const publishRes = await mainPublisher.publishAll(mainProposals, options.signal)
      if (publishRes._tag === 'Err') {
        if (securityPassIncompleteReason) {
          if (!securityFailureStatusUpdated)
            await updateWorkingCommentStatus(securityStopped, securityCapacityReason)
          if (!securityFailureCheckCompleted) {
            await completeCheckRun(
              'failure',
              'The security check did not finish.',
              `${securityPassIncompleteReason}. ${rerunInstruction} once the dedicated security pass can complete.`,
            )
          }
        }
        else if (enforceIncompleteReason) {
          if (!enforceFailureCheckCompleted) {
            await completeCheckRun(
              'failure',
              notReviewedHeadline(answerMissing),
              `${enforceIncompleteReason} ${rerunInstruction} once structured review evidence can complete.`,
            )
          }
        }
        else {
          await stopReview(failedReview('GitHub did not take the comment of this review.'), publishRes.error.message, partialReview ? 'failure' : 'neutral')
        }
        if (securityPassIncompleteReason || enforceIncompleteReason)
          await reviewLabels?.set(null)
        return terminalUsage ? err({ ...publishRes.error, usage: terminalUsage }) : publishRes
      }
      published.push(...publishRes.value)
      for (const { warning } of publishRes.value.filter(item => item.type === 'reply_review_comment')) {
        if (warning)
          log(`[pulld] system: Warning: ${warning}`)
      }
    }

    // Publish owner-only PR conformance metadata updates separately after main proposals so a failed
    // PR update never clobbers the posted review comment.
    if (updatePrProposals.length > 0) {
      const updatePrPublisher = buildPublisher()
      for (const updatePrProposal of updatePrProposals) {
        const updatePrRes = await updatePrPublisher.publish(updatePrProposal, options.signal)
        if (updatePrRes._tag === 'Err') {
          log(`[pulld] system: Warning: update_pr failed (non-fatal): ${updatePrRes.error.message}`)
        }
        else {
          published.push(updatePrRes.value)
          if (updatePrRes.value.type === 'update_pr' && updatePrRes.value.updated)
            log(`[pulld] system: Updated PR #${updatePrRes.value.prNumber} to match repository PR conventions.`)
        }
      }
    }

    // Run gated enable_auto_merge only after main proposals succeed so failed review publishes never auto-merge,
    // and treat GraphQL rejections as non-fatal so the posted review is preserved.
    let autoMergeEnabled = false
    const autoMergePublished: PublishedOutput[] = []
    if (autoMergeProposals.length > 0 && !enforceIncompleteReason) {
      if (!governance.autoMergeAllowed) {
        log(`[pulld] system: Dropping enable_auto_merge proposal(s): ${governance.autoMergeDenyReason ?? 'safety gate not satisfied'}.`)
      }
      else if (published.some(item => item.type === 'post_review' && item.verdict !== undefined && item.verdict !== 'ready')) {
        log('[pulld] system: Dropping enable_auto_merge proposal(s): the comment asks a person to look first.')
      }
      else {
        const autoMergePublisher = buildPublisher({
          ...(governance.classifierSoftFloorApproved
            ? { classifierMode: 'enforce', classifierSoftFloorApproved: true }
            : {}),
          ...(preFlightHasBinaryFiles ? { hasBinaryFiles: true } : {}),
        })
        for (const autoMergeProposal of autoMergeProposals) {
          const autoMergeRes = await autoMergePublisher.publish(autoMergeProposal, options.signal)
          if (autoMergeRes._tag === 'Err') {
            if (autoMergeRes.error.unsafeState === true) {
              autoMergeUnsafeStateReason = autoMergeRes.error.message
              log(`[pulld] system: Error: ${autoMergeRes.error.message}`)
            }
            else {
              log(`[pulld] system: Warning: enable_auto_merge failed (non-fatal): ${autoMergeRes.error.message}`)
            }
          }
          else {
            autoMergePublished.push(autoMergeRes.value)
            if (autoMergeRes.value.type === 'enable_auto_merge' && autoMergeRes.value.enabled)
              autoMergeEnabled = true
          }
        }
      }
    }
    published.push(...autoMergePublished)
    for (const issue of reportedHarnessIssues)
      published.push(issue)

    if (autoMergeEnabled) {
      const postReviewProposal = mainProposals.find((item): item is Extract<SafeOutputProposal, { type: 'post_review' }> => item.type === 'post_review')
      if (postReviewProposal) {
        const badgePublisher = buildPublisher({
          ...(governance.riskFlag ? { riskFlag: governance.riskFlag } : {}),
          ...(reviewScoreBreakdown ? { scoreBreakdown: reviewScoreBreakdown } : {}),
          ...(hasRepairLineage(nextRepairLineage) ? { repairLineage: nextRepairLineage } : {}),
          ...(observeShadowMarker ? { observeShadow: observeShadowMarker } : {}),
          autoMergeEnabled: true,
        })
        const badgeRes = await badgePublisher.publish(postReviewProposal, options.signal)
        if (badgeRes._tag === 'Err')
          log(`[pulld] system: Warning: failed to update overview comment with auto-merge badge: ${badgeRes.error.message}`)
      }
    }

    // Automatic Repair handoff: dispatch a separate, fresh Repair session strictly after the read-only Review completes.
    const postReviewPublished = published.some(item => item.type === 'post_review')
    if (postReviewPublished && autoRepairHandoff._tag === 'Dispatch' && !securityPassIncompleteReason && !enforceIncompleteReason) {
      log(`[pulld] system: Handing off ${autoRepairHandoff.blockingFindings.length} blocking finding(s) on PR #${autoRepairHandoff.prNumber} to fresh Repair job (round ${autoRepairHandoff.round}/${autoRepairHandoff.maxRounds})...`)
      const repairAllowedOutputs: SafeOutputType[] = workflowAllowedOutputs !== undefined
        ? (['propose_patch', 'comment'] as const).filter(output => workflowAllowedOutputs.includes(output))
        : ['propose_patch', 'comment']
      const repairPrompt = buildAutoRepairPrompt({
        prNumber: autoRepairHandoff.prNumber,
        round: autoRepairHandoff.round,
        maxRounds: autoRepairHandoff.maxRounds,
        blockingFindings: autoRepairHandoff.blockingFindings,
        priorBlockingFingerprints: priorRepairLineage.priorBlockingFingerprints,
        repeatedFingerprints: autoRepairHandoff.repeatedFingerprints,
        ...(verifyForAutoRepair ? { verifyCommand: verifyForAutoRepair } : {}),
      })
      const repairContextJson: JsonObject = {
        ...(!hasOutsideText && typeof effectiveContextJson?.prTitle === 'string' ? { prTitle: effectiveContextJson.prTitle } : {}),
        ...(!hasOutsideText && typeof effectiveContextJson?.prBody === 'string' ? { prBody: effectiveContextJson.prBody } : {}),
        ...(typeof effectiveContextJson?.diffStat === 'string' ? { diffStat: effectiveContextJson.diffStat } : {}),
        ...(typeof effectiveContextJson?.diff === 'string' ? { diff: effectiveContextJson.diff } : {}),
        autoRepair: {
          prNumber: autoRepairHandoff.prNumber,
          round: autoRepairHandoff.round,
          maxRounds: autoRepairHandoff.maxRounds,
          priorRepairRounds: priorRepairLineage.repairRound,
          priorBlockingFingerprints: [...priorRepairLineage.priorBlockingFingerprints],
          repeatedFingerprints: [...autoRepairHandoff.repeatedFingerprints],
          blockingFindings: autoRepairHandoff.blockingFindings.map(finding => ({
            fingerprint: findingFingerprint(finding),
            severity: finding.severity,
            confidence: finding.confidence,
            summary: finding.summary,
            proof: finding.proof,
            ...(finding.fix ? { fix: finding.fix } : {}),
            ...(finding.path ? { path: finding.path } : {}),
            ...(finding.line !== undefined ? { line: finding.line } : {}),
          })),
        },
      }
      const repairRes = await runAction({
        relayUrl: options.relayUrl,
        ...(effectivePool ? { pool: effectivePool } : {}),
        repository: options.repository,
        headSha: options.headSha,
        prompt: repairPrompt,
        trigger: 'repair',
        trustTier: 'trusted',
        agent: effectiveAgent,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        allowedOutputs: repairAllowedOutputs,
        ...(effectivePolicyBaseRef ? { baseRef: effectivePolicyBaseRef, baseRefIsLiteralBranch: policyBaseRefIsLiteralBranch } : {}),
        prNumber: autoRepairHandoff.prNumber,
        ...(options.workspaceDir ? { workspaceDir: options.workspaceDir } : {}),
        ...(options.skipSnapshot !== undefined ? { skipSnapshot: options.skipSnapshot } : {}),
        contextJson: repairContextJson,
        metadata: { reviewRunId: jobId },
        ...(verifyForAutoRepair ? { verifyCommand: verifyForAutoRepair } : {}),
        ...(options.lazyVerifyDeps !== undefined ? { lazyVerifyDeps: options.lazyVerifyDeps } : {}),
        ...(options.requireBwrap !== undefined ? { requireBwrap: options.requireBwrap } : {}),
        ...(options.maxVerifyRounds !== undefined ? { maxVerifyRounds: options.maxVerifyRounds } : {}),
        ...(options.timeoutSec !== undefined ? { timeoutSec: options.timeoutSec } : {}),
        ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
        ...(options.waitForDaemonSec !== undefined ? { waitForDaemonSec: options.waitForDaemonSec } : {}),
        ...(options.queueWaitSec !== undefined ? { queueWaitSec: options.queueWaitSec } : {}),
        priority: Math.max(effectivePriority ?? 10, 15),
        ...(options.allowPushToPrBranch !== undefined || !options.workspaceDir
          ? { allowPushToPrBranch: allowPushForAutoRepair }
          : {}),
        autoRepair: false,
        requirePatchTargetPrNumber: autoRepairHandoff.prNumber,
        postWorkingComment: false,
        ...(effectiveProtectedPaths ? { protectedPaths: effectiveProtectedPaths } : {}),
        ...(actionPrivateDetails.length > 0 ? { privateDetails: actionPrivateDetails } : {}),
        ...(options.relayToken ? { relayToken: options.relayToken } : {}),
        ...(options.oidcRequestUrl ? { oidcRequestUrl: options.oidcRequestUrl } : {}),
        ...(options.oidcRequestToken ? { oidcRequestToken: options.oidcRequestToken } : {}),
        ...(options.oidcAudience ? { oidcAudience: options.oidcAudience } : {}),
        ...(options.encryptionPublicKey ? { encryptionPublicKey: options.encryptionPublicKey } : {}),
        ...(options.githubToken ? { githubToken: options.githubToken } : {}),
        ...(options.appPrivateKey ? { appPrivateKey: options.appPrivateKey } : {}),
        ...(options.githubApiUrl ? { githubApiUrl: options.githubApiUrl } : {}),
        ...(options.githubServerUrl ? { githubServerUrl: options.githubServerUrl } : {}),
        ...(derivedAppAuth ? { appAuth: derivedAppAuth } : {}),
        ...(resolvedIdentity ? { identity: resolvedIdentity } : {}),
        ...(safeRunUrl ? { runUrl: safeRunUrl } : {}),
        ...(effectivePolicyUrl ? { aiPolicyUrl: effectivePolicyUrl } : {}),
        ...(options.maxReconnects !== undefined ? { maxReconnects: options.maxReconnects } : {}),
        ...(options.reconnectDelayMs !== undefined ? { reconnectDelayMs: options.reconnectDelayMs } : {}),
        fetch: fetchFn,
        ...(options.createWebSocket ? { createWebSocket: options.createWebSocket } : {}),
        ...(options.runVerify ? { runVerify: options.runVerify } : {}),
        onLog: log,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      followUpUsage.repair = reportedJobUsage(repairRes)
      if (repairRes._tag === 'Err') {
        log(`[pulld] system: Warning: automatic repair round ${autoRepairHandoff.round}/${autoRepairHandoff.maxRounds} failed (non-fatal): ${repairRes.error.message}`)
        autoRepairSummary = {
          jobId: 'error',
          round: autoRepairHandoff.round,
          maxRounds: autoRepairHandoff.maxRounds,
          status: 'error',
          pushedToPrBranch: false,
          message: repairRes.error.message,
          published: [],
          verifyRounds: [],
        }
      }
      else {
        const pushed = repairRes.value.published.some(item => item.type === 'propose_patch' && item.pushedToPrBranch === true)
        autoRepairSummary = {
          jobId: repairRes.value.jobId,
          round: autoRepairHandoff.round,
          maxRounds: autoRepairHandoff.maxRounds,
          status: repairRes.value.status,
          pushedToPrBranch: pushed,
          ...(repairRes.value.message ? { message: repairRes.value.message } : {}),
          published: repairRes.value.published,
          verifyRounds: repairRes.value.verifyRounds,
        }
        log(`[pulld] system: Automatic repair round ${autoRepairHandoff.round}/${autoRepairHandoff.maxRounds} finished (${repairRes.value.status}${pushed ? ', pushed fix to PR branch' : ''}).`)
      }
    }
    else if (trigger === 'pr_review' && effectiveAutoRepair && governance.blockingCount > 0 && autoRepairHandoff._tag === 'Skip') {
      skippedRepairReason = autoRepairHandoff.reason
      log(`[pulld] system: Skipping automatic repair: ${autoRepairHandoff.reason}`)
    }
  }

  await progressProjector?.stop()

  const failsCheck = (): boolean => planLimit?.conclusion === 'failure'
    || unreadParts.length > 0
    || (!planLimit && (finalStatus === 'failed' || securityPassIncompleteReason !== undefined || partialReview !== undefined))
    || postReviewGovernance?.changesRequested === true
    || enforceIncompleteReason !== undefined
    || autoMergeUnsafeStateReason !== undefined
    || (basePolicyUnverifiedReason !== undefined && trigger === 'pr_review')

  if (finalStatus === 'succeeded') {
    const postReviewPublished = published.some(item => item.type === 'post_review')
    const title = published.findLast(item => item.type === 'post_review')?.title
    if (securityPassIncompleteReason) {
      if (!securityFailureStatusUpdated && !postReviewPublished && workingCommentId !== undefined) {
        await updateWorkingCommentStatus(planLimit?.status ?? securityStopped, securityCapacityReason)
        securityFailureStatusUpdated = true
      }
      if (!securityFailureCheckCompleted) {
        await completeCheckRun(
          failsCheck() ? 'failure' : 'neutral',
          'The security check did not finish.',
          (unreadParts.length === 0 && planLimit?.summary) || `${securityPassIncompleteReason}. ${rerunInstruction} once the dedicated security pass can complete.`,
        )
      }
    }
    else if (enforceIncompleteReason) {
      if (!enforceFailureStatusUpdated && workingCommentId !== undefined) {
        await updateWorkingCommentStatus(answerMissing)
        enforceFailureStatusUpdated = true
      }
      if (!enforceFailureCheckCompleted) {
        await completeCheckRun(
          'failure',
          notReviewedHeadline(answerMissing),
          `${enforceIncompleteReason} ${rerunInstruction} once structured review evidence can complete.`,
        )
      }
    }
    else {
      if (workingCommentId !== undefined && !postReviewPublished)
        await updateWorkingCommentStatus(noAnswer)
      const blocked = hasBlockingReviewOutcome(finalProposals, dismissedFingerprints)
      if (autoMergeUnsafeStateReason) {
        await completeCheckRun(
          'failure',
          'Auto-merge may still be on.',
          autoMergeUnsafeStateReason,
        )
      }
      else if (basePolicyUnverifiedReason && trigger === 'pr_review') {
        await completeCheckRun(
          'failure',
          'The review rules of this repository could not be read.',
          `${basePolicyUnverifiedReason} ${rerunInstruction} once base policy can be verified.`,
        )
      }
      else if (partialReview) {
        await completeCheckRun(
          'failure',
          title ?? 'Please read the rest yourself.',
          [
            `${describePartialReview(partialReview)}${securityDiffIncompleteReason ? ' Read the files that were left out, or split the pull request.' : ''}`,
            ...listUnreadParts(partialReview),
          ].join('\n'),
        )
      }
      else if (trigger === 'pr_review' && !postReviewPublished) {
        await completeCheckRun(
          'neutral',
          notReviewedHeadline(noAnswer),
          malformedProposalsSummary ?? 'Review produced no post_review output.',
        )
      }
      else if (postReviewGovernance?.changesRequested) {
        await completeCheckRun('failure', title ?? 'Please check that you want this change.', 'The reviewer asked for changes before the merge.')
      }
      else if (blocked) {
        const summary = ['This check does not block the merge.']
        if (autoRepairSummary) {
          const round = `Automatic repair round ${autoRepairSummary.round}/${autoRepairSummary.maxRounds}`
          summary.push(autoRepairSummary.pushedToPrBranch
            ? `${round} pushed a verified fix to PR #${effectivePrNumber}.`
            : `${round} finished with status "${autoRepairSummary.status}".`)
        }
        else if (skippedRepairReason) {
          summary.push(skippedRepairReason)
        }
        summary.push(autoRepairSummary?.pushedToPrBranch
          ? 'Look at the newest commit before you merge.'
          : 'Push a fix, or say why the problem is fine.')
        await completeCheckRun('neutral', title ?? 'Fix the problems before you merge.', summary.join(' '))
      }
      else if (uncheckedBlocker && postReviewPublished) {
        await completeCheckRun('neutral', title ?? 'Please check the earlier problem.', 'This review found no new blocking problem. It did not check an earlier one that blocks the merge. A person must look, or start a new review.')
      }
      else if (postReviewGovernance?.riskFlag) {
        const safeRiskReason = postReviewGovernance.riskFlag.reason
          ? redactSecrets(
              postReviewGovernance.riskFlag.reason,
              actionPrivateDetails.length > 0 ? { privateDetails: actionPrivateDetails } : {},
            )
          : undefined
        await completeCheckRun('success', title ?? 'Please read this change yourself.', ['No problem blocks the merge.', safeRiskReason, notRead].filter(Boolean).join(' '))
      }
      else {
        await completeCheckRun('success', title ?? 'No problems found.', 'No problem blocks the merge.')
      }
    }
  }
  else if (requiresReview && finalStatus === 'failed' && failureReason === 'provider_capacity') {
    planLimit = await readPlanLimit(limit)
    if (planLimit.block === 'earlier_problem') {
      await updateWorkingCommentStatus(planLimit.status, failureReason, earlierBlockedReview && noteOnEarlierReview(earlierBlockedReview, planLimit))
      await completeCheckRun('failure', earlierBlockedReview ? 'Fix the problems of the last review.' : notReviewedHeadline(planLimit.status), planLimit.summary)
      await reviewLabels?.set('pulld:blocked')
    }
    else if (planLimit.block === 'partial_review' && earlierPartialReview) {
      await updateWorkingCommentStatus(planLimit.status, failureReason, noteOnEarlierReview(earlierPartialReview, planLimit))
      await completeCheckRun('failure', notReviewedHeadline(planLimit.status), planLimit.summary)
      await reviewLabels?.set('pulld:needs-review')
    }
    else {
      await stopReview(planLimit.status, planLimit.summary, planLimit.conclusion, failureReason)
    }
  }
  else {
    const remedy = readRefusal(terminalMessage, jobSpec)
    await stopReview(
      { result: requiresReview && finalStatus === 'failed' ? 'incomplete' : 'error', state: 'failed', ...(remedy ? { remedy } : {}), ...(finalStatus === 'failed' ? { blocks: true } : {}) },
      terminalMessage ?? `Job finished with status "${finalStatus}".`,
      requiresReview && finalStatus === 'failed' ? 'failure' : 'neutral',
    )
  }

  const result: ActionRunResult = {
    jobId: effectiveJobId,
    status: finalStatus,
    ...(failureReason ? { failureReason } : {}),
    ...limit,
    ...(backend ? { backend } : {}),
    ...(model ? { model } : {}),
    ...(textLeftOut ? { textLeftOut } : {}),
    ...(terminalMessage ? { message: terminalMessage } : {}),
    ...(terminalUsage ? { usage: terminalUsage } : {}),
    ...(followUpUsage.security || followUpUsage.repair ? { followUpUsage } : {}),
    verifyRounds,
    proposals: finalProposals,
    published,
    ...(securityDiffTruncated ? { diffTruncated: true } : {}),
    ...(securityDiffIncompleteReason === undefined ? { diffComplete: true } : {}),
    ...(autoRepairSummary ? { autoRepair: autoRepairSummary } : {}),
    shouldFail: failsCheck(),
  }

  if (reviewLabels && finalStatus === 'succeeded') {
    const overview = published.find(item => item.type === 'post_review')
    if (partialReview && overview)
      await reviewLabels.set(partialReview.previousBlocked || overview.verdict === 'blocked' || overview.verdict === 'dismiss' ? 'pulld:blocked' : 'pulld:needs-review')
    else if (trigger === 'pr_review' && overview?.id && verifiedReviewInputs && (!result.shouldFail || postReviewGovernance?.changesRequested))
      await reviewLabels.settle(overview.id, checkRunId)
    else
      await reviewLabels.set(null)
  }
  if (options.reportReview && requiresReview && !options.dryRun && effectivePrNumber !== undefined && failureReason)
    result.review = { status: 'incomplete', reason: failureReason, sha: options.headSha }
  if (options.reportReview && trigger === 'pr_review' && !options.dryRun && finalStatus === 'succeeded' && effectivePrNumber !== undefined) {
    const sha = options.headSha
    const overview = published.find(item => item.type === 'post_review')
    if (!overview?.id || !overview.verdict || overview.blockingCount === undefined || securityPassIncompleteReason
      || enforceIncompleteReason || autoMergeUnsafeStateReason || basePolicyUnverifiedReason || securityDiffIncompleteReason || partialReview || !completeFileList) {
      result.review = { status: 'incomplete', reason: securityCapacityReason ?? 'partial_review', sha }
    }
    else {
      const current = await githubRest('read', `${repoPath}/pulls/${effectivePrNumber}`)
      const pr = current._tag === 'Ok' ? githubObject(current.value.data) : null
      const head = githubObject(pr?.head)?.sha
      const base = githubObject(pr?.base)?.sha
      const expectedBase = effectiveDiffBaseSha
      const reason = pr?.state === 'closed'
        ? 'closed'
        : pr?.state !== 'open' || !head || !expectedBase || !base
          ? 'unverified'
          : head !== sha
            ? 'head_changed'
            : base !== expectedBase ? 'base_changed' : undefined
      result.review = reason
        ? { status: 'incomplete', reason, sha }
        : { status: 'completed', sha, verdict: overview.verdict, blockingCount: overview.blockingCount }
    }
  }
  await writeSummaryIfConfigured(options.summaryPath, result, agentTrace)
  return ok(result)
}

const VISION_FIT_STRICTNESS: Record<'Aligned' | 'Reconsider' | 'Misaligned', number> = {
  Aligned: 0,
  Reconsider: 1,
  Misaligned: 2,
}

const SCOPE_FIT_STRICTNESS: Record<'Focused' | 'BatchedFollowUp' | 'ScopeCreep' | 'WrongPremise', number> = {
  Focused: 0,
  BatchedFollowUp: 1,
  ScopeCreep: 2,
  WrongPremise: 3,
}

const REVIEW_EVENT_STRICTNESS: Record<'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES', number> = {
  APPROVE: 0,
  COMMENT: 1,
  REQUEST_CHANGES: 2,
}

const RISK_LEVEL_STRICTNESS: Record<RiskLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
}

const ARCHITECTURE_STATUS_STRICTNESS: Record<ArchitectureStatus, number> = {
  preserved: 0,
  concern: 1,
  violated: 2,
}

function mergeReviewClassifications(
  current: FourAxisClassification | undefined,
  next: FourAxisClassification | undefined,
): FourAxisClassification | undefined {
  if (!next)
    return current
  if (!current)
    return next
  const risk = RISK_LEVEL_STRICTNESS[next.risk.level] > RISK_LEVEL_STRICTNESS[current.risk.level]
    ? next.risk
    : current.risk
  const archWinner = ARCHITECTURE_STATUS_STRICTNESS[next.architecture.status] > ARCHITECTURE_STATUS_STRICTNESS[current.architecture.status]
    ? next.architecture
    : current.architecture
  const needsHuman = current.decisions.needsHuman || next.decisions.needsHuman
  const hasUnverifiedAssumptions = current.decisions.hasUnverifiedAssumptions === true || next.decisions.hasUnverifiedAssumptions === true
    ? true
    : (current.decisions.hasUnverifiedAssumptions !== undefined || next.decisions.hasUnverifiedAssumptions !== undefined
        ? false
        : undefined)
  const question = current.decisions.needsHuman
    ? (current.decisions.question ?? next.decisions.question)
    : (next.decisions.question ?? current.decisions.question)
  const breakGlass = current.breakGlass?.active
    ? current.breakGlass
    : next.breakGlass?.active
      ? next.breakGlass
      : (current.breakGlass ?? next.breakGlass)
  return {
    risk: { ...risk },
    architecture: {
      status: archWinner.status,
      reason: archWinner.reason,
    },
    decisions: {
      needsHuman,
      ...(hasUnverifiedAssumptions !== undefined ? { hasUnverifiedAssumptions } : {}),
      ...(question !== undefined ? { question } : {}),
    },
    ...(breakGlass !== undefined ? { breakGlass: { ...breakGlass } } : {}),
  }
}

function consolidatePrPostReviews(
  reviews: readonly Extract<SafeOutputProposal, { type: 'post_review' }>[],
  options: { allowLegacyProseClassification?: boolean } = {},
): { proposal: Extract<SafeOutputProposal, { type: 'post_review' }>, hasUnstructured: boolean } {
  const allowLegacyProse = options.allowLegacyProseClassification !== false
  const first = reviews[0]!
  let event = first.event
  let worth = first.worth
  let value: number | undefined
  let valueSignals: typeof first.valueSignals
  let visionFit = first.visionFit
  let scopeFit = first.scopeFit
  let classification: FourAxisClassification | undefined
  const bodies: string[] = []
  const comments: typeof first.comments = []
  let hasStructured = false
  let hasUnstructured = false
  const priorChecks = reviews.some(review => review.priorChecks) ? reviews.flatMap(review => review.priorChecks ?? []) : undefined
  let hasUnstructuredRequestChanges = false
  let unstructuredRequestChangesBody = ''
  let mergedFindings: NonNullable<typeof first.findings> = []

  for (const review of reviews) {
    if (REVIEW_EVENT_STRICTNESS[review.event] > REVIEW_EVENT_STRICTNESS[event])
      event = review.event
    if (review.worth !== undefined) {
      if (worth === undefined || review.worth === 0)
        worth = review.worth
      else if (worth !== 0 && review.worth === 5)
        worth = 5
      else if (worth !== 0 && worth !== 5 && review.worth < worth)
        worth = review.worth
    }
    if (review.value !== undefined || review.valueSignals !== undefined) {
      const reviewScore = resolvePullRequestValue({
        ...(review.value !== undefined ? { value: review.value } : {}),
        ...(review.valueSignals !== undefined ? { valueSignals: review.valueSignals } : {}),
      }).rawValue
      if (value === undefined || reviewScore < value) {
        value = reviewScore
        valueSignals = review.valueSignals ? { ...review.valueSignals } : undefined
      }
      else if (reviewScore === value && valueSignals === undefined && review.valueSignals !== undefined) {
        valueSignals = { ...review.valueSignals }
      }
    }
    if (review.visionFit !== undefined && (visionFit === undefined || VISION_FIT_STRICTNESS[review.visionFit] > VISION_FIT_STRICTNESS[visionFit]))
      visionFit = review.visionFit
    if (review.scopeFit !== undefined && (scopeFit === undefined || SCOPE_FIT_STRICTNESS[review.scopeFit] > SCOPE_FIT_STRICTNESS[scopeFit]))
      scopeFit = review.scopeFit
    classification = mergeReviewClassifications(
      classification,
      allowLegacyProse
        ? resolveReviewClassification(review.classification, review.body)
        : review.classification,
    )
    const trimmedBody = review.body.trim()
    if (trimmedBody.length > 0 && !bodies.includes(trimmedBody))
      bodies.push(trimmedBody)
    if (review.comments.length > 0)
      comments.push(...review.comments)
    if (review.findings !== undefined) {
      hasStructured = true
      mergedFindings = mergeFindingsPreferringStricter(mergedFindings, review.findings).findings
    }
    else {
      hasUnstructured = true
      if (review.event === 'REQUEST_CHANGES') {
        hasUnstructuredRequestChanges = true
        if (!unstructuredRequestChangesBody && trimmedBody.length > 0)
          unstructuredRequestChangesBody = trimmedBody
      }
    }
  }

  if (hasStructured && hasUnstructuredRequestChanges) {
    mergedFindings = mergeFindingsPreferringStricter(mergedFindings, [{
      summary: unstructuredRequestChangesBody.slice(0, 120) || 'Changes requested in review',
      proof: unstructuredRequestChangesBody || 'Primary review emitted a REQUEST_CHANGES merge veto.',
      severity: 'high',
      confidence: 99,
    }]).findings
  }

  const consolidated: Extract<SafeOutputProposal, { type: 'post_review' }> = {
    type: 'post_review',
    prNumber: first.prNumber,
    event,
    body: bodies.join('\n\n'),
    comments,
    ...(hasStructured ? { findings: mergedFindings } : {}),
    ...(worth !== undefined ? { worth } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(valueSignals !== undefined ? { valueSignals } : {}),
    ...(visionFit !== undefined ? { visionFit } : {}),
    ...(scopeFit !== undefined ? { scopeFit } : {}),
    ...(classification !== undefined ? { classification } : {}),
    ...(priorChecks ? { priorChecks } : {}),
  }
  return { proposal: consolidated, hasUnstructured }
}

function parseOutputsList(raw: string | undefined): Result<SafeOutputType[], TaskFailure> {
  if (!raw || raw.trim().length === 0)
    return ok(['comment', 'post_review'])
  const out: SafeOutputType[] = []
  for (const part of raw.split(',')) {
    const item = part.trim()
    if (!item)
      continue
    if (!VALID_SAFE_OUTPUTS.has(item as SafeOutputType))
      return err({ _tag: 'Configuration', message: `Unsupported allowed output: "${item}".` })
    if (!out.includes(item as SafeOutputType))
      out.push(item as SafeOutputType)
  }
  return out.length > 0
    ? ok(out)
    : err({ _tag: 'Configuration', message: 'allowed-outputs must include at least one SafeOutputType.' })
}

function parseToolsList(raw: string | undefined): Result<string[], TaskFailure> {
  if (!raw || raw.trim().length === 0)
    return ok([])
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'none')
    return ok([])
  const out: string[] = []
  for (const part of raw.split(',')) {
    const item = part.trim()
    if (!item)
      continue
    if (!isValidToolName(item))
      return err({ _tag: 'Configuration', message: `Invalid allowed tool name: "${item}".` })
    if (!out.includes(item)) {
      out.push(item)
      if (out.length > MAX_ALLOWED_TOOLS)
        return err({ _tag: 'Configuration', message: `allowed-tools supports at most ${MAX_ALLOWED_TOOLS} tools.` })
    }
  }
  return ok(out)
}

function parseToolFilesList(raw: string | undefined): string[] {
  if (!raw || raw.trim().length === 0)
    return []
  const out: string[] = []
  for (const part of raw.split(/[\n,]/)) {
    const trimmed = part.trim()
    if (trimmed.length > 0 && !out.includes(trimmed))
      out.push(trimmed)
  }
  return out
}

/**
 * Parses `tool-secrets` input (multiline KEY=VALUE lines or a JSON object) into a scoped secret map.
 * Never logs raw secret values in error messages.
 */
export function parseToolSecretsInput(raw: string | undefined): Result<Record<string, string>, TaskFailure> {
  if (!raw || raw.trim().length === 0)
    return ok({})

  const trimmed = raw.trim()
  const out: Record<string, string> = {}

  if (trimmed.startsWith('{')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    }
    catch {
      return err({ _tag: 'Configuration', message: 'tool-secrets JSON input is invalid.' })
    }
    if (!isPlainObject(parsed))
      return err({ _tag: 'Configuration', message: 'tool-secrets JSON input must be a flat object mapping secret names to strings.' })
    for (const [key, value] of Object.entries(parsed)) {
      if (!isValidToolSecretKey(key))
        return err({ _tag: 'Configuration', message: `Invalid tool-secrets key name: "${key}".` })
      if (isReservedPlatformSecretKey(key))
        return err({ _tag: 'Authorization', message: `Secret key "${key}" is reserved and cannot be set via tool-secrets.` })
      if (typeof value !== 'string')
        return err({ _tag: 'Configuration', message: `tool-secrets value for "${key}" must be a string.` })
      if (value.trim().length > 0)
        out[key] = value
    }
    return ok(out)
  }

  const lines = raw.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (line.length === 0 || line.startsWith('#'))
      continue
    const normalizedLine = line.startsWith('export ') ? line.slice('export '.length).trim() : line
    const eqIdx = normalizedLine.indexOf('=')
    if (eqIdx === -1)
      return err({ _tag: 'Configuration', message: `Invalid tool-secrets entry on line ${i + 1}: expected KEY=VALUE.` })
    const key = normalizedLine.slice(0, eqIdx).trim()
    if (!isValidToolSecretKey(key))
      return err({ _tag: 'Configuration', message: `Invalid tool-secrets key name on line ${i + 1}: "${key}".` })
    if (isReservedPlatformSecretKey(key))
      return err({ _tag: 'Authorization', message: `Secret key "${key}" is reserved and cannot be set via tool-secrets.` })
    let val = normalizedLine.slice(eqIdx + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2)
      || (val.startsWith('\'') && val.endsWith('\'') && val.length >= 2)
    ) {
      val = val.slice(1, -1)
    }
    if (val.length > 0)
      out[key] = val
  }

  return ok(out)
}

const SCRIPT_ENV_SECRET_KEY_PATTERN = /TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|AUTH/i
const SCRIPT_ENV_RESERVED_RUNTIME_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TMP',
  'TEMP',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
])

const SCRIPT_ENV_RESERVED_PREFIXES = [
  'INPUT_',
  'ACTIONS_',
  'LD_',
  'DYLD_',
  'GH_',
  'GIT_',
  'NODE_',
  'OPENSSL_',
  'PYTHON',
] as const

function validateScriptEnvKey(key: string): Result<string, TaskFailure> {
  if (!isValidToolSecretKey(key))
    return err({ _tag: 'Configuration', message: `Invalid script-env key name: "${key}".` })
  const upper = key.toUpperCase()
  if (
    isReservedPlatformSecretKey(key)
    || SCRIPT_ENV_RESERVED_RUNTIME_KEYS.has(upper)
    || SCRIPT_ENV_RESERVED_PREFIXES.some(prefix => upper.startsWith(prefix))
  ) {
    return err({ _tag: 'Authorization', message: `Environment key "${key}" is reserved and cannot be set via script-env.` })
  }
  if (SCRIPT_ENV_SECRET_KEY_PATTERN.test(key))
    return err({ _tag: 'Authorization', message: `Secret-like key "${key}" must be passed via tool-secrets, not script-env.` })
  return ok(key)
}

export function parseScriptEnvInput(raw: string | undefined): Result<Record<string, string>, TaskFailure> {
  if (!raw || raw.trim().length === 0)
    return ok({})

  const trimmed = raw.trim()
  const out: Record<string, string> = {}

  if (trimmed.startsWith('{')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    }
    catch {
      return err({ _tag: 'Configuration', message: 'script-env JSON input is invalid.' })
    }
    if (!isPlainObject(parsed))
      return err({ _tag: 'Configuration', message: 'script-env JSON input must be a flat object mapping variable names to strings.' })
    for (const [key, value] of Object.entries(parsed)) {
      const checked = validateScriptEnvKey(key)
      if (checked._tag === 'Err')
        return checked
      if (typeof value !== 'string')
        return err({ _tag: 'Configuration', message: `script-env value for "${key}" must be a string.` })
      if (value.trim().length > 0)
        out[key] = value
    }
    return ok(out)
  }

  const lines = raw.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (line.length === 0 || line.startsWith('#'))
      continue
    const normalizedLine = line.startsWith('export ') ? line.slice('export '.length).trim() : line
    const eqIdx = normalizedLine.indexOf('=')
    if (eqIdx === -1)
      return err({ _tag: 'Configuration', message: `Invalid script-env entry on line ${i + 1}: expected KEY=VALUE.` })
    const key = normalizedLine.slice(0, eqIdx).trim()
    const checked = validateScriptEnvKey(key)
    if (checked._tag === 'Err')
      return checked
    let val = normalizedLine.slice(eqIdx + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2)
      || (val.startsWith('\'') && val.endsWith('\'') && val.length >= 2)
    ) {
      val = val.slice(1, -1)
    }
    if (val.length > 0)
      out[key] = val
  }

  return ok(out)
}

async function resolveTrustedModuleRef(
  workspaceDir: string | undefined,
  baseRef: string | undefined,
  defaultBranch: string | undefined,
): Promise<string | undefined> {
  const trimmedBase = baseRef?.trim()
  if (trimmedBase) {
    if (!workspaceDir)
      return trimmedBase
    const resolved = await resolveGitBaseRefCommit(workspaceDir, trimmedBase)
    return resolved._tag === 'Ok' ? resolved.value : trimmedBase
  }
  const trimmedDefault = defaultBranch?.trim()
  if (!trimmedDefault || !workspaceDir)
    return undefined
  const inGitRepo = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: workspaceDir,
    maxBuffer: 16 * 1024,
  }).then(res => res.stdout.trim() === 'true', () => false)
  if (!inGitRepo)
    return undefined
  const resolved = await resolveGitBaseRefCommit(workspaceDir, trimmedDefault)
  return resolved._tag === 'Ok' ? resolved.value : trimmedDefault
}

export async function runActionFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<RunActionOptions> = {},
): Promise<Result<ActionRunResult, TaskFailure>> {
  const project = overrides.workspaceDir ?? env.GITHUB_WORKSPACE ?? process.cwd()
  return withMachinePrograms(project, () => runActionWithEnv(machineEnv(env, project), overrides))
}

async function runActionWithEnv(
  env: NodeJS.ProcessEnv,
  overrides: Partial<RunActionOptions>,
): Promise<Result<ActionRunResult, TaskFailure>> {
  const log = overrides.onLog ?? ((line: string) => {
    process.stdout.write(`${line}\n`)
  })
  const summaryPath = overrides.summaryPath ?? (env.GITHUB_STEP_SUMMARY?.trim() || undefined)
  const refresh = env.INPUT_REFRESH_REVIEW_LABEL?.trim().toLowerCase()
  if (refresh && refresh !== 'false') {
    if (refresh !== 'true')
      return err({ _tag: 'Configuration', message: 'Set refresh-review-label to true or false.' })
    const result = await refreshReviewLabel(env, overrides, log)
    if (result._tag === 'Ok') {
      log(`[pulld] system: ${result.value.message}`)
      await writeSummaryIfConfigured(summaryPath, result.value)
    }
    return result
  }
  const relayUrl = overrides.relayUrl?.trim() || env.INPUT_RELAY_URL?.trim() || env.PULLD_RELAY_URL?.trim() || ''
  if (!relayUrl) {
    const neutral: ActionRunResult = {
      jobId: 'unconfigured',
      status: 'neutral',
      neutralReason: 'relay_unconfigured',
      message: 'Pulldemon relay URL is not configured (set relay-url input or PULLD_RELAY_URL). Exiting neutrally.',
      verifyRounds: [],
      proposals: [],
      published: [],
      shouldFail: false,
    }
    log(`[pulld] system: ${neutral.message}`)
    await writeSummaryIfConfigured(summaryPath, neutral)
    return ok(neutral)
  }

  const repository = overrides.repository ?? env.INPUT_REPOSITORY ?? env.GITHUB_REPOSITORY ?? ''
  if (!repository.trim())
    return err({ _tag: 'Configuration', message: 'GITHUB_REPOSITORY is required.' })

  const eventPayload = overrides.eventPayload ?? await readEventPayload(env.GITHUB_EVENT_PATH)
  const eventMeta = extractEventMetadata(eventPayload, repository)
  const eventName = overrides.eventName ?? (env.GITHUB_EVENT_NAME?.trim() || undefined)
  const headSha = overrides.headSha ?? (env.INPUT_HEAD_SHA?.trim() || env.PULLD_HEAD_SHA?.trim() || eventMeta.headSha || env.GITHUB_SHA?.trim() || '')
  if (!headSha.trim())
    return err({ _tag: 'Configuration', message: 'GITHUB_SHA is required.' })

  const explicitBaseRefInput = overrides.baseRef?.trim() || env.INPUT_BASE_REF?.trim() || undefined
  const githubBranchBaseRef = env.PULLD_BASE_REF?.trim() || env.GITHUB_BASE_REF?.trim() || eventMeta.baseRef
  const baseRef = explicitBaseRefInput || githubBranchBaseRef
  const baseRefIsLiteralBranch = overrides.baseRefIsLiteralBranch !== undefined
    ? overrides.baseRefIsLiteralBranch
    : explicitBaseRefInput !== undefined
      ? false
      : githubBranchBaseRef !== undefined
        ? true
        : undefined
  const workspaceDir = overrides.workspaceDir ?? env.GITHUB_WORKSPACE ?? process.cwd()
  const trustedPromptRef = await resolveTrustedModuleRef(workspaceDir, baseRef, eventMeta.defaultBranch)

  let prompt = overrides.prompt ?? env.INPUT_PROMPT ?? ''
  const promptFile = overrides.promptFile ?? (env.INPUT_PROMPT_FILE?.trim() || undefined)
  if (!prompt.trim() && promptFile) {
    const pinnedPrompt = await readRepoFilePinnedToBaseRef(workspaceDir, promptFile, trustedPromptRef, {
      label: 'prompt-file',
    })
    if (pinnedPrompt._tag === 'Err')
      return pinnedPrompt
    prompt = pinnedPrompt.value.content
  }
  const automationScript = overrides.automationScript ?? (env.INPUT_AUTOMATION_SCRIPT?.trim() || undefined)
  const routine = overrides.routine ?? (env.INPUT_ROUTINE?.trim() || undefined)
  const normalizedEventName = eventName?.toLowerCase()
  if (!prompt.trim() && !automationScript && !routine && (!normalizedEventName || !ZERO_TOUCH_EVENTS.has(normalizedEventName)))
    return err({ _tag: 'Configuration', message: 'prompt or prompt-file is required.' })

  const explicitAgentInput = env.INPUT_AGENT?.trim()
  const rawAgent = overrides.agent ?? (explicitAgentInput || undefined)
  if (rawAgent !== undefined && !VALID_BACKENDS.has(rawAgent as AgentBackend))
    return err({ _tag: 'Configuration', message: `Unsupported agent backend: "${rawAgent}".` })

  const rawTrustTier = overrides.trustTier ?? (env.INPUT_TRUST_TIER?.trim() || 'trusted')
  if (!VALID_TRUST_TIERS.has(rawTrustTier as TrustTier))
    return err({ _tag: 'Configuration', message: `trust-tier must be trusted or untrusted, got "${rawTrustTier}".` })
  // Fork PRs are always clamped to untrusted regardless of workflow input.
  const trustTier: TrustTier = eventMeta.requiresUntrustedTier ? 'untrusted' : (rawTrustTier as TrustTier)

  let explicitAllowedOutputs: SafeOutputType[] | undefined
  if (overrides.allowedOutputs) {
    explicitAllowedOutputs = [...overrides.allowedOutputs]
  }
  else if (env.INPUT_ALLOWED_OUTPUTS?.trim()) {
    const parsedOutputs = parseOutputsList(env.INPUT_ALLOWED_OUTPUTS)
    if (parsedOutputs._tag === 'Err')
      return parsedOutputs
    explicitAllowedOutputs = parsedOutputs.value
  }

  let explicitAllowedTools: string[] | undefined
  if (overrides.allowedTools) {
    explicitAllowedTools = clampAllowedToolsForTrustTier(overrides.allowedTools, trustTier)
  }
  else if (env.INPUT_ALLOWED_TOOLS?.trim()) {
    const parsedTools = parseToolsList(env.INPUT_ALLOWED_TOOLS)
    if (parsedTools._tag === 'Err')
      return parsedTools
    explicitAllowedTools = clampAllowedToolsForTrustTier(parsedTools.value, trustTier)
  }

  const explicitToolFiles = overrides.toolFiles
    ? [...overrides.toolFiles]
    : parseToolFilesList(env.INPUT_TOOLS)

  let parsedToolSecrets: Readonly<Record<string, string>> | undefined = overrides.toolSecrets
  if (parsedToolSecrets === undefined && env.INPUT_TOOL_SECRETS?.trim()) {
    const parsed = parseToolSecretsInput(env.INPUT_TOOL_SECRETS)
    if (parsed._tag === 'Err')
      return parsed
    if (Object.keys(parsed.value).length > 0)
      parsedToolSecrets = parsed.value
  }

  let parsedScriptEnv: Readonly<Record<string, string>> | undefined = overrides.scriptEnv
  if (parsedScriptEnv === undefined && env.INPUT_SCRIPT_ENV?.trim()) {
    const parsed = parseScriptEnvInput(env.INPUT_SCRIPT_ENV)
    if (parsed._tag === 'Err')
      return parsed
    if (Object.keys(parsed.value).length > 0)
      parsedScriptEnv = parsed.value
  }

  const parseOptionalInt = (raw: string | undefined): number | undefined => {
    if (!raw || raw.trim().length === 0)
      return undefined
    const n = Number(raw)
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined
  }

  let identity = overrides.identity
  let appAuth = overrides.appAuth
  const appId = parseOptionalInt(env.INPUT_APP_ID)
  const statusReviewAppId = overrides.statusReviewAppId ?? parseOptionalInt(env.PULLD_REVIEW_APP_ID)
  const appPrivateKey = env.INPUT_APP_PRIVATE_KEY?.trim()
  if (!identity && (env.INPUT_BOT_NAME || env.INPUT_BOT_EMAIL || env.INPUT_DISCLOSURE || appId)) {
    identity = {
      ...(env.INPUT_BOT_NAME?.trim() ? { actorLogin: env.INPUT_BOT_NAME.trim(), gitName: env.INPUT_BOT_NAME.trim() } : {}),
      ...(env.INPUT_BOT_EMAIL?.trim() ? { gitEmail: env.INPUT_BOT_EMAIL.trim() } : {}),
      ...(env.INPUT_DISCLOSURE?.trim() ? { disclosure: env.INPUT_DISCLOSURE.trim() } : {}),
      ...(appId ? { appId } : {}),
      ...(appPrivateKey ? { privateKey: appPrivateKey } : {}),
    }
  }
  const githubApiUrl = overrides.githubApiUrl ?? (env.GITHUB_API_URL?.trim() || undefined)
  const githubServerUrl = overrides.githubServerUrl ?? (env.GITHUB_SERVER_URL?.trim() || undefined)
  if (!appAuth && appId && appPrivateKey) {
    appAuth = createGitHubAppAuth({
      appId,
      privateKey: appPrivateKey,
      ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
      ...(githubApiUrl ? { apiUrl: githubApiUrl } : {}),
    })
  }

  const skipSnapshot = overrides.skipSnapshot ?? (env.INPUT_SKIP_SNAPSHOT === 'true')
  const verifyCommand = overrides.verifyCommand ?? (env.INPUT_VERIFY?.trim() || undefined)
  const requireVerify = overrides.requireVerify ?? (env.INPUT_REQUIRE_VERIFY?.trim().toLowerCase() === 'true')
  const lazyVerifyDeps = overrides.lazyVerifyDeps ?? (env.INPUT_LAZY_VERIFY_DEPS?.trim().toLowerCase() === 'true')
  const requireBwrap = overrides.requireBwrap ?? (
    env.INPUT_REQUIRE_BWRAP !== undefined && env.INPUT_REQUIRE_BWRAP.trim().length > 0
      ? env.INPUT_REQUIRE_BWRAP.trim().toLowerCase() === 'true'
      : env.GITHUB_ACTIONS === 'true'
  )
  const maxVerifyRounds = overrides.maxVerifyRounds ?? parseOptionalInt(env.INPUT_MAX_VERIFY_ROUNDS) ?? 2
  const waitForDaemonSec = overrides.waitForDaemonSec ?? parseOptionalInt(env.INPUT_WAIT_FOR_DAEMON_SEC ?? env.INPUT_WAIT_FOR_DAEMON) ?? 30
  const queueWaitSec = overrides.queueWaitSec ?? parseOptionalInt(env.INPUT_QUEUE_WAIT_SEC)
  const timeoutSec = overrides.timeoutSec ?? parseOptionalInt(env.INPUT_TIMEOUT_SEC) ?? 900
  const dryRun = overrides.dryRun ?? (env.INPUT_DRY_RUN === 'true')
  const inlineFollowUps = overrides.inlineFollowUps ?? (env.INPUT_INLINE_FOLLOW_UPS === 'true' ? true : undefined)
  const rawAllowPush = env.INPUT_ALLOW_PUSH_TO_PR_BRANCH?.trim().toLowerCase()
  const allowPushToPrBranch = overrides.allowPushToPrBranch ?? (
    rawAllowPush === 'true'
      ? true
      : rawAllowPush === 'false'
        ? false
        : undefined
  )
  const autoRepair = overrides.autoRepair ?? (env.INPUT_AUTO_REPAIR === 'true' ? true : undefined)
  const postWorkingComment = overrides.postWorkingComment ?? (env.INPUT_POST_WORKING_COMMENT !== 'false')
  const model = overrides.model ?? (env.INPUT_MODEL?.trim() || undefined)
  let modelTier = overrides.modelTier
  const rawModelTier = env.INPUT_MODEL_TIER?.trim().toLowerCase()
  if (modelTier === undefined && rawModelTier) {
    if (!VALID_MODEL_TIERS.has(rawModelTier as ModelTier))
      return err({ _tag: 'Configuration', message: `Unsupported model-tier: "${rawModelTier}". Expected flagship, standard, or fast.` })
    modelTier = rawModelTier as ModelTier
  }
  const pool = overrides.pool !== undefined ? overrides.pool : (env.INPUT_POOL?.trim() || undefined)
  if (pool !== undefined && pool.trim().length > 0 && !POOL_NAME_PATTERN.test(pool.trim()))
    return err({ _tag: 'Configuration', message: 'Invalid pool name. Use 1 to 64 letters, digits, dots, underscores, or hyphens.' })
  let maxToolCalls = overrides.maxToolCalls
  const rawMaxToolCalls = env.INPUT_MAX_TOOL_CALLS?.trim()
  if (maxToolCalls === undefined && rawMaxToolCalls) {
    if (!/^\d+$/.test(rawMaxToolCalls))
      return err({ _tag: 'Configuration', message: 'max-tool-calls must be an integer between 1 and 100.' })
    const parsedMaxToolCalls = Number(rawMaxToolCalls)
    if (!Number.isSafeInteger(parsedMaxToolCalls) || parsedMaxToolCalls < 1 || parsedMaxToolCalls > 100)
      return err({ _tag: 'Configuration', message: 'max-tool-calls must be an integer between 1 and 100.' })
    maxToolCalls = parsedMaxToolCalls
  }
  const oidcAudience = overrides.oidcAudience ?? (env.INPUT_OIDC_AUDIENCE?.trim() || undefined)
  const relayToken = overrides.relayToken ?? (env.PULLD_CLIENT_TOKEN?.trim() || undefined)
  const githubToken = overrides.githubToken ?? (env.INPUT_GITHUB_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || undefined)
  const parseOptionalPositiveInt = (raw: string | undefined, label: string): Result<number | undefined, TaskFailure> => {
    if (!raw || raw.trim().length === 0)
      return ok(undefined)
    const trimmed = raw.trim()
    if (!/^\d+$/.test(trimmed))
      return err({ _tag: 'Configuration', message: `${label} must be a positive integer.` })
    const n = Number(trimmed)
    if (!Number.isSafeInteger(n) || n <= 0)
      return err({ _tag: 'Configuration', message: `${label} must be a positive integer.` })
    return ok(n)
  }

  const inputPrNumberRes = parseOptionalPositiveInt(env.INPUT_PR_NUMBER, 'pr-number')
  if (inputPrNumberRes._tag === 'Err')
    return inputPrNumberRes
  const inputIssueNumberRes = parseOptionalPositiveInt(env.INPUT_ISSUE_NUMBER, 'issue-number')
  if (inputIssueNumberRes._tag === 'Err')
    return inputIssueNumberRes

  const prNumber = overrides.prNumber ?? inputPrNumberRes.value ?? eventMeta.prNumber
  const issueNumber = overrides.issueNumber ?? inputIssueNumberRes.value ?? eventMeta.issueNumber
  const serverUrl = env.GITHUB_SERVER_URL?.trim().replace(/\/+$/, '')
  const runId = env.GITHUB_RUN_ID?.trim()
  const runUrl = overrides.runUrl ?? (serverUrl && repository.trim() && runId ? `${serverUrl}/${repository.trim()}/actions/runs/${runId}` : undefined)
  const aiPolicyUrl = overrides.aiPolicyUrl ?? (env.INPUT_AI_POLICY_URL?.trim() || env.PULLD_AI_POLICY_URL?.trim() || undefined)
  const licenseKey = overrides.licenseKey ?? (env.INPUT_LICENSE_KEY?.trim() || env.PULLD_LICENSE_KEY?.trim() || undefined)
  const licensePublicKeyPem = overrides.licensePublicKeyPem ?? (env.PULLD_LICENSE_PUBLIC_KEY?.trim() || undefined)
  const encryptionPublicKey = overrides.encryptionPublicKey?.trim() || env.INPUT_ENCRYPTION_PUBLIC_KEY?.trim() || env.PULLD_PUBLIC_KEY?.trim() || undefined

  let priority = overrides.priority
  const rawPriority = env.INPUT_PRIORITY?.trim()
  if (priority === undefined && rawPriority) {
    if (!/^[+-]?\d+$/.test(rawPriority))
      return err({ _tag: 'Configuration', message: 'priority must be an integer between -1000 and 1000.' })
    const parsedPriority = Number(rawPriority)
    if (!Number.isSafeInteger(parsedPriority) || parsedPriority < -1000 || parsedPriority > 1000)
      return err({ _tag: 'Configuration', message: 'priority must be an integer between -1000 and 1000.' })
    priority = parsedPriority === 0 ? 0 : parsedPriority
  }

  const rawStateKey = overrides.stateKey !== undefined ? overrides.stateKey : env.INPUT_STATE_KEY
  const normalizedStateKey = rawStateKey ? normalizeStateKey(rawStateKey) : ''
  const stateKey = normalizedStateKey && normalizedStateKey !== 'none' ? normalizedStateKey : undefined
  if (stateKey !== undefined && !isValidStateKey(stateKey))
    return err({ _tag: 'Configuration', message: `Invalid state-key: "${rawStateKey ?? ''}".` })

  let metadata = overrides.metadata
  const rawMetadataJson = env.INPUT_METADATA_JSON?.trim()
  if (metadata === undefined && rawMetadataJson) {
    let parsedMetadata: unknown
    try {
      parsedMetadata = JSON.parse(rawMetadataJson)
    }
    catch {
      return err({ _tag: 'Configuration', message: 'metadata-json must be valid JSON.' })
    }
    if (!isPlainObject(parsedMetadata) || !isJsonValue(parsedMetadata))
      return err({ _tag: 'Configuration', message: 'metadata-json must be a JSON object.' })
    metadata = parsedMetadata as JsonObject
  }

  let explicitTrigger: JobTrigger | undefined
  if (overrides.trigger !== undefined) {
    explicitTrigger = overrides.trigger
  }
  else {
    const rawTrigger = env.INPUT_TRIGGER?.trim()
    if (rawTrigger) {
      if (!VALID_TRIGGERS.has(rawTrigger as JobTrigger))
        return err({ _tag: 'Configuration', message: `Unsupported trigger: "${rawTrigger}".` })
      explicitTrigger = rawTrigger as JobTrigger
    }
  }

  let fileContextJson: JsonObject | undefined
  const rawContextFile = env.INPUT_CONTEXT_FILE?.trim()
  if (rawContextFile) {
    const fileRes = await readFile(resolve(workspaceDir, rawContextFile), 'utf8').then(ok, () => err<TaskFailure>({
      _tag: 'Configuration',
      message: `Cannot read context-file: ${rawContextFile}.`,
    }))
    if (fileRes._tag === 'Err')
      return fileRes
    let parsedContext: unknown
    try {
      parsedContext = JSON.parse(fileRes.value)
    }
    catch {
      return err({ _tag: 'Configuration', message: 'context-file must contain valid JSON.' })
    }
    if (!isPlainObject(parsedContext) || !isJsonValue(parsedContext))
      return err({ _tag: 'Configuration', message: 'context-file must contain a JSON object.' })
    fileContextJson = parsedContext as JsonObject
  }

  const smokeOutput = env.INPUT_SMOKE_OUTPUT?.trim()

  const payloadBaseShaForDiff = typeof githubObject(githubObject(eventPayload?.pull_request)?.base)?.sha === 'string'
    ? (githubObject(githubObject(eventPayload?.pull_request)?.base)!.sha as string).trim()
    : undefined
  const prDiffContext = !skipSnapshot && prNumber !== undefined
    ? await buildPullRequestDiffContext(workspaceDir, baseRef, {
        ...(payloadBaseShaForDiff ? { baseSha: payloadBaseShaForDiff } : {}),
        headSha,
      })
    : {}
  const eventContextJson: JsonObject = {
    ...(eventName ? { eventName } : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(issueNumber !== undefined ? { issueNumber } : {}),
    ...(eventMeta.prTitle ? { prTitle: eventMeta.prTitle } : {}),
    ...(eventMeta.prBody ? { prBody: eventMeta.prBody } : {}),
    ...(eventMeta.issueTitle ? { issueTitle: eventMeta.issueTitle } : {}),
    ...(eventMeta.issueBody ? { issueBody: eventMeta.issueBody } : {}),
    ...(eventMeta.commentBody ? { commentBody: eventMeta.commentBody } : {}),
    ...(prDiffContext.diffStat ? { diffStat: prDiffContext.diffStat } : {}),
    ...(prDiffContext.diff ? { diff: prDiffContext.diff } : {}),
    ...(fileContextJson ?? {}),
    ...(smokeOutput ? { smokeOutput: smokeOutput.slice(0, MAX_VERIFY_OUTPUT_CHARS) } : {}),
  }
  const mergedContextJson = overrides.contextJson
    ?? (Object.keys(eventContextJson).length > 0 ? eventContextJson : undefined)

  const generated = !overrides.contextJson && !Object.hasOwn(fileContextJson ?? {}, 'diff') ? prDiffContext : undefined
  return runActionWithContext({
    reportReview: Boolean(env.GITHUB_OUTPUT),
    ...overrides,
    relayUrl,
    ...(pool !== undefined ? { pool } : {}),
    repository,
    headSha,
    prompt,
    ...(explicitTrigger !== undefined ? { trigger: explicitTrigger } : {}),
    trustTier,
    ...(rawAgent !== undefined ? { agent: rawAgent as AgentBackend } : {}),
    ...(explicitAllowedOutputs !== undefined ? { allowedOutputs: explicitAllowedOutputs } : {}),
    ...(explicitAllowedTools !== undefined ? { allowedTools: explicitAllowedTools } : {}),
    ...(explicitToolFiles.length > 0 ? { toolFiles: explicitToolFiles } : {}),
    ...(parsedToolSecrets !== undefined ? { toolSecrets: parsedToolSecrets } : {}),
    ...(parsedScriptEnv !== undefined ? { scriptEnv: parsedScriptEnv } : {}),
    workspaceDir,
    skipSnapshot,
    maxVerifyRounds,
    waitForDaemonSec,
    ...(queueWaitSec !== undefined ? { queueWaitSec } : {}),
    timeoutSec,
    dryRun,
    postWorkingComment,
    ...(inlineFollowUps !== undefined ? { inlineFollowUps } : {}),
    ...(allowPushToPrBranch !== undefined ? { allowPushToPrBranch } : {}),
    ...(requireVerify ? { requireVerify: true } : {}),
    ...(autoRepair !== undefined ? { autoRepair } : {}),
    ...(eventName ? { eventName } : {}),
    ...(eventPayload ? { eventPayload } : {}),
    ...(runUrl ? { runUrl } : {}),
    ...(Number(env.GITHUB_RUN_ATTEMPT) > 1 ? { isRestarted: true } : {}),
    ...(aiPolicyUrl ? { aiPolicyUrl } : {}),
    ...(licenseKey ? { licenseKey } : {}),
    ...(licensePublicKeyPem ? { licensePublicKeyPem } : {}),
    ...(encryptionPublicKey ? { encryptionPublicKey } : {}),
    ...(automationScript ? { automationScript } : {}),
    ...(routine ? { routine } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(baseRefIsLiteralBranch !== undefined ? { baseRefIsLiteralBranch } : {}),
    ...(model ? { model } : {}),
    ...(modelTier ? { modelTier } : {}),
    ...(maxToolCalls !== undefined ? { maxToolCalls } : {}),
    ...(verifyCommand ? { verifyCommand } : {}),
    ...(lazyVerifyDeps ? { lazyVerifyDeps: true } : {}),
    ...(requireBwrap ? { requireBwrap: true } : {}),
    ...(oidcAudience ? { oidcAudience } : {}),
    ...(relayToken ? { relayToken } : {}),
    ...(env.ACTIONS_ID_TOKEN_REQUEST_URL ? { oidcRequestUrl: env.ACTIONS_ID_TOKEN_REQUEST_URL } : {}),
    ...(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ? { oidcRequestToken: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN } : {}),
    ...(githubToken ? { githubToken } : {}),
    ...(appPrivateKey ? { appPrivateKey } : {}),
    ...(githubApiUrl ? { githubApiUrl } : {}),
    ...(githubServerUrl ? { githubServerUrl } : {}),
    ...(appAuth ? { appAuth } : {}),
    ...(identity ? { identity } : {}),
    ...(statusReviewAppId ? { statusReviewAppId } : {}),
    ...(summaryPath ? { summaryPath } : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(issueNumber !== undefined ? { issueNumber } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(stateKey !== undefined ? { stateKey } : {}),
    ...(mergedContextJson ? { contextJson: mergedContextJson } : {}),
    ...(metadata ? { metadata } : {}),
  }, generated)
}
