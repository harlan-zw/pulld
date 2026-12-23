import type { Result, TaskFailure } from '../types.ts'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { err, isPlainObject, ok } from '../types.ts'

/** What the person asked for on the command line. Saved, so the next start and a background service use the same. */
export interface WatchSettings {
  repositories: string[]
  dailyLimit: number
  /** Also check the problems that other reviewers raised, on every push. */
  follow?: boolean
  /** The last day of a trial, such as 2027-03-15. No review starts after it. */
  until?: string
}

export const DEFAULT_DAILY_LIMIT = 20
export const MAX_REPOSITORIES = 20

export interface WatchPaths {
  settings: string
  /** The private key file. Only the person writes to it. */
  keys: string
  state: string
  socket: string
}

export function watchPaths(env: NodeJS.ProcessEnv): WatchPaths {
  const home = env.HOME?.trim() || homedir()
  const config = join(env.XDG_CONFIG_HOME?.trim() || join(home, '.config'), 'pulld')
  const state = join(env.XDG_STATE_HOME?.trim() || join(home, '.local', 'state'), 'pulld')
  return { settings: join(config, 'watch.json'), keys: join(config, 'watch.env'), state: join(state, 'watch.json'), socket: join(state, 'watch.sock') }
}

export function readWatchSettings(path: string): Result<WatchSettings | undefined, TaskFailure> {
  const damaged = err<TaskFailure>({ _tag: 'Configuration', message: `Can't read ${path}. Name the repos again: npx pulldemon watch owner/repo` })
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!isPlainObject(parsed) || !Array.isArray(parsed.repositories) || parsed.repositories.length === 0 || !parsed.repositories.every(name => typeof name === 'string'))
      return damaged
    return ok({ repositories: parsed.repositories, dailyLimit: typeof parsed.dailyLimit === 'number' ? parsed.dailyLimit : DEFAULT_DAILY_LIMIT, ...(parsed.follow === true ? { follow: true } : {}), ...(typeof parsed.until === 'string' ? { until: parsed.until } : {}) })
  }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? ok(undefined) : damaged
  }
}

export function writeWatchSettings(path: string, settings: WatchSettings): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 })
}
