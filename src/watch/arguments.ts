import type { Result, TaskFailure } from '../types.ts'
import { parseIntFlag, tokenizeArgs } from '../cli-arguments.ts'
import { parseRepositoryName } from '../github-auth.ts'
import { err, ok } from '../types.ts'
import { MAX_REPOSITORIES } from './settings.ts'
import { parseTrialDay } from './trial.ts'

export interface WatchArguments {
  /** Empty means "the same as last time". */
  repositories: string[]
  dailyLimit?: number
  /** The last day of a trial, such as 2027-03-15. */
  until?: string
  json: boolean
  /** `install` and `uninstall` manage the background service. */
  action: 'run' | 'install' | 'uninstall'
  /** Also check the problems that other reviewers raised, on every push. */
  follow: boolean
  dryRun: boolean
}

const JOB_FLAGS = ['--after-seq', '--relay', '--token']
const VALUE_FLAGS = ['--daily-limit', '--until']
const SWITCHES = ['--install', '--uninstall', '--dry-run', '--follow']

const refuse = (message: string): Result<never, TaskFailure> => err({ _tag: 'Configuration', message })

/**
 * Reads `watch` and `watch owner/repo`. Undefined means `watch <job-id>`, an older command that keeps its meaning.
 * A job id never has a slash, and a repo name always has one.
 */
export function parseWatchArguments(args: readonly string[]): Result<WatchArguments, TaskFailure> | undefined {
  const tokens = tokenizeArgs(args, new Set([...JOB_FLAGS, ...VALUE_FLAGS]), new Set(['--json', ...SWITCHES]))
  if (tokens._tag === 'Err')
    return tokens
  const { positionals, values, booleans } = tokens.value
  if (booleans.has('--help'))
    return undefined
  const names = positionals.map(name => name.trim().replace(/^https:\/\/github\.com\//i, '').replace(/(?:\.git)?\/?$/, ''))
  if (JOB_FLAGS.some(flag => values.has(flag)) || (names.length > 0 && !names[0]!.includes('/'))) {
    const misplaced = [...VALUE_FLAGS, ...SWITCHES].find(flag => values.has(flag) || booleans.has(flag))
    return misplaced ? refuse(`${misplaced} works only when you watch repos, for example: pulldemon watch owner/repo`) : undefined
  }
  const wrong = names.find(name => parseRepositoryName(name)._tag === 'Err')
  if (wrong !== undefined)
    return refuse(`"${wrong}" is not a repo name. Write it as owner/repo.`)
  const repositories = [...new Map(names.map(name => [name.toLowerCase(), name])).values()]
  if (repositories.length > MAX_REPOSITORIES)
    return refuse(`Pulldemon can watch ${MAX_REPOSITORIES} repos at most.`)
  const dailyLimit = parseIntFlag(values.get('--daily-limit'), '--daily-limit', 1, 500)
  if (dailyLimit._tag === 'Err')
    return dailyLimit
  const rawUntil = values.get('--until')
  const until = rawUntil === undefined ? ok(undefined) : parseTrialDay(rawUntil, Date.now())
  if (until._tag === 'Err')
    return until
  if (booleans.has('--install') && booleans.has('--uninstall'))
    return refuse('Choose --install or --uninstall.')
  const action = booleans.has('--install') ? 'install' : booleans.has('--uninstall') ? 'uninstall' : 'run'
  const dryRun = booleans.has('--dry-run')
  if (dryRun && action !== 'install')
    return refuse('--dry-run works with --install only.')
  return ok({ repositories, ...(dailyLimit.value !== undefined ? { dailyLimit: dailyLimit.value } : {}), ...(until.value !== undefined ? { until: until.value } : {}), json: booleans.has('--json'), action, dryRun, follow: booleans.has('--follow') })
}
