import type { ModelTier } from './model-tier.ts'
import type {
  ArchitectureStatus,
  BreakGlassTrigger,
  JsonObject,
  JsonValue,
  Result,
  ReviewClassification,
  ReviewFindingSeverity,
  ReviewValueSignals,
  RiskLevel,
  ScopeFit,
  TaskFailure,
  Usage,
  VisionFit,
  WorthTier,
} from './types.ts'
import { MODEL_TIERS } from './model-tier.ts'
import { err, isJsonValue, isPlainObject, ok } from './types.ts'

export type { ArchitectureStatus, BreakGlassTrigger, ModelTier, ReviewClassification, ReviewFindingSeverity, ReviewValueSignals, RiskLevel }
export type ReviewWorthTier = WorthTier
export type ReviewVisionFit = VisionFit
export type ReviewScopeFit = ScopeFit

export const PROTOCOL_VERSION = 1 as const
export const RELAY_CAPABILITY_ROUND_READY = 'round_ready' as const
export const DAEMON_SUPERSEDED_CLOSE_CODE = 4009
export const MAX_SNAPSHOT_BYTES = 25 * 1024 * 1024
export const SNAPSHOT_TTL_MS = 15 * 60 * 1000
export const MAX_PROMPT_CHARS = 200_000
export const MAX_VERIFY_OUTPUT_CHARS = 32_000
export const MAX_ALLOWED_TOOLS = 32
export const MAX_TOOL_OUTPUT_CHARS = 16_384
export const MAX_TOOL_ERROR_CHARS = 2_000
export const MAX_TOOL_CALL_ID_CHARS = 128
export const MAX_TOOL_ARGS_BYTES = 16_384
export const MAX_TOOL_DESCRIPTION_CHARS = 512
export const MAX_TOOL_ARG_DESCRIPTION_CHARS = 256
export const MAX_TOOL_ARGS_PER_DESCRIPTOR = 32
export const MAX_TOOL_ARG_ENUM_VALUES = 32
export const MAX_TOOL_TIMEOUT_MS = 120_000
export const TOOL_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/
export const TOOL_ARG_NAME_PATTERN = /^[a-z0-9][\w-]{0,63}$/i
export const TOOL_CALL_ID_PATTERN = /^[\w.:-]{1,128}$/

export type TrustTier = 'untrusted' | 'trusted'
export type ExecutionLane = 'review' | 'patch'
export type HarnessIssueCategory = 'missing_file' | 'tool_failure' | 'credential' | 'sandbox' | 'config' | 'other'
export type SafeOutputType = 'comment' | 'post_review' | 'reply_review_comment' | 'set_labels' | 'propose_patch' | 'create_issue' | 'upsert_issue' | 'enable_auto_merge' | 'triage_issue' | 'update_pr' | 'report_harness_issue'
export type JobTrigger = 'pr_review' | 'issue_comment' | 'review_comment' | 'issue_opened' | 'ci_failure' | 'repair' | 'schedule' | 'post_release' | 'manual'
export type AgentBackend = 'auto' | 'claude' | 'codex' | 'agy' | 'opencode' | 'http'
export type ConcreteAgentBackend = Exclude<AgentBackend, 'auto'>
export type JobTerminalStatus = 'succeeded' | 'failed' | 'cancelled'
export type JobState = 'queued' | 'running' | JobTerminalStatus

export const VALID_TRUST_TIERS = new Set<TrustTier>(['untrusted', 'trusted'])
export const VALID_EXECUTION_LANES = new Set<ExecutionLane>(['review', 'patch'])
const PATCH_LANE_TRIGGERS = new Set<JobTrigger>([
  'schedule',
  'manual',
  'post_release',
  'ci_failure',
  'repair',
])
export const VALID_HARNESS_ISSUE_CATEGORIES = new Set<HarnessIssueCategory>(['missing_file', 'tool_failure', 'credential', 'sandbox', 'config', 'other'])
export const VALID_SAFE_OUTPUTS = new Set<SafeOutputType>(['comment', 'post_review', 'reply_review_comment', 'set_labels', 'propose_patch', 'create_issue', 'upsert_issue', 'enable_auto_merge', 'triage_issue', 'update_pr', 'report_harness_issue'])
export const VALID_TRIGGERS = new Set<JobTrigger>(['pr_review', 'issue_comment', 'review_comment', 'issue_opened', 'ci_failure', 'repair', 'schedule', 'post_release', 'manual'])
export const VALID_BACKENDS = new Set<AgentBackend>(['auto', 'claude', 'codex', 'agy', 'opencode', 'http'])
export const VALID_CONCRETE_BACKENDS = new Set<ConcreteAgentBackend>(['claude', 'codex', 'agy', 'opencode', 'http'])
export const VALID_MODEL_TIERS = new Set<ModelTier>(MODEL_TIERS)
export const VALID_FINDING_SEVERITIES = new Set<ReviewFindingSeverity>(['critical', 'high', 'medium', 'low'])
export const VALID_VISION_FITS = new Set<ReviewVisionFit>(['Aligned', 'Reconsider', 'Misaligned'])
export const VALID_SCOPE_FITS = new Set<ReviewScopeFit>(['Focused', 'BatchedFollowUp', 'ScopeCreep', 'WrongPremise'])
export const VALID_RISK_LEVELS = new Set<RiskLevel>(['low', 'medium', 'high'])
export const VALID_ARCHITECTURE_STATUSES = new Set<ArchitectureStatus>(['preserved', 'concern', 'violated'])
export const VALID_BREAK_GLASS_TRIGGERS = new Set<BreakGlassTrigger>(['revert', 'incident_label'])
export const VALID_JOB_STATES = new Set<JobState>(['queued', 'running', 'succeeded', 'failed', 'cancelled'])

export const UNTRUSTED_ALLOWED_OUTPUTS: readonly SafeOutputType[] = ['comment', 'post_review', 'reply_review_comment', 'triage_issue', 'report_harness_issue']
export const STATE_KEY_PATTERN = /^[a-z0-9][\w.:-]{0,63}$/i
export const MAX_GIT_BRANCH_REF_CHARS = 200

export function isValidGitBranchRef(value: string): boolean {
  if (value.length === 0 || value.length > MAX_GIT_BRANCH_REF_CHARS)
    return false
  if (value === '@' || value.startsWith('-') || value.startsWith('/') || value.endsWith('/') || value.endsWith('.') || value.endsWith('.lock'))
    return false
  if (value.includes('..') || value.includes('@{') || value.includes('//'))
    return false
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007F~^:?*[\\]/.test(value))
    return false
  const segments = value.split('/')
  if (segments.some(segment => segment.length === 0 || segment.startsWith('.') || segment.endsWith('.') || segment.endsWith('.lock')))
    return false
  return true
}

export function normalizeStateKey(value: string): string {
  return value.trim().toLowerCase()
}

export function isValidStateKey(value: string): boolean {
  return STATE_KEY_PATTERN.test(value)
}

export function isValidToolName(value: string): boolean {
  return TOOL_NAME_PATTERN.test(value)
}

export type ToolArgType = 'string' | 'int' | 'boolean' | 'enum'

export interface ToolArgSpec {
  readonly type: ToolArgType
  readonly required?: boolean
  readonly default?: string | number | boolean
  readonly values?: readonly string[]
  readonly min?: number
  readonly max?: number
  readonly description?: string
}

export interface ToolDescriptor {
  readonly name: string
  readonly description: string
  readonly args?: Readonly<Record<string, ToolArgSpec>>
  readonly timeoutMs?: number
}

export interface JobRepoContext {
  owner: string
  name: string
  headSha: string
  baseRef?: string
  prNumber?: number
  issueNumber?: number
}

export interface JobLimits {
  timeoutSec: number
  maxTurns?: number
  maxVerifyRounds?: number
  maxToolCalls?: number
}

export interface JobSpec {
  id: string
  repo: JobRepoContext
  trigger: JobTrigger
  trustTier: TrustTier
  prompt: string
  snapshotUrl?: string
  backend: AgentBackend
  model?: string
  modelTier?: ModelTier
  allowedOutputs: SafeOutputType[]
  /** Optional allowlisted brokered read-only tool names (always clamped to [] for untrusted jobs). */
  allowedTools?: string[]
  /** Optional declarative descriptors for allowlisted brokered tools (always clamped to [] for untrusted jobs). */
  toolDescriptors?: ToolDescriptor[]
  limits: JobLimits
  /** Optional scheduling priority (higher claimed first; default 0). */
  priority?: number
  idempotencyKey?: string
  metadata?: JsonObject
  /**
   * Set by a publisher that reads the mark of a partial review. An older one calls an open problem fixed when a review
   * leaves it out, so without this nobody sends one. It is not in `metadata`, because a person can set that for an older Action.
   */
  readsPartialReview?: true
  /**
   * An earlier review left problems open, so the daemon asks the agent about each of them. The question is not in
   * `prompt`: a daemon that does not know the answers (`priorChecks`) refuses a review that holds them.
   */
  hasEarlierProblems?: true
  /** People called some remarks intentional on earlier pull requests. The daemon asks about them, for the same reason. */
  hasMemories?: true
}

export interface ReviewCommentItem {
  path: string
  line: number
  side?: 'LEFT' | 'RIGHT'
  body: string
}

/** What the reviewer saw when it looked for one earlier problem in the newest commit. */
export interface PriorCheck {
  /** The id of the problem, or its first characters. */
  id: string
  answer: 'gone' | 'still there' | 'cannot tell'
  line?: number
  /** The new finding that says the same in other words, when the reviewer saw both. */
  sameAs?: string
}

/** What a person means with a reply to one of our findings. Missing means that nobody knows, and then nothing closes. */
export type ReplyDecision = typeof REPLY_DECISIONS[number]
const REPLY_DECISIONS = ['on purpose', 'not a problem', 'not now', 'open again', 'claims fixed', 'question', 'keep'] as const

/** What the agent saw in the newest code when a person said that it is fixed. `quote` is the exact line that proves it. */
export type ReplyCheck = Pick<PriorCheck, 'answer' | 'line'> & Pick<ReviewFindingProposal, 'path' | 'quote'>

/** The same question about a thread that another reviewer or a person opened. */
export interface ThreadCheck {
  id: string
  answer: PriorCheck['answer'] | 'not a problem'
  /** The problem in one short sentence. */
  problem?: string
  line?: number
}

export interface ReviewFindingProposal {
  /** The id of an earlier problem that this finding is. Only our own code sets it. An agent cannot. */
  id?: string
  /** An earlier problem that is still open, and that this review did not raise. Only our own code sets it. */
  carried?: true
  summary: string
  proof: string
  fix?: string
  severity: ReviewFindingSeverity
  confidence: number
  path?: string
  line?: number
  /** Text of the cited line. The first review turn uses it to find the real line, then removes it. */
  quote?: string
  side?: 'LEFT' | 'RIGHT'
  scope?: 'change' | 'existing' | 'unknown'
  suggestion?: string
  /** The reviewer says that a person called this intentional before. Our own code decides if that counts. */
  memory?: string
}

export interface StateBodyMarkerUpdate {
  key: string
  value: string | null
}

export function applyStateBodyMarker(fullBody: string, update: StateBodyMarkerUpdate): string {
  const escapedKey = update.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const existingPattern = new RegExp(`<!--\\s*pulld:state-data:${escapedKey}:[^\\n>]*-->`, 'gi')
  const stripped = fullBody
    .replace(existingPattern, '')
    .replace(/^\s+/, '')
    .trimEnd()
  if (update.value === null)
    return stripped
  const marker = `<!-- pulld:state-data:${update.key}:${update.value} -->`
  return stripped.length > 0 ? `${marker}\n\n${stripped}` : marker
}

export type SafeOutputProposal
  = | {
    type: 'comment'
    target: 'issue' | 'pr'
    number: number
    body: string
  }
  | {
    type: 'post_review'
    prNumber: number
    event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'
    body: string
    comments: ReviewCommentItem[]
    findings?: ReviewFindingProposal[]
    worth?: ReviewWorthTier
    value?: number
    valueSignals?: ReviewValueSignals
    visionFit?: ReviewVisionFit
    scopeFit?: ReviewScopeFit
    classification?: ReviewClassification
    /** One answer for each earlier problem that the reviewer was asked about. */
    priorChecks?: PriorCheck[]
    /** One answer for each thread of another reviewer. */
    threadChecks?: ThreadCheck[]
  }
  | {
    type: 'set_labels'
    number: number
    add?: string[]
    remove?: string[]
  }
  | {
    type: 'propose_patch'
    branchName?: string
    baseBranch?: string
    title: string
    body: string
    diff: string
    draft?: boolean
    targetPrNumber?: number
  }
  | {
    type: 'create_issue'
    title: string
    body: string
    labels?: string[]
  }
  | {
    type: 'upsert_issue'
    stateKey: string
    title: string
    body: string
    state?: 'open' | 'closed'
    labels?: string[]
    preserveBodyWithMarker?: StateBodyMarkerUpdate
  }
  | {
    type: 'reply_review_comment'
    prNumber: number
    commentId: number
    body: string
    decision?: ReplyDecision
    check?: ReplyCheck
    /** What we should leave out in this repository from now on. */
    remember?: string
  }
  | {
    type: 'enable_auto_merge'
    prNumber: number
    mergeMethod?: 'SQUASH' | 'MERGE' | 'REBASE'
  }
  | {
    type: 'triage_issue'
    issueNumber: number
    outcome: 'ready' | 'needs_info' | 'needs_spec' | 'duplicate'
    duplicateOf?: number
    worth?: ReviewWorthTier
    ease?: ReviewWorthTier
    summary?: string
    questions?: string[]
    plan?: string
    labels?: string[]
    showImplementCheckbox?: boolean
  }
  | {
    type: 'update_pr'
    prNumber: number
    title?: string
    body?: string
  }
  | {
    type: 'report_harness_issue'
    category: HarnessIssueCategory
    summary: string
    details?: string
  }

export type JobEventPayload
  = | {
    type: 'job.queued'
    repo: string
    trigger: JobTrigger
    trustTier: TrustTier
  }
  | {
    type: 'job.claimed'
    daemonId: string
    backend: ConcreteAgentBackend
    model?: string
    /** Passes on `priorChecks`. Release 0.30.0 reads this one, and puts the question into the prompt itself. */
    checksEarlier?: true
    /** Asks the agent about earlier problems when the job has some. Without it, nobody asked. */
    asksEarlier?: true
  }
  | {
    type: 'agent.log'
    stream: 'thought' | 'tool' | 'text' | 'system'
    summary: string
  }
  | {
    type: 'job.proposal'
    round: number
    proposal: SafeOutputProposal
  }
  | {
    type: 'job.round_ready'
    round: number
    proposalCount?: number
  }
  | {
    type: 'job.verify_result'
    round: number
    passed: boolean
    outputTail: string
    retryable?: boolean
  }
  | {
    type: 'job.completed'
    status: JobTerminalStatus
    failureReason?: 'provider_capacity'
    /** The provider itself reported the limit. Without this, the failure can be anything that mentions a limit. */
    limitConfirmed?: true
    /** ISO time when the provider limit resets, when the provider reports one. */
    retryAt?: string
    message?: string
    usage?: Usage
    /** The rule files of the base branch that the prompt held. An older daemon does not say it. */
    ruleFiles?: string[]
  }

export type JobEvent = JobEventPayload & {
  seq: number
  ts: number
  jobId: string
}

export interface DaemonDriverStatus {
  kind: ConcreteAgentBackend
  id: string
  ready: boolean
  detail?: string
  /** Optional trust tiers this driver can execute on this daemon (defaults to both trusted and untrusted when omitted). */
  trustTiers?: TrustTier[]
}

export interface DaemonLaneLimits {
  review?: number
  patch?: number
}

export function resolveJobLane(
  job: Pick<JobSpec, 'trustTier' | 'trigger' | 'allowedOutputs'>,
): ExecutionLane {
  // Hard security invariant: untrusted jobs never enter the patch lane.
  if (job.trustTier !== 'trusted')
    return 'review'
  if (PATCH_LANE_TRIGGERS.has(job.trigger) || job.allowedOutputs.includes('propose_patch'))
    return 'patch'
  return 'review'
}

export interface DaemonStatus {
  daemonId: string
  hostname?: string
  maxConcurrency: number
  activeJobs: number
  drivers: DaemonDriverStatus[]
  connectedAt: number
  draining?: boolean
  priority?: number
  tags?: string[]
  repos?: string[]
  pausedLanes?: ExecutionLane[]
  pauseReason?: string
}

export interface JobSummary {
  id: string
  repo: string
  trigger: JobTrigger
  trustTier: TrustTier
  backend: AgentBackend
  state: JobState
  daemonId?: string
  prNumber?: number
  issueNumber?: number
  runUrl?: string
  createdAt: number
  updatedAt: number
  lastSeq: number
}

export interface ToolRequestFrame {
  _tag: 'ToolRequest'
  type: 'tool.request'
  jobId: string
  callId: string
  tool: string
  args: JsonObject
}

export type ToolResultFrame
  = | {
    _tag: 'ToolResult'
    type: 'tool.result'
    jobId: string
    callId: string
    ok: true
    output: string
  }
  | {
    _tag: 'ToolResult'
    type: 'tool.result'
    jobId: string
    callId: string
    ok: false
    error: string
  }

export type DaemonToRelayFrame
  = | {
    _tag: 'DaemonHello'
    version: 1
    token: string
    daemonId: string
    instanceId?: string
    hostname?: string
    maxConcurrency: number
    drivers: DaemonDriverStatus[]
    activeJobIds?: string[]
    /** Per-job assignment capability tokens proving ownership of each activeJobId on reconnect. */
    activeJobTokens?: Record<string, string>
    draining?: boolean
    priority?: number
    tags?: string[]
    repos?: string[]
    /** Optional per-lane concurrency caps advertised by the daemon. */
    laneLimits?: DaemonLaneLimits
    /** Optional paused execution lanes on this daemon. */
    pausedLanes?: ExecutionLane[]
    /** Optional short reason why lanes are paused (for example exhausted provider limits). */
    pauseReason?: string
  }
  | {
    _tag: 'DaemonDrain'
    reason?: string
  }
  | {
    _tag: 'DaemonLanes'
    pausedLanes: ExecutionLane[]
    pauseReason?: string
  }
  | {
    _tag: 'DaemonJobRejected'
    jobId: string
    reason: 'draining' | 'at_capacity'
    /** Optional lane that is at capacity so the relay backs off only that lane. */
    lane?: ExecutionLane
  }
  | {
    _tag: 'DaemonEvent'
    jobId: string
    /** Per-assignment capability token proving this daemon holds the active assignment. */
    assignmentToken?: string
    event: JobEventPayload
  }
  | ToolRequestFrame
  | {
    _tag: 'DaemonPing'
    ts: number
  }
  | {
    _tag: 'DaemonPong'
    ts: number
  }

export type RelayToDaemonFrame
  = | {
    _tag: 'RelayWelcome'
    version: 1
    daemonId: string
    pool: string
    capabilities?: string[]
  }
  | {
    _tag: 'JobAssign'
    job: JobSpec
    /** Per-assignment capability token authorizing only the assigned daemon to download the job's snapshot. */
    snapshotToken?: string
  }
  | {
    _tag: 'JobVerifyFeedback'
    jobId: string
    round: number
    passed: boolean
    outputTail: string
    retryable?: boolean
  }
  | ToolResultFrame
  | {
    _tag: 'JobCancel'
    jobId: string
    reason: string
  }
  | {
    _tag: 'RelayPing'
    ts: number
  }
  | {
    _tag: 'RelayPong'
    ts: number
  }
  | {
    _tag: 'RelayError'
    message: string
    jobId?: string
  }

export type ClientToRelayFrame
  = | {
    _tag: 'ClientSubscribe'
    jobId: string
    afterSeq: number
    cancelOnDisconnect?: boolean
    supportsTools?: boolean
    toolClientToken?: string
  }
  | {
    _tag: 'ClientVerifyResult'
    jobId: string
    round: number
    passed: boolean
    outputTail: string
    retryable?: boolean
  }
  | ToolResultFrame
  | {
    _tag: 'ClientCancel'
    jobId: string
    reason: string
  }
  | {
    _tag: 'ClientPing'
    ts: number
  }

export type RelayToClientFrame
  = | {
    _tag: 'RelayEvent'
    event: JobEvent
  }
  | {
    _tag: 'RelayReplayDone'
    jobId: string
    lastSeq: number
    state: JobState
    toolsBound?: boolean
  }
  | ToolRequestFrame
  | {
    _tag: 'RelayPong'
    ts: number
  }
  | {
    _tag: 'RelayAck'
    jobId: string
    kind: 'verify_result' | 'tool_result'
    round?: number
    callId?: string
  }
  | {
    _tag: 'RelayError'
    message: string
    jobId?: string
  }

function isNonEmptyString(value: unknown, maxLen = 1024): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLen
}

function parseThreadCheck(raw: unknown): ThreadCheck | undefined {
  if (!isPlainObject(raw) || typeof raw.id !== 'string' || !/^\d{1,20}$/.test(raw.id))
    return
  if (raw.answer !== 'gone' && raw.answer !== 'still there' && raw.answer !== 'cannot tell' && raw.answer !== 'not a problem')
    return
  return {
    id: raw.id,
    answer: raw.answer,
    ...(isNonEmptyString(raw.problem, 300) ? { problem: raw.problem.trim() } : {}),
    ...(isPositiveInt(raw.line) ? { line: raw.line } : {}),
  }
}

/** An odd answer counts as no answer. It must not cost the review. */
export function parseThreadChecks(raw: unknown): ThreadCheck[] | undefined {
  return Array.isArray(raw) ? raw.map(parseThreadCheck).filter(check => check !== undefined).slice(0, 100) : undefined
}

/** An odd answer counts as no answer, and no answer never says "fixed". It must not cost the review. */
export function parsePriorChecks(raw: unknown): PriorCheck[] | undefined {
  return Array.isArray(raw) ? raw.map(parsePriorCheck).filter(check => check !== undefined).slice(0, 100) : undefined
}

function parsePriorCheck(raw: unknown): PriorCheck | undefined {
  if (!isPlainObject(raw) || typeof raw.id !== 'string' || !/^[a-f\d]{8,64}$/i.test(raw.id))
    return
  if (raw.answer !== 'gone' && raw.answer !== 'still there' && raw.answer !== 'cannot tell')
    return
  return {
    id: raw.id.toLowerCase(),
    answer: raw.answer,
    ...(isPositiveInt(raw.line) ? { line: raw.line } : {}),
    ...(typeof raw.sameAs === 'string' && /^[a-f\d]{8,64}$/i.test(raw.sameAs) ? { sameAs: raw.sameAs.toLowerCase() } : {}),
  }
}

/** An answer that we do not know is no answer. It never costs the reply. */
function parseReplyAnswer(raw: Record<string, unknown>): { decision?: ReplyDecision, check?: ReplyCheck, remember?: string } {
  const decision = REPLY_DECISIONS.find(known => known === raw.decision)
  const { answer, path, line, quote } = isPlainObject(raw.check) ? raw.check : {}
  const check = answer === 'gone' || answer === 'still there' || answer === 'cannot tell'
    ? { answer, ...(isNonEmptyString(path, 512) ? { path } : {}), ...(isPositiveInt(line) ? { line } : {}), ...(isNonEmptyString(quote, 1_000) ? { quote } : {}) } as const
    : undefined
  return { ...(decision ? { decision } : {}), ...(check ? { check } : {}), ...(isNonEmptyString(raw.remember, 1_000) ? { remember: raw.remember.trim() } : {}) }
}

function isPositiveInt(value: unknown, max = 1_000_000_000): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= max
}

function isNonNegativeInt(value: unknown, max = 1_000_000_000): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max
}

const OWNER_PATTERN = /^[a-z0-9][a-z0-9-]{0,38}$/i
const REPO_NAME_PATTERN = /^[\w.-]{1,100}$/
const SHA_PATTERN = /^[0-9a-f]{7,40}$/i
const JOB_ID_PATTERN = /^[\w-]{4,128}$/
/** A name and nothing else, because a public comment shows it. */
const isRuleFile = (name: unknown): name is string => typeof name === 'string' && /^[\w.-]{1,60}\.md(?: \(first part\))?$/.test(name)
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

export function clampAllowedOutputsForTrustTier(
  outputs: readonly SafeOutputType[],
  trustTier: TrustTier,
): SafeOutputType[] {
  const unique = [...new Set(outputs)]
  if (trustTier === 'trusted')
    return unique
  return unique.filter(output => UNTRUSTED_ALLOWED_OUTPUTS.includes(output))
}

export function requiresReviewVerdict(trigger: JobTrigger, outputs: readonly SafeOutputType[]): boolean {
  return trigger === 'pr_review' && outputs.includes('post_review')
}

export function clampAllowedToolsForTrustTier(
  tools: readonly string[] | undefined,
  trustTier: TrustTier,
): string[] {
  if (trustTier !== 'trusted' || !tools || tools.length === 0)
    return []
  const unique: string[] = []
  for (const raw of tools) {
    if (typeof raw !== 'string' || !TOOL_NAME_PATTERN.test(raw))
      continue
    if (!unique.includes(raw)) {
      unique.push(raw)
      if (unique.length >= MAX_ALLOWED_TOOLS)
        break
    }
  }
  return unique
}

const VALID_TOOL_ARG_TYPES = new Set<ToolArgType>(['string', 'int', 'boolean', 'enum'])
const FORBIDDEN_ARG_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
export const RESERVED_TOOL_CLI_FLAGS: ReadonlySet<string> = new Set([
  'help',
  'h',
  'json',
  'local',
  'tools',
  'env-file',
  'version',
])

function toolArgNameToKebab(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()
}

export function parseToolArgSpec(raw: unknown, argName: string): Result<ToolArgSpec, TaskFailure> {
  if (!TOOL_ARG_NAME_PATTERN.test(argName) || FORBIDDEN_ARG_KEYS.has(argName))
    return err({ _tag: 'Configuration', message: `Invalid tool arg name: "${argName}".` })
  const kebabFlag = toolArgNameToKebab(argName)
  if (RESERVED_TOOL_CLI_FLAGS.has(kebabFlag))
    return err({ _tag: 'Configuration', message: `Tool arg "${argName}" (--${kebabFlag}) collides with a reserved pulld tool CLI flag.` })
  if (!isPlainObject(raw))
    return err({ _tag: 'Configuration', message: `Tool arg "${argName}" spec must be an object.` })

  if (typeof raw.type !== 'string' || !VALID_TOOL_ARG_TYPES.has(raw.type as ToolArgType))
    return err({ _tag: 'Configuration', message: `Tool arg "${argName}" type must be "string", "int", "boolean", or "enum".` })
  const type = raw.type as ToolArgType

  if (raw.required !== undefined && typeof raw.required !== 'boolean')
    return err({ _tag: 'Configuration', message: `Tool arg "${argName}" required must be a boolean.` })

  let description: string | undefined
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string' || raw.description.trim().length === 0 || raw.description.length > MAX_TOOL_ARG_DESCRIPTION_CHARS)
      return err({ _tag: 'Configuration', message: `Tool arg "${argName}" description must be a non-empty string up to ${MAX_TOOL_ARG_DESCRIPTION_CHARS} chars.` })
    description = raw.description.trim()
  }

  let values: string[] | undefined
  if (type === 'enum') {
    if (!Array.isArray(raw.values) || raw.values.length === 0 || raw.values.length > MAX_TOOL_ARG_ENUM_VALUES)
      return err({ _tag: 'Configuration', message: `Tool enum arg "${argName}" requires a non-empty values array (1 to ${MAX_TOOL_ARG_ENUM_VALUES} items).` })
    values = []
    for (const item of raw.values) {
      if (typeof item !== 'string' || item.length === 0 || item.length > 128)
        return err({ _tag: 'Configuration', message: `Tool enum arg "${argName}" values must be non-empty strings up to 128 chars.` })
      if (!values.includes(item))
        values.push(item)
    }
  }
  else if (raw.values !== undefined) {
    return err({ _tag: 'Configuration', message: `Tool arg "${argName}" values is only valid for type "enum".` })
  }

  let min: number | undefined
  let max: number | undefined
  if (raw.min !== undefined || raw.max !== undefined) {
    if (type !== 'int')
      return err({ _tag: 'Configuration', message: `Tool arg "${argName}" min/max is only valid for type "int".` })
    if (raw.min !== undefined) {
      if (typeof raw.min !== 'number' || !Number.isSafeInteger(raw.min))
        return err({ _tag: 'Configuration', message: `Tool arg "${argName}" min must be a safe integer.` })
      min = raw.min
    }
    if (raw.max !== undefined) {
      if (typeof raw.max !== 'number' || !Number.isSafeInteger(raw.max))
        return err({ _tag: 'Configuration', message: `Tool arg "${argName}" max must be a safe integer.` })
      max = raw.max
    }
    if (min !== undefined && max !== undefined && min > max)
      return err({ _tag: 'Configuration', message: `Tool arg "${argName}" min (${min}) cannot exceed max (${max}).` })
  }

  let defaultValue: string | number | boolean | undefined
  if (raw.default !== undefined) {
    if (type === 'string') {
      if (typeof raw.default !== 'string')
        return err({ _tag: 'Configuration', message: `Tool arg "${argName}" default must be a string.` })
      defaultValue = raw.default
    }
    else if (type === 'int') {
      if (typeof raw.default !== 'number' || !Number.isSafeInteger(raw.default))
        return err({ _tag: 'Configuration', message: `Tool arg "${argName}" default must be a safe integer.` })
      if (min !== undefined && raw.default < min)
        return err({ _tag: 'Configuration', message: `Tool arg "${argName}" default (${raw.default}) is below min (${min}).` })
      if (max !== undefined && raw.default > max)
        return err({ _tag: 'Configuration', message: `Tool arg "${argName}" default (${raw.default}) exceeds max (${max}).` })
      defaultValue = raw.default
    }
    else if (type === 'boolean') {
      if (typeof raw.default !== 'boolean')
        return err({ _tag: 'Configuration', message: `Tool arg "${argName}" default must be a boolean.` })
      defaultValue = raw.default
    }
    else if (type === 'enum') {
      if (typeof raw.default !== 'string' || !values?.includes(raw.default))
        return err({ _tag: 'Configuration', message: `Tool enum arg "${argName}" default must be one of: ${(values ?? []).join(', ')}.` })
      defaultValue = raw.default
    }
  }

  return ok({
    type,
    ...(raw.required !== undefined ? { required: raw.required } : {}),
    ...(defaultValue !== undefined ? { default: defaultValue } : {}),
    ...(values !== undefined ? { values } : {}),
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(description !== undefined ? { description } : {}),
  })
}

export function parseToolDescriptor(raw: unknown): Result<ToolDescriptor, TaskFailure> {
  if (!isPlainObject(raw))
    return err({ _tag: 'Configuration', message: 'Tool descriptor must be a JSON object.' })
  if (typeof raw.name !== 'string' || !TOOL_NAME_PATTERN.test(raw.name))
    return err({ _tag: 'Configuration', message: `Invalid tool descriptor name: "${String(raw.name)}".` })
  if (typeof raw.description !== 'string' || raw.description.trim().length === 0 || raw.description.length > MAX_TOOL_DESCRIPTION_CHARS)
    return err({ _tag: 'Configuration', message: `Tool "${raw.name}" description must be a non-empty string up to ${MAX_TOOL_DESCRIPTION_CHARS} chars.` })

  let args: Record<string, ToolArgSpec> | undefined
  if (raw.args !== undefined) {
    if (!isPlainObject(raw.args))
      return err({ _tag: 'Configuration', message: `Tool "${raw.name}" args must be a plain object.` })
    const entries = Object.entries(raw.args)
    if (entries.length > MAX_TOOL_ARGS_PER_DESCRIPTOR)
      return err({ _tag: 'Configuration', message: `Tool "${raw.name}" declares more than ${MAX_TOOL_ARGS_PER_DESCRIPTOR} args.` })
    args = {}
    const seenKebabFlags = new Set<string>()
    for (const [argName, argRaw] of entries) {
      const parsedArg = parseToolArgSpec(argRaw, argName)
      if (parsedArg._tag === 'Err')
        return parsedArg
      const kebabFlag = toolArgNameToKebab(argName)
      if (seenKebabFlags.has(kebabFlag))
        return err({ _tag: 'Configuration', message: `Tool "${raw.name}" has duplicate CLI flag "--${kebabFlag}".` })
      seenKebabFlags.add(kebabFlag)
      args[argName] = parsedArg.value
    }
  }

  let timeoutMs: number | undefined
  if (raw.timeoutMs !== undefined) {
    if (typeof raw.timeoutMs !== 'number' || !Number.isSafeInteger(raw.timeoutMs) || raw.timeoutMs < 1 || raw.timeoutMs > MAX_TOOL_TIMEOUT_MS)
      return err({ _tag: 'Configuration', message: `Tool "${raw.name}" timeoutMs must be an integer between 1 and ${MAX_TOOL_TIMEOUT_MS}.` })
    timeoutMs = raw.timeoutMs
  }

  return ok({
    name: raw.name,
    description: raw.description.trim(),
    ...(args !== undefined ? { args } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  })
}

export function parseToolDescriptors(raw: unknown): Result<ToolDescriptor[], TaskFailure> {
  if (!Array.isArray(raw) || raw.length > MAX_ALLOWED_TOOLS)
    return err({ _tag: 'Configuration', message: `toolDescriptors must be an array of at most ${MAX_ALLOWED_TOOLS} items.` })
  const out: ToolDescriptor[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const parsed = parseToolDescriptor(item)
    if (parsed._tag === 'Err')
      return parsed
    if (seen.has(parsed.value.name))
      return err({ _tag: 'Configuration', message: `Duplicate toolDescriptor name: "${parsed.value.name}".` })
    seen.add(parsed.value.name)
    out.push(parsed.value)
  }
  return ok(out)
}

export function clampToolDescriptorsForTrustTier(
  descriptors: readonly ToolDescriptor[] | undefined,
  allowedTools: readonly string[] | undefined,
  trustTier: TrustTier,
): ToolDescriptor[] {
  if (trustTier !== 'trusted' || !descriptors || descriptors.length === 0)
    return []
  const allowedSet = allowedTools !== undefined ? new Set(allowedTools) : null
  const out: ToolDescriptor[] = []
  const seen = new Set<string>()
  for (const descriptor of descriptors) {
    if (!TOOL_NAME_PATTERN.test(descriptor.name) || seen.has(descriptor.name))
      continue
    if (allowedSet !== null && !allowedSet.has(descriptor.name))
      continue
    seen.add(descriptor.name)
    out.push(descriptor)
    if (out.length >= MAX_ALLOWED_TOOLS)
      break
  }
  return out
}

export function parseToolRequestFrame(raw: unknown): Result<ToolRequestFrame, TaskFailure> {
  if (!isPlainObject(raw))
    return err({ _tag: 'Configuration', message: 'Tool request frame must be a JSON object.' })
  const hasTag = raw._tag === 'ToolRequest'
  const hasType = raw.type === 'tool.request'
  if ((!hasTag && !hasType) || (raw._tag !== undefined && !hasTag) || (raw.type !== undefined && !hasType))
    return err({ _tag: 'Configuration', message: 'Invalid tool.request frame discriminator.' })
  if (typeof raw.jobId !== 'string' || !JOB_ID_PATTERN.test(raw.jobId))
    return err({ _tag: 'Configuration', message: 'Invalid tool.request jobId.' })
  if (typeof raw.callId !== 'string' || !TOOL_CALL_ID_PATTERN.test(raw.callId))
    return err({ _tag: 'Configuration', message: 'Invalid tool.request callId.' })
  if (typeof raw.tool !== 'string' || !TOOL_NAME_PATTERN.test(raw.tool))
    return err({ _tag: 'Configuration', message: 'Invalid tool.request tool name.' })
  if (!isPlainObject(raw.args) || !isJsonValue(raw.args))
    return err({ _tag: 'Configuration', message: 'tool.request args must be a JSON object.' })
  const serializedArgs = JSON.stringify(raw.args)
  if (serializedArgs.length > MAX_TOOL_ARGS_BYTES)
    return err({ _tag: 'Configuration', message: `tool.request args exceed ${MAX_TOOL_ARGS_BYTES} char limit.` })
  return ok({
    _tag: 'ToolRequest',
    type: 'tool.request',
    jobId: raw.jobId,
    callId: raw.callId,
    tool: raw.tool,
    args: raw.args as JsonObject,
  })
}

export function parseToolResultFrame(raw: unknown): Result<ToolResultFrame, TaskFailure> {
  if (!isPlainObject(raw))
    return err({ _tag: 'Configuration', message: 'Tool result frame must be a JSON object.' })
  const hasTag = raw._tag === 'ToolResult'
  const hasType = raw.type === 'tool.result'
  if ((!hasTag && !hasType) || (raw._tag !== undefined && !hasTag) || (raw.type !== undefined && !hasType))
    return err({ _tag: 'Configuration', message: 'Invalid tool.result frame discriminator.' })
  if (typeof raw.jobId !== 'string' || !JOB_ID_PATTERN.test(raw.jobId))
    return err({ _tag: 'Configuration', message: 'Invalid tool.result jobId.' })
  if (typeof raw.callId !== 'string' || !TOOL_CALL_ID_PATTERN.test(raw.callId))
    return err({ _tag: 'Configuration', message: 'Invalid tool.result callId.' })
  if (typeof raw.ok !== 'boolean')
    return err({ _tag: 'Configuration', message: 'tool.result ok must be boolean.' })
  if (raw.ok) {
    if (raw.error !== undefined)
      return err({ _tag: 'Configuration', message: 'Successful tool.result frame must not include error.' })
    if (typeof raw.output !== 'string' || raw.output.length > MAX_TOOL_OUTPUT_CHARS)
      return err({ _tag: 'Configuration', message: `tool.result output must be a string up to ${MAX_TOOL_OUTPUT_CHARS} chars.` })
    return ok({
      _tag: 'ToolResult',
      type: 'tool.result',
      jobId: raw.jobId,
      callId: raw.callId,
      ok: true,
      output: raw.output,
    })
  }
  if (raw.output !== undefined)
    return err({ _tag: 'Configuration', message: 'Failed tool.result frame must not include output.' })
  if (typeof raw.error !== 'string' || raw.error.length > MAX_TOOL_ERROR_CHARS)
    return err({ _tag: 'Configuration', message: `tool.result error must be a string up to ${MAX_TOOL_ERROR_CHARS} chars.` })
  return ok({
    _tag: 'ToolResult',
    type: 'tool.result',
    jobId: raw.jobId,
    callId: raw.callId,
    ok: false,
    error: raw.error,
  })
}

/**
 * Infers the concrete backend for well-known provider-specific model IDs so pinned `backend: 'auto'`
 * jobs never cross providers across daemons or sandbox fallbacks. Returns `undefined` for
 * provider-prefixed (`provider/model`) or unrecognized custom model IDs.
 */
export function inferBackendFromModel(model: string | undefined): ConcreteAgentBackend | undefined {
  const trimmed = model?.trim().toLowerCase()
  if (!trimmed)
    return undefined
  if (/^[^/\s]+\/[^/\s]+$/.test(trimmed))
    return 'opencode'
  if (/^claude(?:[-.]|$)/.test(trimmed))
    return 'claude'
  if (/^(?:gpt-|o[134](?:[-.]|$)|codex(?:[-.]|$))/.test(trimmed))
    return 'codex'
  if (/^gemini(?:[-.]|$)/.test(trimmed))
    return 'agy'
  return undefined
}

export function parseDriverStatuses(raw: unknown): Result<DaemonDriverStatus[], TaskFailure> {
  if (!Array.isArray(raw) || raw.length > 32)
    return err({ _tag: 'Configuration', message: 'drivers must be an array of at most 32 driver statuses.' })
  const out: DaemonDriverStatus[] = []
  for (const item of raw) {
    if (!isPlainObject(item))
      return err({ _tag: 'Configuration', message: 'Each driver status must be an object.' })
    if (typeof item.kind !== 'string' || !VALID_CONCRETE_BACKENDS.has(item.kind as ConcreteAgentBackend))
      return err({ _tag: 'Configuration', message: 'Driver kind must be claude, codex, agy, opencode, or http.' })
    if (!isNonEmptyString(item.id, 128) || typeof item.ready !== 'boolean')
      return err({ _tag: 'Configuration', message: 'Driver status requires non-empty id and boolean ready.' })
    if (item.detail !== undefined && (typeof item.detail !== 'string' || item.detail.length > 512))
      return err({ _tag: 'Configuration', message: 'Driver detail must be a string up to 512 chars.' })
    let trustTiers: TrustTier[] | undefined
    if (item.trustTiers !== undefined) {
      if (!Array.isArray(item.trustTiers) || item.trustTiers.length > 2)
        return err({ _tag: 'Configuration', message: 'Driver trustTiers must be an array of at most 2 valid trust tiers.' })
      const deduped: TrustTier[] = []
      for (const rawTier of item.trustTiers) {
        if (typeof rawTier !== 'string' || !VALID_TRUST_TIERS.has(rawTier as TrustTier))
          return err({ _tag: 'Configuration', message: 'Driver trustTiers entries must be trusted or untrusted.' })
        if (!deduped.includes(rawTier as TrustTier))
          deduped.push(rawTier as TrustTier)
      }
      trustTiers = deduped
    }
    out.push({
      kind: item.kind as ConcreteAgentBackend,
      id: item.id.trim(),
      ready: item.ready,
      ...(item.detail !== undefined ? { detail: item.detail } : {}),
      ...(trustTiers !== undefined ? { trustTiers } : {}),
    })
  }
  return ok(out)
}

export const MAX_CLASSIFICATION_TEXT_CHARS = 500
export const MAX_CLASSIFICATION_INVARIANT_CHARS = 280
export const MAX_CLASSIFICATION_INVARIANTS = 32

export function parseReviewClassification(raw: unknown): Result<ReviewClassification, TaskFailure> {
  if (!isPlainObject(raw))
    return err({ _tag: 'Configuration', message: 'post_review classification must be an object.' })

  if (!isPlainObject(raw.risk))
    return err({ _tag: 'Configuration', message: 'post_review classification.risk must be an object with level and reason.' })
  if (typeof raw.risk.level !== 'string' || !VALID_RISK_LEVELS.has(raw.risk.level as RiskLevel))
    return err({ _tag: 'Configuration', message: 'post_review classification.risk.level must be low, medium, or high.' })
  if (!isNonEmptyString(raw.risk.reason, MAX_CLASSIFICATION_TEXT_CHARS))
    return err({ _tag: 'Configuration', message: `post_review classification.risk.reason must be a non-empty string up to ${MAX_CLASSIFICATION_TEXT_CHARS} chars.` })

  if (!isPlainObject(raw.architecture))
    return err({ _tag: 'Configuration', message: 'post_review classification.architecture must be an object with status and reason.' })
  if (typeof raw.architecture.status !== 'string' || !VALID_ARCHITECTURE_STATUSES.has(raw.architecture.status as ArchitectureStatus))
    return err({ _tag: 'Configuration', message: 'post_review classification.architecture.status must be preserved, concern, or violated.' })
  if (!isNonEmptyString(raw.architecture.reason, MAX_CLASSIFICATION_TEXT_CHARS))
    return err({ _tag: 'Configuration', message: `post_review classification.architecture.reason must be a non-empty string up to ${MAX_CLASSIFICATION_TEXT_CHARS} chars.` })

  let invariantsChecked: string[] | undefined
  if (raw.architecture.invariantsChecked !== undefined && raw.architecture.invariantsChecked !== null) {
    if (!Array.isArray(raw.architecture.invariantsChecked) || raw.architecture.invariantsChecked.length > MAX_CLASSIFICATION_INVARIANTS)
      return err({ _tag: 'Configuration', message: `post_review classification.architecture.invariantsChecked must be an array of at most ${MAX_CLASSIFICATION_INVARIANTS} strings.` })
    const checked: string[] = []
    for (const item of raw.architecture.invariantsChecked) {
      if (!isNonEmptyString(item, MAX_CLASSIFICATION_INVARIANT_CHARS))
        return err({ _tag: 'Configuration', message: `post_review classification.architecture.invariantsChecked entries must be non-empty strings up to ${MAX_CLASSIFICATION_INVARIANT_CHARS} chars.` })
      const trimmed = item.trim()
      if (!checked.includes(trimmed))
        checked.push(trimmed)
    }
    if (checked.length > 0)
      invariantsChecked = checked
  }

  if (!isPlainObject(raw.decisions))
    return err({ _tag: 'Configuration', message: 'post_review classification.decisions must be an object with boolean needsHuman.' })
  if (typeof raw.decisions.needsHuman !== 'boolean')
    return err({ _tag: 'Configuration', message: 'post_review classification.decisions.needsHuman must be a boolean.' })

  let hasUnverifiedAssumptions: boolean | undefined
  if (raw.decisions.hasUnverifiedAssumptions !== undefined && raw.decisions.hasUnverifiedAssumptions !== null) {
    if (typeof raw.decisions.hasUnverifiedAssumptions !== 'boolean')
      return err({ _tag: 'Configuration', message: 'post_review classification.decisions.hasUnverifiedAssumptions must be a boolean.' })
    hasUnverifiedAssumptions = raw.decisions.hasUnverifiedAssumptions
  }

  let question: string | undefined
  if (raw.decisions.question !== undefined && raw.decisions.question !== null) {
    if (typeof raw.decisions.question !== 'string' || raw.decisions.question.length > MAX_CLASSIFICATION_TEXT_CHARS)
      return err({ _tag: 'Configuration', message: `post_review classification.decisions.question must be a string up to ${MAX_CLASSIFICATION_TEXT_CHARS} chars.` })
    const trimmed = raw.decisions.question.trim()
    if (trimmed.length > 0)
      question = trimmed
  }

  let breakGlass: ReviewClassification['breakGlass']
  if (raw.breakGlass !== undefined && raw.breakGlass !== null) {
    if (!isPlainObject(raw.breakGlass))
      return err({ _tag: 'Configuration', message: 'post_review classification.breakGlass must be an object with boolean active.' })
    if (typeof raw.breakGlass.active !== 'boolean')
      return err({ _tag: 'Configuration', message: 'post_review classification.breakGlass.active must be a boolean.' })
    let trigger: BreakGlassTrigger | undefined
    if (raw.breakGlass.trigger !== undefined && raw.breakGlass.trigger !== null) {
      if (typeof raw.breakGlass.trigger !== 'string' || !VALID_BREAK_GLASS_TRIGGERS.has(raw.breakGlass.trigger as BreakGlassTrigger))
        return err({ _tag: 'Configuration', message: 'post_review classification.breakGlass.trigger must be revert or incident_label.' })
      trigger = raw.breakGlass.trigger as BreakGlassTrigger
    }
    let reason: string | undefined
    if (raw.breakGlass.reason !== undefined && raw.breakGlass.reason !== null) {
      if (typeof raw.breakGlass.reason !== 'string' || raw.breakGlass.reason.length > MAX_CLASSIFICATION_TEXT_CHARS)
        return err({ _tag: 'Configuration', message: `post_review classification.breakGlass.reason must be a string up to ${MAX_CLASSIFICATION_TEXT_CHARS} chars.` })
      const trimmed = raw.breakGlass.reason.trim()
      if (trimmed.length > 0)
        reason = trimmed
    }
    breakGlass = {
      active: raw.breakGlass.active,
      ...(trigger !== undefined ? { trigger } : {}),
      ...(reason !== undefined ? { reason } : {}),
    }
  }

  return ok({
    risk: {
      level: raw.risk.level as RiskLevel,
      reason: raw.risk.reason.trim(),
    },
    architecture: {
      status: raw.architecture.status as ArchitectureStatus,
      ...(invariantsChecked !== undefined ? { invariantsChecked } : {}),
      reason: raw.architecture.reason.trim(),
    },
    decisions: {
      needsHuman: raw.decisions.needsHuman,
      ...(hasUnverifiedAssumptions !== undefined ? { hasUnverifiedAssumptions } : {}),
      ...(question !== undefined ? { question } : {}),
    },
    ...(breakGlass !== undefined ? { breakGlass } : {}),
  })
}

export function parseSafeOutputProposal(raw: unknown): Result<SafeOutputProposal, TaskFailure> {
  if (!isPlainObject(raw) || typeof raw.type !== 'string')
    return err({ _tag: 'Configuration', message: 'Proposal must be an object with a string type.' })

  switch (raw.type) {
    case 'comment': {
      if ((raw.target !== 'issue' && raw.target !== 'pr') || !isPositiveInt(raw.number) || !isNonEmptyString(raw.body, 65_536))
        return err({ _tag: 'Configuration', message: 'Invalid comment proposal.' })
      return ok({ type: 'comment', target: raw.target, number: raw.number, body: raw.body })
    }
    case 'post_review': {
      if (!isPositiveInt(raw.prNumber))
        return err({ _tag: 'Configuration', message: 'post_review requires a positive prNumber.' })
      if (raw.event !== 'COMMENT' && raw.event !== 'APPROVE' && raw.event !== 'REQUEST_CHANGES')
        return err({ _tag: 'Configuration', message: 'post_review event must be COMMENT, APPROVE, or REQUEST_CHANGES.' })

      const hasFindings = raw.findings !== undefined
      const rawBody = raw.body === undefined && hasFindings ? '' : raw.body
      if (typeof rawBody !== 'string' || rawBody.length > 65_536)
        return err({ _tag: 'Configuration', message: 'post_review body must be a string up to 65536 chars.' })

      const rawComments = raw.comments === undefined && hasFindings ? [] : raw.comments
      if (!Array.isArray(rawComments) || rawComments.length > 100)
        return err({ _tag: 'Configuration', message: 'post_review comments must be an array of at most 100 items.' })
      const comments: ReviewCommentItem[] = []
      for (const c of rawComments) {
        if (!isPlainObject(c) || !isNonEmptyString(c.path, 512) || !isPositiveInt(c.line) || !isNonEmptyString(c.body, 16_384))
          return err({ _tag: 'Configuration', message: 'Invalid review comment item.' })
        if (c.side !== undefined && c.side !== 'LEFT' && c.side !== 'RIGHT')
          return err({ _tag: 'Configuration', message: 'Review comment side must be LEFT or RIGHT.' })
        comments.push({
          path: c.path,
          line: c.line,
          ...(c.side !== undefined ? { side: c.side } : {}),
          body: c.body,
        })
      }

      let worth: ReviewWorthTier | undefined
      if (raw.worth !== undefined) {
        if (typeof raw.worth !== 'number' || !Number.isSafeInteger(raw.worth) || raw.worth < 0 || raw.worth > 5)
          return err({ _tag: 'Configuration', message: 'post_review worth must be an integer between 0 and 5.' })
        worth = raw.worth as ReviewWorthTier
      }

      let value: number | undefined
      if (raw.value !== undefined) {
        if (typeof raw.value !== 'number' || !Number.isSafeInteger(raw.value) || raw.value < 0 || raw.value > 100)
          return err({ _tag: 'Configuration', message: 'post_review value must be an integer between 0 and 100.' })
        value = raw.value
      }

      let valueSignals: ReviewValueSignals | undefined
      if (raw.valueSignals !== undefined) {
        if (!isPlainObject(raw.valueSignals))
          return err({ _tag: 'Configuration', message: 'post_review valueSignals must be an object with integer impact, craft, and proof (0 to 100).' })
        const { impact, craft, proof } = raw.valueSignals
        const isSignalInt = (v: unknown): v is number =>
          typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 100
        if (!isSignalInt(impact) || !isSignalInt(craft) || !isSignalInt(proof))
          return err({ _tag: 'Configuration', message: 'post_review valueSignals impact, craft, and proof must be integers between 0 and 100.' })
        valueSignals = { impact, craft, proof }
      }

      let visionFit: ReviewVisionFit | undefined
      if (raw.visionFit !== undefined) {
        if (typeof raw.visionFit !== 'string' || !VALID_VISION_FITS.has(raw.visionFit as ReviewVisionFit))
          return err({ _tag: 'Configuration', message: 'post_review visionFit must be Aligned, Reconsider, or Misaligned.' })
        visionFit = raw.visionFit as ReviewVisionFit
      }

      let scopeFit: ReviewScopeFit | undefined
      if (raw.scopeFit !== undefined) {
        if (typeof raw.scopeFit !== 'string' || !VALID_SCOPE_FITS.has(raw.scopeFit as ReviewScopeFit))
          return err({ _tag: 'Configuration', message: 'post_review scopeFit must be Focused, BatchedFollowUp, ScopeCreep, or WrongPremise.' })
        scopeFit = raw.scopeFit as ReviewScopeFit
      }

      let classification: ReviewClassification | undefined
      if (raw.classification !== undefined) {
        // Validate optional classification independently so malformed metadata never discards a review verdict or its findings.
        const parsedClassification = parseReviewClassification(raw.classification)
        if (parsedClassification._tag === 'Ok')
          classification = parsedClassification.value
      }

      let findings: ReviewFindingProposal[] | undefined
      if (hasFindings) {
        if (!Array.isArray(raw.findings) || raw.findings.length > 100)
          return err({ _tag: 'Configuration', message: 'post_review findings must be an array of at most 100 items.' })
        findings = []
        for (const f of raw.findings) {
          if (!isPlainObject(f))
            return err({ _tag: 'Configuration', message: 'Each review finding must be an object.' })
          if (!isNonEmptyString(f.summary, 200))
            return err({ _tag: 'Configuration', message: 'Review finding summary must be a non-empty string up to 200 chars.' })
          if (!isNonEmptyString(f.proof, 2_000))
            return err({ _tag: 'Configuration', message: 'Review finding proof must be a non-empty string up to 2000 chars.' })
          if (f.fix !== undefined && !isNonEmptyString(f.fix, 1_000))
            return err({ _tag: 'Configuration', message: 'Review finding fix must be a non-empty string up to 1000 chars.' })
          if (typeof f.severity !== 'string' || !VALID_FINDING_SEVERITIES.has(f.severity as ReviewFindingSeverity))
            return err({ _tag: 'Configuration', message: 'Review finding severity must be critical, high, medium, or low.' })
          if (typeof f.confidence !== 'number' || !Number.isSafeInteger(f.confidence) || f.confidence < 0 || f.confidence > 100)
            return err({ _tag: 'Configuration', message: 'Review finding confidence must be an integer between 0 and 100.' })
          let cleanPath: string | undefined
          if (f.path !== undefined) {
            if (!isNonEmptyString(f.path, 512))
              return err({ _tag: 'Configuration', message: 'Review finding path must be a non-empty string up to 512 chars.' })
            const trimmedPath = f.path.trim()
            // eslint-disable-next-line no-control-regex
            const hasControl = /[\u0000-\u001F\u007F]/.test(trimmedPath)
            const segments = trimmedPath.split('/')
            if (hasControl || trimmedPath.startsWith('/') || trimmedPath.includes('\\') || segments.some(s => s === '' || s === '.' || s === '..'))
              return err({ _tag: 'Configuration', message: 'Review finding path must be a safe repo-relative path.' })
            cleanPath = trimmedPath
          }
          if (f.line !== undefined && !isPositiveInt(f.line))
            return err({ _tag: 'Configuration', message: 'Review finding line must be a positive integer.' })
          if (f.quote !== undefined && f.quote !== null && typeof f.quote !== 'string')
            return err({ _tag: 'Configuration', message: 'Review finding quote must be a string.' })
          if (f.side !== undefined && f.side !== 'LEFT' && f.side !== 'RIGHT')
            return err({ _tag: 'Configuration', message: 'Review finding side must be LEFT or RIGHT.' })
          if (f.scope !== undefined && f.scope !== 'change' && f.scope !== 'existing' && f.scope !== 'unknown')
            return err({ _tag: 'Configuration', message: 'Review finding scope must be change, existing, or unknown.' })
          if (f.suggestion !== undefined && (typeof f.suggestion !== 'string' || f.suggestion.length > 4_000 || f.suggestion.includes('```')))
            return err({ _tag: 'Configuration', message: 'Review finding suggestion must be a string up to 4000 chars without triple backticks.' })
          findings.push({
            summary: f.summary.trim(),
            proof: f.proof.trim(),
            ...(f.fix !== undefined ? { fix: f.fix.trim() } : {}),
            severity: f.severity as ReviewFindingSeverity,
            confidence: f.confidence,
            ...(cleanPath !== undefined ? { path: cleanPath } : {}),
            ...(f.line !== undefined ? { line: f.line } : {}),
            ...(typeof f.quote === 'string' && f.quote.trim() ? { quote: f.quote.slice(0, 1_000) } : {}),
            ...(f.side !== undefined ? { side: f.side } : {}),
            ...(f.scope !== undefined ? { scope: f.scope } : {}),
            ...(f.suggestion !== undefined ? { suggestion: f.suggestion } : {}),
            ...(typeof f.memory === 'string' && /^m[a-f\d]{8}$/.test(f.memory) ? { memory: f.memory } : {}),
          })
        }
      }

      const priorChecks = parsePriorChecks(raw.priorChecks)
      const threadChecks = parseThreadChecks(raw.threadChecks)
      return ok({
        type: 'post_review',
        prNumber: raw.prNumber,
        event: raw.event,
        body: rawBody,
        comments,
        ...(findings !== undefined ? { findings } : {}),
        ...(worth !== undefined ? { worth } : {}),
        ...(value !== undefined ? { value } : {}),
        ...(valueSignals !== undefined ? { valueSignals } : {}),
        ...(visionFit !== undefined ? { visionFit } : {}),
        ...(scopeFit !== undefined ? { scopeFit } : {}),
        ...(classification !== undefined ? { classification } : {}),
        ...(priorChecks !== undefined ? { priorChecks } : {}),
        ...(threadChecks !== undefined ? { threadChecks } : {}),
      })
    }
    case 'set_labels': {
      if (!isPositiveInt(raw.number))
        return err({ _tag: 'Configuration', message: 'set_labels requires a positive number.' })
      const parseLabels = (v: unknown): string[] | null => {
        if (v === undefined)
          return []
        if (!Array.isArray(v) || v.length > 50 || v.some(x => !isNonEmptyString(x, 64)))
          return null
        return v.map(x => (x as string).trim())
      }
      const add = parseLabels(raw.add)
      const remove = parseLabels(raw.remove)
      if (!add || !remove || (add.length === 0 && remove.length === 0))
        return err({ _tag: 'Configuration', message: 'set_labels requires non-empty add or remove labels.' })
      return ok({
        type: 'set_labels',
        number: raw.number,
        ...(add.length > 0 ? { add } : {}),
        ...(remove.length > 0 ? { remove } : {}),
      })
    }
    case 'propose_patch': {
      if (!isNonEmptyString(raw.title, 256) || typeof raw.body !== 'string' || raw.body.length > 65_536)
        return err({ _tag: 'Configuration', message: 'propose_patch requires title and body.' })
      if (!isNonEmptyString(raw.diff, 2 * 1024 * 1024))
        return err({ _tag: 'Configuration', message: 'propose_patch requires a non-empty unified diff up to 2MB.' })
      if (raw.branchName !== undefined && !isNonEmptyString(raw.branchName, 128))
        return err({ _tag: 'Configuration', message: 'propose_patch branchName must be a valid string.' })
      let baseBranch: string | undefined
      if (raw.baseBranch !== undefined) {
        if (typeof raw.baseBranch !== 'string')
          return err({ _tag: 'Configuration', message: 'propose_patch baseBranch must be a valid git branch name.' })
        const trimmedBaseBranch = raw.baseBranch.trim()
        if (!isValidGitBranchRef(trimmedBaseBranch))
          return err({ _tag: 'Configuration', message: 'propose_patch baseBranch must be a valid git branch ref (non-empty, max 200 chars, no leading "-", "..", whitespace, control chars, "~^:?*[\\", "@{", or trailing ".", ".lock", "/").' })
        baseBranch = trimmedBaseBranch
      }
      if (raw.draft !== undefined && typeof raw.draft !== 'boolean')
        return err({ _tag: 'Configuration', message: 'propose_patch draft must be boolean.' })
      if (raw.targetPrNumber !== undefined && !isPositiveInt(raw.targetPrNumber))
        return err({ _tag: 'Configuration', message: 'propose_patch targetPrNumber must be a positive integer.' })
      if (raw.targetPrNumber !== undefined && baseBranch !== undefined)
        return err({ _tag: 'Configuration', message: 'propose_patch cannot specify both baseBranch and targetPrNumber.' })
      return ok({
        type: 'propose_patch',
        title: raw.title.trim(),
        body: raw.body,
        diff: raw.diff,
        ...(raw.branchName !== undefined ? { branchName: raw.branchName.trim() } : {}),
        ...(baseBranch !== undefined ? { baseBranch } : {}),
        ...(raw.draft !== undefined ? { draft: raw.draft } : {}),
        ...(raw.targetPrNumber !== undefined ? { targetPrNumber: raw.targetPrNumber } : {}),
      })
    }
    case 'create_issue': {
      if (!isNonEmptyString(raw.title, 256) || typeof raw.body !== 'string' || raw.body.length > 65_536)
        return err({ _tag: 'Configuration', message: 'create_issue requires title and body.' })
      let labels: string[] | undefined
      if (raw.labels !== undefined) {
        if (!Array.isArray(raw.labels) || raw.labels.length > 20 || raw.labels.some(x => !isNonEmptyString(x, 64)))
          return err({ _tag: 'Configuration', message: 'create_issue labels must be an array of strings.' })
        labels = raw.labels.map(x => (x as string).trim())
      }
      return ok({
        type: 'create_issue',
        title: raw.title.trim(),
        body: raw.body,
        ...(labels !== undefined ? { labels } : {}),
      })
    }
    case 'upsert_issue': {
      if (typeof raw.stateKey !== 'string')
        return err({ _tag: 'Configuration', message: 'upsert_issue requires a valid stateKey.' })
      const stateKey = normalizeStateKey(raw.stateKey)
      if (!isValidStateKey(stateKey))
        return err({ _tag: 'Configuration', message: 'upsert_issue requires a valid stateKey.' })
      if (!isNonEmptyString(raw.title, 256) || typeof raw.body !== 'string' || raw.body.length > 65_536)
        return err({ _tag: 'Configuration', message: 'upsert_issue requires title and body.' })
      if (raw.state !== undefined && raw.state !== 'open' && raw.state !== 'closed')
        return err({ _tag: 'Configuration', message: 'upsert_issue state must be open or closed.' })
      let labels: string[] | undefined
      if (raw.labels !== undefined) {
        if (!Array.isArray(raw.labels) || raw.labels.length > 20 || raw.labels.some(x => !isNonEmptyString(x, 64)))
          return err({ _tag: 'Configuration', message: 'upsert_issue labels must be an array of strings.' })
        labels = raw.labels.map(x => (x as string).trim())
      }
      return ok({
        type: 'upsert_issue',
        stateKey,
        title: raw.title.trim(),
        body: raw.body,
        ...(raw.state !== undefined ? { state: raw.state } : {}),
        ...(labels !== undefined ? { labels } : {}),
      })
    }
    case 'reply_review_comment': {
      if (!isPositiveInt(raw.prNumber))
        return err({ _tag: 'Configuration', message: 'reply_review_comment requires a positive prNumber.' })
      if (!isPositiveInt(raw.commentId, Number.MAX_SAFE_INTEGER))
        return err({ _tag: 'Configuration', message: 'reply_review_comment requires a positive commentId.' })
      if (!isNonEmptyString(raw.body, 65_536))
        return err({ _tag: 'Configuration', message: 'reply_review_comment requires a non-empty body up to 65536 chars.' })
      return ok({
        type: 'reply_review_comment',
        prNumber: raw.prNumber,
        commentId: raw.commentId,
        body: raw.body,
        ...parseReplyAnswer(raw),
      })
    }
    case 'enable_auto_merge': {
      if (!isPositiveInt(raw.prNumber))
        return err({ _tag: 'Configuration', message: 'enable_auto_merge requires a positive prNumber.' })
      if (raw.mergeMethod !== undefined && raw.mergeMethod !== 'SQUASH' && raw.mergeMethod !== 'MERGE' && raw.mergeMethod !== 'REBASE')
        return err({ _tag: 'Configuration', message: 'enable_auto_merge mergeMethod must be SQUASH, MERGE, or REBASE.' })
      return ok({
        type: 'enable_auto_merge',
        prNumber: raw.prNumber,
        ...(raw.mergeMethod !== undefined ? { mergeMethod: raw.mergeMethod } : {}),
      })
    }
    case 'triage_issue': {
      if (!isPositiveInt(raw.issueNumber))
        return err({ _tag: 'Configuration', message: 'triage_issue requires a positive issueNumber.' })
      if (raw.outcome !== 'ready' && raw.outcome !== 'needs_info' && raw.outcome !== 'needs_spec' && raw.outcome !== 'duplicate')
        return err({ _tag: 'Configuration', message: 'triage_issue outcome must be ready, needs_info, needs_spec, or duplicate.' })
      if (raw.duplicateOf !== undefined && !isPositiveInt(raw.duplicateOf))
        return err({ _tag: 'Configuration', message: 'triage_issue duplicateOf must be a positive integer.' })
      let worth: ReviewWorthTier | undefined
      if (raw.worth !== undefined) {
        if (typeof raw.worth !== 'number' || !Number.isSafeInteger(raw.worth) || raw.worth < 0 || raw.worth > 5)
          return err({ _tag: 'Configuration', message: 'triage_issue worth must be an integer between 0 and 5.' })
        worth = raw.worth as ReviewWorthTier
      }
      let ease: ReviewWorthTier | undefined
      if (raw.ease !== undefined) {
        if (typeof raw.ease !== 'number' || !Number.isSafeInteger(raw.ease) || raw.ease < 0 || raw.ease > 5)
          return err({ _tag: 'Configuration', message: 'triage_issue ease must be an integer between 0 and 5.' })
        ease = raw.ease as ReviewWorthTier
      }
      let summary: string | undefined
      if (raw.summary !== undefined) {
        if (typeof raw.summary !== 'string' || raw.summary.length > 500)
          return err({ _tag: 'Configuration', message: 'triage_issue summary must be a string up to 500 chars.' })
        const trimmed = raw.summary.trim()
        if (trimmed.length > 0)
          summary = trimmed
      }
      let questions: string[] | undefined
      if (raw.questions !== undefined) {
        if (!Array.isArray(raw.questions) || raw.questions.length > 10 || raw.questions.some(x => !isNonEmptyString(x, 300)))
          return err({ _tag: 'Configuration', message: 'triage_issue questions must be an array of at most 10 non-empty strings up to 300 chars.' })
        questions = raw.questions.map(x => (x as string).trim())
      }
      let plan: string | undefined
      if (raw.plan !== undefined) {
        if (typeof raw.plan !== 'string' || raw.plan.length > 8_000)
          return err({ _tag: 'Configuration', message: 'triage_issue plan must be a string up to 8000 chars.' })
        const trimmed = raw.plan.trim()
        if (trimmed.length > 0)
          plan = trimmed
      }
      let labels: string[] | undefined
      if (raw.labels !== undefined) {
        if (!Array.isArray(raw.labels) || raw.labels.length > 20 || raw.labels.some(x => !isNonEmptyString(x, 64)))
          return err({ _tag: 'Configuration', message: 'triage_issue labels must be an array of at most 20 non-empty strings up to 64 chars.' })
        labels = raw.labels.map(x => (x as string).trim())
      }
      if (raw.showImplementCheckbox !== undefined && typeof raw.showImplementCheckbox !== 'boolean')
        return err({ _tag: 'Configuration', message: 'triage_issue showImplementCheckbox must be boolean.' })
      return ok({
        type: 'triage_issue',
        issueNumber: raw.issueNumber,
        outcome: raw.outcome,
        ...(raw.duplicateOf !== undefined ? { duplicateOf: raw.duplicateOf } : {}),
        ...(worth !== undefined ? { worth } : {}),
        ...(ease !== undefined ? { ease } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(questions !== undefined ? { questions } : {}),
        ...(plan !== undefined ? { plan } : {}),
        ...(labels !== undefined ? { labels } : {}),
        ...(raw.showImplementCheckbox !== undefined ? { showImplementCheckbox: raw.showImplementCheckbox } : {}),
      })
    }
    case 'update_pr': {
      if (!isPositiveInt(raw.prNumber))
        return err({ _tag: 'Configuration', message: 'update_pr requires a positive prNumber.' })
      let title: string | undefined
      if (raw.title !== undefined) {
        if (!isNonEmptyString(raw.title, 256) || /[\r\n\0]/.test(raw.title))
          return err({ _tag: 'Configuration', message: 'update_pr title must be a single-line non-empty string up to 256 chars.' })
        title = raw.title.trim()
      }
      let body: string | undefined
      if (raw.body !== undefined) {
        if (!isNonEmptyString(raw.body, 65_536))
          return err({ _tag: 'Configuration', message: 'update_pr body must be a non-empty string up to 65536 chars.' })
        body = raw.body
      }
      if (title === undefined && body === undefined)
        return err({ _tag: 'Configuration', message: 'update_pr requires at least one of title or body.' })
      return ok({
        type: 'update_pr',
        prNumber: raw.prNumber,
        ...(title !== undefined ? { title } : {}),
        ...(body !== undefined ? { body } : {}),
      })
    }
    case 'report_harness_issue': {
      if (typeof raw.category !== 'string' || !VALID_HARNESS_ISSUE_CATEGORIES.has(raw.category as HarnessIssueCategory))
        return err({ _tag: 'Configuration', message: 'report_harness_issue category must be missing_file, tool_failure, credential, sandbox, config, or other.' })
      if (!isNonEmptyString(raw.summary, 500))
        return err({ _tag: 'Configuration', message: 'report_harness_issue summary must be a non-empty string up to 500 chars.' })
      let details: string | undefined
      if (raw.details !== undefined) {
        if (typeof raw.details !== 'string' || raw.details.length > 4_000)
          return err({ _tag: 'Configuration', message: 'report_harness_issue details must be a string up to 4000 chars.' })
        const trimmed = raw.details.trim()
        if (trimmed.length > 0)
          details = trimmed
      }
      return ok({
        type: 'report_harness_issue',
        category: raw.category as HarnessIssueCategory,
        summary: raw.summary.trim(),
        ...(details !== undefined ? { details } : {}),
      })
    }
    default:
      return err({ _tag: 'Configuration', message: `Unsupported proposal type: ${raw.type}.` })
  }
}

export function parseJobSpec(raw: unknown): Result<JobSpec, TaskFailure> {
  if (!isPlainObject(raw))
    return err({ _tag: 'Configuration', message: 'Job spec must be a JSON object.' })

  if (typeof raw.id !== 'string' || !JOB_ID_PATTERN.test(raw.id))
    return err({ _tag: 'Configuration', message: 'Job id must be 4 to 128 alphanumeric, underscore, or hyphen characters.' })

  if (!isPlainObject(raw.repo))
    return err({ _tag: 'Configuration', message: 'Job spec requires a repo object.' })
  if (typeof raw.repo.owner !== 'string' || !OWNER_PATTERN.test(raw.repo.owner))
    return err({ _tag: 'Configuration', message: 'Invalid repo.owner.' })
  if (typeof raw.repo.name !== 'string' || !REPO_NAME_PATTERN.test(raw.repo.name) || ['.', '..'].includes(raw.repo.name))
    return err({ _tag: 'Configuration', message: 'Invalid repo.name.' })
  if (typeof raw.repo.headSha !== 'string' || !SHA_PATTERN.test(raw.repo.headSha))
    return err({ _tag: 'Configuration', message: 'Invalid repo.headSha.' })
  if (raw.repo.baseRef !== undefined && !isNonEmptyString(raw.repo.baseRef, 256))
    return err({ _tag: 'Configuration', message: 'Invalid repo.baseRef.' })
  if (raw.repo.prNumber !== undefined && !isPositiveInt(raw.repo.prNumber))
    return err({ _tag: 'Configuration', message: 'Invalid repo.prNumber.' })
  if (raw.repo.issueNumber !== undefined && !isPositiveInt(raw.repo.issueNumber))
    return err({ _tag: 'Configuration', message: 'Invalid repo.issueNumber.' })

  if (typeof raw.trigger !== 'string' || !VALID_TRIGGERS.has(raw.trigger as JobTrigger))
    return err({ _tag: 'Configuration', message: 'Invalid job trigger.' })
  if (typeof raw.trustTier !== 'string' || !VALID_TRUST_TIERS.has(raw.trustTier as TrustTier))
    return err({ _tag: 'Configuration', message: 'trustTier must be untrusted or trusted.' })
  if (!isNonEmptyString(raw.prompt, MAX_PROMPT_CHARS))
    return err({ _tag: 'Configuration', message: 'Job prompt must be a non-empty string.' })
  if (raw.snapshotUrl !== undefined && !isNonEmptyString(raw.snapshotUrl, 2048))
    return err({ _tag: 'Configuration', message: 'Invalid snapshotUrl.' })

  const backend = raw.backend ?? 'auto'
  if (typeof backend !== 'string' || !VALID_BACKENDS.has(backend as AgentBackend))
    return err({ _tag: 'Configuration', message: 'Invalid agent backend.' })
  if (raw.model !== undefined && !isNonEmptyString(raw.model, 128))
    return err({ _tag: 'Configuration', message: 'Invalid model.' })
  let modelTier: ModelTier | undefined
  if (raw.modelTier !== undefined) {
    if (typeof raw.modelTier !== 'string' || !VALID_MODEL_TIERS.has(raw.modelTier as ModelTier))
      return err({ _tag: 'Configuration', message: `Invalid modelTier. Expected one of: ${MODEL_TIERS.join(', ')}.` })
    modelTier = raw.modelTier as ModelTier
  }

  if (!Array.isArray(raw.allowedOutputs) || raw.allowedOutputs.length === 0 || raw.allowedOutputs.length > VALID_SAFE_OUTPUTS.size)
    return err({ _tag: 'Configuration', message: 'allowedOutputs must be a non-empty array of SafeOutputType.' })
  const allowedOutputs: SafeOutputType[] = []
  for (const item of raw.allowedOutputs) {
    if (typeof item !== 'string' || !VALID_SAFE_OUTPUTS.has(item as SafeOutputType))
      return err({ _tag: 'Configuration', message: `Unsupported allowedOutput: ${String(item)}.` })
    if (!allowedOutputs.includes(item as SafeOutputType))
      allowedOutputs.push(item as SafeOutputType)
  }

  let allowedTools: string[] | undefined
  if (raw.allowedTools !== undefined) {
    if (!Array.isArray(raw.allowedTools) || raw.allowedTools.length > MAX_ALLOWED_TOOLS)
      return err({ _tag: 'Configuration', message: `allowedTools must be an array of at most ${MAX_ALLOWED_TOOLS} tool names.` })
    const parsedTools: string[] = []
    for (const item of raw.allowedTools) {
      if (typeof item !== 'string' || !TOOL_NAME_PATTERN.test(item))
        return err({ _tag: 'Configuration', message: `Invalid allowedTool name: ${String(item)}.` })
      if (!parsedTools.includes(item))
        parsedTools.push(item)
    }
    allowedTools = clampAllowedToolsForTrustTier(parsedTools, raw.trustTier as TrustTier)
  }

  let toolDescriptors: ToolDescriptor[] | undefined
  if (raw.toolDescriptors !== undefined) {
    const parsedDescriptors = parseToolDescriptors(raw.toolDescriptors)
    if (parsedDescriptors._tag === 'Err')
      return parsedDescriptors
    toolDescriptors = clampToolDescriptorsForTrustTier(parsedDescriptors.value, allowedTools, raw.trustTier as TrustTier)
  }

  if (!isPlainObject(raw.limits) || !isPositiveInt(raw.limits.timeoutSec, 7200))
    return err({ _tag: 'Configuration', message: 'limits.timeoutSec must be between 1 and 7200.' })
  if (raw.limits.maxTurns !== undefined && !isPositiveInt(raw.limits.maxTurns, 100))
    return err({ _tag: 'Configuration', message: 'limits.maxTurns must be between 1 and 100.' })
  if (raw.limits.maxVerifyRounds !== undefined && !isNonNegativeInt(raw.limits.maxVerifyRounds, 5))
    return err({ _tag: 'Configuration', message: 'limits.maxVerifyRounds must be between 0 and 5.' })
  if (raw.limits.maxToolCalls !== undefined && !isPositiveInt(raw.limits.maxToolCalls, 100))
    return err({ _tag: 'Configuration', message: 'limits.maxToolCalls must be between 1 and 100.' })

  if (raw.priority !== undefined && (typeof raw.priority !== 'number' || !Number.isSafeInteger(raw.priority) || raw.priority < -1000 || raw.priority > 1000))
    return err({ _tag: 'Configuration', message: 'priority must be an integer between -1000 and 1000.' })
  if (raw.idempotencyKey !== undefined && !isNonEmptyString(raw.idempotencyKey, 256))
    return err({ _tag: 'Configuration', message: 'Invalid idempotencyKey.' })
  if (raw.metadata !== undefined && (!isPlainObject(raw.metadata) || !isJsonValue(raw.metadata)))
    return err({ _tag: 'Configuration', message: 'metadata must be a JSON object.' })

  return ok({
    id: raw.id,
    repo: {
      owner: raw.repo.owner,
      name: raw.repo.name,
      headSha: raw.repo.headSha,
      ...(raw.repo.baseRef !== undefined ? { baseRef: raw.repo.baseRef } : {}),
      ...(raw.repo.prNumber !== undefined ? { prNumber: raw.repo.prNumber } : {}),
      ...(raw.repo.issueNumber !== undefined ? { issueNumber: raw.repo.issueNumber } : {}),
    },
    trigger: raw.trigger as JobTrigger,
    trustTier: raw.trustTier as TrustTier,
    prompt: raw.prompt,
    ...(raw.snapshotUrl !== undefined ? { snapshotUrl: raw.snapshotUrl } : {}),
    backend: backend as AgentBackend,
    ...(raw.model !== undefined ? { model: raw.model.trim() } : {}),
    ...(modelTier !== undefined ? { modelTier } : {}),
    allowedOutputs,
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    ...(toolDescriptors !== undefined ? { toolDescriptors } : {}),
    limits: {
      timeoutSec: raw.limits.timeoutSec,
      ...(raw.limits.maxTurns !== undefined ? { maxTurns: raw.limits.maxTurns } : {}),
      ...(raw.limits.maxVerifyRounds !== undefined ? { maxVerifyRounds: raw.limits.maxVerifyRounds } : {}),
      ...(raw.limits.maxToolCalls !== undefined ? { maxToolCalls: raw.limits.maxToolCalls } : {}),
    },
    ...(raw.priority !== undefined ? { priority: raw.priority } : {}),
    ...(raw.idempotencyKey !== undefined ? { idempotencyKey: raw.idempotencyKey } : {}),
    ...(raw.metadata !== undefined ? { metadata: raw.metadata as JsonObject } : {}),
    ...(raw.readsPartialReview === true ? { readsPartialReview: true } : {}),
    ...(raw.hasEarlierProblems === true ? { hasEarlierProblems: true } : {}),
    ...(raw.hasMemories === true ? { hasMemories: true } : {}),
  })
}

export function parseJobEventPayload(raw: unknown): Result<JobEventPayload, TaskFailure> {
  if (!isPlainObject(raw) || typeof raw.type !== 'string')
    return err({ _tag: 'Configuration', message: 'Job event must be an object with string type.' })

  switch (raw.type) {
    case 'job.queued': {
      if (!isNonEmptyString(raw.repo, 256) || typeof raw.trigger !== 'string' || !VALID_TRIGGERS.has(raw.trigger as JobTrigger) || typeof raw.trustTier !== 'string' || !VALID_TRUST_TIERS.has(raw.trustTier as TrustTier))
        return err({ _tag: 'Configuration', message: 'Invalid job.queued event.' })
      return ok({ type: 'job.queued', repo: raw.repo, trigger: raw.trigger as JobTrigger, trustTier: raw.trustTier as TrustTier })
    }
    case 'job.claimed': {
      if (!isNonEmptyString(raw.daemonId, 128) || typeof raw.backend !== 'string' || !VALID_CONCRETE_BACKENDS.has(raw.backend as ConcreteAgentBackend))
        return err({ _tag: 'Configuration', message: 'Invalid job.claimed event.' })
      if (raw.model !== undefined && !isNonEmptyString(raw.model, 128))
        return err({ _tag: 'Configuration', message: 'Invalid job.claimed model.' })
      return ok({
        type: 'job.claimed',
        daemonId: raw.daemonId,
        backend: raw.backend as ConcreteAgentBackend,
        ...(raw.model !== undefined ? { model: raw.model } : {}),
        ...(raw.checksEarlier === true ? { checksEarlier: true } : {}),
        ...(raw.asksEarlier === true ? { asksEarlier: true } : {}),
      })
    }
    case 'agent.log': {
      if ((raw.stream !== 'thought' && raw.stream !== 'tool' && raw.stream !== 'text' && raw.stream !== 'system') || typeof raw.summary !== 'string' || raw.summary.length > 8192)
        return err({ _tag: 'Configuration', message: 'Invalid agent.log event.' })
      return ok({ type: 'agent.log', stream: raw.stream, summary: raw.summary })
    }
    case 'job.proposal': {
      if (!isPositiveInt(raw.round, 20))
        return err({ _tag: 'Configuration', message: 'job.proposal requires positive round.' })
      const proposal = parseSafeOutputProposal(raw.proposal)
      if (proposal._tag === 'Err')
        return proposal
      return ok({ type: 'job.proposal', round: raw.round, proposal: proposal.value })
    }
    case 'job.round_ready': {
      if (!isPositiveInt(raw.round, 20))
        return err({ _tag: 'Configuration', message: 'job.round_ready requires positive round.' })
      if (raw.proposalCount !== undefined && !isNonNegativeInt(raw.proposalCount, 1000))
        return err({ _tag: 'Configuration', message: 'job.round_ready proposalCount must be a non-negative integer.' })
      return ok({
        type: 'job.round_ready',
        round: raw.round,
        ...(raw.proposalCount !== undefined ? { proposalCount: raw.proposalCount } : {}),
      })
    }
    case 'job.verify_result': {
      if (!isPositiveInt(raw.round, 20) || typeof raw.passed !== 'boolean' || typeof raw.outputTail !== 'string' || raw.outputTail.length > MAX_VERIFY_OUTPUT_CHARS)
        return err({ _tag: 'Configuration', message: 'Invalid job.verify_result event.' })
      if (raw.retryable !== undefined && typeof raw.retryable !== 'boolean')
        return err({ _tag: 'Configuration', message: 'job.verify_result retryable must be boolean.' })
      if (raw.passed && raw.retryable === false)
        return err({ _tag: 'Configuration', message: 'job.verify_result cannot set retryable: false when passed is true.' })
      return ok({
        type: 'job.verify_result',
        round: raw.round,
        passed: raw.passed,
        outputTail: raw.outputTail,
        ...(raw.retryable !== undefined ? { retryable: raw.retryable } : {}),
      })
    }
    case 'job.completed': {
      if (raw.status !== 'succeeded' && raw.status !== 'failed' && raw.status !== 'cancelled')
        return err({ _tag: 'Configuration', message: 'Invalid job.completed status.' })
      if (raw.failureReason !== undefined && (raw.status !== 'failed' || raw.failureReason !== 'provider_capacity'))
        return err({ _tag: 'Configuration', message: 'Invalid job.completed failure reason.' })
      if (raw.message !== undefined && (typeof raw.message !== 'string' || raw.message.length > 4096))
        return err({ _tag: 'Configuration', message: 'Invalid job.completed message.' })
      let usage: Usage | undefined
      if (raw.usage !== undefined) {
        if (!isPlainObject(raw.usage) || !isNonNegativeInt(raw.usage.inputTokens) || !isNonNegativeInt(raw.usage.outputTokens))
          return err({ _tag: 'Configuration', message: 'Invalid usage object.' })
        if (raw.usage.cachedInputTokens !== undefined && !isNonNegativeInt(raw.usage.cachedInputTokens))
          return err({ _tag: 'Configuration', message: 'Invalid cachedInputTokens.' })
        if (raw.usage.costUsd !== null && raw.usage.costUsd !== undefined && (typeof raw.usage.costUsd !== 'number' || !Number.isFinite(raw.usage.costUsd)))
          return err({ _tag: 'Configuration', message: 'Invalid costUsd.' })
        usage = {
          inputTokens: raw.usage.inputTokens,
          outputTokens: raw.usage.outputTokens,
          ...(raw.usage.cachedInputTokens !== undefined ? { cachedInputTokens: raw.usage.cachedInputTokens } : {}),
          costUsd: typeof raw.usage.costUsd === 'number' ? raw.usage.costUsd : null,
        }
      }
      return ok({
        type: 'job.completed',
        status: raw.status,
        ...(raw.failureReason !== undefined ? { failureReason: raw.failureReason } : {}),
        // These two and the rule files only inform. A bad value must never cost a job its last event.
        ...(raw.failureReason !== undefined && raw.limitConfirmed === true ? { limitConfirmed: true } : {}),
        ...(raw.failureReason !== undefined && typeof raw.retryAt === 'string' && ISO_TIME.test(raw.retryAt) ? { retryAt: raw.retryAt } : {}),
        ...(raw.message !== undefined ? { message: raw.message } : {}),
        ...(usage !== undefined ? { usage } : {}),
        ...(Array.isArray(raw.ruleFiles) ? { ruleFiles: raw.ruleFiles.filter(isRuleFile).slice(0, 20) } : {}),
      })
    }
    default:
      return err({ _tag: 'Configuration', message: `Unknown job event type: ${raw.type}.` })
  }
}

function parsePausedLanesField(raw: unknown, context: string): Result<ExecutionLane[], TaskFailure> {
  if (!Array.isArray(raw) || raw.length > 8)
    return err({ _tag: 'Configuration', message: `Invalid ${context} pausedLanes.` })
  const pausedLanes: ExecutionLane[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !VALID_EXECUTION_LANES.has(item as ExecutionLane))
      return err({ _tag: 'Configuration', message: `Invalid ${context} pausedLanes entry.` })
    if (!pausedLanes.includes(item as ExecutionLane))
      pausedLanes.push(item as ExecutionLane)
  }
  return ok(pausedLanes)
}

function parsePauseReasonField(raw: unknown, context: string): Result<string | undefined, TaskFailure> {
  if (raw === undefined)
    return ok(undefined)
  if (!isNonEmptyString(raw, 256))
    return err({ _tag: 'Configuration', message: `Invalid ${context} pauseReason.` })
  return ok(raw.trim())
}

export function parseDaemonFrame(raw: unknown): Result<DaemonToRelayFrame, TaskFailure> {
  if (!isPlainObject(raw))
    return err({ _tag: 'Configuration', message: 'Daemon frame must be an object with _tag.' })
  if (raw._tag === 'ToolRequest' || (raw._tag === undefined && raw.type === 'tool.request'))
    return parseToolRequestFrame(raw)
  if (typeof raw._tag !== 'string')
    return err({ _tag: 'Configuration', message: 'Daemon frame must be an object with _tag.' })

  switch (raw._tag) {
    case 'DaemonHello': {
      if (raw.version !== 1 || !isNonEmptyString(raw.token, 4096) || !isNonEmptyString(raw.daemonId, 128))
        return err({ _tag: 'Configuration', message: 'Invalid DaemonHello frame.' })
      const maxConcurrency = raw.maxConcurrency === undefined ? 1 : raw.maxConcurrency
      if (!isPositiveInt(maxConcurrency, 64))
        return err({ _tag: 'Configuration', message: 'Invalid DaemonHello frame.' })
      if (raw.instanceId !== undefined && !isNonEmptyString(raw.instanceId, 128))
        return err({ _tag: 'Configuration', message: 'Invalid DaemonHello instanceId.' })
      if (raw.hostname !== undefined && !isNonEmptyString(raw.hostname, 256))
        return err({ _tag: 'Configuration', message: 'Invalid DaemonHello hostname.' })
      const drivers = parseDriverStatuses(raw.drivers)
      if (drivers._tag === 'Err')
        return drivers
      let activeJobIds: string[] | undefined
      if (raw.activeJobIds !== undefined) {
        if (!Array.isArray(raw.activeJobIds) || raw.activeJobIds.length > 64)
          return err({ _tag: 'Configuration', message: 'Invalid DaemonHello activeJobIds.' })
        const seen = new Set<string>()
        const parsedIds: string[] = []
        for (const item of raw.activeJobIds) {
          if (!isNonEmptyString(item, 128))
            return err({ _tag: 'Configuration', message: 'Invalid DaemonHello activeJobIds entry.' })
          const trimmed = item.trim()
          if (!seen.has(trimmed)) {
            seen.add(trimmed)
            parsedIds.push(trimmed)
          }
        }
        activeJobIds = parsedIds
      }
      if (raw.draining !== undefined && typeof raw.draining !== 'boolean')
        return err({ _tag: 'Configuration', message: 'Invalid DaemonHello draining.' })
      let priority: number | undefined
      if (raw.priority !== undefined) {
        if (typeof raw.priority !== 'number' || !Number.isSafeInteger(raw.priority) || raw.priority < -1000 || raw.priority > 1000)
          return err({ _tag: 'Configuration', message: 'Invalid DaemonHello priority.' })
        priority = raw.priority
      }
      let tags: string[] | undefined
      if (raw.tags !== undefined) {
        if (!Array.isArray(raw.tags) || raw.tags.length > 32)
          return err({ _tag: 'Configuration', message: 'Invalid DaemonHello tags.' })
        const seenTags = new Set<string>()
        const parsedTags: string[] = []
        for (const item of raw.tags) {
          if (typeof item !== 'string')
            return err({ _tag: 'Configuration', message: 'Invalid DaemonHello tags entry.' })
          const trimmed = item.trim().toLowerCase()
          if (!/^[a-z0-9][\w.:-]{0,63}$/i.test(trimmed))
            return err({ _tag: 'Configuration', message: 'Invalid DaemonHello tags entry.' })
          if (!seenTags.has(trimmed)) {
            seenTags.add(trimmed)
            parsedTags.push(trimmed)
          }
        }
        tags = parsedTags
      }
      let repos: string[] | undefined
      if (raw.repos !== undefined) {
        if (!Array.isArray(raw.repos) || raw.repos.length > 128)
          return err({ _tag: 'Configuration', message: 'Invalid DaemonHello repos.' })
        const seenRepos = new Set<string>()
        const parsedRepos: string[] = []
        for (const item of raw.repos) {
          if (typeof item !== 'string')
            return err({ _tag: 'Configuration', message: 'Invalid DaemonHello repos entry.' })
          const trimmed = item.trim().toLowerCase()
          if (!/^[a-z0-9][a-z0-9-]{0,38}\/(?:\*|[\w.-]{1,100})$/i.test(trimmed))
            return err({ _tag: 'Configuration', message: 'Invalid DaemonHello repos entry.' })
          if (!seenRepos.has(trimmed)) {
            seenRepos.add(trimmed)
            parsedRepos.push(trimmed)
          }
        }
        repos = parsedRepos
      }
      let activeJobTokens: Record<string, string> | undefined
      if (raw.activeJobTokens !== undefined) {
        if (!isPlainObject(raw.activeJobTokens))
          return err({ _tag: 'Configuration', message: 'Invalid DaemonHello activeJobTokens.' })
        const entries = Object.entries(raw.activeJobTokens)
        if (entries.length > 64)
          return err({ _tag: 'Configuration', message: 'Invalid DaemonHello activeJobTokens.' })
        const parsedTokens: Record<string, string> = {}
        for (const [jobIdKey, tokenVal] of entries) {
          if (!JOB_ID_PATTERN.test(jobIdKey) || !isNonEmptyString(tokenVal, 256))
            return err({ _tag: 'Configuration', message: 'Invalid DaemonHello activeJobTokens entry.' })
          parsedTokens[jobIdKey] = tokenVal.trim()
        }
        activeJobTokens = parsedTokens
      }
      let laneLimits: DaemonLaneLimits | undefined
      if (raw.laneLimits !== undefined) {
        if (!isPlainObject(raw.laneLimits))
          return err({ _tag: 'Configuration', message: 'Invalid DaemonHello laneLimits.' })
        const parsedLaneLimits: DaemonLaneLimits = {}
        for (const [laneKey, limitVal] of Object.entries(raw.laneLimits)) {
          if (!VALID_EXECUTION_LANES.has(laneKey as ExecutionLane))
            return err({ _tag: 'Configuration', message: 'Invalid DaemonHello laneLimits key.' })
          if (limitVal === undefined)
            continue
          if (!isPositiveInt(limitVal, 64))
            return err({ _tag: 'Configuration', message: 'Invalid DaemonHello laneLimits value.' })
          parsedLaneLimits[laneKey as ExecutionLane] = limitVal
        }
        if (parsedLaneLimits.review !== undefined || parsedLaneLimits.patch !== undefined)
          laneLimits = parsedLaneLimits
      }
      let pausedLanes: ExecutionLane[] | undefined
      if (raw.pausedLanes !== undefined) {
        const parsedPausedLanes = parsePausedLanesField(raw.pausedLanes, 'DaemonHello')
        if (parsedPausedLanes._tag === 'Err')
          return parsedPausedLanes
        pausedLanes = parsedPausedLanes.value
      }
      const pauseReason = parsePauseReasonField(raw.pauseReason, 'DaemonHello')
      if (pauseReason._tag === 'Err')
        return pauseReason
      return ok({
        _tag: 'DaemonHello',
        version: 1,
        token: raw.token,
        daemonId: raw.daemonId.trim(),
        ...(raw.instanceId !== undefined ? { instanceId: raw.instanceId.trim() } : {}),
        ...(raw.hostname !== undefined ? { hostname: raw.hostname.trim() } : {}),
        maxConcurrency,
        drivers: drivers.value,
        ...(activeJobIds !== undefined ? { activeJobIds } : {}),
        ...(activeJobTokens !== undefined ? { activeJobTokens } : {}),
        ...(raw.draining !== undefined ? { draining: raw.draining } : {}),
        ...(priority !== undefined ? { priority } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(repos !== undefined ? { repos } : {}),
        ...(laneLimits !== undefined ? { laneLimits } : {}),
        ...(pausedLanes !== undefined ? { pausedLanes } : {}),
        ...(pauseReason.value !== undefined ? { pauseReason: pauseReason.value } : {}),
      })
    }
    case 'DaemonDrain': {
      if (raw.reason !== undefined && !isNonEmptyString(raw.reason, 512))
        return err({ _tag: 'Configuration', message: 'Invalid DaemonDrain reason.' })
      return ok({
        _tag: 'DaemonDrain',
        ...(raw.reason !== undefined ? { reason: raw.reason.trim() } : {}),
      })
    }
    case 'DaemonLanes': {
      const pausedLanes = parsePausedLanesField(raw.pausedLanes, 'DaemonLanes')
      if (pausedLanes._tag === 'Err')
        return pausedLanes
      const pauseReason = parsePauseReasonField(raw.pauseReason, 'DaemonLanes')
      if (pauseReason._tag === 'Err')
        return pauseReason
      return ok({
        _tag: 'DaemonLanes',
        pausedLanes: pausedLanes.value,
        ...(pauseReason.value !== undefined ? { pauseReason: pauseReason.value } : {}),
      })
    }
    case 'DaemonJobRejected': {
      if (typeof raw.jobId !== 'string' || !JOB_ID_PATTERN.test(raw.jobId))
        return err({ _tag: 'Configuration', message: 'Invalid DaemonJobRejected jobId.' })
      if (raw.reason !== 'draining' && raw.reason !== 'at_capacity')
        return err({ _tag: 'Configuration', message: 'Invalid DaemonJobRejected reason.' })
      if (raw.lane !== undefined && (typeof raw.lane !== 'string' || !VALID_EXECUTION_LANES.has(raw.lane as ExecutionLane)))
        return err({ _tag: 'Configuration', message: 'Invalid DaemonJobRejected lane.' })
      return ok({
        _tag: 'DaemonJobRejected',
        jobId: raw.jobId,
        reason: raw.reason,
        ...(raw.lane !== undefined ? { lane: raw.lane as ExecutionLane } : {}),
      })
    }
    case 'DaemonEvent': {
      if (typeof raw.jobId !== 'string' || !JOB_ID_PATTERN.test(raw.jobId))
        return err({ _tag: 'Configuration', message: 'Invalid DaemonEvent jobId.' })
      if (raw.assignmentToken !== undefined && !isNonEmptyString(raw.assignmentToken, 256))
        return err({ _tag: 'Configuration', message: 'Invalid DaemonEvent assignmentToken.' })
      const event = parseJobEventPayload(raw.event)
      if (event._tag === 'Err')
        return event
      return ok({
        _tag: 'DaemonEvent',
        jobId: raw.jobId,
        ...(raw.assignmentToken !== undefined ? { assignmentToken: raw.assignmentToken.trim() } : {}),
        event: event.value,
      })
    }
    case 'DaemonPing': {
      if (typeof raw.ts !== 'number' || !Number.isFinite(raw.ts))
        return err({ _tag: 'Configuration', message: 'Invalid DaemonPing ts.' })
      return ok({ _tag: 'DaemonPing', ts: raw.ts })
    }
    case 'DaemonPong': {
      if (typeof raw.ts !== 'number' || !Number.isFinite(raw.ts))
        return err({ _tag: 'Configuration', message: 'Invalid DaemonPong ts.' })
      return ok({ _tag: 'DaemonPong', ts: raw.ts })
    }
    default:
      return err({ _tag: 'Configuration', message: `Unsupported daemon frame: ${raw._tag}.` })
  }
}

export function parseClientFrame(raw: unknown): Result<ClientToRelayFrame, TaskFailure> {
  if (!isPlainObject(raw))
    return err({ _tag: 'Configuration', message: 'Client frame must be an object with _tag.' })
  if (raw._tag === 'ToolResult' || (raw._tag === undefined && raw.type === 'tool.result'))
    return parseToolResultFrame(raw)
  if (typeof raw._tag !== 'string')
    return err({ _tag: 'Configuration', message: 'Client frame must be an object with _tag.' })

  switch (raw._tag) {
    case 'ClientSubscribe': {
      if (typeof raw.jobId !== 'string' || !JOB_ID_PATTERN.test(raw.jobId) || !isNonNegativeInt(raw.afterSeq))
        return err({ _tag: 'Configuration', message: 'Invalid ClientSubscribe frame.' })
      if (raw.cancelOnDisconnect !== undefined && typeof raw.cancelOnDisconnect !== 'boolean')
        return err({ _tag: 'Configuration', message: 'ClientSubscribe cancelOnDisconnect must be boolean.' })
      if (raw.supportsTools !== undefined && typeof raw.supportsTools !== 'boolean')
        return err({ _tag: 'Configuration', message: 'ClientSubscribe supportsTools must be boolean.' })
      if (raw.toolClientToken !== undefined && !isNonEmptyString(raw.toolClientToken, 256))
        return err({ _tag: 'Configuration', message: 'ClientSubscribe toolClientToken must be a non-empty string up to 256 chars.' })
      return ok({
        _tag: 'ClientSubscribe',
        jobId: raw.jobId,
        afterSeq: raw.afterSeq,
        ...(raw.cancelOnDisconnect !== undefined ? { cancelOnDisconnect: raw.cancelOnDisconnect } : {}),
        ...(raw.supportsTools !== undefined ? { supportsTools: raw.supportsTools } : {}),
        ...(raw.toolClientToken !== undefined ? { toolClientToken: raw.toolClientToken.trim() } : {}),
      })
    }
    case 'ClientVerifyResult': {
      if (typeof raw.jobId !== 'string' || !JOB_ID_PATTERN.test(raw.jobId) || !isPositiveInt(raw.round, 20) || typeof raw.passed !== 'boolean' || typeof raw.outputTail !== 'string' || raw.outputTail.length > MAX_VERIFY_OUTPUT_CHARS)
        return err({ _tag: 'Configuration', message: 'Invalid ClientVerifyResult frame.' })
      if (raw.retryable !== undefined && typeof raw.retryable !== 'boolean')
        return err({ _tag: 'Configuration', message: 'ClientVerifyResult retryable must be boolean.' })
      if (raw.passed && raw.retryable === false)
        return err({ _tag: 'Configuration', message: 'ClientVerifyResult cannot set retryable: false when passed is true.' })
      return ok({
        _tag: 'ClientVerifyResult',
        jobId: raw.jobId,
        round: raw.round,
        passed: raw.passed,
        outputTail: raw.outputTail,
        ...(raw.retryable !== undefined ? { retryable: raw.retryable } : {}),
      })
    }
    case 'ClientCancel': {
      if (typeof raw.jobId !== 'string' || !JOB_ID_PATTERN.test(raw.jobId) || !isNonEmptyString(raw.reason, 512))
        return err({ _tag: 'Configuration', message: 'Invalid ClientCancel frame.' })
      return ok({ _tag: 'ClientCancel', jobId: raw.jobId, reason: raw.reason })
    }
    case 'ClientPing': {
      if (typeof raw.ts !== 'number' || !Number.isFinite(raw.ts))
        return err({ _tag: 'Configuration', message: 'Invalid ClientPing ts.' })
      return ok({ _tag: 'ClientPing', ts: raw.ts })
    }
    default:
      return err({ _tag: 'Configuration', message: `Unsupported client frame: ${raw._tag}.` })
  }
}

export function parseRelayToClientFrame(raw: unknown): RelayToClientFrame | null {
  if (!isPlainObject(raw))
    return null
  if (raw._tag === 'ToolRequest' || (raw._tag === undefined && raw.type === 'tool.request')) {
    const parsedToolReq = parseToolRequestFrame(raw)
    return parsedToolReq._tag === 'Ok' ? parsedToolReq.value : null
  }
  if (typeof raw._tag !== 'string')
    return null

  switch (raw._tag) {
    case 'RelayEvent': {
      if (!isPlainObject(raw.event))
        return null
      const { seq, ts, jobId } = raw.event
      if (!isNonNegativeInt(seq) || typeof ts !== 'number' || !Number.isFinite(ts) || !isNonEmptyString(jobId, 128))
        return null
      const payload = parseJobEventPayload(raw.event)
      if (payload._tag === 'Err')
        return null
      return {
        _tag: 'RelayEvent',
        event: {
          ...payload.value,
          seq,
          ts,
          jobId,
        },
      }
    }
    case 'RelayReplayDone': {
      if (!isNonEmptyString(raw.jobId, 128) || !isNonNegativeInt(raw.lastSeq))
        return null
      if (typeof raw.state !== 'string' || !VALID_JOB_STATES.has(raw.state as JobState))
        return null
      if (raw.toolsBound !== undefined && typeof raw.toolsBound !== 'boolean')
        return null
      return {
        _tag: 'RelayReplayDone',
        jobId: raw.jobId,
        lastSeq: raw.lastSeq,
        state: raw.state as JobState,
        ...(raw.toolsBound !== undefined ? { toolsBound: raw.toolsBound } : {}),
      }
    }
    case 'RelayPong': {
      if (typeof raw.ts !== 'number' || !Number.isFinite(raw.ts))
        return null
      return { _tag: 'RelayPong', ts: raw.ts }
    }
    case 'RelayAck': {
      if (!isNonEmptyString(raw.jobId, 128))
        return null
      if (raw.kind === 'verify_result') {
        if (!isNonNegativeInt(raw.round) || raw.round < 1)
          return null
        return { _tag: 'RelayAck', jobId: raw.jobId, kind: 'verify_result', round: raw.round }
      }
      if (raw.kind === 'tool_result') {
        if (typeof raw.callId !== 'string' || !TOOL_CALL_ID_PATTERN.test(raw.callId))
          return null
        return { _tag: 'RelayAck', jobId: raw.jobId, kind: 'tool_result', callId: raw.callId }
      }
      return null
    }
    case 'RelayError': {
      if (typeof raw.message !== 'string')
        return null
      if (raw.jobId !== undefined && typeof raw.jobId !== 'string')
        return null
      return {
        _tag: 'RelayError',
        message: raw.message,
        ...(raw.jobId !== undefined ? { jobId: raw.jobId } : {}),
      }
    }
    default:
      return null
  }
}

export function isJsonSafe(value: unknown): value is JsonValue {
  return isJsonValue(value)
}
