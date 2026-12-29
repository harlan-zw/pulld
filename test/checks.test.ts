import { expect, it } from 'vitest'
import { reportChecks } from '../src/core/checks.ts'

const run = (conclusion: string | null) => ({ name: 'test', status: conclusion ? 'completed' : 'in_progress', conclusion })

it.each([
  ['one really passed', [run('success'), run('skipped')], [], { state: 'passed' }],
  ['a commit status passed', [], [{ context: 'build', state: 'success' }], { state: 'passed' }],
  ['every one was skipped', [run('skipped'), run('neutral')], [], { state: 'skipped' }],
] as const)('says that the checks passed only when %s', (_, checkRuns, commitStatuses, expected) => {
  expect(reportChecks('passing', { checkRuns, commitStatuses })).toEqual(expected)
})
