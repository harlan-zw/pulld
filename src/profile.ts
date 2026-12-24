import type { AgentBackend, ConcreteAgentBackend, ExecutionLane, JobSpec, SafeOutputProposal } from './protocol.ts'
import type { KeyScope } from './trust.ts'
import type { Result, TaskFailure } from './types.ts'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { isAgentFile } from './agent-files.ts'
import { parseLogins } from './outside-authors.ts'
import { resolveJobLane, VALID_BACKENDS, VALID_CONCRETE_BACKENDS, VALID_EXECUTION_LANES } from './protocol.ts'
import { KEY_SCOPES } from './trust.ts'
import { err, isPlainObject, ok } from './types.ts'

export { resolveJobLane, VALID_EXECUTION_LANES }
export type { ExecutionLane }
export type DaemonMachineMode = 'laptop' | 'server'

export const VALID_DAEMON_MACHINE_MODES = new Set<DaemonMachineMode>(['laptop', 'server'])
export const POOL_NAME_PATTERN = /^[\w.-]{1,64}$/

export interface LaneProfileConfig {
  driverOrder?: ConcreteAgentBackend[]
  models?: Partial<Record<ConcreteAgentBackend, string>>
  maxConcurrency?: number
  maxJobsPerDay?: number
  minPriorityWhenDegraded?: number
  globalRules?: string[]
  skills?: string[]
  allowMcps?: boolean
  paused?: boolean
}

export interface ResolvedLaneProfile {
  lane: ExecutionLane
  driverOrder: ConcreteAgentBackend[]
  models: Partial<Record<ConcreteAgentBackend, string>>
  maxConcurrency: number
  maxJobsPerDay?: number
  minPriorityWhenDegraded?: number
  globalRules: string[]
  skills: string[]
  allowMcps: boolean
  paused: boolean
}

export interface McpServerConfig {
  command?: string
  args?: string[]
  url?: string
  env?: Record<string, string>
}

export interface DaemonProfile {
  /** Global instruction files mounted read-only into every job sandbox (e.g. ~/.claude/CLAUDE.md). */
  globalRules: string[]
  /** Explicit allowlist of skill directories mounted read-only into the sandbox. */
  skills: string[]
  /** Named dev/site MCP servers that may be opted in per repository on trusted jobs ONLY. */
  mcps: Record<string, McpServerConfig>
  /** Maps "owner/repo" (or "owner/*") to allowlisted MCP server names from `mcps`. */
  repoMcps: Record<string, string[]>
  /** Extra glob/path patterns blocked from agent patches in addition to DEFAULT_PROTECTED_PATHS. */
  protectedPaths: string[]
  /** Default agent driver selection. */
  defaultAgent: AgentBackend
  /** Driver failover order when backend is "auto". */
  driverOrder: ConcreteAgentBackend[]
  /** Maximum concurrent jobs on this daemon. */
  concurrency: number
  /** Optional model override per driver. */
  models: Partial<Record<ConcreteAgentBackend, string>>
  /** Optional host-specific paths or hostnames scrubbed from all outbound logs/proposals. */
  privateDetails: string[]
  /** GitHub accounts whose pull requests count as yours, such as your own agent. */
  mine?: string[]
  /** Also trusts `mine` on public repositories. Off by default, because strangers can steer an agent there. */
  mineOnPublicRepos?: boolean
  /** Whose changes your API keys may review, besides your own. Default: nobody. */
  allowKeyFor?: KeyScope[]
  /** Accounts whose changes the daemon never reviews with a plan login, although they can push to the repository. */
  planLoginNotFor?: string[]
  /** Lets a plan login review a change from outside after a maintainer labels that commit. Off by default. */
  planLoginForLabeledChanges?: boolean
  /** Optional offline Ed25519 white-label license key (`pulld_lic_v1.<payload>.<sig>`). */
  licenseKey?: string
  /** Optional host machine operating mode (`laptop` or `server`). */
  mode?: DaemonMachineMode
  /** Optional default relay URL used when `--relay` and `PULLD_RELAY_URL` are unset. */
  relayUrl?: string
  /** Optional default relay pool name (`/^[\w.-]{1,64}$/`). */
  pool?: string
  /** Optional allowlist of execution lanes this daemon accepts (`review` and/or `patch`). */
  allowedLanes?: ExecutionLane[]
  /** Optional per-lane overrides for execution routing, capacity, rules, skills, and MCPs. */
  lanes?: {
    review?: LaneProfileConfig
    patch?: LaneProfileConfig
  }
}

export interface PublisherIdentity {
  /** Bot login shown in markers/attribution (e.g. "harlan-github-agent[bot]"). */
  actorLogin?: string
  /** Git commit author name when creating commits via Safe Publisher. */
  gitName?: string
  /** Git commit author email when creating commits via Safe Publisher. */
  gitEmail?: string
  /** Optional footer/disclosure appended to PRs and comments. */
  disclosure?: string
  /** Optional GitHub App ID for minting bot-attributed installation tokens. */
  appId?: number
  /** Optional PEM private key content or file path for GitHub App auth. */
  privateKey?: string
  privateKeyPath?: string
}

/**
 * Pluggable extension point so downstream hosts (such as `harlan-agent-kit`)
 * can customize bot identity, policy hooks, and profile overrides cleanly.
 */
export interface PulldPlugin {
  readonly name: string
  readonly identity?: PublisherIdentity
  readonly profileOverride?: Partial<DaemonProfile>
  readonly authorizeJob?: (job: JobSpec) => Promise<Result<void, TaskFailure>> | Result<void, TaskFailure>
  readonly filterProposal?: (
    proposal: SafeOutputProposal,
    job: JobSpec,
  ) => Promise<Result<SafeOutputProposal | null, TaskFailure>> | Result<SafeOutputProposal | null, TaskFailure>
}

export function definePulldPlugin(plugin: PulldPlugin): PulldPlugin {
  return plugin
}

export const DEFAULT_DAEMON_PROFILE: DaemonProfile = {
  globalRules: [],
  skills: [],
  mcps: {},
  repoMcps: {},
  protectedPaths: [],
  defaultAgent: 'auto',
  driverOrder: ['claude', 'codex', 'agy', 'opencode', 'http'],
  concurrency: 2,
  models: {},
  privateDetails: [],
}

/**
 * Paths blocked from agent patches by default (ported from harlan-github-agent), beside every agent file.
 * Prevents prompt-injected patches from altering CI workflows, agent instructions, or repo policy.
 */
const BEHAVIOUR_PATTERN = /(?:^|\/)(?:SKILL\.md|VISION\.md|GLOSSARY\.md|COPY\.md|DESIGN\.md|REVIEW\.md)$|(?:^|\/)(?:\.github|\.codex[^/]*|\.pulld|agent-context)(?:\/|$)/i
const REPOSITORY_POLICY_PATTERN = /^(?:docs\/)?CODEOWNERS$|(?:^|\/)\.gitattributes$|^\.gitmodules$|(?:^|\/)\.lfsconfig$|(?:^|\/)\.pulld\.ya?ml$/i
const PACKAGE_SUPPLY_CHAIN_PATTERN = /(?:^|\/)(?:\.pnpmfile\.[^/]+|\.npmrc|[^/]*\.patch|package\.(?:ya?ml|json5))$|(?:^|\/)patches(?:\/|$)/i
const GIT_INTERNALS_PATTERN = /(?:^|\/)\.git(?:\/|$)/

export function normalizeRepoRelativePath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '')
}

export function matchesGlob(filePath: string, pattern: string): boolean {
  const normalizedPath = normalizeRepoRelativePath(filePath)
  const normalizedPattern = normalizeRepoRelativePath(pattern)
  let regex = '^'
  for (let i = 0; i < normalizedPattern.length; i++) {
    const ch = normalizedPattern[i]!
    if (ch === '*') {
      if (normalizedPattern[i + 1] === '*') {
        if (normalizedPattern[i + 2] === '/') {
          regex += '(?:.+/)?'
          i += 2
        }
        else {
          regex += '.*'
          i += 1
        }
      }
      else {
        regex += '[^/]*'
      }
    }
    else if (ch === '?') {
      regex += '[^/]'
    }
    else {
      regex += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  regex += '$'
  return new RegExp(regex).test(normalizedPath)
}

export function isProtectedPath(filePath: string, extraPatterns: readonly string[] = []): boolean {
  const normalized = normalizeRepoRelativePath(filePath)
  if (normalized.length === 0 || normalized.split('/').includes('..'))
    return true
  if (GIT_INTERNALS_PATTERN.test(normalized))
    return true
  if (
    isAgentFile(normalized)
    || BEHAVIOUR_PATTERN.test(normalized)
    || REPOSITORY_POLICY_PATTERN.test(normalized)
    || PACKAGE_SUPPLY_CHAIN_PATTERN.test(normalized)
  ) {
    return true
  }
  return extraPatterns.some((pattern) => {
    if (matchesGlob(normalized, pattern))
      return true
    const normalizedPattern = normalizeRepoRelativePath(pattern)
    const barePrefix = normalizedPattern.replace(/\/(?:\*\*)?$/, '')
    return barePrefix !== normalizedPattern && barePrefix.length > 0 && matchesGlob(normalized, barePrefix)
  })
}

export function resolveLaneProfile(profile: DaemonProfile, lane: ExecutionLane): ResolvedLaneProfile {
  const laneCfg = profile.lanes?.[lane]
  const defaultAllowMcps = profile.lanes === undefined ? true : lane === 'patch'
  return {
    lane,
    driverOrder: laneCfg?.driverOrder ? [...laneCfg.driverOrder] : [...profile.driverOrder],
    models: { ...profile.models, ...(laneCfg?.models ?? {}) },
    maxConcurrency: laneCfg?.maxConcurrency ?? profile.concurrency,
    ...(laneCfg?.maxJobsPerDay !== undefined ? { maxJobsPerDay: laneCfg.maxJobsPerDay } : {}),
    ...(laneCfg?.minPriorityWhenDegraded !== undefined ? { minPriorityWhenDegraded: laneCfg.minPriorityWhenDegraded } : {}),
    globalRules: laneCfg?.globalRules !== undefined ? [...laneCfg.globalRules] : [...profile.globalRules],
    skills: laneCfg?.skills !== undefined ? [...laneCfg.skills] : [...profile.skills],
    allowMcps: laneCfg?.allowMcps ?? defaultAllowMcps,
    paused: laneCfg?.paused ?? false,
  }
}

export function resolveRepoMcps(
  profile: DaemonProfile,
  repositoryFullName: string,
  trustTier: 'untrusted' | 'trusted',
  allowMcps = true,
): Record<string, McpServerConfig> {
  if (trustTier !== 'trusted' || !allowMcps)
    return {}
  const allowlistedNames = new Set<string>()
  for (const [pattern, names] of Object.entries(profile.repoMcps)) {
    if (pattern.toLowerCase() === repositoryFullName.toLowerCase() || matchesGlob(repositoryFullName.toLowerCase(), pattern.toLowerCase())) {
      for (const name of names)
        allowlistedNames.add(name)
    }
  }
  const resolved: Record<string, McpServerConfig> = {}
  for (const name of allowlistedNames) {
    const server = profile.mcps[name]
    if (server)
      resolved[name] = server
  }
  return resolved
}

function mergeLaneProfileConfig(
  baseLane: LaneProfileConfig | undefined,
  overrideLane: LaneProfileConfig | undefined,
): LaneProfileConfig | undefined {
  if (!baseLane && !overrideLane)
    return undefined
  if (!overrideLane)
    return { ...baseLane }
  if (!baseLane)
    return { ...overrideLane }
  const mergedModels = (baseLane.models !== undefined || overrideLane.models !== undefined)
    ? { ...(baseLane.models ?? {}), ...(overrideLane.models ?? {}) }
    : undefined
  const driverOrder = overrideLane.driverOrder ?? baseLane.driverOrder
  const maxConcurrency = overrideLane.maxConcurrency ?? baseLane.maxConcurrency
  const maxJobsPerDay = overrideLane.maxJobsPerDay ?? baseLane.maxJobsPerDay
  const minPriorityWhenDegraded = overrideLane.minPriorityWhenDegraded ?? baseLane.minPriorityWhenDegraded
  const globalRules = overrideLane.globalRules ?? baseLane.globalRules
  const skills = overrideLane.skills ?? baseLane.skills
  const allowMcps = overrideLane.allowMcps ?? baseLane.allowMcps
  const paused = overrideLane.paused ?? baseLane.paused
  return {
    ...(driverOrder !== undefined ? { driverOrder: [...driverOrder] } : {}),
    ...(mergedModels !== undefined ? { models: mergedModels } : {}),
    ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
    ...(maxJobsPerDay !== undefined ? { maxJobsPerDay } : {}),
    ...(minPriorityWhenDegraded !== undefined ? { minPriorityWhenDegraded } : {}),
    ...(globalRules !== undefined ? { globalRules: [...globalRules] } : {}),
    ...(skills !== undefined ? { skills: [...skills] } : {}),
    ...(allowMcps !== undefined ? { allowMcps } : {}),
    ...(paused !== undefined ? { paused } : {}),
  }
}

export function mergeDaemonProfile(base: DaemonProfile, override?: Partial<DaemonProfile>): DaemonProfile {
  if (!override)
    return base
  const licenseKey = override.licenseKey !== undefined ? override.licenseKey : base.licenseKey
  const mode = override.mode !== undefined ? override.mode : base.mode
  const relayUrl = override.relayUrl !== undefined ? override.relayUrl : base.relayUrl
  const pool = override.pool !== undefined ? override.pool : base.pool
  const allowedLanes = override.allowedLanes !== undefined ? [...override.allowedLanes] : (base.allowedLanes !== undefined ? [...base.allowedLanes] : undefined)
  let lanes: DaemonProfile['lanes']
  if (base.lanes !== undefined || override.lanes !== undefined) {
    const mergedReview = mergeLaneProfileConfig(base.lanes?.review, override.lanes?.review)
    const mergedPatch = mergeLaneProfileConfig(base.lanes?.patch, override.lanes?.patch)
    lanes = {
      ...(mergedReview !== undefined ? { review: mergedReview } : {}),
      ...(mergedPatch !== undefined ? { patch: mergedPatch } : {}),
    }
  }
  return {
    globalRules: override.globalRules ?? base.globalRules,
    skills: override.skills ?? base.skills,
    mcps: { ...base.mcps, ...override.mcps },
    repoMcps: { ...base.repoMcps, ...override.repoMcps },
    protectedPaths: [...new Set([...base.protectedPaths, ...(override.protectedPaths ?? [])])],
    defaultAgent: override.defaultAgent ?? base.defaultAgent,
    driverOrder: override.driverOrder ?? base.driverOrder,
    concurrency: override.concurrency ?? base.concurrency,
    models: { ...base.models, ...override.models },
    privateDetails: [...new Set([...base.privateDetails, ...(override.privateDetails ?? [])])],
    // Trust settings are personal. An override can come from a plugin, so it never changes them.
    ...(base.mine !== undefined ? { mine: base.mine } : {}),
    ...(base.mineOnPublicRepos !== undefined ? { mineOnPublicRepos: base.mineOnPublicRepos } : {}),
    ...(base.allowKeyFor !== undefined ? { allowKeyFor: base.allowKeyFor } : {}),
    ...(base.planLoginNotFor !== undefined ? { planLoginNotFor: base.planLoginNotFor } : {}),
    ...(base.planLoginForLabeledChanges !== undefined ? { planLoginForLabeledChanges: base.planLoginForLabeledChanges } : {}),
    ...(licenseKey !== undefined ? { licenseKey } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(relayUrl !== undefined ? { relayUrl } : {}),
    ...(pool !== undefined ? { pool } : {}),
    ...(allowedLanes !== undefined ? { allowedLanes } : {}),
    ...(lanes !== undefined ? { lanes } : {}),
  }
}

export function validateProfileRelayUrl(raw: unknown): Result<string, TaskFailure> {
  // eslint-disable-next-line no-control-regex
  if (typeof raw !== 'string' || raw.trim().length === 0 || /[\u0000-\u001F\u007F]/.test(raw))
    return err({ _tag: 'Configuration', message: 'relayUrl must be a valid https:// or localhost http:// URL.' })
  const trimmed = raw.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    return err({ _tag: 'Configuration', message: 'relayUrl must be a valid https:// or localhost http:// URL.' })
  }
  if (parsed.username || parsed.password)
    return err({ _tag: 'Configuration', message: 'relayUrl must not include embedded credentials.' })
  const isHttps = parsed.protocol === 'https:'
  const isLocalHttp = parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
  if (!isHttps && !isLocalHttp)
    return err({ _tag: 'Configuration', message: 'relayUrl must use https:// or http://localhost or http://127.0.0.1.' })
  return ok(trimmed.replace(/\/+$/, ''))
}

function readStringArrayField(val: unknown, name: string): Result<string[], TaskFailure> {
  if (val === undefined)
    return ok([])
  if (!Array.isArray(val) || val.some(x => typeof x !== 'string' || x.trim().length === 0))
    return err({ _tag: 'Configuration', message: `${name} must be an array of non-empty strings.` })
  return ok(val.map(x => (x as string).trim()))
}

function parseLaneProfileConfig(raw: unknown, laneName: ExecutionLane): Result<LaneProfileConfig, TaskFailure> {
  const prefix = `lanes.${laneName}`
  if (!isPlainObject(raw))
    return err({ _tag: 'Configuration', message: `${prefix} must be an object.` })

  let driverOrder: ConcreteAgentBackend[] | undefined
  if (raw.driverOrder !== undefined) {
    const parsedOrder = readStringArrayField(raw.driverOrder, `${prefix}.driverOrder`)
    if (parsedOrder._tag === 'Err')
      return parsedOrder
    if (parsedOrder.value.length === 0)
      return err({ _tag: 'Configuration', message: `${prefix}.driverOrder must not be empty.` })
    if (parsedOrder.value.some(d => !VALID_CONCRETE_BACKENDS.has(d as ConcreteAgentBackend)))
      return err({ _tag: 'Configuration', message: `${prefix}.driverOrder entries must be claude, codex, agy, opencode, or http.` })
    driverOrder = parsedOrder.value as ConcreteAgentBackend[]
  }

  let models: Partial<Record<ConcreteAgentBackend, string>> | undefined
  if (raw.models !== undefined) {
    if (!isPlainObject(raw.models))
      return err({ _tag: 'Configuration', message: `${prefix}.models must be a map of driver name to model id.` })
    models = {}
    for (const [key, val] of Object.entries(raw.models)) {
      if (!VALID_CONCRETE_BACKENDS.has(key as ConcreteAgentBackend))
        return err({ _tag: 'Configuration', message: `${prefix}.models.${key} is not a supported driver.` })
      if (typeof val !== 'string' || val.trim().length === 0)
        return err({ _tag: 'Configuration', message: `${prefix}.models.${key} must be a non-empty string.` })
      models[key as ConcreteAgentBackend] = val.trim()
    }
  }

  let maxConcurrency: number | undefined
  if (raw.maxConcurrency !== undefined) {
    if (typeof raw.maxConcurrency !== 'number' || !Number.isSafeInteger(raw.maxConcurrency) || raw.maxConcurrency < 1)
      return err({ _tag: 'Configuration', message: `${prefix}.maxConcurrency must be a positive integer.` })
    maxConcurrency = raw.maxConcurrency
  }

  let maxJobsPerDay: number | undefined
  if (raw.maxJobsPerDay !== undefined) {
    if (typeof raw.maxJobsPerDay !== 'number' || !Number.isSafeInteger(raw.maxJobsPerDay) || raw.maxJobsPerDay < 0)
      return err({ _tag: 'Configuration', message: `${prefix}.maxJobsPerDay must be an integer greater than or equal to 0.` })
    maxJobsPerDay = raw.maxJobsPerDay
  }

  let minPriorityWhenDegraded: number | undefined
  if (raw.minPriorityWhenDegraded !== undefined) {
    if (
      typeof raw.minPriorityWhenDegraded !== 'number'
      || !Number.isSafeInteger(raw.minPriorityWhenDegraded)
      || raw.minPriorityWhenDegraded < -1000
      || raw.minPriorityWhenDegraded > 1000
    ) {
      return err({ _tag: 'Configuration', message: `${prefix}.minPriorityWhenDegraded must be an integer between -1000 and 1000.` })
    }
    minPriorityWhenDegraded = raw.minPriorityWhenDegraded
  }

  let globalRules: string[] | undefined
  if (raw.globalRules !== undefined) {
    const parsedRules = readStringArrayField(raw.globalRules, `${prefix}.globalRules`)
    if (parsedRules._tag === 'Err')
      return parsedRules
    globalRules = parsedRules.value
  }

  let skills: string[] | undefined
  if (raw.skills !== undefined) {
    const parsedSkills = readStringArrayField(raw.skills, `${prefix}.skills`)
    if (parsedSkills._tag === 'Err')
      return parsedSkills
    skills = parsedSkills.value
  }

  let allowMcps: boolean | undefined
  if (raw.allowMcps !== undefined) {
    if (typeof raw.allowMcps !== 'boolean')
      return err({ _tag: 'Configuration', message: `${prefix}.allowMcps must be a boolean.` })
    allowMcps = raw.allowMcps
  }

  let paused: boolean | undefined
  if (raw.paused !== undefined) {
    if (typeof raw.paused !== 'boolean')
      return err({ _tag: 'Configuration', message: `${prefix}.paused must be a boolean.` })
    paused = raw.paused
  }

  return ok({
    ...(driverOrder !== undefined ? { driverOrder } : {}),
    ...(models !== undefined ? { models } : {}),
    ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
    ...(maxJobsPerDay !== undefined ? { maxJobsPerDay } : {}),
    ...(minPriorityWhenDegraded !== undefined ? { minPriorityWhenDegraded } : {}),
    ...(globalRules !== undefined ? { globalRules } : {}),
    ...(skills !== undefined ? { skills } : {}),
    ...(allowMcps !== undefined ? { allowMcps } : {}),
    ...(paused !== undefined ? { paused } : {}),
  })
}

export function parseDaemonProfile(raw: unknown): Result<DaemonProfile, TaskFailure> {
  if (raw === null || raw === undefined)
    return ok({ ...DEFAULT_DAEMON_PROFILE })
  if (!isPlainObject(raw))
    return err({ _tag: 'Configuration', message: 'Daemon profile must be a YAML/JSON object.' })

  const globalRules = readStringArrayField(raw.globalRules, 'globalRules')
  if (globalRules._tag === 'Err')
    return globalRules
  const skills = readStringArrayField(raw.skills, 'skills')
  if (skills._tag === 'Err')
    return skills
  const protectedPaths = readStringArrayField(raw.protectedPaths, 'protectedPaths')
  if (protectedPaths._tag === 'Err')
    return protectedPaths
  const privateDetails = readStringArrayField(raw.privateDetails, 'privateDetails')
  if (privateDetails._tag === 'Err')
    return privateDetails
  const mine = readStringArrayField(raw.mine, 'mine')
  if (mine._tag === 'Err')
    return mine
  if (raw.mineOnPublicRepos !== undefined && typeof raw.mineOnPublicRepos !== 'boolean')
    return err({ _tag: 'Configuration', message: 'mineOnPublicRepos must be true or false.' })
  if (raw.planLoginForLabeledChanges !== undefined && typeof raw.planLoginForLabeledChanges !== 'boolean')
    return err({ _tag: 'Configuration', message: 'planLoginForLabeledChanges must be true or false.' })
  const planLoginNotFor = raw.planLoginNotFor === undefined ? [] : parseLogins(raw.planLoginNotFor)
  // A login that never matches would leave the plan login open for that account.
  if (planLoginNotFor === undefined)
    return err({ _tag: 'Configuration', message: 'planLoginNotFor must be a list of up to 100 GitHub logins, without "@". An app account ends with [bot].' })
  const allowKeyFor = readStringArrayField(raw.allowKeyFor, 'allowKeyFor')
  if (allowKeyFor._tag === 'Err')
    return allowKeyFor
  if (allowKeyFor.value.some(scope => !KEY_SCOPES.includes(scope as KeyScope)))
    return err({ _tag: 'Configuration', message: `allowKeyFor entries must be ${KEY_SCOPES.join(', ')}.` })

  const mcps: Record<string, McpServerConfig> = {}
  if (raw.mcps !== undefined) {
    if (!isPlainObject(raw.mcps))
      return err({ _tag: 'Configuration', message: 'mcps must be a map of server name to config.' })
    for (const [name, cfg] of Object.entries(raw.mcps)) {
      if (!isPlainObject(cfg))
        return err({ _tag: 'Configuration', message: `mcps.${name} must be an object.` })
      const entry: McpServerConfig = {}
      if (typeof cfg.command === 'string' && cfg.command.trim().length > 0)
        entry.command = cfg.command.trim()
      if (Array.isArray(cfg.args) && cfg.args.every(a => typeof a === 'string'))
        entry.args = cfg.args
      if (typeof cfg.url === 'string' && cfg.url.trim().length > 0)
        entry.url = cfg.url.trim()
      if (isPlainObject(cfg.env)) {
        const env: Record<string, string> = {}
        for (const [k, v] of Object.entries(cfg.env)) {
          if (typeof v === 'string')
            env[k] = v
        }
        entry.env = env
      }
      if (!entry.command && !entry.url)
        return err({ _tag: 'Configuration', message: `mcps.${name} must specify command or url.` })
      mcps[name] = entry
    }
  }

  const repoMcps: Record<string, string[]> = {}
  if (raw.repoMcps !== undefined) {
    if (!isPlainObject(raw.repoMcps))
      return err({ _tag: 'Configuration', message: 'repoMcps must be a map of repo pattern to MCP name array.' })
    for (const [repoPattern, names] of Object.entries(raw.repoMcps)) {
      const parsed = readStringArrayField(names, `repoMcps.${repoPattern}`)
      if (parsed._tag === 'Err')
        return parsed
      repoMcps[repoPattern] = parsed.value
    }
  }

  const defaultAgent = (raw.defaultAgent ?? 'auto') as AgentBackend
  if (typeof defaultAgent !== 'string' || !VALID_BACKENDS.has(defaultAgent))
    return err({ _tag: 'Configuration', message: 'defaultAgent must be auto, claude, codex, agy, opencode, or http.' })

  let driverOrder = DEFAULT_DAEMON_PROFILE.driverOrder
  if (raw.driverOrder !== undefined) {
    const parsedOrder = readStringArrayField(raw.driverOrder, 'driverOrder')
    if (parsedOrder._tag === 'Err')
      return parsedOrder
    if (parsedOrder.value.some(d => !VALID_CONCRETE_BACKENDS.has(d as ConcreteAgentBackend)))
      return err({ _tag: 'Configuration', message: 'driverOrder entries must be claude, codex, agy, opencode, or http.' })
    driverOrder = parsedOrder.value as ConcreteAgentBackend[]
  }

  const concurrency = raw.concurrency === undefined ? DEFAULT_DAEMON_PROFILE.concurrency : Number(raw.concurrency)
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 32)
    return err({ _tag: 'Configuration', message: 'concurrency must be an integer between 1 and 32.' })

  const models: Partial<Record<ConcreteAgentBackend, string>> = {}
  if (raw.models !== undefined) {
    if (!isPlainObject(raw.models))
      return err({ _tag: 'Configuration', message: 'models must be a map of driver name to model id.' })
    for (const key of VALID_CONCRETE_BACKENDS) {
      const val = raw.models[key]
      if (val !== undefined) {
        if (typeof val !== 'string' || val.trim().length === 0)
          return err({ _tag: 'Configuration', message: `models.${key} must be a non-empty string.` })
        models[key] = val.trim()
      }
    }
  }

  let licenseKey: string | undefined
  if (raw.licenseKey !== undefined) {
    // eslint-disable-next-line no-control-regex
    if (typeof raw.licenseKey !== 'string' || raw.licenseKey.trim().length === 0 || /[\u0000-\u001F\u007F]/.test(raw.licenseKey))
      return err({ _tag: 'Configuration', message: 'licenseKey must be a single-line non-empty string.' })
    licenseKey = raw.licenseKey.trim()
  }

  let mode: DaemonMachineMode | undefined
  if (raw.mode !== undefined) {
    if (typeof raw.mode !== 'string' || !VALID_DAEMON_MACHINE_MODES.has(raw.mode.trim() as DaemonMachineMode))
      return err({ _tag: 'Configuration', message: 'mode must be laptop or server.' })
    mode = raw.mode.trim() as DaemonMachineMode
  }

  let relayUrl: string | undefined
  if (raw.relayUrl !== undefined) {
    const relayRes = validateProfileRelayUrl(raw.relayUrl)
    if (relayRes._tag === 'Err')
      return relayRes
    relayUrl = relayRes.value
  }

  let pool: string | undefined
  if (raw.pool !== undefined) {
    if (typeof raw.pool !== 'string' || !POOL_NAME_PATTERN.test(raw.pool.trim()))
      return err({ _tag: 'Configuration', message: 'pool must match /^[\\w.-]{1,64}$/.' })
    pool = raw.pool.trim()
  }

  let allowedLanes: ExecutionLane[] | undefined
  if (raw.allowedLanes !== undefined) {
    const parsedLanes = readStringArrayField(raw.allowedLanes, 'allowedLanes')
    if (parsedLanes._tag === 'Err')
      return parsedLanes
    const seen = new Set<ExecutionLane>()
    for (const entry of parsedLanes.value) {
      if (!VALID_EXECUTION_LANES.has(entry as ExecutionLane))
        return err({ _tag: 'Configuration', message: 'allowedLanes entries must be review or patch.' })
      seen.add(entry as ExecutionLane)
    }
    allowedLanes = [...seen]
  }

  let lanes: DaemonProfile['lanes']
  if (raw.lanes !== undefined) {
    if (!isPlainObject(raw.lanes))
      return err({ _tag: 'Configuration', message: 'lanes must be an object with review and/or patch keys.' })
    const parsedLanesObj: { review?: LaneProfileConfig, patch?: LaneProfileConfig } = {}
    for (const [laneKey, laneRaw] of Object.entries(raw.lanes)) {
      if (!VALID_EXECUTION_LANES.has(laneKey as ExecutionLane))
        return err({ _tag: 'Configuration', message: `Unsupported lane "${laneKey}". Expected review or patch.` })
      if (laneRaw === undefined)
        continue
      const parsedLane = parseLaneProfileConfig(laneRaw, laneKey as ExecutionLane)
      if (parsedLane._tag === 'Err')
        return parsedLane
      parsedLanesObj[laneKey as ExecutionLane] = parsedLane.value
    }
    lanes = parsedLanesObj
  }

  return ok({
    globalRules: globalRules.value,
    skills: skills.value,
    mcps,
    repoMcps,
    protectedPaths: protectedPaths.value,
    defaultAgent,
    driverOrder,
    concurrency,
    models,
    privateDetails: privateDetails.value,
    ...(raw.mine !== undefined ? { mine: mine.value } : {}),
    ...(raw.mineOnPublicRepos !== undefined ? { mineOnPublicRepos: raw.mineOnPublicRepos } : {}),
    ...(raw.allowKeyFor !== undefined ? { allowKeyFor: allowKeyFor.value as KeyScope[] } : {}),
    ...(raw.planLoginNotFor !== undefined ? { planLoginNotFor } : {}),
    ...(raw.planLoginForLabeledChanges !== undefined ? { planLoginForLabeledChanges: raw.planLoginForLabeledChanges } : {}),
    ...(licenseKey !== undefined ? { licenseKey } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(relayUrl !== undefined ? { relayUrl } : {}),
    ...(pool !== undefined ? { pool } : {}),
    ...(allowedLanes !== undefined ? { allowedLanes } : {}),
    ...(lanes !== undefined ? { lanes } : {}),
  })
}

export async function loadDaemonProfile(profilePath: string): Promise<Result<DaemonProfile, TaskFailure>> {
  const resolved = resolve(profilePath)
  const rawText = await readFile(resolved, 'utf8').then(ok, (error: unknown) => {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT')
      return ok('')
    return err<TaskFailure>({ _tag: 'Configuration', message: `Cannot read daemon profile ${resolved}.` })
  })
  if (rawText._tag === 'Err')
    return rawText
  if (rawText.value.trim().length === 0)
    return ok({ ...DEFAULT_DAEMON_PROFILE })
  const parsed = await Promise.resolve()
    .then(() => parseYaml(rawText.value) as unknown)
    .then(ok, () => err<TaskFailure>({ _tag: 'Configuration', message: `Invalid YAML in daemon profile ${resolved}.` }))
  if (parsed._tag === 'Err')
    return parsed
  return parseDaemonProfile(parsed.value)
}
