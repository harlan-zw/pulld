import type { GitHubRestHelper } from '../github.ts'
import type { Result, TaskFailure } from '../types.ts'
import { isOwnCheck } from '../core/checks.ts'
import { githubObject } from '../github-auth.ts'
import { err, ok } from '../types.ts'

export type DefaultBranchHealth
  = | { _tag: 'Healthy', baseSha: string, totalChecks: number }
    | { _tag: 'Failing', baseSha: string, failingChecks: string[] }
    | { _tag: 'Pending', baseSha: string, pendingChecks: string[] }
    | { _tag: 'Unavailable', reason: string }

export type MainHealthGateDecision
  = | { _tag: 'Proceed' }
    | {
      _tag: 'PauseForBaseline'
      baseSha: string
      overlappingChecks: string[]
      failingBaseChecks: string[]
      stateKey: 'baseline-repair'
      reason: string
    }

export interface MainHealthGateInput {
  defaultBranchHealth: DefaultBranchHealth
  prFailingChecks?: readonly string[]
}

const FAILING_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure', 'action_required'])

/**
 * Pure PR Steward gate around default branch health.
 *
 * When `main` is already broken on the same CI check (or when the PR trigger provides no
 * specific check names), pauses PR branch repair so N branches do not race to fix `main`.
 */
export function evaluateMainHealthGate(input: MainHealthGateInput): MainHealthGateDecision {
  const health = input.defaultBranchHealth
  if (health._tag !== 'Failing')
    return { _tag: 'Proceed' }

  const baseLower = new Map<string, string>()
  for (const name of health.failingChecks) {
    const trimmed = name.trim()
    if (trimmed)
      baseLower.set(trimmed.toLowerCase(), trimmed)
  }

  const prChecks = (input.prFailingChecks ?? []).map(name => name.trim()).filter(Boolean)
  if (prChecks.length === 0) {
    return {
      _tag: 'PauseForBaseline',
      baseSha: health.baseSha,
      overlappingChecks: [...health.failingChecks],
      failingBaseChecks: [...health.failingChecks],
      stateKey: 'baseline-repair',
      reason: `Default branch is failing (${health.failingChecks.join(', ')}); pausing PR repair until baseline recovers.`,
    }
  }

  const overlapping: string[] = []
  for (const name of prChecks) {
    const matched = baseLower.get(name.toLowerCase())
    if (matched && !overlapping.includes(matched))
      overlapping.push(matched)
  }

  if (overlapping.length === 0)
    return { _tag: 'Proceed' }

  return {
    _tag: 'PauseForBaseline',
    baseSha: health.baseSha,
    overlappingChecks: overlapping,
    failingBaseChecks: [...health.failingChecks],
    stateKey: 'baseline-repair',
    reason: `Default branch is failing on overlapping check(s) (${overlapping.join(', ')}); pausing PR repair until baseline recovers.`,
  }
}

/**
 * Zero-LLM check of default branch CI health via GitHub Check Runs API.
 * Ignores Pulld's own review check and job so review status never blocks baseline health.
 */
export async function fetchDefaultBranchHealth(
  github: Pick<GitHubRestHelper, 'request'>,
  repoPath: string,
  defaultBranch: string,
  signal?: AbortSignal,
): Promise<Result<DefaultBranchHealth, TaskFailure>> {
  const ref = encodeURIComponent(defaultBranch.trim() || 'main')
  const commitRes = await github.request('read', `${repoPath}/commits/${ref}`, { signal })
  if (commitRes._tag === 'Err')
    return ok({ _tag: 'Unavailable', reason: `Failed to fetch default branch commit: ${commitRes.error.message}` })

  const commitObj = githubObject(commitRes.value.data)
  const baseSha = typeof commitObj?.sha === 'string' && commitObj.sha.trim().length >= 7
    ? commitObj.sha.trim()
    : undefined
  if (!baseSha)
    return err({ _tag: 'Permanent', message: 'GitHub commit response missing sha for default branch.' })

  const checksRes = await github.request('read', `${repoPath}/commits/${encodeURIComponent(baseSha)}/check-runs?per_page=100`, { signal })
  if (checksRes._tag === 'Err')
    return ok({ _tag: 'Unavailable', reason: `Failed to fetch default branch check runs: ${checksRes.error.message}` })

  const checksObj = githubObject(checksRes.value.data)
  const rawRuns = Array.isArray(checksObj?.check_runs) ? checksObj.check_runs : []

  // Deduplicate by check name, keeping the latest run per name.
  const latestByName = new Map<string, { name: string, status: string, conclusion: string | null, id: number }>()
  for (const raw of rawRuns) {
    const run = githubObject(raw)
    if (!run || typeof run.name !== 'string')
      continue
    const name = run.name.trim()
    if (!name || /^pulld\s*\//i.test(name) || isOwnCheck(name))
      continue
    const id = typeof run.id === 'number' ? run.id : 0
    const status = typeof run.status === 'string' ? run.status.toLowerCase() : ''
    const conclusion = typeof run.conclusion === 'string' ? run.conclusion.toLowerCase() : null
    const existing = latestByName.get(name.toLowerCase())
    if (!existing || id >= existing.id)
      latestByName.set(name.toLowerCase(), { name, status, conclusion, id })
  }

  const failingChecks: string[] = []
  const pendingChecks: string[] = []
  for (const entry of latestByName.values()) {
    if (entry.status !== 'completed')
      pendingChecks.push(entry.name)
    else if (entry.conclusion && FAILING_CONCLUSIONS.has(entry.conclusion))
      failingChecks.push(entry.name)
  }

  if (failingChecks.length > 0)
    return ok({ _tag: 'Failing', baseSha, failingChecks: failingChecks.sort() })
  if (pendingChecks.length > 0)
    return ok({ _tag: 'Pending', baseSha, pendingChecks: pendingChecks.sort() })
  return ok({ _tag: 'Healthy', baseSha, totalChecks: latestByName.size })
}
