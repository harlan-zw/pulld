import type { DaemonProfile } from '../profile.ts'
import type { AgentBackend, ConcreteAgentBackend, DaemonDriverStatus } from '../protocol.ts'
import type { AgentDriver } from './types.ts'
import { createAgyDriver } from './agy.ts'
import { createClaudeDriver } from './claude.ts'
import { createCodexDriver } from './codex.ts'
import { createHttpDriver } from './http.ts'
import { createOpenCodeDriver } from './opencode.ts'

export { claudeEnvironment } from '../claude-environment.ts'
export { checkClaudeAuthentication, withClaudeReadiness } from '../claude-readiness.ts'
export type { ClaudeAuthenticationOptions } from '../claude-readiness.ts'
export { createAgyDriver } from './agy.ts'
export type { AgyDriverOptions } from './agy.ts'
export { createClaudeDriver } from './claude.ts'
export type { ClaudeDriverOptions } from './claude.ts'
export { createCodexDriver } from './codex.ts'
export type { CodexDriverOptions } from './codex.ts'
export { createHttpDriver } from './http.ts'
export type { HttpDriverOptions } from './http.ts'
export { createOpenCodeDriver } from './opencode.ts'
export type { OpenCodeDriverOptions } from './opencode.ts'
export {
  buildDriverSystemPrompt,
  containsRawProposalsPayload,
  extractProposalsFromText,
  formatToolSignature,
  formatVerifyFeedbackPrompt,
  MALFORMED_PROPOSALS_DIAGNOSTIC,
  parseProposalsFromText,
} from './proposals.ts'
export type { ProposalExtractionResult } from './proposals.ts'
export type {
  AgentDriver,
  DriverRunContext,
  DriverSandboxPaths,
  DriverTurnResult,
  VerifyFeedback,
  WorkspaceGitBaseline,
} from './types.ts'

export interface DefaultDriversOptions {
  env?: NodeJS.ProcessEnv
  profile?: Pick<DaemonProfile, 'defaultAgent' | 'driverOrder' | 'models'>
  /** True when the daemon runs jobs inside a per-job OS sandbox. */
  sandboxed?: boolean
}

export function isHttpDriverEnabled(
  env: NodeJS.ProcessEnv | undefined = process.env,
  profile?: Pick<DaemonProfile, 'defaultAgent' | 'driverOrder' | 'models'>,
): boolean {
  if (env?.PULLD_HTTP_BASE_URL?.trim() || env?.OLLAMA_HOST?.trim())
    return true
  if (!profile)
    return false
  return (
    profile.defaultAgent === 'http'
    || profile.driverOrder.includes('http')
    || Boolean(profile.models.http?.trim())
  )
}

export function createDefaultDrivers(options?: DefaultDriversOptions): AgentDriver[] {
  const effectiveEnv = options?.env ?? process.env
  const driverOptions = options?.env !== undefined ? { env: options.env } : {}
  const drivers: AgentDriver[] = [
    createClaudeDriver(driverOptions),
    createCodexDriver({
      ...driverOptions,
      ...(options?.sandboxed ? { sandboxed: true } : {}),
    }),
    createAgyDriver(driverOptions),
    createOpenCodeDriver(driverOptions),
  ]
  if (isHttpDriverEnabled(effectiveEnv, options?.profile))
    drivers.push(createHttpDriver(driverOptions))
  return drivers
}

export async function probeAllDrivers(
  drivers: readonly AgentDriver[],
  signal?: AbortSignal,
): Promise<DaemonDriverStatus[]> {
  return Promise.all(
    drivers.map(driver =>
      driver.probe(signal).catch((error: unknown): DaemonDriverStatus => ({
        kind: driver.id,
        id: driver.id,
        ready: false,
        detail: error instanceof Error ? error.message : 'Driver probe failed.',
      })),
    ),
  )
}

export function selectReadyDriver(
  drivers: readonly AgentDriver[],
  statuses: readonly DaemonDriverStatus[],
  requested: AgentBackend,
  order: readonly ConcreteAgentBackend[],
): AgentDriver | null {
  const driverById = new Map<ConcreteAgentBackend, AgentDriver>()
  for (const driver of drivers)
    driverById.set(driver.id, driver)

  const readyKinds = new Set<ConcreteAgentBackend>()
  for (const status of statuses) {
    if (status.ready)
      readyKinds.add(status.kind)
  }

  if (requested !== 'auto') {
    if (!readyKinds.has(requested))
      return null
    return driverById.get(requested) ?? null
  }

  for (const kind of order) {
    if (!readyKinds.has(kind))
      continue
    const driver = driverById.get(kind)
    if (driver)
      return driver
  }

  return null
}
