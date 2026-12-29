import type { ServiceExecFn } from './service.ts'
import { setTimeout as waitFor } from 'node:timers/promises'
import { redactSecrets } from './scrubber.ts'

const CHECK_MS = 500
/** A daemon that cannot start ends within two seconds. One that stays longer than this has started. */
const STAYS_UP_MS = 4000
/** Without a job, a stop takes about two seconds. */
const STOPS_MS = 4000
const GIVE_UP_MS = 20_000

/** What became of a service after a command. `unknown` means that systemd did not say. */
export type ServiceOutcome = 'running' | 'finishes_job' | 'down' | 'unknown'

interface Reading {
  /** 0 when nothing runs. */
  pid: number
  state: string
}

/** Reads what systemd runs now. The state alone can be old, so the process number comes with it. */
export async function readUnit(exec: ServiceExecFn, unit: string): Promise<Reading | undefined> {
  const answer = await exec('systemctl', ['--user', 'show', unit, '--property=MainPID', '--property=ActiveState']).catch(() => undefined)
  const values = Object.fromEntries((answer?.stdout ?? '').split('\n').map(line => line.trim().split('=', 2)))
  return values.ActiveState && /^\d+$/.test(values.MainPID ?? '') ? { pid: Number(values.MainPID), state: values.ActiveState } : undefined
}

/**
 * Watches a service for a few seconds after a start or a stop. systemd says that a start worked as soon as the
 * program runs, also when the program ends a moment later. `before` is the process that ran before the command.
 */
export async function watchUnit(exec: ServiceExecFn, unit: string, before: number, wait: (ms: number) => Promise<unknown> = waitFor): Promise<ServiceOutcome> {
  let last = -1
  let upFor = 0
  let stopsFor = 0
  let downFor = 0
  for (let waited = 0; waited < GIVE_UP_MS; waited += CHECK_MS) {
    const now = await readUnit(exec, unit)
    if (!now)
      return 'unknown'
    const isOld = before !== 0 && now.pid === before
    upFor = now.state === 'active' && !isOld && now.pid !== 0 && now.pid === last ? upFor + CHECK_MS : 0
    stopsFor = now.state === 'deactivating' ? stopsFor + CHECK_MS : 0
    // Between the old process and the new one, there is a moment without any.
    downFor = ['failed', 'inactive', 'activating'].includes(now.state) && now.pid === 0 ? downFor + CHECK_MS : 0
    if (upFor >= STAYS_UP_MS)
      return 'running'
    if (stopsFor >= STOPS_MS)
      return 'finishes_job'
    if (downFor > 2 * CHECK_MS)
      return 'down'
    last = now.pid
    await wait(CHECK_MS)
  }
  return 'down'
}

/** The last different lines of the program that ended. The same log has lines of systemd and of earlier programs. */
export async function readLastWords(exec: ServiceExecFn, unit: string): Promise<string[]> {
  const ended = await exec('systemctl', ['--user', 'show', unit, '--property=ExecMainPID']).catch(() => undefined)
  const pid = /^ExecMainPID=([1-9]\d*)$/m.exec(ended?.stdout ?? '')?.[1]
  const answer = await exec('journalctl', ['--user', `_SYSTEMD_USER_UNIT=${unit}`, ...(pid ? [`_PID=${pid}`] : []), '-n', '20', '-o', 'cat', '--no-pager']).catch(() => undefined)
  const lines = redactSecrets(answer?.stdout ?? '').split('\n').map(line => line.trimEnd()).filter(Boolean)
  return [...new Set(lines)].slice(-6)
}

export const FINISHES_JOB = 'A job is still running. The service finishes it first, for 10 minutes at the longest.'
