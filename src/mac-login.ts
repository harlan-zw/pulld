import type { MacLogin } from './drivers/types.ts'
import type { JobSpec } from './protocol.ts'
import type { SetupProblem } from './setup-help.ts'
import type { Result } from './types.ts'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { claudeEnvironment } from './claude-environment.ts'
import { readClaudeLoginState } from './claude-readiness.ts'
import { macTokenEnv } from './drivers/claude.ts'
import { DEFAULT_DAEMON_PROFILE } from './profile.ts'
import { prepareJobSandbox } from './sandbox.ts'
import { checkClaude } from './setup-help.ts'
import { err, isPlainObject, ok } from './types.ts'

/*
 * A person's own Claude login on a Mac. Pulldemon never reads, saves or prints it. Claude Code gets it
 * from the Keychain itself, or from a token that the person set. No answer never means "signed out" here:
 * a locked Keychain looks the same to Claude Code as an empty one.
 */

const PROBLEMS = {
  locked: { detail: 'Your Keychain is locked, so Claude Code cannot open your login.', command: 'security unlock-keychain' },
  notFound: { detail: 'Claude Code found no login that it can open on this Mac.', command: 'claude auth login' },
  outsideOnly: { detail: 'Claude Code cannot open your login inside the sandbox. Set CLAUDE_CODE_OAUTH_TOKEN to the token that the next command makes.', command: 'claude setup-token' },
  unclear: { detail: 'Pulldemon could not check your Claude login.', command: 'claude auth status' },
} satisfies Record<string, SetupProblem>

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
  // The full path, so that no other program can answer for it.
  const answer = await runProgram({ command: '/usr/bin/osascript', args: ['-l', 'JavaScript', '-e', READ_KEYCHAIN_STATUS], env, cwd: tmpdir() })
  const status = /^0 (\d+)\s*$/.exec(answer ?? '')?.[1]
  return status !== undefined && (Number(status) & KEYCHAIN_IS_OPEN) === 0
}

/** Asks Claude Code for its login under the rules of a real review. No AI model runs. */
export async function checkMacLogin(env: NodeJS.ProcessEnv, isLocked = isKeychainLocked): Promise<Result<void, SetupProblem>> {
  const macLogin = findMacLogin(env)
  if (macLogin === 'keychain' && await isLocked(claudeEnvironment(env)))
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
    const outside = await readClaudeLoginState({ env, timeoutMs: 30_000 })
    if (outside === 'SignedOut' || outside === 'SignedIn')
      return err(loggedIn === undefined || macLogin === 'token' ? PROBLEMS.unclear : outside === 'SignedIn' ? PROBLEMS.outsideOnly : PROBLEMS.notFound)
    // Claude Code itself does not work, so say what is wrong with it.
    const claude = await checkClaude(env, undefined)
    return claude._tag === 'Err' ? claude : err(PROBLEMS.unclear)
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
