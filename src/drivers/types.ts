import type { McpServerConfig } from '../profile.ts'
import type {
  ConcreteAgentBackend,
  DaemonDriverStatus,
  JobEventPayload,
  JobSpec,
  SafeOutputProposal,
  TrustTier,
} from '../protocol.ts'
import type { Result, TaskFailure, Usage } from '../types.ts'

export interface WorkspaceGitBaseline {
  /** Path to the sealed bare git directory stored outside workspaceDir (never mounted into sandboxes). */
  readonly gitDir: string
  /** Pinned baseline commit SHA created before the agent turn ran. */
  readonly baseSha: string
}

/**
 * - `keychain`: Claude Code asks Apple's `security` program for the login that it saved there.
 * - `token`: the person made a token with `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN.
 */
export type MacLogin = 'keychain' | 'token'

export interface DriverSandboxPaths {
  /** Writable workspace directory containing the unpacked stripped snapshot. */
  workspaceDir: string
  /** Read-only directory containing projected global rules and skills. */
  agentConfigDir: string
  /** Per-job writable ephemeral session directory mounted into sandboxes for multi-round verify resume. */
  sessionDir?: string
  /** Sealed external baseline git metadata when workspace diff auto-capture is enabled. */
  gitBaseline?: WorkspaceGitBaseline
  /** Optional path to a generated PreToolUse / path-guard hook or settings JSON. */
  guardScriptPath?: string
  /** Node.js program that runs the guard inside the sandbox. `node` means the one in a Docker image. */
  guardNodePath?: string
  /** The person's own login file, when it is mounted. The agent's tools must never read it. */
  loginFile?: string
  /** How Claude Code finds the person's own login on macOS. The agent's tools must never reach it. */
  macLogin?: MacLogin
  /** Optional path to strict MCP JSON config (populated only for trusted jobs with allowlisted MCPs). */
  mcpConfigPath?: string
  /** Effective allowlisted MCP servers for this job (empty for untrusted jobs). */
  mcps: Record<string, McpServerConfig>
  /** Optional wrapper function that wraps [binary, ...args] inside an OS sandbox (bwrap, seatbelt, or docker). */
  wrapCommand?: (command: string, args: string[], env: Record<string, string>) => {
    command: string
    args: string[]
    env: Record<string, string>
  }
}

export interface DriverToolBrokerConfig {
  url?: string
  socketPath?: string
  token: string
  allowedTools: readonly string[]
}

export interface DriverRunContext {
  job: JobSpec
  trustTier: TrustTier
  round: number
  model?: string
  systemPrompt: string
  userPrompt: string
  sandbox: DriverSandboxPaths
  toolBroker?: DriverToolBrokerConfig
  signal: AbortSignal
  onEvent: (event: JobEventPayload) => void
  onProcess?: (pid: number) => void
  /** The model that answers, as the agent names it. We can ask for "opus", and only the agent knows which one that is today. */
  onModel?: (model: string) => void
  /** Set by a route that reads the mark of a partial review. Others refuse a review that we cannot read in full. */
  allowPartialReview?: boolean
}

export interface DriverTurnResult {
  sessionId?: string
  proposals: SafeOutputProposal[]
  finalText: string
  usage?: Usage
  /** What the reviewer got each time that it opened the patch, with line numbers. Missing when the agent does not show that. */
  patchReads?: readonly string[]
}

export interface PriorVerifyFailure {
  round: number
  summary: string
}

export interface VerifyFeedback {
  round: number
  maxRounds?: number
  remainingSec?: number
  passed: boolean
  outputTail: string
  retryable?: boolean
  priorFailures?: readonly PriorVerifyFailure[]
}

export interface AgentDriver {
  readonly id: ConcreteAgentBackend
  /** Only one job can use this driver at a time, even across lanes. */
  readonly exclusive?: true
  probe: (signal?: AbortSignal) => Promise<DaemonDriverStatus>
  run: (ctx: DriverRunContext) => Promise<Result<DriverTurnResult, TaskFailure>>
  /** The provider's own code review, when it has one. It ignores our prompts and returns one `post_review`. */
  review?: (ctx: DriverRunContext) => Promise<Result<DriverTurnResult, TaskFailure>>
  resume: (
    ctx: DriverRunContext,
    sessionId: string,
    feedback: VerifyFeedback,
  ) => Promise<Result<DriverTurnResult, TaskFailure>>
}
