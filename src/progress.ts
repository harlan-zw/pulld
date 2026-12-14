import type { JobEvent, JobEventPayload } from './protocol.ts'

export const DEFAULT_PROGRESS_MIN_INTERVAL_MS = 8_000

export type ProgressPhase
  = | 'queued'
    | 'claimed'
    | 'reading'
    | 'security_pass'
    | 'verify_round'
    | 'publishing'

export interface ProgressSnapshot {
  phase: ProgressPhase
  backend?: string
  model?: string
  daemonId?: string
  toolCalls: number
  verifyRound?: number
  startedAtMs: number
  elapsedSec: number
}

export interface ProgressTransitionDetail {
  backend?: string
  model?: string
  daemonId?: string
  verifyRound?: number
}

export interface ProgressEmitPayload {
  phase: ProgressPhase
  statusLine: string
  workingStatusText: string
  snapshot: ProgressSnapshot
}

export interface ProgressProjectorOptions {
  /** Minimum delay between emissions in milliseconds (default 8000ms). */
  minIntervalMs?: number
  /** Clock function returning epoch milliseconds (defaults to `Date.now`). */
  now?: () => number
  /** Optional timestamp of an already-published initial status (prevents immediate redundant PATCH at t=0). */
  initialLastEmitAtMs?: number
  /** Callback invoked with each throttled progress update. */
  onEmit: (payload: ProgressEmitPayload) => Promise<void> | void
  /** Optional error hook when `onEmit` throws or rejects. */
  onError?: (error: unknown) => void
}

export interface ProgressProjector {
  ingestEvent: (event: JobEvent | JobEventPayload) => void
  transition: (phase: ProgressPhase, detail?: ProgressTransitionDetail) => void
  recordToolCall: () => void
  getSnapshot: () => ProgressSnapshot
  flush: (options?: { force?: boolean }) => Promise<void>
  /** Stops future progress ticks and drains any in-flight emission before resolving. */
  stop: () => Promise<void>
}

function pluralToolCalls(count: number): string {
  return `${count} ${count === 1 ? 'tool call' : 'tool calls'}`
}

function cleanActorToken(value: string | undefined): string {
  if (!value)
    return ''
  return value.replaceAll(/[\r\n`<>]/g, '').trim()
}

/** Pure formatter turning a `ProgressSnapshot` into a compact single-line status string. */
export function formatProgressLine(snapshot: ProgressSnapshot): string {
  const actor = cleanActorToken(snapshot.backend) || cleanActorToken(snapshot.daemonId) || 'daemon'
  const parts: string[] = []

  switch (snapshot.phase) {
    case 'queued':
      parts.push('Queued')
      break
    case 'claimed':
    case 'reading':
      parts.push(`Claimed by ${actor}`)
      break
    case 'security_pass':
      parts.push(`Security pass (${actor})`)
      break
    case 'verify_round':
      parts.push(`Verify round ${snapshot.verifyRound ?? 1} (${actor})`)
      break
    case 'publishing':
      parts.push('Publishing review')
      break
  }

  if (snapshot.toolCalls > 0 && snapshot.phase !== 'queued')
    parts.push(pluralToolCalls(snapshot.toolCalls))

  const elapsedSec = Math.max(0, Math.floor(snapshot.elapsedSec))
  if (elapsedSec > 0 || snapshot.phase !== 'queued')
    parts.push(`${elapsedSec}s`)

  return parts.join(' · ')
}

/** Formats a working overview comment headline (`⚪ **Reviewing** · ...`) from a compact progress line. */
export function formatWorkingProgressStatus(statusLine: string): string {
  return `⚪ **Reviewing** · ${statusLine}`
}

function isToolLogSummary(stream: string, summary: string): boolean {
  if (stream === 'tool')
    return true
  return /^(?:tool|calling tool|ran tool|read|grep|glob|bash|shell)\b/i.test(summary.trim())
}

/** Pure state transition helper for an incoming relay `JobEvent` / `JobEventPayload`. */
export function reduceProgressEvent(
  state: ProgressSnapshot,
  event: JobEvent | JobEventPayload,
  nowMs: number,
): ProgressSnapshot {
  const elapsedSec = Math.max(0, Math.floor((nowMs - state.startedAtMs) / 1000))
  switch (event.type) {
    case 'job.queued':
      return {
        ...state,
        phase: state.phase === 'queued' ? 'queued' : state.phase,
        elapsedSec,
      }
    case 'job.claimed':
      return {
        ...state,
        phase: 'claimed',
        backend: event.backend,
        ...(event.model ? { model: event.model } : {}),
        daemonId: event.daemonId,
        elapsedSec,
      }
    case 'agent.log': {
      const nextToolCalls = isToolLogSummary(event.stream, event.summary)
        ? state.toolCalls + 1
        : state.toolCalls
      const nextPhase: ProgressPhase = state.phase === 'queued' || state.phase === 'claimed'
        ? 'reading'
        : state.phase
      return {
        ...state,
        phase: nextPhase,
        toolCalls: nextToolCalls,
        elapsedSec,
      }
    }
    case 'job.proposal':
      return {
        ...state,
        phase: event.proposal.type === 'propose_patch' ? 'verify_round' : state.phase,
        ...(event.proposal.type === 'propose_patch' ? { verifyRound: event.round } : {}),
        elapsedSec,
      }
    case 'job.round_ready':
      return {
        ...state,
        elapsedSec,
      }
    case 'job.verify_result':
      return {
        ...state,
        phase: 'verify_round',
        verifyRound: event.round,
        elapsedSec,
      }
    case 'job.completed':
      return {
        ...state,
        phase: 'publishing',
        elapsedSec,
      }
  }
}

/** Pure state transition helper for explicit phase changes. */
export function reduceProgressTransition(
  state: ProgressSnapshot,
  phase: ProgressPhase,
  detail: ProgressTransitionDetail | undefined,
  nowMs: number,
): ProgressSnapshot {
  const elapsedSec = Math.max(0, Math.floor((nowMs - state.startedAtMs) / 1000))
  return {
    ...state,
    phase,
    ...(detail?.backend ? { backend: detail.backend } : {}),
    ...(detail?.model ? { model: detail.model } : {}),
    ...(detail?.daemonId ? { daemonId: detail.daemonId } : {}),
    ...(detail?.verifyRound !== undefined ? { verifyRound: detail.verifyRound } : {}),
    elapsedSec,
  }
}

/**
 * Creates a throttled live PR progress projector that ingests `agent.log` events and phase
 * transitions (`queued` -> `claimed` -> `reading` -> `security_pass` -> `verify_round` -> `publishing`)
 * and emits compact status lines at most once per `minIntervalMs` (default 8000ms).
 */
export function createProgressProjector(options: ProgressProjectorOptions): ProgressProjector {
  const minIntervalMs = Math.max(0, Math.trunc(options.minIntervalMs ?? DEFAULT_PROGRESS_MIN_INTERVAL_MS))
  const now = options.now ?? (() => Date.now())
  const startedAtMs = now()

  let state: ProgressSnapshot = {
    phase: 'queued',
    toolCalls: 0,
    startedAtMs,
    elapsedSec: 0,
  }
  let lastEmitAtMs: number | null = options.initialLastEmitAtMs ?? null
  let lastEmittedLine: string | null = null
  let dirty = false
  let stopped = false
  let trailingTimer: ReturnType<typeof setTimeout> | undefined
  let emitChain: Promise<void> = Promise.resolve()

  const clearTrailingTimer = (): void => {
    if (trailingTimer !== undefined) {
      clearTimeout(trailingTimer)
      trailingTimer = undefined
    }
  }

  const buildPayload = (nowMs: number): ProgressEmitPayload => {
    const snapshot: ProgressSnapshot = {
      ...state,
      elapsedSec: Math.max(0, Math.floor((nowMs - state.startedAtMs) / 1000)),
    }
    const statusLine = formatProgressLine(snapshot)
    return {
      phase: snapshot.phase,
      statusLine,
      workingStatusText: formatWorkingProgressStatus(statusLine),
      snapshot,
    }
  }

  const enqueueEmit = (force: boolean): Promise<void> => {
    if (stopped)
      return emitChain
    const nowMs = now()
    if (!force && lastEmitAtMs !== null && (nowMs - lastEmitAtMs) < minIntervalMs) {
      dirty = true
      if (trailingTimer === undefined) {
        const remainingMs = Math.max(1, minIntervalMs - (nowMs - lastEmitAtMs))
        trailingTimer = setTimeout(() => {
          trailingTimer = undefined
          if (!stopped && dirty)
            void enqueueEmit(false)
        }, remainingMs)
        trailingTimer.unref?.()
      }
      return emitChain
    }

    clearTrailingTimer()
    const payload = buildPayload(nowMs)
    if (!force && payload.statusLine === lastEmittedLine) {
      dirty = false
      return emitChain
    }

    dirty = false
    lastEmitAtMs = nowMs
    lastEmittedLine = payload.statusLine

    emitChain = emitChain.then(async () => {
      if (stopped)
        return
      try {
        await options.onEmit(payload)
      }
      catch (error: unknown) {
        options.onError?.(error)
      }
    })
    return emitChain
  }

  return {
    ingestEvent(event) {
      if (stopped)
        return
      const nowMs = now()
      state = reduceProgressEvent(state, event, nowMs)
      dirty = true
      void enqueueEmit(false)
    },

    transition(phase, detail) {
      if (stopped)
        return
      const nowMs = now()
      state = reduceProgressTransition(state, phase, detail, nowMs)
      dirty = true
      void enqueueEmit(false)
    },

    recordToolCall() {
      if (stopped)
        return
      const nowMs = now()
      state = {
        ...state,
        phase: state.phase === 'queued' || state.phase === 'claimed' ? 'reading' : state.phase,
        toolCalls: state.toolCalls + 1,
        elapsedSec: Math.max(0, Math.floor((nowMs - state.startedAtMs) / 1000)),
      }
      dirty = true
      void enqueueEmit(false)
    },

    getSnapshot() {
      const nowMs = now()
      return {
        ...state,
        elapsedSec: Math.max(0, Math.floor((nowMs - state.startedAtMs) / 1000)),
      }
    },

    async flush(flushOptions) {
      if (stopped)
        return emitChain
      if (dirty || flushOptions?.force === true)
        await enqueueEmit(flushOptions?.force === true)
      else
        await emitChain
    },

    async stop() {
      stopped = true
      dirty = false
      clearTrailingTimer()
      await emitChain
    },
  }
}
