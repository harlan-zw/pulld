import type { GitHubRestHelper } from './github.ts'
import type { RepoPulldConfig } from './repo-policy.ts'
import { Buffer } from 'node:buffer'
import { githubObject } from './github-auth.ts'
import { mergeNestedRepoPulldConfig, parseRepoPulldConfigYaml } from './repo-policy.ts'

export type OrgPulldPolicyFetchResult
  = | { _tag: 'Found', config: RepoPulldConfig, sourceRepo: string }
    | { _tag: 'Absent' }
    | { _tag: 'Error', message: string, sourceRepo: string }

/**
 * Applies an organization default `.pulld.yaml` (`<owner>/.github/.pulld.yaml`) as a monotonic
 * parent floor above a repository's `.pulld.yaml`.
 *
 * Repositories can tighten org defaults (extra sensitive paths, protected paths, stricter preset,
 * additional reviewers, or invariants) and can never weaken them.
 */
export function applyOrgPulldPolicy(
  orgPolicy: RepoPulldConfig | null | undefined,
  repoPolicy: RepoPulldConfig,
): RepoPulldConfig {
  if (!orgPolicy)
    return repoPolicy
  return mergeNestedRepoPulldConfig({ ...orgPolicy, nested: 'inherit' }, repoPolicy, '.')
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
