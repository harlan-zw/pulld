import type { RequiredContextsRead } from './action/router.ts'
import type { OnboardExecFn } from './onboard.ts'
import type { Result, TaskFailure } from './types.ts'
import { githubObject } from './github-auth.ts'
import { plural } from './review-format.ts'
import { plainText } from './terminal-text.ts'
import { err, ok } from './types.ts'

const MAX_MERGES = 60
const MIN_CASES = 20
const MAX_LISTED = 300
const NEWEST = 10
const MAX_NAMED = 3
/** People know these names. The others are often robots. */
const KNOWN_NAME = /\b(?:tests?|lint|types?|typecheck|build|check|ci)\b/i
/** Every other end, such as a cancelled run, is no result. */
const FAILURES = ['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ERROR']
const MEMBERS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])

/** `skipped` also lets GitHub merge, but nothing ran. */
type CheckState = 'red' | 'unfinished' | 'green' | 'skipped'

interface Merge {
  at: number
  /** From the opening of the pull request to the merge. */
  took: number
  by: string
  author: string
  isBotAuthor: boolean
  isApproved: boolean
  isAutomatic: boolean
  /** Each check that started before the merge, as it was at the merge. */
  checks: ReadonlyMap<string, CheckState>
}

/** What GitHub demands before a merge. The number of approvals is missing when nobody can read it. */
export type MergeRules = RequiredContextsRead & { approvals?: number }

/** One setting that would make Pulldemon work the same way. */
export interface HabitOffer {
  question: string
  /** The careful answer. It never removes a protection. */
  careful: 'yes' | 'no'
  key: 'optionalChecks'
  yaml: string
}

export type MergeHabits
  = | { _tag: 'NotRead', reason: string }
    | { _tag: 'Read', title: string, facts: string[], offers: HabitOffer[], /** The keys that a person said yes to. Missing when nobody was asked. */ written?: HabitOffer['key'][] }

/** The lower end of what the counts still allow (Wilson, 95%). A few cases prove little. */
function lowerLimit(hits: number, all: number): number {
  const z = 1.96
  const share = hits / all
  return (share + z * z / (2 * all) - z * Math.sqrt(share * (1 - share) / all + z * z / (4 * all * all))) / (1 + z * z / all)
}

const countOf = (cases: readonly boolean[]) => cases.filter(Boolean).length

/** True when nearly every case is a hit, also among the newest. Something that changed is not a habit. */
function isHabit(cases: readonly boolean[]): boolean {
  const hits = countOf(cases)
  const newest = cases.slice(0, NEWEST)
  return cases.length >= MIN_CASES && hits / cases.length >= 0.9 && lowerLimit(hits, cases.length) >= 0.8 && countOf(newest) / newest.length >= 0.9
}

/** True when a person merges past this check again and again, and still does. */
function isIgnored(states: readonly CheckState[]): boolean {
  return states.length >= MIN_CASES
    && [states.length, NEWEST, NEWEST / 2].every(count => countOf(states.slice(0, count).map(state => state !== 'green')) >= Math.min(count, states.length) / 3)
}

const cleanName = (name: string) => name.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').trim().slice(0, 80)
const quote = (name: string) => `"${cleanName(name)}"`
const isOwnCheck = (name: string) => /^pulld(?:$|[\s/:_-])|\/ (?:pulld|fork-review|retarget-stack)$/i.test(name)
const day = (at: number) => new Date(at).toISOString().slice(0, 10)

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

function duration(ms: number): string {
  return ms < 2 * HOUR ? plural(Math.max(1, Math.round(ms / MINUTE)), 'minute') : ms < 2 * DAY ? plural(Math.round(ms / HOUR), 'hour') : plural(Math.round(ms / DAY), 'day')
}

/** How often and how fast. Expects the newest merge first. */
function describePace(merges: readonly Merge[]): string {
  const days = Math.max(1, Math.ceil((merges[0]!.at - merges.at(-1)!.at) / DAY))
  const middle = merges.map(({ took }) => took).sort((a, b) => a - b)[Math.floor((merges.length - 1) / 2)]!
  return `${merges.length} merges in ${plural(days, 'day')}. Half of them came within ${duration(middle)} of the opening.`
}

/** The checks that GitHub requires. Without such a rule, the checks that were green anyway. */
function describeChecks(merges: readonly Merge[], rules: MergeRules, green: readonly { name: string, states: readonly CheckState[] }[]): string {
  const required = rules._tag === 'Known' ? rules.contexts.filter(name => !isOwnCheck(name)) : []
  if (required.length > 0) {
    const passed = countOf(merges.map(({ checks }) => required.every(name => ['green', 'skipped'].includes(checks.get(name.trim()) ?? ''))))
    return `GitHub requires ${required.length === 1 ? `${quote(required[0]!)}. It` : `${required.length} checks. All of them`} had passed at ${passed} of ${merges.length}.`
  }
  const named = green.slice(0, MAX_NAMED).map(({ name, states }, index) => `${quote(name)} ${index === 0 ? 'was green ' : ''}at ${countOf(states.map(state => state === 'green'))} of ${states.length}`)
  return named.length > 0 ? `${rules._tag === 'Known' ? 'GitHub requires no check. ' : ''}${named.join(', ')}.` : ''
}

/** Says only what the counts prove. Expects the newest merge first. */
function describeHabits(merges: readonly Merge[], rules: MergeRules): { facts: string[], offers: HabitOffer[] } {
  const facts: string[] = [describePace(merges)]
  const offers: HabitOffer[] = []
  const required = rules._tag === 'Known' ? rules.contexts.map(name => name.trim()) : []
  const ran = [...new Set(merges.flatMap(({ checks }) => [...checks.keys()]))]
    .filter(name => !isOwnCheck(name))
    .map(name => ({ name, states: merges.flatMap(({ checks }) => checks.get(name) ?? []).filter(state => state !== 'skipped') }))

  const green = ran
    .filter(({ name, states }) => !required.includes(name) && isHabit(states.map(state => state === 'green')))
    .sort((left, right) => Number(KNOWN_NAME.test(right.name)) - Number(KNOWN_NAME.test(left.name)) || right.states.length - left.states.length)
  const checks = describeChecks(merges, rules, green)
  if (checks)
    facts.push(checks)

  const ignored = rules._tag === 'Known'
    ? ran.filter(({ name, states }) => !required.includes(name) && cleanName(name) === name && isIgnored(states)).sort((a, b) => b.states.length - a.states.length)[0]
    : undefined
  if (ignored) {
    const { name, states } = ignored
    const missed = states.map(state => state !== 'green')
    const how = states.includes('red') ? states.includes('unfinished') ? 'was red or had not finished' : 'was red' : 'had not finished'
    facts.push(`${quote(name)} ${how} at ${countOf(missed)} of ${states.length}, and at ${countOf(missed.slice(0, NEWEST))} of the newest ${NEWEST}.`)
  }

  const others = merges.filter(({ author, by, isBotAuthor }) => author !== by && !isBotAuthor)
  const own = merges.filter(({ author, by }) => author === by)
  const approved = others.map(merge => merge.isApproved)
  if (isHabit(approved) || isHabit(approved.map(value => !value))) {
    const asks = rules._tag === 'Known' && rules.approvals ? `GitHub asks for ${rules.approvals} approval${rules.approvals === 1 ? '' : 's'}. ` : ''
    facts.push(`${asks}A member approved ${countOf(approved)} of ${others.length} pull requests by other people${asks && own.length > 0 ? `, and ${countOf(own.map(merge => merge.isApproved))} of ${own.length} by the person who merged` : ''}.`)
  }

  const people = [...new Set(merges.map(({ by }) => by))].map(name => ({ name, count: countOf(merges.map(({ by }) => by === name)) })).sort((a, b) => b.count - a.count)
  const automatic = countOf(merges.map(merge => merge.isAutomatic))
  // One person who merges everything knows that.
  const who = people.length > 1 ? `${cleanName(people[0]!.name)} merged ${people[0]!.count} of ${merges.length}, the most of ${people.length} people.` : ''
  const auto = automatic > 0 ? `Auto-merge was on at ${automatic}.` : ''
  if (who || auto)
    facts.push([who, auto].filter(Boolean).join(' '))

  if (ignored)
    offers.push({ question: `Stop waiting for ${quote(ignored.name)}? Then it no longer keeps a review from being green.`, careful: 'no', key: 'optionalChecks', yaml: `optionalChecks:\n  - '${ignored.name.replaceAll('\'', '\'\'')}'\n` })
  return { facts, offers }
}

/** The state of one check when the pull request was merged. Nobody can know it when a newer run hides that one. */
function readCheck(raw: unknown, at: number): { name: string, workflow: string, startedAt: number, state: CheckState } | undefined {
  const check = githubObject(raw)
  const name = String(check?.name ?? check?.context ?? '').trim()
  const startedAt = Date.parse(String(check?.startedAt))
  if (!check || !name || !(startedAt <= at))
    return undefined
  const result = String(check.conclusion || check.state || '').toUpperCase()
  const isRunning = check.__typename === 'CheckRun' && (check.status !== 'COMPLETED' || Date.parse(String(check.completedAt)) > at)
  const ended = result === 'SUCCESS' ? 'green' : ['SKIPPED', 'NEUTRAL'].includes(result) ? 'skipped' : FAILURES.includes(result) ? 'red' : 'unfinished'
  return { name, workflow: String(check.workflowName ?? ''), startedAt, state: isRunning ? 'unfinished' : ended }
}

/** Reads one merge from `gh pr list --json`. A merge by a robot says nothing about people. */
function readMerge(raw: unknown): Merge | undefined {
  const pull = githubObject(raw)
  const by = githubObject(pull?.mergedBy)
  const author = githubObject(pull?.author)
  const at = Date.parse(String(pull?.mergedAt))
  const took = at - Date.parse(String(pull?.createdAt))
  if (!pull || !by || by.is_bot === true || typeof by.login !== 'string' || Number.isNaN(took))
    return undefined
  // A new run of one workflow replaces the older one. Two workflows can use one name, and then the worst of them counts.
  const runs = (Array.isArray(pull.statusCheckRollup) ? pull.statusCheckRollup : []).map(item => readCheck(item, at)).filter(check => check !== undefined)
  const newest = new Map(runs.sort((a, b) => a.startedAt - b.startedAt).map(run => [`${run.workflow}\0${run.name}`, run]))
  const order: CheckState[] = ['skipped', 'green', 'unfinished', 'red']
  const checks = new Map([...newest.values()].sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state)).map(({ name, state }) => [name, state]))
  const reviews = (Array.isArray(pull.reviews) ? pull.reviews : []).map(githubObject)
  return {
    at,
    took,
    by: by.login,
    author: String(author?.login),
    isBotAuthor: author?.is_bot === true,
    isApproved: reviews.some(review => review?.state === 'APPROVED' && MEMBERS.has(String(review.authorAssociation)) && githubObject(review.author)?.login !== author?.login && Date.parse(String(review.submittedAt)) <= at),
    isAutomatic: githubObject(pull.autoMergeRequest) !== null,
    checks,
  }
}

/** Reads the newest merges with the person's own `gh` login. Uses about six requests, and never writes. */
export async function readMergeHabits(options: {
  repo: string
  cwd: string
  exec: OnboardExecFn
  readRules: (branch: string) => Promise<MergeRules>
}): Promise<MergeHabits> {
  const { repo, cwd, exec } = options
  const ask = async (args: string[], timeoutMs = 15_000): Promise<Result<unknown, TaskFailure>> => {
    const answer = await Promise.resolve().then(() => exec('gh', args, { cwd, maxOutputChars: 16 * 1024 * 1024, timeoutMs })).then(ok, (error: unknown) => err<TaskFailure>({ _tag: 'Transient', message: String(error instanceof Error ? error.message : error) }))
    if (answer._tag === 'Err')
      return answer
    const { exitCode, stdout, stderr } = answer.value
    if (exitCode !== 0)
      return err({ _tag: 'Permanent', message: stderr.trim().split('\n')[0] || `gh stopped with code ${exitCode}.` })
    try {
      return ok(JSON.parse(stdout) as unknown)
    }
    catch {
      return err({ _tag: 'Transient', message: 'The answer of GitHub is not complete.' })
    }
  }
  const notRead = (reason: string): MergeHabits => ({ _tag: 'NotRead', reason: plainText(reason).slice(0, 200) })

  const view = await ask(['repo', 'view', repo, '--json', 'defaultBranchRef'])
  const branch = view._tag === 'Ok' ? githubObject(githubObject(view.value)?.defaultBranchRef)?.name : undefined
  if (view._tag === 'Err' || typeof branch !== 'string' || !branch)
    return notRead(view._tag === 'Err' ? view.error.message : 'GitHub did not name the default branch.')

  const list = async (fields: string, search: string, limit: number, timeoutMs?: number): Promise<Result<unknown[], TaskFailure>> => {
    const pulls = await ask(['pr', 'list', '-R', repo, '--state', 'merged', '--base', branch, '--limit', String(limit), '--search', search, '--json', fields], timeoutMs)
    return pulls._tag === 'Err' ? pulls : ok(Array.isArray(pulls.value) ? pulls.value : [])
  }
  const startOfNewest = (pulls: readonly unknown[]) => pulls.map(pull => Date.parse(String(githubObject(pull)?.mergedAt))).sort((a, b) => b - a)[Math.min(pulls.length, MAX_MERGES) - 1]!
  const since = (at: number) => `merged:>=${new Date(at).toISOString()}`

  // GitHub cannot sort by the time of the merge. An old pull request with a new comment comes first here,
  // so this list only says how far back to look. The next one holds every merge since then.
  const rules = options.readRules(branch).catch((): MergeRules => ({ _tag: 'Unknown', reason: 'The rules could not be read.' }))
  const recent = await list('mergedAt', 'sort:updated-desc', 100)
  if (recent._tag === 'Err')
    return notRead(recent.error.message)
  if (recent.value.length < MIN_CASES)
    return notRead(`There are ${recent.value.length} merges, and it takes ${MIN_CASES} to see a habit.`)
  const every = recent.value.length < 100 ? recent : await list('mergedAt', since(startOfNewest(recent.value)), MAX_LISTED)
  if (every._tag === 'Err')
    return notRead(every.error.message)
  if (every.value.length >= MAX_LISTED)
    return notRead('There are too many merges to find the newest ones.')
  const details = await list('author,createdAt,mergedAt,mergedBy,autoMergeRequest,reviews,statusCheckRollup', since(startOfNewest(every.value)), MAX_MERGES, 60_000)
  if (details._tag === 'Err')
    return notRead(details.error.message)
  const merges = details.value.map(readMerge).filter(merge => merge !== undefined).sort((a, b) => b.at - a.at)
  if (merges.length < MIN_CASES)
    return notRead(`People made ${merges.length} of the last ${details.value.length} merges, and it takes ${MIN_CASES} to see a habit.`)
  return {
    _tag: 'Read',
    title: `How you merge, from ${day(merges.at(-1)!.at)} to ${day(merges[0]!.at)}:`,
    ...describeHabits(merges, await rules),
  }
}

/** One section of the setup screen. It never asks. */
export function formatMergeHabits(habits: MergeHabits): string {
  if (habits._tag === 'NotRead')
    return `Merge habits: not read. ${habits.reason}\n`
  const { title, facts, offers, written } = habits
  if (written)
    return `Merge habits: ${written.length > 0 ? `wrote ${written.join(' and ')} to .pulld.yaml.` : 'nothing written to .pulld.yaml.'}\n`
  return [title, ...facts.map(fact => `  - ${fact}`), ''].join('\n')
    + (offers.length > 0 ? `To work the same way, add what fits to .pulld.yaml on your default branch:\n\n${offers.map(({ yaml }) => yaml).join('')}` : '')
}
