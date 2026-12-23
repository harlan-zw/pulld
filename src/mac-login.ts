import type { MacLogin } from './drivers/types.ts'
import type { JobSpec } from './protocol.ts'
import type { Result } from './types.ts'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { claudeEnvironment } from './claude-environment.ts'
import { checkClaudeAuthentication } from './claude-readiness.ts'
import { macTokenEnv } from './drivers/claude.ts'
import { DEFAULT_DAEMON_PROFILE } from './profile.ts'
import { prepareJobSandbox } from './sandbox.ts'
import { err, isPlainObject, ok } from './types.ts'

/*
 * A person's own Claude login on a Mac. Pulldemon never reads, saves or prints it. Claude Code gets it
 * from the Keychain itself, or from a token that the person set. No answer never means "signed out" here:
 * a locked Keychain looks the same to Claude Code as an empty one.
 */

export interface MacLoginProblem {
  detail: string
  /** One line for doctor. */
  remedy: string
  /** Exact next steps for a review that could not start. */
  next: string
}

const PROBLEMS = {
  locked: {
    detail: 'Your Keychain is locked, so Claude Code cannot open your login.',
    remedy: 'Unlock this Mac. Over SSH, run security unlock-keychain.',
    next: 'Unlock it, then try again:\n  security unlock-keychain',
  },
  notFound: {
    detail: 'Claude Code found no login that it can open on this Mac.',
    remedy: 'Run claude auth login.',
    next: 'Sign in, then try again:\n  claude auth login',
  },
  outsideOnly: {
    detail: 'Claude Code can use your login, but not inside the sandbox.',
    remedy: 'Run claude setup-token, then set CLAUDE_CODE_OAUTH_TOKEN to the token it prints.',
    next: 'Make a token for reviews, set it in this terminal, then try again:\n  claude setup-token\n  export CLAUDE_CODE_OAUTH_TOKEN=<your token>',
  },
  unclear: {
    detail: 'Pulldemon could not check your Claude login.',
    remedy: 'Run claude auth status to see what Claude Code says.',
    next: 'See what Claude Code says, then try again:\n  claude auth status',
  },
} satisfies Record<string, MacLoginProblem>

export function explainMacLogin(detail: string | undefined): MacLoginProblem | undefined {
  return Object.values(PROBLEMS).find(problem => problem.detail === detail)
}

export function findMacLogin(env: NodeJS.ProcessEnv): MacLogin {
  return env.CLAUDE_CODE_OAUTH_TOKEN?.trim() ? 'token' : 'keychain'
}

const CHECK_JOB: JobSpec = {
  id: 'login-check',
  repo: { owner: 'local', name: 'login-check', headSha: '0'.repeat(40) },
  trigger: 'pr_review',
  trustTier: 'untrusted',
  prompt: '',
  backend: 'claude',
  allowedOutputs: [],
  limits: { timeoutSec: 30 },
}

interface ProgramRun { command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, input?: string }

/** Runs a program and returns what it printed, or undefined when it did not finish. */
function runProgram({ command, args, env, cwd, input = '' }: ProgramRun): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = execFile(command, args, { env, cwd, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' }, (error, stdout) => {
      // `claude auth status` exits with 1 when it finds no login, and still prints its answer.
      resolve(error && child.exitCode === null ? undefined : stdout)
    })
    child.stdin?.on('error', () => {
      // The program can exit before it reads its input.
    })
    child.stdin?.end(input)
  })
}

function readLoggedIn(stdout: string | undefined): boolean | undefined {
  try {
    const status: unknown = JSON.parse(stdout ?? '')
    return isPlainObject(status) && typeof status.loggedIn === 'boolean' ? status.loggedIn : undefined
  }
  catch {
    return undefined
  }
}

const KEYCHAIN_IS_OPEN = 1
const READ_KEYCHAIN_STATUS = `
ObjC.import('Security')
ObjC.bindFunction('SecKeychainGetStatus', ['int', ['void*', 'unsigned int*']])
const status = Ref()
$.SecKeychainGetStatus($(), status) + ' ' + status[0]
`

/**
 * True when the login Keychain is surely locked. Every other way to ask, `security` included, opens a
 * password window, and a background service would open one again and again.
 */
async function isKeychainLocked(env: NodeJS.ProcessEnv): Promise<boolean> {
  const answer = await runProgram({ command: 'osascript', args: ['-l', 'JavaScript', '-e', READ_KEYCHAIN_STATUS], env, cwd: tmpdir() })
  const status = /^0 (\d+)\s*$/.exec(answer ?? '')?.[1]
  return status !== undefined && (Number(status) & KEYCHAIN_IS_OPEN) === 0
}

/** Asks Claude Code for its login under the rules of a real review. No AI model runs. */
export async function checkMacLogin(env: NodeJS.ProcessEnv): Promise<Result<void, MacLoginProblem>> {
  const macLogin = findMacLogin(env)
  if (macLogin === 'keychain' && await isKeychainLocked(claudeEnvironment(env)))
    return err(PROBLEMS.locked)
  const prepared = await prepareJobSandbox({ job: CHECK_JOB, profile: DEFAULT_DAEMON_PROFILE, sandboxBackend: 'seatbelt', requireSandbox: true, macLogin })
  if (prepared._tag === 'Err')
    return err(PROBLEMS.unclear)
  const { paths, cleanup } = prepared.value
  try {
    const claudeEnv = { ...claudeEnvironment(env), ...(macLogin === 'token' ? macTokenEnv(env, paths) : {}) } as Record<string, string>
    const wrapped = paths.wrapCommand?.('claude', ['auth', 'status', '--json'], claudeEnv)
    const loggedIn = wrapped && readLoggedIn(await runProgram({ ...wrapped, cwd: paths.workspaceDir }))
    if (loggedIn === true)
      return ok(undefined)
    if (loggedIn === undefined || macLogin === 'token')
      return err(PROBLEMS.unclear)
    const outside = await checkClaudeAuthentication({ env, timeoutMs: 30_000 })
    return err(outside._tag === 'Ok' ? PROBLEMS.outsideOnly : PROBLEMS.notFound)
  }
  finally {
    await cleanup()
  }
}

/**
 * Lets Claude Code renew its own login, outside the sandbox, where it can save the new one.
 * The sandbox can only read the Keychain. `/cost` starts Claude Code without asking a model.
 */
export async function refreshMacLogin(env: NodeJS.ProcessEnv): Promise<void> {
  await runProgram({
    command: 'claude',
    args: ['--print', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--tools', ''],
    env: claudeEnvironment(env),
    cwd: tmpdir(),
    input: '/cost',
  })
}
