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
  /** True when the login file is there only to read. Claude outside the sandbox renews it before the review. */
  loginIsReadOnly?: boolean
  /** How Claude Code finds the person's own login on macOS. The agent's tools must never reach it. */
  macLogin?: MacLogin
  /** Optional path to strict MCP JSON config (populated only for trusted jobs with allowlisted MCPs). */
  mcpConfigPath?: string
  /** Effective allowlisted MCP servers for this job (empty for untrusted jobs). */
  mcps: Record<string, McpServerConfig>
  /** True when a program that only reads can start with all files closed, except the ones that it needs. */
  closesFiles?: boolean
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
  /** True when this job may not spend a login of the owner. The agent program must then find none. */
  withoutLogin?: boolean
  signal: AbortSignal
  onEvent: (event: JobEventPayload) => void
  onProcess?: (pid: number) => void
  /** Set by a route that reads the mark of a partial review. Others refuse a review that we cannot read in full. */
  allowPartialReview?: boolean
}

export interface DriverTurnResult {
  sessionId?: string
  proposals: SafeOutputProposal[]
  finalText: string
  usage?: Usage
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
  probe: (signal?: AbortSignal) => Promise<DaemonDriverStatus>
  run: (ctx: DriverRunContext) => Promise<Result<DriverTurnResult, TaskFailure>>
  /** Ends when no work is left that a stop would break, such as the renewal of a login. The daemon waits for it. */
  finish?: () => Promise<void>
  /** The provider's own code review, when it has one. It ignores our prompts and returns one `post_review`. */
  review?: (ctx: DriverRunContext) => Promise<Result<DriverTurnResult, TaskFailure>>
  resume: (
    ctx: DriverRunContext,
    sessionId: string,
    feedback: VerifyFeedback,
  ) => Promise<Result<DriverTurnResult, TaskFailure>>
}
