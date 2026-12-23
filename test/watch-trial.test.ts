import { describe, expect, it } from 'vitest'
import { formatTrialEnd, parseTrialDay, trialEndsAt } from '../src/watch/trial.ts'

const NOW = new Date(2027, 2, 1, 9, 30).getTime()

describe('the last day of a trial', () => {
  it('includes the whole day, in the time zone of this machine', () => {
    expect(parseTrialDay('2027-03-15', NOW)).toEqual({ _tag: 'Ok', value: '2027-03-15' })
    expect(trialEndsAt('2027-03-15')).toBe(new Date(2027, 2, 16).getTime())
    expect(trialEndsAt('2027-12-31')).toBe(new Date(2028, 0, 1).getTime())
    expect(parseTrialDay('2027-03-01', NOW)).toMatchObject({ _tag: 'Ok' })
  })

  it.each(['15-03-2027', '2027-02-30', '2027-13-01', 'soon', ''])('refuses "%s"', (day) => {
    expect(parseTrialDay(day, NOW)).toMatchObject({ _tag: 'Err', error: { message: '--until needs a day, for example: --until 2027-03-15' } })
  })

  it('refuses a day in the past', () => {
    expect(parseTrialDay('2027-02-28', NOW)).toMatchObject({ _tag: 'Err', error: { message: '--until needs today or a later day.' } })
  })

  it('offers both choices with exact commands', () => {
    expect(formatTrialEnd({ until: '2027-03-15', repositories: ['acme/app', 'acme/web'], installed: false }))
      .toBe(`The trial ended on 15 March 2027, so reviews have stopped. Pick one to go on:

  Review each push:
    npx pulldemon watch acme/app acme/web

  Review each push, and follow every problem until it is gone:
    npx pulldemon watch acme/app acme/web --follow
`)
    expect(formatTrialEnd({ until: '2027-03-15', repositories: ['acme/app'], installed: true }))
      .toContain('\n    pulldemon watch acme/app --follow --install\n')
  })
})
