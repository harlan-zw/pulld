import type { JsonValue, Result } from './types.ts'
import { execFile } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { promisify } from 'node:util'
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
  return execute(command, [...args, 'auth', 'status', '--json'], {
    env: environment,
    cwd: environment.HOME ?? homedir(),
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

/** Claude Code waits up to 30 seconds for a new login, and then it still has to save it. */
const RENEWAL_MS = 60_000

/**
 * Lets Claude Code renew its own login, where it can save the new one. `/cost` starts it without asking a model.
 * Anthropic refuses the old login as soon as it made a new one. So nothing may stop this early, also not the end of a job.
 */
export function renewClaudeLogin({ command = 'claude', env = process.env }: Pick<ClaudeAuthenticationOptions, 'command' | 'env'> = {}): Promise<void> {
  return new Promise((resolve) => {
    const child = execFile(command, ['--print', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--tools', ''], {
      env: claudeEnvironment(env),
      cwd: tmpdir(),
      timeout: RENEWAL_MS,
      // The answer to the next question, "is it signed in?", says if this worked.
    }, () => resolve())
    child.stdin?.on('error', () => {
      // Claude Code can end before it reads its input.
    })
    child.stdin?.end('/cost')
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
