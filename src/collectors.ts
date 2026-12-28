import type { ScrubberOptions } from './scrubber.ts'
import type { PulldToolProcessRunner } from './tools.ts'
import type { JsonValue, Result, TaskFailure } from './types.ts'
import { Buffer } from 'node:buffer'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { isOwnCheck } from './core/checks.ts'
import {
  extractAuthorLogin,
  runBoundedProcess,
  runOutdatedDepsCheck,
} from './process-runner.ts'
import {
  buildSanitizedToolEnv,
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
  env?: NodeJS.ProcessEnv
  bwrapAvailable?: boolean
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
  warnings?: string[]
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
    const outside = item.isCrossRepository === true || (isPlainObject(item.author) && item.author.is_bot === true)
    items.push({
      number: num,
      // Scheduled jobs need the number, author and dates. Text by a bot or from a fork stays out.
      title: typeof item.title === 'string' && !outside ? item.title : '',
      author: extractAuthorLogin(item.author),
      isDraft: item.isDraft === true,
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
      headRefName: typeof item.headRefName === 'string' && item.isCrossRepository !== true ? item.headRefName : '',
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

function buildCollectorGhEnv(sourceEnv: NodeJS.ProcessEnv, githubToken?: string): Record<string, string> {
  return buildSanitizedToolEnv(sourceEnv, {
    ...(githubToken ? { GH_TOKEN: githubToken } : {}),
  })
}

async function execGhJson(
  args: readonly string[],
  deps: CollectorDeps,
  sourceEnv: NodeJS.ProcessEnv,
): Promise<Result<unknown, TaskFailure>> {
  const exec = deps.exec ?? runBoundedProcess
  const cwd = deps.workspaceDir ?? process.cwd()

  const runResult = await exec({
    command: 'gh',
    args,
    cwd,
    env: buildCollectorGhEnv(sourceEnv, deps.githubToken),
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
  const exec = deps.exec ?? runBoundedProcess
  const cwd = deps.workspaceDir ?? process.cwd()
  const sourceEnv = deps.env ?? process.env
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
    ], deps, sourceEnv),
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
    ], deps, sourceEnv),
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
    ], deps, sourceEnv),
  ])

  if (failedRes._tag === 'Err')
    return failedRes

  const warnings: string[] = []
  const failedList = Array.isArray(failedRes.value) ? failedRes.value : []
  let successList: unknown[] = []
  if (successRes._tag === 'Ok') {
    if (Array.isArray(successRes.value))
      successList = successRes.value
  }
  else {
    warnings.push(`Failed to list recent successful runs; superseded failure filtering may be incomplete: ${scrubToolText(successRes.error.message, scrubOpts)}`)
  }

  const openPrBranches: string[] = []
  if (openPrsRes._tag === 'Ok') {
    if (Array.isArray(openPrsRes.value)) {
      for (const item of openPrsRes.value) {
        if (isPlainObject(item) && typeof item.headRefName === 'string' && item.headRefName.trim().length > 0)
          openPrBranches.push(item.headRefName.trim())
      }
    }
  }
  else {
    warnings.push(`Failed to list open pull requests; failures on open PR branches may be omitted: ${scrubToolText(openPrsRes.error.message, scrubOpts)}`)
  }

  const nowMs = now()
  const filtered = filterActiveFailedRuns({
    failedRuns: failedList,
    successRuns: successList,
    openPrBranches,
    defaultBranch,
    nowMs,
  })

  /** Runs without a job, and runs where only our own job is red. */
  const leftOutIds = new Set<number>()
  let inspected = 0
  for (const run of filtered) {
    if (inspected >= CI_REVIEW_MAX_LOG_RUNS)
      break
    const jobsRes = await execGhJson([
      'run',
      'view',
      String(run.databaseId),
      '--repo',
      deps.repository,
      '--json',
      'jobs',
    ], deps, sourceEnv)
    if (jobsRes._tag === 'Ok' && isPlainObject(jobsRes.value) && Array.isArray(jobsRes.value.jobs)) {
      const failedJobs = jobsRes.value.jobs.filter(job => isPlainObject(job) && ['failure', 'timed_out', 'startup_failure'].includes(String(job.conclusion)))
      if (jobsRes.value.jobs.length === 0 || (failedJobs.length > 0 && failedJobs.every(job => isOwnCheck(String(job.name))))) {
        leftOutIds.add(run.databaseId)
        continue
      }
    }
    inspected++

    const logRes = await exec({
      command: 'gh',
      args: ['run', 'view', String(run.databaseId), '--repo', deps.repository, '--log-failed'],
      cwd,
      env: buildCollectorGhEnv(sourceEnv, deps.githubToken),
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

  const finalRuns = filtered.filter(run => !leftOutIds.has(run.databaseId))

  return ok({
    routine: 'ci-review',
    collectedAt: new Date(nowMs).toISOString(),
    failedRuns: finalRuns,
    ...(warnings.length > 0 ? { warnings } : {}),
  })
}

export async function collectDependencyUpdates(deps: CollectorDeps): Promise<Result<DependencyUpdatesCollection, TaskFailure>> {
  if (!isValidRepoSlug(deps.repository))
    return err({ _tag: 'Configuration', message: `Invalid repository slug: "${deps.repository}".` })

  const now = deps.now ?? Date.now
  const cwd = deps.workspaceDir ?? process.cwd()
  const exec = deps.exec ?? runBoundedProcess
  const checkExists = deps.fileExists ?? existsSync
  const sourceEnv = deps.env ?? process.env
  const scrubOpts: ScrubberOptions = deps.privateDetails ? { privateDetails: deps.privateDetails } : {}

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
    'number,title,author,isCrossRepository,isDraft,createdAt,updatedAt,headRefName,baseRefName,mergeable,reviewDecision,url',
  ], deps, sourceEnv)

  if (prsRes._tag === 'Err')
    return prsRes

  const openPullRequests = parseCollectedPullRequests(prsRes.value)

  const usePnpm = checkExists(join(cwd, 'pnpm-lock.yaml'))
  const hasNpm = !usePnpm && (checkExists(join(cwd, 'package-lock.json')) || checkExists(join(cwd, 'package.json')))

  let outdatedDependencies: JsonValue | undefined
  let outdatedError: string | undefined

  if (usePnpm || hasNpm) {
    const outdatedRes = await runOutdatedDepsCheck({
      workspaceDir: cwd,
      exec,
      fileExists: checkExists,
      env: sourceEnv,
      ...(deps.bwrapAvailable !== undefined ? { bwrapAvailable: deps.bwrapAvailable } : {}),
      timeoutMs: 30_000,
      ...(deps.signal ? { signal: deps.signal } : {}),
    })

    if (outdatedRes._tag === 'Err')
      outdatedError = scrubToolText(outdatedRes.error.message, scrubOpts)
    else
      outdatedDependencies = outdatedRes.value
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
  const sourceEnv = deps.env ?? process.env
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
    'number,title,author,isCrossRepository,isDraft,createdAt,updatedAt,headRefName,baseRefName,mergeable,reviewDecision,url',
  ], deps, sourceEnv)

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

export const WORKFLOW_RUNS_SNAPSHOT_MAX_ENTRIES = 20
export const WORKFLOW_RUNS_SNAPSHOT_MAX_NAME_LENGTH = 500
export const WORKFLOW_RUNS_SNAPSHOT_MAX_BYTES = 60 * 1024
export const WORKFLOW_RUNS_SNAPSHOT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024
export const WORKFLOW_VERDICTS_MAX_WORKFLOWS = 30
export const WORKFLOW_VERDICTS_RUNS_PAGE_SIZE = 100
export const WORKFLOW_VERDICTS_MAX_FALLBACK_FETCHES = 10
export const WORKFLOW_VERDICTS_FALLBACK_PER_PAGE = 10
export const WORKFLOW_VERDICTS_FALLBACK_CONCURRENCY = 4
export const WORKFLOW_VERDICTS_MAX_BRANCH_LENGTH = 256
export const WORKFLOW_VERDICTS_MAX_EVENT_LENGTH = 100

const VALID_WORKFLOW_RUN_STATUSES = new Set([
  'queued',
  'in_progress',
  'completed',
  'waiting',
  'requested',
  'pending',
])

const NON_VERDICT_CONCLUSIONS = new Set([
  'skipped',
  'cancelled',
  'neutral',
])

export type WorkflowRunSnapshotStatus = 'queued' | 'in_progress' | 'completed' | 'waiting' | 'requested' | 'pending'

export interface WorkflowRunsSnapshotEntry {
  id: number
  name: string
  head_branch: string
  head_sha: string
  status: WorkflowRunSnapshotStatus
  conclusion: string | null
  created_at: string
  updated_at: string
  html_url: string
}

export type WorkflowRunsSnapshotSection
  = | {
    _tag: 'Available'
    truncated: boolean
    entries: WorkflowRunsSnapshotEntry[]
  }
  | {
    _tag: 'Unavailable'
    reason: string
  }

export interface WorkflowVerdictRunEntry {
  id: number
  name: string
  head_branch: string | null
  head_sha: string
  event: string
  status: WorkflowRunSnapshotStatus
  conclusion: string | null
  created_at: string
  updated_at: string
  html_url: string
}

export interface WorkflowLatestVerdictEntry {
  workflowId: number
  name: string
  path: string
  latest: WorkflowVerdictRunEntry | null
  latestNonSkipped: WorkflowVerdictRunEntry | null
  latestOnBranch?: WorkflowVerdictRunEntry
  latestNonSkippedOnBranch?: WorkflowVerdictRunEntry
}

export type WorkflowVerdictsSnapshotSection
  = | {
    _tag: 'Available'
    truncated: boolean
    entries: WorkflowLatestVerdictEntry[]
  }
  | {
    _tag: 'Unavailable'
    reason: string
  }

export interface MainBranchWorkflowRunsSnapshot {
  schemaVersion: 1
  repository: string
  branch: string
  branchHeadSha?: string
  observedAt: string
  workflowRuns: WorkflowRunsSnapshotSection
  latestByWorkflow?: WorkflowVerdictsSnapshotSection
}

export interface BuildWorkflowRunsSnapshotInput {
  repository: string
  branch: string
  branchHeadSha?: string
  observedAt: string
  payload: unknown
  serverUrl?: string
  limit?: number
  workflowsPayload?: unknown
  allRunsPayload?: unknown
  perWorkflowRunsPayloads?: ReadonlyMap<number, unknown>
  latestByWorkflowUnavailableReason?: string
  latestByWorkflowTruncated?: boolean
  maxWorkflows?: number
}

export interface CollectWorkflowRunsSnapshotDeps {
  repository: string
  branch: string
  githubToken?: string
  apiUrl?: string
  serverUrl?: string
  fetch?: typeof globalThis.fetch
  now?: () => number
  limit?: number
  maxWorkflows?: number
  maxFallbackFetches?: number
  timeoutMs?: number
  signal?: AbortSignal
}

function isValidIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value))
}

function normalizeHttpsOrigin(raw: string | undefined, fallback: string): string | null {
  const candidate = (raw ?? fallback).trim().replace(/\/+$/, '')
  let parsed: URL
  try {
    parsed = new URL(candidate)
  }
  catch {
    return null
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash)
    return null
  return candidate
}

interface ParsedActiveWorkflow {
  id: number
  name: string
  path: string
}

type ParseActiveWorkflowsResult
  = | { ok: true, workflows: ParsedActiveWorkflow[], truncated: boolean }
    | { ok: false, reason: string }

function compareWorkflowPaths(left: ParsedActiveWorkflow, right: ParsedActiveWorkflow): number {
  const leftRepo = left.path.startsWith('.github/workflows/')
  const rightRepo = right.path.startsWith('.github/workflows/')
  if (leftRepo !== rightRepo)
    return leftRepo ? -1 : 1
  if (left.path !== right.path)
    return left.path < right.path ? -1 : 1
  return left.id - right.id
}

function parseActiveWorkflows(payload: unknown, maxWorkflows: number): ParseActiveWorkflowsResult {
  if (!isPlainObject(payload) || !Array.isArray(payload.workflows))
    return { ok: false, reason: 'GitHub returned an invalid workflows payload.' }

  let truncated = typeof payload.total_count === 'number' && payload.total_count > payload.workflows.length
  let droppedMalformed = 0
  let activeSeen = 0
  const byId = new Map<number, ParsedActiveWorkflow>()

  for (const raw of payload.workflows) {
    if (!isPlainObject(raw)) {
      droppedMalformed++
      continue
    }
    if (raw.state !== 'active')
      continue
    activeSeen++

    const id = typeof raw.id === 'number' && Number.isSafeInteger(raw.id) && raw.id > 0 ? raw.id : null
    const rawName = typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name.trim() : null
    const rawPath = typeof raw.path === 'string' && raw.path.trim().length > 0 ? raw.path.trim() : null
    if (id === null || rawName === null || rawPath === null) {
      droppedMalformed++
      continue
    }

    let name = rawName
    if (name.length > WORKFLOW_RUNS_SNAPSHOT_MAX_NAME_LENGTH) {
      name = name.slice(0, WORKFLOW_RUNS_SNAPSHOT_MAX_NAME_LENGTH)
      truncated = true
    }

    let path = rawPath
    if (path.length > WORKFLOW_RUNS_SNAPSHOT_MAX_NAME_LENGTH) {
      path = path.slice(0, WORKFLOW_RUNS_SNAPSHOT_MAX_NAME_LENGTH)
      truncated = true
    }

    if (!byId.has(id))
      byId.set(id, { id, name, path })
  }

  if (droppedMalformed > 0) {
    if (byId.size === 0 && activeSeen > 0)
      return { ok: false, reason: 'GitHub returned malformed workflow entries.' }
    truncated = true
  }

  let workflows = [...byId.values()].sort(compareWorkflowPaths)
  if (workflows.length > maxWorkflows) {
    workflows = workflows.slice(0, maxWorkflows)
    truncated = true
  }

  return { ok: true, workflows, truncated }
}

type ParseVerdictRunResult
  = | { status: 'skip' }
    | { status: 'malformed' }
    | {
      status: 'ok'
      run: WorkflowVerdictRunEntry
      workflowId: number | null
      path: string | null
      truncated: boolean
    }

function parseVerdictRun(
  raw: unknown,
  expectedRepoLower: string,
  serverUrl: string,
  repository: string,
): ParseVerdictRunResult {
  if (!isPlainObject(raw))
    return { status: 'malformed' }

  const headRepo = isPlainObject(raw.head_repository) ? raw.head_repository : null
  const headRepoFullName = typeof headRepo?.full_name === 'string' ? headRepo.full_name.trim() : ''
  if (!headRepoFullName || headRepoFullName.toLowerCase() !== expectedRepoLower)
    return { status: 'skip' }

  const id = typeof raw.id === 'number' && Number.isSafeInteger(raw.id) && raw.id > 0 ? raw.id : null
  const rawName = typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name : null
  const headSha = typeof raw.head_sha === 'string' && /^[a-f\d]{40}$/i.test(raw.head_sha) ? raw.head_sha : null
  const status = typeof raw.status === 'string' && VALID_WORKFLOW_RUN_STATUSES.has(raw.status)
    ? raw.status as WorkflowRunSnapshotStatus
    : null
  const rawConclusion = raw.conclusion === undefined ? null : raw.conclusion
  const validConclusion = rawConclusion === null || typeof rawConclusion === 'string'
  const createdAt = isValidIsoTimestamp(raw.created_at) ? raw.created_at : null
  const updatedAt = isValidIsoTimestamp(raw.updated_at) ? raw.updated_at : null

  let headBranch: string | null
  let truncated = false
  if (raw.head_branch === null || raw.head_branch === undefined) {
    headBranch = null
  }
  else if (typeof raw.head_branch === 'string') {
    const trimmed = raw.head_branch.trim()
    if (trimmed.length === 0) {
      headBranch = null
    }
    else if (trimmed.length > WORKFLOW_VERDICTS_MAX_BRANCH_LENGTH) {
      headBranch = trimmed.slice(0, WORKFLOW_VERDICTS_MAX_BRANCH_LENGTH)
      truncated = true
    }
    else {
      headBranch = trimmed
    }
  }
  else {
    return { status: 'malformed' }
  }

  let event: string
  if (raw.event === undefined) {
    event = 'unknown'
  }
  else if (typeof raw.event === 'string' && raw.event.trim().length > 0) {
    const trimmed = raw.event.trim()
    if (trimmed.length > WORKFLOW_VERDICTS_MAX_EVENT_LENGTH) {
      event = trimmed.slice(0, WORKFLOW_VERDICTS_MAX_EVENT_LENGTH)
      truncated = true
    }
    else {
      event = trimmed
    }
  }
  else {
    return { status: 'malformed' }
  }

  if (id === null || rawName === null || headSha === null || status === null || !validConclusion || createdAt === null || updatedAt === null)
    return { status: 'malformed' }

  let name = rawName
  if (name.length > WORKFLOW_RUNS_SNAPSHOT_MAX_NAME_LENGTH) {
    name = name.slice(0, WORKFLOW_RUNS_SNAPSHOT_MAX_NAME_LENGTH)
    truncated = true
  }

  let conclusion = rawConclusion
  if (typeof conclusion === 'string' && conclusion.length > 200) {
    conclusion = conclusion.slice(0, 200)
    truncated = true
  }

  const workflowId = typeof raw.workflow_id === 'number' && Number.isSafeInteger(raw.workflow_id) && raw.workflow_id > 0
    ? raw.workflow_id
    : null
  const path = typeof raw.path === 'string' && raw.path.trim().length > 0 ? raw.path.trim() : null

  return {
    status: 'ok',
    workflowId,
    path,
    truncated,
    run: {
      id,
      name,
      head_branch: headBranch,
      head_sha: headSha,
      event,
      status,
      conclusion,
      created_at: createdAt,
      updated_at: updatedAt,
      html_url: `${serverUrl}/${repository}/actions/runs/${id}`,
    },
  }
}

function isNonSkippedVerdict(run: WorkflowVerdictRunEntry): boolean {
  return run.status === 'completed' && run.conclusion !== null && !NON_VERDICT_CONCLUSIONS.has(run.conclusion)
}

function compareSnapshotRunsDesc(
  left: { created_at: string, id: number },
  right: { created_at: string, id: number },
): number {
  const timeDelta = Date.parse(right.created_at) - Date.parse(left.created_at)
  return timeDelta !== 0 ? timeDelta : right.id - left.id
}

function buildLatestByWorkflowSection(
  input: BuildWorkflowRunsSnapshotInput,
  serverUrl: string,
  options?: { includeMainRunsPayload?: boolean },
): WorkflowVerdictsSnapshotSection | undefined {
  if (input.latestByWorkflowUnavailableReason !== undefined) {
    return {
      _tag: 'Unavailable',
      reason: input.latestByWorkflowUnavailableReason.slice(0, 200),
    }
  }
  if (input.workflowsPayload === undefined && input.allRunsPayload === undefined)
    return undefined

  const maxWorkflows = Math.max(1, Math.min(WORKFLOW_VERDICTS_MAX_WORKFLOWS, input.maxWorkflows ?? WORKFLOW_VERDICTS_MAX_WORKFLOWS))
  const parsedWorkflows = parseActiveWorkflows(input.workflowsPayload, maxWorkflows)
  if (!parsedWorkflows.ok)
    return { _tag: 'Unavailable', reason: parsedWorkflows.reason.slice(0, 200) }

  if (!isPlainObject(input.allRunsPayload) || !Array.isArray(input.allRunsPayload.workflow_runs))
    return { _tag: 'Unavailable', reason: 'GitHub returned an invalid multi-branch workflow runs payload.' }

  let truncated = parsedWorkflows.truncated || input.latestByWorkflowTruncated === true
  const expectedRepoLower = input.repository.toLowerCase()
  const workflowById = new Map<number, ParsedActiveWorkflow>()
  const workflowIdByPath = new Map<string, number>()
  const runsByWorkflowId = new Map<number, Map<number, WorkflowVerdictRunEntry>>()
  const perWorkflowHasMore = new Map<number, boolean>()

  for (const wf of parsedWorkflows.workflows) {
    workflowById.set(wf.id, wf)
    workflowIdByPath.set(wf.path, wf.id)
    runsByWorkflowId.set(wf.id, new Map())
  }

  const allRunsHasMore = typeof input.allRunsPayload.total_count === 'number'
    ? input.allRunsPayload.total_count > input.allRunsPayload.workflow_runs.length
    : input.allRunsPayload.workflow_runs.length >= WORKFLOW_VERDICTS_RUNS_PAGE_SIZE

  const upsertRun = (bucket: Map<number, WorkflowVerdictRunEntry> | undefined, run: WorkflowVerdictRunEntry): void => {
    if (!bucket)
      return
    const existing = bucket.get(run.id)
    if (existing && Date.parse(run.updated_at) < Date.parse(existing.updated_at))
      return
    bucket.set(run.id, run)
  }

  const ingestRunsPayload = (runs: readonly unknown[]): void => {
    for (const raw of runs) {
      const parsed = parseVerdictRun(raw, expectedRepoLower, serverUrl, input.repository)
      if (parsed.status === 'skip')
        continue
      if (parsed.status === 'malformed') {
        truncated = true
        continue
      }
      if (parsed.truncated)
        truncated = true

      let targetWorkflowId: number | null = null
      if (parsed.workflowId !== null && workflowById.has(parsed.workflowId))
        targetWorkflowId = parsed.workflowId
      else if (parsed.workflowId === null && parsed.path !== null)
        targetWorkflowId = workflowIdByPath.get(parsed.path) ?? null

      if (targetWorkflowId !== null)
        upsertRun(runsByWorkflowId.get(targetWorkflowId), parsed.run)
    }
  }

  ingestRunsPayload(input.allRunsPayload.workflow_runs)
  if (options?.includeMainRunsPayload !== false && isPlainObject(input.payload) && Array.isArray(input.payload.workflow_runs))
    ingestRunsPayload(input.payload.workflow_runs)

  if (input.perWorkflowRunsPayloads) {
    for (const [workflowId, perWorkflowPayload] of input.perWorkflowRunsPayloads) {
      const bucket = runsByWorkflowId.get(workflowId)
      if (!bucket)
        continue
      if (!isPlainObject(perWorkflowPayload) || !Array.isArray(perWorkflowPayload.workflow_runs)) {
        truncated = true
        continue
      }
      const hasMore = typeof perWorkflowPayload.total_count === 'number'
        ? perWorkflowPayload.total_count > perWorkflowPayload.workflow_runs.length
        : perWorkflowPayload.workflow_runs.length >= WORKFLOW_VERDICTS_FALLBACK_PER_PAGE
      perWorkflowHasMore.set(workflowId, hasMore)
      for (const raw of perWorkflowPayload.workflow_runs) {
        const parsed = parseVerdictRun(raw, expectedRepoLower, serverUrl, input.repository)
        if (parsed.status === 'skip')
          continue
        if (parsed.status === 'malformed') {
          truncated = true
          continue
        }
        if (parsed.workflowId !== null && parsed.workflowId !== workflowId)
          continue
        if (parsed.truncated)
          truncated = true
        upsertRun(bucket, parsed.run)
      }
    }
  }

  const entries: WorkflowLatestVerdictEntry[] = parsedWorkflows.workflows.map((wf) => {
    const sorted = [...(runsByWorkflowId.get(wf.id)?.values() ?? [])].sort(compareSnapshotRunsDesc)
    const latest = sorted[0] ?? null
    const matchedNonSkipped = sorted.find(isNonSkippedVerdict) ?? null
    const branchRuns = sorted.filter(run => run.head_branch === input.branch)
    const latestBranchRun = branchRuns[0] ?? null
    const latestNonSkippedBranchRun = branchRuns.find(isNonSkippedVerdict) ?? null
    const hasUnresolvedBranchVerdict = latestBranchRun !== null && latestNonSkippedBranchRun === null
    if (matchedNonSkipped === null || hasUnresolvedBranchVerdict) {
      if (perWorkflowHasMore.has(wf.id)) {
        if (perWorkflowHasMore.get(wf.id))
          truncated = true
      }
      else if (allRunsHasMore) {
        truncated = true
      }
    }
    return {
      workflowId: wf.id,
      name: wf.name,
      path: wf.path,
      latest,
      latestNonSkipped: matchedNonSkipped
        ? (matchedNonSkipped === latest ? { ...matchedNonSkipped } : matchedNonSkipped)
        : null,
      ...(latestBranchRun !== null && latestBranchRun.id !== latest?.id
        ? { latestOnBranch: { ...latestBranchRun } }
        : {}),
      ...(latestNonSkippedBranchRun !== null && latestNonSkippedBranchRun.id !== matchedNonSkipped?.id
        ? { latestNonSkippedOnBranch: { ...latestNonSkippedBranchRun } }
        : {}),
    }
  })

  return {
    _tag: 'Available',
    truncated,
    entries,
  }
}

const FULL_COMMIT_SHA_PATTERN = /^[a-f\d]{40}$/i

function parseBranchHeadShaFromRefPayload(payload: unknown): string | undefined {
  if (!isPlainObject(payload))
    return undefined
  const object = isPlainObject(payload.object) ? payload.object : null
  const sha = typeof object?.sha === 'string' ? object.sha.trim() : ''
  return FULL_COMMIT_SHA_PATTERN.test(sha) ? sha : undefined
}

function snapshotSerializedBytes(doc: MainBranchWorkflowRunsSnapshot): number {
  return Buffer.byteLength(`${JSON.stringify(doc, null, 2)}\n`, 'utf8')
}

export function buildMainBranchWorkflowRunsSnapshot(
  input: BuildWorkflowRunsSnapshotInput,
): MainBranchWorkflowRunsSnapshot {
  const serverUrl = normalizeHttpsOrigin(input.serverUrl, 'https://github.com') ?? 'https://github.com'
  const limit = Math.max(1, Math.min(20, input.limit ?? WORKFLOW_RUNS_SNAPSHOT_MAX_ENTRIES))
  const branchHeadSha = typeof input.branchHeadSha === 'string' && FULL_COMMIT_SHA_PATTERN.test(input.branchHeadSha.trim())
    ? input.branchHeadSha.trim()
    : undefined
  const unavailable = (reason: string): MainBranchWorkflowRunsSnapshot => ({
    schemaVersion: 1,
    repository: input.repository,
    branch: input.branch,
    ...(branchHeadSha !== undefined ? { branchHeadSha } : {}),
    observedAt: input.observedAt,
    workflowRuns: { _tag: 'Unavailable', reason: reason.slice(0, 200) },
  })

  if (!isPlainObject(input.payload) || !Array.isArray(input.payload.workflow_runs))
    return unavailable('GitHub returned an invalid workflow runs payload.')

  const expectedRepoLower = input.repository.toLowerCase()
  let truncated = false
  let droppedMalformed = 0
  let matchingBranchSeen = 0
  let entries: WorkflowRunsSnapshotEntry[] = []

  for (const raw of input.payload.workflow_runs) {
    if (!isPlainObject(raw)) {
      droppedMalformed++
      continue
    }
    if (typeof raw.head_branch === 'string' && raw.head_branch !== input.branch)
      continue
    const headRepo = isPlainObject(raw.head_repository) ? raw.head_repository : null
    const headRepoFullName = typeof headRepo?.full_name === 'string' ? headRepo.full_name.trim() : ''
    if (!headRepoFullName || headRepoFullName.toLowerCase() !== expectedRepoLower)
      continue
    matchingBranchSeen++

    const id = typeof raw.id === 'number' && Number.isSafeInteger(raw.id) && raw.id > 0 ? raw.id : null
    const rawName = typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : null
    const headBranch = raw.head_branch === input.branch ? raw.head_branch : null
    const headSha = typeof raw.head_sha === 'string' && /^[a-f\d]{40}$/i.test(raw.head_sha) ? raw.head_sha : null
    const status = typeof raw.status === 'string' && VALID_WORKFLOW_RUN_STATUSES.has(raw.status)
      ? raw.status as WorkflowRunSnapshotStatus
      : null
    const rawConclusion = raw.conclusion === undefined ? null : raw.conclusion
    const validConclusion = rawConclusion === null || typeof rawConclusion === 'string'
    const createdAt = isValidIsoTimestamp(raw.created_at) ? raw.created_at : null
    const updatedAt = isValidIsoTimestamp(raw.updated_at) ? raw.updated_at : null

    if (id === null || rawName === null || headBranch === null || headSha === null || status === null || !validConclusion || createdAt === null || updatedAt === null) {
      droppedMalformed++
      continue
    }

    let name = rawName
    if (name.length > WORKFLOW_RUNS_SNAPSHOT_MAX_NAME_LENGTH) {
      name = name.slice(0, WORKFLOW_RUNS_SNAPSHOT_MAX_NAME_LENGTH)
      truncated = true
    }

    let conclusion = rawConclusion
    if (typeof conclusion === 'string' && conclusion.length > 200) {
      conclusion = conclusion.slice(0, 200)
      truncated = true
    }

    entries.push({
      id,
      name,
      head_branch: headBranch,
      head_sha: headSha,
      status,
      conclusion,
      created_at: createdAt,
      updated_at: updatedAt,
      html_url: `${serverUrl}/${input.repository}/actions/runs/${id}`,
    })
  }

  if (droppedMalformed > 0) {
    if (entries.length === 0 && matchingBranchSeen > 0)
      return unavailable('GitHub returned malformed workflow run entries.')
    truncated = true
  }

  entries.sort(compareSnapshotRunsDesc)

  if (entries.length > limit) {
    entries = entries.slice(0, limit)
    truncated = true
  }

  let latestByWorkflow = buildLatestByWorkflowSection(input, serverUrl)

  const buildDoc = (): MainBranchWorkflowRunsSnapshot => ({
    schemaVersion: 1,
    repository: input.repository,
    branch: input.branch,
    ...(branchHeadSha !== undefined ? { branchHeadSha } : {}),
    observedAt: input.observedAt,
    workflowRuns: {
      _tag: 'Available',
      truncated,
      entries,
    },
    ...(latestByWorkflow !== undefined ? { latestByWorkflow } : {}),
  })

  if (latestByWorkflow?._tag === 'Available' && snapshotSerializedBytes(buildDoc()) > WORKFLOW_RUNS_SNAPSHOT_MAX_BYTES) {
    latestByWorkflow = {
      _tag: 'Unavailable',
      reason: 'Workflow verdicts snapshot exceeded size limit.',
    }
  }

  while (entries.length > 0 && snapshotSerializedBytes(buildDoc()) > WORKFLOW_RUNS_SNAPSHOT_MAX_BYTES) {
    entries.pop()
    truncated = true
  }

  return buildDoc()
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string | null> {
  const contentLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => {})
    return null
  }
  if (!response.body) {
    const text = await response.text()
    return Buffer.byteLength(text, 'utf8') > maxBytes ? null : text
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break
      if (!value)
        continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  }
  finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}

type FetchSnapshotJsonResult
  = | { ok: true, payload: unknown }
    | { ok: false, reason: string }

async function fetchGitHubSnapshotJson(
  url: string,
  label: string,
  token: string,
  fetchFn: typeof globalThis.fetch,
  signal: AbortSignal,
): Promise<FetchSnapshotJsonResult> {
  let response: Response
  try {
    response = await fetchFn(url, {
      method: 'GET',
      redirect: 'error',
      headers: {
        'Accept': 'application/vnd.github+json',
        'Authorization': `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'pulld-automation',
      },
      signal,
    })
  }
  catch {
    return { ok: false, reason: `Failed to fetch ${label}.` }
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    return { ok: false, reason: `${label} API returned HTTP ${response.status}.` }
  }

  let bodyText: string | null
  try {
    bodyText = await readBoundedResponseText(response, WORKFLOW_RUNS_SNAPSHOT_MAX_RESPONSE_BYTES)
  }
  catch {
    return { ok: false, reason: `Failed to read ${label} response.` }
  }
  if (bodyText === null)
    return { ok: false, reason: `${label} response exceeded size limit.` }

  try {
    return { ok: true, payload: JSON.parse(bodyText) }
  }
  catch {
    return { ok: false, reason: `${label} response was not valid JSON.` }
  }
}

export async function collectMainBranchWorkflowRunsSnapshot(
  deps: CollectWorkflowRunsSnapshotDeps,
): Promise<MainBranchWorkflowRunsSnapshot> {
  const observedAt = new Date((deps.now ?? Date.now)()).toISOString()
  const repository = deps.repository.trim()
  const branch = deps.branch.trim()
  const unavailable = (reason: string): MainBranchWorkflowRunsSnapshot => ({
    schemaVersion: 1,
    repository,
    branch,
    observedAt,
    workflowRuns: { _tag: 'Unavailable', reason: reason.slice(0, 200) },
  })

  if (!isValidRepoSlug(repository))
    return unavailable('Invalid repository slug.')
  if (!branch)
    return unavailable('Default branch is required.')

  const token = deps.githubToken?.trim()
  if (!token)
    return unavailable('GitHub token is unavailable.')

  const apiUrl = normalizeHttpsOrigin(deps.apiUrl, 'https://api.github.com')
  if (!apiUrl)
    return unavailable('Invalid GitHub API URL.')

  const limit = Math.max(1, Math.min(20, deps.limit ?? WORKFLOW_RUNS_SNAPSHOT_MAX_ENTRIES))
  const maxWorkflows = Math.max(1, Math.min(WORKFLOW_VERDICTS_MAX_WORKFLOWS, deps.maxWorkflows ?? WORKFLOW_VERDICTS_MAX_WORKFLOWS))
  const maxFallbackFetches = Math.max(0, Math.min(WORKFLOW_VERDICTS_MAX_WORKFLOWS, deps.maxFallbackFetches ?? WORKFLOW_VERDICTS_MAX_FALLBACK_FETCHES))
  const timeoutMs = deps.timeoutMs ?? 15_000
  const fetchFn = deps.fetch ?? globalThis.fetch
  const serverUrl = normalizeHttpsOrigin(deps.serverUrl, 'https://github.com') ?? 'https://github.com'
  const signal = deps.signal
    ? AbortSignal.any([deps.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)

  const mainRunsUrl = `${apiUrl}/repos/${repository}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=${limit}`
  const mainRunsRes = await fetchGitHubSnapshotJson(mainRunsUrl, 'GitHub workflow runs', token, fetchFn, signal)
  if (!mainRunsRes.ok)
    return unavailable(mainRunsRes.reason)

  const workflowsUrl = `${apiUrl}/repos/${repository}/actions/workflows?per_page=100`
  const allRunsUrl = `${apiUrl}/repos/${repository}/actions/runs?per_page=${WORKFLOW_VERDICTS_RUNS_PAGE_SIZE}`
  const branchRefUrl = `${apiUrl}/repos/${repository}/git/ref/heads/${encodeURIComponent(branch)}`
  const branchRefSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(timeoutMs, 5_000))])
  const workflowsPromise = fetchGitHubSnapshotJson(workflowsUrl, 'GitHub workflows', token, fetchFn, signal)
  const allRunsPromise = fetchGitHubSnapshotJson(allRunsUrl, 'GitHub multi-branch workflow runs', token, fetchFn, signal)
  // Run optional branch ref lookup concurrently with its own bounded timeout so a slow ref call never blocks verdict fallback.
  const branchRefPromise = fetchGitHubSnapshotJson(branchRefUrl, 'GitHub branch ref', token, fetchFn, branchRefSignal)

  const [workflowsRes, allRunsRes] = await Promise.all([workflowsPromise, allRunsPromise])

  const resolveBranchHeadSha = async (): Promise<string | undefined> => {
    const branchRefRes = await branchRefPromise
    return branchRefRes.ok ? parseBranchHeadShaFromRefPayload(branchRefRes.payload) : undefined
  }

  if (!workflowsRes.ok) {
    const branchHeadSha = await resolveBranchHeadSha()
    return buildMainBranchWorkflowRunsSnapshot({
      repository,
      branch,
      ...(branchHeadSha !== undefined ? { branchHeadSha } : {}),
      observedAt,
      payload: mainRunsRes.payload,
      ...(deps.serverUrl ? { serverUrl: deps.serverUrl } : {}),
      limit,
      latestByWorkflowUnavailableReason: workflowsRes.reason,
    })
  }

  if (!allRunsRes.ok) {
    const branchHeadSha = await resolveBranchHeadSha()
    return buildMainBranchWorkflowRunsSnapshot({
      repository,
      branch,
      ...(branchHeadSha !== undefined ? { branchHeadSha } : {}),
      observedAt,
      payload: mainRunsRes.payload,
      ...(deps.serverUrl ? { serverUrl: deps.serverUrl } : {}),
      limit,
      latestByWorkflowUnavailableReason: allRunsRes.reason,
    })
  }

  const perWorkflowRunsPayloads = new Map<number, unknown>()
  let fallbackTruncated = false

  const initialVerdicts = buildLatestByWorkflowSection({
    repository,
    branch,
    observedAt,
    payload: mainRunsRes.payload,
    workflowsPayload: workflowsRes.payload,
    allRunsPayload: allRunsRes.payload,
    maxWorkflows,
  }, serverUrl, { includeMainRunsPayload: false })

  const initialVerdictsWithMain = buildLatestByWorkflowSection({
    repository,
    branch,
    observedAt,
    payload: mainRunsRes.payload,
    workflowsPayload: workflowsRes.payload,
    allRunsPayload: allRunsRes.payload,
    maxWorkflows,
  }, serverUrl, { includeMainRunsPayload: true })

  if (initialVerdicts?._tag === 'Available' && maxFallbackFetches > 0) {
    const withMainById = new Map(
      (initialVerdictsWithMain?._tag === 'Available' ? initialVerdictsWithMain.entries : []).map(e => [e.workflowId, e]),
    )
    const fallbackTargets: Array<{ workflowId: number, branchScoped: boolean }> = []
    for (const entry of initialVerdicts.entries) {
      if (entry.latestNonSkipped === null) {
        fallbackTargets.push({ workflowId: entry.workflowId, branchScoped: false })
        continue
      }
      const combined = withMainById.get(entry.workflowId) ?? entry
      const hasBranchRun = combined.latest?.head_branch === branch || combined.latestOnBranch !== undefined
      const hasBranchVerdict = combined.latestNonSkipped?.head_branch === branch || combined.latestNonSkippedOnBranch !== undefined
      if (hasBranchRun && !hasBranchVerdict)
        fallbackTargets.push({ workflowId: entry.workflowId, branchScoped: true })
    }

    if (fallbackTargets.length > maxFallbackFetches)
      fallbackTruncated = true

    const toFetch = fallbackTargets.slice(0, maxFallbackFetches)
    for (let i = 0; i < toFetch.length; i += WORKFLOW_VERDICTS_FALLBACK_CONCURRENCY) {
      if (signal.aborted) {
        fallbackTruncated = true
        break
      }
      const batch = toFetch.slice(i, i + WORKFLOW_VERDICTS_FALLBACK_CONCURRENCY)
      const batchResults = await Promise.all(batch.map(async ({ workflowId, branchScoped }) => {
        const wfRunsUrl = branchScoped
          ? `${apiUrl}/repos/${repository}/actions/workflows/${workflowId}/runs?branch=${encodeURIComponent(branch)}&per_page=${WORKFLOW_VERDICTS_FALLBACK_PER_PAGE}`
          : `${apiUrl}/repos/${repository}/actions/workflows/${workflowId}/runs?per_page=${WORKFLOW_VERDICTS_FALLBACK_PER_PAGE}`
        const res = await fetchGitHubSnapshotJson(wfRunsUrl, 'GitHub workflow runs', token, fetchFn, signal)
        return { workflowId, res }
      }))
      for (const { workflowId, res } of batchResults) {
        if (res.ok)
          perWorkflowRunsPayloads.set(workflowId, res.payload)
        else
          fallbackTruncated = true
      }
    }
  }
  else if (initialVerdicts?._tag === 'Available' && initialVerdicts.entries.some(entry => entry.latestNonSkipped === null)) {
    fallbackTruncated = true
  }

  const branchHeadSha = await resolveBranchHeadSha()
  return buildMainBranchWorkflowRunsSnapshot({
    repository,
    branch,
    ...(branchHeadSha !== undefined ? { branchHeadSha } : {}),
    observedAt,
    payload: mainRunsRes.payload,
    ...(deps.serverUrl ? { serverUrl: deps.serverUrl } : {}),
    limit,
    workflowsPayload: workflowsRes.payload,
    allRunsPayload: allRunsRes.payload,
    perWorkflowRunsPayloads,
    latestByWorkflowTruncated: fallbackTruncated,
    maxWorkflows,
  })
}
