import type { GitHubRestHelper } from './github.ts'
import type { OutsideAuthors } from './outside-authors.ts'
import type { RepoPrConformanceConfig, RepoPrConformanceOptions } from './pr-conformance.ts'
import type { ClassifierMode, SystemRiskProfile } from './presets/classifier.ts'
import type { ReviewPolicy } from './presets/policy.ts'
import type { PullRequestAssessment } from './presets/scoring.ts'
import type { AgentBackend, JobTrigger, SafeOutputType } from './protocol.ts'
import type { Result, TaskFailure } from './types.ts'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { lstat, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { parse as parseYaml } from 'yaml'
import { githubObject } from './github-auth.ts'
import { parseOutsideAuthors } from './outside-authors.ts'
import { isSafeRepoRelativeTemplatePath } from './pr-conformance.ts'
import {
  buildFourAxisClassifierPrompt,
  mergeSystemRiskProfiles,
  parseClassifierMode,
  parseSystemRiskProfile,
} from './presets/classifier.ts'
import { BUILTIN_REVIEW_POLICIES, BUILTIN_SENSITIVE_PATHS, parseReviewPolicyYaml } from './presets/policy.ts'
import { rankNeedsYouPullRequests } from './presets/scoring.ts'
import { VALID_BACKENDS } from './protocol.ts'
import { err, isPlainObject, ok } from './types.ts'

const execFileAsync = promisify(execFile)

export const PULLD_CONFIG_FILENAME = '.pulld.yaml'
export const FLEET_NEEDS_YOU_STATE_KEY = 'fleet-needs-you'
export const FLEET_NEEDS_YOU_MARKER = '<!-- pulld:state:fleet-needs-you -->'
export const IMPLEMENT_TRIGGER_LABEL = 'pulld:implement'
/** A maintainer adds it to start triage on an issue by someone outside the repository. */
export const TRIAGE_TRIGGER_LABEL = 'pulld:triage'
export const REPAIR_TRIGGER_LABEL = 'pulld:repair'
export const REVIEW_TRIGGER_LABEL = 'pulld:review'

export const MAX_PULLD_CONFIG_FILE_BYTES = 1 * 1024 * 1024
const MAX_CONFIG_FILE_BYTES = MAX_PULLD_CONFIG_FILE_BYTES
const MAX_VERIFY_CHARS = 1024
const MAX_REVIEW_PROMPT_CHARS = 32_768
const MAX_MODEL_CHARS = 128
const MAX_POLICY_URL_CHARS = 2048
const MAX_PROTECTED_PATHS = 200
const MAX_PR_CONFORMANCE_AUTHORS = 100
const MAX_AUTHOR_CHARS = 128
const MAX_OPTIONAL_CHECKS = 50
const MAX_CHECK_NAME_CHARS = 255
const MAX_CELL_CHARS = 240
const MARKER_FRAGMENT_PATTERN = /<!--|-->/g

export type NestedPolicyMode = 'inherit' | 'overwrite'

export interface RepoPulldConfig {
  policy: ReviewPolicy
  verify?: string
  reviewPrompt?: string
  inlineFollowUps?: boolean
  allowPushToPrBranch?: boolean
  autoRepair?: boolean
  autoMerge?: boolean
  autoMergeLabel?: string
  prConformance?: RepoPrConformanceConfig
  agent?: AgentBackend
  model?: string
  protectedPaths?: string[]
  aiPolicyUrl?: string
  /** Plain-English system risk profile describing blast radius, high-cost failure modes, and invariants. */
  systemProfile?: SystemRiskProfile
  /** Controls whether the 4-axis classifier shadows (`observe`) or adjusts merge risk (`enforce`). */
  classifierMode?: ClassifierMode
  /** Controls whether parent rules remain in force under subdirectory `.pulld.yaml` files (`inherit` default). */
  nested?: NestedPolicyMode
  /** Labels that activate Break glass mode (in addition to verified reverts). */
  breakGlassLabels?: string[]
  /** `false`: a push that leaves the change the same still gets a small review. */
  reuseApprovalOnSameIntent?: boolean
  /** False takes away the `[skip review]` line, so every pull request gets a review. */
  allowSkipReview?: boolean
  /** `gate.skipProseOnly`: a pull request that changes only documentation gets no review. */
  skipProseOnly?: boolean
  /** Authors outside the repository whose text may reach the agent. Only the root file sets this. Nobody by default. */
  outsideAuthors?: OutsideAuthors
  /** Exact names of checks that a person does not wait for. Only the root file sets this, because checks belong to the whole commit. */
  optionalChecks?: string[]
  /** Optional offline Ed25519 white-label license key (`pulld_lic_v1.<payload>.<sig>`). */
  licenseKey?: string
  /** Settings that no code reads, such as `gate.directionMode`. They change nothing, and the owner should know. */
  unknownSettings?: string[]
  /** Ancestor `.pulld.yaml` paths merged to produce this effective configuration. */
  sourcePolicyFiles?: string[]
}

export type ZeroTouchTrigger = JobTrigger | 'repair' | 'review_comment'
export type ZeroTouchSafeOutputType = SafeOutputType | 'reply_review_comment'

export interface ResolvedEventDefaults {
  trigger: ZeroTouchTrigger
  prompt: string
  allowedOutputs: ZeroTouchSafeOutputType[]
  priority: number
  stateKey?: string
}

export interface ZeroTouchEventInput {
  eventName?: string
  eventAction?: string
  labelName?: string
  commandKind?: string
  config: RepoPulldConfig
}

export interface NeedsYouPullRequestInput {
  repo: string
  prNumber: number
  title?: string
  url?: string
  assessment: PullRequestAssessment
  fleetPriority?: number
}

export interface RenderFleetNeedsYouDigestOptions {
  updatedAt?: string
  incomplete?: boolean
  hasFollowUps?: boolean
}

function configError(message: string): TaskFailure {
  return { _tag: 'Configuration', message }
}

function isValidGitRef(ref: string): boolean {
  return ref.length > 0 && ref.length <= 256 && !ref.startsWith('-') && !/[\s\0~^:?*[\\]/.test(ref) && !ref.includes('..')
}

/** Normalizes a decoded repo-relative path without stripping literal `a/` or `b/` directory names. */
function normalizeLiteralRepoPath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '')
}

export function defaultRepoPulldConfig(): RepoPulldConfig {
  return {
    policy: BUILTIN_REVIEW_POLICIES.balanced,
  }
}

interface KnownSettings { [name: string]: true | KnownSettings }
const MERGE_RISK: KnownSettings = { sensitivePaths: { add: true }, ignorePaths: true, containedPaths: true }
/** Every setting that code reads. `version` changes nothing, but nobody expects that it does. */
const KNOWN_SETTINGS: KnownSettings = {
  ...Object.fromEntries([
    'version',
    'preset',
    'verify',
    'reviewPrompt',
    'inlineFollowUps',
    'allowPushToPrBranch',
    'autoRepair',
    'autoMerge',
    'autoMergeLabel',
    'agent',
    'model',
    'protectedPaths',
    'ignorePaths',
    'aiPolicyUrl',
    'classifierMode',
    'nested',
    'breakGlassLabels',
    'reuseApprovalOnSameIntent',
    'allowSkipReview',
    'outsideAuthors',
    'optionalChecks',
    'licenseKey',
    // An unknown name in here is an error already.
    'prConformance',
  ].map(name => [name, true as const])),
  sensitivePaths: { add: true },
  labels: { ready: true, spec: true, needsInfo: true, autoMerge: true },
  review: { roles: true, ignorePaths: true, mergeRisk: MERGE_RISK },
  mergeRisk: MERGE_RISK,
  reviewers: { set: true, add: true },
  policy: {
    fastMerge: { minEase: true, minConfidence: true, allowSanityProof: true, docsAndDepsOnly: true, requireTestChange: true },
    sensitivePaths: { add: true },
    ignorePaths: true,
    containedPaths: true,
    repairMaxRounds: true,
  },
  systemProfile: { productType: true, description: true, highCostFailureModes: true, invariants: true },
  gate: { enabled: true, skipProseOnly: true },
}

function findUnknownSettings(raw: Record<string, unknown>, known = KNOWN_SETTINGS, prefix = ''): string[] {
  return Object.entries(raw).flatMap(([name, value]) => {
    const inside = Object.hasOwn(known, name) ? known[name]! : undefined
    if (inside === undefined)
      return [prefix + name.replaceAll(/[^\w-]/g, '?').slice(0, 60)]
    return inside !== true && isPlainObject(value) ? findUnknownSettings(value, inside, `${prefix}${name}.`) : []
  })
}

const MAX_NAMED_SETTINGS = 20

/** One sentence for the log and for `pulldemon doctor`, or nothing when every setting works. */
export function describeUnknownSettings(names: readonly string[] | undefined): string | undefined {
  if (!names?.length)
    return
  const more = names.length - MAX_NAMED_SETTINGS
  return `Pulldemon does not know ${names.length === 1 ? 'this setting' : 'these settings'} in .pulld.yaml, so ${names.length === 1 ? 'it does' : 'they do'} nothing: ${names.slice(0, MAX_NAMED_SETTINGS).join(', ')}${more > 0 ? ` and ${more} more` : ''}.`
}

/** Parses `.pulld.yaml` text into a validated `RepoPulldConfig`, defaulting to `balanced` when empty. */
export function parseRepoPulldConfigYaml(yamlText: string): Result<RepoPulldConfig, TaskFailure> {
  if (yamlText.trim().length === 0)
    return ok(defaultRepoPulldConfig())

  let raw: unknown
  try {
    raw = parseYaml(yamlText)
  }
  catch {
    return err(configError('Invalid YAML in .pulld.yaml.'))
  }

  if (raw === null || raw === undefined)
    return ok(defaultRepoPulldConfig())
  if (!isPlainObject(raw))
    return err(configError('.pulld.yaml must be a YAML object.'))

  const policyResult = parseReviewPolicyYaml(yamlText)
  if (policyResult._tag === 'Err')
    return policyResult

  let verify: string | undefined
  if (raw.verify !== undefined) {
    if (typeof raw.verify !== 'string' || raw.verify.trim().length === 0 || raw.verify.length > MAX_VERIFY_CHARS || /[\r\n\0]/.test(raw.verify))
      return err(configError('verify must be a single-line non-empty string up to 1024 chars.'))
    verify = raw.verify.trim()
  }

  let reviewPrompt: string | undefined
  if (raw.reviewPrompt !== undefined) {
    if (typeof raw.reviewPrompt !== 'string' || raw.reviewPrompt.trim().length === 0 || raw.reviewPrompt.length > MAX_REVIEW_PROMPT_CHARS)
      return err(configError('reviewPrompt must be a non-empty string up to 32768 chars.'))
    reviewPrompt = raw.reviewPrompt.trim()
  }

  let inlineFollowUps: boolean | undefined
  if (raw.inlineFollowUps !== undefined) {
    if (typeof raw.inlineFollowUps !== 'boolean')
      return err(configError('inlineFollowUps must be a boolean.'))
    inlineFollowUps = raw.inlineFollowUps
  }

  let allowPushToPrBranch: boolean | undefined
  if (raw.allowPushToPrBranch !== undefined) {
    if (typeof raw.allowPushToPrBranch !== 'boolean')
      return err(configError('allowPushToPrBranch must be a boolean.'))
    allowPushToPrBranch = raw.allowPushToPrBranch
  }

  let autoRepair: boolean | undefined
  if (raw.autoRepair !== undefined) {
    if (typeof raw.autoRepair !== 'boolean')
      return err(configError('autoRepair must be a boolean.'))
    autoRepair = raw.autoRepair
  }

  let autoMerge: boolean | undefined
  if (raw.autoMerge !== undefined) {
    if (typeof raw.autoMerge !== 'boolean')
      return err(configError('autoMerge must be a boolean.'))
    autoMerge = raw.autoMerge
  }

  let autoMergeLabel: string | undefined
  if (raw.autoMergeLabel !== undefined) {
    // eslint-disable-next-line no-control-regex
    if (typeof raw.autoMergeLabel !== 'string' || raw.autoMergeLabel.trim().length === 0 || raw.autoMergeLabel.length > 64 || /[\u0000-\u001F\u007F]/.test(raw.autoMergeLabel))
      return err(configError('autoMergeLabel must be a non-empty string up to 64 chars.'))
    autoMergeLabel = raw.autoMergeLabel.trim()
  }
  else if (isPlainObject(raw.labels) && raw.labels.autoMerge !== undefined) {
    // eslint-disable-next-line no-control-regex
    if (typeof raw.labels.autoMerge !== 'string' || raw.labels.autoMerge.trim().length === 0 || raw.labels.autoMerge.length > 64 || /[\u0000-\u001F\u007F]/.test(raw.labels.autoMerge))
      return err(configError('labels.autoMerge must be a non-empty string up to 64 chars.'))
    autoMergeLabel = raw.labels.autoMerge.trim()
  }

  let prConformance: RepoPrConformanceConfig | undefined
  if (raw.prConformance !== undefined) {
    if (typeof raw.prConformance === 'boolean') {
      prConformance = raw.prConformance
    }
    else if (isPlainObject(raw.prConformance)) {
      const allowedKeys = new Set(['authors', 'template', 'disclosure', 'forbidVerificationSection', 'conventionalTitle'])
      for (const key of Object.keys(raw.prConformance)) {
        if (!allowedKeys.has(key))
          return err(configError(`Unknown prConformance option: "${key}".`))
      }
      const parsedOptions: RepoPrConformanceOptions = {}
      if (raw.prConformance.authors !== undefined) {
        if (!Array.isArray(raw.prConformance.authors) || raw.prConformance.authors.length > MAX_PR_CONFORMANCE_AUTHORS)
          return err(configError(`prConformance.authors must be an array of at most ${MAX_PR_CONFORMANCE_AUTHORS} strings.`))
        const cleanedAuthors: string[] = []
        for (const item of raw.prConformance.authors) {
          // eslint-disable-next-line no-control-regex
          if (typeof item !== 'string' || item.trim().length === 0 || item.length > MAX_AUTHOR_CHARS || /[\u0000-\u001F\u007F]/.test(item))
            return err(configError('prConformance.authors entries must be non-empty strings without control characters.'))
          const trimmed = item.trim()
          if (!cleanedAuthors.includes(trimmed))
            cleanedAuthors.push(trimmed)
        }
        parsedOptions.authors = cleanedAuthors
      }
      if (raw.prConformance.template !== undefined) {
        if (typeof raw.prConformance.template !== 'string')
          return err(configError('prConformance.template must be a repo-relative path string.'))
        const cleanedTemplate = raw.prConformance.template.trim().replace(/^\.\//, '')
        if (!isSafeRepoRelativeTemplatePath(cleanedTemplate))
          return err(configError('prConformance.template must be a valid repo-relative path without traversal or control characters.'))
        parsedOptions.template = cleanedTemplate
      }
      if (raw.prConformance.disclosure !== undefined) {
        // eslint-disable-next-line no-control-regex
        if (typeof raw.prConformance.disclosure !== 'string' || raw.prConformance.disclosure.trim().length === 0 || raw.prConformance.disclosure.length > 300 || /[\u0000-\u001F\u007F]/.test(raw.prConformance.disclosure))
          return err(configError('prConformance.disclosure must be a non-empty single-line string up to 300 chars.'))
        parsedOptions.disclosure = raw.prConformance.disclosure.trim()
      }
      if (raw.prConformance.forbidVerificationSection !== undefined) {
        if (typeof raw.prConformance.forbidVerificationSection !== 'boolean')
          return err(configError('prConformance.forbidVerificationSection must be a boolean.'))
        parsedOptions.forbidVerificationSection = raw.prConformance.forbidVerificationSection
      }
      if (raw.prConformance.conventionalTitle !== undefined) {
        if (typeof raw.prConformance.conventionalTitle !== 'boolean')
          return err(configError('prConformance.conventionalTitle must be a boolean.'))
        parsedOptions.conventionalTitle = raw.prConformance.conventionalTitle
      }
      prConformance = parsedOptions
    }
    else {
      return err(configError('prConformance must be a boolean or an options object.'))
    }
  }

  let agent: AgentBackend | undefined
  if (raw.agent !== undefined) {
    if (typeof raw.agent !== 'string' || !VALID_BACKENDS.has(raw.agent.trim() as AgentBackend))
      return err(configError('agent must be auto, claude, codex, agy, or opencode.'))
    agent = raw.agent.trim() as AgentBackend
  }

  let model: string | undefined
  if (raw.model !== undefined) {
    // eslint-disable-next-line no-control-regex
    if (typeof raw.model !== 'string' || raw.model.trim().length === 0 || raw.model.length > MAX_MODEL_CHARS || /[\u0000-\u001F\u007F]/.test(raw.model))
      return err(configError('model must be a non-empty string up to 128 chars.'))
    model = raw.model.trim()
  }

  let protectedPaths: string[] | undefined
  if (raw.protectedPaths !== undefined) {
    if (!Array.isArray(raw.protectedPaths) || raw.protectedPaths.length > MAX_PROTECTED_PATHS)
      return err(configError(`protectedPaths must be an array of at most ${MAX_PROTECTED_PATHS} strings.`))
    const cleaned: string[] = []
    for (const item of raw.protectedPaths) {
      // eslint-disable-next-line no-control-regex
      if (typeof item !== 'string' || item.trim().length === 0 || /[\u0000-\u001F\u007F]/.test(item))
        return err(configError('protectedPaths entries must be non-empty strings.'))
      const trimmed = item.trim()
      if (!cleaned.includes(trimmed))
        cleaned.push(trimmed)
    }
    protectedPaths = cleaned
  }

  let aiPolicyUrl: string | undefined
  if (raw.aiPolicyUrl !== undefined) {
    if (typeof raw.aiPolicyUrl !== 'string')
      return err(configError('aiPolicyUrl must be a valid https:// URL.'))
    const trimmed = raw.aiPolicyUrl.trim()
    // eslint-disable-next-line no-control-regex
    if (!trimmed.startsWith('https://') || trimmed.length > MAX_POLICY_URL_CHARS || /[\u0000-\u001F\u007F\s()[\]<>]/.test(trimmed))
      return err(configError('aiPolicyUrl must be a valid https:// URL without whitespace, brackets, parentheses, or credentials.'))
    let parsedUrl: URL
    try {
      parsedUrl = new URL(trimmed)
    }
    catch {
      return err(configError('aiPolicyUrl must be a valid https:// URL without whitespace, brackets, parentheses, or credentials.'))
    }
    if (parsedUrl.protocol !== 'https:' || parsedUrl.hostname.length === 0 || parsedUrl.username.length > 0 || parsedUrl.password.length > 0)
      return err(configError('aiPolicyUrl must be a valid https:// URL without whitespace, brackets, parentheses, or credentials.'))
    aiPolicyUrl = trimmed
  }

  let systemProfile: SystemRiskProfile | undefined
  if (raw.systemProfile !== undefined) {
    const parsedProfile = parseSystemRiskProfile(raw.systemProfile, 'systemProfile')
    if (parsedProfile._tag === 'Err')
      return parsedProfile
    systemProfile = parsedProfile.value
  }

  let classifierMode: ClassifierMode | undefined
  if (raw.classifierMode !== undefined) {
    const parsedMode = parseClassifierMode(raw.classifierMode, 'classifierMode')
    if (parsedMode._tag === 'Err')
      return parsedMode
    classifierMode = parsedMode.value
  }

  let nested: NestedPolicyMode | undefined
  if (raw.nested !== undefined) {
    if (raw.nested !== 'inherit' && raw.nested !== 'overwrite')
      return err(configError('nested must be "inherit" or "overwrite".'))
    nested = raw.nested
  }

  let breakGlassLabels: string[] | undefined
  if (raw.breakGlassLabels !== undefined) {
    if (!Array.isArray(raw.breakGlassLabels) || raw.breakGlassLabels.length > 32)
      return err(configError('breakGlassLabels must be an array of at most 32 strings.'))
    const cleaned: string[] = []
    for (const item of raw.breakGlassLabels) {
      // eslint-disable-next-line no-control-regex
      if (typeof item !== 'string' || item.trim().length === 0 || item.length > 64 || /[\u0000-\u001F\u007F]/.test(item))
        return err(configError('breakGlassLabels entries must be non-empty strings up to 64 chars.'))
      const trimmed = item.trim()
      if (!cleaned.includes(trimmed))
        cleaned.push(trimmed)
    }
    breakGlassLabels = cleaned
  }

  let reuseApprovalOnSameIntent: boolean | undefined
  if (raw.reuseApprovalOnSameIntent !== undefined) {
    if (typeof raw.reuseApprovalOnSameIntent !== 'boolean')
      return err(configError('reuseApprovalOnSameIntent must be a boolean.'))
    reuseApprovalOnSameIntent = raw.reuseApprovalOnSameIntent
  }

  if (raw.allowSkipReview !== undefined && typeof raw.allowSkipReview !== 'boolean')
    return err(configError('allowSkipReview must be a boolean.'))

  let skipProseOnly: boolean | undefined
  if (raw.gate !== undefined) {
    if (!isPlainObject(raw.gate))
      return err(configError('gate must be an object.'))
    const { enabled, skipProseOnly: skips } = raw.gate
    if ((enabled !== undefined && typeof enabled !== 'boolean') || (skips !== undefined && typeof skips !== 'boolean'))
      return err(configError('gate.enabled and gate.skipProseOnly must be booleans.'))
    skipProseOnly = enabled === false ? false : skips
  }

  const outsideAuthors = parseOutsideAuthors(raw.outsideAuthors)
  if (raw.outsideAuthors !== undefined && outsideAuthors === undefined)
    return err(configError('outsideAuthors must be true, false, or a list of up to 100 GitHub logins. An app account ends with [bot].'))

  let optionalChecks: string[] | undefined
  if (raw.optionalChecks !== undefined) {
    // eslint-disable-next-line no-control-regex
    if (!Array.isArray(raw.optionalChecks) || raw.optionalChecks.length > MAX_OPTIONAL_CHECKS || raw.optionalChecks.some(item => typeof item !== 'string' || item.trim().length === 0 || item.length > MAX_CHECK_NAME_CHARS || /[\u0000-\u001F\u007F]/.test(item)))
      return err(configError(`optionalChecks must be a list of up to ${MAX_OPTIONAL_CHECKS} exact check names.`))
    optionalChecks = [...new Set((raw.optionalChecks as string[]).map(item => item.trim()))]
  }

  let licenseKey: string | undefined
  if (raw.licenseKey !== undefined) {
    // eslint-disable-next-line no-control-regex
    if (typeof raw.licenseKey !== 'string' || raw.licenseKey.trim().length === 0 || raw.licenseKey.length > 2048 || /[\u0000-\u001F\u007F]/.test(raw.licenseKey))
      return err(configError('licenseKey must be a single-line non-empty string up to 2048 chars.'))
    licenseKey = raw.licenseKey.trim()
  }

  const unknownSettings = findUnknownSettings(raw)
  return ok({
    policy: policyResult.value,
    ...(unknownSettings.length > 0 ? { unknownSettings } : {}),
    ...(verify !== undefined ? { verify } : {}),
    ...(reviewPrompt !== undefined ? { reviewPrompt } : {}),
    ...(inlineFollowUps !== undefined ? { inlineFollowUps } : {}),
    ...(allowPushToPrBranch !== undefined ? { allowPushToPrBranch } : {}),
    ...(autoRepair !== undefined ? { autoRepair } : {}),
    ...(autoMerge !== undefined ? { autoMerge } : {}),
    ...(autoMergeLabel !== undefined ? { autoMergeLabel } : {}),
    ...(prConformance !== undefined ? { prConformance } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(protectedPaths !== undefined ? { protectedPaths } : {}),
    ...(aiPolicyUrl !== undefined ? { aiPolicyUrl } : {}),
    ...(systemProfile !== undefined ? { systemProfile } : {}),
    ...(classifierMode !== undefined ? { classifierMode } : {}),
    ...(nested !== undefined ? { nested } : {}),
    ...(breakGlassLabels !== undefined ? { breakGlassLabels } : {}),
    ...(reuseApprovalOnSameIntent !== undefined ? { reuseApprovalOnSameIntent } : {}),
    ...(raw.allowSkipReview !== undefined ? { allowSkipReview: raw.allowSkipReview } : {}),
    ...(skipProseOnly !== undefined ? { skipProseOnly } : {}),
    ...(outsideAuthors !== undefined ? { outsideAuthors } : {}),
    ...(optionalChecks !== undefined ? { optionalChecks } : {}),
    ...(licenseKey !== undefined ? { licenseKey } : {}),
  })
}

export interface LoadRepoPulldConfigOptions {
  literalBranchName?: boolean
  /** Exact 40-char git commit SHA to read `.pulld.yaml` layers from instead of resolving a mutable branch ref. */
  commitSha?: string
}

const COMMIT_SHA_40_PATTERN = /^[0-9a-f]{40}$/i

async function resolveGitBaseRef(
  workspaceRoot: string,
  baseRef: string | undefined,
  options?: LoadRepoPulldConfigOptions,
): Promise<Result<string, TaskFailure>> {
  if (options?.commitSha !== undefined) {
    const trimmedSha = options.commitSha.trim()
    if (!COMMIT_SHA_40_PATTERN.test(trimmedSha))
      return err(configError(`Invalid commitSha for repository policy: ${options.commitSha}.`))
    const verifiedCommit = await execFileAsync('git', ['rev-parse', '--verify', '--quiet', `${trimmedSha}^{commit}`], {
      cwd: workspaceRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024,
    }).then(res => res.stdout.trim(), () => null)
    if (!verifiedCommit || verifiedCommit.toLowerCase() !== trimmedSha.toLowerCase())
      return err(configError(`Cannot resolve base commit "${trimmedSha}" in workspace.`))
    return ok(verifiedCommit)
  }

  if (!baseRef || !isValidGitRef(baseRef))
    return err(configError(`Invalid baseRef for repository policy: ${baseRef ?? ''}.`))

  const literal = options?.literalBranchName === true
  if (!literal && baseRef.startsWith('refs/') && !baseRef.startsWith('refs/heads/') && !baseRef.startsWith('refs/remotes/'))
    return err(configError(`baseRef for repository policy must be a branch ref, got "${baseRef}".`))

  const candidates = literal
    ? [`refs/remotes/origin/${baseRef}`, `refs/heads/${baseRef}`]
    : baseRef.startsWith('refs/')
      ? [baseRef]
      : baseRef.startsWith('origin/')
        ? [`refs/remotes/${baseRef}`]
        : [`refs/remotes/origin/${baseRef}`, `refs/heads/${baseRef}`]
  for (const candidate of candidates) {
    // Use `git show-ref --verify` so lookup matches only exact branch refs and never falls back to refs/tags/*.
    const exactRefOid = await execFileAsync('git', ['show-ref', '--verify', '--hash', '--', candidate], {
      cwd: workspaceRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024,
    }).then(res => res.stdout.trim(), () => null)
    if (!exactRefOid || !/^[0-9a-f]{40}$/i.test(exactRefOid))
      continue
    const verifiedCommit = await execFileAsync('git', ['rev-parse', '--verify', '--quiet', `${exactRefOid}^{commit}`], {
      cwd: workspaceRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024,
    }).then(res => res.stdout.trim(), () => null)
    if (verifiedCommit && /^[0-9a-f]{40}$/i.test(verifiedCommit))
      return ok(verifiedCommit)
  }

  return err(configError(`Cannot resolve baseRef "${baseRef}" in workspace.`))
}

async function readGitConfigFile(
  workspaceRoot: string,
  resolvedBaseRef: string,
  relativeConfigPath = PULLD_CONFIG_FILENAME,
): Promise<Result<string | null, TaskFailure>> {
  const normalizedPath = normalizeLiteralRepoPath(relativeConfigPath)
  const treeResult = await execFileAsync('git', ['ls-tree', '--', resolvedBaseRef, normalizedPath], {
    cwd: workspaceRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024,
  }).then(result => ok(result.stdout.trim()), (error: unknown) => err(configError(
    `Cannot inspect ${normalizedPath} in ${resolvedBaseRef}: ${error instanceof Error ? error.message : String(error)}.`,
  )))
  if (treeResult._tag === 'Err')
    return treeResult

  if (treeResult.value.length === 0)
    return ok(null)

  const firstLine = treeResult.value.split('\n')[0] ?? ''
  const tabIndex = firstLine.indexOf('\t')
  const meta = tabIndex >= 0 ? firstLine.slice(0, tabIndex) : ''
  const pathCol = tabIndex >= 0 ? firstLine.slice(tabIndex + 1) : ''
  const match = /^(\d{6}) (\w+) [0-9a-f]+$/.exec(meta)
  if (!match || (match[1] !== '100644' && match[1] !== '100755') || match[2] !== 'blob' || pathCol !== normalizedPath)
    return err(configError(`${normalizedPath} in ${resolvedBaseRef} must be a regular file.`))

  return execFileAsync('git', ['show', `${resolvedBaseRef}:${normalizedPath}`], {
    cwd: workspaceRoot,
    encoding: 'utf8',
    maxBuffer: MAX_CONFIG_FILE_BYTES,
  }).then(result => ok(result.stdout), (error: unknown) => err(configError(
    `Cannot read ${normalizedPath} from ${resolvedBaseRef}: ${error instanceof Error ? error.message : String(error)}.`,
  )))
}

const PRESET_STRICTNESS_RANK: Record<ReviewPolicy['preset'], number> = {
  strict: 4,
  balanced: 3,
  frugal: 2,
  rapid: 1,
}

function scopeNestedPatterns(patterns: readonly string[] | undefined, folderPrefix: string): string[] {
  if (!patterns || patterns.length === 0)
    return []
  if (!folderPrefix)
    return [...patterns]
  return patterns.map((pattern) => {
    const clean = normalizeLiteralRepoPath(pattern)
    if (clean.startsWith('**/') || clean.startsWith(`${folderPrefix}/`))
      return clean
    return `${folderPrefix}/${clean}`
  })
}

/**
 * Merges a parent `.pulld.yaml` configuration with a nested subdirectory `.pulld.yaml`.
 *
 * When `parent.nested !== 'overwrite'` (default `'inherit'`), parent invariants,
 * protected paths, built-in sensitive paths, and stricter constraints stay in force.
 */
export function mergeNestedRepoPulldConfig(
  parent: RepoPulldConfig,
  child: RepoPulldConfig,
  childDir: string,
): RepoPulldConfig {
  const inherit = parent.nested !== 'overwrite'
  const folderPrefix = childDir === '.' ? '' : normalizeLiteralRepoPath(childDir)

  const childSensitive = scopeNestedPatterns(child.policy.mergeRisk.sensitivePaths, folderPrefix)
  const childContained = scopeNestedPatterns(child.policy.mergeRisk.containedPaths, folderPrefix)
  const childIgnore = scopeNestedPatterns(child.policy.mergeRisk.ignorePaths, folderPrefix)
  const childProtected = scopeNestedPatterns(child.protectedPaths, folderPrefix)

  const sensitivePaths = [...new Set([
    ...BUILTIN_SENSITIVE_PATHS,
    ...(inherit ? parent.policy.mergeRisk.sensitivePaths : []),
    ...childSensitive,
  ])]
  const protectedPaths = [...new Set([
    ...(parent.protectedPaths ?? []),
    ...childProtected,
  ])]
  const ignorePaths = [...new Set([
    ...(inherit ? (parent.policy.mergeRisk.ignorePaths ?? []) : []),
    ...childIgnore,
  ])]
  const reviewers = inherit
    ? [...new Set([...parent.policy.reviewers, ...child.policy.reviewers])]
    : [...child.policy.reviewers]

  // Under nested: inherit, every ancestor layer's containedPaths stays an AND constraint
  // so a child glob can never widen an inherited containment allowlist.
  const parentGroups: string[][] = parent.policy.mergeRisk.containedPathGroups && parent.policy.mergeRisk.containedPathGroups.length > 0
    ? parent.policy.mergeRisk.containedPathGroups.map(group => [...group])
    : parent.policy.mergeRisk.containedPaths.length > 0
      ? [[...parent.policy.mergeRisk.containedPaths]]
      : []
  const childGroups: string[][] = childContained.length > 0 ? [childContained] : []
  const mergedContainedGroups = inherit
    ? [...parentGroups, ...childGroups]
    : (childGroups.length > 0 ? childGroups : parentGroups)
  const mergedContainedPaths = mergedContainedGroups.length === 1
    ? [...mergedContainedGroups[0]!]
    : childContained.length > 0
      ? childContained
      : [...parent.policy.mergeRisk.containedPaths]

  const mergedPolicy: ReviewPolicy = {
    ...child.policy,
    reviewers,
    fastMerge: {
      minEase: inherit
        ? Math.max(parent.policy.fastMerge.minEase, child.policy.fastMerge.minEase) as 3 | 4 | 5
        : child.policy.fastMerge.minEase,
      minConfidence: inherit
        ? Math.max(parent.policy.fastMerge.minConfidence, child.policy.fastMerge.minConfidence)
        : child.policy.fastMerge.minConfidence,
      allowSanityProof: inherit
        ? (parent.policy.fastMerge.allowSanityProof && child.policy.fastMerge.allowSanityProof)
        : child.policy.fastMerge.allowSanityProof,
      docsAndDepsOnly: inherit
        ? (parent.policy.fastMerge.docsAndDepsOnly || child.policy.fastMerge.docsAndDepsOnly)
        : child.policy.fastMerge.docsAndDepsOnly,
      requireTestChange: inherit
        ? (parent.policy.fastMerge.requireTestChange || child.policy.fastMerge.requireTestChange)
        : child.policy.fastMerge.requireTestChange,
    },
    mergeRisk: {
      ...child.policy.mergeRisk,
      maximumChangedFiles: inherit
        ? Math.min(parent.policy.mergeRisk.maximumChangedFiles, child.policy.mergeRisk.maximumChangedFiles)
        : child.policy.mergeRisk.maximumChangedFiles,
      maximumChangedLines: inherit
        ? Math.min(parent.policy.mergeRisk.maximumChangedLines, child.policy.mergeRisk.maximumChangedLines)
        : child.policy.mergeRisk.maximumChangedLines,
      sensitivePaths,
      ...(inherit && parent.policy.mergeRisk.explicitManifestSensitivity ? { explicitManifestSensitivity: true } : {}),
      containedPaths: mergedContainedPaths,
      ...(mergedContainedGroups.length > 0 ? { containedPathGroups: mergedContainedGroups } : {}),
      ignorePaths,
      requireTestChange: inherit
        ? (parent.policy.mergeRisk.requireTestChange || child.policy.mergeRisk.requireTestChange)
        : child.policy.mergeRisk.requireTestChange,
    },
    repairMaxRounds: Math.min(parent.policy.repairMaxRounds, child.policy.repairMaxRounds),
  }

  const mergedProfile = mergeSystemRiskProfiles(parent.systemProfile, child.systemProfile)
  const mergedBreakGlass = [...new Set([...(parent.breakGlassLabels ?? []), ...(child.breakGlassLabels ?? [])])]
  const sources = [...new Set([
    ...(parent.sourcePolicyFiles ?? []),
    ...(child.sourcePolicyFiles ?? (folderPrefix ? [`${folderPrefix}/${PULLD_CONFIG_FILENAME}`] : [PULLD_CONFIG_FILENAME])),
  ])]

  const mergedClassifierMode = child.classifierMode ?? parent.classifierMode
  const mergedReuseApproval = child.reuseApprovalOnSameIntent ?? parent.reuseApprovalOnSameIntent
  const mergedAutoRepair = inherit && parent.autoRepair === false
    ? false
    : (child.autoRepair ?? parent.autoRepair)
  const mergedAllowPushToPrBranch = inherit && parent.allowPushToPrBranch === false
    ? false
    : (child.allowPushToPrBranch ?? parent.allowPushToPrBranch)
  return {
    ...parent,
    ...child,
    policy: mergedPolicy,
    ...(protectedPaths.length > 0 ? { protectedPaths } : {}),
    ...(mergedProfile ? { systemProfile: mergedProfile } : {}),
    ...(mergedBreakGlass.length > 0 ? { breakGlassLabels: mergedBreakGlass } : {}),
    ...(mergedClassifierMode !== undefined ? { classifierMode: mergedClassifierMode } : {}),
    ...(mergedReuseApproval !== undefined ? { reuseApprovalOnSameIntent: mergedReuseApproval } : {}),
    ...(mergedAutoRepair !== undefined ? { autoRepair: mergedAutoRepair } : {}),
    ...(mergedAllowPushToPrBranch !== undefined ? { allowPushToPrBranch: mergedAllowPushToPrBranch } : {}),
    ...(inherit && parent.allowSkipReview === false ? { allowSkipReview: false } : {}),
    ...(inherit && parent.skipProseOnly === false ? { skipProseOnly: false } : {}),
    sourcePolicyFiles: sources,
  }
}

/** Combines multiple folder-level effective configs using strictest-wins semantics across touched files. */
export function combineEffectiveRepoPulldConfigs(configs: readonly RepoPulldConfig[]): RepoPulldConfig {
  if (configs.length === 0)
    return defaultRepoPulldConfig()
  if (configs.length === 1)
    return configs[0]!

  let acc = configs[0]!
  for (let i = 1; i < configs.length; i++) {
    const next = configs[i]!
    const stricterPreset = PRESET_STRICTNESS_RANK[next.policy.preset] > PRESET_STRICTNESS_RANK[acc.policy.preset]
      ? next.policy
      : acc.policy
    const sensitivePaths = [...new Set([
      ...BUILTIN_SENSITIVE_PATHS,
      ...acc.policy.mergeRisk.sensitivePaths,
      ...next.policy.mergeRisk.sensitivePaths,
    ])]
    const protectedPaths = [...new Set([
      ...(acc.protectedPaths ?? []),
      ...(next.protectedPaths ?? []),
    ])]
    const reviewers = [...new Set([...acc.policy.reviewers, ...next.policy.reviewers])]
    // Never widen ignorePaths by unioning sibling-only ignore globs; keep only globs shared by both configs.
    const nextIgnoreSet = new Set(next.policy.mergeRisk.ignorePaths ?? [])
    const ignorePaths = (acc.policy.mergeRisk.ignorePaths ?? []).filter(pattern => nextIgnoreSet.has(pattern))
    const mergedPerFileIgnore: Record<string, readonly string[]> = {
      ...(acc.policy.mergeRisk.perFileIgnorePaths ?? {}),
      ...(next.policy.mergeRisk.perFileIgnorePaths ?? {}),
    }
    const hasPerFileIgnore = Object.keys(mergedPerFileIgnore).length > 0
    const mergedProfile = mergeSystemRiskProfiles(acc.systemProfile, next.systemProfile)
    const classifierMode = (acc.classifierMode === 'observe' || next.classifierMode === 'observe')
      ? 'observe'
      : (acc.classifierMode ?? next.classifierMode)

    const mergedAutoMerge = acc.autoMerge === false || next.autoMerge === false ? false : (acc.autoMerge ?? next.autoMerge)
    const mergedAutoRepair = acc.autoRepair === false || next.autoRepair === false
      ? false
      : (acc.autoRepair === true && next.autoRepair === true ? true : undefined)
    const mergedAllowPushToPrBranch = acc.allowPushToPrBranch === false || next.allowPushToPrBranch === false
      ? false
      : (acc.allowPushToPrBranch === true && next.allowPushToPrBranch === true ? true : undefined)
    const mergedReuseApproval = acc.reuseApprovalOnSameIntent === false || next.reuseApprovalOnSameIntent === false
      ? false
      : (acc.reuseApprovalOnSameIntent ?? next.reuseApprovalOnSameIntent)

    // Preserve every folder's containment restrictions via per-file maps and AND-groups
    // so sibling folders can never widen or undo another folder's containedPaths rules.
    const accGroups = acc.policy.mergeRisk.containedPathGroups && acc.policy.mergeRisk.containedPathGroups.length > 0
      ? acc.policy.mergeRisk.containedPathGroups.map(group => [...group])
      : acc.policy.mergeRisk.containedPaths.length > 0
        ? [[...acc.policy.mergeRisk.containedPaths]]
        : []
    const nextGroups = next.policy.mergeRisk.containedPathGroups && next.policy.mergeRisk.containedPathGroups.length > 0
      ? next.policy.mergeRisk.containedPathGroups.map(group => [...group])
      : next.policy.mergeRisk.containedPaths.length > 0
        ? [[...next.policy.mergeRisk.containedPaths]]
        : []
    const combinedGroups = [...accGroups, ...nextGroups]
    const mergedPerFileContained: Record<string, ReadonlyArray<readonly string[]>> = {
      ...(acc.policy.mergeRisk.perFileContainedPaths ?? {}),
      ...(next.policy.mergeRisk.perFileContainedPaths ?? {}),
    }
    const hasPerFileContained = Object.keys(mergedPerFileContained).length > 0
    const accContained = acc.policy.mergeRisk.containedPaths
    const nextContained = next.policy.mergeRisk.containedPaths
    const combinedContainedPaths = accContained.length > 0 && nextContained.length > 0
      ? [...new Set([...accContained, ...nextContained])]
      : accContained.length > 0
        ? [...accContained]
        : nextContained.length > 0
          ? [...nextContained]
          : []

    const {
      autoRepair: _prevAutoRepair,
      allowPushToPrBranch: _prevAllowPushToPrBranch,
      ...accRest
    } = acc
    acc = {
      ...accRest,
      policy: {
        ...stricterPreset,
        reviewers,
        fastMerge: {
          minEase: Math.max(acc.policy.fastMerge.minEase, next.policy.fastMerge.minEase) as 3 | 4 | 5,
          minConfidence: Math.max(acc.policy.fastMerge.minConfidence, next.policy.fastMerge.minConfidence),
          allowSanityProof: acc.policy.fastMerge.allowSanityProof && next.policy.fastMerge.allowSanityProof,
          docsAndDepsOnly: acc.policy.fastMerge.docsAndDepsOnly || next.policy.fastMerge.docsAndDepsOnly,
          requireTestChange: acc.policy.fastMerge.requireTestChange || next.policy.fastMerge.requireTestChange,
        },
        mergeRisk: {
          ...stricterPreset.mergeRisk,
          maximumChangedFiles: Math.min(acc.policy.mergeRisk.maximumChangedFiles, next.policy.mergeRisk.maximumChangedFiles),
          maximumChangedLines: Math.min(acc.policy.mergeRisk.maximumChangedLines, next.policy.mergeRisk.maximumChangedLines),
          sensitivePaths,
          ...(acc.policy.mergeRisk.explicitManifestSensitivity || next.policy.mergeRisk.explicitManifestSensitivity ? { explicitManifestSensitivity: true } : {}),
          containedPaths: combinedContainedPaths,
          ...(combinedGroups.length > 0 ? { containedPathGroups: combinedGroups } : {}),
          ...(hasPerFileContained ? { perFileContainedPaths: mergedPerFileContained } : {}),
          ...(hasPerFileIgnore ? { perFileIgnorePaths: mergedPerFileIgnore } : {}),
          ignorePaths,
          requireTestChange: acc.policy.mergeRisk.requireTestChange || next.policy.mergeRisk.requireTestChange,
        },
        repairMaxRounds: Math.min(acc.policy.repairMaxRounds, next.policy.repairMaxRounds),
      },
      ...(protectedPaths.length > 0 ? { protectedPaths } : {}),
      ...(mergedProfile ? { systemProfile: mergedProfile } : {}),
      ...(classifierMode ? { classifierMode } : {}),
      ...(mergedAutoMerge !== undefined ? { autoMerge: mergedAutoMerge } : {}),
      ...(mergedAutoRepair !== undefined ? { autoRepair: mergedAutoRepair } : {}),
      ...(mergedAllowPushToPrBranch !== undefined ? { allowPushToPrBranch: mergedAllowPushToPrBranch } : {}),
      ...(mergedReuseApproval !== undefined ? { reuseApprovalOnSameIntent: mergedReuseApproval } : {}),
      ...(next.allowSkipReview === false ? { allowSkipReview: false } : {}),
      // One folder that wants a review is enough.
      skipProseOnly: acc.skipProseOnly === true && next.skipProseOnly === true,
      sourcePolicyFiles: [...new Set([...(acc.sourcePolicyFiles ?? []), ...(next.sourcePolicyFiles ?? [])])],
    }
  }
  return acc
}

function ancestorDirectoriesForPaths(touchedPaths: readonly string[]): string[] {
  const dirs = new Set<string>()
  for (const raw of touchedPaths) {
    const normalized = normalizeLiteralRepoPath(raw)
    if (!normalized)
      continue
    let dir = dirname(normalized)
    while (dir && dir !== '.' && dir !== '/') {
      dirs.add(dir)
      const parent = dirname(dir)
      if (parent === dir)
        break
      dir = parent
    }
  }
  return [...dirs].sort((left, right) => left.split('/').length - right.split('/').length || left.localeCompare(right))
}

export type PolicyFileReader = (relativePath: string) => Promise<Result<string | null, TaskFailure>>

export function gitHubPolicyReader(github: GitHubRestHelper, repoPath: string, commitSha: string): PolicyFileReader {
  return async (relativePath) => {
    const normalized = relativePath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '')
    if (!normalized)
      return err({ _tag: 'Configuration', message: `Invalid repository policy path: ${relativePath}.` })
    const encodedPath = normalized.split('/').map(encodeURIComponent).join('/')
    const res = await github.request('read', `${repoPath}/contents/${encodedPath}?ref=${encodeURIComponent(commitSha)}`)
    if (res._tag === 'Err') {
      if (res.error.status === 404)
        return ok(null)
      return err(res.error)
    }
    const obj = githubObject(res.value.data)
    if (!obj || Array.isArray(res.value.data) || obj.type !== 'file')
      return err({ _tag: 'Configuration', message: `${normalized} at ${commitSha.slice(0, 7)} must be a regular file.` })
    if (typeof obj.size !== 'number' || !Number.isFinite(obj.size) || obj.size < 0 || obj.size > MAX_PULLD_CONFIG_FILE_BYTES)
      return err({ _tag: 'Configuration', message: `${normalized} exceeds the ${MAX_PULLD_CONFIG_FILE_BYTES} byte limit.` })
    if (obj.size === 0)
      return ok('')
    if (obj.encoding !== 'base64' || typeof obj.content !== 'string')
      return err({ _tag: 'Configuration', message: `${normalized} at ${commitSha.slice(0, 7)} returned unsupported content encoding.` })
    const decoded = Buffer.from(obj.content.replaceAll(/\s+/g, ''), 'base64')
    if (decoded.byteLength > MAX_PULLD_CONFIG_FILE_BYTES)
      return err({ _tag: 'Configuration', message: `${normalized} exceeds the ${MAX_PULLD_CONFIG_FILE_BYTES} byte limit.` })
    return ok(decoded.toString('utf8'))
  }
}

/**
 * Loads root and nested subdirectory `.pulld.yaml` policies using a caller-supplied
 * commit-pinned file reader (local git or GitHub Contents API), merging ancestor chains
 * with `nested: inherit` semantics and combining across folders with strictest-wins rules.
 */
export async function loadEffectiveRepoPulldConfigFromReader(
  touchedPaths: readonly string[],
  readLayer: PolicyFileReader,
): Promise<Result<RepoPulldConfig, TaskFailure>> {
  const rootFile = await readLayer(PULLD_CONFIG_FILENAME)
  if (rootFile._tag === 'Err')
    return rootFile

  let parsedRoot: RepoPulldConfig
  if (rootFile.value === null) {
    parsedRoot = defaultRepoPulldConfig()
  }
  else {
    const parsed = parseRepoPulldConfigYaml(rootFile.value)
    if (parsed._tag === 'Err')
      return parsed
    parsedRoot = parsed.value
  }

  const rootConfig: RepoPulldConfig = {
    ...parsedRoot,
    sourcePolicyFiles: rootFile.value === null ? [] : [PULLD_CONFIG_FILENAME],
  }
  const ancestorDirs = ancestorDirectoriesForPaths(touchedPaths)
  if (ancestorDirs.length === 0)
    return ok(rootConfig)

  const parsedByDir = new Map<string, RepoPulldConfig>()
  const unknownSettings = [...parsedRoot.unknownSettings ?? []]
  for (const dir of ancestorDirs) {
    const relPath = `${dir}/${PULLD_CONFIG_FILENAME}`
    const layerFile = await readLayer(relPath)
    if (layerFile._tag === 'Err')
      return layerFile
    if (layerFile.value !== null) {
      const parsed = parseRepoPulldConfigYaml(layerFile.value)
      if (parsed._tag === 'Err')
        return parsed
      parsedByDir.set(dir, {
        ...parsed.value,
        sourcePolicyFiles: [relPath],
      })
      unknownSettings.push(...(parsed.value.unknownSettings ?? []).map(name => `${name} (${relPath})`))
    }
  }

  if (parsedByDir.size === 0)
    return ok(rootConfig)

  // Resolve effective config per touched file by walking root -> deepest ancestor,
  // preserving each file's own containment groups and ignore globs independently of sibling folders.
  const perFileConfigs: RepoPulldConfig[] = []
  const perFileContainedPaths: Record<string, ReadonlyArray<readonly string[]>> = {}
  const perFileIgnorePaths: Record<string, readonly string[]> = {}
  for (const raw of touchedPaths) {
    const normalized = normalizeLiteralRepoPath(raw)
    const chain: string[] = []
    let dir = dirname(normalized)
    while (dir && dir !== '.' && dir !== '/') {
      if (parsedByDir.has(dir))
        chain.unshift(dir)
      const parent = dirname(dir)
      if (parent === dir)
        break
      dir = parent
    }
    let effective = rootConfig
    for (const folder of chain)
      effective = mergeNestedRepoPulldConfig(effective, parsedByDir.get(folder)!, folder)
    const groups = effective.policy.mergeRisk.containedPathGroups && effective.policy.mergeRisk.containedPathGroups.length > 0
      ? effective.policy.mergeRisk.containedPathGroups
      : effective.policy.mergeRisk.containedPaths.length > 0
        ? [effective.policy.mergeRisk.containedPaths]
        : []
    perFileContainedPaths[normalized] = groups
    perFileIgnorePaths[normalized] = [...(effective.policy.mergeRisk.ignorePaths ?? [])]
    perFileConfigs.push(effective)
  }

  const { optionalChecks: _nested, ...combined } = combineEffectiveRepoPulldConfigs(perFileConfigs)
  return ok({
    ...combined,
    ...(rootConfig.optionalChecks ? { optionalChecks: rootConfig.optionalChecks } : {}),
    ...(unknownSettings.length > 0 ? { unknownSettings } : {}),
    policy: {
      ...combined.policy,
      mergeRisk: {
        ...combined.policy.mergeRisk,
        perFileContainedPaths,
        perFileIgnorePaths,
      },
    },
  })
}

/**
 * Loads root and nested subdirectory `.pulld.yaml` policies strictly from `baseRef`
 * for the given `touchedPaths`, merging ancestor chains with `nested: inherit` semantics
 * and combining across folders with strictest-wins rules.
 */
export async function loadEffectiveRepoPulldConfig(
  workspaceDir: string,
  baseRef: string | undefined,
  touchedPaths: readonly string[],
  options?: LoadRepoPulldConfigOptions,
): Promise<Result<RepoPulldConfig, TaskFailure>> {
  const workspaceRoot = resolve(workspaceDir)
  let resolvedRef: string | undefined
  if (options?.commitSha !== undefined || baseRef !== undefined) {
    const trimmedBaseRef = baseRef?.trim()
    if (options?.commitSha === undefined && (!trimmedBaseRef || trimmedBaseRef.length === 0))
      return err(configError('baseRef must be a non-empty git ref when provided.'))
    const refRes = await resolveGitBaseRef(workspaceRoot, trimmedBaseRef, options)
    if (refRes._tag === 'Err')
      return refRes
    resolvedRef = refRes.value
  }

  const readLayer: PolicyFileReader = async (relPath) => {
    if (resolvedRef !== undefined)
      return readGitConfigFile(workspaceRoot, resolvedRef, relPath)
    const fullPath = join(workspaceRoot, relPath)
    const statRes = await lstat(fullPath).then(ok, (error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT')
        return ok(null)
      return err(configError(`Cannot stat ${fullPath}.`))
    })
    if (statRes._tag === 'Err')
      return statRes
    if (statRes.value === null)
      return ok(null)
    if (!statRes.value.isFile())
      return err(configError(`${relPath} must be a regular file.`))
    if (statRes.value.size > MAX_CONFIG_FILE_BYTES)
      return err(configError(`${relPath} exceeds the ${MAX_CONFIG_FILE_BYTES} byte limit.`))
    return readFile(fullPath, 'utf8').then(ok, (error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT')
        return ok(null)
      return err(configError(`Cannot read ${fullPath}.`))
    })
  }

  return loadEffectiveRepoPulldConfigFromReader(touchedPaths, readLayer)
}

/**
 * Loads `.pulld.yaml` from a workspace.
 * When `baseRef` is supplied, reads strictly from `git show <resolvedBaseRef>:.pulld.yaml`
 * so untrusted pull request branches cannot alter their own policy.
 */
export async function loadRepoPulldConfig(
  workspaceDir: string,
  baseRef?: string,
  options?: LoadRepoPulldConfigOptions,
): Promise<Result<RepoPulldConfig, TaskFailure>> {
  const workspaceRoot = resolve(workspaceDir)

  if (options?.commitSha !== undefined || baseRef !== undefined) {
    const trimmedBaseRef = baseRef?.trim()
    if (options?.commitSha === undefined && (!trimmedBaseRef || trimmedBaseRef.length === 0))
      return err(configError('baseRef must be a non-empty git ref when provided.'))

    const resolvedRef = await resolveGitBaseRef(workspaceRoot, trimmedBaseRef, options)
    if (resolvedRef._tag === 'Err')
      return resolvedRef

    const gitFile = await readGitConfigFile(workspaceRoot, resolvedRef.value)
    if (gitFile._tag === 'Err')
      return gitFile
    if (gitFile.value === null)
      return ok(defaultRepoPulldConfig())

    return parseRepoPulldConfigYaml(gitFile.value)
  }

  const configPath = join(workspaceRoot, PULLD_CONFIG_FILENAME)
  const statResult = await lstat(configPath).then(ok, (error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT')
      return ok(null)
    return err(configError(`Cannot stat ${configPath}.`))
  })
  if (statResult._tag === 'Err')
    return statResult
  if (statResult.value === null)
    return ok(defaultRepoPulldConfig())
  if (!statResult.value.isFile())
    return err(configError(`${PULLD_CONFIG_FILENAME} must be a regular file.`))
  if (statResult.value.size > MAX_CONFIG_FILE_BYTES)
    return err(configError(`${PULLD_CONFIG_FILENAME} exceeds the ${MAX_CONFIG_FILE_BYTES} byte limit.`))

  const rawText = await readFile(configPath, 'utf8').then(ok, (error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT')
      return ok('')
    return err(configError(`Cannot read ${configPath}.`))
  })
  if (rawText._tag === 'Err')
    return rawText

  return parseRepoPulldConfigYaml(rawText.value)
}

/** Mode-aware auto-merge prompt instruction shared by repository policy and label opt-in paths. */
export function autoMergeEligibilityInstruction(classifierMode?: ClassifierMode): string {
  return classifierMode === 'enforce'
    ? 'Emit enable_auto_merge only when zero blocking or advisory findings exist and mergeRiskFloor is Contained (or soft-floor Reviewable within 2x limits with low risk, preserved architecture, and no human decisions or unverified assumptions).'
    : 'Emit enable_auto_merge only when zero blocking or advisory findings exist and mergeRiskFloor is Contained.'
}

/** Without this, a review gives scores after a look at the patch, and later reviews find what it missed. */
const FIND_FIRST = [
  'Find the bugs first. Judge the change as a whole only after that.',
  'Read the whole patch. For each function, query, type or setting that changed, read all of it in the source. Then read the code that calls it and the code that it calls.',
  'Ask of each one: What does it do with input that is empty, missing, repeated, very large or out of order? What stays behind when a step fails halfway, or when two calls run at once? Which caller still expects the old behavior? Which similar place needs the same change and did not get it? Does a changed text, type or test promise something that the code does not do?',
  'Note each suspected defect, then try to prove it wrong in the code. Report every one that survives, also when it needs unusual input. A defect that you leave out costs the author another review, or ships.',
]

function defaultPullRequestReviewPrompt(config: RepoPulldConfig, fullReview = false): string {
  const reviewers = config.policy.reviewers.length > 0
    ? config.policy.reviewers.join(', ')
    : 'correctness'
  const scopeNote = fullReview
    ? `Inspect the full pull request diff carefully across ${reviewers} lenses, including edge cases and security boundaries.`
    : `Review the pull request diff across ${reviewers} lenses.`
  const parts = [
    scopeNote,
    `Active repository policy preset: ${config.policy.name}.`,
    ...FIND_FIRST,
    'Emit a structured post_review proposal with evidence-backed findings (summary, proof, fix, severity, confidence, path, line, scope), plus value (0 to 100), valueSignals (impact, craft, proof), visionFit, and scopeFit.',
    'Report only concrete, verifiable defects backed by the code. Skip style nits and pre-existing issues outside the diff.',
    'Flag the class of bug once: report one finding per root pattern (citing the primary location and listing sibling locations in proof/fix) instead of repeating the same finding on every line.',
    'Never reopen a finding listed in closedFindings or dismissedFingerprints unless the new diff reintroduces the defect.',
  ]
  if (config.systemProfile || config.classifierMode) {
    parts.push(buildFourAxisClassifierPrompt(config.systemProfile, {
      mode: config.classifierMode ?? 'observe',
    }))
  }
  if (config.autoMerge === true)
    parts.push(autoMergeEligibilityInstruction(config.classifierMode))
  return parts.join(' ')
}

function defaultReviewCommentPrompt(): string {
  return [
    'Answer the inline pull request review comment directly and concisely using reply_review_comment.',
    'Ground the answer in the changed code and surrounding context without unnecessary filler.',
  ].join(' ')
}

function defaultRepairPrompt(config: RepoPulldConfig): string {
  const parts = [
    'Fix the blocking review findings on this pull request with the smallest clean change.',
    'Add or update targeted tests for each fix.',
  ]
  if (config.verify)
    parts.push(`Verify with "${config.verify}".`)
  parts.push('Emit the verified patch using propose_patch, or explain any blocker using comment.')
  return parts.join(' ')
}

function defaultIssueTriagePrompt(config: RepoPulldConfig): string {
  const { ready, spec, needsInfo } = config.policy.labels
  return [
    'Triage this newly opened issue for clarity, scope, and repository vision fit.',
    `Emit a structured triage_issue proposal with outcome ("ready", "needs_info", "needs_spec", or "duplicate"), optional questions or plan, and the matching status label ("${ready}" when scoped and ready, "${spec}" when design choices are open, or "${needsInfo}" when reproduction or details are missing).`,
  ].join(' ')
}

function defaultIssueImplementPrompt(config: RepoPulldConfig): string {
  const parts = [
    'Implement this ready issue with a focused, minimal change and targeted tests.',
  ]
  if (config.verify)
    parts.push(`Verify with "${config.verify}".`)
  parts.push('Open a pull request using propose_patch, or report any blocking ambiguity via comment.')
  return parts.join(' ')
}

function defaultCiFailurePrompt(config: RepoPulldConfig): string {
  const parts = [
    'Diagnose the failing CI workflow run and fix the root cause with a minimal patch and regression test.',
  ]
  if (config.verify)
    parts.push(`Verify with "${config.verify}".`)
  parts.push('Submit the fix via propose_patch, or report findings via comment when no code fix applies.')
  return parts.join(' ')
}

function defaultPostReleasePrompt(): string {
  return [
    'Run post-release follow-up checks for documentation, release notes, and smoke verification.',
    'Emit a follow-up patch via propose_patch, file a tracking issue via create_issue, or post a status update via comment.',
  ].join(' ')
}

/**
 * Pure zero-touch router that derives default `trigger`, `prompt`, `allowedOutputs`, and `priority`
 * for standard GitHub Actions events when the workflow does not pass explicit overrides.
 * Returns `null` when an event should be skipped with zero agent spend.
 */
export function resolveZeroTouchDefaults(input: ZeroTouchEventInput): ResolvedEventDefaults | null {
  const eventName = input.eventName?.trim().toLowerCase()
  const eventAction = input.eventAction?.trim().toLowerCase()
  const labelName = input.labelName?.trim().toLowerCase()
  const commandKind = input.commandKind?.trim().toLowerCase()

  switch (eventName) {
    case 'pull_request':
    case 'pull_request_target':
      if (eventAction === 'labeled') {
        if (labelName === REPAIR_TRIGGER_LABEL) {
          return {
            trigger: 'repair',
            priority: 15,
            allowedOutputs: ['propose_patch', 'comment'],
            prompt: defaultRepairPrompt(input.config),
          }
        }
        if (labelName && labelName !== REVIEW_TRIGGER_LABEL)
          return null
      }
      return {
        trigger: 'pr_review',
        priority: 10,
        allowedOutputs: input.config.autoMerge === true
          ? ['post_review', 'comment', 'enable_auto_merge']
          : ['post_review', 'comment'],
        prompt: input.config.reviewPrompt ?? defaultPullRequestReviewPrompt(input.config, false),
      }

    case 'pull_request_review_comment':
      return {
        trigger: 'review_comment',
        priority: 15,
        allowedOutputs: ['reply_review_comment', 'comment'],
        prompt: defaultReviewCommentPrompt(),
      }

    case 'issue_comment': {
      if (commandKind === 'repair') {
        return {
          trigger: 'repair',
          priority: 15,
          allowedOutputs: ['propose_patch', 'comment'],
          prompt: defaultRepairPrompt(input.config),
        }
      }
      if (commandKind === 'review' || commandKind === 'review full' || commandKind === 'review_full') {
        const isFull = commandKind !== 'review'
        return {
          trigger: 'pr_review',
          priority: 15,
          allowedOutputs: ['post_review', 'comment'],
          prompt: input.config.reviewPrompt ?? defaultPullRequestReviewPrompt(input.config, isFull),
        }
      }
      return null
    }

    case 'issues': {
      if (eventAction === 'opened' || (eventAction === 'labeled' && labelName === TRIAGE_TRIGGER_LABEL)) {
        return {
          trigger: 'issue_opened',
          priority: 0,
          allowedOutputs: ['triage_issue', 'set_labels', 'comment'],
          prompt: defaultIssueTriagePrompt(input.config),
        }
      }
      if (eventAction === 'labeled') {
        const readyLabel = input.config.policy.labels.ready.trim().toLowerCase()
        if (labelName && (labelName === readyLabel || labelName === IMPLEMENT_TRIGGER_LABEL)) {
          return {
            trigger: 'issue_opened',
            priority: 5,
            allowedOutputs: ['propose_patch', 'comment'],
            prompt: defaultIssueImplementPrompt(input.config),
          }
        }
        return null
      }
      return null
    }

    case 'workflow_run':
      return {
        trigger: 'ci_failure',
        priority: 5,
        allowedOutputs: ['propose_patch', 'comment'],
        prompt: defaultCiFailurePrompt(input.config),
      }

    case 'release':
      return {
        trigger: 'post_release',
        priority: 5,
        allowedOutputs: ['propose_patch', 'create_issue', 'comment'],
        prompt: defaultPostReleasePrompt(),
      }

    case 'check_run':
      if (eventAction !== 'rerequested')
        return null
      return {
        trigger: 'pr_review',
        priority: 15,
        allowedOutputs: input.config.autoMerge === true
          ? ['post_review', 'comment', 'enable_auto_merge']
          : ['post_review', 'comment'],
        prompt: input.config.reviewPrompt ?? defaultPullRequestReviewPrompt(input.config, true),
      }

    default:
      return null
  }
}

function cleanTableCell(value: string): string {
  return value
    .replaceAll(MARKER_FRAGMENT_PATTERN, ' ')
    // eslint-disable-next-line no-control-regex
    .replaceAll(/[\u0000-\u001F\u007F]/g, ' ')
    .replaceAll('|', '\\|')
    .replaceAll(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_CELL_CHARS)
}

function cleanCodeSpanText(value: string): string {
  return cleanTableCell(value).replaceAll('`', '')
}

function sanitizeHttpsUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl)
    return null
  const trimmed = rawUrl.trim()
  // eslint-disable-next-line no-control-regex
  if (trimmed.length === 0 || /[\u0000-\u001F\u007F\s]/.test(trimmed))
    return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    return null
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.length === 0 || parsed.username.length > 0 || parsed.password.length > 0)
    return null
  return parsed.toString()
    .replaceAll('(', '%28')
    .replaceAll(')', '%29')
    .replaceAll('|', '%7C')
}

/**
 * Renders a scannable Markdown body for a pinned GitHub state Issue listing pull requests
 * that need human attention, ranked deterministically by `rankNeedsYouPullRequests`.
 */
export function renderFleetNeedsYouDigest(
  items: readonly NeedsYouPullRequestInput[],
  options: RenderFleetNeedsYouDigestOptions = {},
): string {
  const ranked = rankNeedsYouPullRequests(
    items.map(item => ({
      id: `${item.repo}#${item.prNumber}`,
      assessment: item.assessment,
      fleetPriority: item.fleetPriority ?? BUILTIN_REVIEW_POLICIES.balanced.fleetPriority,
      item,
    })),
  )

  const updatedAt = options.updatedAt ? cleanTableCell(options.updatedAt) : ''
  const footerParts = ['pulld fleet digest']
  if (updatedAt)
    footerParts.push(`updated ${updatedAt}`)
  const footer = `<sub>${footerParts.join(' · ')}</sub>`

  const header = [FLEET_NEEDS_YOU_MARKER]
  if (options.incomplete)
    header.push('⚠️ **Partial scan** · Some results may be missing. See warnings below.', '')

  if (ranked.length === 0) {
    if (options.incomplete || options.hasFollowUps) {
      return [
        ...header,
        options.hasFollowUps ? '⚪ **Review or CI follow-up needed**' : 'No confirmed decisions in the available results.',
        '',
        footer,
      ].join('\n')
    }
    return [
      ...header,
      '🟢 **Queue clear**',
      '',
      'No pull requests need human attention.',
      '',
      footer,
    ].join('\n')
  }

  const statusHeadline = ranked.length === 1
    ? '🟠 **1 pull request needs you**'
    : `🟠 **${ranked.length} pull requests need you**`

  const rows = ranked.map(({ item, assessment }) => {
    const repoText = cleanCodeSpanText(item.repo)
    const prRef = `${repoText}#${item.prNumber}`
    const safeUrl = sanitizeHttpsUrl(item.url)
    const prCell = safeUrl ? `[${prRef}](${safeUrl})` : `\`${prRef}\``
    const verdict = cleanTableCell(assessment.serviceLabel)
    const value = `V${assessment.value}`
    const reason = cleanTableCell(assessment.reason)
    return `| \`${repoText}\` | ${prCell} | ${verdict} | \`${value}\` | ${reason} |`
  })

  return [
    ...header,
    statusHeadline,
    '',
    '| Repo | PR | Verdict | Value | Reason |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
    '',
    footer,
  ].join('\n')
}
