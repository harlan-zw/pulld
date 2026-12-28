import type { DaemonProfile } from '../profile.ts'
import type { AgentBackend, ConcreteAgentBackend, DaemonDriverStatus } from '../protocol.ts'
import type { WrapProbe } from './codex.ts'
import type { AgentDriver } from './types.ts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createAgyDriver } from './agy.ts'
import { createClaudeDriver } from './claude.ts'
import { createCodexDriver } from './codex.ts'
import { createHttpDriver } from './http.ts'
import { createOpenCodeDriver } from './opencode.ts'
import { withPlainPrompts } from './plain-prompt.ts'

const execFileAsync = promisify(execFile)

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
  normalizeVerifyFailureSignature,
  parseProposalsFromText,
  summarizeVerifyFailure,
} from './proposals.ts'
export type { ProposalExtractionResult } from './proposals.ts'
export type {
  AgentDriver,
  DriverRunContext,
  DriverSandboxPaths,
  DriverTurnResult,
  PriorVerifyFailure,
  VerifyFeedback,
  WorkspaceGitBaseline,
} from './types.ts'

export type DockerBinaryProbeFn = (
  image: string,
  binary: string,
  signal?: AbortSignal,
) => Promise<{ ready: boolean, detail: string }>

export interface DefaultDriversOptions {
  env?: NodeJS.ProcessEnv
  profile?: Pick<DaemonProfile, 'defaultAgent' | 'driverOrder' | 'models'>
  /** True when the daemon runs jobs inside a per-job OS sandbox. */
  sandboxed?: boolean
  /** True only when `decideProviderAccess` lets Codex use the person's own login. */
  codexPlanLogin?: boolean
  /** Puts a Codex command into the sandbox that a review would get, for its probe. */
  wrapProbe?: WrapProbe
  /** Skip the no-shell `codex exec` self-probe during `probe()` and fail closed to trusted-only. */
  skipCodexNoShellProbe?: boolean
  /** When set (--sandbox docker), probe CLI drivers inside this Docker image instead of host PATH. */
  dockerImage?: string
  /** Optional probe override for testing Docker-backed driver probes. */
  probeDockerBinary?: DockerBinaryProbeFn
}

export async function probeBinaryInDockerImage(
  image: string,
  binary: string,
  signal?: AbortSignal,
): Promise<{ ready: boolean, detail: string }> {
  if (signal?.aborted)
    return { ready: false, detail: 'Probe cancelled.' }
  if (!/^[\w.-]+$/.test(binary))
    return { ready: false, detail: `Invalid binary name "${binary}".` }
  return execFileAsync(
    'docker',
    ['run', '--rm', '--entrypoint', '/bin/sh', image, '-c', `command -v ${binary}`],
    {
      encoding: 'utf8',
      timeout: 10_000,
      ...(signal ? { signal } : {}),
    },
  ).then(
    () => ({ ready: true, detail: `Available in Docker image ${image}.` }),
    () => ({ ready: false, detail: `Agent provider CLI "${binary}" not found in Docker image "${image}".` }),
  )
}

function withDockerImageProbe(
  driver: AgentDriver,
  dockerImage: string,
  env: NodeJS.ProcessEnv,
  probeFn: DockerBinaryProbeFn,
): AgentDriver {
  return {
    ...driver,
    async probe(signal?: AbortSignal): Promise<DaemonDriverStatus> {
      if (signal?.aborted)
        return { kind: driver.id, id: driver.id, ready: false, detail: 'Probe cancelled.' }
      if (driver.id === 'codex' && !env.OPENAI_API_KEY?.trim() && !env.CODEX_API_KEY?.trim()) {
        return {
          kind: 'codex',
          id: 'codex',
          ready: false,
          detail: 'Codex in a sandbox requires OPENAI_API_KEY or CODEX_API_KEY. Pulld does not copy host auth.json into job sandboxes.',
        }
      }
      const checked = await probeFn(dockerImage, driver.id, signal)
      return {
        kind: driver.id,
        id: driver.id,
        ready: checked.ready,
        detail: checked.detail,
        // Container-local loopback cannot reach the host read-only files MCP server.
        ...(driver.id === 'codex' && checked.ready ? { trustTiers: ['trusted'] } : {}),
      }
    },
  }
}

export function isHttpDriverEnabled(
  env: NodeJS.ProcessEnv | undefined = process.env,
  profile?: Pick<DaemonProfile, 'defaultAgent' | 'driverOrder' | 'models'>,
): boolean {
  if (env?.PULLD_HTTP_BASE_URL?.trim() || env?.OLLAMA_HOST?.trim())
    return true
  if (!profile)
    return false
  // The default order ranks HTTP last. Order alone does not configure an endpoint.
  return profile.defaultAgent === 'http' || Boolean(profile.models.http?.trim())
}

export function createDefaultDrivers(options?: DefaultDriversOptions): AgentDriver[] {
  const effectiveEnv = options?.env ?? process.env
  const driverOptions = options?.env !== undefined ? { env: options.env } : {}
  const dockerImage = options?.dockerImage?.trim()
  const probeFn = options?.probeDockerBinary ?? probeBinaryInDockerImage
  const cliDrivers: AgentDriver[] = [
    createClaudeDriver(driverOptions),
    createCodexDriver({
      ...driverOptions,
      ...(options?.wrapProbe ? { wrapProbe: options.wrapProbe } : {}),
      ...(options?.skipCodexNoShellProbe ? { skipNoShellProbe: true } : {}),
      ...(options?.codexPlanLogin ? { planLogin: true } : options?.sandboxed || dockerImage ? { sandboxed: true } : {}),
    }),
    createAgyDriver(driverOptions),
    createOpenCodeDriver(driverOptions),
  ]
  const drivers = dockerImage
    ? cliDrivers.map(driver => withDockerImageProbe(driver, dockerImage, effectiveEnv, probeFn))
    : cliDrivers
  if (isHttpDriverEnabled(effectiveEnv, options?.profile))
    drivers.push(createHttpDriver(driverOptions))
  return drivers.map(withPlainPrompts)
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
