import type { AgentDriver } from './drivers/types.ts'
import type { DaemonProfile } from './profile.ts'
import type { AgentBackend, ConcreteAgentBackend, DaemonDriverStatus } from './protocol.ts'
import type { SandboxBackend } from './sandbox.ts'
import type { Result } from './types.ts'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createDefaultDrivers, probeAllDrivers, selectReadyDriver } from './drivers/index.ts'
import { openCodeModelRemedy } from './model-tier.ts'
import { detectSandboxBackend, SEATBELT_SHELL_REASON, seatbeltTrustTiers } from './sandbox.ts'
import { err, ok } from './types.ts'

export function localProfilePath(env: NodeJS.ProcessEnv): string {
  const config = env.XDG_CONFIG_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.config')
  return env.PULLD_PROFILE?.trim() || join(config, 'pulld', 'profile.yaml')
}

interface ReadinessFailure {
  detail: string
  remedy: string
}

export function detectLocalSandbox(options: {
  platform?: NodeJS.Platform
  probeSandbox?: (command: string, args: string[]) => boolean
  unsafeNoSandbox?: boolean
  bwrapAvailable?: boolean
}): Result<SandboxBackend, ReadinessFailure> {
  const platform = options.bwrapAvailable === undefined ? options.platform ?? process.platform : 'linux'
  const probe = options.bwrapAvailable === undefined ? options.probeSandbox : () => options.bwrapAvailable === true
  const detected = detectSandboxBackend({
    platform,
    ...(probe ? { probeExec: probe } : {}),
    requested: options.unsafeNoSandbox === true ? 'none' : 'auto',
    unsafeNoSandbox: options.unsafeNoSandbox === true,
  })
  if (detected._tag === 'Ok')
    return detected
  return err({
    detail: 'Local reviews require a working OS sandbox.',
    remedy: platform === 'darwin'
      ? 'Check that sandbox-exec can run on this Mac.'
      : 'Install Bubblewrap on Linux or WSL2 and enable user namespaces.',
  })
}

interface LocalDriverOptions {
  env: NodeJS.ProcessEnv
  profile?: DaemonProfile
  model?: string
  platform?: NodeJS.Platform
  sandboxed: boolean
}

function onSeatbelt({ sandboxed, platform = process.platform }: Pick<LocalDriverOptions, 'sandboxed' | 'platform'>): boolean {
  return sandboxed && platform === 'darwin'
}

function providerRequirement(kind: ConcreteAgentBackend, options: LocalDriverOptions): string | undefined {
  const { env, profile, model, sandboxed } = options
  if (kind === 'http') {
    if (!(model ?? profile?.models.http ?? env.PULLD_HTTP_MODEL ?? env.OLLAMA_MODEL)?.trim())
      return 'Set PULLD_HTTP_MODEL or OLLAMA_MODEL to select a model.'
    return
  }
  if (kind === 'opencode') {
    const hasKey = env.ANTHROPIC_API_KEY?.trim() || env.OPENAI_API_KEY?.trim() || env.GOOGLE_GENERATIVE_AI_API_KEY?.trim() || env.OPENROUTER_API_KEY?.trim()
    if (sandboxed && !hasKey)
      return 'Sandboxed OpenCode requires ANTHROPIC_API_KEY, OPENAI_API_KEY, GOOGLE_GENERATIVE_AI_API_KEY, or OPENROUTER_API_KEY.'
    // A local review never sees the OpenCode settings of the person, with or without a sandbox.
    return openCodeModelRemedy(model ?? profile?.models.opencode ?? env.PULLD_OPENCODE_MODEL)
  }
  if (onSeatbelt(options) && !seatbeltTrustTiers(kind).includes('untrusted'))
    return `Pulldemon cannot review with ${kind === 'codex' ? 'Codex' : 'Antigravity'} on a Mac yet, because ${SEATBELT_SHELL_REASON}`
  // Codex checks its own sandbox requirements in its probe.
  if (!sandboxed || kind === 'codex')
    return
  return `The local review sandbox cannot use ${kind === 'claude' ? 'Claude Code' : 'Antigravity'} host logins.`
}

export function createLocalReviewDrivers(options: LocalDriverOptions): AgentDriver[] {
  return createDefaultDrivers(options).map((driver) => {
    const detail = providerRequirement(driver.id, options)
    if (!detail)
      return driver
    return {
      ...driver,
      probe: async () => ({ kind: driver.id, id: driver.id, ready: false, detail }),
    }
  })
}

export async function probeLocalReview(options: LocalDriverOptions & {
  profile: DaemonProfile
  drivers?: readonly AgentDriver[]
  requested?: AgentBackend
  signal?: AbortSignal
}): Promise<{ statuses: DaemonDriverStatus[], selection: Result<AgentDriver, ReadinessFailure> }> {
  const drivers = options.drivers ?? createLocalReviewDrivers(options)
  const statuses = await probeAllDrivers(drivers, options.signal)
  const requested = options.requested ?? options.profile.defaultAgent
  const selected = selectReadyDriver(drivers, statuses, requested, options.profile.driverOrder)
  if (selected)
    return { statuses, selection: ok(selected) }

  const alternative = statuses.find(driver => driver.ready)
  const problem = statuses.find(driver => driver.kind === requested)?.detail
  const detail = requested === 'auto'
    ? 'No configured agent provider is ready for a local review.'
    : `The agent provider "${requested}" is unavailable. ${problem ?? ''}`.trim()
  const openCodeRemedy = openCodeModelRemedy(options.model ?? options.profile.models.opencode ?? options.env.PULLD_OPENCODE_MODEL)
  const remedy = alternative
    ? `Run "pulld review --driver ${alternative.kind}" or update your profile.`
    : requested === 'http'
      ? 'Check PULLD_HTTP_BASE_URL and PULLD_HTTP_MODEL for the HTTP provider.'
      : onSeatbelt(options)
        ? 'Start Ollama and set PULLD_HTTP_MODEL. Then run "npx pulldemon review --driver http". Or configure OpenCode with OPENAI_API_KEY and PULLD_OPENCODE_MODEL, which nobody has tested on a Mac yet.'
        : openCodeRemedy && statuses.some(driver => driver.detail === openCodeRemedy)
          ? `To use OpenCode: ${openCodeRemedy}`
          : 'Configure Codex or OpenCode with OPENAI_API_KEY locally, or select a local model with "pulld review --driver http".'
  return { statuses, selection: err({ detail, remedy }) }
}
