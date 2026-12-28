import type { ChildProcess } from 'node:child_process'
import { spawn as nodeSpawn } from 'node:child_process'
import { isPlainObject } from '../types.ts'

/** Pull request event types that can change whether a commit needs a review or must be cancelled. */
export const WATCH_EVENT_TYPES = [
  'com.github.pull_request.head.changed.v1',
  'com.github.pull_request.state.changed.v1',
] as const

export type PullRequestEventType = typeof WATCH_EVENT_TYPES[number]

const WATCH_EVENT_SET = new Set<string>(WATCH_EVENT_TYPES)
const GITHUB_PULL_URL_RE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/
const MAX_LINE_BUFFER_BYTES = 1024 * 1024
const MAX_STDERR_BYTES = 8 * 1024

/** GitHub caps active event subscriptions per account, so bound concurrent listeners and let polling cover the rest. */
export const MAX_EVENT_LISTENERS = 10
export const EVENT_RECONNECT_BACKOFF_MS = 60_000

export interface WatchEventTarget {
  repository: string
  number: number
  url: string
}

export interface PullRequestEvent {
  id?: string
  type: PullRequestEventType
  repository: string
  number: number
  url: string
  apiUrl?: string
}

export type EventStreamProblem
  = | { _tag: 'Unsupported', reason: string }
    | { _tag: 'RateLimited', reason: string }
    | { _tag: 'Transient', reason: string }

export interface WatchEventStream {
  /** Reconciles active `gh event listen` processes against the current open pull requests. */
  sync: (targets: readonly WatchEventTarget[]) => void
  /** Stops every active `gh event listen` process. */
  close: () => void
}

export type EventListenChild = Pick<ChildProcess, 'stdout' | 'stderr' | 'kill' | 'on'>
export type EventListenSpawn = (command: string, args: readonly string[]) => EventListenChild

export interface CreatePullRequestEventStreamOptions {
  onEvent: (event: PullRequestEvent) => void
  onProblem?: (problem: EventStreamProblem) => void
  spawn?: EventListenSpawn
  ghCommand?: string
  maxListeners?: number
  reconnectBackoffMs?: number
  now?: () => number
}

const targetKey = (target: Pick<WatchEventTarget, 'repository' | 'number'>): string => `${target.repository}#${target.number}`

/** GitHub Event Streams only supports pull requests on `github.com`, never GHES or GHE.com. */
export function isGitHubPullRequestUrl(url: string): boolean {
  return GITHUB_PULL_URL_RE.test(url)
}

/** Parses one CloudEvent JSON line from `gh event listen` stdout. Unknown types and broken lines return undefined. */
export function parsePullRequestEvent(line: string, target: WatchEventTarget): PullRequestEvent | undefined {
  const trimmed = line.trim()
  if (!trimmed)
    return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  }
  catch {
    return undefined
  }
  if (!isPlainObject(parsed) || typeof parsed.type !== 'string' || !WATCH_EVENT_SET.has(parsed.type))
    return undefined
  const data = isPlainObject(parsed.data) ? parsed.data : undefined
  const id = typeof parsed.id === 'string' && parsed.id.length > 0 ? parsed.id : undefined
  const apiUrl = typeof data?.api_url === 'string' && data.api_url.length > 0 ? data.api_url : undefined
  return {
    type: parsed.type as PullRequestEventType,
    repository: target.repository,
    number: target.number,
    url: target.url,
    ...(id ? { id } : {}),
    ...(apiUrl ? { apiUrl } : {}),
  }
}

/** Classifies why a `gh event listen` subprocess failed so the watcher can fall back cleanly to polling. */
export function classifyEventListenFailure(stderr: string, code?: string): EventStreamProblem {
  const trimmed = stderr.trim()
  if (code === 'ENOENT' || /unknown command ["']?event["']?/i.test(trimmed))
    return { _tag: 'Unsupported', reason: 'Installed gh CLI does not support `gh event listen`.' }
  if (/not_enabled|not enabled for this account|event subscriptions are in preview/i.test(trimmed))
    return { _tag: 'Unsupported', reason: 'GitHub Event Streams is not enabled for this account.' }
  if (/too many subscriptions|subscription limit|maximum.*subscriptions|HTTP 429|rate limit/i.test(trimmed))
    return { _tag: 'RateLimited', reason: trimmed || 'GitHub event subscription limit reached.' }
  return { _tag: 'Transient', reason: trimmed || 'The GitHub event stream closed unexpectedly.' }
}

const defaultSpawn: EventListenSpawn = (command, args) =>
  nodeSpawn(command, [...args], { stdio: ['ignore', 'pipe', 'pipe'] })

/**
 * Keeps bounded `gh event listen --follow` subprocesses attached to open `github.com` pull requests.
 * If the CLI or account does not support Event Streams, it disables itself cleanly so polling continues.
 */
export function createPullRequestEventStream(options: CreatePullRequestEventStreamOptions): WatchEventStream {
  const spawn = options.spawn ?? defaultSpawn
  const ghCommand = options.ghCommand ?? 'gh'
  const maxListeners = Math.max(0, options.maxListeners ?? MAX_EVENT_LISTENERS)
  const reconnectBackoffMs = Math.max(0, options.reconnectBackoffMs ?? EVENT_RECONNECT_BACKOFF_MS)
  const now = options.now ?? Date.now

  const active = new Map<string, { url: string, child: EventListenChild, stopping: boolean }>()
  const retryAfter = new Map<string, number>()
  let disabled = false
  let closed = false
  let rateLimitedUntil = 0

  const stopEntry = (key: string): void => {
    const entry = active.get(key)
    if (!entry)
      return
    entry.stopping = true
    active.delete(key)
    entry.child.kill('SIGTERM')
  }

  const stopAll = (): void => {
    for (const key of [...active.keys()])
      stopEntry(key)
  }

  const handleFailure = (key: string, stderr: string, errorCode?: string): void => {
    const problem = classifyEventListenFailure(stderr, errorCode)
    if (problem._tag === 'Unsupported') {
      disabled = true
      stopAll()
    }
    else if (problem._tag === 'RateLimited') {
      rateLimitedUntil = now() + reconnectBackoffMs
    }
    else {
      retryAfter.set(key, now() + reconnectBackoffMs)
    }
    options.onProblem?.(problem)
  }

  const attach = (key: string, target: WatchEventTarget): void => {
    const args = [
      'event',
      'listen',
      '--follow',
      '--resource',
      target.url,
      '--event',
      WATCH_EVENT_TYPES.join(','),
    ]
    let child: EventListenChild
    try {
      child = spawn(ghCommand, args)
    }
    catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      handleFailure(key, error instanceof Error ? error.message : String(error), code)
      return
    }

    const entry = { url: target.url, child, stopping: false }
    active.set(key, entry)

    let stdoutBuffer = ''
    let stderrBuffer = ''

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (entry.stopping || closed || disabled)
        return
      stdoutBuffer += String(chunk)
      if (stdoutBuffer.length > MAX_LINE_BUFFER_BYTES) {
        stdoutBuffer = ''
        return
      }
      let newline = stdoutBuffer.indexOf('\n')
      while (newline !== -1) {
        const line = stdoutBuffer.slice(0, newline)
        stdoutBuffer = stdoutBuffer.slice(newline + 1)
        const event = parsePullRequestEvent(line, target)
        if (event)
          options.onEvent(event)
        newline = stdoutBuffer.indexOf('\n')
      }
    })

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderrBuffer.length >= MAX_STDERR_BYTES)
        return
      stderrBuffer += String(chunk).slice(0, MAX_STDERR_BYTES - stderrBuffer.length)
    })

    let settled = false
    const onStop = (errorCode?: string): void => {
      if (settled)
        return
      settled = true
      const intentional = entry.stopping || closed || disabled
      if (active.get(key) === entry)
        active.delete(key)
      if (!intentional)
        handleFailure(key, stderrBuffer, errorCode)
    }

    child.on('error', (error: NodeJS.ErrnoException) => {
      onStop(error.code)
    })
    child.on('close', () => {
      onStop()
    })
  }

  return {
    sync(targets) {
      if (closed || disabled || maxListeners === 0)
        return
      const currentNow = now()
      const eligible: WatchEventTarget[] = []
      const seen = new Set<string>()
      for (const target of targets) {
        if (!isGitHubPullRequestUrl(target.url))
          continue
        const key = targetKey(target)
        if (seen.has(key))
          continue
        seen.add(key)
        eligible.push(target)
        if (eligible.length >= maxListeners)
          break
      }

      const desired = new Map(eligible.map(target => [targetKey(target), target] as const))
      for (const [key, entry] of [...active.entries()]) {
        const next = desired.get(key)
        if (!next || next.url !== entry.url)
          stopEntry(key)
      }
      for (const key of [...retryAfter.keys()]) {
        if (!desired.has(key))
          retryAfter.delete(key)
      }

      if (currentNow < rateLimitedUntil)
        return

      for (const [key, target] of desired) {
        if (disabled || closed || active.size >= maxListeners)
          break
        if (active.has(key))
          continue
        if ((retryAfter.get(key) ?? 0) > currentNow)
          continue
        attach(key, target)
      }
    },
    close() {
      if (closed)
        return
      closed = true
      stopAll()
      retryAfter.clear()
    },
  }
}
