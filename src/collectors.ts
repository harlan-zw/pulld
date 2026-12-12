import type { ScrubberOptions } from './scrubber.ts'
import type { PulldToolProcessRunner } from './tools.ts'
import type { JsonValue, Result, TaskFailure } from './types.ts'
import { Buffer } from 'node:buffer'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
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
    ], deps, sourceEnv)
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

  const finalRuns = zeroJobIds.size > 0
    ? filtered.filter(run => !zeroJobIds.has(run.databaseId))
    : filtered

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
    'number,title,author,isDraft,createdAt,updatedAt,headRefName,baseRefName,mergeable,reviewDecision,url',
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
    'number,title,author,isDraft,createdAt,updatedAt,headRefName,baseRefName,mergeable,reviewDecision,url',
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

export const WORKFLOW_RUNS_SNAPSHOT_MAX_ENTRIES = 10
export const WORKFLOW_RUNS_SNAPSHOT_MAX_NAME_LENGTH = 500
export const WORKFLOW_RUNS_SNAPSHOT_MAX_BYTES = 60 * 1024
export const WORKFLOW_RUNS_SNAPSHOT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024

const VALID_WORKFLOW_RUN_STATUSES = new Set([
  'queued',
  'in_progress',
  'completed',
  'waiting',
  'requested',
  'pending',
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

export interface MainBranchWorkflowRunsSnapshot {
  schemaVersion: 1
  repository: string
  branch: string
  observedAt: string
  workflowRuns: WorkflowRunsSnapshotSection
}

export interface BuildWorkflowRunsSnapshotInput {
  repository: string
  branch: string
  observedAt: string
  payload: unknown
  serverUrl?: string
  limit?: number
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

export function buildMainBranchWorkflowRunsSnapshot(
  input: BuildWorkflowRunsSnapshotInput,
): MainBranchWorkflowRunsSnapshot {
  const serverUrl = normalizeHttpsOrigin(input.serverUrl, 'https://github.com') ?? 'https://github.com'
  const limit = Math.max(1, Math.min(20, input.limit ?? WORKFLOW_RUNS_SNAPSHOT_MAX_ENTRIES))
  const unavailable = (reason: string): MainBranchWorkflowRunsSnapshot => ({
    schemaVersion: 1,
    repository: input.repository,
    branch: input.branch,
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

  entries.sort((left, right) => {
    const timeDelta = Date.parse(right.created_at) - Date.parse(left.created_at)
    return timeDelta !== 0 ? timeDelta : right.id - left.id
  })

  if (entries.length > limit) {
    entries = entries.slice(0, limit)
    truncated = true
  }

  const buildDoc = (): MainBranchWorkflowRunsSnapshot => ({
    schemaVersion: 1,
    repository: input.repository,
    branch: input.branch,
    observedAt: input.observedAt,
    workflowRuns: {
      _tag: 'Available',
      truncated,
      entries,
    },
  })

  while (entries.length > 0 && Buffer.byteLength(JSON.stringify(buildDoc()), 'utf8') > WORKFLOW_RUNS_SNAPSHOT_MAX_BYTES) {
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
  const timeoutMs = deps.timeoutMs ?? 15_000
  const fetchFn = deps.fetch ?? globalThis.fetch
  const url = `${apiUrl}/repos/${repository}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=${limit}`
  const signal = deps.signal
    ? AbortSignal.any([deps.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)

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
    return unavailable('Failed to fetch GitHub workflow runs.')
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    return unavailable(`GitHub workflow runs API returned HTTP ${response.status}.`)
  }

  let bodyText: string | null
  try {
    bodyText = await readBoundedResponseText(response, WORKFLOW_RUNS_SNAPSHOT_MAX_RESPONSE_BYTES)
  }
  catch {
    return unavailable('Failed to read GitHub workflow runs response.')
  }
  if (bodyText === null)
    return unavailable('GitHub workflow runs response exceeded size limit.')

  let payload: unknown
  try {
    payload = JSON.parse(bodyText)
  }
  catch {
    return unavailable('GitHub workflow runs response was not valid JSON.')
  }

  return buildMainBranchWorkflowRunsSnapshot({
    repository,
    branch,
    observedAt,
    payload,
    ...(deps.serverUrl ? { serverUrl: deps.serverUrl } : {}),
    limit,
  })
}
