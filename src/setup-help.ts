import type { Result } from './types.ts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { claudeEnvironment } from './claude-environment.ts'
import { claudeStartFolder, readClaudeLoginState } from './claude-readiness.ts'
import { err, ok } from './types.ts'

/** One true sentence about what is wrong, and the one command that comes next. */
export interface SetupProblem {
  detail: string
  command: string
}

const execute = promisify(execFile)
const OWN_REVIEW_OPTIONS = ['--forward-subagent-text', '--include-hook-events']

/** Asks Claude Code about itself. Returns an empty text when it does not answer. */
function ask(env: NodeJS.ProcessEnv, question: '--version' | '--help'): Promise<string> {
  const answer = execute('claude', [question], { env: claudeEnvironment(env), cwd: claudeStartFolder(env), timeout: 5000, killSignal: 'SIGKILL' })
  answer.child.stdin?.end()
  return answer.then(({ stdout }) => stdout, () => '')
}

/** Checks that Claude Code can show us the result of its own review. */
export async function checkOwnReview(env: NodeJS.ProcessEnv): Promise<Result<void, SetupProblem>> {
  const help = await ask(env, '--help')
  return help && !OWN_REVIEW_OPTIONS.every(option => help.includes(option))
    ? err({ detail: 'Your Claude Code is too old for this review.', command: 'claude update' })
    : ok(undefined)
}

/** Checks the installed Claude Code. `login` is the file that the sandbox needs, when there is a sandbox. */
export async function checkClaude(
  env: NodeJS.ProcessEnv,
  login: Result<string, SetupProblem> | undefined,
  timeoutMs?: number,
  /** Set when Claude Code runs its own review. Versions without these options cannot show us its result. */
  needsOwnReview = false,
): Promise<Result<void, SetupProblem>> {
  if (login?._tag === 'Err') {
    return env.CLAUDE_CODE_OAUTH_TOKEN?.trim() && login.error.command === 'claude auth login'
      ? err({ detail: 'Pulldemon can\'t use CLAUDE_CODE_OAUTH_TOKEN yet. It needs the login that Claude Code saves.', command: login.error.command })
      : login
  }
  const cannotStart = err({ detail: 'Claude Code cannot start. Install it again.', command: 'curl -fsSL https://claude.ai/install.sh | bash' })
  const state = await readClaudeLoginState({ env, ...(timeoutMs !== undefined ? { timeoutMs } : {}) })
  switch (state) {
    case 'SignedIn':
      return needsOwnReview ? checkOwnReview(env) : ok(undefined)
    case 'SignedOut':
      return err({ detail: 'Claude Code is not signed in.', command: 'claude auth login' })
    case 'CannotStart':
      return cannotStart
    case 'NoAnswer':
      return err({ detail: 'Claude Code did not answer.', command: 'claude auth status' })
    case 'TooOld':
      break
    default: {
      // Old versions do not know this question. A version that cannot start fails on every question.
      const version = await ask(env, '--version')
      if (!version)
        return cannotStart
      if (!/^(?:1\.|2\.0\.)/.test(version))
        return err({ detail: 'Claude Code could not say if you are signed in.', command: 'claude auth status' })
    }
  }
  return err({ detail: 'Your Claude Code is too old to say if you are signed in.', command: 'claude update' })
}
