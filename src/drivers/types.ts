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

export interface DriverSandboxPaths {
  /** Writable workspace directory containing the unpacked stripped snapshot. */
  workspaceDir: string
  /** Read-only directory containing projected global rules and skills. */
  agentConfigDir: string
  /** Per-job writable ephemeral session directory mounted into sandboxes for multi-round verify resume. */
  sessionDir?: string
  /** True when workspaceDir was initialized with a sealed baseline git commit for auto diff capture. */
  hasBaselineGit?: boolean
  /** Optional path to a generated PreToolUse / path-guard hook or settings JSON. */
  guardScriptPath?: string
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
}

export interface DriverTurnResult {
  sessionId?: string
  proposals: SafeOutputProposal[]
  finalText: string
  usage?: Usage
}

export interface VerifyFeedback {
  round: number
  maxRounds?: number
  remainingSec?: number
  passed: boolean
  outputTail: string
}

export interface AgentDriver {
  readonly id: ConcreteAgentBackend
  probe: (signal?: AbortSignal) => Promise<DaemonDriverStatus>
  run: (ctx: DriverRunContext) => Promise<Result<DriverTurnResult, TaskFailure>>
  resume: (
    ctx: DriverRunContext,
    sessionId: string,
    feedback: VerifyFeedback,
  ) => Promise<Result<DriverTurnResult, TaskFailure>>
}
