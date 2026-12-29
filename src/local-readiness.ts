import type { WrapProbe } from './drivers/codex.ts'
import type { AgentDriver } from './drivers/types.ts'
import type { DaemonProfile } from './profile.ts'
import type { AgentBackend, ConcreteAgentBackend, DaemonDriverStatus } from './protocol.ts'
import type { SandboxProblem } from './sandbox-help.ts'
import type { SandboxBackend } from './sandbox.ts'
import type { SetupProblem } from './setup-help.ts'
import type { ProviderAccess, ProviderCredential } from './trust.ts'
import type { Result } from './types.ts'
import { closeSync, existsSync, fstatSync, openSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { claudeLoginPath } from './claude-environment.ts'
import { renewClaudeLogin } from './claude-readiness.ts'
import { codexHome } from './drivers/codex-login.ts'
import { CODEX_KEY_READS_NOTHING, CODEX_SIGNED_OUT } from './drivers/codex.ts'
import { createDefaultDrivers, createHttpDriver, isHttpDriverEnabled, probeAllDrivers, selectReadyDriver } from './drivers/index.ts'
import { SEATBELT_SHELL_REASON } from './job-refusal.ts'
import { checkMacLogin } from './mac-login.ts'
import { openCodeModelRemedy } from './model-tier.ts'
import { blocksNestedSandbox, explainMissingSandbox } from './sandbox-help.ts'
import { buildBwrapCommand, detectSandboxBackend, findProgram, seatbeltTrustTiers } from './sandbox.ts'
import { checkClaude, checkOwnReview, explainMissingClaude } from './setup-help.ts'
import { readReviewMachine } from './trust-facts.ts'
import { decideProviderAccess } from './trust.ts'
import { err, ok } from './types.ts'

export function localProfilePath(env: NodeJS.ProcessEnv): string {
  const config = env.XDG_CONFIG_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.config')
  return env.PULLD_PROFILE?.trim() || join(config, 'pulld', 'profile.yaml')
}

interface ReadinessFailure {
  detail: string
  /** What doctor shows. It is one line when one command is enough. */
  remedy: string
  /** Exact next steps for a review that could not start. */
  next?: string
}

const runThis = (command: string): string => `Run this, then try again:\n  ${command}`

const describe = ({ detail, command }: SetupProblem): ReadinessFailure => ({ detail, remedy: `Run ${command}`, next: runThis(command) })

function describeSandbox({ detail, command, note }: SandboxProblem): ReadinessFailure {
  if (command && !note)
    return describe({ detail, command })
  const next = [command && runThis(command.replaceAll('\n', '\n  ')), note].filter(Boolean).join('\n\n')
  return { detail, remedy: next, next }
}

/**
 * The same help for a daemon that did not start. Its owner may have no terminal in that place.
 * `reinstall` is the command that writes our service file again, when the daemon runs in that service.
 */
export function explainSandboxToDaemon(problem: SandboxProblem, reinstall?: string): string {
  const { detail, remedy, next = remedy } = describeSandbox(problem)
  const steps = problem.inContainer
    ? ['Start the daemon on the machine itself, outside the container.', 'Does the container hide your own files and logins? Then you can set PULLD_OUTER_SANDBOX=1 instead. Pulldemon then starts no sandbox of its own.']
    : [next, ...(reinstall && problem.changesPath ? [`The service has a PATH of its own, so then run:\n  ${reinstall}`] : [])]
  return [detail, ...steps].join('\n\n')
}

/** Explains why a review did not start. The first line is the cause, and the next step is a command. */
export function formatCannotReview(failure: ReadinessFailure): string {
  return `Can't review yet. ${failure.detail}\n\n${failure.next ?? failure.remedy}\n\nNo code was sent. No files changed.`
}

export function detectLocalSandbox(options: {
  platform?: NodeJS.Platform
  probeSandbox?: (command: string, args: string[]) => boolean
  unsafeNoSandbox?: boolean
  bwrapAvailable?: boolean
  env?: NodeJS.ProcessEnv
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
  return err(describeSandbox(explainMissingSandbox(platform, (options.env ?? process.env).PATH)))
}

type ClaudeLogin = Result<string, SetupProblem>

/** Keeps a value as one plain word when a person pastes it into a terminal. A stranger can name a branch or a folder. */
export const quoteForShell = (text: string): string => /^[\w@%+:,./-][\w@%+=:,./~-]*$/.test(text) ? text : `'${text.replaceAll('\'', '\'\\\'\'')}'`

function findLinuxClaudeLogin(env: NodeJS.ProcessEnv): ClaudeLogin {
  const file = claudeLoginPath(env)
  const info = statSync(file, { throwIfNoEntry: false })
  if (!info?.isFile())
    return err({ detail: 'Claude Code is not signed in.', command: 'claude auth login' })
  if (info.uid !== process.getuid?.())
    return err({ detail: 'Your Claude login file belongs to another user.', command: `sudo chown "$USER" ${quoteForShell(file)}` })
  if ((info.mode & 0o077) !== 0)
    return err({ detail: 'Other users on this machine can read your Claude login.', command: `chmod 600 ${quoteForShell(file)}` })
  return ok(file)
}

/**
 * Finds the file that holds a Claude login. Pulldemon checks that it exists and is private.
 * It never opens the file. Only the Claude program reads it, inside the sandbox.
 */
export function findClaudeLogin(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): ClaudeLogin {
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
  /** Asks what is wrong with Claude Code, or nothing. Only there when the person uses it and its login is allowed. */
  claude?: () => Promise<Result<void, SetupProblem>>
  /** True when OLLAMA_HOST is there, but nothing answers and nobody named a model. */
  ignoreOllama?: boolean
}

/** Access for a person's own edits. Setup commands ask before any change exists. */
export function ownEditsAccess(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, unattended = false): ProviderAccess {
  return decideProviderAccess({
    change: { _tag: 'LocalChange' },
    person: { mineIds: [], mineOnPublicRepos: false, allowKeyFor: [], profilePath: localProfilePath(env) },
    machine: readReviewMachine(env, platform === 'darwin' ? 'seatbelt' : 'bwrap', platform, unattended),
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
export function providerCredential(kind: ConcreteAgentBackend, env: NodeJS.ProcessEnv, sandboxed: boolean): ProviderCredential {
  const hasKey = (...names: string[]): boolean => names.some(name => env[name]?.trim())
  switch (kind) {
    case 'http':
      return hasKey('PULLD_HTTP_API_KEY', 'PULLD_API_KEY') && !hasLoopbackEndpoint(env) ? 'apiKey' : 'localModel'
    case 'codex':
      return hasKey('CODEX_API_KEY') || (sandboxed && hasKey('OPENAI_API_KEY')) ? 'apiKey' : 'chatGptLogin'
    case 'opencode':
      return sandboxed && hasKey(...OPENCODE_KEYS) ? 'apiKey' : 'planLogin'
    case 'claude':
    case 'agy':
      return 'planLogin'
  }
}

const PROVIDER_LABELS: Record<ConcreteAgentBackend, string> = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity', opencode: 'OpenCode', http: 'a local model' }

const PLANS: Partial<Record<ConcreteAgentBackend, { login: string, destination: string }>> = {
  claude: { login: 'Claude login', destination: 'Your code then goes to Anthropic, on your own plan.' },
  codex: { login: 'ChatGPT login', destination: 'Your code then goes to OpenAI, on your own plan.' },
}

function findPlan(kind: ConcreteAgentBackend, env: NodeJS.ProcessEnv, sandboxed: boolean) {
  return providerCredential(kind, env, sandboxed) === 'apiKey' ? undefined : PLANS[kind]
}

function findHttpModel({ env, profile, model }: LocalDriverOptions): string | undefined {
  return (model ?? profile?.models.http ?? env.PULLD_HTTP_MODEL ?? env.OLLAMA_MODEL)?.trim() || undefined
}

/** A provider that the person set up, with an address or a key, and that may review this change but is not ready. */
function findStoppedProvider(options: LocalDriverOptions, statuses: readonly DaemonDriverStatus[], requested: AgentBackend): DaemonDriverStatus | undefined {
  const { access, env, profile, sandboxed } = options
  return statuses.find(({ kind, ready }) => {
    // Nobody can fix an agent that a Mac refuses, so it is not a stopped one.
    if (onSeatbelt(options) && !seatbeltTrustTiers(kind).includes('untrusted'))
      return false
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
  // Codex keeps the login outside our sandbox. Its probe tests the sandbox for its commands.
  if (kind === 'codex')
    return credential === 'chatGptLogin' && !findProgram('codex', env.PATH) ? 'Codex is not installed.' : undefined
  if (!sandboxed)
    return
  if (kind !== 'claude')
    return 'The local review sandbox cannot use Antigravity host logins.'
  return options.claude || findProgram('claude', env.PATH) ? undefined : 'Pulldemon did not find Claude Code.'
}

export function createLocalReviewDrivers(options: LocalDriverOptions): AgentDriver[] {
  // A provider that the access rules refuse never gets as far as its login.
  const codexPlanLogin = options.access.chatGptLogin._tag === 'Allowed' && providerCredential('codex', options.env, options.sandboxed) === 'chatGptLogin'
  const wrapProbe: WrapProbe | undefined = options.sandboxed && (options.platform ?? process.platform) === 'linux'
    ? (folder, ...command) => buildBwrapCommand({ workspaceDir: folder, agentConfigDir: folder, trustTier: 'untrusted' }, ...command)
    : undefined
  return createDefaultDrivers({ ...options, codexPlanLogin, ...(wrapProbe ? { wrapProbe } : {}), ...(!options.sandboxed ? { skipCodexNoShellProbe: true } : {}) }).map((driver) => {
    const detail = providerRequirement(driver.id, options)
    const { claude } = options
    if (!detail && driver.id === 'claude' && claude) {
      return { ...driver, probe: () => claude().then(checked => checked._tag === 'Ok'
        ? { kind: 'claude', id: 'claude', ready: true, detail: 'Authenticated.' }
        : { kind: 'claude', id: 'claude', ready: false, detail: checked.error.detail }) }
    }
    if (!detail)
      return driver
    return {
      ...driver,
      probe: async () => ({ kind: driver.id, id: driver.id, ready: false, detail }),
    }
  })
}

/** The agent that can use an OpenAI key here. On some systems Codex could not read a file with one. */
function keyAgent(options: LocalDriverOptions): 'codex' | 'opencode' {
  return onSeatbelt(options) || (options.sandboxed && blocksNestedSandbox()) ? 'opencode' : 'codex'
}

function otherWays(options: LocalDriverOptions, reviewCommand: string, namesClaude = true): string {
  const { planLogin, chatGptLogin, apiKey } = options.access
  const agent = keyAgent(options)
  // Outside the sandbox, Codex can prefer a stored login to OPENAI_API_KEY.
  const key = options.sandboxed ? `OPENAI_API_KEY${agent === 'opencode' ? ' and PULLD_OPENCODE_MODEL' : ''}` : 'CODEX_API_KEY'
  const codexInstalled = findProgram('codex', options.env.PATH) !== undefined
  // Codex needs its name in the command, because a login file of Claude Code stops every other choice of a login.
  const chatGptPlan = [
    '',
    '  Your ChatGPT plan',
    codexInstalled ? '    Run:' : '    Install Codex from https://learn.chatgpt.com/docs/codex/cli. Then run:',
    '    codex login',
    `    ${reviewCommand} --driver codex`,
  ]
  return [
    ...(!namesClaude
      ? ['Or use one of these:', ...(chatGptLogin._tag === 'Allowed' ? chatGptPlan : [])]
      : planLogin._tag === 'Allowed'
        ? [
            'Use one of these:',
            '',
            '  Your Claude plan',
            '    Install Claude Code from https://claude.com/claude-code. Then run:',
            '    claude auth login',
            ...(codexInstalled || chatGptLogin._tag === 'Refused' ? [] : chatGptPlan),
          ]
        : ['Use one of these instead:']),
    '',
    '  A model on this machine',
    '    Start Ollama. Set PULLD_HTTP_BASE_URL and PULLD_HTTP_MODEL. Then run:',
    `    ${reviewCommand} --driver http`,
    '',
    '  An OpenAI key',
    `    Install ${PROVIDER_LABELS[agent]}. Set ${key}.${apiKey._tag === 'Refused' && apiKey.setting ? ` ${apiKey.setting}` : ''} Then run:`,
    `    ${reviewCommand} --driver ${agent}`,
  ].join('\n')
}

async function explainNotReady(options: LocalDriverOptions, statuses: readonly DaemonDriverStatus[], requested: AgentBackend): Promise<ReadinessFailure> {
  const { access, env, sandboxed, reviewCommand = 'npx pulldemon review' } = options
  const problem = statuses.find(driver => driver.kind === requested)?.detail
  const unavailable = `The agent provider "${requested}" is unavailable. ${problem ?? ''}`.trim()
  const alternative = statuses.find(driver => driver.ready)
  // A person's code must not go to another company by surprise, so say where this command sends it.
  const plan = alternative && findPlan(alternative.kind, env, sandboxed)
  const useInstead = alternative && `To use ${plan ? `your ${plan.login}` : PROVIDER_LABELS[alternative.kind]} instead, run:\n  ${reviewCommand} --driver ${alternative.kind}${plan ? `\n${plan.destination}` : ''}`

  // OpenCode has no model of its own here, so name the setting. Its status says this also when it is not installed.
  const modelRemedy = openCodeModelRemedy(options.model ?? options.profile?.models.opencode ?? env.PULLD_OPENCODE_MODEL)
  const needsModel = modelRemedy !== undefined && findProgram('opencode', env.PATH) !== undefined && statuses.some(({ detail }) => detail === modelRemedy)

  const stopped = findStoppedProvider(options, statuses, requested)
  if (stopped?.detail === CODEX_KEY_READS_NOTHING) {
    // The key stays chosen until it is gone. Without it, Codex uses the login.
    const keys = ['OPENAI_API_KEY', 'CODEX_API_KEY'].filter(name => env[name]?.trim()).map(name => `-u ${name}`).join(' ')
    const useLogin = access.chatGptLogin._tag === 'Allowed' && [
      'To review on your ChatGPT plan instead, run:',
      ...(existsSync(join(codexHome(env), 'auth.json')) ? [] : ['  codex login']),
      `  env ${keys} ${reviewCommand} --driver codex`,
    ].join('\n')
    return {
      detail: CODEX_KEY_READS_NOTHING,
      remedy: useLogin ? `Unset ${keys.replaceAll('-u ', '').replace(' ', ' and ')} to use your ChatGPT login, or choose another provider with --driver.` : 'Choose another provider with --driver.',
      next: [useLogin, useInstead].filter(Boolean).join('\n\n') || otherWays(options, reviewCommand),
    }
  }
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
  const signedOut = (requested === 'auto' || requested === 'codex') && statuses.some(driver => driver.detail === CODEX_SIGNED_OUT) && {
    detail: CODEX_SIGNED_OUT,
    remedy: 'Run codex login.',
    next: [runThis('codex login'), useInstead].filter(Boolean).join('\n\n'),
  }
  // The person named Codex, so its own next step comes first.
  if (requested === 'codex' && signedOut)
    return signedOut
  // Fixing Claude Code is the shortest way to a review, so name that first when it is installed.
  const usesClaude = requested === 'claude' || (requested === 'auto' && options.profile?.driverOrder.includes('claude') !== false)
  const claude = usesClaude ? await options.claude?.() : undefined
  if (claude?._tag === 'Err') {
    const failure = describe(claude.error)
    const others = alternative
      // The order in a profile says which one comes first. Our own setup wrote Claude first, so that is no choice.
      ? [useInstead, requested === 'auto' && `To always use ${PROVIDER_LABELS[alternative.kind]} first, set this in ${localProfilePath(env)}:\n  driverOrder: [${[...new Set([alternative.kind, ...options.profile?.driverOrder ?? []])].join(', ')}]`]
      // A login file can stay after the person removed Claude Code.
      : [!findProgram('claude', env.PATH) && otherWays(options, reviewCommand, false)]
    const next = [failure.next, ...others].filter(Boolean).join('\n\n')
    return next === failure.next ? failure : { ...failure, remedy: next, next }
  }
  if (alternative) {
    return {
      detail: requested === 'auto'
        ? 'No configured agent provider is ready for a local review.'
        : requested === 'http' && !problem ? 'You did not set up a local model.' : unavailable,
      remedy: `Run "npx pulldemon review --driver ${alternative.kind}" or update your profile.`,
      ...(useInstead ? { next: useInstead } : {}),
    }
  }
  if (signedOut)
    return signedOut
  // Its login is there, so "not set up" would be false. The detail names what stands in the way.
  const codex = statuses.find(({ kind }) => kind === 'codex')
  if (codex?.detail && (requested === 'auto' || requested === 'codex') && findProgram('codex', env.PATH)
    && access.chatGptLogin._tag === 'Allowed' && providerCredential('codex', env, sandboxed) === 'chatGptLogin') {
    return {
      detail: codex.detail,
      remedy: 'Fix that, or choose another provider with --driver.',
      next: ['Fix that, then run the review again.', requested === 'auto' && otherWays(options, reviewCommand)].filter(Boolean).join('\n\n'),
    }
  }
  if (needsModel && decision._tag === 'Allowed' && (requested === 'auto' || requested === 'opencode'))
    return { detail: 'OpenCode does not know which model to use.', remedy: `To use OpenCode: ${modelRemedy}`, next: `${modelRemedy} Then run the review again.` }

  return {
    detail: decision._tag === 'Refused' ? decision.reason : requested === 'auto' ? 'No AI provider is set up.' : unavailable,
    remedy: `${apiKey._tag === 'Refused' && apiKey.setting ? `${apiKey.setting} ` : ''}${access.planLogin._tag === 'Allowed' ? 'Sign in to Claude Code, configure' : 'Configure'} ${keyAgent(options) === 'opencode' ? 'OpenCode with OPENAI_API_KEY and PULLD_OPENCODE_MODEL' : 'Codex or OpenCode with OPENAI_API_KEY'}, or select a local model with "npx pulldemon review --driver http".`,
    next: otherWays(options, reviewCommand),
  }
}

function inOrder(drivers: readonly AgentDriver[], statuses: readonly DaemonDriverStatus[]): DaemonDriverStatus[] {
  return drivers.flatMap(({ id }) => statuses.find(({ kind }) => kind === id) ?? [])
}

/** Asks the Claude Code of this person what is wrong with it. */
async function askClaude(options: ProbeOptions): Promise<Result<void, SetupProblem>> {
  const { env, platform, sandboxed, needsOwnReview } = options
  if (onSeatbelt(options)) {
    const login = await checkMacLogin(env)
    return login._tag === 'Ok' && needsOwnReview ? checkOwnReview(env) : login
  }
  const login = sandboxed ? findClaudeLogin(env, platform) : undefined
  if (login?._tag !== 'Err')
    await renewClaudeLogin(options)
  // The renewal goes on after a stop. A question beside it could renew the same old login, and lose it.
  if (options.signal?.aborted)
    return err({ detail: 'The review was stopped.', command: 'claude auth status' })
  return checkClaude(env, login, undefined, needsOwnReview)
}

/**
 * The question for Claude Code, and undefined when nothing shows that the person uses it. It starts at the first use,
 * because it can talk to Anthropic, and a review on a local model must not do that.
 */
function claudeQuestion(options: ProbeOptions): LocalDriverOptions['claude'] {
  const isInstalled = findProgram('claude', options.env.PATH) !== undefined
  const missing = isInstalled ? undefined : explainMissingClaude(options.env)
  if (!isInstalled && !missing)
    return undefined
  let answer: Promise<Result<void, SetupProblem>> | undefined
  return () => answer ??= missing ? Promise.resolve(err(missing)) : askClaude(options)
}

type ProbeOptions = LocalDriverOptions & {
  profile: DaemonProfile
  drivers?: readonly AgentDriver[]
  requested?: AgentBackend
  /** The provider that the repository names. It never overrules the person's own choice, and never chooses their login. */
  repositoryAgent?: AgentBackend
  /** Asks every provider, for a list of all of them. A review asks only the ones that it can choose. */
  probeAll?: boolean
  /** Set when a review on Claude would use Claude Code's own review command. */
  needsOwnReview?: boolean
  signal?: AbortSignal
  /** Gets a line when Claude Code needs long for the login. */
  onProgress?: ((line: string) => void) | undefined
}

export async function probeLocalReview(options: ProbeOptions): Promise<{
  statuses: DaemonDriverStatus[]
  selection: Result<AgentDriver, ReadinessFailure>
  /** Says that another company than usual gets the code. Show it before anything is sent. */
  notice?: string
}> {
  const { access, env, profile, repositoryAgent, sandboxed, signal } = options
  // The caller's own drivers do not ask Claude Code, so nobody would wait for its answer.
  const claude = options.drivers || access.planLogin._tag === 'Refused' ? undefined : claudeQuestion(options)
  const drivers = options.drivers ?? createLocalReviewDrivers({ ...options, ...(claude ? { claude } : {}) })
  const spendsLogin = (kind: ConcreteAgentBackend): boolean => ['planLogin', 'chatGptLogin'].includes(providerCredential(kind, env, sandboxed))
  const requested = options.requested
    ?? (repositoryAgent && profile.defaultAgent === 'auto' && (options.drivers || repositoryAgent === 'auto' || !spendsLogin(repositoryAgent)) ? repositoryAgent : undefined)
    ?? profile.defaultAgent
  const select = (candidates: readonly DaemonDriverStatus[]) => selectReadyDriver(drivers, candidates, requested, profile.driverOrder)
  const hasOnlyOllamaHost = !env.PULLD_HTTP_BASE_URL?.trim() && profile.defaultAgent !== 'http' && !findHttpModel(options)
  const ignoreOllama = Boolean(env.OLLAMA_HOST?.trim()) && hasOnlyOllamaHost && !(await createHttpDriver({ env }).probe(signal)).ready
  const setup = { ...options, ignoreOllama, ...(claude ? { claude } : {}) }

  const asked: DaemonDriverStatus[] = []
  const ask = async (isWanted: (kind: ConcreteAgentBackend) => boolean): Promise<void> => {
    asked.push(...await probeAllDrivers(drivers.filter(({ id }) => isWanted(id) && !asked.some(({ kind }) => kind === id)), signal))
  }
  if (options.probeAll)
    await ask(() => true)

  // A model or a key that the person set up wins. If it is not ready, their code must not go to another company.
  const order = requested === 'auto' ? profile.driverOrder : [requested]
  await ask(kind => order.includes(kind) && !spendsLogin(kind))
  let selected = select(asked.filter(({ kind }) => !spendsLogin(kind)))
  if (!selected && !(requested === 'auto' && findStoppedProvider(setup, asked, requested))) {
    // One after the other, because a question to a program can use the network.
    for (const login of order.filter(spendsLogin)) {
      await ask(kind => kind === login)
      selected = select(asked.filter(({ kind }) => kind === login))
      // The person uses Claude Code. The next login belongs to another company, so only they can choose it.
      if (selected || (login === 'claude' && claude))
        break
    }
  }
  if (selected) {
    const plan = findPlan(selected.id, env, sandboxed)
    const skipsClaude = requested === 'auto' && order.slice(0, order.indexOf(selected.id)).includes('claude') && spendsLogin(selected.id) && !options.drivers
    return {
      statuses: inOrder(drivers, asked),
      selection: ok(selected),
      ...(skipsClaude ? { notice: `Pulldemon did not find Claude Code, so ${PROVIDER_LABELS[selected.id]} does the review.${plan ? ` ${plan.destination}` : ''}` } : {}),
    }
  }

  // Another provider may be ready, and the message can name it.
  await ask(() => true)
  const statuses = inOrder(drivers, asked)
  return { statuses, selection: err(await explainNotReady(setup, statuses, requested)) }
}
