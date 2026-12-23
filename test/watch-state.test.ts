import type { Progress } from '../src/watch/state.ts'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createWatchState, pruneClosed, QUIET_MS, readWatchState, resumeWatchState, writeWatchState } from '../src/watch/state.ts'

const REPO = 'acme/app'
const START = new Date(2026, 11, 24, 12, 0, 0).getTime()
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const sha = (name: string): string => name.padEnd(40, '0')

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pulld-watch-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const waiting = { repository: REPO, number: 1, title: '', url: '', headSha: sha('aa'), baseRef: 'main', attempts: 0, progress: { _tag: 'Waiting', pushedAt: START } }

describe('the saved state of pulldemon watch', () => {
  it.each([
    ['cut text', '{"version":1'],
    ['another version', JSON.stringify({ ...createWatchState([REPO], 20, START), version: 2 })],
    ['an empty entry', JSON.stringify({ ...createWatchState([REPO], 20, START), pullRequests: [null] })],
    ['an entry without a commit', JSON.stringify({ ...createWatchState([REPO], 20, START), pullRequests: [{ ...waiting, headSha: undefined }] })],
    ['a progress that nobody knows', JSON.stringify({ ...createWatchState([REPO], 20, START), pullRequests: [{ ...waiting, progress: { _tag: 'Dancing' } }] })],
    ['a progress without its time', JSON.stringify({ ...createWatchState([REPO], 20, START), pullRequests: [{ ...waiting, progress: { _tag: 'Waiting' } }] })],
    ['a repository without a name', JSON.stringify({ ...createWatchState([REPO], 20, START), repositories: [{}] })],
    ['a broken count', JSON.stringify({ ...createWatchState([REPO], 20, START), today: {} })],
    ['a broken pause', JSON.stringify({ ...createWatchState([REPO], 20, START), pause: { until: 'soon' } })],
  ])('calls a file damaged instead of failing later: %s', (_name, text) => {
    const path = join(dir, 'watch.json')
    writeFileSync(path, text)
    expect(readWatchState(path)).toEqual({ _tag: 'Err', error: { _tag: 'Permanent', message: `${path} is damaged.` } })
  })

  it('reads every kind of progress back', () => {
    const path = join(dir, 'watch.json')
    const review = { result: { outcome: 'clear' as const, headline: 'No problems found.' }, headSha: 'a', baseSha: 'b', body: 'text' }
    const all: Progress[] = [
      { _tag: 'Waiting', pushedAt: 1 },
      { _tag: 'Reviewing', startedAt: 1 },
      { _tag: 'Retrying', reason: 'x', retryAt: 1 },
      { _tag: 'Unposted', review, reason: 'x', retryAt: 1, tries: 1 },
      { _tag: 'Reviewed', result: review.result, at: 1 },
      { _tag: 'NotReviewed', reason: 'x', at: 1, cause: 'failed' },
      { _tag: 'Skipped', reason: 'x' },
    ]
    const state = createWatchState([REPO], 20, START)
    state.pullRequests = all.map((progress, index) => ({ ...waiting, number: index + 1, progress }))
    writeWatchState(path, state)
    expect(readWatchState(path)).toEqual({ _tag: 'Ok', value: state })
  })

  it('starts an interrupted review again at once', () => {
    const state = createWatchState([REPO], 20, START)
    state.pullRequests.push({ repository: REPO, number: 1, title: '', url: '', headSha: sha('aa'), baseRef: 'main', attempts: 1, progress: { _tag: 'Reviewing', startedAt: START } })
    expect(resumeWatchState(state, [REPO], 20, START + 1000).pullRequests[0]).toMatchObject({ attempts: 1, progress: { _tag: 'Waiting', pushedAt: START + 1000 - QUIET_MS } })
  })

  it('gives up on a commit whose review keeps killing the process', () => {
    const state = createWatchState([REPO], 20, START)
    state.pullRequests.push({ repository: REPO, number: 1, title: '', url: '', headSha: sha('aa'), baseRef: 'main', attempts: 3, progress: { _tag: 'Reviewing', startedAt: START } })
    const [entry] = resumeWatchState(state, [REPO], 20, START + MINUTE).pullRequests
    expect(entry!.progress).toMatchObject({ _tag: 'NotReviewed', cause: 'interrupted' })
    // Restarting does not hide the crash loop.
    expect(resumeWatchState({ ...state, pullRequests: [entry!] }, [REPO], 20, START + HOUR).pullRequests[0]!.progress).toMatchObject({ _tag: 'NotReviewed' })
  })

  it('keeps the state file private, and reports a damaged one', () => {
    const path = join(dir, 'watch.json')
    writeWatchState(path, createWatchState([REPO], 20, START))
    expect(statSync(path).mode & 0o777).toBe(0o600)
    writeFileSync(path, '{"version":1')
    expect(readWatchState(path)).toMatchObject({ _tag: 'Err' })
  })

  it('starts empty when no file exists', () => {
    expect(readWatchState(join(dir, 'none.json'))).toEqual({ _tag: 'Ok', value: undefined })
  })

  it('continues from the last run, but drops repositories that the person removed', () => {
    const state = createWatchState([REPO, 'acme/old'], 20, START)
    const reviewed = { title: '', url: '', headSha: sha('aa'), baseRef: 'main', attempts: 1, progress: { _tag: 'Reviewed' as const, result: { outcome: 'clear' as const, headline: 'No problems found.' }, at: START } }
    state.pullRequests.push({ ...reviewed, repository: REPO, number: 1 }, { ...reviewed, repository: 'acme/old', number: 2 })
    state.pause = { kind: 'limit', reason: 'limit', until: START + HOUR }
    state.today.started = 4
    state.finished = 31
    writeWatchState(join(dir, 'deep', 'watch.json'), state)
    const saved = readWatchState(join(dir, 'deep', 'watch.json'))
    const resumed = resumeWatchState(saved._tag === 'Ok' ? saved.value! : state, [REPO, 'acme/new'], 5, START + MINUTE)
    expect(resumed).toMatchObject({ dailyLimit: 5, finished: 31, today: { started: 4 }, pause: { until: START + HOUR }, pullRequests: [{ number: 1, progress: { _tag: 'Reviewed' } }] })
    expect(resumed.repositories.map(repository => repository.name)).toEqual([REPO, 'acme/new'])
  })

  it.each(['login', 'limitWithoutReset'] as const)('tries again at once after a restart, because the person may have fixed it: %s', (kind) => {
    const state = createWatchState([REPO], 20, START)
    state.pause = { kind, reason: 'Run claude auth login.', until: START + 15 * MINUTE }
    expect(resumeWatchState(state, [REPO], 20, START + MINUTE).pause).toBeUndefined()
  })

  it('forgets an old plan limit and the count of an earlier day', () => {
    const state = createWatchState([REPO], 20, START)
    state.pause = { kind: 'limit', reason: 'limit', until: START + HOUR }
    state.today.started = 20
    const resumed = resumeWatchState(state, [REPO], 20, START + 24 * HOUR)
    expect(resumed.pause).toBeUndefined()
    expect(resumed.today).toEqual({ date: '2026-12-25', started: 0 })
  })

  it('keeps the ten newest closed pull requests, and every open one', () => {
    const state = createWatchState([REPO], 20, START)
    for (let number = 1; number <= 15; number++)
      state.pullRequests.push({ repository: REPO, number, title: '', url: '', headSha: sha('aa'), baseRef: 'main', attempts: 1, progress: { _tag: 'Reviewed', result: { outcome: 'clear' as const, headline: 'No problems found.' }, at: START } })
    pruneClosed(state, entry => entry.number === 1)
    expect(state.pullRequests.map(entry => entry.number)).toEqual([1, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15])
  })
})
