import type { Result, TaskFailure } from '../types.ts'
import { err, ok } from '../types.ts'
import { localDate } from './state.ts'

/** A trial that ends by itself. The person knows the date from the first day. Nothing is sent anywhere. */

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

const parts = (day: string): [number, number, number] => day.split('-').map(Number) as [number, number, number]

/** Reads the last day of a trial, such as 2027-03-15. */
export function parseTrialDay(raw: string, now: number): Result<string, TaskFailure> {
  const day = raw.trim()
  const [year, month, date] = parts(day)
  const isReal = /^\d{4}-\d{2}-\d{2}$/.test(day) && localDate(new Date(year, month - 1, date).getTime()) === day
  if (!isReal)
    return err({ _tag: 'Configuration', message: '--until needs a day, for example: --until 2027-03-15' })
  return day < localDate(now) ? err({ _tag: 'Configuration', message: '--until needs today or a later day.' }) : ok(day)
}

/** Midnight after the last day, in the time zone of this machine. */
export function trialEndsAt(day: string): number {
  const [year, month, date] = parts(day)
  return new Date(year, month - 1, date + 1).getTime()
}

export function formatDay(day: string): string {
  const [year, month, date] = parts(day)
  return `${date} ${MONTHS[month - 1]} ${year}`
}

/** One line, then two choices. Each command names the repos, so it also drops the end date. */
export function formatTrialEnd({ until, repositories, installed }: { until: string, repositories: readonly string[], installed: boolean }): string {
  const command = (choice = ''): string => `    ${installed ? '' : 'npx '}pulldemon watch ${repositories.join(' ')}${choice}${installed ? ' --install' : ''}`
  return [
    `The trial ended on ${formatDay(until)}, so reviews have stopped. Pick one to go on:`,
    '',
    '  Review each push:',
    command(),
    '',
    '  Review each push, and follow every problem until it is gone:',
    command(' --follow'),
    '',
  ].join('\n')
}
