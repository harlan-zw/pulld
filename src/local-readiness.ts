import type { AgentDriver } from './drivers/types.ts'
import type { DaemonProfile } from './profile.ts'
import type { AgentBackend, ConcreteAgentBackend, DaemonDriverStatus } from './protocol.ts'
import type { SandboxBackend } from './sandbox.ts'
import type { ProviderAccess, ProviderCredential } from './trust.ts'
import type { Result } from './types.ts'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createDefaultDrivers, probeAllDrivers, selectReadyDriver } from './drivers/index.ts'
import { openCodeModelRemedy } from './model-tier.ts'
import { detectSandboxBackend, SEATBELT_SHELL_REASON, seatbeltTrustTiers } from './sandbox.ts'
import { readReviewMachine } from './trust-facts.ts'
import { decideProviderAccess } from './trust.ts'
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
  /** Which credentials may review this change. Comes from `decideProviderAccess`. */
  access: ProviderAccess
}

/** Access for a person's own edits. Setup commands ask before any change exists. */
export function ownEditsAccess(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): ProviderAccess {
  return decideProviderAccess({
    change: { _tag: 'LocalChange' },
    person: { mineIds: [], mineOnPublicRepos: false, allowKeyFor: [], profilePath: localProfilePath(env) },
    machine: readReviewMachine(env, platform === 'darwin' ? 'seatbelt' : 'bwrap'),
  })
}

const OPENCODE_KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'OPENROUTER_API_KEY']

function hasLoopbackEndpoint(env: NodeJS.ProcessEnv): boolean {
  return /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\])(?:[:/]|$)/i.test((env.PULLD_HTTP_BASE_URL ?? env.OLLAMA_HOST ?? '').trim())
}

/**
 * What an agent provider spends when it runs. A CLI with no key falls back to the person's own login.
 * Outside the sandbox it can also find that login, and Codex then prefers it to OPENAI_API_KEY.
 */
function providerCredential(kind: ConcreteAgentBackend, env: NodeJS.ProcessEnv, sandboxed: boolean): ProviderCredential {
  const hasKey = (...names: string[]): boolean => names.some(name => env[name]?.trim())
  switch (kind) {
    case 'http':
      return hasKey('PULLD_HTTP_API_KEY', 'PULLD_API_KEY') && !hasLoopbackEndpoint(env) ? 'apiKey' : 'localModel'
    case 'codex':
      return hasKey('CODEX_API_KEY') || (sandboxed && hasKey('OPENAI_API_KEY')) ? 'apiKey' : 'planLogin'
    case 'opencode':
      return sandboxed && hasKey(...OPENCODE_KEYS) ? 'apiKey' : 'planLogin'
    case 'claude':
    case 'agy':
      return 'planLogin'
  }
}

function onSeatbelt({ sandboxed, platform = process.platform }: Pick<LocalDriverOptions, 'sandboxed' | 'platform'>): boolean {
  return sandboxed && platform === 'darwin'
}

function providerRequirement(kind: ConcreteAgentBackend, options: LocalDriverOptions): string | undefined {
  const { env, profile, model, sandboxed, access } = options
  const credential = providerCredential(kind, env, sandboxed)
  // This check comes before every other rule. A rule that returns first would let a refused credential through.
  const decision = access[credential]
  if (decision._tag === 'Refused')
    return decision.reason
  if (kind === 'http') {
    return (model ?? profile?.models.http ?? env.PULLD_HTTP_MODEL ?? env.OLLAMA_MODEL)?.trim()
      ? undefined
      : 'Set PULLD_HTTP_MODEL or OLLAMA_MODEL to select a model.'
  }
  if (kind === 'opencode') {
    if (sandboxed && credential === 'planLogin')
      return `Sandboxed OpenCode requires ${OPENCODE_KEYS.slice(0, -1).join(', ')}, or ${OPENCODE_KEYS.at(-1)}.`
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

  // A change of unknown origin has its own next step. Other advice would only hide it.
  const refused = options.access[requested === 'auto' ? 'planLogin' : providerCredential(requested, options.env, options.sandboxed)]
  if (refused._tag === 'Refused' && refused.next)
    return { statuses, selection: err({ detail: refused.reason, remedy: refused.next }) }

  const alternative = statuses.find(driver => driver.ready)
  const problem = statuses.find(driver => driver.kind === requested)?.detail
  const { planLogin, apiKey } = options.access
  const detail = requested === 'auto'
    ? planLogin._tag === 'Refused' && !alternative ? planLogin.reason : 'No configured agent provider is ready for a local review.'
    : `The agent provider "${requested}" is unavailable. ${problem ?? ''}`.trim()
  const setting = apiKey._tag === 'Refused' && apiKey.setting ? `${apiKey.setting} ` : ''
  // Outside the sandbox, Codex can prefer a stored login to OPENAI_API_KEY.
  const configure = options.sandboxed ? 'Configure Codex or OpenCode with OPENAI_API_KEY locally' : 'Configure Codex with CODEX_API_KEY locally'
  const openCodeRemedy = openCodeModelRemedy(options.model ?? options.profile.models.opencode ?? options.env.PULLD_OPENCODE_MODEL)
  const remedy = alternative
    ? `Run "pulld review --driver ${alternative.kind}" or update your profile.`
    : requested === 'http'
      ? `${setting}Check PULLD_HTTP_BASE_URL and PULLD_HTTP_MODEL for the HTTP provider.`
      : onSeatbelt(options)
        ? `${setting}Start Ollama and set PULLD_HTTP_MODEL. Then run "npx pulldemon review --driver http". Or configure OpenCode with OPENAI_API_KEY and PULLD_OPENCODE_MODEL, which nobody has tested on a Mac yet.`
        : openCodeRemedy && statuses.some(driver => driver.detail === openCodeRemedy)
          ? `To use OpenCode: ${openCodeRemedy}`
          : `${setting}${configure}, or select a local model with "pulld review --driver http".`
  return { statuses, selection: err({ detail, remedy }) }
}
