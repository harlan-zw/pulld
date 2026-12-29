import type { ActionWebSocket, ActionWebSocketOptions } from './action.ts'
import type { AppCreateReadyInfo, DoctorCheckStatus } from './app-manifest.ts'
import type { DaemonControlStatus } from './daemon.ts'
import type { AgentDriver } from './drivers/types.ts'
import type { FleetDigestOptions, FleetDigestResult, FleetTrackingIssue } from './fleet.ts'
import type { LocalUiServerHandle } from './local-ui.ts'
import type {
  OnboardExecFn,
  OnboardExecOptions,
  OnboardExecResult,
  OnboardPlannedFile,
  OnboardPlannedSecret,
  OnboardPlannedVariable,
  OnboardReadFileFn,
  OnboardRepoOptions,
  OnboardRepoResult,
  SetupQuestion,
} from './onboard.ts'
import type { OwnRelease } from './own-release.ts'
import type { DaemonProfile } from './profile.ts'
import type { DaemonDriverStatus, DaemonStatus, JobEvent, JobSpec, JobSummary, ToolDescriptor } from './protocol.ts'
import type { PulldLoginReadyInfo } from './public-relay.ts'
import type { RelayDeployPromptFn } from './relay-deploy.ts'
import type { SandboxBackend } from './sandbox.ts'
import type { ServiceFs } from './service.ts'
import type { AnyPulldTool, PulldToolProcessRunner, PulldToolRegistry } from './tools.ts'
import type { AccessDecision } from './trust.ts'
import type { JsonValue, Result, TaskFailure } from './types.ts'
import type { WatchCommandOptions } from './watch/setup.ts'
import { Buffer } from 'node:buffer'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseToolSecretsInput, runActionFromEnv } from './action.ts'
import {
  filterVisibleDriverStatuses,
  formatAppCreateTextOutput,
  formatDoctorReport,
  isAgyExplicitlyConfiguredInProfile,
  runDoctor,
  runGitHubAppCreate,
} from './app-manifest.ts'
import { loadRepoToolModule } from './automation.ts'
import {
  CLI_HELP_TEXT,
  DIGEST_HELP_TEXT,
  EVAL_HELP_TEXT,
  MONITORS_HELP_TEXT,
  ONBOARD_HELP_TEXT,
  parseCliArguments,
  parseDigestCliArgs,
  parseEvalCliArgs,
  parseMonitorsCliArgs,
  parseOnboardCliArgs,
  parseRelayCliArgs,
  parseRetryCliArgs,
  parseServiceCliArgs,
  RELAY_HELP_TEXT,
  RETRY_HELP_TEXT,
  SERVICE_HELP_TEXT,
} from './cli-arguments.ts'
import { collectRoutineContext } from './collectors.ts'
import { requestControl } from './control.ts'
import { findSecretHolder, hideStartSecrets, ignoreDebuggerSignal } from './daemon-start.ts'
import { DEFAULT_DRAIN_TIMEOUT_MS, startPulldDaemon } from './daemon.ts'
import { createDefaultDrivers, probeAllDrivers } from './drivers/index.ts'
import { formatToolSignature } from './drivers/proposals.ts'
import {
  collectEvalFixturesFromGitHub,
  defaultEvalFixturePath,
  loadEvalFixturesFromFile,
  runEvalReplay,
} from './eval.ts'
import { parseFleetReposList, runFleetDigest } from './fleet.ts'
import { githubId, parseRepositoryName } from './github-auth.ts'
import { buildGuidedProfileYaml, discoverLocalSkills } from './init-wizard.ts'
import { describeOwnCommands, describePlace } from './installed-copy.ts'
import { describePause } from './lane-pauses.ts'
import { createLocalReviewDrivers, explainSandboxToDaemon, ownEditsAccess } from './local-readiness.ts'
import { defaultLocalExec, fetchRequiredContextsViaGh, formatLocalReviewTerminalOutput, formatNextStep, runLocalReview } from './local-review.ts'
import { createControlSocketUiBackend, DEFAULT_LOCAL_UI_PORT, startLocalUiServer } from './local-ui.ts'
import { explainOtherBranch, explainProjectPrograms, keepMachineFolders } from './machine-folders.ts'
import { readMergeHabits } from './merge-habits.ts'
import { formatMonitorsCatchupTextOutput, runMonitorsCatchup } from './monitors-catchup.ts'
import { findNextStep, startScreen } from './next-step.ts'
import { buildWorkflowTemplate, formatOnboardTextOutput, runOnboardRepo } from './onboard.ts'
import { explainInstalledCopy, RELEASED_AT } from './own-release.ts'
import { resolveReviewPolicy } from './presets/policy.ts'
import { loadDaemonProfile, validateProfileRelayUrl } from './profile.ts'
import { clampAllowedOutputsForTrustTier, parseRelayToClientFrame, parseToolDescriptors } from './protocol.ts'
import { DEFAULT_PUBLIC_RELAY_URL, formatPulldLoginTextOutput, runPulldLogin } from './public-relay.ts'
import { deploySelfHostedRelay, formatRelayDeployTextOutput } from './relay-deploy.ts'
import { loadRepoPulldConfig } from './repo-policy.ts'
import { createReportsBackend } from './reports/github.ts'
import { formatReviewRetries, runReviewRetries } from './retry-reviews.ts'
import { createProgressPrinter } from './review-progress.ts'
import { explainMissingSandbox } from './sandbox-help.ts'
import { detectSandboxBackend, VALID_SANDBOX_BACKENDS } from './sandbox.ts'
import {
  checkServiceCopy,
  defaultServiceExec,
  describeOutcome,
  explainOldServiceFile,
  findReinstallCommand,
  formatServiceInstallText,
  getDaemonServiceStatus,
  installDaemonService,
  readDaemonServiceLogs,
  resolveDefaultPulldBin,
  restartDaemonService,
  uninstallDaemonService,
} from './service.ts'
import { endByStopSignal, runUntilStopped, stopExitCode } from './stop-signal.ts'
import { plainJson, plainText } from './terminal-text.ts'
import {
  camelToKebab,
  createBuiltinReadTools,
  createPulldToolRegistry,
  toToolDescriptor,
} from './tools.ts'
import { readReviewMachine } from './trust-facts.ts'
import { err, isPlainObject, ok } from './types.ts'
import { readWatch, runWatchCommand } from './watch.ts'
import { parseWatchArguments } from './watch/arguments.ts'
import { installWatch, uninstallWatch } from './watch/install.ts'
import { isWatchServiceInstalled } from './watch/service.ts'
import { formatWatchStatus } from './watch/text.ts'

export { runFleetDigest }
export type { FleetDigestOptions, FleetDigestResult, FleetTrackingIssue }
export { runOnboardRepo }
export type {
  OnboardExecFn,
  OnboardExecOptions,
  OnboardExecResult,
  OnboardPlannedFile,
  OnboardPlannedSecret,
  OnboardPlannedVariable,
  OnboardReadFileFn,
  OnboardRepoOptions,
  OnboardRepoResult,
}

export interface CliDeps {
  env?: NodeJS.ProcessEnv
  cwd?: string
  stdout?: (chunk: string) => void
  stderr?: (chunk: string) => void
  fetch?: typeof globalThis.fetch
  createWebSocket?: (url: string, options?: ActionWebSocketOptions) => ActionWebSocket
  exec?: OnboardExecFn
  toolExec?: PulldToolProcessRunner
  readFile?: OnboardReadFileFn
  drivers?: readonly AgentDriver[]
  nodeVersion?: string
  platform?: NodeJS.Platform
  checkSandbox?: () => { status: DoctorCheckStatus, detail: string, remedy?: string }
  probeSandbox?: (command: string, args: string[]) => boolean
  explainSandbox?: typeof explainMissingSandbox
  openUrl?: (url: string) => void
  onAppCreateReady?: (info: AppCreateReadyInfo) => void
  onLoginReady?: (info: PulldLoginReadyInfo) => void
  onUiReady?: (handle: LocalUiServerHandle) => Promise<void> | void
  serviceFs?: ServiceFs
  /** The file of Pulldemon that a background service starts. */
  pulldBin?: string
  nodeBin?: string
  /** The path that the person started. */
  startedFrom?: string
  release?: OwnRelease
  isTerminal?: boolean
  wait?: (ms: number) => Promise<unknown>
  /** The daemon stopped, and no job of it is left. */
  onDaemonStopped?: () => void
  /** Paths for the background service of `watch`. */
  watchService?: { nodeBin: string, pulldemonBin: string, uid: number }
  prompt?: RelayDeployPromptFn
  /** Asks a person at the terminal. Undefined means that the person stopped the program. */
  ask?: (question: string) => Promise<string | undefined>
  now?: () => number
  /** Stops a command that runs until Ctrl+C. */
  signal?: AbortSignal
}

const REFUSED_START_WAIT_MS = 60_000
const DEFAULT_PROFILE_RELATIVE = join('.config', 'pulld', 'profile.yaml')

function resolveDefaultProfilePath(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_CONFIG_HOME?.trim()
  if (xdg)
    return join(xdg, 'pulld', 'profile.yaml')
  const home = env.HOME?.trim() || homedir()
  return join(home, DEFAULT_PROFILE_RELATIVE)
}

function resolveDefaultStateDir(env: NodeJS.ProcessEnv): string {
  return join(env.XDG_STATE_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.local', 'state'), 'pulld')
}

function resolveDefaultControlSocketPath(env: NodeJS.ProcessEnv): string {
  return join(resolveDefaultStateDir(env), 'control.sock')
}

async function loadFallbackProfile(env: NodeJS.ProcessEnv): Promise<DaemonProfile | undefined> {
  const profilePath = env.PULLD_PROFILE?.trim() || resolveDefaultProfilePath(env)
  const loaded = await loadDaemonProfile(profilePath)
  return loaded._tag === 'Ok' ? loaded.value : undefined
}

async function loadFallbackProfileRelayUrl(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const profile = await loadFallbackProfile(env)
  return profile?.relayUrl
}

function formatDurationShort(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds))
  if (sec < 60)
    return `${sec}s`
  const mins = Math.floor(sec / 60)
  const remSec = sec % 60
  if (mins < 60)
    return `${mins}m ${remSec}s`
  const hours = Math.floor(mins / 60)
  const remMin = mins % 60
  if (hours < 24)
    return `${hours}h ${remMin}m`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return `${days}d ${remHours}h`
}

function formatDaemonStatusCard(
  local: DaemonControlStatus | null,
  relay?: { daemons: DaemonStatus[], jobs: JobSummary[], error?: string },
): string {
  const lines: string[] = []
  if (local) {
    const connState = local.draining ? 'draining' : (local.connected ? 'connected' : 'disconnected')
    const modePart = local.mode ? ` · mode=${local.mode}` : ''
    lines.push(`Pulld Daemon: ${local.daemonId} (${connState} · pool=${local.pool}${modePart})`)
    lines.push(`Sandbox: ${local.sandboxBackend} · Uptime: ${formatDurationShort(local.uptimeSec)} · Active: ${local.activeJobs}/${local.maxConcurrency}`)
    const providers = local.drivers.length > 0
      ? local.drivers.map((d) => {
          if (!d.ready)
            return `${d.id} (unavailable)`
          const limit = d.reviews === false ? ', not for reviews' : ''
          return `${d.id} (${d.cooldownRemainingSec > 0 ? `cooldown ${d.cooldownRemainingSec}s` : 'ready'}${limit})`
        }).join(', ')
      : 'none'
    lines.push(`Providers: ${providers}`)
    if (local.reviewBudget) {
      const budget = local.reviewBudget
      lines.push(`Review budget preview · ${budget.starts} provider starts across ${budget.runs} runs on this daemon`)
      lines.push(`Starts that fit: ${budget.startsThatFit}/${budget.limit} · Runs that would wait: ${budget.wouldDefer} · No jobs changed`)
      if (budget.pullRequests) {
        const { observed, anyRunFits, lastRunFits } = budget.pullRequests
        lines.push(`PRs observed ${observed} · Any run fits ${anyRunFits} · Last observed run fits ${lastRunFits}`)
      }
      if (budget.truncated)
        lines.push('This sample includes only the first 1,000 runs since startup.')
      for (const [id, report] of Object.entries(budget.providers)) {
        lines.push(`  ${id} · ${report.starts} starts · ${report.inputTokens} in / ${report.outputTokens} out reported · ${report.missingUsage} missing usage`)
      }
      if (budget.byRevision) {
        const labels = { firstObserved: 'First observed', newHead: 'New head', sameHead: 'Same head', unlinked: 'No PR' }
        for (const key of Object.keys(labels) as (keyof typeof labels)[]) {
          const group = budget.byRevision[key]
          if (group.runs)
            lines.push(`  ${labels[key]} · ${group.runs} runs · ${group.starts} starts · ${group.inputTokens} in / ${group.outputTokens} out reported · ${group.missingUsage} missing usage`)
        }
      }
    }
    lines.push('Lanes:')
    for (const laneName of ['review', 'patch'] as const) {
      const lane = local.lanes[laneName]
      const allowed = local.allowedLanes.includes(laneName)
      const budget = lane.maxJobsPerDay !== null ? `${lane.todayCount}/${lane.maxJobsPerDay}` : `${lane.todayCount}/unlimited`
      const state = !allowed ? 'disallowed' : (lane.paused ? 'paused' : 'running')
      lines.push(`  ${laneName.padEnd(7)} active=${lane.active}/${lane.maxConcurrency}  today=${budget.padEnd(11)}  state=${state}${allowed && lane.pause ? `  ${describePause(laneName, lane.pause)}` : ''}`)
    }
    if (local.recentJobs.length > 0) {
      lines.push('Recent jobs:')
      for (const job of local.recentJobs) {
        const backendTag = job.backend ? `  ${job.backend}` : ''
        lines.push(`  ${job.id}  ${job.status.padEnd(9)}  ${job.lane.padEnd(6)}  ${job.repo} (${job.trigger})${backendTag}`)
      }
    }
    else {
      lines.push('Recent jobs: none')
    }
  }
  else {
    lines.push('Pulld Daemon: offline (no local control socket)')
  }

  if (relay) {
    if (relay.error) {
      lines.push(`Relay: unavailable (${relay.error})`)
    }
    else {
      lines.push(`Relay: ${relay.daemons.length} daemon(s) connected, ${relay.jobs.length} job(s)`)
    }
  }
  return `${lines.join('\n')}\n`
}

function resolveLoopbackBrokerUrl(raw: string | undefined): Result<string, TaskFailure> {
  const trimmed = raw?.trim().replace(/\/+$/, '') ?? ''
  if (!trimmed)
    return err({ _tag: 'Configuration', message: 'PULLD_TOOL_BROKER_URL is not set. Run pulld tool inside a trusted Pulld job sandbox.' })
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    return err({ _tag: 'Configuration', message: `Invalid PULLD_TOOL_BROKER_URL: "${trimmed}".` })
  }
  if (parsed.protocol !== 'http:' || (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost' && parsed.hostname !== '[::1]'))
    return err({ _tag: 'Authorization', message: 'PULLD_TOOL_BROKER_URL must point to a local loopback http:// address.' })
  return ok(trimmed)
}

function resolveBrokerSocketPath(raw: string | undefined): Result<string, TaskFailure> {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed))
    return err({ _tag: 'Authorization', message: 'PULLD_TOOL_SOCKET must be an absolute Unix socket path.' })
  return ok(trimmed)
}

function httpRequestOverUnixSocket(options: {
  socketPath: string
  path: string
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body?: string
}): Promise<Result<{ status: number, text: string }, TaskFailure>> {
  return new Promise((resolvePromise) => {
    const req = httpRequest(
      {
        socketPath: options.socketPath,
        path: options.path,
        method: options.method,
        headers: {
          ...options.headers,
          ...(options.body !== undefined ? { 'content-length': String(Buffer.byteLength(options.body, 'utf8')) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolvePromise(ok({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
          }))
        })
        res.on('error', () => {
          resolvePromise(err({ _tag: 'Transient', message: 'Failed to read response from local Pulld tool broker.' }))
        })
      },
    )
    req.on('error', () => {
      resolvePromise(err({ _tag: 'Transient', message: 'Failed to reach local Pulld tool broker.' }))
    })
    if (options.body !== undefined)
      req.write(options.body)
    req.end()
  })
}

async function requestLocalToolBroker(options: {
  env: NodeJS.ProcessEnv
  fetchFn: typeof globalThis.fetch
  path: '/tools' | '/call'
  method: 'GET' | 'POST'
  token: string
  body?: string
}): Promise<Result<{ status: number, ok: boolean, json: unknown }, TaskFailure>> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    authorization: `Bearer ${options.token}`,
    ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
  }

  const rawSocket = options.env.PULLD_TOOL_SOCKET?.trim()
  if (rawSocket) {
    const socketRes = resolveBrokerSocketPath(rawSocket)
    if (socketRes._tag === 'Err')
      return socketRes
    const res = await httpRequestOverUnixSocket({
      socketPath: socketRes.value,
      path: options.path,
      method: options.method,
      headers,
      ...(options.body !== undefined ? { body: options.body } : {}),
    })
    if (res._tag === 'Err')
      return res
    let parsedJson: unknown = null
    try {
      parsedJson = JSON.parse(res.value.text)
    }
    catch {
      parsedJson = null
    }
    return ok({
      status: res.value.status,
      ok: res.value.status >= 200 && res.value.status < 300,
      json: parsedJson,
    })
  }

  const brokerUrlRes = resolveLoopbackBrokerUrl(options.env.PULLD_TOOL_BROKER_URL)
  if (brokerUrlRes._tag === 'Err')
    return brokerUrlRes

  const response = await Promise.resolve().then(() => options.fetchFn(`${brokerUrlRes.value}${options.path}`, {
    method: options.method,
    headers,
    ...(options.body !== undefined ? { body: options.body } : {}),
  })).then(ok, () => err<TaskFailure>({ _tag: 'Transient', message: 'Failed to reach local Pulld tool broker.' }))
  if (response._tag === 'Err')
    return response

  const parsedJson = await response.value.json().catch(() => null)
  return ok({
    status: response.value.status,
    ok: response.value.ok,
    json: parsedJson,
  })
}

function resolveRelayUrl(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv,
  profileRelayUrl?: string,
): Result<string, TaskFailure> {
  const url = (explicit ?? env.PULLD_RELAY_URL ?? profileRelayUrl ?? '').trim().replace(/\/+$/, '')
  if (!url)
    return err({ _tag: 'Configuration', message: 'Relay URL is required (--relay, PULLD_RELAY_URL, or profile relayUrl).' })
  try {
    const parsed = new URL(url)
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol))
      return err({ _tag: 'Configuration', message: `Unsupported relay protocol: ${parsed.protocol}.` })
  }
  catch {
    return err({ _tag: 'Configuration', message: `Invalid relay URL: ${url}.` })
  }
  return ok(url)
}

function toWsBase(relayUrl: string): string {
  return relayUrl
    .replace(/^https:\/\//i, 'wss://')
    .replace(/^http:\/\//i, 'ws://')
    .replace(/\/+$/, '')
}

async function readPackageVersion(): Promise<string> {
  const candidates = [
    resolve(dirname(fileURLToPath(import.meta.url)), '../package.json'),
    resolve(dirname(fileURLToPath(import.meta.url)), '../../package.json'),
  ]
  for (const candidate of candidates) {
    const raw = await readFile(candidate, 'utf8').catch(() => '')
    if (!raw)
      continue
    try {
      const parsed = JSON.parse(raw) as unknown
      if (isPlainObject(parsed) && typeof parsed.version === 'string')
        return parsed.version
    }
    catch {
      // Try next candidate package.json.
    }
  }
  return '0.0.0'
}

function formatDriversTable(statuses: readonly DaemonDriverStatus[]): string {
  const lines = [
    'AGENT      STATUS   DETAIL',
    '---------  -------  --------------------------------',
  ]
  for (const driver of statuses) {
    const status = driver.ready ? 'ready' : 'missing'
    const detail = driver.detail ?? ''
    lines.push(`${driver.kind.padEnd(9)}  ${status.padEnd(7)}  ${detail}`)
  }
  if (statuses.some(({ kind, ready, trustTiers }) => ready && kind === 'codex' && trustTiers !== undefined && !trustTiers.includes('untrusted')))
    lines.push('', 'The background service uses Codex for repairs, not for reviews, because this Codex CLI could not run without a shell.')
  return lines.join('\n')
}

function decodeWsData(data: unknown): string | null {
  if (typeof data === 'string')
    return data
  if (Buffer.isBuffer(data))
    return data.toString('utf8')
  if (data instanceof ArrayBuffer)
    return Buffer.from(data).toString('utf8')
  if (ArrayBuffer.isView(data))
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
  return null
}

function formatEventLine(event: JobEvent): string {
  switch (event.type) {
    case 'job.queued':
      return `[seq ${event.seq}] queued ${event.repo} (${event.trigger}, ${event.trustTier})`
    case 'job.claimed':
      return `[seq ${event.seq}] claimed by ${event.daemonId} (${event.backend}${event.model ? `/${event.model}` : ''})`
    case 'agent.log':
      return `[seq ${event.seq}] ${event.stream}: ${event.summary}`
    case 'job.proposal':
      return `[seq ${event.seq}] proposal round=${event.round} type=${event.proposal.type}`
    case 'job.round_ready':
      return `[seq ${event.seq}] round ${event.round} ready${event.proposalCount !== undefined ? ` (${event.proposalCount} proposals)` : ''}`
    case 'job.verify_result':
      return `[seq ${event.seq}] verify round=${event.round} passed=${event.passed}`
    case 'job.completed':
      return `[seq ${event.seq}] completed status=${event.status}${event.message ? ` (${event.message})` : ''}`
  }
}

export async function watchJobStream(options: {
  relayUrl: string
  jobId: string
  afterSeq: number
  token?: string
  json: boolean
  stdout: (chunk: string) => void
  createWebSocket?: (url: string, options?: ActionWebSocketOptions) => ActionWebSocket
}): Promise<Result<{ status: string, lastSeq: number }, TaskFailure>> {
  const createWs = options.createWebSocket ?? ((url: string, wsOptions?: ActionWebSocketOptions) => {
    const NodeWebSocket = WebSocket as unknown as new (targetUrl: string, init?: ActionWebSocketOptions) => ActionWebSocket
    return wsOptions?.headers ? new NodeWebSocket(url, wsOptions) : new NodeWebSocket(url)
  })
  const params = new URLSearchParams({
    jobId: options.jobId,
    afterSeq: String(options.afterSeq),
    cancelOnDisconnect: '0',
  })

  const wsUrl = `${toWsBase(options.relayUrl)}/ws/client?${params.toString()}`
  let lastSeq = options.afterSeq
  let finalStatus = 'unknown'

  return new Promise((resolveWatch) => {
    let settled = false
    const finish = (result: Result<{ status: string, lastSeq: number }, TaskFailure>) => {
      if (settled)
        return
      settled = true
      try {
        socket.close(1000, 'done')
      }
      catch {
        // Socket may already be closed.
      }
      resolveWatch(result)
    }

    const socket = options.token
      ? createWs(wsUrl, { headers: { authorization: `Bearer ${options.token}` } })
      : createWs(wsUrl)

    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({
        _tag: 'ClientSubscribe',
        jobId: options.jobId,
        afterSeq: lastSeq,
        cancelOnDisconnect: false,
      }))
    })

    socket.addEventListener('message', (msgEvent) => {
      const rawData = isPlainObject(msgEvent) ? msgEvent.data : (msgEvent as { data?: unknown })?.data
      const text = decodeWsData(rawData)
      if (!text)
        return
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      }
      catch {
        return
      }
      const frame = parseRelayToClientFrame(parsed)
      if (!frame)
        return
      if (frame._tag === 'RelayEvent') {
        if (frame.event.seq <= lastSeq)
          return
        lastSeq = frame.event.seq
        options.stdout(`${options.json ? JSON.stringify(frame.event) : formatEventLine(frame.event)}\n`)
        if (frame.event.type === 'job.completed') {
          finalStatus = frame.event.status
          finish(ok({ status: finalStatus, lastSeq }))
        }
      }
      else if (frame._tag === 'RelayReplayDone') {
        if (frame.lastSeq > lastSeq)
          lastSeq = frame.lastSeq
        if (frame.state === 'succeeded' || frame.state === 'failed' || frame.state === 'cancelled') {
          finalStatus = frame.state
          finish(ok({ status: finalStatus, lastSeq }))
        }
      }
      else if (frame._tag === 'RelayError') {
        finish(err({ _tag: 'Permanent', message: frame.message }))
      }
    })

    socket.addEventListener('error', () => {
      finish(err({ _tag: 'Transient', message: 'WebSocket connection to relay failed.' }))
    })

    socket.addEventListener('close', () => {
      if (!settled)
        finish(err({ _tag: 'Transient', message: 'Relay stream closed before job completed.' }))
    })
  })
}

/** Colour and width only for a person at a real terminal. A log or a pipe gets plain text. */
function terminalWindow(env: NodeJS.ProcessEnv): { color?: boolean, width?: number } {
  const { isTTY, columns } = process.stdout
  return isTTY ? { color: !env.NO_COLOR && env.TERM !== 'dumb', ...(columns ? { width: columns } : {}) } : {}
}

/** Asks one question. The end of the input, such as Ctrl+D, is a no, and Ctrl+C is no answer. */
function askAtTerminal(question: string): Promise<string | undefined> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  return new Promise<string | undefined>((resolveAnswer) => {
    terminal.once('SIGINT', () => resolveAnswer(undefined))
    terminal.once('close', () => resolveAnswer('no'))
    terminal.question(question, resolveAnswer)
  }).finally(() => terminal.close())
}

export async function runCli(args: readonly string[], deps: CliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env
  const cwd = deps.cwd ?? process.cwd()
  const stdout = deps.stdout ?? ((chunk: string) => {
    process.stdout.write(chunk)
  })
  const stderr = deps.stderr ?? ((chunk: string) => {
    process.stderr.write(chunk)
  })
  const fetchFn = deps.fetch ?? globalThis.fetch

  const emitError = (failure: TaskFailure, json: boolean): number => {
    stderr(`${json ? plainJson({ _tag: 'Err', error: failure }) : plainText(failure.message)}\n`)
    return 1
  }

  if (args.length === 0) {
    stdout(await startScreen({ exec: deps.exec ?? defaultLocalExec, cwd }))
    return 0
  }

  const ownProgram = deps.pulldBin ?? resolveDefaultPulldBin()
  const ownCommands = () => describeOwnCommands(ownProgram, env)
  const ownRelease = async (): Promise<OwnRelease> => deps.release ?? { version: await readPackageVersion(), ...(RELEASED_AT ? { releasedAt: RELEASED_AT } : {}) }
  const serviceDeps = {
    env,
    ...(deps.platform ? { platform: deps.platform } : {}),
    ...(deps.exec ? { exec: deps.exec } : {}),
    ...(deps.serviceFs ? { fs: deps.serviceFs } : {}),
    ...(deps.pulldBin ? { pulldBin: deps.pulldBin } : {}),
    ...(deps.nodeBin ? { nodeBin: deps.nodeBin } : {}),
    ...(deps.wait ? { wait: deps.wait } : {}),
  }

  if (args[0] === 'service') {
    const parsedService = parseServiceCliArgs(args.slice(1))
    if (parsedService._tag === 'Err')
      return emitError(parsedService.error, args.includes('--json'))
    if (parsedService.value.help || !parsedService.value.action) {
      stdout(SERVICE_HELP_TEXT)
      return 0
    }

    switch (parsedService.value.action) {
      case 'install': {
        const res = await installDaemonService({
          ...serviceDeps,
          ...(parsedService.value.relayUrl ? { relayUrl: parsedService.value.relayUrl } : {}),
          ...(parsedService.value.tokenFile ? { tokenFile: resolve(cwd, parsedService.value.tokenFile) } : {}),
          mode: parsedService.value.mode,
          withCatchup: parsedService.value.withCatchup,
          fromSource: parsedService.value.fromSource,
          cwd,
          ...(deps.startedFrom ? { startedFrom: deps.startedFrom } : {}),
          dryRun: parsedService.value.dryRun,
          force: parsedService.value.force,
        })
        if (res._tag === 'Err')
          return emitError(res.error, parsedService.value.json)
        if (parsedService.value.json)
          stdout(`${JSON.stringify(res.value)}\n`)
        else
          stdout(formatServiceInstallText(res.value))
        return 0
      }

      case 'uninstall': {
        const res = await uninstallDaemonService({
          ...serviceDeps,
          dryRun: parsedService.value.dryRun,
        })
        if (res._tag === 'Err')
          return emitError(res.error, parsedService.value.json)
        if (parsedService.value.json) {
          stdout(`${JSON.stringify(res.value)}\n`)
        }
        else {
          stdout(`${res.value.action === 'dry_run' ? 'Dry run for pulld service uninstall' : 'Uninstalled pulld daemon service'} (${res.value.manager})\n`)
          for (const filePath of res.value.removedFiles)
            stdout(`  ${res.value.action === 'dry_run' ? 'would remove' : 'removed'} ${filePath}\n`)
          for (const line of describeOutcome(res.value.outcome))
            stdout(`${line}\n`)
        }
        return 0
      }

      case 'status': {
        const res = await getDaemonServiceStatus({ ...serviceDeps, cwd })
        if (res._tag === 'Err')
          return emitError(res.error, parsedService.value.json)
        if (parsedService.value.json) {
          stdout(`${JSON.stringify(res.value)}\n`)
        }
        else {
          stdout(`Manager: ${res.value.manager}\nInstalled: ${res.value.installed ? 'yes' : 'no'} (${res.value.unitPath})\nActive: ${res.value.active ? 'yes' : 'no'}\nCatch-up timer: ${res.value.catchupInstalled ? 'installed' : 'not installed'}\nDetail: ${res.value.detail}\n${res.value.problem ? `\n${res.value.problem}\n` : ''}`)
        }
        return res.value.active ? 0 : 1
      }

      case 'restart': {
        const res = await restartDaemonService({
          ...serviceDeps,
          cwd,
          dryRun: parsedService.value.dryRun,
        })
        if (res._tag === 'Err')
          return emitError(res.error, parsedService.value.json)
        if (parsedService.value.json)
          stdout(`${JSON.stringify(res.value)}\n`)
        else
          stdout(`${[`${res.value.action === 'dry_run' ? 'Would run' : 'Restarted'}: ${res.value.commands.join(' && ')}`, ...describeOutcome(res.value.outcome)].join('\n')}\n`)
        if (res.value.problem)
          stderr(`${res.value.problem}\n`)
        return 0
      }

      case 'logs': {
        const res = await readDaemonServiceLogs({
          ...serviceDeps,
          ...(parsedService.value.lines !== undefined ? { lines: parsedService.value.lines } : {}),
        })
        if (res._tag === 'Err')
          return emitError(res.error, parsedService.value.json)
        if (parsedService.value.json)
          stdout(`${JSON.stringify(res.value)}\n`)
        else
          stdout(`${res.value.output}\n`)
        return 0
      }
    }
  }

  if (args[0] === 'relay') {
    const parsedRelay = parseRelayCliArgs(args.slice(1))
    if (parsedRelay._tag === 'Err')
      return emitError(parsedRelay.error, args.includes('--json'))
    if (parsedRelay.value.help || !parsedRelay.value.subcommand) {
      stdout(RELAY_HELP_TEXT)
      return 0
    }

    const res = await deploySelfHostedRelay({
      ...(parsedRelay.value.name ? { name: parsedRelay.value.name } : {}),
      ...(parsedRelay.value.owners ? { owners: parsedRelay.value.owners } : {}),
      ...(parsedRelay.value.repos ? { repos: parsedRelay.value.repos } : {}),
      ...(parsedRelay.value.dir ? { dir: parsedRelay.value.dir } : {}),
      dryRun: parsedRelay.value.dryRun,
      cwd,
      env,
      ...(deps.platform ? { platform: deps.platform } : {}),
      ...(deps.exec ? { exec: deps.exec } : {}),
      ...(deps.serviceFs ? { fs: deps.serviceFs } : {}),
      ...(deps.prompt ? { prompt: deps.prompt } : {}),
    })
    if (res._tag === 'Err')
      return emitError(res.error, parsedRelay.value.json)
    if (parsedRelay.value.json)
      stdout(`${JSON.stringify(res.value)}\n`)
    else
      stdout(formatRelayDeployTextOutput(res.value, ownCommands()))
    return 0
  }

  if (args[0] === 'monitors') {
    const parsedMonitors = parseMonitorsCliArgs(args.slice(1))
    if (parsedMonitors._tag === 'Err')
      return emitError(parsedMonitors.error, args.includes('--json'))
    if (parsedMonitors.value.help || !parsedMonitors.value.subcommand) {
      stdout(MONITORS_HELP_TEXT)
      return 0
    }

    const copyRes = await checkServiceCopy(serviceDeps)
    if (copyRes._tag === 'Err')
      return emitError(copyRes.error, parsedMonitors.value.json)
    if (copyRes.value.warning)
      stderr(`${copyRes.value.warning}\n`)
    const res = await runMonitorsCatchup({
      ...(parsedMonitors.value.repos.length > 0 ? { repos: parsedMonitors.value.repos } : {}),
      ...(parsedMonitors.value.workflow ? { workflow: parsedMonitors.value.workflow } : {}),
      ...(parsedMonitors.value.intervalHours !== undefined ? { intervalHours: parsedMonitors.value.intervalHours } : {}),
      force: parsedMonitors.value.force,
      dryRun: parsedMonitors.value.dryRun,
      env,
      ...(deps.exec ? { exec: deps.exec } : {}),
      ...(deps.serviceFs ? { fs: deps.serviceFs } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    })
    if (res._tag === 'Err')
      return emitError(res.error, parsedMonitors.value.json)
    if (parsedMonitors.value.json)
      stdout(`${JSON.stringify(res.value)}\n`)
    else
      stdout(formatMonitorsCatchupTextOutput(res.value))
    return res.value.ok ? 0 : 1
  }

  if (args[0] === 'onboard') {
    const parsedOnboard = parseOnboardCliArgs(args.slice(1))
    if (parsedOnboard._tag === 'Err')
      return emitError(parsedOnboard.error, args.includes('--json'))
    if (parsedOnboard.value.help) {
      stdout(ONBOARD_HELP_TEXT)
      return 0
    }
    const repo = parsedOnboard.value.repo?.trim()
    if (!repo)
      return emitError({ _tag: 'Configuration', message: 'onboard requires a <owner/repo> argument.' }, parsedOnboard.value.json)

    const relayUrl = parsedOnboard.value.relayUrl ?? env.PULLD_RELAY_URL ?? (parsedOnboard.value.reviewOnly ? DEFAULT_PUBLIC_RELAY_URL : undefined)
    if (!relayUrl)
      return emitError({ _tag: 'Configuration', message: '--relay-url is required (or set PULLD_RELAY_URL).' }, parsedOnboard.value.json)

    const canAsk = !parsedOnboard.value.json && (deps.isTerminal ?? (process.stdin.isTTY === true && process.stdout.isTTY === true))
      && !readReviewMachine(env, 'none', deps.platform ?? process.platform).ci
    let stopped = false
    const confirm = async (screen: string, questions: readonly SetupQuestion[]) => {
      stdout(`${screen}\n`)
      const answers: boolean[] = []
      for (const { question, careful } of questions) {
        const answer = await (deps.ask ?? askAtTerminal)(`${question} ${careful === 'yes' ? '[Y/n]' : '[y/N]'} `)
        if (answer === undefined) {
          stopped = true
          stdout('\n')
          return undefined
        }
        answers.push(/^y(?:es)?$/i.test(answer.trim() || careful))
      }
      stdout('\n')
      return answers
    }
    const readHabits = async () => {
      stdout(`Reading the last merges of ${repo}. This can take 20 seconds.`)
      const dots = setInterval(stdout, 1000, '.')
      const exec = deps.exec ?? defaultLocalExec
      const habits = await readMergeHabits({ repo, cwd, exec, readRules: branch => fetchRequiredContextsViaGh(exec, cwd, repo, branch) }).finally(() => clearInterval(dots))
      stdout('\n\n')
      return habits
    }

    const outcome = await runOnboardRepo({
      repo,
      relayUrl,
      env,
      reviewOnly: parsedOnboard.value.reviewOnly,
      ...(parsedOnboard.value.publicKey !== undefined ? { publicKey: parsedOnboard.value.publicKey } : {}),
      ...(parsedOnboard.value.appId !== undefined ? { appId: parsedOnboard.value.appId } : {}),
      ...(parsedOnboard.value.botHandle !== undefined ? { botHandle: parsedOnboard.value.botHandle } : {}),
      ...(parsedOnboard.value.appPrivateKeyFile !== undefined ? { appPrivateKeyFile: parsedOnboard.value.appPrivateKeyFile } : {}),
      ...(parsedOnboard.value.githubTokenFile !== undefined ? { githubTokenFile: parsedOnboard.value.githubTokenFile } : {}),
      ...(parsedOnboard.value.aiPolicyUrl !== undefined ? { aiPolicyUrl: parsedOnboard.value.aiPolicyUrl } : {}),
      ...(parsedOnboard.value.preset !== undefined ? { preset: parsedOnboard.value.preset } : {}),
      ...(parsedOnboard.value.monitors !== undefined ? { monitors: parsedOnboard.value.monitors } : {}),
      prConformance: parsedOnboard.value.prConformance,
      forkCommands: parsedOnboard.value.forkCommands,
      markSensitive: parsedOnboard.value.markSensitive,
      ...(canAsk ? { confirm, readHabits } : {}),
      varsOnly: parsedOnboard.value.varsOnly,
      ...(parsedOnboard.value.dir !== undefined ? { dir: parsedOnboard.value.dir } : {}),
      force: parsedOnboard.value.force,
      dryRun: parsedOnboard.value.dryRun,
      cwd,
      ...(deps.exec ? { exec: deps.exec } : {}),
      ...(deps.readFile ? { readFile: deps.readFile } : {}),
    })
    if (outcome._tag === 'Err') {
      const code = emitError(outcome.error, parsedOnboard.value.json)
      return stopped ? stopExitCode('SIGINT') : code
    }

    if (parsedOnboard.value.json) {
      stdout(`${plainJson(outcome.value)}\n`)
    }
    else {
      stdout(formatOnboardTextOutput(outcome.value, {
        varsOnly: parsedOnboard.value.varsOnly,
        ...(parsedOnboard.value.dir !== undefined ? { dir: resolve(cwd, parsedOnboard.value.dir) } : {}),
      }))
    }
    return 0
  }

  if (args[0] === 'eval') {
    const parsedEval = parseEvalCliArgs(args.slice(1))
    if (parsedEval._tag === 'Err')
      return emitError(parsedEval.error, args.includes('--json'))
    if (parsedEval.value.help || !parsedEval.value.subcommand) {
      stdout(EVAL_HELP_TEXT)
      return 0
    }

    if (parsedEval.value.subcommand === 'collect') {
      const repo = parsedEval.value.repo?.trim() || env.GITHUB_REPOSITORY?.trim() || ''
      if (!repo)
        return emitError({ _tag: 'Configuration', message: 'eval collect requires --repo owner/name (or GITHUB_REPOSITORY).' }, parsedEval.value.json)
      const token = env.PULLD_GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || undefined
      const githubApiUrl = env.GITHUB_API_URL?.trim() || undefined
      const collected = await collectEvalFixturesFromGitHub({
        repo,
        ...(parsedEval.value.limit !== undefined ? { limit: parsedEval.value.limit } : {}),
        ...(parsedEval.value.cleanSample !== undefined ? { cleanSample: parsedEval.value.cleanSample } : {}),
        ...(parsedEval.value.outFile !== undefined ? { outFile: resolve(cwd, parsedEval.value.outFile) } : {}),
        ...(token ? { token } : {}),
        ...(githubApiUrl ? { githubApiUrl } : {}),
        fetch: fetchFn,
      })
      if (collected._tag === 'Err')
        return emitError(collected.error, parsedEval.value.json)

      if (parsedEval.value.json) {
        stdout(`${JSON.stringify(collected.value)}\n`)
      }
      else {
        const c = collected.value.counts
        stdout(`Collected ${collected.value.fixtures.length} eval fixture(s) from ${collected.value.totalScanned} merged PR(s) (reverted: ${c.reverted}, fix_forward: ${c.fix_forward}, clean: ${c.clean}) -> ${collected.value.outFile}\n`)
      }
      return 0
    }

    const filePath = parsedEval.value.file
      ? resolve(cwd, parsedEval.value.file)
      : parsedEval.value.repo
        ? defaultEvalFixturePath(parsedEval.value.repo)
        : ''
    if (!filePath)
      return emitError({ _tag: 'Configuration', message: 'eval run requires --file <fixtures.jsonl> (or --repo owner/name).' }, parsedEval.value.json)

    const loadedFixtures = await loadEvalFixturesFromFile(filePath)
    if (loadedFixtures._tag === 'Err')
      return emitError(loadedFixtures.error, parsedEval.value.json)

    const baseConfigRes = await loadRepoPulldConfig(cwd)
    if (baseConfigRes._tag === 'Err')
      return emitError(baseConfigRes.error, parsedEval.value.json)

    let config = baseConfigRes.value
    if (parsedEval.value.preset) {
      const policyRes = resolveReviewPolicy({ preset: parsedEval.value.preset })
      if (policyRes._tag === 'Err')
        return emitError(policyRes.error, parsedEval.value.json)
      config = { ...config, policy: policyRes.value }
    }

    const { baselineRecall, baselineNoise, baselinePrecision } = parsedEval.value
    const baseline = {
      ...(baselineRecall !== undefined ? { incidentRecall: baselineRecall } : {}),
      ...(baselineNoise !== undefined ? { cleanNoiseRate: baselineNoise } : {}),
      ...(baselinePrecision !== undefined ? { zeroHumanPrecision: baselinePrecision } : {}),
    }

    const summary = await runEvalReplay({
      fixtures: loadedFixtures.value,
      config,
      ...(Object.keys(baseline).length ? { baseline } : {}),
    })

    if (parsedEval.value.json) {
      stdout(`${JSON.stringify(summary)}\n`)
    }
    else {
      const recall = summary.incidentRecall !== null ? `${Math.round(summary.incidentRecall * 100)}%` : 'n/a'
      const noise = summary.cleanNoiseRate !== null ? `${Math.round(summary.cleanNoiseRate * 100)}%` : 'n/a'
      const precision = summary.zeroHumanPrecision !== null ? `${Math.round(summary.zeroHumanPrecision * 100)}%` : 'n/a'
      stdout(`${[
        `Policy replay (${summary.totalCases} cases, preset=${config.policy.name}). No agent reviewed these changes.`,
        `Incidents held for review: ${recall} (${summary.bugsCaught}/${summary.bugCases})`,
        `Clean cases held for review: ${noise} (${summary.cleanFlagged}/${summary.cleanCases})`,
        `Clean share of allowed cases: ${precision}`,
      ].join('\n')}\n`)
      if (summary.baselineDiff) {
        const missing = {
          incidentRecall: 'Cannot check recall. Add at least one incident, revert or follow-up fix.',
          cleanNoiseRate: 'Cannot check noise. Add at least one clean case.',
          zeroHumanPrecision: 'Cannot check precision. The policy must allow at least one case.',
        }
        for (const metric of summary.baselineDiff.insufficient)
          stdout(`  ${missing[metric]}\n`)
        for (const reason of summary.baselineDiff.reasons)
          stdout(`  REGRESSION: ${reason}\n`)
      }
    }
    return summary.baselineDiff?.regressed || summary.baselineDiff?.insufficient.length ? 1 : 0
  }

  if (args[0] === 'digest') {
    const parsedDigest = parseDigestCliArgs(args.slice(1))
    if (parsedDigest._tag === 'Err')
      return emitError(parsedDigest.error, args.includes('--json'))
    if (parsedDigest.value.help) {
      stdout(DIGEST_HELP_TEXT)
      return 0
    }

    const digestRepo = parsedDigest.value.digestRepo?.trim() || env.GITHUB_REPOSITORY?.trim() || undefined
    const rawRepos = parsedDigest.value.repos ?? env.PULLD_FLEET_REPOS
    const repos = parseFleetReposList(rawRepos)
    const effectiveRepos = repos.length > 0 ? repos : (digestRepo ? [digestRepo] : [])

    const rawAppId = env.PULLD_APP_ID?.trim()
    let appId: number | undefined
    if (rawAppId) {
      const numericAppId = Number(rawAppId)
      if (!githubId(numericAppId))
        return emitError({ _tag: 'Configuration', message: 'PULLD_APP_ID must be a positive integer.' }, parsedDigest.value.json)
      appId = numericAppId
    }
    const appPrivateKey = env.PULLD_APP_PRIVATE_KEY?.trim() || undefined
    const token = env.PULLD_GITHUB_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || undefined
    const githubApiUrl = env.GITHUB_API_URL?.trim() || undefined

    const outcome = await runFleetDigest({
      repos: effectiveRepos,
      ...(digestRepo ? { digestRepo } : {}),
      dryRun: parsedDigest.value.dryRun,
      ...(parsedDigest.value.collectOutcomes ? { collectOutcomes: true } : {}),
      ...(parsedDigest.value.outcomeWindowDays !== undefined ? { outcomeWindowDays: parsedDigest.value.outcomeWindowDays } : {}),
      ...(parsedDigest.value.outcomeMaxPages !== undefined ? { outcomeMaxPages: parsedDigest.value.outcomeMaxPages } : {}),
      ...(parsedDigest.value.inheritOrgPolicy ? { inheritOrgPolicy: true } : {}),
      ...(parsedDigest.value.includeCodeowners ? { includeCodeowners: true } : {}),
      ...(parsedDigest.value.ownerFilter !== undefined ? { ownerFilter: parsedDigest.value.ownerFilter } : {}),
      ...(token ? { token } : {}),
      ...(appId !== undefined ? { appId } : {}),
      ...(appPrivateKey ? { appPrivateKey } : {}),
      ...(githubApiUrl ? { githubApiUrl } : {}),
      fetch: fetchFn,
    })
    if (outcome._tag === 'Err')
      return emitError(outcome.error, parsedDigest.value.json)

    if (parsedDigest.value.json) {
      stdout(`${JSON.stringify(outcome.value)}\n`)
    }
    else if (outcome.value.action === 'dry_run') {
      stdout(`${outcome.value.body}\n`)
    }
    else {
      const ref = outcome.value.issueNumber !== undefined ? `#${outcome.value.issueNumber}` : 'issue'
      stdout(`Fleet digest ${outcome.value.action} (${ref}): ${outcome.value.needsYouPrs.length} PR(s) need attention, ${outcome.value.trackingIssues.length} tracking issue(s).\n`)
    }
    return 0
  }

  if (args[0] === 'retry') {
    const parsedRetry = parseRetryCliArgs(args.slice(1))
    if (parsedRetry._tag === 'Err')
      return emitError(parsedRetry.error, args.includes('--json'))
    const { help, json, dryRun, botName, socketPath: askedSocket } = parsedRetry.value
    if (help) {
      stdout(RETRY_HELP_TEXT)
      return 0
    }
    const socketPath = askedSocket ? resolve(cwd, askedSocket) : resolveDefaultControlSocketPath(env)
    const daemon = await requestControl({ path: socketPath, command: 'status', args: {}, timeoutMs: 5000 })
    if (daemon === null)
      return emitError({ _tag: 'Transient', message: `No local Pulld daemon is running at ${socketPath}. Run this on the machine that reviews.` }, json)
    if (daemon._tag === 'Err')
      return emitError(daemon.error, json)

    const exec = deps.exec ?? defaultServiceExec
    const login = env.PULLD_GITHUB_TOKEN?.trim() || env.GITHUB_TOKEN?.trim()
      || await Promise.resolve().then(() => exec('gh', ['auth', 'token'])).then(answer => answer.exitCode === 0 ? answer.stdout.trim() : '').catch(() => '')
    if (!login)
      return emitError({ _tag: 'Authorization', message: 'This command needs the GitHub CLI, signed in. Run: gh auth login' }, json)
    const githubApiUrl = env.GITHUB_API_URL?.trim() || undefined
    const outcome = await runReviewRetries({
      repos: parsedRetry.value.repos ?? env.PULLD_FLEET_REPOS,
      daemon: daemon.value as unknown as DaemonControlStatus,
      exec,
      dryRun,
      token: login,
      ...(botName ? { actorLogin: botName } : {}),
      ...(githubApiUrl ? { githubApiUrl } : {}),
      fetch: fetchFn,
    })
    if (outcome._tag === 'Err')
      return emitError(outcome.error, json)
    stdout(json ? `${JSON.stringify(outcome.value)}\n` : formatReviewRetries(outcome.value))
    return outcome.value.ok ? 0 : 1
  }

  const watchRepos = args[0] === 'watch' ? parseWatchArguments(args.slice(1)) : undefined
  if (watchRepos?._tag === 'Err')
    return emitError(watchRepos.error, args.includes('--json'))
  if (watchRepos) {
    const command = watchRepos.value
    const options: WatchCommandOptions = {
      ...command,
      env,
      cwd,
      stdout,
      ...(deps.platform ? { platform: deps.platform } : {}),
      ...(deps.probeSandbox ? { probeSandbox: deps.probeSandbox } : {}),
      ...(deps.drivers ? { drivers: deps.drivers } : {}),
      ...(deps.exec ? { exec: deps.exec } : {}),
      ...(deps.signal ? { signal: deps.signal } : {}),
    }
    if (command.action === 'run') {
      const watched = await runWatchCommand(options)
      return watched._tag === 'Err' ? emitError(watched.error, command.json) : 0
    }
    const changed = command.action === 'install'
      ? await installWatch({ ...options, dryRun: command.dryRun, ...(deps.watchService ? { service: deps.watchService } : {}) })
      : await uninstallWatch(options)
    if (changed._tag === 'Err')
      return emitError(changed.error, command.json)
    stdout(command.json ? `${JSON.stringify({ message: changed.value })}\n` : changed.value)
    return 0
  }

  const parsed = parseCliArguments(args)
  if (parsed._tag === 'Err')
    return emitError(parsed.error, args.includes('--json'))

  const command = parsed.value

  switch (command._tag) {
    case 'Help':
      stdout(CLI_HELP_TEXT)
      return 0

    case 'Version': {
      const release = await ownRelease()
      stdout(command.json ? `${JSON.stringify(release)}\n` : `pulld ${release.version}\n`)
      return 0
    }

    case 'Auth': {
      const profilePath = env.PULLD_PROFILE ?? resolveDefaultProfilePath(env)
      const agyExplicitlyConfigured = await isAgyExplicitlyConfiguredInProfile(profilePath)
      const drivers = deps.drivers ?? createDefaultDrivers({ env })
      const rawStatuses = await probeAllDrivers(drivers)
      const statuses = filterVisibleDriverStatuses(rawStatuses, { agyExplicitlyConfigured })
      if (command.json)
        stdout(`${JSON.stringify({ drivers: statuses })}\n`)
      else
        stdout(`${formatDriversTable(statuses)}\n`)
      return statuses.some(d => d.ready) ? 0 : 1
    }

    case 'Doctor': {
      const report = await runDoctor({
        ...(command.relayUrl ? { relayUrl: command.relayUrl } : {}),
        env,
        ...(deps.nodeVersion ? { nodeVersion: deps.nodeVersion } : {}),
        ...(deps.platform ? { platform: deps.platform } : {}),
        ...(deps.drivers ? { drivers: deps.drivers } : {}),
        ...(deps.checkSandbox ? { checkSandbox: deps.checkSandbox } : {}),
        ...(deps.serviceFs ? { fs: deps.serviceFs } : {}),
        ...(deps.pulldBin ? { program: deps.pulldBin } : {}),
        ...(deps.startedFrom ? { startedFrom: deps.startedFrom } : {}),
        release: await ownRelease(),
        cwd,
        ...(command.json ? {} : { onProgress: line => stderr(`${line}\n`) }),
        fetch: fetchFn,
      })
      if (command.json)
        stdout(`${JSON.stringify(report)}\n`)
      else
        stdout(formatDoctorReport(report))
      return report.ok ? 0 : 1
    }

    case 'Review': {
      const progress = command.json ? undefined : createProgressPrinter(stderr, { isTerminal: !deps.stderr && process.stderr.isTTY, columns: process.stderr.columns })
      const { result: reviewRes, stoppedBy } = await runUntilStopped(signal => runLocalReview({
        signal,
        onNotice: line => stderr(`${line}\n`),
        ...(progress ? { onProgress: progress.print } : {}),
        ...(command.target ? { target: command.target } : {}),
        ...(command.baseRef ? { baseRef: command.baseRef } : {}),
        ...(command.prNumber !== undefined ? { prNumber: command.prNumber } : {}),
        post: command.post,
        ...(command.follow ? { followProblems: true } : {}),
        ...(deps.platform ? { platform: deps.platform } : {}),
        ...(deps.probeSandbox ? { probeSandbox: deps.probeSandbox } : {}),
        ...(command.preset ? { preset: command.preset } : {}),
        ...(command.driver ? { driver: command.driver } : {}),
        ...(command.model ? { model: command.model } : {}),
        ...(command.unsafeNoSandbox ? { unsafeNoSandbox: true } : {}),
        cwd,
        env,
        ...(deps.drivers ? { drivers: deps.drivers } : {}),
        ...(deps.exec ? { exec: deps.exec } : {}),
      }), () => {
        progress?.clear()
        stderr('Stopping the review.\n')
      })
      progress?.clear()
      if (reviewRes._tag === 'Err' && stoppedBy) {
        stderr('Stopped.\n')
        return stopExitCode(stoppedBy)
      }
      if (reviewRes._tag === 'Err')
        return emitError(reviewRes.error, command.json)
      if (reviewRes.value.licenseWarning)
        stderr(`${reviewRes.value.licenseWarning}\n`)
      for (const warning of reviewRes.value.warnings ?? [])
        stderr(`${plainText(warning)}\n`)

      const nextStep = reviewRes.value.status === 'no_changes' && reviewRes.value.prNumber === undefined && command.baseRef !== 'HEAD~1'
        ? await findNextStep({ exec: deps.exec ?? defaultLocalExec, cwd })
        : undefined
      const { reading: _reading, ...result } = reviewRes.value
      if (command.json)
        stdout(`${plainJson({ ...result, ...(nextStep ? { nextStep } : {}) })}\n`)
      else if (nextStep)
        // The next step names the new files itself, so the result does not.
        stdout(`${formatLocalReviewTerminalOutput(result)}\n${formatNextStep(nextStep)}\n`)
      else
        stdout(formatLocalReviewTerminalOutput(reviewRes.value, terminalWindow(env)))
      if (reviewRes.value.postError)
        stderr(`The review was not posted. ${plainText(reviewRes.value.postError)}\n`)
      // The result can already say how to update. One line about it is enough.
      const isWatched = !command.json && (deps.isTerminal ?? process.stdout.isTTY === true) && !readReviewMachine(env, 'none', deps.platform ?? process.platform).ci
      const hint = isWatched && !stoppedBy && !reviewRes.value.updateHint
        ? explainInstalledCopy(await ownRelease(), describePlace(ownProgram, env, deps.startedFrom), env, (deps.now ?? Date.now)())
        : undefined
      if (hint)
        stderr(`${hint}\n`)
      // A review that finished before the stop still prints. The exit code still says that it was stopped.
      if (stoppedBy)
        return stopExitCode(stoppedBy)
      if (reviewRes.value.postError || reviewRes.value.keepsBlocker)
        return 1
      return reviewRes.value.verdict === 'blocked' || reviewRes.value.verdict === 'dismiss' || reviewRes.value.partial ? 1 : 0
    }

    case 'AppCreate': {
      const relayUrl = command.relayUrl ?? env.PULLD_RELAY_URL
      if (!relayUrl)
        return emitError({ _tag: 'Configuration', message: 'Missing relay URL for "npx pulldemon app create". Pass --relay <url> or set PULLD_RELAY_URL.' }, command.json)

      const appRes = await runGitHubAppCreate({
        relayUrl,
        ...(command.org ? { org: command.org } : {}),
        ...(command.name ? { name: command.name } : {}),
        allowPatches: command.allowPatches,
        ...(command.port !== undefined ? { port: command.port } : {}),
        noOpen: command.noOpen,
        skipRelayCheck: command.skipRelayCheck,
        ...(command.wranglerDir ? { wranglerDir: command.wranglerDir } : {}),
        env,
        cwd,
        fetch: fetchFn,
        ...(deps.exec ? { exec: deps.exec } : {}),
        ...(deps.openUrl ? { openUrl: deps.openUrl } : {}),
        ...(deps.onAppCreateReady ? { onReady: deps.onAppCreateReady } : {}),
        onLog: (line) => {
          if (!command.json)
            stdout(`${line}\n`)
        },
      })
      if (appRes._tag === 'Err')
        return emitError(appRes.error, command.json)

      if (command.json)
        stdout(`${JSON.stringify(appRes.value)}\n`)
      else
        stdout(formatAppCreateTextOutput(appRes.value))
      return 0
    }

    case 'Login': {
      const loginRes = await runPulldLogin({
        ...(command.relayUrl ? { relayUrl: command.relayUrl } : {}),
        ...(command.pool ? { pool: command.pool } : {}),
        noOpen: command.noOpen,
        ...(command.timeoutSec !== undefined ? { timeoutSec: command.timeoutSec } : {}),
        env,
        ...(deps.openUrl ? { openUrl: deps.openUrl } : {}),
        ...(deps.onLoginReady ? { onReady: deps.onLoginReady } : {}),
        onLog: (line) => {
          if (!command.json)
            stdout(`${line}\n`)
        },
      })
      if (loginRes._tag === 'Err')
        return emitError(loginRes.error, command.json)

      if (command.json)
        stdout(`${JSON.stringify(loginRes.value)}\n`)
      else
        stdout(formatPulldLoginTextOutput(loginRes.value))
      return 0
    }

    case 'Ui': {
      const backend = createControlSocketUiBackend({
        env,
        ...(deps.pulldBin ? { program: deps.pulldBin } : {}),
        ...(command.socketPath ? { socketPath: command.socketPath } : {}),
      })
      const envAllowedOrigins = env.PULLD_UI_ALLOWED_ORIGIN?.trim()
      const allowedOrigins = [
        ...(envAllowedOrigins ? [envAllowedOrigins] : []),
        ...(command.allowedOrigins ?? []),
      ]
      const configuredToken = env.PULLD_UI_TOKEN?.trim()
      const uiRes = await startLocalUiServer({
        port: command.port ?? DEFAULT_LOCAL_UI_PORT,
        ...(allowedOrigins.length > 0 ? { allowedOrigins } : {}),
        ...(configuredToken ? { token: configuredToken } : {}),
        getStatus: backend.getStatus,
        pause: backend.pause,
        resume: backend.resume,
        reports: createReportsBackend({
          exec: deps.exec ?? defaultLocalExec,
          cwd,
          ...(command.repository ? { repository: command.repository } : {}),
          ...(command.botName ? { botName: command.botName } : {}),
        }),
      })
      if (uiRes._tag === 'Err')
        return emitError(uiRes.error, command.json)

      const handle = uiRes.value
      if (command.json) {
        stdout(`${JSON.stringify(
          handle.tokenSource === 'configured'
            ? { origin: handle.origin, port: handle.port, allowedOrigins: handle.allowedOrigins, tokenConfigured: true }
            : { url: handle.url, origin: handle.origin, port: handle.port, ...(handle.allowedOrigins.length > 0 ? { allowedOrigins: handle.allowedOrigins } : {}) },
        )}\n`)
      }
      else if (handle.tokenSource === 'configured') {
        stdout(`Pulld local UI listening on ${handle.origin} (using PULLD_UI_TOKEN from environment; token not logged)\n`)
        if (handle.allowedOrigins.length > 0)
          stdout(`Allowed proxy origins: ${handle.allowedOrigins.join(', ')}\n`)
      }
      else {
        stdout(`Pulld local UI listening on ${handle.url}\n`)
        if (handle.allowedOrigins.length > 0)
          stdout(`Allowed proxy origins: ${handle.allowedOrigins.join(', ')}\n`)
      }

      if (!command.noOpen) {
        const openFn = deps.openUrl ?? ((targetUrl: string) => {
          const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32' : 'xdg-open'
          const openArgs = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', targetUrl] : [targetUrl]
          try {
            const child = spawn(cmd, openArgs, { detached: true, stdio: 'ignore' })
            child.on('error', () => {
              // Best-effort browser launch; the URL is already printed to stdout.
            })
            child.unref()
          }
          catch {
            // Best-effort browser launch; the URL is already printed to stdout.
          }
        })
        openFn(handle.tokenSource === 'configured' ? handle.origin : handle.url)
      }

      if (deps.onUiReady) {
        await deps.onUiReady(handle)
        await handle.close()
        return 0
      }

      await new Promise<void>((resolveStop) => {
        const shutdown = (): void => {
          process.off('SIGINT', shutdown)
          process.off('SIGTERM', shutdown)
          void handle.close().finally(resolveStop)
        }
        process.on('SIGINT', shutdown)
        process.on('SIGTERM', shutdown)
      })
      return 0
    }

    case 'Init': {
      const profilePath = resolve(cwd, command.profilePath ?? resolveDefaultProfilePath(env))
      const agyExplicitlyConfigured = await isAgyExplicitlyConfiguredInProfile(profilePath)
      // The profile also drives the background service, which cannot use a login yet.
      const planLogin: AccessDecision = { _tag: 'Refused', reason: 'In its default sandbox, the background service cannot use a login. It needs an API key or a local model.' }
      const drivers = deps.drivers ?? createLocalReviewDrivers({ env, sandboxed: true, access: { ...ownEditsAccess(env, deps.platform), planLogin, chatGptLogin: planLogin } })
      const rawStatuses = await probeAllDrivers(drivers)
      const statuses = filterVisibleDriverStatuses(rawStatuses, { agyExplicitlyConfigured })
      const homeDir = env.HOME?.trim() || homedir()
      const discoveredSkills = await discoverLocalSkills(homeDir)
      const includedSkills = command.includeSkills
        ? discoveredSkills.craftSuggestions.map(skill => skill.dirPath)
        : []

      let validatedRelayUrl: string | undefined
      if (command.relayUrl) {
        const relayRes = validateProfileRelayUrl(command.relayUrl)
        if (relayRes._tag === 'Err')
          return emitError(relayRes.error, command.json)
        validatedRelayUrl = relayRes.value
      }

      const written: string[] = []
      const skipped: string[] = []

      if (command.force || !existsSync(profilePath)) {
        await mkdir(dirname(profilePath), { recursive: true })
        const profileYaml = buildGuidedProfileYaml({
          mode: command.mode,
          ...(validatedRelayUrl ? { relayUrl: validatedRelayUrl } : {}),
          statuses,
          includeSkills: includedSkills,
        })
        await writeFile(profilePath, profileYaml, 'utf8')
        written.push(profilePath)
      }
      else {
        skipped.push(profilePath)
      }

      if (command.withWorkflow) {
        const workflowPath = resolve(cwd, command.workflowPath ?? join('.github', 'workflows', 'pulld.yml'))
        if (command.force || !existsSync(workflowPath)) {
          await mkdir(dirname(workflowPath), { recursive: true })
          await writeFile(workflowPath, buildWorkflowTemplate(), 'utf8')
          written.push(workflowPath)
        }
        else {
          skipped.push(workflowPath)
        }
      }

      if (command.json) {
        stdout(`${JSON.stringify({
          drivers: statuses,
          mode: command.mode,
          written,
          skipped,
          discoveredSkills: {
            craftSuggestions: discoveredSkills.craftSuggestions,
            excludedHostOnly: discoveredSkills.excludedHostOnly,
          },
          includedSkills,
        })}\n`)
      }
      else {
        stdout(`${formatDriversTable(statuses)}\n\n`)
        for (const p of written)
          stdout(`Created ${p}\n`)
        for (const p of skipped)
          stdout(`Exists (use --force to overwrite): ${p}\n`)
        if (discoveredSkills.craftSuggestions.length > 0) {
          stdout(`\nDiscovered ${discoveredSkills.craftSuggestions.length} local craft skill(s)`)
          if (discoveredSkills.excludedHostOnly.length > 0)
            stdout(` (excluded ${discoveredSkills.excludedHostOnly.length} host-only skill(s))`)
          stdout(':\n')
          for (const skill of discoveredSkills.craftSuggestions)
            stdout(`  - ${skill.name}: ${skill.dirPath}\n`)
          if (!command.includeSkills)
            stdout('Skills default to off (skills: []). Re-run with --include-skills --force to opt in.\n')
        }
        stdout(`\nNext step (optional): preview the background service.\n${ownCommands().installService(' --dry-run').map(line => `  ${line}\n`).join('')}`)
      }
      return 0
    }

    case 'Start': {
      const copyRes = await checkServiceCopy(serviceDeps)
      if (copyRes._tag === 'Err') {
        const code = emitError(copyRes.error, command.json)
        // The service manager starts it again at once, and each start adds this text to the log.
        await (deps.wait ?? wait)(REFUSED_START_WAIT_MS)
        return code
      }
      if (copyRes.value.warning)
        stderr(`${copyRes.value.warning}\n`)
      const profilePath = command.profilePath ?? env.PULLD_PROFILE ?? resolveDefaultProfilePath(env)
      const profileRes = await loadDaemonProfile(profilePath)
      if (profileRes._tag === 'Err')
        return emitError(profileRes.error, command.json)

      const relayRes = resolveRelayUrl(command.relayUrl, env, profileRes.value.relayUrl)
      if (relayRes._tag === 'Err')
        return emitError(relayRes.error, command.json)

      const token = (command.token ?? env.PULLD_DAEMON_TOKEN ?? env.PULLD_BRIDGE_SECRET ?? '').trim()
      if (!token)
        return emitError({ _tag: 'Configuration', message: 'Daemon token is required (--token or PULLD_DAEMON_TOKEN).' }, command.json)

      const profile = command.concurrency !== undefined
        ? { ...profileRes.value, concurrency: command.concurrency }
        : profileRes.value

      const daemonId = command.daemonId ?? env.PULLD_DAEMON_ID
      const pool = command.pool ?? env.PULLD_POOL ?? profile.pool

      let drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS
      if (command.drainTimeoutSec !== undefined) {
        drainTimeoutMs = command.drainTimeoutSec * 1000
      }
      else if (env.PULLD_DRAIN_TIMEOUT_SECONDS?.trim()) {
        const parsedEnvDrain = Number(env.PULLD_DRAIN_TIMEOUT_SECONDS.trim())
        if (!Number.isSafeInteger(parsedEnvDrain) || parsedEnvDrain < 0 || parsedEnvDrain > 86_400)
          return emitError({ _tag: 'Configuration', message: 'PULLD_DRAIN_TIMEOUT_SECONDS must be an integer between 0 and 86400.' }, command.json)
        drainTimeoutMs = parsedEnvDrain * 1000
      }

      const rawEnvSandbox = env.PULLD_SANDBOX?.trim().toLowerCase()
      if (rawEnvSandbox && rawEnvSandbox !== 'auto' && !VALID_SANDBOX_BACKENDS.has(rawEnvSandbox as SandboxBackend)) {
        return emitError({
          _tag: 'Configuration',
          message: `Unknown PULLD_SANDBOX value "${rawEnvSandbox}". Set auto, bwrap, seatbelt, docker, or none.`,
        }, command.json)
      }
      const requestedSandbox: SandboxBackend | 'auto' = command.sandbox ?? (rawEnvSandbox as SandboxBackend | 'auto' | undefined) ?? 'auto'
      const rawUnsafeNoSandbox = env.PULLD_UNSAFE_NO_SANDBOX?.trim().toLowerCase()
      const unsafeNoSandbox = command.unsafeNoSandbox || rawUnsafeNoSandbox === '1' || rawUnsafeNoSandbox === 'true'
      const rawOuterSandbox = env.PULLD_OUTER_SANDBOX?.trim().toLowerCase()
      const outerSandbox = rawOuterSandbox === '1' || rawOuterSandbox === 'true'
      const dockerImage = command.dockerImage ?? env.PULLD_SANDBOX_DOCKER_IMAGE?.trim()
      const requiredBinaries = (
        profile.defaultAgent !== 'auto'
          ? [profile.defaultAgent]
          : profile.driverOrder
      ).filter(kind => kind !== 'http')

      const detectSandbox = (requested: SandboxBackend | 'auto') => detectSandboxBackend({
        requested,
        ...(deps.platform ? { platform: deps.platform } : {}),
        ...(deps.probeSandbox ? { probeExec: deps.probeSandbox } : {}),
        unsafeNoSandbox,
        outerSandbox,
        ...(dockerImage ? { dockerImage } : {}),
        ...(requiredBinaries.length > 0 ? { requiredBinaries } : {}),
      })
      const requestedRes = detectSandbox(requestedSandbox)
      const system = deps.platform ?? process.platform
      // Doctor runs in a terminal, and a service can fail for another reason, so find out right here.
      const problem = requestedRes._tag === 'Err' && system === 'linux' && ['auto', 'bwrap'].includes(requestedSandbox)
        ? (deps.explainSandbox ?? explainMissingSandbox)(system, env.PATH)
        : undefined
      // Our service file names Bubblewrap. Only in a container can the setting of its owner take that back.
      const sandboxRes = problem?.inContainer && outerSandbox ? detectSandbox('auto') : requestedRes
      if (sandboxRes._tag === 'Err') {
        const oldFile = await explainOldServiceFile(serviceDeps)
        const cause = oldFile ?? (problem && explainSandboxToDaemon(problem, await findReinstallCommand(serviceDeps)))
        return emitError(cause ? { _tag: 'Configuration', message: `The daemon did not start. ${cause}` } : sandboxRes.error, command.json)
      }

      const sandboxBackend = sandboxRes.value
      const drivers = createDefaultDrivers({
        env,
        profile,
        sandboxed: sandboxBackend !== 'none',
        ...(sandboxBackend === 'docker' && dockerImage ? { dockerImage } : {}),
      })
      const bwrapAvailable = sandboxBackend === 'bwrap'
      const sandboxLabel = sandboxBackend === 'none'
        ? (outerSandbox ? 'delegated (outer sandbox)' : 'DISABLED (--unsafe-no-sandbox)')
        : sandboxBackend
      stdout(`[pulld] Per-job sandbox isolation: ${sandboxLabel}\n`)
      const holder = sandboxBackend === 'none' && outerSandbox && (deps.platform ?? process.platform) === 'linux' ? findSecretHolder(token) : undefined
      if (holder)
        stdout(`[pulld] Warning: ${holder} in your outer sandbox also holds the daemon token. Start the daemon with --secrets-file, as docs/guides/sandbox.md shows.\n`)

      const daemonStateDir = resolveDefaultStateDir(env)
      const controlSocketPath = command.noControlSocket
        ? undefined
        : (command.socketPath ? resolve(cwd, command.socketPath) : join(daemonStateDir, 'control.sock'))
      const daemon = startPulldDaemon({
        relayUrl: relayRes.value,
        token,
        ...(daemonId ? { daemonId } : {}),
        ...(pool ? { pool } : {}),
        drainTimeoutMs,
        profile,
        drivers,
        bwrapAvailable,
        sandboxBackend,
        ...(dockerImage ? { dockerImage } : {}),
        requireSandbox: sandboxBackend !== 'none',
        stateDir: daemonStateDir,
        ...(controlSocketPath ? { controlSocketPath } : {}),
        env,
        fetch: fetchFn,
        onLog: (line) => {
          stdout(`${line}\n`)
        },
      })

      await new Promise<void>((resolveStop) => {
        let stopping = false
        let forceRequested = false
        const shutdown = (sig: string) => {
          if (!stopping) {
            stopping = true
            stdout(`[pulld] Received ${sig}; initiating graceful drain...\n`)
            void daemon.stop(`Received ${sig}`).finally(() => {
              process.off('SIGINT', onSigInt)
              process.off('SIGTERM', onSigTerm)
              resolveStop()
            })
            return
          }
          if (!forceRequested) {
            forceRequested = true
            stdout(`[pulld] Received second ${sig}; forcing immediate shutdown...\n`)
            void daemon.stop(`Received second ${sig}`, { force: true })
          }
        }
        const onSigInt = () => shutdown('SIGINT')
        const onSigTerm = () => shutdown('SIGTERM')
        process.on('SIGINT', onSigInt)
        process.on('SIGTERM', onSigTerm)
      })
      if (daemon.activeJobIds().length === 0)
        deps.onDaemonStopped?.()
      return 0
    }

    case 'Status': {
      // Flags for the relay or the daemon ask about those only.
      const asksDaemon = Boolean(command.relayUrl || command.token || command.socketPath || command.reviewBudget !== undefined)
      const watch = asksDaemon ? ok(undefined) : await readWatch(env)
      if (watch._tag === 'Err')
        return emitError(watch.error, command.json)
      const watchView = { now: Date.now(), installed: isWatchServiceInstalled({ env, ...(deps.platform ? { platform: deps.platform } : {}) }) }
      const socketPath = command.socketPath ? resolve(cwd, command.socketPath) : resolveDefaultControlSocketPath(env)
      const localRes = await requestControl({
        path: socketPath,
        command: 'status',
        args: command.reviewBudget === undefined ? {} : { reviewBudget: command.reviewBudget },
        timeoutMs: 5000,
      })
      if (localRes !== null && localRes._tag === 'Err')
        return emitError(localRes.error, command.json)

      const localStatus = localRes !== null ? (localRes.value as unknown as DaemonControlStatus) : null
      if (watch.value && !localStatus) {
        stdout(command.json ? `${JSON.stringify({ watch: watch.value })}\n` : formatWatchStatus(watch.value.state, { ...watchView, live: watch.value.live, ...(watch.value.until !== undefined ? { until: watch.value.until } : {}) }))
        return 0
      }
      if (command.reviewBudget !== undefined && !localStatus?.reviewBudget)
        return emitError({ _tag: 'Configuration', message: 'Review budget previews require a running local daemon with preview support.' }, command.json)
      const localPreview = command.reviewBudget !== undefined && !command.relayUrl
      const needsFallbackProfile = (!command.relayUrl && !env.PULLD_RELAY_URL) || (!localStatus?.pool?.trim() && !env.PULLD_POOL?.trim())
      const fallbackProfile = !localPreview && needsFallbackProfile ? await loadFallbackProfile(env) : undefined
      const rawRelayCandidate = localPreview ? '' : (command.relayUrl ?? env.PULLD_RELAY_URL ?? fallbackProfile?.relayUrl ?? '').trim()
      const effectivePool = (localStatus?.pool?.trim() || env.PULLD_POOL?.trim() || fallbackProfile?.pool?.trim() || undefined)

      let relayInfo: { daemons: DaemonStatus[], jobs: JobSummary[], error?: string } | undefined
      if (rawRelayCandidate) {
        const relayRes = resolveRelayUrl(rawRelayCandidate, env)
        if (relayRes._tag === 'Err') {
          if (command.relayUrl)
            return emitError(relayRes.error, command.json)
        }
        else {
          const token = (command.token ?? env.PULLD_CLIENT_TOKEN ?? env.PULLD_DAEMON_TOKEN ?? env.PULLD_BRIDGE_SECRET ?? '').trim()
          const response = await Promise.resolve().then(() => fetchFn(`${relayRes.value}/v1/ps`, {
            method: 'GET',
            headers: {
              accept: 'application/json',
              ...(token ? { authorization: `Bearer ${token}` } : {}),
              ...(effectivePool ? { 'x-pulld-pool': effectivePool } : {}),
            },
          })).then(ok, () => err<TaskFailure>({ _tag: 'Transient', message: 'Failed to reach relay /v1/ps.' }))
          if (response._tag === 'Err') {
            relayInfo = { daemons: [], jobs: [], error: response.error.message }
          }
          else if (!response.value.ok) {
            relayInfo = { daemons: [], jobs: [], error: `HTTP ${response.value.status}` }
          }
          else {
            const parsedJson = await response.value.json().catch(() => null)
            const body = isPlainObject(parsedJson) ? parsedJson : {}
            relayInfo = {
              daemons: Array.isArray(body.daemons) ? body.daemons as DaemonStatus[] : [],
              jobs: Array.isArray(body.jobs) ? body.jobs as JobSummary[] : [],
            }
          }
        }
      }

      if (!localStatus && (!relayInfo || relayInfo.error)) {
        const detail = relayInfo?.error
          ? `No local Pulld daemon is running at ${socketPath} and relay /v1/ps failed (${relayInfo.error}).`
          : `No local Pulld daemon is running at ${socketPath}.`
        return emitError({ _tag: 'Transient', message: detail }, command.json)
      }

      if (command.json) {
        const payload = localStatus
          ? {
              ...localStatus,
              ...(relayInfo ? { relay: relayInfo } : {}),
              ...(watch.value ? { watch: watch.value } : {}),
            }
          : {
              connected: false,
              local: null,
              relay: relayInfo,
            }
        stdout(`${JSON.stringify(payload)}\n`)
        return 0
      }

      if (watch.value)
        stdout(`${formatWatchStatus(watch.value.state, { ...watchView, live: watch.value.live, ...(watch.value.until !== undefined ? { until: watch.value.until } : {}) })}\n`)
      stdout(formatDaemonStatusCard(localStatus, relayInfo))
      return 0
    }

    case 'Pause': {
      const socketPath = command.socketPath ? resolve(cwd, command.socketPath) : resolveDefaultControlSocketPath(env)
      const res = await requestControl({
        path: socketPath,
        command: 'pause',
        args: { lane: command.lane },
        timeoutMs: 5000,
      })
      if (res === null)
        return emitError({ _tag: 'Transient', message: `No local Pulld daemon is running at ${socketPath}.` }, command.json)
      if (res._tag === 'Err')
        return emitError(res.error, command.json)
      if (command.json)
        stdout(`${JSON.stringify(res.value)}\n`)
      else
        stdout(command.lane === 'all' ? 'Paused all lanes on local Pulld daemon.\n' : `Paused ${command.lane} lane on local Pulld daemon.\n`)
      return 0
    }

    case 'Resume': {
      const socketPath = command.socketPath ? resolve(cwd, command.socketPath) : resolveDefaultControlSocketPath(env)
      const res = await requestControl({
        path: socketPath,
        command: 'resume',
        args: { lane: command.lane },
        timeoutMs: 5000,
      })
      if (res === null)
        return emitError({ _tag: 'Transient', message: `No local Pulld daemon is running at ${socketPath}.` }, command.json)
      if (res._tag === 'Err')
        return emitError(res.error, command.json)
      if (command.json)
        stdout(`${JSON.stringify(res.value)}\n`)
      else
        stdout(command.lane === 'all' ? 'Resumed all lanes on local Pulld daemon.\n' : `Resumed ${command.lane} lane on local Pulld daemon.\n`)
      return 0
    }

    case 'Ps': {
      const fallbackRelayUrl = (!command.relayUrl && !env.PULLD_RELAY_URL)
        ? await loadFallbackProfileRelayUrl(env)
        : undefined
      const relayRes = resolveRelayUrl(command.relayUrl, env, fallbackRelayUrl)
      if (relayRes._tag === 'Err')
        return emitError(relayRes.error, command.json)

      const token = (command.token ?? env.PULLD_CLIENT_TOKEN ?? env.PULLD_DAEMON_TOKEN ?? env.PULLD_BRIDGE_SECRET ?? '').trim()
      const response = await Promise.resolve().then(() => fetchFn(`${relayRes.value}/v1/ps`, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      })).then(ok, () => err<TaskFailure>({ _tag: 'Transient', message: 'Failed to reach relay /v1/ps.' }))
      if (response._tag === 'Err')
        return emitError(response.error, command.json)
      if (!response.value.ok)
        return emitError({ _tag: 'Permanent', message: `Relay /v1/ps returned HTTP ${response.value.status}.` }, command.json)

      const data = await response.value.json().then(ok, () => err<TaskFailure>({ _tag: 'Permanent', message: 'Relay /v1/ps returned invalid JSON.' }))
      if (data._tag === 'Err')
        return emitError(data.error, command.json)

      if (command.json) {
        stdout(`${JSON.stringify(data.value)}\n`)
        return 0
      }

      const body = isPlainObject(data.value) ? data.value : {}
      const daemons = Array.isArray(body.daemons) ? body.daemons as DaemonStatus[] : []
      const jobs = Array.isArray(body.jobs) ? body.jobs as JobSummary[] : []

      stdout(`DAEMONS (${daemons.length})\n`)
      if (daemons.length === 0) {
        stdout('  (none connected)\n')
      }
      else {
        for (const d of daemons) {
          const readyDrivers = (d.drivers ?? []).filter(dr => dr.ready).map(dr => dr.kind).join(',') || 'none'
          stdout(`  ${d.daemonId}  host=${d.hostname ?? '-'}  active=${d.activeJobs}/${d.maxConcurrency}${d.draining ? '  draining' : ''}  drivers=${readyDrivers}\n`)
        }
      }

      stdout(`\nJOBS (${jobs.length})\n`)
      if (jobs.length === 0) {
        stdout('  (none)\n')
      }
      else {
        for (const j of jobs) {
          stdout(`  ${j.id}  ${j.state.padEnd(9)}  ${j.repo}  ${j.trigger}  ${j.backend}  seq=${j.lastSeq}\n`)
        }
      }
      return 0
    }

    case 'Action': {
      const actionEnv: NodeJS.ProcessEnv = {
        ...env,
        ...(command.promptFile ? { INPUT_PROMPT_FILE: command.promptFile } : {}),
      }
      const outcome = await runActionFromEnv(actionEnv, {
        ...(command.relayUrl ? { relayUrl: command.relayUrl } : {}),
        ...(command.token ? { relayToken: command.token } : {}),
        ...(command.prompt ? { prompt: command.prompt } : {}),
        ...(command.agent ? { agent: command.agent } : {}),
        ...(command.model ? { model: command.model } : {}),
        ...(command.allowedOutputs ? { allowedOutputs: command.allowedOutputs } : {}),
        ...(command.verifyCommand ? { verifyCommand: command.verifyCommand } : {}),
        ...(command.maxVerifyRounds !== undefined ? { maxVerifyRounds: command.maxVerifyRounds } : {}),
        ...(command.trustTier ? { trustTier: command.trustTier } : {}),
        ...(command.waitForDaemonSec !== undefined ? { waitForDaemonSec: command.waitForDaemonSec } : {}),
        ...(command.skipSnapshot ? { skipSnapshot: true } : {}),
        ...(command.dryRun ? { dryRun: true } : {}),
        fetch: fetchFn,
        ...(deps.createWebSocket ? { createWebSocket: deps.createWebSocket } : {}),
        onLog: (line) => {
          if (!command.json)
            stdout(`${line}\n`)
        },
      })
      if (outcome._tag === 'Err')
        return emitError(outcome.error, command.json)
      if (command.json)
        stdout(`${JSON.stringify(outcome.value as unknown as JsonValue)}\n`)
      return outcome.value.shouldFail ? 1 : 0
    }

    case 'Submit': {
      const fallbackRelayUrl = (!command.relayUrl && !env.PULLD_RELAY_URL)
        ? await loadFallbackProfileRelayUrl(env)
        : undefined
      const relayRes = resolveRelayUrl(command.relayUrl, env, fallbackRelayUrl)
      if (relayRes._tag === 'Err')
        return emitError(relayRes.error, command.json)

      const parsedRepo = parseRepositoryName(command.repo)
      if (parsedRepo._tag === 'Err')
        return emitError(parsedRepo.error, command.json)

      let prompt = command.prompt ?? ''
      if (!prompt && command.promptFile) {
        const readRes = await readFile(resolve(cwd, command.promptFile), 'utf8').then(ok, () => err<TaskFailure>({
          _tag: 'Configuration',
          message: `Cannot read prompt file: ${command.promptFile}.`,
        }))
        if (readRes._tag === 'Err')
          return emitError(readRes.error, command.json)
        prompt = readRes.value
      }

      const allowedOutputs = clampAllowedOutputsForTrustTier(command.allowedOutputs, command.trustTier)
      if (allowedOutputs.length === 0)
        return emitError({ _tag: 'Configuration', message: 'No permitted outputs remain for this trust tier.' }, command.json)

      const jobId = `job-${randomUUID().replace(/-/g, '').slice(0, 16)}`
      const spec: JobSpec = {
        id: jobId,
        repo: {
          owner: parsedRepo.value.owner,
          name: parsedRepo.value.name,
          headSha: command.headSha ?? '0000000000000000000000000000000000000000',
          ...(command.baseRef ? { baseRef: command.baseRef } : {}),
          ...(command.prNumber !== undefined ? { prNumber: command.prNumber } : {}),
          ...(command.issueNumber !== undefined ? { issueNumber: command.issueNumber } : {}),
        },
        trigger: command.trigger,
        trustTier: command.trustTier,
        prompt,
        backend: command.agent,
        ...(command.model ? { model: command.model } : {}),
        allowedOutputs,
        limits: {
          timeoutSec: command.timeoutSec ?? 900,
        },
      }

      const token = (command.token ?? env.PULLD_CLIENT_TOKEN ?? env.PULLD_DAEMON_TOKEN ?? env.PULLD_BRIDGE_SECRET ?? '').trim()
      const response = await Promise.resolve().then(() => fetchFn(`${relayRes.value}/v1/jobs`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'accept': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(spec),
      })).then(ok, () => err<TaskFailure>({ _tag: 'Transient', message: 'Failed to submit job to relay.' }))
      if (response._tag === 'Err')
        return emitError(response.error, command.json)
      if (!response.value.ok)
        return emitError({ _tag: 'Permanent', message: `Relay POST /v1/jobs returned HTTP ${response.value.status}.` }, command.json)

      const responseData = await response.value.json().catch(() => null)
      const registeredId = isPlainObject(responseData) && typeof responseData.id === 'string'
        ? responseData.id
        : jobId

      if (!command.watch) {
        stdout(command.json ? `${JSON.stringify({ id: registeredId, job: spec })}\n` : `${registeredId}\n`)
        return 0
      }

      if (!command.json)
        stdout(`Submitted ${registeredId}; watching stream...\n`)

      const watched = await watchJobStream({
        relayUrl: relayRes.value,
        jobId: registeredId,
        afterSeq: 0,
        ...(token ? { token } : {}),
        json: command.json,
        stdout,
        ...(deps.createWebSocket ? { createWebSocket: deps.createWebSocket } : {}),
      })
      if (watched._tag === 'Err')
        return emitError(watched.error, command.json)
      return watched.value.status === 'failed' ? 1 : 0
    }

    case 'Watch': {
      const fallbackRelayUrl = (!command.relayUrl && !env.PULLD_RELAY_URL)
        ? await loadFallbackProfileRelayUrl(env)
        : undefined
      const relayRes = resolveRelayUrl(command.relayUrl, env, fallbackRelayUrl)
      if (relayRes._tag === 'Err')
        return emitError(relayRes.error, command.json)

      const token = (command.token ?? env.PULLD_DAEMON_TOKEN ?? env.PULLD_BRIDGE_SECRET ?? env.PULLD_CLIENT_TOKEN ?? '').trim()
      const watched = await watchJobStream({
        relayUrl: relayRes.value,
        jobId: command.jobId,
        afterSeq: command.afterSeq,
        ...(token ? { token } : {}),
        json: command.json,
        stdout,
        ...(deps.createWebSocket ? { createWebSocket: deps.createWebSocket } : {}),
      })
      if (watched._tag === 'Err')
        return emitError(watched.error, command.json)
      return watched.value.status === 'failed' ? 1 : 0
    }

    case 'Cancel': {
      const fallbackRelayUrl = (!command.relayUrl && !env.PULLD_RELAY_URL)
        ? await loadFallbackProfileRelayUrl(env)
        : undefined
      const relayRes = resolveRelayUrl(command.relayUrl, env, fallbackRelayUrl)
      if (relayRes._tag === 'Err')
        return emitError(relayRes.error, command.json)

      const token = (command.token ?? env.PULLD_CLIENT_TOKEN ?? env.PULLD_DAEMON_TOKEN ?? env.PULLD_BRIDGE_SECRET ?? '').trim()
      const response = await Promise.resolve().then(() => fetchFn(
        `${relayRes.value}/v1/jobs/${encodeURIComponent(command.jobId)}/cancel`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'accept': 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ reason: command.reason }),
        },
      )).then(ok, () => err<TaskFailure>({ _tag: 'Transient', message: 'Failed to cancel job on relay.' }))
      if (response._tag === 'Err')
        return emitError(response.error, command.json)
      if (!response.value.ok)
        return emitError({ _tag: 'Permanent', message: `Relay cancel returned HTTP ${response.value.status}.` }, command.json)

      stdout(command.json ? `${JSON.stringify({ id: command.jobId, cancelled: true, reason: command.reason })}\n` : `Cancelled ${command.jobId}\n`)
      return 0
    }

    case 'Collect': {
      const repo = command.repo?.trim() || env.GITHUB_REPOSITORY?.trim() || ''
      if (!repo)
        return emitError({ _tag: 'Configuration', message: 'collect requires --repo owner/name (or GITHUB_REPOSITORY).' }, command.json)
      const defaultBranch = command.defaultBranch?.trim() || env.DEFAULT_BRANCH?.trim() || 'main'
      const githubToken = env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || undefined

      const collected = await collectRoutineContext(command.routine, {
        repository: repo,
        defaultBranch,
        workspaceDir: cwd,
        ...(githubToken ? { githubToken } : {}),
        ...(deps.toolExec ? { exec: deps.toolExec } : {}),
      })
      if (collected._tag === 'Err')
        return emitError(collected.error, command.json)

      const payloadJson = `${JSON.stringify(collected.value, null, 2)}\n`
      if (command.outFile) {
        const outPath = resolve(cwd, command.outFile)
        await mkdir(dirname(outPath), { recursive: true })
        await writeFile(outPath, payloadJson, 'utf8')
      }

      if (command.json || !command.outFile) {
        stdout(payloadJson)
      }
      else if (collected.value.routine === 'ci-review') {
        stdout(`Collected ci-review context (${collected.value.failedRuns.length} failed run(s)) -> ${command.outFile}\n`)
      }
      else if (collected.value.routine === 'dependency-updates') {
        stdout(`Collected dependency-updates context (${collected.value.openPullRequests.length} open PR(s)) -> ${command.outFile}\n`)
      }
      else {
        stdout(`Collected stale-prs context (${collected.value.openPullRequests.length} open PR(s)) -> ${command.outFile}\n`)
      }
      return 0
    }

    case 'Tool': {
      const formatToolListTable = (tools: readonly string[], descriptors: readonly ToolDescriptor[]): string => {
        if (tools.length === 0)
          return '(no brokered tools enabled)\n'
        if (descriptors.length === 0)
          return `${tools.join('\n')}\n`
        const byName = new Map(descriptors.map(d => [d.name, d]))
        const rows = tools.map((toolName) => {
          const descriptor = byName.get(toolName)
          const signature = descriptor ? formatToolSignature(descriptor) : toolName
          const description = descriptor?.description ?? ''
          return { signature, description }
        })
        const width = rows.reduce((max, row) => Math.max(max, row.signature.length), 0)
        return `${rows.map(row => (row.description ? `${row.signature.padEnd(width + 2)}${row.description}` : row.signature)).join('\n')}\n`
      }

      const formatToolHelpText = (descriptor: ToolDescriptor): string => {
        const lines: string[] = [
          `Usage: pulld tool ${formatToolSignature(descriptor)} [--json]`,
          '',
          descriptor.description,
        ]
        const entries = descriptor.args ? Object.entries(descriptor.args) : []
        if (entries.length === 0) {
          lines.push('', 'Flags: none')
          return `${lines.join('\n')}\n`
        }
        lines.push('', 'Flags:')
        const rendered = entries.map(([argName, spec]) => {
          const flag = `--${camelToKebab(argName)}`
          const typeLabel = spec.type === 'enum' && spec.values ? `enum(${spec.values.join('|')})` : spec.type
          const meta: string[] = [typeLabel, spec.required === true ? 'required' : 'optional']
          if (spec.default !== undefined)
            meta.push(`default: ${String(spec.default)}`)
          if (spec.min !== undefined)
            meta.push(`min: ${spec.min}`)
          if (spec.max !== undefined)
            meta.push(`max: ${spec.max}`)
          const detail = spec.description ? `${spec.description} (${meta.join(', ')})` : `(${meta.join(', ')})`
          return { flag, detail }
        })
        const flagWidth = rendered.reduce((max, row) => Math.max(max, row.flag.length), 0)
        for (const row of rendered)
          lines.push(`  ${row.flag.padEnd(flagWidth + 2)}${row.detail}`)
        return `${lines.join('\n')}\n`
      }

      const buildLocalToolRegistry = async (): Promise<Result<PulldToolRegistry, TaskFailure>> => {
        const allTools: AnyPulldTool[] = [...createBuiltinReadTools()]
        for (const toolPath of command.toolsPaths ?? []) {
          const loaded = await loadRepoToolModule({
            scriptPath: toolPath,
            workspaceDir: cwd,
            env,
          })
          if (loaded._tag === 'Err')
            return loaded
          allTools.push(...loaded.value.tools)
        }
        try {
          return ok(createPulldToolRegistry(allTools))
        }
        catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error)
          return err({ _tag: 'Configuration', message })
        }
      }

      if (command.local) {
        const registryRes = await buildLocalToolRegistry()
        if (registryRes._tag === 'Err')
          return emitError(registryRes.error, command.json)
        const registry = registryRes.value
        const descriptors = registry.list().map(toToolDescriptor)

        if (command.action === 'list') {
          const tools = descriptors.map(d => d.name)
          if (command.json)
            stdout(`${JSON.stringify({ ok: true, tools, descriptors })}\n`)
          else
            stdout(formatToolListTable(tools, descriptors))
          return 0
        }

        if (command.action === 'help') {
          const descriptor = descriptors.find(d => d.name === command.tool)
          if (!descriptor)
            return emitError({ _tag: 'Configuration', message: `Unknown tool: "${command.tool}".` }, command.json)
          if (command.json)
            stdout(`${JSON.stringify({ ok: true, tool: command.tool, descriptor })}\n`)
          else
            stdout(formatToolHelpText(descriptor))
          return 0
        }

        let toolSecrets: Record<string, string> | undefined
        if (command.envFile) {
          const resolvedEnvPath = isAbsolute(command.envFile) ? command.envFile : resolve(cwd, command.envFile)
          const rawEnvRes = await readFile(resolvedEnvPath, 'utf8').then(ok, () => err<TaskFailure>({
            _tag: 'Configuration',
            message: `Cannot read --env-file: ${command.envFile}.`,
          }))
          if (rawEnvRes._tag === 'Err')
            return emitError(rawEnvRes.error, command.json)
          const parsedSecrets = parseToolSecretsInput(rawEnvRes.value)
          if (parsedSecrets._tag === 'Err')
            return emitError(parsedSecrets.error, command.json)
          toolSecrets = parsedSecrets.value
        }

        let repository = env.GITHUB_REPOSITORY?.trim() || ''
        if (!repository) {
          try {
            const remoteUrl = execFileSync('git', ['remote', 'get-url', 'origin'], {
              cwd,
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'ignore'],
            }).trim()
            const match = /[:/]([a-z0-9][a-z0-9-]{0,38}\/[\w.-]{1,100}?)(?:\.git)?$/i.exec(remoteUrl)
            if (match?.[1])
              repository = match[1]
          }
          catch {
            // Non-git local directories default to a placeholder repository slug.
          }
        }
        if (!repository)
          repository = 'local/workspace'

        const githubToken = env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || undefined
        const result = await registry.execute(command.tool, command.args, {
          repository,
          workspaceDir: cwd,
          ...(githubToken ? { githubToken } : {}),
          ...(toolSecrets ? { toolSecrets } : {}),
          env,
          ...(deps.toolExec ? { exec: deps.toolExec } : {}),
          fetch: fetchFn,
        })

        if (!result.ok) {
          if (command.json) {
            stdout(`${JSON.stringify({ ok: false, tool: command.tool, error: result.error })}\n`)
            return 1
          }
          return emitError({ _tag: 'Permanent', message: result.error }, false)
        }

        if (command.json) {
          stdout(`${JSON.stringify({ ok: true, tool: command.tool, output: result.output })}\n`)
        }
        else {
          const bodyText = (result.output.endsWith('\n') ? result.output.slice(0, -1) : result.output)
            .replace(/<\/tool_output>/gi, '&lt;/tool_output&gt;')
          stdout(`<tool_output tool="${command.tool}" untrusted="true">\n${bodyText}\n</tool_output>\n`)
        }
        return 0
      }

      const brokerToken = env.PULLD_TOOL_TOKEN?.trim() ?? ''
      if (!brokerToken)
        return emitError({ _tag: 'Configuration', message: 'PULLD_TOOL_TOKEN is not set.' }, command.json)

      if (command.action === 'list' || command.action === 'help') {
        const response = await requestLocalToolBroker({
          env,
          fetchFn,
          path: '/tools',
          method: 'GET',
          token: brokerToken,
        })
        if (response._tag === 'Err')
          return emitError(response.error, command.json)

        const body = response.value.json
        if (!response.value.ok || !isPlainObject(body) || body.ok !== true || !Array.isArray(body.tools)) {
          const message = isPlainObject(body) && typeof body.error === 'string'
            ? body.error
            : `Tool broker returned HTTP ${response.value.status}.`
          return emitError({ _tag: 'Permanent', message }, command.json)
        }

        const tools = body.tools.filter((item): item is string => typeof item === 'string')
        const hasDescriptorsField = Array.isArray(body.descriptors)
        let descriptors: ToolDescriptor[] = []
        if (hasDescriptorsField) {
          const parsedDescriptors = parseToolDescriptors(body.descriptors)
          if (parsedDescriptors._tag === 'Ok')
            descriptors = parsedDescriptors.value
        }

        if (command.action === 'help') {
          if (!tools.includes(command.tool))
            return emitError({ _tag: 'Configuration', message: `Tool "${command.tool}" is not enabled for this job.` }, command.json)
          const builtinFallback = createPulldToolRegistry(createBuiltinReadTools()).list().map(toToolDescriptor)
          const descriptor = descriptors.find(d => d.name === command.tool)
            ?? builtinFallback.find(d => d.name === command.tool)
            ?? { name: command.tool, description: 'Brokered read-only tool.' }
          if (command.json)
            stdout(`${JSON.stringify({ ok: true, tool: command.tool, descriptor })}\n`)
          else
            stdout(formatToolHelpText(descriptor))
          return 0
        }

        if (command.json)
          stdout(`${JSON.stringify({ ok: true, tools, ...(hasDescriptorsField ? { descriptors } : {}) })}\n`)
        else
          stdout(formatToolListTable(tools, descriptors))
        return 0
      }

      const response = await requestLocalToolBroker({
        env,
        fetchFn,
        path: '/call',
        method: 'POST',
        token: brokerToken,
        body: JSON.stringify({
          tool: command.tool,
          args: command.args,
        }),
      })
      if (response._tag === 'Err')
        return emitError(response.error, command.json)

      const body = response.value.json
      if (!isPlainObject(body))
        return emitError({ _tag: 'Transient', message: `Tool broker returned invalid JSON (HTTP ${response.value.status}).` }, command.json)

      if (body.ok !== true) {
        const errorMsg = typeof body.error === 'string' && body.error.trim().length > 0
          ? body.error
          : `Tool "${command.tool}" failed with HTTP ${response.value.status}.`
        if (command.json) {
          stdout(`${JSON.stringify({ ok: false, tool: command.tool, error: errorMsg })}\n`)
          return 1
        }
        return emitError({ _tag: 'Permanent', message: errorMsg }, false)
      }

      const output = typeof body.output === 'string' ? body.output : ''
      if (command.json) {
        stdout(`${JSON.stringify({ ok: true, tool: command.tool, output })}\n`)
      }
      else {
        const bodyText = (output.endsWith('\n') ? output.slice(0, -1) : output)
          .replace(/<\/tool_output>/gi, '&lt;/tool_output&gt;')
        stdout(`<tool_output tool="${command.tool}" untrusted="true">\n${bodyText}\n</tool_output>\n`)
      }
      return 0
    }
  }
}

function currentFolder(): string | undefined {
  try {
    return process.cwd()
  }
  catch {
    // The folder was removed. The command itself reports that.
    return undefined
  }
}

const RELAY_CLOSE_WAIT_MS = 2000

export async function runCliMain(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  // First, so that everything below uses the machine's own programs.
  const onlyInProject = keepMachineFolders(process.env, currentFolder())
  ignoreDebuggerSignal()
  const command = argv[0] ?? ''
  const explainPrograms = () => {
    if (onlyInProject.length > 0)
      process.stderr.write(`${explainProjectPrograms(onlyInProject)}\n`)
  }
  // These commands look for every program. A review says it only when it has no result to show.
  if (['doctor', 'init', 'start'].includes(command))
    explainPrograms()
  let answered = false
  try {
    const start = command === 'start' ? hideStartSecrets(argv) : ok({ args: [...argv], env: process.env })
    if (start._tag === 'Err')
      throw new Error(start.error.message)
    if (command === 'review') {
      const notice = await explainOtherBranch(process.env, currentFolder(), resolveDefaultPulldBin())
      if (notice)
        process.stderr.write(`${notice}\n`)
    }
    process.exitCode = await runCli(start.value.args, {
      env: start.value.env,
      ...(process.argv[1] ? { startedFrom: process.argv[1] } : {}),
      stdout: (text) => {
        answered = true
        process.stdout.write(text)
      },
      // A relay that is gone, or that never answers the close, keeps the connection open, and with it this process.
      // The WebSocket of Node.js cannot drop it. The timer does not hold a process that ends by itself.
      onDaemonStopped: () => void setTimeout(() => process.exit(), RELAY_CLOSE_WAIT_MS).unref(),
    })
    if (command === 'review' && process.exitCode === 1 && !answered)
      explainPrograms()
    await endByStopSignal(process.exitCode)
  }
  catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`${message}\n`)
    process.exitCode = 1
  }
}
