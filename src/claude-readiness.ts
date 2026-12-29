import type { JsonValue, Result } from './types.ts'
import { execFile, spawn } from 'node:child_process'
import { accessSync, constants, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { cacheFolder } from './cache-folder.ts'
import { claudeEnvironment } from './claude-environment.ts'
import { err, ok } from './types.ts'

export interface ClaudeAuthenticationOptions {
  command?: string
  args?: readonly string[]
  /** Uses the same stored-login environment allowlist as Claude turns. */
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

const execute = promisify(execFile)
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

export type ClaudeLoginState = 'SignedIn' | 'SignedOut' | 'CannotStart' | 'NoAnswer' | 'TooOld' | 'TooMuchOutput' | 'Failed' | 'InvalidAnswer' | 'InvalidOptions'

function readLoggedIn(stdout: unknown): boolean | undefined {
  try {
    const answer: unknown = JSON.parse(String(stdout))
    return object(answer) && typeof answer.loggedIn === 'boolean' ? answer.loggedIn : undefined
  }
  catch {
    // Anything but JSON is not an answer. The caller reports that.
    return undefined
  }
}

/**
 * The working folder for Claude Code when it runs outside the sandbox. It reads files from there and from the folders
 * above, so nobody else may write to any of them. It stays, because a renewal can go on after Pulldemon ended.
 */
export function claudeStartFolder(env: NodeJS.ProcessEnv): string {
  const folder = join(cacheFolder(env), 'start')
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    // A folder that we cannot open would look like a Claude Code that cannot start.
    accessSync(folder, constants.X_OK)
    return folder
  }
  catch {
    // A home folder that nobody can write to holds no files of a stranger either.
    return env.HOME?.trim() || homedir()
  }
}

// Nothing listens on this address, so every request ends at once.
const NOWHERE = 'http://127.0.0.1:9'

/**
 * For `claude auth status` only. It answers from the saved login, but with a network it also starts to renew an
 * old one. Claude Code then ends without waiting for it: after 0.2 s in 2.1.292, and after 8.5 s in 2.1.357.
 * The server made a new login by then and refuses the saved one, so the person is signed out everywhere.
 */
export function withoutNetwork<Env extends Record<string, string | undefined>>(env: Env): Env {
  return {
    ...env,
    ...Object.fromEntries(['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy'].map(name => [name, NOWHERE])),
    NO_PROXY: '',
    no_proxy: '',
  }
}

// Claude Code gives up after 30 seconds by itself.
const RENEWAL_WAIT_MS = 60_000
const SLOW_AFTER_MS = 2000

/**
 * Lets Claude Code renew an old login before a review needs it, outside the sandbox, where it can save the new one.
 * `/cost` asks no model, and takes 0.2 to 0.4 s when the login is fresh. Claude waits for the new login there.
 * Never stop it: the server refuses the old login by then. So it runs on its own, and `signal` ends only our waiting.
 *
 * Call this before `claude auth status`. Version 2.1.292 keeps its lock after that question, and then this does nothing.
 * Settings of a company can also give that question a network again, and a new login has nothing to renew there.
 */
export function renewClaudeLogin({ command = 'claude', env, signal, onProgress }: {
  command?: string
  env: NodeJS.ProcessEnv
  signal?: AbortSignal | undefined
  onProgress?: ((line: string) => void) | undefined
}): Promise<void> {
  if (signal?.aborted)
    return Promise.resolve()
  return new Promise((resolve) => {
    // Without `--no-session-persistence`, the person would find a `/cost` session for each review in their own list.
    const args = ['--print', '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--tools', '']
    // A process group of its own, so that Ctrl-C and a closed terminal do not reach it.
    const child = spawn(command, args, {
      // The person did not ask for this start, so it reports nothing. Never set CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
      // here. With that one, Claude ends without waiting for the new login.
      env: { ...claudeEnvironment(env), DISABLE_TELEMETRY: '1' },
      cwd: claudeStartFolder(env),
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
    })
    const slow = setTimeout(() => onProgress?.('Checking your Claude login. This can take up to a minute.'), SLOW_AFTER_MS)
    const stopWaiting = (): void => {
      clearTimeout(slow)
      clearTimeout(timer)
      signal?.removeEventListener('abort', stopWaiting)
      child.unref()
      resolve()
    }
    const timer = setTimeout(stopWaiting, RENEWAL_WAIT_MS)
    signal?.addEventListener('abort', stopWaiting, { once: true })
    // The review itself names what is wrong with a Claude Code that cannot start.
    child.once('error', stopWaiting)
    child.once('exit', stopWaiting)
    child.stdin.on('error', () => {
      // It can end before it reads its input.
    })
    child.stdin.end('/cost')
  })
}

/** Ask Claude Code if it is signed in, without starting a model turn or exposing account details. */
export async function readClaudeLoginState(options: ClaudeAuthenticationOptions = {}): Promise<ClaudeLoginState> {
  const command = options.command ?? 'claude'
  const args = options.args ?? []
  const timeout = options.timeoutMs ?? 10000
  const environment = claudeEnvironment(options.env ?? process.env)
  if (!command || command.includes('\0') || args.length > 32 || args.some(value => value.includes('\0'))
    || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60000) {
    return 'InvalidOptions'
  }
  // A proxy in the person's own settings would give this question a network again.
  return execute(command, [...args, '--setting-sources', '', 'auth', 'status', '--json'], {
    env: withoutNetwork(environment),
    cwd: claudeStartFolder(environment),
    encoding: 'utf8',
    timeout,
    maxBuffer: 16384,
    killSignal: 'SIGKILL',
  }).then(({ stdout }): ClaudeLoginState => {
    const loggedIn = readLoggedIn(stdout)
    return loggedIn === undefined ? 'InvalidAnswer' : loggedIn ? 'SignedIn' : 'SignedOut'
  }, (cause: unknown): ClaudeLoginState => {
    if (!object(cause))
      return 'Failed'
    if (cause.code === 'ENOENT' || cause.code === 'EACCES')
      return 'CannotStart'
    if (cause.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
      return 'TooMuchOutput'
    if (cause.killed === true || cause.code === 'ETIMEDOUT')
      return 'NoAnswer'
    // Claude answers with JSON and a failing exit code when nobody is signed in.
    if (readLoggedIn(cause.stdout) === false)
      return 'SignedOut'
    return /unknown (?:option|command)/i.test(String(cause.stderr)) ? 'TooOld' : 'Failed'
  })
}

/** Check credentials without starting a model turn or exposing account details. */
export async function checkClaudeAuthentication(options: ClaudeAuthenticationOptions = {}): Promise<Result<{ authenticated: true }>> {
  const state = await readClaudeLoginState(options)
  switch (state) {
    case 'SignedIn':
      return ok({ authenticated: true })
    case 'InvalidOptions':
      return err({ _tag: 'Configuration', message: 'The Claude authentication check configuration is invalid.' })
    case 'CannotStart':
      return err({ _tag: 'Configuration', message: 'Cannot start Claude. Install Claude Code and check the controller PATH.' })
    case 'TooMuchOutput':
      return err({ _tag: 'Configuration', message: 'Claude authentication returned excessive output. Check the Claude installation.' })
    case 'NoAnswer':
      return err({ _tag: 'Transient', message: 'Claude authentication did not respond in time. Retry doctor.' })
    case 'InvalidAnswer':
      return err({ _tag: 'Configuration', message: 'Claude authentication returned an invalid response. Check the Claude installation.' })
    default:
      return err({ _tag: 'Authorization', message: 'Claude authentication failed. Run claude auth login, then retry doctor.' })
  }
}

export function withClaudeReadiness(diagnostic: Result<JsonValue>, authentication: Result<{ authenticated: true }>): Result<JsonValue> {
  if (diagnostic._tag === 'Err')
    return diagnostic
  const value = diagnostic.value
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || typeof value.provider !== 'object' || value.provider === null || Array.isArray(value.provider)
    || typeof value.ready !== 'boolean') {
    return err({ _tag: 'Configuration', message: 'The controller returned an invalid diagnostic response.' })
  }
  const authenticated = authentication._tag === 'Ok'
  return ok({
    ...value,
    ready: value.ready && authenticated,
    provider: { ...value.provider, configured: authenticated, authentication: authenticated ? 'authenticated' : 'failed', authenticated, error: authentication._tag === 'Err' ? authentication.error.message : null },
  })
}
