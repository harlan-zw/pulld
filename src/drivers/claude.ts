import type { ChildProcess } from 'node:child_process'
import type { DaemonDriverStatus, ReviewFindingProposal } from '../protocol.ts'
import type { Result, TaskFailure, Usage } from '../types.ts'
import type { AgentDriver, DriverRunContext, DriverTurnResult, VerifyFeedback } from './types.ts'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, symlink } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import { claudeEnvironment, claudeLoginPath, claudeReviewFolders } from '../claude-environment.ts'
import { checkClaudeAuthentication, renewClaudeLogin } from '../claude-readiness.ts'
import { withExplicitGitFolders } from '../git-folders.ts'
import { markPartialReview, UNCONFIRMED } from '../partial-review.ts'
import { redactSecrets } from '../scrubber.ts'
import { hasOwnLogins, isInOuterSandbox } from '../service-logins.ts'
import { err, isPlainObject, ok } from '../types.ts'
import { CODE_REVIEW_COMMAND, createReviewTranscript, describeEarlyEnd, isOnlyUnconfirmed, leftOutSmaller, nameEarlyEnd, readFinishedReview, readMainError, readUnfinishedReview } from './claude-code-review.ts'
import { hideHomeFolder, isContentPolicyRefusal, isMinuteLimit } from './errors.ts'
import { formatVerifyFeedbackPrompt, modelTierToEffort, toolBrokerEnv } from './proposals.ts'
import { finishAssistantTurn } from './review.ts'
import { closeOtherFiles, findStartCommand, homeFolders } from './start-folder.ts'

export interface ClaudeDriverOptions {
  binary?: string
  env?: NodeJS.ProcessEnv
  spawn?: typeof spawn
  checkAuth?: typeof checkClaudeAuthentication
  renewLogin?: typeof renewClaudeLogin
  renewalIntervalMs?: number
  checkGuard?: typeof checkPathGuard
}

const MAX_LOG_SUMMARY_CHARS = 2000
const MAX_STDERR_BYTES = 65_536
const MAX_SHOWN_ANSWER_CHARS = 8000
/** How long Claude gets to print what its reviewer found, after we ask it to stop. It needs well under a second. */
const STOP_ANSWER_MS = 5000
/** Claude Code renews a login when less than 5 minutes are left, also for us. */
const RENEWAL_INTERVAL_MS = 2 * 60_000

/** Text of the agent for a person. Keys go first, because a cut can leave a part of one that no pattern knows. */
const toShownText = (text: string): string => redactSecrets(text).trim().slice(0, MAX_SHOWN_ANSWER_CHARS)

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Removes Base64 text that holds an Anthropic token, at each of its three alignments. Plain tokens are scrubbed later. */
function hideEncodedTokens(text: string): string {
  return text.replace(/[\w+/=-]{12,}/g, run => /c2stYW50L|NrLWFudC|zay1hbnQt/.test(run) ? '[redacted]' : run)
}

function truncateSummary(text: string): string {
  const trimmed = hideEncodedTokens(text.trim())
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
  return /^[\w./-]+$/.test(path) ? path : `'${path.replaceAll('\'', '\'\\\'\'')}'`
}

function formatGuardCommand(guardScriptPath: string, guardNodePath: string): string {
  return `${quoteGuardPath(guardNodePath)} ${quoteGuardPath(guardScriptPath)}`
}

const GUARD_CHECK_TIMEOUT_MS = 10_000
const GUARD_CHECK_PATH = '/pulld-guard-check'

/**
 * Runs the guard the way Claude does, against a path that it must refuse.
 * The exit code is not enough, because a shell also exits with 2 when it cannot read the command.
 */
export async function checkPathGuard(
  guardCommand: string,
  sandbox: DriverRunContext['sandbox'],
  env: Record<string, string>,
): Promise<Result<void, TaskFailure>> {
  const shell = { command: 'sh', args: ['-c', guardCommand], env }
  const wrapped = sandbox.wrapCommand?.(shell.command, shell.args, env) ?? shell
  const outcome = await new Promise<{ exitCode: number | null, stderr: string, failure: string }>((resolveOutcome) => {
    const child = execFile(wrapped.command, wrapped.args, {
      cwd: sandbox.workspaceDir,
      env: wrapped.env,
      timeout: GUARD_CHECK_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    }, (error, _stdout, stderr) => {
      const failure = error?.killed ? 'It timed out.' : child.exitCode === null ? error?.message ?? '' : ''
      resolveOutcome({ exitCode: child.exitCode, stderr: stderr.trim(), failure })
    })
    child.stdin?.on('error', () => {
      // The guard can exit before it reads its input. The result decides.
    })
    child.stdin?.end(JSON.stringify({ tool_name: 'Read', tool_input: { file_path: GUARD_CHECK_PATH } }))
  })
  if (outcome.exitCode === 2 && outcome.stderr.includes(`Blocked path outside workspace: ${GUARD_CHECK_PATH}`))
    return ok(undefined)
  const detail = truncateSummary([outcome.failure, outcome.stderr].filter(Boolean).join(' '))
  return err({
    _tag: 'Configuration',
    message: hideHomeFolder(`Command: ${guardCommand} Exit code: ${outcome.exitCode ?? 'none'}.${detail ? ` ${detail}` : ''}`),
  })
}

/** The hook runs in the reviewed repository, so a relative PATH entry could pick a program from it. */
function findNodeOnPath(path = ''): string | undefined {
  return path.split(delimiter).filter(isAbsolute).map(folder => join(folder, 'node')).find(existsSync)
}

/** Picks a command that runs the guard. Some installs of Node.js work only through `node` on PATH. */
async function findGuardCommand(
  guardScriptPath: string,
  ctx: DriverRunContext,
  env: Record<string, string>,
  check: typeof checkPathGuard,
): Promise<Result<string, TaskFailure>> {
  const failures: string[] = []
  const { guardNodePath } = ctx.sandbox
  // A Docker image names its own `node`. The PATH of this machine says nothing about it.
  const nodes = guardNodePath === 'node' ? [guardNodePath] : [guardNodePath, findNodeOnPath(env.PATH)].filter(node => node !== undefined)
  for (const node of new Set(nodes)) {
    const command = formatGuardCommand(guardScriptPath, node)
    const checked = await check(command, ctx.sandbox, env)
    if (checked._tag === 'Ok')
      return ok(command)
    failures.push(checked.error.message)
  }
  return err({ _tag: 'Configuration', message: `The path guard did not refuse a forbidden path, so Claude was not started. ${failures.join(' ') || 'No Node.js was found to run it.'}` })
}

/** Makes the config folder of a review. The next turn of the same job finds it again. */
async function prepareReviewFolders(ctx: DriverRunContext, login: string): Promise<ReturnType<typeof claudeReviewFolders>> {
  const folders = claudeReviewFolders(ctx.sandbox.agentConfigDir, ctx.trustTier === 'trusted')
  await Promise.all([folders.home, ...folders.write].map(path => mkdir(path, { recursive: true, mode: 0o700 })))
  await symlink(login, folders.link).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST')
      throw error
  })
  // Else Claude would renew the login here, and the service would keep the old one, which Anthropic then refuses.
  await chmod(folders.config, 0o500)
  return folders
}

/** Without this, nobody could delete the folder of the job. */
async function openReviewFolders(ctx: DriverRunContext): Promise<void> {
  await chmod(claudeReviewFolders(ctx.sandbox.agentConfigDir).config, 0o700).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT')
      throw error
  })
}

function buildSettingsJson(loginFiles: readonly string[], guardCommand: string | undefined): string {
  return JSON.stringify({
    // A second lock on the login, inside Claude itself. The path is a pattern there, so "?" stands for its special characters.
    permissions: { deny: loginFiles.map(file => `Read(/${file.replace(/[\\[\]]/g, '?')})`) },
    ...(guardCommand
      ? {
          hooks: {
            PreToolUse: [
              {
                matcher: 'Read|Grep|Glob|Edit|Write',
                // Without onFailure, Claude Code runs the tool when the hook crashes. Versions before 2.1.295 ignore it.
                hooks: [{ type: 'command', command: guardCommand, onFailure: 'block' }],
              },
            ],
          },
        }
      : {}),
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

const MAX_LIMIT_WINDOW_MS = 40 * 24 * 60 * 60 * 1000

/** Claude reports the reset time in Unix seconds. A time outside a billing month is a mistake, so nobody waits for it. */
function parseLimitReset(resetsAt: unknown): string | undefined {
  if (!isNonNegativeInt(resetsAt))
    return undefined
  const wait = resetsAt * 1000 - Date.now()
  return wait > 0 && wait < MAX_LIMIT_WINDOW_MS ? new Date(resetsAt * 1000).toISOString() : undefined
}

const isLimitNotice = (text: string): boolean => /(?:hit|reached) your .{0,60}limit/i.test(text) && !isMinuteLimit(text)

function classifyClaudeFailure(diagnostic: string, usage?: Usage, limit?: { retryAt?: string }): Result<never, TaskFailure> {
  const withUsage = usage ? { usage } : {}
  if (limit)
    return err({ _tag: 'Capacity', message: 'Claude reached its usage limit. Retry after capacity returns.', ...limit, limitConfirmed: true, ...withUsage })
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

/**
 * macOS cannot end a program together with the one that started it. After a crash of Pulldemon, Claude
 * would go on, on the person's plan. Pulldemon holds the other end of descriptor 3. When that closes,
 * this ends Claude and everything that it started. `exec` keeps one process for Claude and its group.
 */
const END_WITH_PULLDEMON = '(read -r _ <&3; kill -s KILL -- "-$$") </dev/null >/dev/null 2>&1 & exec 3<&-; exec "$@"'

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
  const renewLogin = options.renewLogin ?? renewClaudeLogin
  let renewal: Promise<void> | undefined
  /** All jobs wait for the same renewal, because the server takes the old login only once. */
  const renewOnce = (): Promise<void> => renewal ??= renewLogin({ command: binary, env: baseEnv }).finally(() => {
    renewal = undefined
  })
  /** A cancelled job waits no longer, but the renewal goes on, and `finish` waits for its end. */
  const renewBeforeJob = (signal: AbortSignal): Promise<void> => Promise.race([
    renewOnce(),
    new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })),
  ])
  const checkGuard = options.checkGuard ?? checkPathGuard

  const runTurn = async (
    ctx: DriverRunContext,
    prompt: string,
    resumeSessionId?: string,
    /** Runs Claude Code's own review command. It has its own reviewer, whose text is forwarded to us. */
    ownReview = false,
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
      ...(ownReview ? ['--forward-subagent-text', '--include-hook-events', '--input-format', 'stream-json'] : ['--disable-slash-commands']),
      '--setting-sources',
      '',
      '--tools',
      tools,
      '--disallowedTools',
      disallowedTools,
    ]

    if (ctx.trustTier === 'trusted') {
      // `--tools` only offers a tool. With `--print` nobody can answer a question, so Claude refuses each use that nothing allows.
      // A shell could write a hook into a folder that the service shares with its owner, so there Claude only suggests a patch.
      const sharesLogin = isInOuterSandbox(baseEnv) && !hasOwnLogins(baseEnv)
      const allowed = [...(sharesLogin ? [] : ['Edit', 'Write', 'Bash']), ...Object.keys(ctx.sandbox.mcps).map(name => `mcp__${name}__*`)]
      if (allowed.length > 0)
        args.push('--allowedTools', allowed.join(','))
    }

    if (model && model.trim().length > 0)
      args.push('--model', model.trim())
    // We measured the own review at this effort. A person's default can be much slower.
    const effort = modelTierToEffort(ctx.job.modelTier) ?? (ownReview ? 'medium' : undefined)
    if (effort)
      args.push('--effort', effort)
    if (ctx.job.limits.maxTurns !== undefined)
      args.push('--max-turns', String(ctx.job.limits.maxTurns))
    if (resumeSessionId !== undefined && resumeSessionId.trim().length > 0)
      args.push('--resume', resumeSessionId.trim())
    if (!resumeSessionId && !ownReview && ctx.systemPrompt.trim().length > 0)
      args.push('--append-system-prompt', ctx.systemPrompt)

    const login = ctx.sandbox.loginFile ?? claudeLoginPath(baseEnv)
    let own: ReturnType<typeof claudeReviewFolders> | undefined
    if (ctx.sandbox.closesFiles || ctx.sandbox.loginIsReadOnly || (hasOwnLogins(baseEnv) && !ctx.sandbox.wrapCommand)) {
      // The review can only read the login, so renew one that is too old before it starts.
      await renewBeforeJob(ctx.signal)
      if (ctx.signal.aborted)
        return err({ _tag: 'Permanent', message: 'Claude turn was cancelled before starting.' })
      const auth = await checkAuth({ command: binary, env: baseEnv })
      if (auth._tag === 'Err' && auth.error._tag === 'Authorization')
        return err({ _tag: 'Authorization', message: 'Claude authentication failed. Run claude auth login, then retry.' })
      own = await prepareReviewFolders(ctx, login)
    }

    const outsideEnv = toStringEnv(claudeEnvironment(baseEnv))
    const env = withExplicitGitFolders({
      ...outsideEnv,
      ...(own ? { ...homeFolders(own.home), CLAUDE_CONFIG_DIR: own.config, TMPDIR: own.tmp, CLAUDE_CODE_TMPDIR: own.tmp } : {}),
      ...toolBrokerEnv(ctx),
      CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      // Keep the prompt as plain text. Versions before 2.1.299 know only the second name.
      CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1',
      CLAUDE_CODE_DISABLE_ATTACHMENTS: '1',
      ...(ctx.sandbox.macLogin === 'token' ? macTokenEnv(baseEnv, ctx.sandbox) : {}),
    })

    const guardScriptPath = ctx.sandbox.guardScriptPath?.trim()
    if ((ctx.sandbox.loginFile || ctx.sandbox.macLogin) && !guardScriptPath)
      return err({ _tag: 'Configuration', message: 'Claude was not started, because no path guard protects your login.' })
    const guard = guardScriptPath ? await findGuardCommand(guardScriptPath, ctx, env, checkGuard) : undefined
    if (guard?._tag === 'Err')
      return guard
    if (ctx.signal.aborted)
      return err({ _tag: 'Permanent', message: 'Claude turn was cancelled before starting.' })
    args.push('--settings', buildSettingsJson([login, ...(own ? [own.link] : [])], guard?.value))

    const wrapped = ctx.sandbox.wrapCommand
      ? ctx.sandbox.wrapCommand(binary, args, env)
      : own && ctx.sandbox.closesFiles
        ? { ...await closeOtherFiles(ctx, binary, args, env, { login, write: own.write, work: ctx.trustTier === 'trusted' ? [ctx.sandbox.workspaceDir, own.home, own.tmp] : [], outsideEnv, ...(ctx.sandbox.guardNodePath ? { guardNodePath: ctx.sandbox.guardNodePath } : {}) }), env }
        : own
          ? { command: await findStartCommand(binary, outsideEnv), args, env }
          : { command: binary, args, env }

    let sessionId: string | undefined = resumeSessionId
    let resultText: string | undefined
    let usage: Usage | undefined
    let limitReset: string | undefined
    let limitRejected = false
    let limitConfirmed = false
    let isError = false
    const assistantTextParts: string[] = []
    const transcript = createReviewTranscript()
    let resultKind: unknown
    /** An error that Claude Code names in the main turn only, after its reviewer ended. */
    let mainError: string | undefined
    let version: string | undefined
    const textDeltas: string[] = []
    const errorLines: string[] = []

    let onResult: (() => void) | undefined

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

      // The only sign of work during its own review: the path guard runs before each look at the code.
      if (ownReview && parsed.subtype === 'hook_started' && parsed.hook_event === 'PreToolUse' && typeof parsed.hook_name === 'string') {
        ctx.onEvent({ type: 'agent.log', stream: 'tool', summary: truncateSummary(parsed.hook_name.replace('PreToolUse:', '')) })
        return
      }

      if (parsed.type === 'rate_limit_event') {
        // This event proves nothing, because Claude goes on with paid extra usage. It only knows the reset time.
        const info = parsed.rate_limit_info
        limitRejected = isPlainObject(info) && info.status === 'rejected'
        limitReset = limitRejected && isPlainObject(info) ? parseLimitReset(info.resetsAt) : undefined
        return
      }

      if (typeof parsed.claude_code_version === 'string')
        version = parsed.claude_code_version

      const isAboutReview = ownReview && Boolean(parsed.parent_tool_use_id)
      if (isAboutReview)
        transcript.take(parsed)

      if (parsed.type === 'assistant' && isPlainObject(parsed.message) && Array.isArray(parsed.message.content)) {
        // Claude sends quota notices as synthetic assistant text before the final result.
        if (parsed.error === 'rate_limit' && parsed.message.model === '<synthetic>') {
          isError = true
          limitConfirmed = !isMinuteLimit(JSON.stringify(parsed.message.content))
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
          else if (block.type === 'tool_use' && !isAboutReview && typeof block.name === 'string' && block.name.trim().length > 0) {
            ctx.onEvent({ type: 'agent.log', stream: 'tool', summary: formatToolSummary(block.name.trim(), block.input) })
          }
          else if (block.type === 'text' && typeof block.text === 'string') {
            message.push(hideEncodedTokens(block.text))
            if (block.text.trim())
              ctx.onEvent({ type: 'agent.log', stream: 'text', summary: truncateSummary(block.text) })
          }
        }
        if (ownReview && !isAboutReview && parsed.error)
          mainError = message.join('').trim() || undefined
        if (message.length && !isAboutReview)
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
        onResult?.()
        resultKind = parsed.subtype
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
            resultText = hideEncodedTokens(parsed.result)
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
        const options = { cwd: ctx.sandbox.workspaceDir, env: wrapped.env, detached: true }
        child = ctx.sandbox.macLogin
          ? spawnProcess('/bin/sh', ['-c', END_WITH_PULLDEMON, 'sh', wrapped.command, ...wrapped.args], { ...options, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] })
          : spawnProcess(wrapped.command, wrapped.args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] })
      }
      catch {
        resolveOutcome({ _tag: 'Unavailable', message: `Cannot start Claude binary "${wrapped.command}".` })
        return
      }

      if (typeof child.pid === 'number')
        ctx.onProcess?.(child.pid)
      const lifeline = child.stdio?.[3]
      lifeline?.on('error', () => {
        // The helper of `END_WITH_PULLDEMON` can end first, together with Claude.
      })
      // Lets that helper go. Without this, the output never closes.
      child.once('exit', () => lifeline?.destroy())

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
        clearInterval(renewalTimer)
        clearTimeout(killTimer)
        clearTimeout(finishTimer)
        ctx.signal.removeEventListener('abort', onAbort)
        resolveOutcome(result)
      }

      const writeLine = (line: object): void => {
        child.stdin?.write(`${JSON.stringify(line)}\n`)
      }

      const kill = (reason: 'cancelled' | 'timeout'): void => {
        killProcessGroup(child, 'SIGTERM')
        killTimer = setTimeout(killProcessGroup, 100, child, 'SIGKILL')
        killTimer.unref()
        finishTimer = setTimeout(() => {
          killProcessGroup(child, 'SIGKILL')
          settle({ _tag: 'Stopped', reason })
        }, 1500)
        finishTimer.unref()
      }

      const stop = (reason: 'cancelled' | 'timeout'): void => {
        // A person who stops the review does not wait for the answer that we asked Claude for.
        if (settled || stopped === 'cancelled' || (stopped && reason !== 'cancelled'))
          return
        clearTimeout(killTimer)
        clearTimeout(finishTimer)
        stopped = reason
        // Claude keeps the messages of its own reviewer until the end. When asked to stop, it prints them all.
        if (ownReview && reason === 'timeout') {
          writeLine({ type: 'control_request', request_id: 'time-ran-out', request: { subtype: 'interrupt' } })
          killTimer = setTimeout(kill, STOP_ANSWER_MS, reason)
          killTimer.unref()
          return
        }
        kill(reason)
      }

      const onAbort = (): void => stop('cancelled')
      const timeoutMs = Math.max(1, ctx.job.limits.timeoutSec) * 1000
      const timeoutTimer = setTimeout(stop, timeoutMs, 'timeout')
      timeoutTimer.unref()
      // Claude renews a login only in its last minutes, and this one cannot save it. It takes the one that we renew, through its link.
      const renewalTimer = own && !ctx.sandbox.wrapCommand
        ? setInterval(() => void renewOnce(), options.renewalIntervalMs ?? RENEWAL_INTERVAL_MS)
        : undefined
      renewalTimer?.unref()
      ctx.signal.addEventListener('abort', onAbort, { once: true })

      child.stdout?.on('data', (chunk: Buffer | string) => {
        if (stopped && !(ownReview && stopped === 'timeout'))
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

      if (ctx.signal.aborted) {
        stop('cancelled')
      }
      else if (ownReview) {
        // Input stays open, so that we can ask Claude to stop. It exits when we close it.
        onResult = () => child.stdin?.end()
        writeLine({ type: 'user', message: { role: 'user', content: prompt } })
      }
      else {
        child.stdin?.end(prompt)
      }
    })

    const report = (findings: ReviewFindingProposal[], partialReason?: string, words = ''): Result<DriverTurnResult, TaskFailure> => {
      const review = { type: 'post_review' as const, prNumber: ctx.job.repo.prNumber ?? 0, event: 'COMMENT' as const, body: toShownText(words), findings, comments: [] }
      return ok({
        ...(sessionId !== undefined ? { sessionId } : {}),
        finalText: '',
        proposals: [partialReason ? markPartialReview(review, partialReason) : review],
        ...(usage !== undefined ? { usage } : {}),
      })
    }

    if (outcome._tag === 'Unavailable')
      return err({ _tag: 'Configuration', message: outcome.message })
    if (outcome._tag === 'Stopped') {
      if (outcome.reason === 'cancelled')
        return err({ _tag: 'Permanent', message: 'Claude turn was cancelled.' })
      const { findings } = readUnfinishedReview(transcript, ctx.sandbox.workspaceDir, false)
      if (findings.length > 0)
        return report(findings, describeEarlyEnd('Time ran out', transcript.firstList !== undefined))
      const notes = toShownText(transcript.texts.at(-1) ?? '')
      return err({ _tag: 'Transient', outOfTime: true, message: `Claude turn timed out.${notes && !notes.includes('```') ? ` Its notes so far:\n\n${notes}` : ''}`, ...(usage ? { usage } : {}) })
    }

    const isNormalEnd = outcome.exitCode === 0 && !isError && resultKind === 'success'
    const { lastReply, firstList, hasReadPatch } = transcript
    const notice = transcript.notice ?? mainError ?? readMainError(resultText ?? '', transcript)
    if (ownReview) {
      const finished = isNormalEnd && notice === undefined ? readFinishedReview(resultText ?? '', transcript, ctx.sandbox.workspaceDir) : undefined
      if (finished)
        return report(finished.findings, undefined, finished.words)
      const { findings, words } = readUnfinishedReview(transcript, ctx.sandbox.workspaceDir, isNormalEnd)
      if (isNormalEnd && notice === undefined && isOnlyUnconfirmed(resultText ?? '', transcript, ctx.sandbox.workspaceDir))
        return report(findings, `${UNCONFIRMED}${version ? ` This was Claude Code ${version}.` : ''}`, words || (findings.length === 0 ? resultText : ''))
      if (findings.length > 0) {
        const failure = notice === undefined ? undefined : classifyClaudeFailure(notice)
        const cause = nameEarlyEnd(notice, failure?._tag === 'Err' ? failure.error._tag : undefined)
        const isUnknownEnd = isNormalEnd && notice === undefined && firstList === undefined && lastReply !== undefined
        return report(findings, isUnknownEnd
          ? `${hasReadPatch ? 'Claude ended its review in a way that Pulldemon does not know' : 'Claude did not read the change itself'}, so some of these problems may be wrong and others may be missing.`
          : describeEarlyEnd(cause, firstList !== undefined), words)
      }
    }

    if (ownReview && /unknown option/i.test(outcome.stderr))
      return err({ _tag: 'Configuration', message: 'Your Claude Code is too old for this review. Run "claude update", then try again.' })

    if (outcome.exitCode !== 0 || isError) {
      const diagnostic = [...errorLines, outcome.stderr].filter(Boolean).join('\n')
      return classifyClaudeFailure(diagnostic, usage, limitConfirmed ? { ...(limitReset ? { retryAt: limitReset } : {}) } : undefined)
    }

    if (ownReview) {
      // The command runs apart from the main turn, so a limit or an ended login arrives here as plain text.
      // Only Claude Code itself can have written it when it gave a notice, or when its reviewer wrote nothing.
      const said = notice ?? resultText ?? ''
      if (notice !== undefined || transcript.texts.length === 0) {
        const limit = limitRejected && isLimitNotice(said) ? { ...(limitReset ? { retryAt: limitReset } : {}) } : undefined
        const failure = classifyClaudeFailure(said, usage, limit)
        if (failure._tag === 'Err' && failure.error._tag !== 'Permanent')
          return failure
      }
      const cause = firstList !== undefined
        ? `Claude Code found no ${leftOutSmaller(firstList) ? 'important ' : ''}problem at first, but its second look at the change did not finish.`
        : notice !== undefined || lastReply === undefined
          ? 'Claude Code stopped before it finished the review.'
          : hasReadPatch ? 'Claude Code ended its review in a way that Pulldemon does not know, so this is not a finished review.' : 'Claude Code did not read the change, so this is not a review. Run it again.'
      const shown = toShownText(notice ?? (firstList === undefined ? said || transcript.texts.at(-1) : readUnfinishedReview(transcript, ctx.sandbox.workspaceDir, isNormalEnd).words) ?? '')
      return err({ _tag: 'Permanent', message: `${cause}${shown && ` It said:\n\n${shown}`}`, ...(usage ? { usage } : {}) })
    }

    return finishAssistantTurn(ctx, {
      ...(sessionId !== undefined ? { sessionId } : {}),
      finalText: (resultText ?? assistantTextParts.join('\n')).trim(),
      ...(usage !== undefined ? { usage } : {}),
    }, textDeltas.length ? [...assistantTextParts, hideEncodedTokens(textDeltas.join(''))] : assistantTextParts)
  }

  const executeTurn: typeof runTurn = (ctx, ...rest) => runTurn(ctx, ...rest).finally(() => openReviewFolders(ctx))

  return {
    id: 'claude',
    finish: async () => renewal,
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
    async review(ctx: DriverRunContext): Promise<Result<DriverTurnResult, TaskFailure>> {
      return ctx.trustTier === 'trusted'
        ? err({ _tag: 'Configuration', message: 'Claude Code\'s own review runs only without a shell.' })
        : executeTurn(ctx, CODE_REVIEW_COMMAND, undefined, true)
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
