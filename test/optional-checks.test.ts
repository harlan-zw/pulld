import type { ReportedChecks, ReviewReport } from '../src/core/render.ts'
import type { Scenario } from './fixtures/pull-request.ts'
import { describe, expect, it } from 'vitest'
import { renderReview } from '../src/core/render.ts'
import { formatResultMarker, rememberChecks } from '../src/core/result.ts'
import { updateChecks } from '../src/core/update-checks.ts'
import { loadEffectiveRepoPulldConfigFromReader, parseRepoPulldConfigYaml } from '../src/repo-policy.ts'
import { ok } from '../src/types.ts'
import { lintReviewText } from './fixtures/comment-lint.ts'
import { diffOf } from './fixtures/diff.ts'
import { contradictions, firstLine } from './fixtures/one-answer.ts'
import { reviewed, reviewPullRequest } from './fixtures/pull-request.ts'

const policy = 'preset: rapid\nautoMerge: true\noptionalChecks:\n  - Vercel\n  - mac\n'
const passed = { name: 'test', status: 'completed', conclusion: 'success' }
const red = { name: 'mac', status: 'completed', conclusion: 'failure', details_url: 'https://github.com/acme/app/actions/runs/1' }
const running = { name: 'mac', status: 'in_progress', conclusion: null }
async function run(scenario: Partial<Scenario>) {
  const seen = await reviewPullRequest({ policy, jobs: [reviewed([])], checks: [passed], ...scenario })
  expect(contradictions({ ...seen, title: seen.checkText.split('\n')[0]! })).toEqual([])
  return seen
}

describe('a check that nobody waits for', () => {
  it.each<[string, Partial<Scenario>, string]>([
    ['is red', { checks: [passed, red] }, '[`mac`](https://github.com/acme/app/actions/runs/1) failed'],
    ['has not finished', { checks: [passed, running] }, '`mac` had not finished'],
    ['is a red commit status', { statuses: [{ context: 'Vercel', state: 'failure' }] }, '`Vercel` failed'],
  ])('does not change the first line or the label when it %s, and stays visible', async (_, scenario, line) => {
    const { comment, labels } = await run(scenario)
    expect(firstLine(comment)).toBe('🟢 No problems found.')
    expect(comment).toContain('Checks passed.')
    expect(comment).toContain(line)
    expect(labels).toEqual(['pulld:ready'])
    expect(lintReviewText(comment.split('\n').slice(comment.split('\n').findIndex(text => text.startsWith('🟢'))).join('\n'), 'comment')).toEqual([])
  })

  it.each<[string, Partial<Scenario>, string]>([
    ['GitHub requires it', { checks: [passed, red], required: ['mac'] }, '🟡 No problems found, but a check failed.'],
    ['another check is red', { checks: [{ ...passed, conclusion: 'failure' }, red] }, '🟡 No problems found, but a check failed.'],
    ['its name differs by a letter', { checks: [passed, { ...red, name: 'mac-os' }] }, '🟡 No problems found, but a check failed.'],
    ['nothing else ran', { checks: [red] }, '🟡 No problems found, but no test ran.'],
    ['nobody made a list', { policy: 'preset: balanced\n', checks: [passed, red] }, '🟡 No problems found, but a check failed.'],
  ])('does not help when %s', async (_, scenario, line) => {
    expect(firstLine((await run(scenario)).comment)).toBe(line)
  })

  it('counts as a pass when it is green', async () => {
    expect(firstLine((await run({ checks: [{ ...red, conclusion: 'success' }] })).comment)).toBe('🟢 No problems found.')
  })

  it('still blocks auto-merge', async () => {
    const merge: Partial<Scenario> = { wantsAutoMerge: true, jobs: [reviewed([], { autoMerge: true })], path: 'docs/a.md', diff: diffOf('docs/a.md') }
    expect(await run({ ...merge, checks: [passed] })).toMatchObject({ autoMerge: true })
    expect(await run({ ...merge, checks: [passed, red] })).toMatchObject({ autoMerge: false })
    expect(await run({ ...merge, checks: [passed, running] })).toMatchObject({ autoMerge: false })
  })
})

describe('the comment after the review', () => {
  const report: ReviewReport = { repository: 'acme/app', headSha: 'c'.repeat(40), problems: [], possible: [], notes: [], files: 3 }
  const comment = (checks: ReportedChecks) => `<!-- pulld:cli-review:pr-7 -->\n${formatResultMarker({ result: 'review', problems: [], ...rememberChecks(checks.state) })}\n${renderReview({ ...report, checks }, '<sub>Automated review</sub>')}`
  const text = (body: string | undefined) => body?.split('\n').slice(2).join('\n')
  const failed = { name: 'Vercel', state: 'failed' } as const
  const unfinished = { name: 'mac', state: 'running' } as const

  it.each<[string, ReportedChecks, ReportedChecks]>([
    ['a new one failed', { state: 'running' }, { state: 'passed', optional: [failed] }],
    ['the same one ended', { state: 'running', optional: [unfinished] }, { state: 'passed', optional: [{ ...unfinished, state: 'failed' }] }],
    ['the red one passed in a new run', { state: 'running', optional: [failed] }, { state: 'passed' }],
    ['a check that counts failed too', { state: 'running', optional: [unfinished] }, { state: 'failed', name: 'test', optional: [failed, unfinished] }],
    ['the check that counts passed in a new run', { state: 'failed', name: 'test', optional: [failed] }, { state: 'passed', optional: [failed] }],
  ])('says what a new review would say when %s', (_, before, after) => {
    expect(text(updateChecks(comment(before), after))).toBe(text(comment(after)))
  })

  it('keeps a hostile name harmless', () => {
    const body = comment({ state: 'passed', optional: [{ name: 'x](https://evil.example) @team <b>\n# Big', state: 'failed', url: 'javascript:alert(1)' }] })
    expect(body).not.toMatch(/javascript:|\]\(https:\/\/evil|<b>|@team|^# Big/m)
  })
})

describe('the list in .pulld.yaml', () => {
  it('takes exact names', () => {
    expect(parseRepoPulldConfigYaml('optionalChecks: [Vercel, " mac ", Vercel]')).toMatchObject({ _tag: 'Ok', value: { optionalChecks: ['Vercel', 'mac'] } })
  })

  it.each(['optionalChecks: Vercel', 'optionalChecks: [1]', 'optionalChecks: [""]', 'optionalChecks: ["a\\nb"]', `optionalChecks: [${Array.from({ length: 51 }, (_, index) => `c${index}`).join(', ')}]`])('refuses %s', (yaml) => {
    expect(parseRepoPulldConfigYaml(yaml)).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('optionalChecks') } })
  })

  it('counts only in the root file, because checks belong to the whole commit', async () => {
    const load = (files: Record<string, string>) => loadEffectiveRepoPulldConfigFromReader(['docs/a.md', 'src/a.ts'], async path => ok(files[path] ?? null))
    expect(await load({ '.pulld.yaml': 'optionalChecks: [Vercel]', 'docs/.pulld.yaml': 'optionalChecks: [test]', 'src/.pulld.yaml': 'preset: strict' })).toMatchObject({ value: { optionalChecks: ['Vercel'] } })
    const nested = await load({ 'docs/.pulld.yaml': 'optionalChecks: [test]' })
    expect(nested._tag === 'Ok' && nested.value.optionalChecks).toBeUndefined()
  })
})
