import type { ExecutionLane } from './protocol.ts'
import { isPlainObject } from './types.ts'

const LANES: readonly ExecutionLane[] = ['review', 'patch']
const HOUR_MS = 60 * 60_000
/** Hours to wait when nobody knows the reset. The last one repeats. */
const WAIT_HOURS = [1, 2, 4, 6] as const
/** Many daemons can wait for the same reset, so they do not start in the same second. */
const MIN_DELAY_MS = 30_000
const MAX_DELAY_MS = 5 * 60_000

export const LIMIT_PAUSE_REASON = 'All ready providers reached their usage limit.'

/** Why a lane does no work, and how that ends. Only a person ends the pause of a person. */
export type LanePause
  = | { by: 'person' }
    /** `hasReset` is false when no provider said when its limit ends. */
    | { by: 'limit', until: number, hasReset: boolean }

interface Limit {
  lanes: Set<ExecutionLane>
  until: number
  hasReset: boolean
}

interface Saved {
  byPerson: ExecutionLane[]
  limit?: Limit
  tries: number
}

function readLanes(value: unknown): ExecutionLane[] {
  return Array.isArray(value) ? LANES.filter(lane => value.includes(lane)) : []
}

function readSaved(text: string): Saved {
  let saved: unknown
  try {
    saved = JSON.parse(text)
  }
  catch {
    return { byPerson: [], tries: 0 }
  }
  if (!isPlainObject(saved))
    return { byPerson: [], tries: 0 }
  // An older version did not say who paused a lane. It could have been a person, so only a person starts it again.
  if (saved.byPerson === undefined)
    return { byPerson: readLanes(saved.paused), tries: 0 }
  const { limit, tries } = saved
  return {
    byPerson: readLanes(saved.byPerson),
    ...(isPlainObject(limit) && Number.isFinite(limit.until)
      ? { limit: { lanes: new Set(readLanes(limit.lanes)), until: limit.until as number, hasReset: limit.hasReset === true } }
      : {}),
    tries: Number.isSafeInteger(tries) && (tries as number) > 0 ? tries as number : 0,
  }
}

/** Keeps the pauses of a person and of a plan limit apart, so that the end of a limit never starts a lane that a person stopped. */
export function createLanePauses(options: {
  now: () => number
  random?: () => number
  /** What `save` returned before the daemon stopped. */
  saved?: string
  /** Lanes that the profile keeps paused. */
  pausedByProfile?: readonly ExecutionLane[]
}) {
  const { now, random = Math.random } = options
  const saved = readSaved(options.saved ?? '')
  const byPerson = new Set(saved.byPerson)
  const byProfile = new Set(options.pausedByProfile)
  let limit = saved.limit
  /** Limits in a row without any work between them. */
  let tries = saved.tries

  const read = (lane: ExecutionLane): LanePause | undefined => byPerson.has(lane) || byProfile.has(lane)
    ? { by: 'person' }
    : limit?.lanes.has(lane) ? { by: 'limit', until: limit.until, hasReset: limit.hasReset } : undefined
  const list = (): ExecutionLane[] => LANES.filter(lane => read(lane) !== undefined)

  return {
    read,
    list,
    /** The relay hands this to the next review, so its comment can say when the limit ends. */
    reason: (): string | undefined => limit && [LIMIT_PAUSE_REASON, limit.hasReset && `The plan limit resets at ${new Date(limit.until).toISOString()}.`].filter(Boolean).join(' '),
    pause(lanes: readonly ExecutionLane[]): void {
      lanes.forEach(lane => byPerson.add(lane))
    },
    /** A person starts a lane, whatever stopped it. */
    resume(lanes: readonly ExecutionLane[]): void {
      for (const lane of lanes) {
        byPerson.delete(lane)
        byProfile.delete(lane)
        limit?.lanes.delete(lane)
      }
      if (limit?.lanes.size === 0)
        limit = undefined
    },
    /**
     * No provider can work. Takes the time when each one resets, in milliseconds, or undefined when it did not say.
     * Returns false when all lanes wait already, because a job that still ran then is no new try.
     */
    pauseForLimit(resets: readonly (number | undefined)[]): boolean {
      if (limit?.lanes.size === LANES.length)
        return false
      const next = Math.min(...resets.filter(reset => reset !== undefined && reset > now()) as number[])
      const hasReset = Number.isFinite(next)
      const wait = WAIT_HOURS[Math.min(tries, WAIT_HOURS.length - 1)]! * HOUR_MS
      const delay = MIN_DELAY_MS + random() * (MAX_DELAY_MS - MIN_DELAY_MS)
      limit = { lanes: new Set(LANES), until: Math.ceil((hasReset ? next : now() + wait) + delay), hasReset }
      tries++
      return true
    },
    /** Starts the lanes again when the time has come. Returns true when it did. */
    endLimit(): boolean {
      if (!limit || limit.until > now())
        return false
      limit = undefined
      return true
    },
    /** A provider answered, so the next limit is a new one. */
    noteWork(): void {
      tries = 0
    },
    /** `paused` and `reason` are what an older version reads. The profile keeps its own pauses. */
    save(): string | undefined {
      if (byPerson.size === 0 && !limit)
        return
      return JSON.stringify({
        paused: LANES.filter(lane => byPerson.has(lane) || limit?.lanes.has(lane)),
        ...(limit ? { reason: LIMIT_PAUSE_REASON, limit: { ...limit, lanes: [...limit.lanes] } } : {}),
        byPerson: [...byPerson],
        tries,
      }, null, 2)
    },
  }
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

/** One line for the status, in the time zone of this machine. Rounds up, because the lane is still paused before that. */
export function describePause(lane: ExecutionLane, pause: LanePause, now: number = Date.now()): string {
  if (pause.by === 'person')
    return `Paused until you run "npx pulldemon resume ${lane}".`
  const until = new Date(Math.ceil(pause.until / 60_000) * 60_000)
  const time = `${String(until.getHours()).padStart(2, '0')}:${String(until.getMinutes()).padStart(2, '0')}`
  const day = until.toDateString() === new Date(now).toDateString() ? '' : `${until.getDate()} ${MONTHS[until.getMonth()]} `
  return pause.hasReset
    ? `Paused until ${day}${time}. Plan limit.`
    : `Paused until ${day}${time}, then it tries again. Plan limit without a known reset.`
}
