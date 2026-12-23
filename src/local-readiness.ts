import type { AgentDriver, MacLogin } from './drivers/types.ts'
import type { DaemonProfile } from './profile.ts'
import type { AgentBackend, ConcreteAgentBackend, DaemonDriverStatus } from './protocol.ts'
import type { SandboxBackend } from './sandbox.ts'
import type { ProviderAccess, ProviderCredential } from './trust.ts'
import type { Result } from './types.ts'
import { closeSync, fstatSync, openSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { claudeLoginPath } from './claude-environment.ts'
import { createDefaultDrivers, createHttpDriver, isHttpDriverEnabled, probeAllDrivers, selectReadyDriver } from './drivers/index.ts'
import { checkMacLogin, explainMacLogin, findMacLogin } from './mac-login.ts'
import { openCodeModelRemedy } from './model-tier.ts'
import { detectSandboxBackend, findProgram, SEATBELT_SHELL_REASON, seatbeltTrustTiers } from './sandbox.ts'
import { readReviewMachine } from './trust-facts.ts'
import { decideProviderAccess } from './trust.ts'
import { err, ok } from './types.ts'

export function localProfilePath(env: NodeJS.ProcessEnv): string {
  const config = env.XDG_CONFIG_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.config')
  return env.PULLD_PROFILE?.trim() || join(config, 'pulld', 'profile.yaml')
}

interface ReadinessFailure {
  detail: string
  /** One line for doctor. */
  remedy: string
  /** Exact next steps for a review that could not start. */
  next?: string
}

const runThis = (command: string): string => `Run this, then try again:\n  ${command}`

/** Explains why a review did not start. The first line is the cause, and the next step is a command. */
export function formatCannotReview(failure: ReadinessFailure): string {
  return `Can't review yet. ${failure.detail}\n\n${failure.next ?? failure.remedy}\n\nNo code was sent. No files changed.`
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

/** What `prepareJobSandbox` needs to let Claude Code use a person's own login. */
type SandboxLogin = { loginFile: string } | { macLogin: MacLogin }
type ClaudeLogin = Result<SandboxLogin, { detail: string, command: string }>

const quotePath = (path: string): string => /^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replaceAll('\'', '\'\\\'\'')}'`

function findLinuxClaudeLogin(env: NodeJS.ProcessEnv): ClaudeLogin {
  const file = claudeLoginPath(env)
  const info = statSync(file, { throwIfNoEntry: false })
  if (!info?.isFile())
    return err({ detail: 'Claude Code is not signed in.', command: 'claude auth login' })
  if ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
    return err({ detail: 'Other users on this machine can read your Claude login.', command: `chmod 600 ${quotePath(file)}` })
  return ok({ loginFile: file })
}

/**
 * Finds a Claude login. On Linux, Pulldemon checks that the file exists and is private, and never opens it.
 * On a Mac, `checkMacLogin` asks Claude Code. Only the Claude program reads the login, inside the sandbox.
 */
export function findClaudeLogin(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): ClaudeLogin {
  if (platform === 'darwin')
    return ok({ macLogin: findMacLogin(env) })
  // Other systems keep the login elsewhere, so a missing file does not mean "signed out" there.
  return platform === 'linux'
    ? findLinuxClaudeLogin(env)
    : err({ detail: 'Pulldemon could not check your Claude login on this system.', command: 'claude auth status' })
}

const OPEN_WITHOUT_ACCESS = 0o10000000 // O_PATH on Linux. The handle cannot read or write.

/**
 * Notices a rare clash. Claude on the host replaced the login file while Claude in the sandbox saved a
 * new login into the old one. Only the file's number and time are read, never its content.
 */
export function watchClaudeLogin(file: string): () => string | undefined {
  const handle = openSync(file, OPEN_WITHOUT_ACCESS)
  const mounted = fstatSync(handle)
  return () => {
    const savedInSandbox = fstatSync(handle).mtimeMs !== mounted.mtimeMs
    closeSync(handle)
    const replacedOnHost = statSync(file, { throwIfNoEntry: false })?.ino !== mounted.ino
    return savedInSandbox && replacedOnHost
      ? 'Claude Code saved a new login in two places during this review. If it says that you are signed out, run claude auth login.'
      : undefined
  }
}

interface LocalDriverOptions {
  env: NodeJS.ProcessEnv
  profile?: DaemonProfile
  model?: string
  platform?: NodeJS.Platform
  sandboxed: boolean
  /** Which credentials may review this change. Comes from `decideProviderAccess`. */
  access: ProviderAccess
  /** The command that a person typed, for messages that name the next one. */
  reviewCommand?: string
  /** True when OLLAMA_HOST is there, but nothing answers and nobody named a model. */
  ignoreOllama?: boolean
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

const PROVIDER_LABELS: Record<ConcreteAgentBackend, string> = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity', opencode: 'OpenCode', http: 'a local model' }

function findHttpModel({ env, profile, model }: LocalDriverOptions): string | undefined {
  return (model ?? profile?.models.http ?? env.PULLD_HTTP_MODEL ?? env.OLLAMA_MODEL)?.trim() || undefined
}

/** A provider that the person set up, with an address or a key, and that may review this change but is not ready. */
function findStoppedProvider(options: LocalDriverOptions, statuses: readonly DaemonDriverStatus[], requested: AgentBackend): DaemonDriverStatus | undefined {
  const { access, env, profile, sandboxed } = options
  return statuses.find(({ kind, ready }) => {
    if (ready || (requested === 'auto' ? profile?.driverOrder.includes(kind) === false : requested !== kind))
      return false
    const credential = providerCredential(kind, env, sandboxed)
    return access[credential]._tag === 'Allowed' && (kind === 'http'
      ? isHttpDriverEnabled(env, profile) && !options.ignoreOllama
      : credential === 'apiKey' && findProgram(kind, env.PATH) !== undefined)
  })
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
  if (kind === 'http')
    return findHttpModel(options) ? undefined : 'Set PULLD_HTTP_MODEL or OLLAMA_MODEL to select a model.'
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
  if (kind !== 'claude')
    return 'The local review sandbox cannot use Antigravity host logins.'
  if (!findProgram('claude', env.PATH))
    return 'Claude Code is not installed.'
  const login = findClaudeLogin(env, options.platform)
  return login._tag === 'Err' ? login.error.detail : undefined
}

export function createLocalReviewDrivers(options: LocalDriverOptions): AgentDriver[] {
  return createDefaultDrivers(options).map((driver) => {
    const detail = providerRequirement(driver.id, options)
    if (!detail && driver.id === 'claude' && options.sandboxed && (options.platform ?? process.platform) === 'darwin') {
      return {
        ...driver,
        probe: async () => {
          const login = await checkMacLogin(options.env)
          return { kind: 'claude', id: 'claude', ready: login._tag === 'Ok', detail: login._tag === 'Ok' ? 'Authenticated.' : login.error.detail }
        },
      }
    }
    if (!detail)
      return driver
    return {
      ...driver,
      probe: async () => ({ kind: driver.id, id: driver.id, ready: false, detail }),
    }
  })
}

function otherWays(options: LocalDriverOptions, reviewCommand: string): string {
  const { planLogin, apiKey } = options.access
  const keyAgent = onSeatbelt(options) ? 'opencode' : 'codex'
  // Outside the sandbox, Codex can prefer a stored login to OPENAI_API_KEY.
  const key = options.sandboxed ? `OPENAI_API_KEY${keyAgent === 'opencode' ? ' and PULLD_OPENCODE_MODEL' : ''}` : 'CODEX_API_KEY'
  return [
    ...(planLogin._tag === 'Allowed'
      ? ['Use one of these:', '', '  Your Claude plan', '    Install Claude Code from https://claude.com/claude-code. Then run:', '    claude auth login']
      : ['Use one of these instead:']),
    '',
    '  A model on this machine',
    '    Start Ollama. Set PULLD_HTTP_BASE_URL and PULLD_HTTP_MODEL. Then run:',
    `    ${reviewCommand} --driver http`,
    '',
    '  An OpenAI key',
    `    Install ${PROVIDER_LABELS[keyAgent]}. Set ${key}.${apiKey._tag === 'Refused' && apiKey.setting ? ` ${apiKey.setting}` : ''} Then run:`,
    `    ${reviewCommand} --driver ${keyAgent}`,
  ].join('\n')
}

function explainNotReady(options: LocalDriverOptions, statuses: readonly DaemonDriverStatus[], requested: AgentBackend): ReadinessFailure {
  const { access, env, sandboxed, reviewCommand = 'npx pulldemon review' } = options
  const problem = statuses.find(driver => driver.kind === requested)?.detail
  const unavailable = `The agent provider "${requested}" is unavailable. ${problem ?? ''}`.trim()
  const alternative = statuses.find(driver => driver.ready)
  // A person's code must not go to another company by surprise, so say where this command sends it.
  const useInstead = alternative && `To use ${alternative.kind === 'claude' ? 'your Claude login' : PROVIDER_LABELS[alternative.kind]} instead, run:\n  ${reviewCommand} --driver ${alternative.kind}${alternative.kind === 'claude' ? '\nYour code then goes to Anthropic, on your own plan.' : ''}`

  // OpenCode has no model of its own here, so name the setting. Its status says this also when it is not installed.
  const modelRemedy = openCodeModelRemedy(options.model ?? options.profile?.models.opencode ?? env.PULLD_OPENCODE_MODEL)
  const needsModel = modelRemedy !== undefined && findProgram('opencode', env.PATH) !== undefined && statuses.some(({ detail }) => detail === modelRemedy)

  const stopped = findStoppedProvider(options, statuses, requested)
  if (stopped) {
    return {
      detail: `You set up ${PROVIDER_LABELS[stopped.kind]}, but it is not ready. ${stopped.detail ?? ''}`.trim(),
      remedy: needsModel && stopped.detail === modelRemedy ? `To use OpenCode: ${modelRemedy}` : 'Fix that, or choose another provider with --driver.',
      next: ['Fix that, then run the review again.', useInstead].filter(Boolean).join('\n\n'),
    }
  }
  const { apiKey } = access
  const decision = access[requested === 'auto' ? 'planLogin' : providerCredential(requested, env, sandboxed)]
  // A change of unknown origin has its own next step. Other advice would only hide it.
  if (decision._tag === 'Refused' && decision.next)
    return { detail: decision.reason, remedy: decision.next, next: decision.next }
  if (alternative) {
    return {
      detail: requested === 'auto'
        ? 'No configured agent provider is ready for a local review.'
        : requested === 'http' && !problem ? 'You did not set up a local model.' : unavailable,
      remedy: `Run "pulld review --driver ${alternative.kind}" or update your profile.`,
      ...(useInstead ? { next: useInstead } : {}),
    }
  }
  const macProblem = explainMacLogin(statuses.find(driver => driver.kind === 'claude')?.detail)
  if (macProblem && (requested === 'auto' || requested === 'claude'))
    return macProblem

  // Signing in is the shortest way to a review, so name only that when Claude Code is installed.
  if (sandboxed && access.planLogin._tag === 'Allowed' && (requested === 'auto' || requested === 'claude') && findProgram('claude', env.PATH)) {
    const login = findClaudeLogin(env, options.platform)
    const { detail, command } = login._tag === 'Err' ? login.error : { detail: 'Claude did not accept your login.', command: 'claude auth login' }
    return { detail, remedy: `Run ${command}.`, next: runThis(command) }
  }

  if (needsModel && decision._tag === 'Allowed' && (requested === 'auto' || requested === 'opencode'))
    return { detail: 'OpenCode does not know which model to use.', remedy: `To use OpenCode: ${modelRemedy}`, next: `${modelRemedy} Then run the review again.` }

  return {
    detail: decision._tag === 'Refused' ? decision.reason : requested === 'auto' ? 'No AI provider is set up.' : unavailable,
    remedy: `${apiKey._tag === 'Refused' && apiKey.setting ? `${apiKey.setting} ` : ''}Sign in to Claude Code, configure ${onSeatbelt(options) ? 'OpenCode with OPENAI_API_KEY and PULLD_OPENCODE_MODEL' : 'Codex or OpenCode with OPENAI_API_KEY'}, or select a local model with "pulld review --driver http".`,
    next: otherWays(options, reviewCommand),
  }
}

export async function probeLocalReview(options: LocalDriverOptions & {
  profile: DaemonProfile
  drivers?: readonly AgentDriver[]
  requested?: AgentBackend
  /** The provider that the repository names. It never overrules the person's own choice, and never chooses their login. */
  repositoryAgent?: AgentBackend
  signal?: AbortSignal
}): Promise<{ statuses: DaemonDriverStatus[], selection: Result<AgentDriver, ReadinessFailure> }> {
  const { env, profile, repositoryAgent, sandboxed, signal } = options
  const drivers = options.drivers ?? createLocalReviewDrivers(options)
  const statuses = await probeAllDrivers(drivers, signal)
  const spendsLogin = (kind: ConcreteAgentBackend): boolean => providerCredential(kind, env, sandboxed) === 'planLogin'
  const requested = options.requested
    ?? (repositoryAgent && profile.defaultAgent === 'auto' && (options.drivers || repositoryAgent === 'auto' || !spendsLogin(repositoryAgent)) ? repositoryAgent : undefined)
    ?? profile.defaultAgent
  const select = (candidates: readonly DaemonDriverStatus[]) => selectReadyDriver(drivers, candidates, requested, profile.driverOrder)
  const hasOnlyOllamaHost = !env.PULLD_HTTP_BASE_URL?.trim() && profile.defaultAgent !== 'http' && !findHttpModel(options)
  const ignoreOllama = Boolean(env.OLLAMA_HOST?.trim()) && hasOnlyOllamaHost && !(await createHttpDriver({ env }).probe(signal)).ready
  const setup = { ...options, ignoreOllama }

  // A model or a key that the person set up wins. If it is not ready, their code must not go to another company.
  const selected = select(statuses.filter(({ kind }) => !spendsLogin(kind)))
    ?? (requested === 'auto' && findStoppedProvider(setup, statuses, requested) ? null : select(statuses))
  if (selected)
    return { statuses, selection: ok(selected) }

  return { statuses, selection: err(explainNotReady(setup, statuses, requested)) }
}
