import type { GitHubRestHelper } from './github.ts'
import type { ModelTier } from './model-tier.ts'
import type { PresetBucket } from './presets/policy.ts'
import type { RepoPulldConfig } from './repo-policy.ts'
import { Buffer } from 'node:buffer'
import { githubObject } from './github-auth.ts'
import { mergeNestedRepoPulldConfig, parseRepoPulldConfigYaml } from './repo-policy.ts'

export type OrgPulldPolicyFetchResult
  = | { _tag: 'Found', config: RepoPulldConfig, sourceRepo: string }
    | { _tag: 'Absent' }
    | { _tag: 'Error', message: string, sourceRepo: string }

const PRESET_STRICTNESS: Readonly<Record<PresetBucket, number>> = {
  strict: 4,
  balanced: 3,
  frugal: 2,
  rapid: 1,
}

const MODEL_TIER_STRICTNESS: Readonly<Record<ModelTier, number>> = {
  flagship: 3,
  standard: 2,
  fast: 1,
}

function stricterPreset(a: PresetBucket, b: PresetBucket): PresetBucket {
  return PRESET_STRICTNESS[a] >= PRESET_STRICTNESS[b] ? a : b
}

function stricterModelTier(a: ModelTier, b: ModelTier): ModelTier {
  return MODEL_TIER_STRICTNESS[a] >= MODEL_TIER_STRICTNESS[b] ? a : b
}

/**
 * Applies an organization default `.pulld.yaml` (`<owner>/.github/.pulld.yaml`) as a monotonic
 * parent floor above a repository's `.pulld.yaml`.
 *
 * Repositories can tighten org defaults (extra sensitive paths, protected paths, stricter preset,
 * additional reviewers, or invariants) and can never weaken them or widen `ignorePaths` beyond
 * the organization policy.
 */
export function applyOrgPulldPolicy(
  orgPolicy: RepoPulldConfig | null | undefined,
  repoPolicy: RepoPulldConfig,
): RepoPulldConfig {
  if (!orgPolicy)
    return repoPolicy
  const merged = mergeNestedRepoPulldConfig({ ...orgPolicy, nested: 'inherit' }, repoPolicy, '.')
  const preset = stricterPreset(orgPolicy.policy.preset, merged.policy.preset)
  const orgIgnorePaths = [...(orgPolicy.policy.mergeRisk.ignorePaths ?? [])]
  const orgContainedGroups: string[][] = orgPolicy.policy.mergeRisk.containedPathGroups && orgPolicy.policy.mergeRisk.containedPathGroups.length > 0
    ? orgPolicy.policy.mergeRisk.containedPathGroups.map(group => [...group])
    : orgPolicy.policy.mergeRisk.containedPaths.length > 0
      ? [[...orgPolicy.policy.mergeRisk.containedPaths]]
      : []

  const mergedPerFileContained = merged.policy.mergeRisk.perFileContainedPaths
    ? Object.fromEntries(
        Object.entries(merged.policy.mergeRisk.perFileContainedPaths).map(([filePath, groups]) => [
          filePath,
          [...orgContainedGroups, ...groups],
        ]),
      )
    : undefined

  const orgPerFileIgnore = orgPolicy.policy.mergeRisk.perFileIgnorePaths
  const { perFileIgnorePaths: _droppedPerFileIgnore, perFileContainedPaths: _droppedPerFileContained, ...baseMergeRisk } = merged.policy.mergeRisk

  const classifierMode = orgPolicy.classifierMode === 'enforce' || merged.classifierMode === 'enforce'
    ? 'enforce'
    : (merged.classifierMode ?? orgPolicy.classifierMode)
  const autoMerge = orgPolicy.autoMerge === false || merged.autoMerge === false
    ? false
    : (merged.autoMerge ?? orgPolicy.autoMerge)
  const reuseApprovalOnSameIntent = orgPolicy.reuseApprovalOnSameIntent === false || merged.reuseApprovalOnSameIntent === false
    ? false
    : (merged.reuseApprovalOnSameIntent ?? orgPolicy.reuseApprovalOnSameIntent)
  const autoRepair = orgPolicy.autoRepair === false || merged.autoRepair === false
    ? false
    : (merged.autoRepair ?? orgPolicy.autoRepair)
  const allowPushToPrBranch = orgPolicy.allowPushToPrBranch === false || merged.allowPushToPrBranch === false
    ? false
    : (merged.allowPushToPrBranch ?? orgPolicy.allowPushToPrBranch)
  return {
    ...merged,
    ...(classifierMode !== undefined ? { classifierMode } : {}),
    ...(autoMerge !== undefined ? { autoMerge } : {}),
    ...(reuseApprovalOnSameIntent !== undefined ? { reuseApprovalOnSameIntent } : {}),
    ...(autoRepair !== undefined ? { autoRepair } : {}),
    ...(allowPushToPrBranch !== undefined ? { allowPushToPrBranch } : {}),
    policy: {
      ...merged.policy,
      preset,
      name: preset,
      modelTier: {
        default: stricterModelTier(orgPolicy.policy.modelTier.default, merged.policy.modelTier.default),
        stage1: stricterModelTier(orgPolicy.policy.modelTier.stage1, merged.policy.modelTier.stage1),
        elevated: stricterModelTier(orgPolicy.policy.modelTier.elevated, merged.policy.modelTier.elevated),
      },
      delicateMaxEase: Math.max(orgPolicy.policy.delicateMaxEase, merged.policy.delicateMaxEase) as 1 | 2 | 3,
      issueSpecMaxEase: Math.max(orgPolicy.policy.issueSpecMaxEase, merged.policy.issueSpecMaxEase) as 1 | 2 | 3,
      mergeRisk: {
        ...baseMergeRisk,
        // Never let repository ignorePaths or perFileIgnorePaths hide files that the organization policy audits.
        ignorePaths: orgIgnorePaths,
        ...(orgPerFileIgnore ? { perFileIgnorePaths: orgPerFileIgnore } : {}),
        ...(mergedPerFileContained ? { perFileContainedPaths: mergedPerFileContained } : {}),
      },
    },
  }
}

/**
 * Loads optional organization default `.pulld.yaml` from `<owner>/.github`.
 * Returns `Absent` when the org `.github` repo or file does not exist or is inaccessible (403/404),
 * and `Error` when the file exists but fails YAML/policy validation.
 */
export async function fetchOrgDefaultPulldConfig(options: {
  owner: string
  github: GitHubRestHelper
  signal?: AbortSignal
}): Promise<OrgPulldPolicyFetchResult> {
  const owner = options.owner.trim()
  if (!owner || !/^[\w.-]+$/.test(owner))
    return { _tag: 'Absent' }

  const sourceRepo = `${owner}/.github`
  const res = await options.github.request(
    'read',
    `/repos/${encodeURIComponent(owner)}/.github/contents/.pulld.yaml`,
    {
      repository: sourceRepo,
      ...(options.signal ? { signal: options.signal } : {}),
    },
  )
  if (res._tag === 'Err') {
    if (res.error.status === 404 || res.error.status === 403)
      return { _tag: 'Absent' }
    return { _tag: 'Error', sourceRepo, message: res.error.message }
  }

  const fileObj = githubObject(res.value.data)
  if (typeof fileObj?.content !== 'string')
    return { _tag: 'Absent' }

  const decoded = Buffer.from(fileObj.content.replaceAll(/\s+/g, ''), 'base64').toString('utf8')
  const parsed = parseRepoPulldConfigYaml(decoded)
  if (parsed._tag === 'Err')
    return { _tag: 'Error', sourceRepo, message: parsed.error.message }

  return {
    _tag: 'Found',
    sourceRepo,
    config: {
      ...parsed.value,
      sourcePolicyFiles: [`${sourceRepo}:.pulld.yaml`],
    },
  }
}
