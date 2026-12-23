import type { ChildProcess } from 'node:child_process'
import type { DaemonDriverStatus } from '../protocol.ts'
import type { Result, TaskFailure, Usage } from '../types.ts'
import type { AgentDriver, DriverRunContext, DriverTurnResult, VerifyFeedback } from './types.ts'
import { execFile, spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { claudeEnvironment } from '../claude-environment.ts'
import { checkClaudeAuthentication } from '../claude-readiness.ts'
import { err, isPlainObject, ok } from '../types.ts'
import { isContentPolicyRefusal } from './errors.ts'
import { formatVerifyFeedbackPrompt, modelTierToEffort, toolBrokerEnv } from './proposals.ts'
import { finishAssistantTurn } from './review.ts'

export interface ClaudeDriverOptions {
  binary?: string
  env?: NodeJS.ProcessEnv
  spawn?: typeof spawn
  checkAuth?: typeof checkClaudeAuthentication
  checkGuard?: typeof checkPathGuard
}

const MAX_LOG_SUMMARY_CHARS = 2000
const MAX_STDERR_BYTES = 65_536

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function truncateSummary(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length <= MAX_LOG_SUMMARY_CHARS)
    return trimmed
  return `${trimmed.slice(0, MAX_LOG_SUMMARY_CHARS - 3)}...`
}

function toStringEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined)
      out[key] = value
  }
  return out
}

function quoteGuardPath(path: string): string {
  return /[\s"'`$\\]/.test(path) ? JSON.stringify(path) : path
}

function formatGuardCommand(guardScriptPath: string, guardNodePath = 'node'): string {
  return `${quoteGuardPath(guardNodePath)} ${quoteGuardPath(guardScriptPath)}`
}

const GUARD_CHECK_TIMEOUT_MS = 10_000
const GUARD_CHECK_INPUT = JSON.stringify({ tool_name: 'Read', tool_input: { file_path: '/pulld-guard-check' } })

/**
 * Runs the guard the way Claude does, against a path that it must refuse.
 * Claude blocks a tool only when its hook exits with 2, so every other result means there is no guard.
 */
export async function checkPathGuard(
  guardCommand: string,
  sandbox: DriverRunContext['sandbox'],
  env: Record<string, string>,
): Promise<Result<void, TaskFailure>> {
  const shell = { command: 'sh', args: ['-c', guardCommand], env }
  const wrapped = sandbox.wrapCommand?.(shell.command, shell.args, env) ?? shell
  const outcome = await new Promise<{ exitCode: number | null, detail: string }>((resolveOutcome) => {
    const child = execFile(wrapped.command, wrapped.args, {
      cwd: sandbox.workspaceDir,
      env: wrapped.env,
      timeout: GUARD_CHECK_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    }, (error, _stdout, stderr) => {
      resolveOutcome({ exitCode: child.exitCode, detail: stderr.trim() || (child.exitCode === null ? error?.message ?? '' : '') })
    })
    child.stdin?.on('error', () => {
      // The guard can exit before it reads its input. The exit code decides.
    })
    child.stdin?.end(GUARD_CHECK_INPUT)
  })
  if (outcome.exitCode === 2)
    return ok(undefined)
  const message = `The path guard did not refuse a forbidden path, so Claude was not started. Command: ${guardCommand}. Exit code: ${outcome.exitCode ?? 'none'}.${outcome.detail ? ` ${truncateSummary(outcome.detail)}` : ''}`
  // A daemon failure can reach a public log. Do not name the home folder there.
  return err({ _tag: 'Configuration', message: message.replaceAll(homedir(), '~') })
}

function buildGuardSettingsJson(guardCommand: string, loginFile: string | undefined): string {
  return JSON.stringify({
    // A second lock on the login, inside Claude itself. It holds even if the guard process cannot start.
    ...(loginFile ? { permissions: { deny: [`Read(/${loginFile})`] } } : {}),
    hooks: {
      PreToolUse: [
        {
          matcher: 'Read|Grep|Glob|Edit|Write',
          hooks: [
            {
              type: 'command',
              command: guardCommand,
            },
          ],
        },
      ],
    },
  })
}

/**
 * Hands Claude the token that the person set, and a settings folder of its own.
 * With that folder it never looks in the Keychain or in the home folder.
 */
export function macTokenEnv(source: NodeJS.ProcessEnv, sandbox: Pick<DriverRunContext['sandbox'], 'agentConfigDir' | 'sessionDir'>): Record<string, string> {
  return {
    CLAUDE_CODE_OAUTH_TOKEN: source.CLAUDE_CODE_OAUTH_TOKEN?.trim() ?? '',
    CLAUDE_CONFIG_DIR: join(sandbox.sessionDir ?? sandbox.agentConfigDir, 'claude'),
  }
}

function resolveMcpConfigArg(ctx: DriverRunContext): string {
  if (ctx.trustTier !== 'trusted')
    return '{"mcpServers":{}}'
  if (ctx.sandbox.mcpConfigPath && ctx.sandbox.mcpConfigPath.trim().length > 0)
    return ctx.sandbox.mcpConfigPath
  if (Object.keys(ctx.sandbox.mcps).length > 0)
    return JSON.stringify({ mcpServers: ctx.sandbox.mcps })
  return '{"mcpServers":{}}'
}

function formatToolSummary(name: string, input: unknown): string {
  if (!isPlainObject(input))
    return name
  const pathCandidate = input.file_path ?? input.path ?? input.pattern ?? input.command
  if (typeof pathCandidate === 'string' && pathCandidate.trim().length > 0)
    return truncateSummary(`${name}: ${pathCandidate.trim()}`)
  return name
}

function parseClaudeUsage(payload: Record<string, unknown>): Usage | undefined {
  const raw = isPlainObject(payload.usage) ? payload.usage : null
  if (!raw)
    return undefined
  const input = isNonNegativeInt(raw.input_tokens) ? raw.input_tokens : null
  const output = isNonNegativeInt(raw.output_tokens) ? raw.output_tokens : null
  if (input === null || output === null)
    return undefined
  const created = isNonNegativeInt(raw.cache_creation_input_tokens) ? raw.cache_creation_input_tokens : 0
  const cached = isNonNegativeInt(raw.cache_read_input_tokens) ? raw.cache_read_input_tokens : 0
  const cost = typeof payload.total_cost_usd === 'number' && Number.isFinite(payload.total_cost_usd) && payload.total_cost_usd >= 0
    ? payload.total_cost_usd
    : null
  return {
    inputTokens: input + created + cached,
    outputTokens: output,
    ...(cached > 0 ? { cachedInputTokens: cached } : {}),
    costUsd: cost,
  }
}

function classifyClaudeFailure(diagnostic: string, usage?: Usage): Result<never, TaskFailure> {
  const withUsage = usage ? { usage } : {}
  if (isContentPolicyRefusal(diagnostic))
    return err({ _tag: 'ContentPolicy', message: 'Claude refused the request under its content policy.', ...withUsage })
  if (/invalid.?api.?key|authentication|unauthorized|not logged in|login required|please (?:run.*login|log in)|oauth.*expired|\b401\b|\b403\b/i.test(diagnostic))
    return err({ _tag: 'Authorization', message: 'Claude authentication failed. Run claude auth login, then retry.', ...withUsage })
  if (/rate.?limit|usage.?limit|quota|too many requests|(?:hit|reached|exceeded).{0,60}(?:limit|budget)|credit balance|usage credits required|\b429\b/i.test(diagnostic))
    return err({ _tag: 'Capacity', message: 'Claude reached its usage limit. Retry after capacity returns.', ...withUsage })
  if (/connection|network|timed? ?out|overloaded|temporar|\b50[0234]\b|\b529\b|econn|enotfound|fetch failed/i.test(diagnostic))
    return err({ _tag: 'Transient', message: 'Claude could not complete the request. Retry the run.', ...withUsage })
  if (/unknown (?:option|flag|model)|invalid (?:option|flag|model|argument)|unrecognized option|model.*(?:unavailable|not found|not exist)|unsupported.*(?:flag|option)/i.test(diagnostic))
    return err({ _tag: 'Configuration', message: 'Claude rejected its configuration. Check the CLI version and model.', ...withUsage })
  return err({ _tag: 'Permanent', message: diagnostic.trim() || 'Claude failed to complete the turn.', ...withUsage })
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

export function createClaudeDriver(options: ClaudeDriverOptions = {}): AgentDriver {
  const binary = options.binary ?? 'claude'
  const baseEnv = options.env ?? process.env
  const spawnProcess = options.spawn ?? spawn
  const checkAuth = options.checkAuth ?? checkClaudeAuthentication
  const checkGuard = options.checkGuard ?? checkPathGuard

  const executeTurn = async (
    ctx: DriverRunContext,
    prompt: string,
    resumeSessionId?: string,
  ): Promise<Result<DriverTurnResult, TaskFailure>> => {
    if (ctx.signal.aborted)
      return err({ _tag: 'Permanent', message: 'Claude turn was cancelled before starting.' })

    const model = ctx.model ?? ctx.job.model
    const tools = ctx.trustTier === 'trusted'
      ? 'Read,Grep,Glob,Edit,Write,Bash'
      : 'Read,Grep,Glob'
    const disallowedTools = ctx.trustTier === 'trusted'
      ? 'WebFetch,WebSearch'
      : 'Bash,Edit,Write,WebFetch,WebSearch'

    const args: string[] = [
      '--print',
      '--output-format',
      'stream-json',
      '--verbose',
      '--strict-mcp-config',
      '--mcp-config',
      resolveMcpConfigArg(ctx),
      '--disable-slash-commands',
      '--setting-sources',
      '',
      '--tools',
      tools,
      '--disallowedTools',
      disallowedTools,
    ]

    if (ctx.trustTier === 'trusted') {
      const mcpNames = Object.keys(ctx.sandbox.mcps)
      if (mcpNames.length > 0)
        args.push('--allowedTools', mcpNames.map(name => `mcp__${name}__*`).join(','))
    }

    if (model && model.trim().length > 0)
      args.push('--model', model.trim())
    const effort = modelTierToEffort(ctx.job.modelTier)
    if (effort)
      args.push('--effort', effort)
    if (ctx.job.limits.maxTurns !== undefined)
      args.push('--max-turns', String(ctx.job.limits.maxTurns))
    if (resumeSessionId !== undefined && resumeSessionId.trim().length > 0)
      args.push('--resume', resumeSessionId.trim())
    const guardScriptPath = ctx.sandbox.guardScriptPath?.trim()
    const guardCommand = guardScriptPath ? formatGuardCommand(guardScriptPath, ctx.sandbox.guardNodePath) : undefined
    if ((ctx.sandbox.loginFile || ctx.sandbox.macLogin) && !guardCommand)
      return err({ _tag: 'Configuration', message: 'Claude was not started, because no path guard protects your login.' })
    if (guardCommand)
      args.push('--settings', buildGuardSettingsJson(guardCommand, ctx.sandbox.loginFile))
    if (!resumeSessionId && ctx.systemPrompt.trim().length > 0)
      args.push('--append-system-prompt', ctx.systemPrompt)

    const env: Record<string, string> = {
      ...toStringEnv(claudeEnvironment(baseEnv)),
      ...toolBrokerEnv(ctx),
      CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      // The prompt can quote a stranger. Claude replaces "@/path" in it with that file, before any guard runs.
      CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1',
      CLAUDE_CODE_DISABLE_ATTACHMENTS: '1', // Versions before 2.1.299 know only this one.
      ...(ctx.sandbox.macLogin === 'token' ? macTokenEnv(baseEnv, ctx.sandbox) : {}),
    }

    if (guardCommand) {
      const guarded = await checkGuard(guardCommand, ctx.sandbox, env)
      if (guarded._tag === 'Err')
        return guarded
      if (ctx.signal.aborted)
        return err({ _tag: 'Permanent', message: 'Claude turn was cancelled before starting.' })
    }

    const wrapped = ctx.sandbox.wrapCommand
      ? ctx.sandbox.wrapCommand(binary, args, env)
      : { command: binary, args, env }

    let sessionId: string | undefined = resumeSessionId
    let resultText: string | undefined
    let usage: Usage | undefined
    let isError = false
    const assistantTextParts: string[] = []
    const textDeltas: string[] = []
    const errorLines: string[] = []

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

      if (typeof parsed.session_id === 'string' && parsed.session_id.trim().length > 0)
        sessionId = parsed.session_id.trim()

      if (parsed.type === 'assistant' && isPlainObject(parsed.message) && Array.isArray(parsed.message.content)) {
        // Claude sends quota notices as synthetic assistant text before the final result.
        if (parsed.error === 'rate_limit' && parsed.message.model === '<synthetic>') {
          isError = true
          errorLines.push('Claude rate limit')
          return
        }
        const message: string[] = []
        for (const block of parsed.message.content) {
          if (!isPlainObject(block) || typeof block.type !== 'string')
            continue
          if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim().length > 0) {
            ctx.onEvent({ type: 'agent.log', stream: 'thought', summary: truncateSummary(block.thinking) })
          }
          else if (block.type === 'tool_use' && typeof block.name === 'string' && block.name.trim().length > 0) {
            ctx.onEvent({ type: 'agent.log', stream: 'tool', summary: formatToolSummary(block.name.trim(), block.input) })
          }
          else if (block.type === 'text' && typeof block.text === 'string') {
            message.push(block.text)
            if (block.text.trim())
              ctx.onEvent({ type: 'agent.log', stream: 'text', summary: truncateSummary(block.text) })
          }
        }
        if (message.length)
          assistantTextParts.push(message.join(''))
        return
      }

      const event = parsed.type === 'stream_event' && isPlainObject(parsed.event) ? parsed.event : parsed
      if (event.type === 'content_block_delta' && isPlainObject(event.delta)) {
        if (event.delta.type === 'thinking_delta' && typeof event.delta.thinking === 'string' && event.delta.thinking.trim().length > 0) {
          ctx.onEvent({ type: 'agent.log', stream: 'thought', summary: truncateSummary(event.delta.thinking) })
        }
        else if (event.delta.type === 'text_delta' && typeof event.delta.text === 'string') {
          textDeltas.push(event.delta.text)
          if (event.delta.text.trim())
            ctx.onEvent({ type: 'agent.log', stream: 'text', summary: truncateSummary(event.delta.text) })
        }
        return
      }

      if (parsed.type === 'result') {
        const parsedUsage = parseClaudeUsage(parsed)
        if (parsedUsage)
          usage = parsedUsage
        if (typeof parsed.result === 'string') {
          if (parsed.is_error === true) {
            if (parsed.result.trim().length > 0)
              errorLines.push(parsed.result.trim())
          }
          else {
            if (resultText)
              assistantTextParts.push(resultText)
            resultText = parsed.result
          }
        }
        if (parsed.is_error === true)
          isError = true
        if (Array.isArray(parsed.errors)) {
          for (const item of parsed.errors) {
            if (typeof item === 'string' && item.trim().length > 0)
              errorLines.push(item.trim())
          }
        }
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
          cwd: ctx.sandbox.workspaceDir,
          env: wrapped.env,
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      }
      catch {
        resolveOutcome({ _tag: 'Unavailable', message: `Cannot start Claude binary "${wrapped.command}".` })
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
          settle({ _tag: 'Unavailable', message: `Cannot start Claude binary "${wrapped.command}".` })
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
        child.stdin?.end(prompt)
    })

    if (outcome._tag === 'Unavailable')
      return err({ _tag: 'Configuration', message: outcome.message })
    if (outcome._tag === 'Stopped') {
      return outcome.reason === 'timeout'
        ? err({ _tag: 'Transient', message: 'Claude turn timed out.' })
        : err({ _tag: 'Permanent', message: 'Claude turn was cancelled.' })
    }

    if (outcome.exitCode !== 0 || isError) {
      const diagnostic = [...errorLines, outcome.stderr].filter(Boolean).join('\n')
      return classifyClaudeFailure(diagnostic, usage)
    }

    return finishAssistantTurn(ctx, {
      ...(sessionId !== undefined ? { sessionId } : {}),
      finalText: (resultText ?? assistantTextParts.join('\n')).trim(),
      ...(usage !== undefined ? { usage } : {}),
    }, textDeltas.length ? [...assistantTextParts, textDeltas.join('')] : assistantTextParts)
  }

  return {
    id: 'claude',
    async probe(signal?: AbortSignal): Promise<DaemonDriverStatus> {
      if (signal?.aborted)
        return { kind: 'claude', id: 'claude', ready: false, detail: 'Probe cancelled.' }
      const auth = await checkAuth({ command: binary, env: baseEnv })
      if (auth._tag === 'Ok')
        return { kind: 'claude', id: 'claude', ready: true, detail: 'Authenticated.' }
      return { kind: 'claude', id: 'claude', ready: false, detail: auth.error.message }
    },
    run(ctx: DriverRunContext): Promise<Result<DriverTurnResult, TaskFailure>> {
      return executeTurn(ctx, ctx.userPrompt)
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
