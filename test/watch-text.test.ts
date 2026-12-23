import type { Progress, WatchState } from '../src/watch/state.ts'
import { describe, expect, it } from 'vitest'
import { createWatchState } from '../src/watch/state.ts'
import { formatWatchEvent, formatWatchStatus } from '../src/watch/text.ts'

const NOW = new Date(2026, 11, 24, 14, 0, 0).getTime()
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const review = { result: { _tag: 'Problems' as const, count: 2 }, headSha: 'a', baseSha: 'b', body: '' }

const EVERY_PROGRESS: Record<string, Progress> = {
  quiet: { _tag: 'Waiting', pushedAt: NOW - 40_000 },
  due: { _tag: 'Waiting', pushedAt: NOW - HOUR },
  reviewing: { _tag: 'Reviewing', startedAt: NOW - 2 * MINUTE },
  retrying: { _tag: 'Retrying', reason: 'The answer was cut off.', retryAt: NOW + 10 * MINUTE },
  unposted: { _tag: 'Unposted', review, reason: 'GitHub did not answer.', retryAt: NOW + MINUTE, tries: 1 },
  clear: { _tag: 'Reviewed', result: { _tag: 'Clear' }, at: NOW - 4 * MINUTE, commentUrl: 'https://github.com/acme/app/pull/1#issuecomment-1' },
  problems: { _tag: 'Reviewed', result: review.result, at: NOW - 26 * HOUR, commentUrl: 'https://github.com/acme/app/pull/1#issuecomment-1' },
  one: { _tag: 'Reviewed', result: { _tag: 'Problems', count: 1 }, at: NOW - 30_000, commentUrl: 'https://github.com/acme/app/pull/1#issuecomment-1' },
  look: { _tag: 'Reviewed', result: { _tag: 'Look', reason: 'It changes who can deploy.' }, at: NOW - 3 * HOUR, commentUrl: 'https://github.com/acme/app/pull/1#issuecomment-1' },
  partial: { _tag: 'Reviewed', result: { _tag: 'Partial', reason: '2 files were too large.' }, at: NOW - 3 * HOUR, commentUrl: 'https://github.com/acme/app/pull/1#issuecomment-1' },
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
    ['clear', 'No problems found, 4 min ago.'],
    ['problems', 'Fix 2 problems. Reviewed 1 day ago.'],
    ['one', 'Fix 1 problem. Reviewed 30 seconds ago.'],
    ['look', 'Please look. It changes who can deploy. Reviewed 3 h ago.'],
    ['partial', 'Only partly reviewed, 3 h ago. 2 files were too large.'],
    ['uncommented', 'Fix 2 problems. Reviewed 3 h ago. It closed before the comment was posted.'],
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
      .toBe('Waiting until tomorrow. Today\'s 20 reviews are used.')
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

  it('names the review that runs first', () => {
    const text = formatWatchStatus(stateWith([EVERY_PROGRESS.due!, EVERY_PROGRESS.reviewing!]), { live: true, now: NOW })
    expect(text).toContain('Waiting for the review of #2 to finish.')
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
    No problems found, 4 min ago.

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
    expect(text).toContain('You have no open pull requests here.')
  })

  it('hides older results, and says how many', () => {
    const text = formatWatchStatus(stateWith(Array.from({ length: 14 }, (_, index) => ({ _tag: 'Reviewed', result: { _tag: 'Clear' }, at: NOW - index * HOUR, commentUrl: 'x' }))), { live: true, now: NOW })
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
    expect(formatWatchEvent({ _tag: 'DailyLimit' }, stateWith([]), NOW)).toBe('14:00  Today\'s 20 reviews are used. Reviews go on tomorrow.\n')
    expect(formatWatchEvent({ _tag: 'Woke', sleptMs: 3 * HOUR }, stateWith([]), NOW)).toBe('14:00  This machine slept for 3 h. Looking for new commits.\n')
  })

  it('tells a quiet screen from a broken one', () => {
    expect(formatWatchEvent({ _tag: 'FirstCheck', open: 0 }, stateWith([]), NOW)).toBe('14:00  GitHub answers. You have no open pull requests here. Waiting for one.\n')
    expect(formatWatchEvent({ _tag: 'FirstCheck', open: 1 }, stateWith([]), NOW)).toBe('14:00  GitHub answers. You have 1 open pull request here.\n')
    const offline = stateWith([], { repositories: [{ name: 'acme/app', others: 0, problem: { reason: 'GitHub did not answer.' } }] })
    expect(formatWatchEvent({ _tag: 'FirstCheck', open: 0 }, offline, NOW)).toBe('')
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
