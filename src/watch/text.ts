import type { WatchEvent } from './loop.ts'
import type { ReviewResult, WatchedPullRequest, WatchState } from './state.ts'
import { localDate, QUIET_MS } from './state.ts'
import { formatDay, formatTrialEnd, trialEndsAt } from './trial.ts'

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const MAX_RESULTS = 10
const MAX_TITLE = 60
/** Which logins an automatic review may use. `src/trust.ts` holds the rule. */
export const AI_RULE = 'Automatic reviews use Claude, an API key or a model on this machine. OpenAI asks for a key when nobody starts the review.'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const count = (value: number, noun: string): string => `${value} ${noun}${value === 1 ? '' : 's'}`

export function formatTime(at: number, now: number): string {
  const time = new Date(at)
  const clock = `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`
  return localDate(at) === localDate(now) ? clock : `${time.getDate()} ${MONTHS[time.getMonth()]} at ${clock}`
}

function formatSpan(ms: number): string {
  if (ms < 2 * MINUTE_MS)
    return count(Math.max(1, Math.round(ms / 1000)), 'second')
  if (ms < 2 * HOUR_MS)
    return `${Math.round(ms / MINUTE_MS)} min`
  return ms < DAY_MS ? `${Math.floor(ms / HOUR_MS)} h` : count(Math.floor(ms / DAY_MS), 'day')
}

const ago = (at: number, now: number): string => now - at < 10_000 ? 'just now' : `${formatSpan(now - at)} ago`

/** Titles and reasons can hold text from other people. Control characters could rewrite the screen. */
// eslint-disable-next-line no-control-regex
const clean = (text: string): string => text.replace(/[\u0000-\u001F\u007F-\u009F]+/g, ' ').trim()

/** Provider messages end with their own advice. Pulldemon waits by itself, so only the fact stays. */
const firstSentence = (text: string): string => /^.*?[.!?](?=\s|$)/.exec(clean(text))?.[0] ?? clean(text)

const sentence = (text: string): string => /[.!?]$/.test(clean(text)) ? clean(text) : `${clean(text)}.`

function explainPause(pause: NonNullable<WatchState['pause']>, now: number, lead: (time: string) => string): string {
  const time = formatTime(pause.until, now)
  switch (pause.kind) {
    case 'limit':
      return lead(time)
    case 'limitWithoutReset':
      return `${firstSentence(pause.reason).replace(/\.$/, '')} and gave no reset time. Next try at ${time}.`
    case 'login':
      return `${sentence(pause.reason)} Next try at ${time}.`
  }
}

function describeResult(result: ReviewResult, when?: string): string {
  switch (result._tag) {
    case 'Clear':
      return `No problems found${when ? `, ${when}` : ''}.`
    case 'Problems':
      return `Fix ${count(result.count, 'problem')}.${when ? ` Reviewed ${when}.` : ''}`
    case 'Look':
      return `Please look. ${sentence(result.reason)}${when ? ` Reviewed ${when}.` : ''}`
    case 'Partial':
      return `Only partly reviewed${when ? `, ${when}` : ''}. ${sentence(result.reason)}`
  }
}

function describeWait({ repository, progress }: WatchedPullRequest & { progress: { _tag: 'Waiting' } }, state: WatchState, now: number): string {
  const left = progress.pushedAt + QUIET_MS - now
  if (left > 0)
    return `The review starts in ${formatSpan(left)} if you push nothing else.`
  if (state.repositories.some(item => item.name === repository && item.problem))
    return 'Waiting for GitHub to answer.'
  if (state.pause) {
    const { reason } = state.pause
    const text = explainPause(state.pause, now, time => `Waiting until ${time}. ${firstSentence(reason)}`)
    return state.pause.kind === 'limit' ? text : `Waiting. ${text}`
  }
  if (state.today.started >= state.dailyLimit && state.today.date === localDate(now))
    return `Waiting until tomorrow. Today's ${count(state.dailyLimit, 'review')} are used.`
  const first = state.pullRequests.find(item => item.progress._tag === 'Reviewing')
  if (first)
    return `Waiting for the review of ${first.repository === repository ? '' : `${first.repository} `}#${first.number} to finish.`
  return 'Waiting. The review starts within a minute.'
}

/** Answers "was it reviewed, and if not, why or until when?" */
function describe(entry: WatchedPullRequest, state: WatchState, { live, now }: { live: boolean, now: number }): string {
  const { progress } = entry
  switch (progress._tag) {
    case 'Waiting': {
      if (!live)
        return 'Waiting until Pulldemon runs again.'
      const text = describeWait({ ...entry, progress }, state, now)
      return text.startsWith('Waiting') ? text : `Waiting. ${text}`
    }
    case 'Reviewing':
      return live ? `Reviewing now. It started ${ago(progress.startedAt, now)}.` : 'The review stopped halfway. It starts again when Pulldemon runs.'
    case 'Retrying':
      return `Not reviewed yet. ${sentence(progress.reason)}${live ? ` Next try at ${formatTime(progress.retryAt, now)}.` : ''}`
    case 'Unposted':
      return `Reviewed, but the comment is not on GitHub yet. ${sentence(progress.reason)}${live ? ` Next try at ${formatTime(progress.retryAt, now)}.` : ''}`
    case 'Reviewed':
      return `${describeResult(progress.result, ago(progress.at, now))}${progress.commentUrl ? '' : ' It closed before the comment was posted.'}`
    case 'NotReviewed':
      return `Not reviewed. ${sentence(progress.reason)}${progress.cause === 'closed' ? '' : `\nTry again: npx pulldemon review ${entry.url} --post`}`
    case 'Skipped':
      return `Not reviewed. ${sentence(progress.reason)}`
  }
}

const ORDER: Record<WatchedPullRequest['progress']['_tag'], number> = { Reviewing: 0, Unposted: 1, Waiting: 2, Retrying: 2, NotReviewed: 3, Reviewed: 3, Skipped: 4 }

/** The answer to `pulldemon status`. `live` says if the watcher runs right now. */
export function formatWatchStatus(state: WatchState, { live, now, installed = false, until }: { live: boolean, now: number, installed?: boolean, until?: string }): string {
  const { repositories, pullRequests, today, dailyLimit, finished } = state
  const lines: string[] = []
  const ended = until !== undefined && now >= trialEndsAt(until)
  if (live) {
    const checks = repositories.map(item => item.checkedAt).filter(at => at !== undefined)
    const name = repositories.length === 1 ? repositories[0]!.name : `${repositories.length} repos`
    lines.push(`Watching ${name}. ${checks.length > 0 ? `Last check: ${ago(Math.max(...checks), now)}.` : 'GitHub has not answered yet.'}`)
  }
  else if (ended) {
    lines.push(formatTrialEnd({ until, repositories: repositories.map(item => item.name), installed }).trimEnd())
  }
  else {
    lines.push('Pulldemon is not running on this machine. New commits wait.', '', 'Start it:', installed ? '  pulldemon watch --install' : '  npx pulldemon watch')
  }

  if (live && state.pause && state.pause.until > now) {
    const { kind, reason } = state.pause
    lines.push('', kind === 'limit' ? `Paused until ${formatTime(state.pause.until, now)}. ${firstSentence(reason)}` : `Paused. ${explainPause(state.pause, now, String)}`)
  }

  const broken = live ? repositories.filter(item => item.problem) : []
  if (broken.length > 0)
    lines.push('', 'Not watched now:', ...broken.map(({ name, problem }) => `  ${name}  ${sentence(problem!.reason)}${problem!.retryAt ? ` Next try at ${formatTime(problem!.retryAt, now)}.` : ''}`))

  const finishedAt = ({ progress }: WatchedPullRequest): number => progress._tag === 'Reviewed' || progress._tag === 'NotReviewed' ? progress.at : 0
  const sorted = pullRequests.toSorted((a, b) => ORDER[a.progress._tag] - ORDER[b.progress._tag] || finishedAt(b) - finishedAt(a))
  const old = new Set(sorted.filter(entry => finishedAt(entry) > 0).slice(MAX_RESULTS))
  for (const entry of sorted.filter(item => !old.has(item))) {
    const title = clean(entry.title)
    lines.push('', `  ${entry.repository} #${entry.number}  ${title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE - 1).trimEnd()}…` : title}`.trimEnd(), ...describe(entry, state, { live, now }).split('\n').map(text => `    ${text}`))
  }
  if (old.size > 0)
    lines.push('', `${count(old.size, 'older result')} are not shown. See them with npx pulldemon status --json.`)
  if (pullRequests.length === 0 && live)
    lines.push('', 'You have no open pull requests here.')

  lines.push('', `Reviews today: ${today.date === localDate(now) ? today.started : 0} of ${dailyLimit}. Finished in total: ${finished}.`)
  if (until !== undefined && !ended)
    lines.push(`The trial ends after ${formatDay(until)}.`)
  lines.push(AI_RULE)
  const others = repositories.reduce((sum, item) => sum + item.others, 0)
  if (others > 0)
    lines.push(`Other people opened ${count(others, 'pull request')}. Pulldemon does not review ${others === 1 ? 'it' : 'those'}.`)
  return `${lines.join('\n')}\n`
}

/** One line of the running log. It is empty when another line already says the same. */
export function formatWatchEvent(event: WatchEvent, state: WatchState, now: number): string {
  const line = (text: string): string => `${formatTime(now, now)}  ${text}\n`
  switch (event._tag) {
    case 'PullRequest': {
      const { repository, number, headSha, progress } = event.pullRequest
      const name = `${repository} #${number}`
      if (progress._tag === 'Waiting')
        return line(`${name}  Found commit ${headSha.slice(0, 7)}. ${describeWait({ ...event.pullRequest, progress }, state, now).replace(/^Waiting\. /, '')}`)
      if (progress._tag === 'Reviewing')
        return line(`${name}  Reviewing ${headSha.slice(0, 7)}.`)
      if (progress._tag === 'Reviewed' && progress.commentUrl)
        return line(`${name}  ${describeResult(progress.result)} ${progress.commentUrl}`)
      return line(`${name}  ${describe(event.pullRequest, state, { live: true, now }).replace('\n', '\n       ')}`)
    }
    case 'Repository': {
      const { name, problem } = event.repository
      if (!problem)
        return line(`${name}  GitHub answers again.`)
      return line(`${name}  ${sentence(problem.reason)} ${problem.retryAt ? `Next try at ${formatTime(problem.retryAt, now)}.` : 'Pulldemon keeps trying.'}`)
    }
    case 'Paused': {
      const { pause } = state
      return pause ? line(explainPause(pause, now, time => `${firstSentence(pause.reason)} Reviews go on at ${time}.`)) : ''
    }
    case 'DailyLimit':
      return line(`Today's ${count(state.dailyLimit, 'review')} are used. Reviews go on tomorrow.`)
    case 'FirstCheck': {
      if (state.repositories.every(item => item.problem))
        return ''
      return line(`GitHub answers. You have ${event.open === 0 ? 'no open pull requests here. Waiting for one' : `${count(event.open, 'open pull request')} here`}.`)
    }
    case 'Woke':
      return line(`This machine slept for ${formatSpan(event.sleptMs)}. Looking for new commits.`)
  }
}
