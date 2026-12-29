import type { ExecutionLane } from '../src/protocol.ts'
import { expect, it } from 'vitest'
import { createLanePauses, describePause, LIMIT_PAUSE_REASON } from '../src/lane-pauses.ts'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const START = Date.UTC(2026, 11, 24, 10, 0)
const BOTH: ExecutionLane[] = ['review', 'patch']

function lanes(saved?: string) {
  const clock = { now: START }
  return { clock, pauses: createLanePauses({ now: () => clock.now, random: () => 0.5, ...(saved ? { saved } : {}) }) }
}

it('starts the lanes again soon after the reset of a plan limit', () => {
  const { clock, pauses } = lanes()
  pauses.pauseForLimit([START + 4 * HOUR])
  expect(pauses.list()).toEqual(BOTH)
  clock.now = START + 4 * HOUR
  expect(pauses.endLimit()).toBe(false)
  clock.now += 5 * MINUTE
  expect(pauses.endLimit()).toBe(true)
  expect(pauses.list()).toEqual([])
  expect(pauses.endLimit()).toBe(false)
})

it('waits for the first plan that comes back', () => {
  const { pauses } = lanes()
  pauses.pauseForLimit([START + 9 * HOUR, START + 2 * HOUR])
  expect(pauses.read('review')).toEqual({ by: 'limit', until: expect.any(Number), hasReset: true })
  expect((pauses.read('review') as { until: number }).until).toBeLessThanOrEqual(START + 2 * HOUR + 5 * MINUTE)
})

it('tries again after an hour and then less often when nobody knows the reset', () => {
  const { clock, pauses } = lanes()
  const waits: number[] = []
  for (let i = 0; i < 6; i++) {
    // A reset in the past is no help either.
    pauses.pauseForLimit([undefined, clock.now - HOUR])
    const pause = pauses.read('review')
    const until = pause?.by === 'limit' ? pause.until : 0
    waits.push(Math.floor((until - clock.now) / HOUR))
    clock.now = until
    expect(pauses.endLimit()).toBe(true)
  }
  expect(waits).toEqual([1, 2, 4, 6, 6, 6])

  // Work that went well means that the plan is back.
  pauses.noteWork()
  pauses.pauseForLimit([undefined])
  clock.now += 65 * MINUTE
  expect(pauses.endLimit()).toBe(true)
})

it.each([
  ['before the limit', (pauses: ReturnType<typeof createLanePauses>) => {
    pauses.pause(['patch'])
    pauses.pauseForLimit([START + HOUR])
  }],
  ['during the limit', (pauses: ReturnType<typeof createLanePauses>) => {
    pauses.pauseForLimit([START + HOUR])
    pauses.pause(['patch'])
  }],
])('never starts a lane that a person paused %s', (_when, pause) => {
  const first = lanes()
  pause(first.pauses)
  expect(first.pauses.list()).toEqual(BOTH)
  expect(first.pauses.read('patch')).toEqual({ by: 'person' })

  // The same after a restart of the daemon.
  for (const { clock, pauses } of [first, lanes(first.pauses.save())]) {
    clock.now = START + 100 * HOUR
    expect(pauses.endLimit()).toBe(true)
    expect(pauses.list()).toEqual(['patch'])
    pauses.resume(['patch'])
    expect(pauses.list()).toEqual([])
    expect(pauses.save()).toBeUndefined()
  }
})

it('does not turn a pause in the profile into a pause of a person', () => {
  const clock = START
  const pauses = createLanePauses({ now: () => clock, pausedByProfile: ['patch'] })
  expect(pauses.list()).toEqual(['patch'])
  expect(pauses.save()).toBeUndefined()
  pauses.pauseForLimit([START + HOUR])
  // The person then removes the pause from the profile and starts the daemon again.
  const { clock: later, pauses: next } = lanes(pauses.save())
  later.now = START + 2 * HOUR
  next.endLimit()
  expect(next.list()).toEqual([])
})

it('says when a limit ends, but only when a provider said so', () => {
  const { pauses } = lanes()
  pauses.pauseForLimit([START + HOUR])
  const { until } = pauses.read('review') as { until: number }
  expect(pauses.reason()).toBe(`${LIMIT_PAUSE_REASON} The plan limit resets at ${new Date(until).toISOString()}.`)
  const unknown = lanes().pauses
  unknown.pauseForLimit([undefined])
  expect(unknown.reason()).toBe(LIMIT_PAUSE_REASON)
})

it('lets a person start a lane before the reset', () => {
  const { pauses } = lanes()
  expect(pauses.pauseForLimit([START + HOUR])).toBe(true)
  // A job that still ran when the limit came is no new try.
  expect(pauses.pauseForLimit([undefined])).toBe(false)
  pauses.resume(['review'])
  expect(pauses.list()).toEqual(['patch'])
  expect(pauses.read('patch')).toMatchObject({ by: 'limit' })
  // The plan is still used up, so the lane waits again.
  expect(pauses.pauseForLimit([START + HOUR])).toBe(true)
  expect(pauses.list()).toEqual(BOTH)
  pauses.resume(BOTH)
  expect(pauses.reason()).toBeUndefined()
})

it.each([
  ['a person', { paused: ['patch'] }, ['patch']],
  // The old file has one reason for both lanes, also when a person paused one of them first.
  ['a limit', { paused: BOTH, reason: 'All ready providers reached their usage limit.' }, BOTH],
])('keeps lanes paused that an older version paused for %s', (_who, saved, paused) => {
  const { clock, pauses } = lanes(JSON.stringify(saved))
  clock.now += 1_000 * HOUR
  expect(pauses.endLimit()).toBe(false)
  expect(pauses.list()).toEqual(paused)
  expect(pauses.read('patch')).toEqual({ by: 'person' })
})

it.each(['', '{', '[]', '{"paused":"review"}', '{"paused":["other"],"limit":{"lanes":["review"],"until":"soon"}}'])('ignores a file that it cannot read: %j', (saved) => {
  expect(lanes(saved).pauses.list()).toEqual([])
})

it('says in the status how a pause ends', () => {
  const now = new Date(2026, 11, 24, 10, 0).getTime()
  const at = (day: number, hour: number, minute: number) => new Date(2026, 11, day, hour, minute, 30).getTime()
  expect(describePause('review', { by: 'limit', until: at(24, 14, 2), hasReset: true }, now)).toBe('Paused until 14:03. Plan limit.')
  expect(describePause('review', { by: 'limit', until: at(28, 9, 5), hasReset: true }, now)).toBe('Paused until 28 December 09:06. Plan limit.')
  expect(describePause('review', { by: 'limit', until: at(24, 11, 2), hasReset: false }, now)).toBe('Paused until 11:03, then it tries again. Plan limit without a known reset.')
  expect(describePause('patch', { by: 'person' }, now)).toBe('Paused until you run "npx pulldemon resume patch".')
})
