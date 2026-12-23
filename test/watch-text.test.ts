import type { Progress, WatchState } from '../src/watch/state.ts'
import { describe, expect, it } from 'vitest'
import { createWatchState } from '../src/watch/state.ts'
import { formatWatchEvent, formatWatchStatus } from '../src/watch/text.ts'

const NOW = new Date(2026, 11, 24, 14, 0, 0).getTime()
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const review = { result: { outcome: 'problems' as const, headline: 'Fix 2 problems before you merge.' }, headSha: 'a', baseSha: 'b', body: '' }

const EVERY_PROGRESS: Record<string, Progress> = {
  quiet: { _tag: 'Waiting', pushedAt: NOW - 40_000 },
  due: { _tag: 'Waiting', pushedAt: NOW - HOUR },
  reviewing: { _tag: 'Reviewing', startedAt: NOW - 2 * MINUTE },
  retrying: { _tag: 'Retrying', reason: 'The answer was cut off.', retryAt: NOW + 10 * MINUTE },
  unposted: { _tag: 'Unposted', review, reason: 'GitHub did not answer.', retryAt: NOW + MINUTE, tries: 1 },
  clear: { _tag: 'Reviewed', result: { outcome: 'clear', headline: 'No problems found.' }, at: NOW - 4 * MINUTE, commentUrl: 'https://github.com/acme/app/pull/1#issuecomment-1' },
  problems: { _tag: 'Reviewed', result: review.result, at: NOW - 26 * HOUR, commentUrl: 'https://github.com/acme/app/pull/1#issuecomment-1' },
  one: { _tag: 'Reviewed', result: { outcome: 'problems', headline: 'Fix 1 problem before you merge.' }, at: NOW - 30_000, commentUrl: 'https://github.com/acme/app/pull/1#issuecomment-1' },
  look: { _tag: 'Reviewed', result: { outcome: 'look', headline: 'Please read release.yml yourself. No problems found.' }, at: NOW - 3 * HOUR, commentUrl: 'https://github.com/acme/app/pull/1#issuecomment-1' },
  partial: { _tag: 'Reviewed', result: { outcome: 'partial', headline: 'Please read the rest yourself. No problems found in the part reviewed.' }, at: NOW - 3 * HOUR, commentUrl: 'https://github.com/acme/app/pull/1#issuecomment-1' },
  uncommented: { _tag: 'Reviewed', result: review.result, at: NOW - 3 * HOUR },
  failed: { _tag: 'NotReviewed', cause: 'failed', reason: 'The answer was cut off.', at: NOW - HOUR },
  closed: { _tag: 'NotReviewed', cause: 'closed', reason: 'It closed before the review finished.', at: NOW - HOUR },
  draft: { _tag: 'Skipped', reason: 'It is a draft. Mark it ready to get a review.' },
}

function stateWith(progress: Progress | Progress[], changes: Partial<WatchState> = {}): WatchState {
  return {
    ...createWatchState(['acme/app'], 20, NOW),
    repositories: [{ name: 'acme/app', others: 0, checkedAt: NOW - 20_000 }],
    pullRequests: [progress].flat().map((entry, index) => ({ repository: 'acme/app', number: index + 1, title: 'Export orders', url: `https://github.com/acme/app/pull/${index + 1}`, headSha: 'a'.repeat(40), baseRef: 'main', attempts: 0, progress: entry })),
    ...changes,
  }
}
function line(progress: Progress, changes: Partial<WatchState> = {}, live = true): string {
  return formatWatchStatus(stateWith(progress, changes), { live, now: NOW }).split('\n').filter(text => text.startsWith('    ')).map(text => text.trim()).join('\n')
}

describe('pulldemon status while watching', () => {
  it.each([
    ['quiet', 'Waiting. The review starts in 50 seconds if you push nothing else.'],
    ['due', 'Waiting. The review starts within a minute.'],
    ['reviewing', 'Reviewing now. It started 2 min ago.'],
    ['retrying', 'Not reviewed yet. The answer was cut off. Next try at 14:10.'],
    ['unposted', 'Reviewed, but the comment is not on GitHub yet. GitHub did not answer. Next try at 14:01.'],
    ['clear', 'No problems found. Reviewed 4 min ago.'],
    ['problems', 'Fix 2 problems before you merge. Reviewed 1 day ago.'],
    ['one', 'Fix 1 problem before you merge. Reviewed 30 seconds ago.'],
    ['look', 'Please read release.yml yourself. No problems found. Reviewed 3 h ago.'],
    ['partial', 'Please read the rest yourself. No problems found in the part reviewed. Reviewed 3 h ago.'],
    ['uncommented', 'Fix 2 problems before you merge. Reviewed 3 h ago. It closed before the comment was posted.'],
    ['failed', 'Not reviewed. The answer was cut off.\nTry again: npx pulldemon review https://github.com/acme/app/pull/1 --post'],
    ['closed', 'Not reviewed. It closed before the review finished.'],
    ['draft', 'Not reviewed. It is a draft. Mark it ready to get a review.'],
  ])('says where a pull request stands: %s', (name, text) => {
    expect(line(EVERY_PROGRESS[name]!)).toBe(text)
  })

  it('always says until when it waits', () => {
    const waiting = EVERY_PROGRESS.due!
    expect(line(waiting, { pause: { kind: 'limit', reason: 'Claude reached its usage limit. Retry after capacity returns.', until: NOW + 3 * HOUR } }))
      .toBe('Waiting until 17:00. Claude reached its usage limit.')
    expect(line(waiting, { pause: { kind: 'limit', reason: 'Claude reached its usage limit.', until: NOW + 72 * HOUR } }))
      .toBe('Waiting until 27 Dec at 14:00. Claude reached its usage limit.')
    expect(line(waiting, { pause: { kind: 'limitWithoutReset', reason: 'Codex reached its usage limit.', until: NOW + 30 * MINUTE } }))
      .toBe('Waiting. Codex reached its usage limit and gave no reset time. Next try at 14:30.')
    expect(line(waiting, { pause: { kind: 'login', reason: 'Claude authentication failed. Run claude auth login, then retry.', until: NOW + 15 * MINUTE } }))
      .toBe('Waiting. Claude authentication failed. Run claude auth login, then retry. Next try at 14:15.')
    expect(line(waiting, { today: { date: '2026-12-24', started: 20 } }))
      .toBe('Waiting until tomorrow. The daily limit of 20 reviews is used.')
    expect(line(waiting, { repositories: [{ name: 'acme/app', others: 0, problem: { reason: 'GitHub did not answer.' } }] }))
      .toBe('Waiting for GitHub to answer.')
  })

  it('shows a pause at the top, also when no pull request waits', () => {
    const top = (pause: WatchState['pause']): string => formatWatchStatus(stateWith([], pause ? { pause } : {}), { live: true, now: NOW }).split('\n')[2]!
    expect(top({ kind: 'limit', reason: 'Claude reached its usage limit. Retry after capacity returns.', until: NOW + HOUR })).toBe('Paused until 15:00. Claude reached its usage limit.')
    expect(top({ kind: 'login', reason: 'Claude Code is not signed in. Run claude auth login.', until: NOW + HOUR })).toBe('Paused. Claude Code is not signed in. Run claude auth login. Next try at 15:00.')
    expect(top({ kind: 'limit', reason: 'Old.', until: NOW - HOUR })).toBe('You have no open pull requests here.')
  })

  it('shows the last day of a trial from the start, and what to do after it', () => {
    const state = stateWith(EVERY_PROGRESS.clear!, { finished: 31 })
    expect(formatWatchStatus(state, { live: true, now: NOW, until: '2026-12-24' })).toContain('The trial ends after 24 December 2026.')
    const ended = formatWatchStatus(state, { live: false, now: NOW, until: '2026-12-23' })
    expect(ended).toMatch(/^The trial ended on 23 December 2026, so reviews have stopped\. To review each push again, run:\n {2}npx pulldemon watch acme\/app\n/)
    expect(ended).toContain('Finished in total: 31.')
    expect(ended).not.toContain('is not running')
  })

  it('names the review that runs now, and promises a start only to the next one', () => {
    const running = formatWatchStatus(stateWith([EVERY_PROGRESS.due!, EVERY_PROGRESS.reviewing!, EVERY_PROGRESS.quiet!]), { live: true, now: NOW })
    expect(running.match(/Waiting for the review of #2 to finish\./g)).toHaveLength(2)

    const line = formatWatchStatus(stateWith([1, 2, 3].map(hours => ({ _tag: 'Waiting', pushedAt: NOW - hours * HOUR }))), { live: true, now: NOW })
    expect(line.match(/within a minute/g)).toHaveLength(1)
    expect(line).toContain('Waiting. 1 other review starts first.')
    expect(line).toContain('Waiting. 2 other reviews start first.')
  })

  it.each([
    ['a plan limit', { pause: { kind: 'limit', reason: 'Claude reached its usage limit.', until: NOW + 3 * HOUR } }, 'Waiting until 17:00. Claude reached its usage limit.'],
    ['the daily limit', { today: { date: '2026-12-24', started: 20 } }, 'Waiting until tomorrow. The daily limit of 20 reviews is used.'],
    ['a silent GitHub', { repositories: [{ name: 'acme/app', others: 0, problem: { reason: 'GitHub did not answer.' } }] }, 'Waiting for GitHub to answer.'],
  ] as [string, Partial<WatchState>, string][])('counts down to no review that cannot start: %s', (_name, changes, text) => {
    expect(line(EVERY_PROGRESS.quiet!, changes)).toBe(text)
  })

  it('never names a next try that is already over', () => {
    const late: Progress = { _tag: 'Retrying', reason: 'The answer was cut off.', retryAt: NOW - HOUR }
    expect(line(late, { pause: { kind: 'limit', reason: 'Claude reached its usage limit.', until: NOW + 3 * HOUR } })).toBe('Not reviewed yet. The answer was cut off. Waiting until 17:00. Claude reached its usage limit.')
    expect(line(late)).toBe('Not reviewed yet. The answer was cut off. Waiting. The review starts within a minute.')
    expect(line({ ...EVERY_PROGRESS.unposted, retryAt: NOW - HOUR } as Progress)).toBe('Reviewed, but the comment is not on GitHub yet. GitHub did not answer. Next try within a minute.')
  })

  it('promises no comment while GitHub does not answer', () => {
    const silent: Partial<WatchState> = { repositories: [{ name: 'acme/app', others: 0, problem: { reason: 'GitHub did not answer.' } }] }
    for (const retryAt of [NOW - HOUR, NOW + HOUR])
      expect(line({ ...EVERY_PROGRESS.unposted, retryAt } as Progress, silent)).toBe('Reviewed, but the comment is not on GitHub yet. Waiting for GitHub to answer.')
  })

  it('puts nobody in line behind a repo that it cannot read', () => {
    const state = stateWith([EVERY_PROGRESS.quiet!, EVERY_PROGRESS.due!], { repositories: [{ name: 'acme/app', others: 0, checkedAt: NOW }, { name: 'acme/web', others: 0, problem: { reason: 'GitHub did not answer.' } }] })
    state.pullRequests[1]!.repository = 'acme/web'
    expect(formatWatchStatus(state, { live: true, now: NOW })).toContain('Waiting. The review starts in 50 seconds if you push nothing else.')
  })

  it('does not count what it could not read', () => {
    const silent = stateWith([], { repositories: [{ name: 'acme/app', others: 0, problem: { reason: 'GitHub did not answer.' } }] })
    expect(formatWatchStatus(silent, { live: true, now: NOW })).not.toContain('You have no open pull requests')
    expect(formatWatchStatus(createWatchState(['acme/app'], 20, NOW), { live: true, now: NOW })).not.toContain('You have no open pull requests')
  })

  it('uses the right word for one', () => {
    expect(line(EVERY_PROGRESS.due!, { dailyLimit: 1, today: { date: '2026-12-24', started: 1 } })).toBe('Waiting until tomorrow. The daily limit of 1 review is used.')
  })

  it('promises no new start after the third crash', () => {
    const state = stateWith(EVERY_PROGRESS.reviewing!)
    state.pullRequests[0]!.attempts = 3
    const text = formatWatchStatus(state, { live: false, now: NOW })
    expect(text).not.toContain('It starts again')
    expect(text).toContain('Not reviewed. Pulldemon stopped 3 times during this review.\n    Try again: npx pulldemon review https://github.com/acme/app/pull/1 --post')
  })

  it('never says that something runs when the watcher is off', () => {
    const state = stateWith(Object.values(EVERY_PROGRESS))
    const text = formatWatchStatus(state, { live: false, now: NOW })
    expect(text).toMatch(/^Pulldemon is not running on this machine\. New commits wait\.\n\nStart it:\n {2}npx pulldemon watch\n/)
    expect(text).not.toMatch(/Reviewing now|Next try|starts at|within a minute/)
    expect(text).toContain('Waiting until Pulldemon runs again.')
  })

  it('reads well as a whole', () => {
    const state = stateWith([EVERY_PROGRESS.clear!, EVERY_PROGRESS.reviewing!, EVERY_PROGRESS.draft!], { today: { date: '2026-12-24', started: 7 }, finished: 31 })
    state.repositories[0]!.others = 4
    expect(`\n${formatWatchStatus(state, { live: true, now: NOW })}`).toBe(`
Watching acme/app. Last check: 20 seconds ago.

  acme/app #2  Export orders
    Reviewing now. It started 2 min ago.

  acme/app #1  Export orders
    No problems found. Reviewed 4 min ago.

  acme/app #3  Export orders
    Not reviewed. It is a draft. Mark it ready to get a review.

Reviews today: 7 of 20. Finished in total: 31.
Automatic reviews use Claude, an API key or a model on this machine. OpenAI asks for a key when nobody starts the review.
Other people opened 4 pull requests. Pulldemon does not review those.
`)
  })

  it('shows a repository that it cannot read, before anything else', () => {
    const state = stateWith([], { repositories: [{ name: 'acme/app', others: 0, checkedAt: NOW }, { name: 'acme/web', others: 0, problem: { reason: 'GitHub asked for fewer requests.', retryAt: NOW + HOUR } }] })
    const text = formatWatchStatus(state, { live: true, now: NOW })
    expect(text).toContain('Watching 2 repos. Last check: just now.\n\nNot watched now:\n  acme/web  GitHub asked for fewer requests. Next try at 15:00.\n')
    expect(text).not.toContain('You have no open pull requests')
  })

  it('hides older results, and says how many', () => {
    const text = formatWatchStatus(stateWith(Array.from({ length: 14 }, (_, index) => ({ _tag: 'Reviewed', result: { outcome: 'clear', headline: 'No problems found.' }, at: NOW - index * HOUR, commentUrl: 'x' }))), { live: true, now: NOW })
    expect(text.match(/No problems found/g)).toHaveLength(10)
    expect(text).toContain('4 older results are not shown. See them with npx pulldemon status --json.')
  })

  it('cannot be tricked by control characters in a title', () => {
    const state = stateWith(EVERY_PROGRESS.clear!)
    state.pullRequests[0]!.title = 'Fix\u001B[2J\r\nReady'
    // eslint-disable-next-line no-control-regex
    expect(formatWatchStatus(state, { live: true, now: NOW })).not.toMatch(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/)
  })
})

describe('the running log of pulldemon watch', () => {
  it('promises no start time to a pull request in line', () => {
    const state = stateWith([EVERY_PROGRESS.due!])
    expect(formatWatchEvent({ _tag: 'PullRequest', pullRequest: state.pullRequests[0]! }, state, NOW)).toBe('14:00  acme/app #1  Found commit aaaaaaa. Its review is in line.\n')
    const paused = stateWith([EVERY_PROGRESS.due!], { pause: { kind: 'limit', reason: 'Claude reached its usage limit.', until: NOW + 3 * HOUR } })
    expect(formatWatchEvent({ _tag: 'PullRequest', pullRequest: paused.pullRequests[0]! }, paused, NOW)).toBe('14:00  acme/app #1  Found commit aaaaaaa. Waiting until 17:00. Claude reached its usage limit.\n')
  })

  it('prints one line for each change, with the time and the pull request', () => {
    const state = stateWith([EVERY_PROGRESS.clear!, EVERY_PROGRESS.quiet!])
    const [reviewed, waiting] = state.pullRequests
    expect(formatWatchEvent({ _tag: 'PullRequest', pullRequest: reviewed! }, state, NOW)).toBe('14:00  acme/app #1  No problems found. https://github.com/acme/app/pull/1#issuecomment-1\n')
    expect(formatWatchEvent({ _tag: 'PullRequest', pullRequest: waiting! }, state, NOW)).toBe('14:00  acme/app #2  Found commit aaaaaaa. The review starts in 50 seconds if you push nothing else.\n')
  })

  it('explains every pause', () => {
    const paused = (pause: WatchState['pause']): string => formatWatchEvent({ _tag: 'Paused' }, stateWith([], pause ? { pause } : {}), NOW)
    expect(paused({ kind: 'limit', reason: 'Claude reached its usage limit. Retry after capacity returns.', until: NOW + HOUR })).toBe('14:00  Claude reached its usage limit. Reviews go on at 15:00.\n')
    expect(paused({ kind: 'limitWithoutReset', reason: 'Codex reached its usage limit.', until: NOW + HOUR })).toBe('14:00  Codex reached its usage limit and gave no reset time. Next try at 15:00.\n')
    expect(paused({ kind: 'login', reason: 'Run claude auth login.', until: NOW + HOUR })).toBe('14:00  Run claude auth login. Next try at 15:00.\n')
    expect(formatWatchEvent({ _tag: 'DailyLimit' }, stateWith([]), NOW)).toBe('14:00  The daily limit of 20 reviews is used. Reviews go on tomorrow.\n')
    expect(formatWatchEvent({ _tag: 'Woke', sleptMs: 3 * HOUR }, stateWith([]), NOW)).toBe('14:00  This machine slept for 3 h. Looking for new commits.\n')
  })

  it('tells a quiet screen from a broken one', () => {
    expect(formatWatchEvent({ _tag: 'FirstCheck', open: 0 }, stateWith([]), NOW)).toBe('14:00  GitHub answers. You have no open pull requests here. Waiting for one.\n')
    expect(formatWatchEvent({ _tag: 'FirstCheck', open: 1 }, stateWith([]), NOW)).toBe('14:00  GitHub answers. You have 1 open pull request here.\n')
    const offline = stateWith([], { repositories: [{ name: 'acme/app', others: 0, problem: { reason: 'GitHub did not answer.' } }] })
    expect(formatWatchEvent({ _tag: 'FirstCheck', open: 0 }, offline, NOW)).toBe('')
    const half = stateWith([], { repositories: [{ name: 'acme/app', others: 0, checkedAt: NOW }, ...offline.repositories] })
    expect(formatWatchEvent({ _tag: 'FirstCheck', open: 2 }, half, NOW)).toBe('14:00  GitHub answers for 1 of 2 repos. You have 2 open pull requests here.\n')
    expect(formatWatchEvent({ _tag: 'Repository', repository: offline.repositories[0]! }, offline, NOW)).toBe('14:00  acme/app  GitHub did not answer. Pulldemon keeps trying.\n')
    expect(formatWatchEvent({ _tag: 'Repository', repository: stateWith([]).repositories[0]! }, offline, NOW)).toBe('14:00  acme/app  GitHub answers again.\n')
  })
})

describe('the words of pulldemon watch', () => {
  it('uses short sentences, no dashes, no old verdict words and no inside words', () => {
    const states = [true, false].map(live => formatWatchStatus(stateWith(Object.values(EVERY_PROGRESS)), { live, now: NOW }))
    const events = Object.values(EVERY_PROGRESS).map((progress) => {
      const state = stateWith(progress)
      return formatWatchEvent({ _tag: 'PullRequest', pullRequest: state.pullRequests[0]! }, state, NOW)
    })
    const prose = [...states, ...events].join('\n').replace(/https?:\/\/\S+/g, 'link').replace(/npx pulldemon.*$/gm, '')
    expect(prose).not.toMatch(/\b(?:Delicate|Blocked|Ready|Dismissal|Deferred|Skipped|Contained|Reviewable|Sensitive)\b/)
    expect(prose).not.toMatch(/\b(?:daemon|lane|relay|provider|backend|worker|poll|repository|repositories)\b/i)
    expect(prose).not.toMatch(/—|–| - |\d%/)
    for (const sentence of prose.split(/(?<=[.?!])\s+|\n+/))
      expect(sentence.split(/\s+/).length).toBeLessThanOrEqual(20)
  })
})
