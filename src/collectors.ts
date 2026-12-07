import type { ScrubberOptions } from './scrubber.ts'
import type { PulldToolProcessRunner } from './tools.ts'
import type { JsonObject, JsonValue, Result, TaskFailure } from './types.ts'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildSanitizedToolEnv,
  defaultToolProcessRunner,
  isValidRepoSlug,
  scrubToolText,
} from './tools.ts'
import { err, isPlainObject, ok } from './types.ts'

export type CollectorRoutine = 'ci-review' | 'dependency-updates' | 'stale-prs'
export const VALID_COLLECTOR_ROUTINES = new Set<CollectorRoutine>(['ci-review', 'dependency-updates', 'stale-prs'])

export const CI_REVIEW_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
export const CI_REVIEW_MAX_LOG_RUNS = 5
export const CI_REVIEW_LOG_TAIL_CHARS = 8_000

export interface CollectorDeps {
  repository: string
  defaultBranch?: string
  workspaceDir?: string
  githubToken?: string
  privateDetails?: readonly string[]
  now?: () => number
  exec?: PulldToolProcessRunner
  fileExists?: (path: string) => boolean
  signal?: AbortSignal
}

export interface CollectedFailedRun {
  databaseId: number
  name: string
  workflowName: string
  headBranch: string
  headSha: string
  event: string
  conclusion: string
  createdAt: string
  url: string
  logTail?: string
}

export interface CollectedSuccessRun {
  databaseId?: number
  workflowName: string
  headBranch: string
  createdAt: string
}

export interface CollectedPullRequest {
  number: number
  title: string
  author: string
  isDraft: boolean
  createdAt: string
  updatedAt: string
  headRefName: string
  baseRefName?: string
  mergeable?: string
  reviewDecision?: string
  url: string
}

export interface CiReviewCollection {
  routine: 'ci-review'
  collectedAt: string
  failedRuns: CollectedFailedRun[]
}

export interface DependencyUpdatesCollection {
  routine: 'dependency-updates'
  collectedAt: string
  openPullRequests: CollectedPullRequest[]
  outdatedDependencies?: JsonValue
  outdatedError?: string
}

export interface StalePrsCollection {
  routine: 'stale-prs'
  collectedAt: string
  openPullRequests: CollectedPullRequest[]
}

export type RoutineCollection
  = | CiReviewCollection
    | DependencyUpdatesCollection
    | StalePrsCollection

export interface FilterFailedRunsInput {
  failedRuns: readonly unknown[]
  successRuns: readonly unknown[]
  openPrBranches: readonly string[]
  defaultBranch: string
  nowMs: number
  windowMs?: number
}

function asNonEmptyString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function extractAuthorLogin(raw: unknown): string {
  if (typeof raw === 'string')
    return raw
  if (isPlainObject(raw) && typeof raw.login === 'string')
    return raw.login
  return ''
}

function parseCollectedPullRequests(raw: unknown): CollectedPullRequest[] {
  if (!Array.isArray(raw))
    return []
  const items: CollectedPullRequest[] = []
  for (const item of raw) {
    if (!isPlainObject(item))
      continue
    const num = typeof item.number === 'number' && Number.isSafeInteger(item.number) ? item.number : 0
    if (num <= 0)
      continue
    items.push({
      number: num,
      title: typeof item.title === 'string' ? item.title : '',
      author: extractAuthorLogin(item.author),
      isDraft: item.isDraft === true,
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
      headRefName: typeof item.headRefName === 'string' ? item.headRefName : '',
      ...(typeof item.baseRefName === 'string' && item.baseRefName.length > 0 ? { baseRefName: item.baseRefName } : {}),
      ...(typeof item.mergeable === 'string' && item.mergeable.length > 0 ? { mergeable: item.mergeable } : {}),
      ...(typeof item.reviewDecision === 'string' && item.reviewDecision.length > 0 ? { reviewDecision: item.reviewDecision } : {}),
      url: typeof item.url === 'string' ? item.url : '',
    })
  }
  return items
}

/**
 * Pure filter for active CI failures on the default branch and open PR branches.
 * Excludes stale (>7d), startup_failure, dynamic events, Dependabot Updates, legacy Octorun workflows,
 * and failures superseded by a newer green run for the same workflow and branch.
 */
export function filterActiveFailedRuns(input: FilterFailedRunsInput): CollectedFailedRun[] {
  const defaultBranch = input.defaultBranch.trim() || 'main'
  const activeBranches = new Set<string>([defaultBranch])
  for (const branch of input.openPrBranches) {
    const trimmed = branch.trim()
    if (trimmed.length > 0)
      activeBranches.add(trimmed)
  }

  const newestSuccessByWorkflowBranch = new Map<string, number>()
  const newestSuccessByBranch = new Map<string, number>()
  for (const run of input.successRuns) {
    if (!isPlainObject(run))
      continue
    const branch = asNonEmptyString(run.headBranch)
    const createdAt = asNonEmptyString(run.createdAt)
    if (!branch || !createdAt)
      continue
    const ts = Date.parse(createdAt)
    if (!Number.isFinite(ts))
      continue
    const wf = asNonEmptyString(run.workflowName)
    const key = `${wf}\0${branch}`
    const prev = newestSuccessByWorkflowBranch.get(key)
    if (prev === undefined || ts > prev)
      newestSuccessByWorkflowBranch.set(key, ts)
    const prevBranch = newestSuccessByBranch.get(branch)
    if (prevBranch === undefined || ts > prevBranch)
      newestSuccessByBranch.set(branch, ts)
  }

  const windowMs = input.windowMs ?? CI_REVIEW_WINDOW_MS
  const cutoffMs = input.nowMs - windowMs
  const active: CollectedFailedRun[] = []

  for (const run of input.failedRuns) {
    if (!isPlainObject(run))
      continue
    const databaseId = typeof run.databaseId === 'number' && Number.isSafeInteger(run.databaseId) && run.databaseId > 0
      ? run.databaseId
      : 0
    if (databaseId === 0)
      continue

    const createdAt = asNonEmptyString(run.createdAt)
    const createdMs = createdAt ? Date.parse(createdAt) : Number.NaN
    if (!Number.isFinite(createdMs) || createdMs < cutoffMs)
      continue

    const headBranch = asNonEmptyString(run.headBranch)
    if (!headBranch || !activeBranches.has(headBranch))
      continue

    const conclusion = asNonEmptyString(run.conclusion)
    if (conclusion === 'startup_failure')
      continue

    const event = asNonEmptyString(run.event)
    if (event.toLowerCase() === 'dynamic')
      continue

    const workflowName = asNonEmptyString(run.workflowName)
    if (workflowName === 'Dependabot Updates')
      continue

    const latestSameWfSuccess = newestSuccessByWorkflowBranch.get(`${workflowName}\0${headBranch}`)
    if (latestSameWfSuccess !== undefined && latestSameWfSuccess > createdMs)
      continue

    // Drop legacy renamed Octorun workflows when a newer green run exists on the same branch.
    if (/\boctorun\b/i.test(workflowName)) {
      const latestBranchSuccess = newestSuccessByBranch.get(headBranch)
      if (latestBranchSuccess !== undefined && latestBranchSuccess > createdMs)
        continue
    }

    active.push({
      databaseId,
      name: asNonEmptyString(run.name),
      workflowName,
      headBranch,
      headSha: asNonEmptyString(run.headSha),
      event,
      conclusion,
      createdAt,
      url: asNonEmptyString(run.url),
    })
  }

  return active
}

function buildCollectorGhEnv(githubToken?: string): Record<string, string> {
  return buildSanitizedToolEnv(process.env, {
    ...(githubToken ? { GH_TOKEN: githubToken } : {}),
  })
}

async function execGhJson(
  args: readonly string[],
  deps: CollectorDeps,
): Promise<Result<unknown, TaskFailure>> {
  const exec = deps.exec ?? defaultToolProcessRunner
  const cwd = deps.workspaceDir ?? process.cwd()

  const runResult = await exec({
    command: 'gh',
    args,
    cwd,
    env: buildCollectorGhEnv(deps.githubToken),
    timeoutMs: 30_000,
    ...(deps.signal ? { signal: deps.signal } : {}),
  }).then(ok, (error: unknown): Result<never, TaskFailure> => {
    const message = error instanceof Error ? error.message : String(error)
    return err({ _tag: 'Transient', message: `gh ${args[0] ?? ''} failed: ${message}` })
  })

  if (runResult._tag === 'Err')
    return runResult
  if (runResult.value.exitCode !== 0) {
    const detail = runResult.value.stderr.trim() || `gh exited with status ${runResult.value.exitCode}.`
    return err({ _tag: 'Transient', message: detail })
  }

  try {
    return ok(JSON.parse(runResult.value.stdout || '[]'))
  }
  catch {
    return err({ _tag: 'Transient', message: `gh ${args.slice(0, 2).join(' ')} returned invalid JSON.` })
  }
}

export async function collectCiReview(deps: CollectorDeps): Promise<Result<CiReviewCollection, TaskFailure>> {
  if (!isValidRepoSlug(deps.repository))
    return err({ _tag: 'Configuration', message: `Invalid repository slug: "${deps.repository}".` })

  const now = deps.now ?? Date.now
  const defaultBranch = deps.defaultBranch?.trim() || 'main'
  const exec = deps.exec ?? defaultToolProcessRunner
  const cwd = deps.workspaceDir ?? process.cwd()
  const scrubPrivateDetails = [
    ...(deps.privateDetails ?? []),
    ...(deps.githubToken && deps.githubToken.trim().length >= 4 ? [deps.githubToken.trim()] : []),
  ]
  const scrubOpts: ScrubberOptions = scrubPrivateDetails.length > 0 ? { privateDetails: scrubPrivateDetails } : {}

  const [failedRes, successRes, openPrsRes] = await Promise.all([
    execGhJson([
      'run',
      'list',
      '--repo',
      deps.repository,
      '--status',
      'failure',
      '--limit',
      '30',
      '--json',
      'databaseId,name,workflowName,headBranch,headSha,event,conclusion,createdAt,url',
    ], deps),
    execGhJson([
      'run',
      'list',
      '--repo',
      deps.repository,
      '--status',
      'success',
      '--limit',
      '30',
      '--json',
      'databaseId,workflowName,headBranch,createdAt',
    ], deps),
    execGhJson([
      'pr',
      'list',
      '--repo',
      deps.repository,
      '--state',
      'open',
      '--limit',
      '50',
      '--json',
      'headRefName',
    ], deps),
  ])

  if (failedRes._tag === 'Err')
    return failedRes

  const failedList = Array.isArray(failedRes.value) ? failedRes.value : []
  const successList = successRes._tag === 'Ok' && Array.isArray(successRes.value) ? successRes.value : []
  const openPrBranches: string[] = []
  if (openPrsRes._tag === 'Ok' && Array.isArray(openPrsRes.value)) {
    for (const item of openPrsRes.value) {
      if (isPlainObject(item) && typeof item.headRefName === 'string' && item.headRefName.trim().length > 0)
        openPrBranches.push(item.headRefName.trim())
    }
  }

  const nowMs = now()
  const filtered = filterActiveFailedRuns({
    failedRuns: failedList,
    successRuns: successList,
    openPrBranches,
    defaultBranch,
    nowMs,
  })

  const zeroJobIds = new Set<number>()
  for (const run of filtered.slice(0, CI_REVIEW_MAX_LOG_RUNS)) {
    const jobsRes = await execGhJson([
      'run',
      'view',
      String(run.databaseId),
      '--repo',
      deps.repository,
      '--json',
      'jobs',
    ], deps)
    if (jobsRes._tag === 'Ok' && isPlainObject(jobsRes.value) && Array.isArray(jobsRes.value.jobs)) {
      if (jobsRes.value.jobs.length === 0) {
        zeroJobIds.add(run.databaseId)
        continue
      }
    }

    const logRes = await exec({
      command: 'gh',
      args: ['run', 'view', String(run.databaseId), '--repo', deps.repository, '--log-failed'],
      cwd,
      env: buildCollectorGhEnv(deps.githubToken),
      maxOutputBytes: 256 * 1024,
      captureTail: true,
      timeoutMs: 30_000,
      ...(deps.signal ? { signal: deps.signal } : {}),
    }).then(ok, () => err<TaskFailure>({ _tag: 'Transient', message: 'Failed to read failed job log.' }))

    if (logRes._tag === 'Ok' && logRes.value.exitCode === 0) {
      const tail = logRes.value.stdout.slice(-CI_REVIEW_LOG_TAIL_CHARS)
      if (tail.trim().length > 0)
        run.logTail = scrubToolText(tail, scrubOpts)
    }
  }

  const finalRuns = zeroJobIds.size > 0
    ? filtered.filter(run => !zeroJobIds.has(run.databaseId))
    : filtered

  return ok({
    routine: 'ci-review',
    collectedAt: new Date(nowMs).toISOString(),
    failedRuns: finalRuns,
  })
}

export async function collectDependencyUpdates(deps: CollectorDeps): Promise<Result<DependencyUpdatesCollection, TaskFailure>> {
  if (!isValidRepoSlug(deps.repository))
    return err({ _tag: 'Configuration', message: `Invalid repository slug: "${deps.repository}".` })

  const now = deps.now ?? Date.now
  const cwd = deps.workspaceDir ?? process.cwd()
  const exec = deps.exec ?? defaultToolProcessRunner
  const checkExists = deps.fileExists ?? existsSync

  const prsRes = await execGhJson([
    'pr',
    'list',
    '--repo',
    deps.repository,
    '--state',
    'open',
    '--limit',
    '50',
    '--json',
    'number,title,author,isDraft,createdAt,updatedAt,headRefName,baseRefName,mergeable,reviewDecision,url',
  ], deps)

  if (prsRes._tag === 'Err')
    return prsRes

  const openPullRequests = parseCollectedPullRequests(prsRes.value)

  const usePnpm = checkExists(join(cwd, 'pnpm-lock.yaml'))
  const hasNpm = !usePnpm && (checkExists(join(cwd, 'package-lock.json')) || checkExists(join(cwd, 'package.json')))

  let outdatedDependencies: JsonValue | undefined
  let outdatedError: string | undefined

  if (usePnpm || hasNpm) {
    const command = usePnpm ? 'pnpm' : 'npm'
    const args = usePnpm
      ? ['outdated', '--recursive', '--format', 'json']
      : ['outdated', '--json', '--ignore-scripts']

    // Deliberately omit GH_TOKEN and disable scripts on package manager invocations.
    const outdatedRes = await exec({
      command,
      args,
      cwd,
      env: buildSanitizedToolEnv(process.env, {
        npm_config_ignore_scripts: 'true',
        PNPM_MANAGE_PACKAGE_MANAGER_VERSIONS: 'false',
      }),
      timeoutMs: 30_000,
      ...(deps.signal ? { signal: deps.signal } : {}),
    }).then(ok, (error: unknown): Result<never, TaskFailure> => {
      const message = error instanceof Error ? error.message : String(error)
      return err({ _tag: 'Transient', message })
    })

    if (outdatedRes._tag === 'Err') {
      outdatedError = scrubToolText(outdatedRes.error.message, deps.privateDetails ? { privateDetails: deps.privateDetails } : {})
    }
    else if (outdatedRes.value.exitCode !== 0 && outdatedRes.value.exitCode !== 1) {
      outdatedError = scrubToolText(
        outdatedRes.value.stderr.trim() || `${command} outdated exited with status ${outdatedRes.value.exitCode}.`,
        deps.privateDetails ? { privateDetails: deps.privateDetails } : {},
      )
    }
    else {
      const trimmed = outdatedRes.value.stdout.trim()
      if (trimmed.length === 0) {
        outdatedDependencies = {}
      }
      else {
        try {
          outdatedDependencies = JSON.parse(trimmed) as JsonValue
        }
        catch {
          outdatedError = `${command} outdated returned invalid JSON.`
        }
      }
    }
  }

  return ok({
    routine: 'dependency-updates',
    collectedAt: new Date(now()).toISOString(),
    openPullRequests,
    ...(outdatedDependencies !== undefined ? { outdatedDependencies } : {}),
    ...(outdatedError !== undefined ? { outdatedError } : {}),
  })
}

export async function collectStalePrs(deps: CollectorDeps): Promise<Result<StalePrsCollection, TaskFailure>> {
  if (!isValidRepoSlug(deps.repository))
    return err({ _tag: 'Configuration', message: `Invalid repository slug: "${deps.repository}".` })

  const now = deps.now ?? Date.now
  const prsRes = await execGhJson([
    'pr',
    'list',
    '--repo',
    deps.repository,
    '--state',
    'open',
    '--limit',
    '20',
    '--json',
    'number,title,author,isDraft,createdAt,updatedAt,headRefName,baseRefName,mergeable,reviewDecision,url',
  ], deps)

  if (prsRes._tag === 'Err')
    return prsRes

  return ok({
    routine: 'stale-prs',
    collectedAt: new Date(now()).toISOString(),
    openPullRequests: parseCollectedPullRequests(prsRes.value),
  })
}

export function collectRoutineContext(
  routine: CollectorRoutine,
  deps: CollectorDeps,
): Promise<Result<RoutineCollection, TaskFailure>> {
  switch (routine) {
    case 'ci-review':
      return collectCiReview(deps)
    case 'dependency-updates':
      return collectDependencyUpdates(deps)
    case 'stale-prs':
      return collectStalePrs(deps)
  }
}

export function collectionToJsonObject(collection: RoutineCollection): JsonObject {
  return collection as unknown as JsonObject
}
