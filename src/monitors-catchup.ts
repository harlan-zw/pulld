import type { ServiceExecFn, ServiceFs } from './service.ts'
import type { Result, TaskFailure } from './types.ts'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { parseRepositoryName } from './github-auth.ts'
import { createDefaultServiceFs, defaultServiceExec } from './service.ts'
import { err, isPlainObject, ok } from './types.ts'

export const DEFAULT_MONITOR_WORKFLOW = 'pulld-automations.yml'
export const DEFAULT_MONITOR_INTERVAL_HOURS = 24
const MIN_INTERVAL_HOURS = 1
const MAX_INTERVAL_HOURS = 8760
const WORKFLOW_FILENAME_PATTERN = /^[\w.-]+\.ya?ml$/

export interface MonitorTarget {
  repo: string
  workflow: string
  intervalHours: number
}

export interface MonitorCatchupEntryResult {
  repo: string
  workflow: string
  intervalHours: number
  status: 'dispatched' | 'would_dispatch' | 'skipped' | 'failed'
  reason: string
  lastDispatchedAt?: string
}

export interface MonitorsCatchupResult {
  ok: boolean
  action: 'applied' | 'dry_run'
  statePath: string
  entries: MonitorCatchupEntryResult[]
  dispatchedCount: number
  skippedCount: number
  failedCount: number
}

export interface RunMonitorsCatchupOptions {
  repos?: readonly string[]
  workflow?: string
  intervalHours?: number
  force?: boolean
  dryRun?: boolean
  configPath?: string
  statePath?: string
  env?: NodeJS.ProcessEnv
  homeDir?: string
  exec?: ServiceExecFn
  fs?: ServiceFs
  now?: () => number
}

interface CatchupStateFile {
  version: 1
  entries: Record<string, { lastDispatchedAt: string }>
}

export function validateMonitorWorkflowFilename(raw: string): Result<string, TaskFailure> {
  const trimmed = raw.trim()
  if (
    trimmed.length === 0
    || trimmed.startsWith('-')
    || trimmed.includes('..')
    || !WORKFLOW_FILENAME_PATTERN.test(trimmed)
  ) {
    return err({
      _tag: 'Configuration',
      message: `Invalid workflow filename "${raw}". Use a plain .yml or .yaml filename without slashes or leading dashes.`,
    })
  }
  return ok(trimmed)
}

function validateIntervalHours(raw: number | undefined): Result<number, TaskFailure> {
  const value = raw ?? DEFAULT_MONITOR_INTERVAL_HOURS
  if (!Number.isFinite(value) || value < MIN_INTERVAL_HOURS || value > MAX_INTERVAL_HOURS) {
    return err({
      _tag: 'Configuration',
      message: `intervalHours must be a number between ${MIN_INTERVAL_HOURS} and ${MAX_INTERVAL_HOURS}.`,
    })
  }
  return ok(value)
}

function resolveDefaultMonitorsConfigPath(env: NodeJS.ProcessEnv, homeOverride?: string): string {
  const xdgConfig = env.XDG_CONFIG_HOME?.trim()
  if (xdgConfig)
    return join(xdgConfig, 'pulld', 'monitors.yaml')
  const home = homeOverride?.trim() || env.HOME?.trim() || homedir()
  return join(home, '.config', 'pulld', 'monitors.yaml')
}

function resolveDefaultCatchupStatePath(env: NodeJS.ProcessEnv, homeOverride?: string): string {
  const xdgState = env.XDG_STATE_HOME?.trim()
  if (xdgState)
    return join(xdgState, 'pulld', 'monitors-catchup.json')
  const home = homeOverride?.trim() || env.HOME?.trim() || homedir()
  return join(home, '.local', 'state', 'pulld', 'monitors-catchup.json')
}

function normalizeMonitorTarget(raw: {
  repo: string
  workflow?: string
  intervalHours?: number
}): Result<MonitorTarget, TaskFailure> {
  const parsedRepo = parseRepositoryName(raw.repo)
  if (parsedRepo._tag === 'Err')
    return err({ _tag: 'Configuration', message: `Invalid repository "${raw.repo}": ${parsedRepo.error.message}` })

  const workflowRes = validateMonitorWorkflowFilename(raw.workflow ?? DEFAULT_MONITOR_WORKFLOW)
  if (workflowRes._tag === 'Err')
    return workflowRes

  const intervalRes = validateIntervalHours(raw.intervalHours)
  if (intervalRes._tag === 'Err')
    return intervalRes

  return ok({
    repo: `${parsedRepo.value.owner}/${parsedRepo.value.name}`,
    workflow: workflowRes.value,
    intervalHours: intervalRes.value,
  })
}

async function loadMonitorsConfigTargets(configPath: string, fs: ServiceFs): Promise<Result<MonitorTarget[], TaskFailure>> {
  if (!fs.exists(configPath))
    return ok([])

  const rawText = await fs.readFile(configPath).then(ok, () => err<TaskFailure>({
    _tag: 'Configuration',
    message: `Cannot read monitors config at ${configPath}.`,
  }))
  if (rawText._tag === 'Err')
    return rawText

  if (rawText.value.trim().length === 0)
    return ok([])

  const parsedRes = await Promise.resolve()
    .then(() => parseYaml(rawText.value) as unknown)
    .then(ok, () => err<TaskFailure>({ _tag: 'Configuration', message: `Invalid YAML in ${configPath}.` }))
  if (parsedRes._tag === 'Err')
    return parsedRes

  if (!isPlainObject(parsedRes.value) || !Array.isArray(parsedRes.value.repos)) {
    return err({
      _tag: 'Configuration',
      message: `${configPath} must define a "repos" list of { repo, workflow?, intervalHours? } entries.`,
    })
  }

  const targets: MonitorTarget[] = []
  for (const item of parsedRes.value.repos) {
    if (typeof item === 'string') {
      const normalized = normalizeMonitorTarget({ repo: item })
      if (normalized._tag === 'Err')
        return normalized
      targets.push(normalized.value)
      continue
    }
    if (!isPlainObject(item) || typeof item.repo !== 'string') {
      return err({
        _tag: 'Configuration',
        message: `Each entry in ${configPath} repos must be an owner/repo string or { repo, workflow?, intervalHours? } object.`,
      })
    }
    if (item.workflow !== undefined && typeof item.workflow !== 'string') {
      return err({
        _tag: 'Configuration',
        message: `workflow for ${item.repo} must be a string.`,
      })
    }
    if (item.intervalHours !== undefined && typeof item.intervalHours !== 'number') {
      return err({
        _tag: 'Configuration',
        message: `intervalHours for ${item.repo} must be a number.`,
      })
    }
    const normalized = normalizeMonitorTarget({
      repo: item.repo,
      ...(item.workflow !== undefined ? { workflow: item.workflow } : {}),
      ...(item.intervalHours !== undefined ? { intervalHours: item.intervalHours } : {}),
    })
    if (normalized._tag === 'Err')
      return normalized
    targets.push(normalized.value)
  }

  return ok(targets)
}

async function readCatchupState(statePath: string, fs: ServiceFs): Promise<Result<CatchupStateFile, TaskFailure>> {
  if (!fs.exists(statePath))
    return ok({ version: 1, entries: {} })

  const rawText = await fs.readFile(statePath).then(ok, () => err<TaskFailure>({
    _tag: 'Configuration',
    message: `Cannot read monitors catch-up state file ${statePath}.`,
  }))
  if (rawText._tag === 'Err')
    return rawText

  if (rawText.value.trim().length === 0)
    return ok({ version: 1, entries: {} })

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText.value)
  }
  catch {
    return err({ _tag: 'Configuration', message: `Invalid JSON in monitors catch-up state file ${statePath}.` })
  }

  if (!isPlainObject(parsed) || !isPlainObject(parsed.entries))
    return ok({ version: 1, entries: {} })

  const entries: Record<string, { lastDispatchedAt: string }> = {}
  for (const [key, value] of Object.entries(parsed.entries)) {
    if (isPlainObject(value) && typeof value.lastDispatchedAt === 'string' && Number.isFinite(Date.parse(value.lastDispatchedAt)))
      entries[key] = { lastDispatchedAt: value.lastDispatchedAt }
  }
  return ok({ version: 1, entries })
}

async function writeCatchupState(statePath: string, state: CatchupStateFile, fs: ServiceFs): Promise<void> {
  await fs.mkdir(dirname(statePath), { recursive: true, mode: 0o700 })
  await fs.writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  await fs.chmod(statePath, 0o600)
}

/**
 * Safely catches up due scheduled repository monitors after laptop wake by dispatching
 * ONLY `gh workflow run <workflow> --repo <owner/repo>` to GitHub Actions.
 * Never executes repository code locally on the user's machine.
 */
export async function runMonitorsCatchup(
  options: RunMonitorsCatchupOptions = {},
): Promise<Result<MonitorsCatchupResult, TaskFailure>> {
  const env = options.env ?? process.env
  const fs = options.fs ?? createDefaultServiceFs()
  const exec = options.exec ?? defaultServiceExec
  const nowFn = options.now ?? (() => Date.now())
  const dryRun = options.dryRun === true
  const force = options.force === true

  const configPath = options.configPath ?? resolveDefaultMonitorsConfigPath(env, options.homeDir)
  const statePath = options.statePath ?? resolveDefaultCatchupStatePath(env, options.homeDir)

  let targets: MonitorTarget[]
  if (options.repos && options.repos.length > 0) {
    targets = []
    const workflowOverride = options.workflow ?? DEFAULT_MONITOR_WORKFLOW
    const intervalOverride = options.intervalHours ?? DEFAULT_MONITOR_INTERVAL_HOURS
    for (const rawRepo of options.repos) {
      const normalized = normalizeMonitorTarget({
        repo: rawRepo,
        workflow: workflowOverride,
        intervalHours: intervalOverride,
      })
      if (normalized._tag === 'Err')
        return normalized
      targets.push(normalized.value)
    }
  }
  else {
    const loaded = await loadMonitorsConfigTargets(configPath, fs)
    if (loaded._tag === 'Err')
      return loaded
    targets = loaded.value.map(target => ({
      repo: target.repo,
      workflow: options.workflow ?? target.workflow,
      intervalHours: options.intervalHours ?? target.intervalHours,
    }))
    // Re-validate if CLI overrides were supplied on top of monitors.yaml
    if (options.workflow !== undefined || options.intervalHours !== undefined) {
      const revalidated: MonitorTarget[] = []
      for (const target of targets) {
        const checked = normalizeMonitorTarget(target)
        if (checked._tag === 'Err')
          return checked
        revalidated.push(checked.value)
      }
      targets = revalidated
    }
  }

  if (targets.length === 0) {
    return err({
      _tag: 'Configuration',
      message: `No monitor repositories configured. Pass --repo owner/repo or create ${configPath}.`,
    })
  }

  // Deduplicate by repo:workflow keeping first declaration.
  const seenKeys = new Set<string>()
  const dedupedTargets: MonitorTarget[] = []
  for (const target of targets) {
    const key = `${target.repo}:${target.workflow}`
    if (seenKeys.has(key))
      continue
    seenKeys.add(key)
    dedupedTargets.push(target)
  }

  const stateRes = await readCatchupState(statePath, fs)
  if (stateRes._tag === 'Err')
    return stateRes
  const state = stateRes.value

  const nowMs = nowFn()
  const nowIso = new Date(nowMs).toISOString()
  const results: MonitorCatchupEntryResult[] = []
  let stateChanged = false

  for (const target of dedupedTargets) {
    const key = `${target.repo}:${target.workflow}`
    const prior = state.entries[key]
    const lastMs = prior ? Date.parse(prior.lastDispatchedAt) : Number.NaN
    const intervalMs = target.intervalHours * 3_600_000

    if (!force && Number.isFinite(lastMs) && nowMs - lastMs < intervalMs) {
      const elapsedHours = Math.max(0, Math.round(((nowMs - lastMs) / 3_600_000) * 10) / 10)
      results.push({
        repo: target.repo,
        workflow: target.workflow,
        intervalHours: target.intervalHours,
        status: 'skipped',
        reason: `Dispatched ${elapsedHours}h ago (interval ${target.intervalHours}h).`,
        ...(prior ? { lastDispatchedAt: prior.lastDispatchedAt } : {}),
      })
      continue
    }

    if (dryRun) {
      results.push({
        repo: target.repo,
        workflow: target.workflow,
        intervalHours: target.intervalHours,
        status: 'would_dispatch',
        reason: force ? 'Forced dispatch via --force.' : 'Schedule is due.',
        ...(prior ? { lastDispatchedAt: prior.lastDispatchedAt } : {}),
      })
      continue
    }

    const execRes = await Promise.resolve().then(() => exec(
      'gh',
      ['workflow', 'run', target.workflow, '--repo', target.repo],
    )).then(ok, (error: unknown) => err<TaskFailure>({
      _tag: 'Transient',
      message: error instanceof Error ? error.message : String(error),
    }))

    if (execRes._tag === 'Err') {
      results.push({
        repo: target.repo,
        workflow: target.workflow,
        intervalHours: target.intervalHours,
        status: 'failed',
        reason: `Failed to execute gh: ${execRes.error.message}`,
        ...(prior ? { lastDispatchedAt: prior.lastDispatchedAt } : {}),
      })
      continue
    }

    if (execRes.value.exitCode !== 0) {
      const detail = (execRes.value.stderr || execRes.value.stdout).trim() || `exit code ${execRes.value.exitCode}`
      results.push({
        repo: target.repo,
        workflow: target.workflow,
        intervalHours: target.intervalHours,
        status: 'failed',
        reason: `gh workflow run failed: ${detail}`,
        ...(prior ? { lastDispatchedAt: prior.lastDispatchedAt } : {}),
      })
      continue
    }

    state.entries[key] = { lastDispatchedAt: nowIso }
    stateChanged = true
    results.push({
      repo: target.repo,
      workflow: target.workflow,
      intervalHours: target.intervalHours,
      status: 'dispatched',
      reason: 'Dispatched GitHub Actions workflow_dispatch.',
      lastDispatchedAt: nowIso,
    })
  }

  if (!dryRun && stateChanged)
    await writeCatchupState(statePath, state, fs)

  const dispatchedCount = results.filter(r => r.status === 'dispatched' || r.status === 'would_dispatch').length
  const skippedCount = results.filter(r => r.status === 'skipped').length
  const failedCount = results.filter(r => r.status === 'failed').length

  return ok({
    ok: failedCount === 0,
    action: dryRun ? 'dry_run' : 'applied',
    statePath,
    entries: results,
    dispatchedCount,
    skippedCount,
    failedCount,
  })
}

export function formatMonitorsCatchupTextOutput(result: MonitorsCatchupResult): string {
  const lines: string[] = [
    result.action === 'dry_run'
      ? `Dry run for pulld monitors run (${result.dispatchedCount} due, ${result.skippedCount} skipped)`
      : `Monitors catch-up complete (${result.dispatchedCount} dispatched, ${result.skippedCount} skipped, ${result.failedCount} failed)`,
  ]
  for (const entry of result.entries)
    lines.push(`  [${entry.status}] ${entry.repo} (${entry.workflow}): ${entry.reason}`)
  return `${lines.join('\n')}\n`
}
