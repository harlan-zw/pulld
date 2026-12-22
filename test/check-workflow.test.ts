import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { parse } from 'yaml'

const workflow = parse(readFileSync(new URL('../.github/workflows/check.yml', import.meta.url), 'utf8')) as {
  jobs: Record<string, { if?: string, steps: { run?: string }[] }>
}
const gate = workflow.jobs.check!

function gateStatus(changes: string, code: string, suites: string): number | null {
  return spawnSync('bash', ['-e', '-c', gate.steps[0]!.run!], {
    env: { PATH: process.env.PATH, CHANGES: changes, CODE: code, SUITES: suites },
  }).status
}

// GitHub accepts a skipped required job, so the gate must never skip.
it('always runs the required check', () => {
  expect(gate.if).toBe('always()')
})

it.each([
  ['success', 'false', 'skipped'],
  ['success', 'true', 'success'],
])('passes when changes=%s code=%s suites=%s', (changes, code, suites) => {
  expect(gateStatus(changes, code, suites)).toBe(0)
})

it.each([
  ['failure', '', 'skipped'],
  ['cancelled', '', 'skipped'],
  ['success', '', 'skipped'],
  ['success', 'true', 'skipped'],
  ['success', 'true', 'failure'],
  ['success', 'true', 'cancelled'],
])('fails when changes=%s code=%s suites=%s', (changes, code, suites) => {
  expect(gateStatus(changes, code, suites)).toBe(1)
})
