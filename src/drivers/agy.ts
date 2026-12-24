import type { ChildProcess } from 'node:child_process'
import type { DaemonDriverStatus } from '../protocol.ts'
import type { Result, TaskFailure, Usage } from '../types.ts'
import type { AgentDriver, DriverRunContext, DriverTurnResult, VerifyFeedback } from './types.ts'
import { spawn } from 'node:child_process'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { withExplicitGitFolders } from '../git-folders.ts'
import { redactSecrets } from '../scrubber.ts'
import { err, isPlainObject, ok } from '../types.ts'
import { isContentPolicyRefusal } from './errors.ts'
import { formatVerifyFeedbackPrompt, toolBrokerEnv } from './proposals.ts'
import { finishAssistantTurn } from './review.ts'
import { describeProjectFolder, prepareStart, privateFolders, relativeToProject } from './start-folder.ts'

export interface AgyDriverOptions {
  binary?: string
  env?: NodeJS.ProcessEnv
  spawn?: typeof spawn
}

const MAX_LOG_SUMMARY_CHARS = 2000
const MAX_STDERR_BYTES = 65_536
const PROBE_TIMEOUT_MS = 10_000

/** An untrusted job runs as this agent, with our own list of tools. */
const REVIEW_AGENT_NAME = 'pulldemon'
const REVIEW_AGENT = {
  [`.agents/agents/${REVIEW_AGENT_NAME}.md`]: [
    '---',
    `name: ${REVIEW_AGENT_NAME}`,
    'description: Does the job that the message describes.',
    'mainAgent: true',
    'inheritCustomizations: false',
    'inheritMcp: false',
    'tools: [read_file]',
    '---',
    'Do the job that the message describes. You can read files, and you cannot run commands or change files.',
    '',
  ].join('\n'),
}

const AGY_ENV_ALLOWLIST = new Set([
  'HOME',
  'PATH',
  'USER',
  'LOGNAME',
  'SHELL',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'LANG',
  'LANGUAGE',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TERM',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'HOMEDRIVE',
  'HOMEPATH',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'NODE_USE_SYSTEM_CA',
  'NODE_USE_ENV_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'AGY_HOME',
  'ANTIGRAVITY_HOME',
  'GOOGLE_CLOUD_PROJECT',
])

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function truncateSummary(text: string): string {
  const redacted = redactSecrets(text).replace(/[\r\n]+/g, ' ').trim()
  if (redacted.length <= MAX_LOG_SUMMARY_CHARS)
    return redacted
  return `${redacted.slice(0, MAX_LOG_SUMMARY_CHARS - 3)}...`
}

function sanitizeAgyEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined)
      continue
    if (AGY_ENV_ALLOWLIST.has(key) || key.startsWith('LC_'))
      out[key] = value
  }
  return out
}

function parseAgyUsage(payload: Record<string, unknown>): Usage | undefined {
  const raw = isPlainObject(payload.usage) ? payload.usage : null
  if (!raw)
    return undefined
  const input = isNonNegativeInt(raw.input_tokens)
    ? raw.input_tokens
    : isNonNegativeInt(raw.prompt_tokens)
      ? raw.prompt_tokens
      : isNonNegativeInt(raw.inputTokens)
        ? raw.inputTokens
        : null
  const output = isNonNegativeInt(raw.output_tokens)
    ? raw.output_tokens
    : isNonNegativeInt(raw.completion_tokens)
      ? raw.completion_tokens
      : isNonNegativeInt(raw.outputTokens)
        ? raw.outputTokens
        : null
  if (input === null || output === null)
    return undefined
  const cached = isNonNegativeInt(raw.cache_read_tokens)
    ? raw.cache_read_tokens
    : isNonNegativeInt(raw.cached_input_tokens)
      ? raw.cached_input_tokens
      : isNonNegativeInt(raw.cache_read_input_tokens)
        ? raw.cache_read_input_tokens
        : isNonNegativeInt(raw.cachedInputTokens)
          ? raw.cachedInputTokens
          : 0
  const cost = typeof payload.total_cost_usd === 'number' && Number.isFinite(payload.total_cost_usd) && payload.total_cost_usd >= 0
    ? payload.total_cost_usd
    : typeof raw.cost_usd === 'number' && Number.isFinite(raw.cost_usd) && raw.cost_usd >= 0
      ? raw.cost_usd
      : typeof raw.costUsd === 'number' && Number.isFinite(raw.costUsd) && raw.costUsd >= 0
        ? raw.costUsd
        : null
  return {
    inputTokens: input,
    outputTokens: output,
    ...(cached > 0 ? { cachedInputTokens: cached } : {}),
    costUsd: cost,
  }
}

function classifyAgyFailure(diagnostic: string, usage: Usage | undefined, inSandbox: boolean): Result<never, TaskFailure> {
  const withUsage = usage ? { usage } : {}
  if (isContentPolicyRefusal(diagnostic))
    return err({ _tag: 'ContentPolicy', message: 'Antigravity refused the request under its content policy.', ...withUsage })
  if (/invalid.?api.?key|authentication|unauthorized|not logged in|login required|oauth.*expired|token.*expired|\b401\b|\b403\b/i.test(diagnostic)) {
    return err({
      _tag: 'Authorization',
      message: inSandbox
        ? 'Antigravity cannot use your login inside a job sandbox. Use Claude Code or OpenCode for this job.'
        : 'Antigravity authentication failed. Re-authenticate agy, then retry.',
      ...withUsage,
    })
  }
  if (/rate.?limit|usage.?limit|quota|too many requests|resource_exhausted|\b429\b/i.test(diagnostic))
    return err({ _tag: 'Capacity', message: 'Antigravity reached its usage limit. Retry after capacity returns.', ...withUsage })
  if (/connection|network|timed? ?out|overloaded|temporar|\b50[0234]\b|\b529\b|econn|enotfound|fetch failed/i.test(diagnostic))
    return err({ _tag: 'Transient', message: 'Antigravity could not complete the request. Retry the run.', ...withUsage })
  if (/unknown (?:option|flag|model)|invalid (?:option|flag|model|argument)|unrecognized option|model.*(?:unavailable|not found|not exist)/i.test(diagnostic))
    return err({ _tag: 'Configuration', message: 'Antigravity rejected its configuration. Check the CLI version and model.', ...withUsage })
  return err({ _tag: 'Permanent', message: diagnostic.trim() || 'Antigravity failed to complete the turn.', ...withUsage })
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals, fallbackToChild = true): void {
  if (!child.pid) {
    if (fallbackToChild && typeof child.kill === 'function')
      child.kill(signal)
    return
  }
  if (process.platform === 'win32') {
    if (fallbackToChild)
      child.kill(signal)
    return
  }
  try {
    process.kill(-child.pid, signal)
  }
  catch (error) {
    // Process group may already have exited or not be detached in mocked spawns.
    if (fallbackToChild && error instanceof Error && (error as NodeJS.ErrnoException).code === 'ESRCH' && typeof child.kill === 'function')
      child.kill(signal)
  }
}

function buildCombinedPrompt(systemPrompt: string, userPrompt: string): string {
  const sys = systemPrompt.trim()
  if (!sys)
    return userPrompt
  return `SYSTEM:\n${sys}\n\nUSER:\n${userPrompt}`
}

function extractStepLog(payload: Record<string, unknown>): { stream: 'thought' | 'tool' | 'text', summary: string } | null {
  const step = isPlainObject(payload.step_update)
    ? payload.step_update
    : isPlainObject(payload.step)
      ? payload.step
      : payload

  const thought = typeof step.thought === 'string'
    ? step.thought
    : typeof step.thinking === 'string'
      ? step.thinking
      : typeof payload.thought === 'string'
        ? payload.thought
        : typeof payload.thinking === 'string'
          ? payload.thinking
          : undefined
  if (thought && thought.trim().length > 0)
    return { stream: 'thought', summary: truncateSummary(thought) }

  const toolInfo = isPlainObject(step.tool_info) ? step.tool_info : null
  const toolRaw = step.tool ?? step.tool_name ?? step.toolName ?? payload.tool ?? payload.tool_name ?? payload.toolName
  if (toolInfo) {
    const toolName = typeof toolInfo.name === 'string' && toolInfo.name.trim().length > 0
      ? toolInfo.name.trim()
      : typeof toolRaw === 'string' && toolRaw.trim().length > 0
        ? toolRaw.trim()
        : ''
    if (toolName) {
      const params = isPlainObject(toolInfo.parameters) ? toolInfo.parameters : null
      const argHint = params
        ? (params.path ?? params.Path ?? params.file_path ?? params.TargetFile ?? params.AbsolutePath)
        : undefined
      const detail = typeof argHint === 'string' && argHint.trim().length > 0
        ? `${toolName}: ${argHint.trim()}`
        : toolName
      return { stream: 'tool', summary: truncateSummary(detail) }
    }
  }
  if (typeof toolRaw === 'string' && toolRaw.trim().length > 0) {
    const detail = typeof step.summary === 'string' && step.summary.trim().length > 0
      ? `${toolRaw.trim()}: ${step.summary.trim()}`
      : typeof payload.summary === 'string' && payload.summary.trim().length > 0
        ? `${toolRaw.trim()}: ${payload.summary.trim()}`
        : toolRaw.trim()
    return { stream: 'tool', summary: truncateSummary(detail) }
  }
  if (isPlainObject(toolRaw) && typeof toolRaw.name === 'string' && toolRaw.name.trim().length > 0) {
    const argHint = isPlainObject(toolRaw.input)
      ? (toolRaw.input.path ?? toolRaw.input.file_path ?? toolRaw.input.command)
      : undefined
    const detail = typeof argHint === 'string' && argHint.trim().length > 0
      ? `${toolRaw.name.trim()}: ${argHint.trim()}`
      : toolRaw.name.trim()
    return { stream: 'tool', summary: truncateSummary(detail) }
  }

  const kind = typeof step.kind === 'string'
    ? step.kind
    : typeof step.step_type === 'string'
      ? step.step_type
      : typeof payload.kind === 'string'
        ? payload.kind
        : ''
  const text = typeof step.text_delta === 'string'
    ? step.text_delta
    : typeof step.text === 'string'
      ? step.text
      : typeof step.summary === 'string'
        ? step.summary
        : typeof step.message === 'string'
          ? step.message
          : typeof payload.text === 'string'
            ? payload.text
            : typeof payload.summary === 'string'
              ? payload.summary
              : typeof payload.message === 'string'
                ? payload.message
                : ''

  if (!text.trim())
    return null

  if (kind === 'thought' || kind === 'thinking' || kind === 'reasoning')
    return { stream: 'thought', summary: truncateSummary(text) }
  if (kind === 'tool' || kind === 'tool_use' || kind === 'tool_call')
    return { stream: 'tool', summary: truncateSummary(text) }
  return { stream: 'text', summary: truncateSummary(text) }
}

export function createAgyDriver(options: AgyDriverOptions = {}): AgentDriver {
  const binary = options.binary ?? 'agy'
  const baseEnv = options.env ?? process.env
  const spawnProcess = options.spawn ?? spawn

  const executeTurn = async (
    ctx: DriverRunContext,
    prompt: string,
    resumeSessionId?: string,
  ): Promise<Result<DriverTurnResult, TaskFailure>> => {
    if (ctx.signal.aborted)
      return err({ _tag: 'Permanent', message: 'Antigravity turn was cancelled before starting.' })

    const model = ctx.model ?? ctx.job.model
    const args: string[] = [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--disable-slash-commands',
      '--dangerously-skip-permissions',
    ]

    if (ctx.trustTier === 'untrusted')
      args.push('--mode', 'plan', '--agent', REVIEW_AGENT_NAME)
    if (model && model.trim().length > 0)
      args.push('--model', model.trim())
    if (resumeSessionId !== undefined && resumeSessionId.trim().length > 0)
      args.push('--conversation', resumeSessionId.trim())

    // `agy --settings` validates against settings.json keys (it does not accept `mcpServers`).
    // On untrusted jobs, session-only rules deny all MCP tools and the home folder.
    if (ctx.trustTier === 'untrusted') {
      const settingsPayload = {
        permissions: {
          deny: ['mcp(*)', ...privateFolders(ctx, baseEnv.HOME).map(folder => `read_file(${folder})`)],
        },
      }
      const settingsPath = join(ctx.sandbox.agentConfigDir, 'agy-settings.json')
      const writeSettingsRes = await mkdir(ctx.sandbox.agentConfigDir, { recursive: true, mode: 0o700 })
        .then(() => writeFile(settingsPath, JSON.stringify(settingsPayload, null, 2), { mode: 0o600 }))
        .then(() => chmod(settingsPath, 0o600))
        .then(
          () => ok(settingsPath),
          (error: unknown) => err<TaskFailure>({
            _tag: 'Transient',
            message: `Failed to write Antigravity settings file: ${error instanceof Error ? error.message : String(error)}`,
          }),
        )
      if (writeSettingsRes._tag === 'Err')
        return writeSettingsRes
      args.push('--settings', writeSettingsRes.value)
    }
    else if (Object.keys(ctx.sandbox.mcps).length > 0) {
      ctx.onEvent({
        type: 'agent.log',
        stream: 'system',
        summary: 'Antigravity CLI does not accept per-job mcpServers via --settings; skipping repo MCP overrides.',
      })
    }

    const env = withExplicitGitFolders({
      ...sanitizeAgyEnv(baseEnv),
      ...toolBrokerEnv(ctx),
    })
    // Antigravity keeps its login, its settings and its lock files in one folder. Without it, it does not start.
    const start = await prepareStart(ctx, binary, args, env, REVIEW_AGENT, [join(env.HOME?.trim() || homedir(), '.gemini')])
    if (start._tag === 'Err')
      return start
    const wrapped = start.value

    let sessionId: string | undefined = resumeSessionId
    let responseText: string | undefined
    let failedResultText: string | undefined
    let usage: Usage | undefined
    let sawTerminalResult = false
    let sawInit = false
    let startedAgent: string | undefined
    let stopTurn: (() => void) | undefined
    let isError = false
    let pendingResponseStepText = ''
    const textParts: string[] = []
    const errorLines: string[] = []

    const flushPendingResponseLog = (): void => {
      if (pendingResponseStepText.trim().length > 0)
        ctx.onEvent({ type: 'agent.log', stream: 'text', summary: truncateSummary(pendingResponseStepText) })
      pendingResponseStepText = ''
    }

    const handleNdjsonLine = (rawLine: string): void => {
      const trimmed = rawLine.trim()
      if (!trimmed)
        return
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed) as unknown
      }
      catch {
        // Ignore non-JSON diagnostic lines on stdout.
        return
      }
      if (!isPlainObject(parsed))
        return

      const eventKind = typeof parsed.event === 'string' ? parsed.event : ''

      const topCid = typeof parsed.conversation_id === 'string' ? parsed.conversation_id.trim() : ''
      if (topCid.length > 0)
        sessionId = topCid

      if (eventKind === 'init') {
        sawInit = true
        startedAgent = isPlainObject(parsed.init) && typeof parsed.init.agent === 'string' ? parsed.init.agent : undefined
        if (ctx.trustTier === 'untrusted' && startedAgent !== REVIEW_AGENT_NAME)
          stopTurn?.()
        return
      }

      if (eventKind === 'step_update') {
        if (!isPlainObject(parsed.step_update))
          return
        const stepPayload = parsed.step_update
        const stepCid = typeof stepPayload.conversation_id === 'string' ? stepPayload.conversation_id.trim() : ''
        if (stepCid.length > 0)
          sessionId = stepCid

        if (stepPayload.step_type === 'agent_response') {
          if (typeof stepPayload.text_delta === 'string' && stepPayload.text_delta.length > 0) {
            textParts.push(stepPayload.text_delta)
            pendingResponseStepText += stepPayload.text_delta
          }
          const state = typeof stepPayload.state === 'string' ? stepPayload.state.trim().toUpperCase() : ''
          if (state === 'DONE' || state === '')
            flushPendingResponseLog()
          return
        }
        flushPendingResponseLog()
        const log = extractStepLog(stepPayload)
        if (log)
          ctx.onEvent({ type: 'agent.log', stream: log.stream, summary: log.summary })
        return
      }

      if (eventKind === 'result') {
        flushPendingResponseLog()
        if (!isPlainObject(parsed.result)) {
          isError = true
          errorLines.push('Antigravity result event is missing its result payload.')
          return
        }
        sawTerminalResult = true
        const resultPayload = parsed.result
        const resultCid = typeof resultPayload.conversation_id === 'string' ? resultPayload.conversation_id.trim() : ''
        if (resultCid.length > 0)
          sessionId = resultCid
        const parsedUsage = parseAgyUsage(resultPayload)
        if (parsedUsage)
          usage = parsedUsage
        if (typeof resultPayload.response === 'string') {
          if (responseText)
            textParts.push(responseText)
          responseText = resultPayload.response
        }
        if (resultPayload.is_error === true || typeof resultPayload.status !== 'string' || resultPayload.status.trim().toUpperCase() !== 'SUCCESS') {
          isError = true
          if (typeof resultPayload.response === 'string' && resultPayload.response.trim().length > 0)
            failedResultText = resultPayload.response.trim()
        }
        if (typeof resultPayload.error === 'string' && resultPayload.error.trim().length > 0) {
          isError = true
          errorLines.push(resultPayload.error.trim())
        }
        return
      }

      if (eventKind === 'error') {
        flushPendingResponseLog()
        isError = true
        const message = typeof parsed.message === 'string'
          ? parsed.message
          : typeof parsed.error === 'string'
            ? parsed.error
            : isPlainObject(parsed.error) && typeof parsed.error.message === 'string'
              ? parsed.error.message
              : ''
        if (message.trim().length > 0)
          errorLines.push(message.trim())
      }
    }

    type StreamOutcome
      = | { _tag: 'Completed', exitCode: number | null, stderr: string }
        | { _tag: 'Stopped', reason: 'cancelled' | 'timeout' }
        | { _tag: 'Unavailable', message: string }

    const outcome = await new Promise<StreamOutcome>((resolveOutcome) => {
      let child: ChildProcess
      try {
        child = spawnProcess(wrapped.command, wrapped.args, {
          cwd: wrapped.cwd,
          env: wrapped.env,
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      }
      catch {
        resolveOutcome({ _tag: 'Unavailable', message: `Cannot start Antigravity binary "${wrapped.command}".` })
        return
      }

      if (typeof child.pid === 'number')
        ctx.onProcess?.(child.pid)

      const decoder = new TextDecoder('utf-8')
      let lineBuffer = ''
      let stderrText = ''
      let stopped: 'cancelled' | 'timeout' | null = null
      let settled = false
      let killTimer: ReturnType<typeof setTimeout> | undefined
      let finishTimer: ReturnType<typeof setTimeout> | undefined

      const settle = (result: StreamOutcome): void => {
        if (settled)
          return
        settled = true
        clearTimeout(timeoutTimer)
        clearTimeout(killTimer)
        clearTimeout(finishTimer)
        ctx.signal.removeEventListener('abort', onAbort)
        resolveOutcome(result)
      }

      const stop = (reason: 'cancelled' | 'timeout'): void => {
        if (stopped || settled)
          return
        stopped = reason
        killProcessGroup(child, 'SIGTERM')
        killTimer = setTimeout(killProcessGroup, 100, child, 'SIGKILL')
        killTimer.unref()
        finishTimer = setTimeout(() => {
          killProcessGroup(child, 'SIGKILL')
          settle({ _tag: 'Stopped', reason })
        }, 1500)
        finishTimer.unref()
      }

      const onAbort = (): void => stop('cancelled')
      stopTurn = onAbort
      const timeoutMs = Math.max(1, ctx.job.limits.timeoutSec) * 1000
      const timeoutTimer = setTimeout(stop, timeoutMs, 'timeout')
      timeoutTimer.unref()
      ctx.signal.addEventListener('abort', onAbort, { once: true })

      child.stdout?.on('data', (chunk: Buffer | string) => {
        if (stopped)
          return
        const decoded = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
        lineBuffer += decoded
        const lines = lineBuffer.split('\n')
        lineBuffer = lines.pop() ?? ''
        for (const line of lines)
          handleNdjsonLine(line)
      })

      child.stderr?.on('data', (chunk: Buffer | string) => {
        if (stderrText.length >= MAX_STDERR_BYTES)
          return
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        stderrText += text.slice(0, MAX_STDERR_BYTES - stderrText.length)
      })

      child.stdin?.on('error', () => {
        // Child may exit before consuming stdin.
      })

      child.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'EACCES')
          settle({ _tag: 'Unavailable', message: `Cannot start Antigravity binary "${wrapped.command}".` })
        else
          settle({ _tag: 'Completed', exitCode: 1, stderr: error.message })
      })

      child.once('close', (exitCode) => {
        if (settled)
          return
        lineBuffer += decoder.decode()
        if (lineBuffer.trim().length > 0)
          handleNdjsonLine(lineBuffer)
        if (stopped) {
          killProcessGroup(child, 'SIGKILL', false)
          settle({ _tag: 'Stopped', reason: stopped })
        }
        else {
          settle({ _tag: 'Completed', exitCode, stderr: stderrText })
        }
      })

      if (ctx.signal.aborted)
        stop('cancelled')
      else
        child.stdin?.end(`${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`)
    })

    if (outcome._tag === 'Unavailable')
      return err({ _tag: 'Configuration', message: outcome.message })
    // Only the review agent has our list of tools, so an answer from another agent does not count.
    const wrongAgent = ctx.trustTier === 'untrusted' && startedAgent !== REVIEW_AGENT_NAME
      ? err<TaskFailure>({ _tag: 'Configuration', message: 'Antigravity did not start the review agent, so nothing was reviewed. Update agy, then try again.' })
      : undefined
    if (sawInit && wrongAgent)
      return wrongAgent
    if (outcome._tag === 'Stopped') {
      return outcome.reason === 'timeout'
        ? err({ _tag: 'Transient', outOfTime: true, message: 'Antigravity turn timed out.' })
        : err({ _tag: 'Permanent', message: 'Antigravity turn was cancelled.' })
    }

    if (outcome.exitCode !== 0 || isError) {
      const providerErrors = [...errorLines, outcome.stderr].filter(Boolean).join('\n')
      const diagnostic = providerErrors || failedResultText || ''
      return classifyAgyFailure(diagnostic, usage, ctx.sandbox.wrapCommand !== undefined)
    }

    if (!sawTerminalResult) {
      return err({
        _tag: 'Transient',
        message: 'Antigravity stream ended without a terminal result event.',
        ...(usage ? { usage } : {}),
      })
    }

    if (wrongAgent)
      return wrongAgent

    const streamedText = relativeToProject(ctx, textParts.join('').trim())
    return finishAssistantTurn(ctx, {
      ...(sessionId !== undefined ? { sessionId } : {}),
      finalText: relativeToProject(ctx, responseText?.trim() ?? '') || streamedText,
      ...(usage !== undefined ? { usage } : {}),
    }, [streamedText])
  }

  return {
    id: 'agy',
    probe(signal?: AbortSignal): Promise<DaemonDriverStatus> {
      if (signal?.aborted)
        return Promise.resolve({ kind: 'agy', id: 'agy', ready: false, detail: 'Probe cancelled.' })

      const env = sanitizeAgyEnv(baseEnv)
      return new Promise<DaemonDriverStatus>((resolveStatus) => {
        let child: ChildProcess
        try {
          child = spawnProcess(binary, ['--version'], {
            env,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        }
        catch {
          resolveStatus({ kind: 'agy', id: 'agy', ready: false, detail: 'Antigravity CLI (agy) not found in PATH.' })
          return
        }

        let stdout = ''
        let stderr = ''
        let settled = false

        const settle = (status: DaemonDriverStatus): void => {
          if (settled)
            return
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          resolveStatus(status)
        }

        const onAbort = (): void => {
          killProcessGroup(child, 'SIGKILL')
          settle({ kind: 'agy', id: 'agy', ready: false, detail: 'Probe cancelled.' })
        }

        const timer = setTimeout(() => {
          killProcessGroup(child, 'SIGKILL')
          settle({ kind: 'agy', id: 'agy', ready: false, detail: 'Antigravity probe timed out.' })
        }, PROBE_TIMEOUT_MS)
        timer.unref()
        signal?.addEventListener('abort', onAbort, { once: true })

        child.stdout?.on('data', (chunk: Buffer | string) => {
          stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        })
        child.stderr?.on('data', (chunk: Buffer | string) => {
          stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        })
        child.on('error', (error: NodeJS.ErrnoException) => {
          const detail = error.code === 'ENOENT' || error.code === 'EACCES'
            ? 'Antigravity CLI (agy) not found in PATH.'
            : `Antigravity probe failed: ${error.message}`
          settle({ kind: 'agy', id: 'agy', ready: false, detail })
        })
        child.on('close', (exitCode) => {
          if (exitCode === 0) {
            settle({ kind: 'agy', id: 'agy', ready: true, detail: stdout.trim().slice(0, 256) || 'Available.' })
          }
          else {
            const detail = (stderr.trim() || stdout.trim() || 'Antigravity CLI is not ready.').slice(0, 256)
            settle({ kind: 'agy', id: 'agy', ready: false, detail })
          }
        })
      })
    },
    run(ctx: DriverRunContext): Promise<Result<DriverTurnResult, TaskFailure>> {
      return executeTurn(ctx, buildCombinedPrompt(`${ctx.systemPrompt}${describeProjectFolder(ctx)}`, ctx.userPrompt))
    },
    resume(
      ctx: DriverRunContext,
      sessionId: string,
      feedback: VerifyFeedback,
    ): Promise<Result<DriverTurnResult, TaskFailure>> {
      return executeTurn(ctx, formatVerifyFeedbackPrompt(feedback), sessionId)
    },
  }
}
