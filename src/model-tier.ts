import type { ConcreteAgentBackend } from './protocol.ts'
import type { Result } from './types.ts'
import { err, ok } from './types.ts'

/**
 * Capacity tier for provider-agnostic model selection.
 *
 * Defaults to `flagship` (the newest Opus) so workflows and env files never need
 * to bake literal model IDs when using the default tier.
 */
export type ModelTier = 'flagship' | 'standard' | 'fast'

export const MODEL_TIERS: readonly ModelTier[] = ['flagship', 'standard', 'fast']

export const DEFAULT_MODEL_TIER: ModelTier = 'flagship'

export const PROVIDER_MODEL_ENV_KEYS: Record<ConcreteAgentBackend, string> = {
  claude: 'PULLD_CLAUDE_MODEL',
  codex: 'PULLD_CODEX_MODEL',
  agy: 'PULLD_AGY_MODEL',
  opencode: 'PULLD_OPENCODE_MODEL',
  http: 'PULLD_HTTP_MODEL',
}

export const PROVIDER_TIER_MODELS: Record<ConcreteAgentBackend, Record<ModelTier, string | undefined>> = {
  // Claude Code gives the newest model of a family for its name. A version here gets old, and nobody notices.
  // The driver reports which one answered, through `onModel`.
  claude: {
    flagship: 'opus',
    standard: 'sonnet',
    fast: 'haiku',
  },
  codex: {
    flagship: undefined,
    standard: undefined,
    fast: undefined,
  },
  agy: {
    flagship: undefined,
    standard: undefined,
    fast: undefined,
  },
  opencode: {
    flagship: undefined,
    standard: undefined,
    fast: undefined,
  },
  http: {
    flagship: undefined,
    standard: undefined,
    fast: undefined,
  },
}

/**
 * What to change before OpenCode can start with this model. A job that does not see the person's OpenCode settings
 * needs a named model, because OpenCode would otherwise pick a provider that nobody chose, and send it the code.
 */
export function openCodeModelRemedy(model: string | undefined, seesOwnSettings = false): string | undefined {
  const name = model?.trim()
  if (!name)
    return seesOwnSettings ? undefined : 'Set PULLD_OPENCODE_MODEL to a provider and model that you have a key for, such as "openai/gpt-5.5".'
  return name.includes('/')
    ? undefined
    : `Name the provider of the OpenCode model "${name}" too, such as "openai/gpt-5.5", because several providers can offer the same model.`
}

export interface ResolveProviderModelOptions {
  model?: string
  tier?: ModelTier | string
  env?: Record<string, string | undefined>
  /**
   * When false (multi-provider failover bridge), ignores global `PULLD_MODEL`
   * so one provider's model ID never leaks into a fallback provider.
   */
  allowGlobalModelEnv?: boolean
}

export function parseModelTier(value: string | undefined): Result<ModelTier> {
  const trimmed = value?.trim().toLowerCase()
  if (!trimmed)
    return ok(DEFAULT_MODEL_TIER)
  if ((MODEL_TIERS as readonly string[]).includes(trimmed))
    return ok(trimmed as ModelTier)
  return err({
    _tag: 'Configuration',
    message: `Invalid model tier "${value}". Expected one of: ${MODEL_TIERS.join(', ')}.`,
  })
}

/**
 * Resolves the concrete model identifier for one provider from explicit overrides,
 * per-provider env variables (`PULLD_<PROVIDER>_MODEL`), optional global
 * `PULLD_MODEL`, or the configured capacity tier (`PULLD_MODEL_TIER`, default `flagship`).
 */
export function resolveProviderModel(
  kind: ConcreteAgentBackend,
  options: ResolveProviderModelOptions = {},
): Result<string | undefined> {
  const env = options.env ?? {}
  const parsedTier = parseModelTier(options.tier ?? env.PULLD_MODEL_TIER)
  if (parsedTier._tag === 'Err')
    return parsedTier

  const explicit = options.model?.trim()
  if (explicit)
    return ok(explicit)

  const providerOverride = env[PROVIDER_MODEL_ENV_KEYS[kind]]?.trim()
  if (providerOverride)
    return ok(providerOverride)

  if (options.allowGlobalModelEnv !== false) {
    const globalOverride = env.PULLD_MODEL?.trim()
    if (globalOverride)
      return ok(globalOverride)
  }

  return ok(PROVIDER_TIER_MODELS[kind][parsedTier.value])
}
