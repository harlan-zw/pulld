import type { ChildProcess } from 'node:child_process'
import type { McpServerConfig } from '../profile.ts'
import type { DaemonDriverStatus } from '../protocol.ts'
import type { Result, TaskFailure, Usage } from '../types.ts'
import type { CodexCommand, CodexLock } from './codex-login.ts'
import type { AgentDriver, DriverRunContext, DriverSandboxPaths, DriverTurnResult, VerifyFeedback } from './types.ts'
import { execFile, spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeStartFolder as startFolder } from '../claude-readiness.ts'
import { withExplicitGitFolders } from '../git-folders.ts'
import { findProgram, installReadOnlyConfigOnceSync } from '../sandbox.ts'
import { err, isPlainObject, ok } from '../types.ts'
import { startCodexFilesMcpServer } from './codex-files-mcp.ts'
import { CODEX_TOO_OLD, codexHome, endWithParent, holdCodexLogin, prepareCodexLogin, readCodexRetryTime } from './codex-login.ts'
import { isOffline } from './codex-network.ts'
import { applyCodexNoShellEnv, buildCodexNoShellArgs, CODEX_NO_SHELL_PROMPT_HINT, probeCodexNoShell } from './codex-noshell.ts'
import { isContentPolicyRefusal, isRequestLimit } from './errors.ts'
import { formatVerifyFeedbackPrompt, modelTierToEffort, toolBrokerEnv } from './proposals.ts'
import { finishAssistantTurn } from './review.ts'

export type WrapProbe = (folder: string, ...command: Parameters<NonNullable<DriverSandboxPaths['wrapCommand']>>) => ReturnType<NonNullable<DriverSandboxPaths['wrapCommand']>>

export interface CodexDriverOptions {
  binary?: string
  env?: NodeJS.ProcessEnv
  spawn?: typeof spawn
  /** True when the daemon runs jobs inside a per-job OS sandbox (where operator ~/.codex/auth.json is never mounted or copied). */
  sandboxed?: boolean
  /** True only when `decideProviderAccess` allows the person's own login, and there is no API key. */
  planLogin?: boolean
  /** Puts a command into the sandbox that a review would get, with this folder, so the probe tests what the review needs. */
  wrapProbe?: WrapProbe
  /** Optional override for the fail-closed no-shell self-probe used to decide `'untrusted'` eligibility. */
  probeNoShell?: (command: CodexCommand, signal?: AbortSignal) => Promise<Result<void, string>>
  /** When true (e.g. local `--unsafe-no-sandbox` readiness), skip spawning `codex exec` during `probe()` and fail closed to `['trusted']`. */
  skipNoShellProbe?: boolean
  probeTimeoutMs?: number
  networkPatienceMs?: number
}

const MAX_LOG_SUMMARY_CHARS = 2000
const MAX_STDERR_BYTES = 65_536
const PROBE_TIMEOUT_MS = 10_000
/** How long Codex may be silent on a computer without a network, before the review says so. */
const NETWORK_PATIENCE_MS = 25_000
export const CODEX_SIGNED_OUT = 'Codex is not signed in.'
export const CODEX_KEY_READS_NOTHING = 'With an API key, Codex cannot read files on this system, because its own sandbox does not start inside the Pulldemon sandbox.'

/** An untrusted job uses only our instructions and settings. Newer versions of Codex stop at a setting that they do not know. */
const UNTRUSTED_SETTINGS = [
  'project_doc_max_bytes=0',
  'skills.include_instructions=false',
  'skills.bundled.enabled=false',
  'features.hooks=false',
  'features.plugins=false',
  'features.apps=false',
  'web_search="disabled"',
]

/** Codex needs these to reach the model. The commands that it runs do not. */
const PRIVATE_VARIABLES = ['CODEX_API_KEY', 'OPENAI_API_KEY']
/** The address of a proxy can hold a password. Only commands that may use the network need it. */
const PROXY_VARIABLES = '*_PROXY'

const CODEX_ENV_ALLOWLIST = new Set([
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
  'PNPM_HOME',
  'PNPM_STORE_DIR',
  'pnpm_config_store_dir',
  'pnpm_config_manage_package_manager_versions',
  'npm_config_cache',
  'CODEX_HOME',
  'CODEX_API_KEY',
  'OPENAI_API_KEY',
  'OPENAI_ORG_ID',
  'OPENAI_PROJECT',
])

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function truncateSummary(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length <= MAX_LOG_SUMMARY_CHARS)
    return trimmed
  return `${trimmed.slice(0, MAX_LOG_SUMMARY_CHARS - 3)}...`
}

function sanitizeCodexEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined)
      continue
    if (CODEX_ENV_ALLOWLIST.has(key) || key.startsWith('LC_'))
      out[key] = value
  }
  return out
}

function parseCodexUsage(payload: Record<string, unknown>): Usage | undefined {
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
  const cached = isNonNegativeInt(raw.cached_input_tokens)
    ? raw.cached_input_tokens
    : isNonNegativeInt(raw.cachedInputTokens)
      ? raw.cachedInputTokens
      : 0
  const cost = typeof payload.total_cost_usd === 'number' && Number.isFinite(payload.total_cost_usd) && payload.total_cost_usd >= 0
    ? payload.total_cost_usd
    : typeof raw.cost_usd === 'number' && Number.isFinite(raw.cost_usd) && raw.cost_usd >= 0
      ? raw.cost_usd
      : null
  return {
    inputTokens: input,
    outputTokens: output,
    ...(cached > 0 ? { cachedInputTokens: cached } : {}),
    costUsd: cost,
  }
}

interface CodexError {
  message: string
  code: string
}

function readCodexError(event: Record<string, unknown>): CodexError {
  const error = isPlainObject(event.error) ? event.error : typeof event.error === 'string' ? { message: event.error } : event
  const read = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
  return { message: read(event.message) || read(error.message), code: read(error.code) }
}

/** Reads only the error that Codex reports for the turn. A request that is too large fails again after any wait. */
function isCodexLimit(message: string, code: unknown): boolean {
  return /^You(?:['’]ve)? (?:hit|reached) your\b/.test(message)
    || (typeof code === 'string' && /^(?:usage_limit_reached|insufficient_quota|rate_limit_exceeded)$/.test(code) && !isRequestLimit(message))
}

function classifyCodexFailure(diagnostic: string, usage: Usage | undefined, keyName: 'CODEX_API_KEY' | 'OPENAI_API_KEY' | undefined, limitConfirmed: boolean): Result<never, TaskFailure> {
  const withUsage = usage ? { usage } : {}
  const limited = (): Result<never, TaskFailure> => {
    const retryAt = readCodexRetryTime(diagnostic)
    return err({ _tag: 'Capacity', message: 'Codex reached its usage limit. Retry after capacity returns.', ...(limitConfirmed ? { limitConfirmed } : {}), ...(retryAt ? { retryAt } : {}), ...withUsage })
  }
  if (limitConfirmed)
    return limited()
  if (isContentPolicyRefusal(diagnostic))
    return err({ _tag: 'ContentPolicy', message: 'Codex refused the request under its content policy.', ...withUsage })
  if (/invalid.?api.?key|authentication|unauthorized|not logged in|login required|please (?:run.*login|log in)|oauth.*expired|token.*expired|refresh_token|invalid_grant|token.?refresh|session.?expired|re-?authenticate|sign in again|\b401\b|\b403\b/i.test(diagnostic)) {
    const message = keyName
      ? `Codex authentication failed. Check ${keyName} and model access, then retry.`
      : 'Codex authentication failed. Run codex login, then retry.'
    return err({ _tag: 'Authorization', message, ...withUsage })
  }
  if (/rate.?limit|usage.?limit|quota|too many requests|(?:hit|reached|exceeded).{0,60}(?:limit|budget)|credit balance|\b429\b/i.test(diagnostic))
    return limited()
  if (/connection|network|timed? ?out|overloaded|temporar|\b50[0234]\b|\b529\b|econn|enotfound|fetch failed/i.test(diagnostic))
    return err({ _tag: 'Transient', message: 'Codex could not complete the request. Retry the run.', ...withUsage })
  if (/unknown (?:option|flag|model)|invalid (?:option|flag|model|argument)|unrecognized option|unexpected argument|model.*(?:unavailable|not found|not exist)/i.test(diagnostic))
    return err({ _tag: 'Configuration', message: 'Codex rejected its configuration. Check the CLI version and model.', ...withUsage })
  return err({ _tag: 'Permanent', message: diagnostic.trim() || 'Codex failed to complete the turn.', ...withUsage })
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

/** Codex adds the whole text of an installed skill when a prompt holds "$" and its name. A pull request must not choose one. */
function hideSkillNames(prompt: string): string {
  return prompt.replace(/\$(?=[a-z])/gi, '$\u200B')
}

function buildCombinedPrompt(systemPrompt: string, userPrompt: string): string {
  const sys = systemPrompt.trim()
  if (!sys)
    return userPrompt
  return `SYSTEM:\n${sys}\n\nUSER:\n${userPrompt}`
}

const TOML_BARE_KEY_RE = /^[\w-]+$/

function formatTomlKey(key: string): string {
  return TOML_BARE_KEY_RE.test(key) ? key : JSON.stringify(key)
}

function renderCodexMcpConfigToml(mcps: Record<string, McpServerConfig>): string {
  const blocks: string[] = []
  for (const [serverName, cfg] of Object.entries(mcps)) {
    const serverKey = formatTomlKey(serverName)
    const lines: string[] = [`[mcp_servers.${serverKey}]`]
    if (cfg.command)
      lines.push(`command = ${JSON.stringify(cfg.command)}`)
    if (cfg.args !== undefined)
      lines.push(`args = [${cfg.args.map(arg => JSON.stringify(arg)).join(', ')}]`)
    if (cfg.url)
      lines.push(`url = ${JSON.stringify(cfg.url)}`)
    blocks.push(lines.join('\n'))
    if (cfg.env && Object.keys(cfg.env).length > 0) {
      const envLines: string[] = [`[mcp_servers.${serverKey}.env]`]
      for (const [envKey, envVal] of Object.entries(cfg.env))
        envLines.push(`${formatTomlKey(envKey)} = ${JSON.stringify(envVal)}`)
      blocks.push(envLines.join('\n'))
    }
  }
  return `${blocks.join('\n\n')}\n`
}

function describeCodexItem(item: Record<string, unknown>): { stream: 'thought' | 'tool' | 'text', summary: string } | null {
  const itemType = typeof item.type === 'string' ? item.type : ''
  if (itemType === 'reasoning') {
    const text = typeof item.text === 'string' ? item.text : typeof item.summary === 'string' ? item.summary : ''
    return text.trim() ? { stream: 'thought', summary: truncateSummary(text) } : null
  }
  if (itemType === 'command_execution') {
    const command = typeof item.command === 'string' && item.command.trim() ? item.command.trim() : 'command_execution'
    return { stream: 'tool', summary: truncateSummary(`bash: ${command}`) }
  }
  if (itemType === 'mcp_tool_call' || itemType === 'tool_call') {
    const tool = typeof item.tool === 'string' ? item.tool : typeof item.name === 'string' ? item.name : itemType
    const server = typeof item.server === 'string' && item.server.trim() ? `${item.server}:` : ''
    return { stream: 'tool', summary: truncateSummary(`${server}${tool}`) }
  }
  if (itemType === 'file_change') {
    const changes = Array.isArray(item.changes)
      ? item.changes.map(c => isPlainObject(c) && typeof c.path === 'string' ? c.path : '').filter(Boolean)
      : []
    const summary = changes.length > 0 ? `file_change: ${changes.join(', ')}` : 'file_change'
    return { stream: 'tool', summary: truncateSummary(summary) }
  }
  if (itemType === 'agent_message') {
    const text = typeof item.text === 'string' ? item.text : ''
    return text.trim() ? { stream: 'text', summary: truncateSummary(text) } : null
  }
  return null
}

const COMMAND_TEST = ['sandbox', '-P', ':read-only', '--', 'true']

/**
 * Codex reads files with commands, and it starts a sandbox for each one. Ubuntu refuses that sandbox inside ours,
 * so Codex would answer without reading a file. Only that refusal counts here. An older Codex may not know this test.
 */
function findCommandRefusal(wrapped: CodexCommand & { args: string[] }, cwd: string, signal?: AbortSignal): Promise<string | undefined> {
  return new Promise((done) => {
    execFile(wrapped.binary, wrapped.args, { cwd, env: wrapped.env, timeout: PROBE_TIMEOUT_MS, ...(signal ? { signal } : {}) }, (error, _stdout, stderr) =>
      done(error ? stderr.split('\n').find(line => line.startsWith('bwrap: ')) : undefined))
  })
}

/** `codex login status` also fails when Codex cannot start. */
function explainNoLogin(output: string): string {
  const lines = output.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('WARNING:'))
  return lines.length === 0 || lines.some(line => /not logged in/i.test(line)) ? CODEX_SIGNED_OUT : `Codex cannot start. ${lines[0]!.slice(0, 300)}`
}

/** In-process FIFO mutex fallback per CODEX_HOME on platforms without `flock`. */
const inProcessOAuthQueues = new Map<string, Promise<void>>()

async function acquireInProcessOAuthLock(
  homeKey: string,
  signal: AbortSignal,
  onWait: () => void,
): Promise<Result<{ file?: number, release: () => void }>> {
  if (signal.aborted)
    return err({ _tag: 'Permanent', message: 'Codex turn was cancelled before starting.' })
  const previous = inProcessOAuthQueues.get(homeKey)
  let releaseCurrent = (): void => {}
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve
  })
  const tail = (previous ?? Promise.resolve()).then(() => current)
  inProcessOAuthQueues.set(homeKey, tail)

  const release = (): void => {
    releaseCurrent()
    if (inProcessOAuthQueues.get(homeKey) === tail)
      inProcessOAuthQueues.delete(homeKey)
  }

  if (previous) {
    const notice = setTimeout(onWait, 200)
    const waited = await new Promise<'ready' | 'aborted'>((resolve) => {
      const onAbort = (): void => resolve('aborted')
      signal.addEventListener('abort', onAbort, { once: true })
      previous.then(() => {
        signal.removeEventListener('abort', onAbort)
        resolve('ready')
      })
    })
    clearTimeout(notice)
    if (waited === 'aborted' || signal.aborted) {
      release()
      return err({ _tag: 'Permanent', message: 'Codex turn was cancelled before starting.' })
    }
  }
  return ok({ release })
}

async function acquireOAuthTurnLock(
  env: Record<string, string>,
  signal: AbortSignal,
  onWait: () => void,
): Promise<Result<{ file?: number, release: () => void }>> {
  if (findProgram('flock', env.PATH ?? '/usr/bin:/bin'))
    return holdCodexLogin(env, signal, onWait)
  return acquireInProcessOAuthLock(codexHome(env), signal, onWait)
}

function binaryCacheKey(binary: string, pathVar: string | undefined): string {
  const resolved = findProgram(binary, pathVar) ?? binary
  try {
    const st = statSync(resolved)
    return `${resolved}\0${st.mtimeMs}\0${st.size}`
  }
  catch {
    return resolved
  }
}

export function createCodexDriver(options: CodexDriverOptions = {}): AgentDriver {
  const binary = options.binary ?? 'codex'
  const baseEnv = options.env ?? process.env
  const spawnProcess = options.spawn ?? spawn
  const sandboxed = options.sandboxed === true
  const planLogin = options.planLogin === true
  const hasCustomSpawn = options.spawn !== undefined
  let cachedNoShellProbe: { key: string, promise: Promise<Result<void, string>> } | undefined

  const runCachedNoShellProbe = (command: CodexCommand, signal?: AbortSignal): Promise<Result<void, string>> => {
    const probeFn = options.probeNoShell ?? probeCodexNoShell
    const key = binaryCacheKey(command.binary, command.env.PATH)
    if (cachedNoShellProbe?.key === key)
      return cachedNoShellProbe.promise
    const promise = probeFn(command, signal).then((result) => {
      // Do not cache transient cancellation so a later probe can succeed.
      if (signal?.aborted && cachedNoShellProbe?.promise === promise)
        cachedNoShellProbe = undefined
      return result
    })
    cachedNoShellProbe = { key, promise }
    return promise
  }

  const executeTurn = async (
    ctx: DriverRunContext,
    prompt: string,
    resumeSessionId?: string,
    /** Settings that confine Codex commands during a review on the person's own login, and the lock on that login. */
    login?: { flags: readonly string[], lock: CodexLock },
  ): Promise<Result<DriverTurnResult, TaskFailure>> => {
    if (ctx.signal.aborted)
      return err({ _tag: 'Permanent', message: 'Codex turn was cancelled before starting.' })

    const model = ctx.model ?? ctx.job.model
    // Explicit operator opt-in for daemons already running inside an outer bwrap/container
    // where Codex's nested sandbox cannot start. Scoped strictly to trusted jobs (matching
    // Claude's trusted Bash access); untrusted jobs always stay read-only.
    const outerSandbox = baseEnv.PULLD_OUTER_SANDBOX?.trim().toLowerCase()
    const inOuterSandbox = outerSandbox === '1' || outerSandbox === 'true'
    const sandboxMode = ctx.trustTier === 'trusted'
      ? (inOuterSandbox ? 'danger-full-access' : 'workspace-write')
      : 'read-only'

    const isResume = resumeSessionId !== undefined && resumeSessionId.trim().length > 0
    const noShell = !login && ctx.trustTier === 'untrusted' && !isResume

    // Codex keeps the login on the host, so our own sandbox does not wrap it.
    const wrapCommand = login ? undefined : ctx.sandbox.wrapCommand
    const sanitizedEnv = sanitizeCodexEnv(baseEnv)
    const keyName = sanitizedEnv.CODEX_API_KEY?.trim()
      ? 'CODEX_API_KEY'
      : sanitizedEnv.OPENAI_API_KEY?.trim()
        ? 'OPENAI_API_KEY'
        : undefined
    const apiKey = keyName ? sanitizedEnv[keyName]?.trim() : undefined
    // codex exec reads CODEX_API_KEY when the sandbox or isolated CODEX_HOME has no host login.
    if ((wrapCommand || noShell) && apiKey) {
      sanitizedEnv.CODEX_API_KEY = apiKey
      delete sanitizedEnv.OPENAI_API_KEY
    }
    if (login) {
      delete sanitizedEnv.CODEX_API_KEY
      delete sanitizedEnv.OPENAI_API_KEY
    }

    let oauthLock: { file?: number, release: () => void } | undefined
    let ephemeralCodexHome: string | undefined
    let filesServer: Awaited<ReturnType<typeof startCodexFilesMcpServer>> | undefined

    try {
      // Serialize concurrent daemon turns that share a host ChatGPT OAuth login (`~/.codex/auth.json`).
      if (!login && !apiKey && !wrapCommand) {
        const held = await acquireOAuthTurnLock(sanitizedEnv, ctx.signal, () => {
          ctx.onEvent({ type: 'agent.log', stream: 'system', summary: 'Another review is using your Codex login. This one starts when that one ends.' })
        })
        if (held._tag === 'Err')
          return held
        oauthLock = held.value
      }

      if (noShell) {
        filesServer = await startCodexFilesMcpServer(ctx.sandbox.workspaceDir)
        // If an API key is present without per-job bwrap, isolate CODEX_HOME so host auth.json is untouched.
        if (apiKey && !wrapCommand)
          ephemeralCodexHome = await mkdtemp(join(tmpdir(), 'pulld-codex-home-'))
      }

      // Never copy operator ~/.codex/auth.json into agent-writable job sandboxes.
      // Multi-round sandboxed session persistence is enabled only for trusted jobs using
      // job-scoped API-key auth (OPENAI_API_KEY / CODEX_API_KEY); untrusted jobs and OAuth
      // logins without an API key stay --ephemeral.
      const useSandboxedSessionDir = Boolean(wrapCommand)
        && ctx.trustTier === 'trusted'
        && Boolean(ctx.sandbox.sessionDir)
        && Boolean(apiKey)
      const canPersistSession = !login && !noShell && (!wrapCommand || useSandboxedSessionDir)
      const canResumeVerify = canPersistSession
        && (ctx.job.limits.maxVerifyRounds ?? 0) > 0
        && ctx.job.allowedOutputs.includes('propose_patch')
      const hiddenEnv = sandboxMode === 'danger-full-access' ? PRIVATE_VARIABLES : [...PRIVATE_VARIABLES, PROXY_VARIABLES]
      const args: string[] = isResume
        ? ['exec', 'resume', resumeSessionId!.trim(), '--json', '--skip-git-repo-check']
        : noShell
          ? ['exec', ...buildCodexNoShellArgs(ctx.sandbox.workspaceDir, filesServer!.url, hiddenEnv)]
          : [
              'exec',
              ...(login?.flags ?? ['-s', sandboxMode]),
              ...(canResumeVerify ? [] : ['--ephemeral']),
              '--json',
              '--skip-git-repo-check',
              '-C',
              ctx.sandbox.workspaceDir,
            ]

      // The settings of a review on the person's own login already leave only the basic variables.
      if (!login && !noShell)
        args.push('-c', `shell_environment_policy.exclude=${JSON.stringify(hiddenEnv)}`)

      // A saved rule of the person can let a command out of the Codex sandbox. Codex accepts each of these flags once.
      if (!noShell && (login || ctx.trustTier !== 'trusted')) {
        args.push('--ignore-user-config', '--ignore-rules')
        for (const setting of [...UNTRUSTED_SETTINGS, `projects.${JSON.stringify(ctx.sandbox.workspaceDir)}.trust_level="untrusted"`])
          args.push('-c', setting)
      }
      // An older version ignores a safety setting that it does not know. With this flag it stops.
      if (login)
        args.push('--strict-config')

      if (model && model.trim().length > 0)
        args.push('--model', model.trim())

      const effort = modelTierToEffort(ctx.job.modelTier)
      if (effort)
        args.push('-c', `model_reasoning_effort="${effort}"`)

      // Write per-job MCP servers once with O_CREAT | O_EXCL | O_NOFOLLOW inside daemon-owned
      // read-only agentConfigDir so no MCP URLs, args, or env secrets appear on CLI argv and
      // resume turns never overwrite or follow symlinks planted by earlier turns.
      let codexHomeDir: string | undefined = ephemeralCodexHome ?? (useSandboxedSessionDir ? ctx.sandbox.sessionDir : undefined)
      if (ctx.trustTier === 'trusted' && Object.keys(ctx.sandbox.mcps).length > 0) {
        const codexConfigPath = join(ctx.sandbox.agentConfigDir, 'codex-config.toml')
        const configToml = renderCodexMcpConfigToml(ctx.sandbox.mcps)
        const mkdirAgentRes = await mkdir(ctx.sandbox.agentConfigDir, { recursive: true, mode: 0o700 }).then(
          () => ok(undefined),
          (error: unknown) => err<TaskFailure>({
            _tag: 'Transient',
            message: `Failed to prepare Codex MCP config directory: ${error instanceof Error ? error.message : String(error)}`,
          }),
        )
        if (mkdirAgentRes._tag === 'Err')
          return mkdirAgentRes
        const writeAgentConfigRes = installReadOnlyConfigOnceSync(codexConfigPath, configToml, 0o600)
        if (writeAgentConfigRes._tag === 'Err')
          return writeAgentConfigRes

        if (wrapCommand && ctx.sandbox.sessionDir) {
          codexHomeDir = ctx.sandbox.sessionDir
        }
        else {
          const targetCodexHome = ctx.sandbox.sessionDir ?? join(ctx.sandbox.agentConfigDir, 'codex-home')
          const directConfigPath = join(targetCodexHome, 'config.toml')
          const mkdirHomeRes = await mkdir(targetCodexHome, { recursive: true, mode: 0o700 }).then(
            () => ok(undefined),
            (error: unknown) => err<TaskFailure>({
              _tag: 'Transient',
              message: `Failed to prepare Codex home directory: ${error instanceof Error ? error.message : String(error)}`,
            }),
          )
          if (mkdirHomeRes._tag === 'Err')
            return mkdirHomeRes
          const writeDirectRes = installReadOnlyConfigOnceSync(directConfigPath, configToml, 0o400)
          if (writeDirectRes._tag === 'Err')
            return writeDirectRes
          codexHomeDir = targetCodexHome
        }
      }

      args.push('-')

      const baseTurnEnv = withExplicitGitFolders({
        ...sanitizedEnv,
        ...toolBrokerEnv(ctx),
        ...(codexHomeDir ? { CODEX_HOME: codexHomeDir } : {}),
      })
      const env = noShell
        ? applyCodexNoShellEnv(baseTurnEnv, filesServer!.token)
        : baseTurnEnv
      const wrapped = wrapCommand
        ? wrapCommand(binary, args, env)
        : { ...(login ? endWithParent(binary, args, env.PATH) : { command: binary, args }), env }

      if (!noShell && wrapCommand && sandboxMode !== 'danger-full-access') {
        const test = wrapCommand(binary, COMMAND_TEST, env)
        const refusal = await findCommandRefusal({ binary: test.command, args: test.args, env: test.env }, ctx.sandbox.workspaceDir, ctx.signal)
        if (refusal) {
          ctx.onEvent({ type: 'agent.log', stream: 'system', summary: truncateSummary(refusal) })
          return err({
            _tag: 'Configuration',
            message: `Codex could not read any files, so nothing was reviewed. ${CODEX_KEY_READS_NOTHING} Use Claude Code or a local model.`,
          })
        }
      }

      const inheritedLockFd = login?.lock.file ?? oauthLock?.file

      let sessionId: string | undefined = resumeSessionId
      let turnMessage: string | undefined
      const assistantMessages: string[] = []
      let usage: Usage | undefined
      let failure: CodexError | undefined
      let lastError: CodexError | undefined
      let turnCompleted = false
      let sawProgress = false
      const answered = new AbortController()
      let lostConnection = false
      const itemErrors: string[] = []

      const handleJsonlLine = (rawLine: string): void => {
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

        if (parsed.type === 'thread.started') {
          const tid = typeof parsed.thread_id === 'string'
            ? parsed.thread_id
            : typeof parsed.session_id === 'string'
              ? parsed.session_id
              : undefined
          if (tid && tid.trim().length > 0)
            sessionId = tid.trim()
          return
        }

        if ((parsed.type === 'item.started' || parsed.type === 'item.completed') && isPlainObject(parsed.item)) {
          const item = parsed.item
          if (item.type !== 'error') {
            sawProgress = true
            answered.abort()
          }
          const described = describeCodexItem(item)
          if (described)
            ctx.onEvent({ type: 'agent.log', stream: described.stream, summary: described.summary })
          if (parsed.type === 'item.completed' && item.type === 'agent_message' && typeof item.text === 'string')
            assistantMessages.push(item.text)
          else if (parsed.type === 'item.completed' && item.type === 'error' && typeof item.message === 'string' && item.message.trim().length > 0)
            itemErrors.push(item.message.trim())
          return
        }

        if (parsed.type === 'turn.completed') {
          turnCompleted = true
          const parsedUsage = parseCodexUsage(parsed)
          if (parsedUsage)
            usage = parsedUsage
          const finalCandidate = typeof parsed.message === 'string'
            ? parsed.message
            : typeof parsed.result === 'string'
              ? parsed.result
              : typeof parsed.response === 'string'
                ? parsed.response
                : undefined
          if (finalCandidate !== undefined && finalCandidate.trim().length > 0) {
            if (turnMessage)
              assistantMessages.push(turnMessage)
            turnMessage = finalCandidate
          }
          return
        }

        if (parsed.type === 'turn.failed') {
          failure = readCodexError(parsed)
        }
        else if (parsed.type === 'error') {
          // Codex also reports each new attempt as an error, and the review can still finish after that.
          const error = readCodexError(parsed)
          if (/^Reconnecting\b/.test(error.message))
            lostConnection = true
          else
            lastError = error
        }
      }

      type StreamOutcome
        = | { _tag: 'Completed', exitCode: number | null, stderr: string }
          | { _tag: 'Stopped', reason: 'cancelled' | 'timeout' | 'offline' }
          | { _tag: 'Unavailable', message: string }

      const outcome = await new Promise<StreamOutcome>((resolveOutcome) => {
        let child: ChildProcess
        try {
          child = spawnProcess(wrapped.command, wrapped.args, {
            cwd: ctx.sandbox.workspaceDir,
            env: wrapped.env,
            detached: true,
            stdio: ['pipe', 'pipe', 'pipe', ...(inheritedLockFd !== undefined ? [inheritedLockFd] : [])],
          })
        }
        catch {
          resolveOutcome({ _tag: 'Unavailable', message: `Cannot start Codex binary "${wrapped.command}".` })
          return
        }

        if (typeof child.pid === 'number')
          ctx.onProcess?.(child.pid)

        const decoder = new TextDecoder('utf-8')
        let lineBuffer = ''
        let stderrText = ''
        let stopped: 'cancelled' | 'timeout' | 'offline' | null = null
        let settled = false
        let killTimer: ReturnType<typeof setTimeout> | undefined
        let finishTimer: ReturnType<typeof setTimeout> | undefined

        const settle = (result: StreamOutcome): void => {
          if (settled)
            return
          settled = true
          clearTimeout(timeoutTimer)
          clearTimeout(quietTimer)
          answered.abort()
          clearTimeout(killTimer)
          clearTimeout(finishTimer)
          ctx.signal.removeEventListener('abort', onAbort)
          resolveOutcome(result)
        }

        const stop = (reason: 'cancelled' | 'timeout' | 'offline'): void => {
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
        // Codex answers in a few seconds on most networks, so ask only when it is silent for longer.
        const patience = options.networkPatienceMs ?? NETWORK_PATIENCE_MS
        const quietTimer = setTimeout(() => {
          if (login && !sawProgress)
            isOffline(env, patience * 0.8, answered.signal).then(offline => offline && stop('offline'))
        }, patience * 0.2)
        quietTimer.unref()
        ctx.signal.addEventListener('abort', onAbort, { once: true })

        child.stdout?.on('data', (chunk: Buffer | string) => {
          if (stopped)
            return
          const decoded = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
          lineBuffer += decoded
          const lines = lineBuffer.split('\n')
          lineBuffer = lines.pop() ?? ''
          for (const line of lines)
            handleJsonlLine(line)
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
            settle({ _tag: 'Unavailable', message: `Cannot start Codex binary "${wrapped.command}".` })
          else
            settle({ _tag: 'Completed', exitCode: 1, stderr: error.message })
        })

        child.once('close', (exitCode) => {
          if (settled)
            return
          lineBuffer += decoder.decode()
          if (lineBuffer.trim().length > 0)
            handleJsonlLine(lineBuffer)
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
      const cannotConnect: TaskFailure = { _tag: 'Transient', message: 'Codex could not reach OpenAI. Check your network or proxy, then try again.' }
      if (outcome._tag === 'Stopped') {
        if (outcome.reason === 'cancelled')
          return err({ _tag: 'Permanent', message: 'Codex turn was cancelled.' })
        return err(outcome.reason === 'offline' || (lostConnection && !sawProgress) ? cannotConnect : { _tag: 'Transient', outOfTime: true, message: 'Codex turn timed out.' })
      }

      const brokeOff = lastError !== undefined && !turnCompleted && assistantMessages.length === 0
      if (outcome.exitCode !== 0 || failure || brokeOff) {
        if ((login || noShell) && /unknown configuration field|unexpected argument/i.test(outcome.stderr))
          return err({ _tag: 'Configuration', message: CODEX_TOO_OLD })
        const errors = [failure, lastError].filter(error => error !== undefined)
        const diagnostic = [...new Set([...errors.flatMap(({ message, code }) => [message, code]), ...itemErrors, outcome.stderr])].filter(Boolean).join('\n')
        const failed = classifyCodexFailure(diagnostic, usage, apiKey ? keyName : undefined, errors.some(({ message, code }) => isCodexLimit(message, code)))
        const knowsWhy = failed._tag === 'Err' && !['Transient', 'Permanent'].includes(failed.error._tag)
        return lostConnection && !sawProgress && !knowsWhy ? err({ ...cannotConnect, ...(usage ? { usage } : {}) }) : failed
      }

      return finishAssistantTurn(ctx, {
        ...(canPersistSession && sessionId !== undefined ? { sessionId } : {}),
        finalText: (turnMessage ?? assistantMessages.at(-1) ?? '').trim(),
        ...(usage !== undefined ? { usage } : {}),
      }, assistantMessages)
    }
    finally {
      oauthLock?.release()
      if (filesServer)
        await filesServer.close()
      if (ephemeralCodexHome)
        await rm(ephemeralCodexHome, { recursive: true, force: true })
    }
  }

  const loginCommand = (): CodexCommand => ({ binary, env: sanitizeCodexEnv(baseEnv) })

  const executeLoginTurn = async (ctx: DriverRunContext, prompt: string): Promise<Result<DriverTurnResult, TaskFailure>> => {
    if (ctx.trustTier === 'trusted')
      return err({ _tag: 'Configuration', message: 'Your own Codex login can only review. This job may change files.' })
    const command = loginCommand()
    const prepared = await prepareCodexLogin(command, ctx.sandbox.workspaceDir, ctx.signal)
    if (prepared._tag === 'Err')
      return prepared
    const held = await holdCodexLogin(command.env, ctx.signal, () => {
      ctx.onEvent({ type: 'agent.log', stream: 'system', summary: 'Another review is using your Codex login. This one starts when that one ends.' })
    })
    if (held._tag === 'Err')
      return held
    return executeTurn(ctx, prompt, undefined, { flags: prepared.value.flags, lock: held.value }).finally(held.value.release)
  }

  const probeKey = async (wrap: WrapProbe, env: Record<string, string>, signal?: AbortSignal): Promise<DaemonDriverStatus> => {
    const folder = await mkdtemp(join(tmpdir(), 'pulld-codex-probe-'))
    const test = wrap(folder, binary, COMMAND_TEST, env)
    const refusal = await findCommandRefusal({ binary: test.command, args: test.args, env: test.env }, folder, signal)
      .finally(() => rm(folder, { recursive: true, force: true }))
    return { kind: 'codex', id: 'codex', ready: !refusal, detail: refusal ? CODEX_KEY_READS_NOTHING : 'Codex CLI and API key configured. Review verifies access.' }
  }

  const probeLogin = async (signal?: AbortSignal): Promise<DaemonDriverStatus> => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'pulld-codex-probe-'))
    const prepared = await prepareCodexLogin(loginCommand(), workspaceDir, signal)
      .finally(() => rm(workspaceDir, { recursive: true, force: true }))
    return prepared._tag === 'Ok'
      ? { kind: 'codex', id: 'codex', ready: true, detail: 'Signed in. Its command sandbox works.' }
      : { kind: 'codex', id: 'codex', ready: false, detail: prepared.error.message }
  }

  return {
    id: 'codex',
    // Keep the login lock as well. Other processes can use the same home.
    ...(planLogin || (!sandboxed && !baseEnv.CODEX_API_KEY?.trim() && !baseEnv.OPENAI_API_KEY?.trim()) ? { exclusive: true } : {}),
    probe(signal?: AbortSignal): Promise<DaemonDriverStatus> {
      if (signal?.aborted)
        return Promise.resolve({ kind: 'codex', id: 'codex', ready: false, detail: 'Probe cancelled.' })

      const env = sanitizeCodexEnv(baseEnv)
      const hasApiKey = Boolean(env.OPENAI_API_KEY?.trim() || env.CODEX_API_KEY?.trim())
      if (sandboxed && !hasApiKey) {
        return Promise.resolve({
          kind: 'codex',
          id: 'codex',
          ready: false,
          detail: 'Codex in a sandbox requires OPENAI_API_KEY or CODEX_API_KEY. Pulld does not copy host auth.json into job sandboxes.',
        })
      }
      if (sandboxed) {
        delete env.CODEX_API_KEY
        delete env.OPENAI_API_KEY
      }
      return new Promise<DaemonDriverStatus>((resolveStatus) => {
        let child: ChildProcess
        try {
          child = spawnProcess(binary, sandboxed ? ['--version'] : ['login', 'status'], {
            // Codex reads settings from the folder where it starts, so that is never the project.
            cwd: startFolder(env),
            env,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        }
        catch {
          resolveStatus({ kind: 'codex', id: 'codex', ready: false, detail: 'Codex CLI not found in PATH.' })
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

        const failProbe = (error: unknown): void => settle({ kind: 'codex', id: 'codex', ready: false, detail: `Codex probe failed: ${error instanceof Error ? error.message : String(error)}` })

        const onAbort = (): void => {
          killProcessGroup(child, 'SIGKILL')
          settle({ kind: 'codex', id: 'codex', ready: false, detail: 'Probe cancelled.' })
        }

        const timer = setTimeout(() => {
          killProcessGroup(child, 'SIGKILL')
          settle({ kind: 'codex', id: 'codex', ready: false, detail: 'Codex probe timed out.' })
        }, options.probeTimeoutMs ?? PROBE_TIMEOUT_MS)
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
            ? 'Codex CLI not found in PATH.'
            : `Codex probe failed: ${error.message}`
          settle({ kind: 'codex', id: 'codex', ready: false, detail })
        })
        const finalizeReadyWithNoShellProbe = (detail: string): void => {
          // Fail closed to trusted-only when the self-probe is skipped or a custom spawn mock is injected without probeNoShell.
          if (options.skipNoShellProbe || (hasCustomSpawn && !options.probeNoShell)) {
            settle({ kind: 'codex', id: 'codex', ready: true, detail, trustTiers: ['trusted'] })
            return
          }
          runCachedNoShellProbe({ binary, env }, signal).then((probeRes) => {
            if (probeRes._tag === 'Ok') {
              settle({ kind: 'codex', id: 'codex', ready: true, detail, trustTiers: ['trusted', 'untrusted'] })
            }
            else {
              settle({
                kind: 'codex',
                id: 'codex',
                ready: true,
                detail: `${detail} (reviews disabled: ${probeRes.error})`.slice(0, 256),
                trustTiers: ['trusted'],
              })
            }
          }, failProbe)
        }

        child.on('close', (exitCode) => {
          clearTimeout(timer)
          if (sandboxed && exitCode === 0 && options.wrapProbe) {
            probeKey(options.wrapProbe, env, signal).then(settle, failProbe)
          }
          else if (sandboxed) {
            if (exitCode === 0)
              finalizeReadyWithNoShellProbe('Codex CLI and API key configured. Review verifies access.')
            else
              settle({ kind: 'codex', id: 'codex', ready: false, detail: 'Codex version check failed.' })
          }
          else if (planLogin) {
            if (exitCode === 0)
              probeLogin(signal).then(settle, failProbe)
            else
              settle({ kind: 'codex', id: 'codex', ready: false, detail: explainNoLogin(stderr || stdout) })
          }
          else if (exitCode === 0) {
            finalizeReadyWithNoShellProbe(stdout.trim().slice(0, 256) || 'Authenticated.')
          }
          else {
            const detail = (stderr.trim() || stdout.trim() || 'Codex is not authenticated. Run codex login.').slice(0, 256)
            settle({ kind: 'codex', id: 'codex', ready: false, detail })
          }
        })
      })
    },
    run(ctx: DriverRunContext): Promise<Result<DriverTurnResult, TaskFailure>> {
      const noShellHint = !planLogin && ctx.trustTier === 'untrusted'
      const systemPrompt = noShellHint
        ? (ctx.systemPrompt.trim() ? `${ctx.systemPrompt.trim()}\n\n${CODEX_NO_SHELL_PROMPT_HINT}` : CODEX_NO_SHELL_PROMPT_HINT)
        : ctx.systemPrompt
      const combined = buildCombinedPrompt(systemPrompt, ctx.userPrompt)
      const prompt = ctx.trustTier === 'trusted' ? combined : hideSkillNames(combined)
      return planLogin ? executeLoginTurn(ctx, prompt) : executeTurn(ctx, prompt)
    },
    resume(
      ctx: DriverRunContext,
      sessionId: string,
      feedback: VerifyFeedback,
    ): Promise<Result<DriverTurnResult, TaskFailure>> {
      return planLogin
        ? Promise.resolve(err({ _tag: 'Configuration', message: 'A review on your own Codex login cannot be resumed.' }))
        : executeTurn(ctx, formatVerifyFeedbackPrompt(feedback), sessionId)
    },
  }
}
