import type { AgentDriver } from '../drivers/types.ts'
import type { OnboardExecFn, OnboardExecOptions, OnboardExecResult } from '../onboard.ts'
import type { DaemonProfile } from '../profile.ts'
import type { Result, TaskFailure } from '../types.ts'
import type { KeyFileProblem } from './keys.ts'
import type { WatchSettings } from './settings.ts'
import { execFile } from 'node:child_process'
import { detectLocalSandbox, ownEditsAccess, probeLocalReview } from '../local-readiness.ts'
import { findProgram } from '../sandbox.ts'
import { err, ok } from '../types.ts'
import { readKeyFile } from './keys.ts'
import { DEFAULT_DAILY_LIMIT, readWatchSettings, watchPaths } from './settings.ts'

const EXEC_TIMEOUT_MS = 30_000
const EXEC_MAX_BYTES = 16 * 1024 * 1024

export interface WatchCommandOptions {
  /** Empty means "the same as last time". */
  repositories: string[]
  dailyLimit?: number
  /** The last day of a trial. */
  until?: string
  /** Also check the problems that other reviewers raised, on every push. */
  follow?: boolean
  json: boolean
  env: NodeJS.ProcessEnv
  cwd: string
  stdout: (chunk: string) => void
  platform?: NodeJS.Platform
  drivers?: readonly AgentDriver[]
  probeSandbox?: (command: string, args: string[]) => boolean
  exec?: OnboardExecFn
  /** Stops the watcher. Without it, Ctrl+C and a closed terminal do. */
  signal?: AbortSignal
}

/** Runs `gh`. The answer of a busy repo is larger than the limit of the other runners, and a stop must end a silent one. */
export function runProgram(command: string, args: readonly string[], options: OnboardExecOptions & { signal?: AbortSignal } = {}): Promise<OnboardExecResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(command, [...args], { cwd: options.cwd, signal: options.signal, timeout: EXEC_TIMEOUT_MS, maxBuffer: EXEC_MAX_BYTES }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number')
        reject(error)
      else
        resolve({ exitCode: error ? Number(error.code) : 0, stdout, stderr })
    })
    child.stdin?.on('error', () => {
      // The program can exit before it reads its input. Its exit code tells the story.
    })
    child.stdin?.end(options.input ?? '')
  })
}

/** The settings from the command line. Without repos, the settings of the last time. */
export function readRequestedSettings({ repositories, dailyLimit, until, follow, env }: WatchCommandOptions): Result<WatchSettings, TaskFailure> {
  const changes = { ...(dailyLimit !== undefined ? { dailyLimit } : {}), ...(until !== undefined ? { until } : {}), ...(follow ? { follow } : {}) }
  if (repositories.length > 0)
    return ok({ repositories, dailyLimit: DEFAULT_DAILY_LIMIT, ...changes })
  const saved = readWatchSettings(watchPaths(env).settings)
  if (saved._tag === 'Err')
    return saved
  return saved.value
    ? ok({ ...saved.value, ...changes })
    : err({ _tag: 'Configuration', message: 'Name the repos to watch, for example: npx pulldemon watch owner/repo' })
}

/** `next` holds the exact steps, when a check has them. */
interface NotReady { detail: string, remedy: string, next?: string }

/** The whole help, for a person at a terminal. */
export function explainNotReady({ detail, remedy, next }: NotReady): string {
  return next ? `${detail}\n\n${next}` : `${detail} ${remedy}`
}

/** The log and `status` have room for one line. */
export function explainNotReadyBriefly({ detail, remedy }: NotReady): string {
  return `${detail} ${remedy.includes('\n') ? 'Run npx pulldemon doctor to see how to fix it.' : remedy}`
}

export interface ReadyAi {
  /** The settings for the review. They hold the keys of the person, so never print or save them. */
  env: NodeJS.ProcessEnv
  /** The program that would review now, such as `claude`. */
  program: string
}

/** Checks the key file, the sandbox and the AI login. It starts no review and spends nothing. */
export function createReadyCheck(options: WatchCommandOptions, profile: DaemonProfile): () => Promise<Result<ReadyAi, KeyFileProblem>> {
  const { platform, drivers } = options
  return async () => {
    // Read it every time, so a new key works without a restart. A terminal that sets a value wins.
    const keys = readKeyFile(watchPaths(options.env).keys)
    if (keys._tag === 'Err')
      return keys
    const env = { ...keys.value, ...Object.fromEntries(Object.entries(options.env).filter(([, value]) => value?.trim())) }
    const sandbox = detectLocalSandbox(options)
    if (sandbox._tag === 'Err')
      return sandbox
    // Nobody starts these reviews by hand, and the trust gate has a rule for that.
    const access = ownEditsAccess(env, platform, true)
    const { selection } = await probeLocalReview({
      env,
      profile,
      access,
      sandboxed: sandbox.value !== 'none',
      requested: profile.defaultAgent,
      ...(platform ? { platform } : {}),
      ...(drivers ? { drivers } : {}),
    })
    if (selection._tag === 'Ok')
      return ok({ env, program: selection.value.id })
    const onlyCodex = profile.defaultAgent === 'codex' || (profile.defaultAgent === 'auto' && !findProgram('claude', env.PATH))
    return onlyCodex && access.chatGptLogin._tag === 'Refused' && findProgram('codex', env.PATH) && !env.OPENAI_API_KEY?.trim() && !env.CODEX_API_KEY?.trim()
      ? err({ detail: access.chatGptLogin.reason, remedy: 'Sign in to Claude Code with claude auth login, or set OPENAI_API_KEY for Codex.' })
      : selection
  }
}
