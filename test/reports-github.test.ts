import type { OnboardExecFn } from '../src/onboard.ts'
import { describe, expect, it } from 'vitest'
import { formatResultMarker } from '../src/core/result.ts'
import { createReportsBackend } from '../src/reports/github.ts'
import { formatOverviewMarker, formatReviewedShaMarker } from '../src/review-format.ts'

const SHA = 'c'.repeat(40)
const NOW = Date.parse('2026-12-25T12:00:00Z')

function pull(number: number, changes: Record<string, unknown> = {}): Record<string, unknown> {
  return { number, title: `Change ${number}`, body: null, state: 'closed', draft: false, merged_at: '2026-12-20T10:00:00Z', created_at: '2026-12-19T10:00:00Z', updated_at: '2026-12-20T10:00:00Z', merge_commit_sha: SHA, head: SHA, repository: 'acme/app', ...changes }
}

function comment(number: number, changes: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    body: `${formatOverviewMarker(number)}\n${formatReviewedShaMarker(SHA)}\n${formatResultMarker({ result: 'ready', problems: [] })}\n🟢 **No problems found.**`,
    html_url: `https://github.com/acme/app/pull/${number}#issuecomment-1`,
    issue_url: `https://api.github.com/repos/acme/app/issues/${number}`,
    user: { login: 'github-actions[bot]', type: 'Bot' },
    author_association: 'NONE',
    updated_at: '2026-12-20T10:00:00Z',
    ...changes,
  }
}

const page = (items: unknown[], count = items.length) => ({ count, items })

/** Answers like `gh api`, after its filter. A key is the start of the path. */
function setup(answers: Record<string, unknown>, options: { repository?: string, origin?: string } = { repository: 'acme/app' }) {
  const calls: string[][] = []
  const clock = { now: NOW }
  const exec: OnboardExecFn = async (command, args) => {
    calls.push([command, ...args])
    if (command === 'git')
      return options.origin ? { exitCode: 0, stdout: `${options.origin}\n`, stderr: '' } : { exitCode: 2, stdout: '', stderr: 'error: No such remote \'origin\'' }
    const path = args[1]!
    const key = Object.keys(answers).toSorted((a, b) => b.length - a.length).find(start => path.startsWith(start))
    const answer = key === undefined ? page([]) : answers[key]
    if (answer instanceof Error)
      throw answer
    return typeof answer === 'string' ? { exitCode: 1, stdout: '', stderr: answer } : { exitCode: 0, stdout: JSON.stringify(answer), stderr: '' }
  }
  const backend = createReportsBackend({ exec, cwd: '/work', now: () => clock.now, ...(options.repository ? { repository: options.repository } : {}) })
  return { backend, calls, clock }
}

const PULLS = 'repos/acme/app/pulls?state=all'
const COMMENTS = 'repos/acme/app/issues/comments?'

describe('reading a repository for the reports page', () => {
  it('joins each pull request with its comments, and only reads', async () => {
    const { backend, calls } = setup({ [PULLS]: page([pull(1), pull(2), pull(3, { merged_at: null })]), [COMMENTS]: page([comment(1)], 40) })
    expect(await backend.readRepository()).toMatchObject({ _tag: 'Ok', value: { repository: 'acme/app', complete: true, pulls: [{ number: 1, state: 'merged', answer: 'No problems found.' }], withoutReview: 1 } })
    for (const [command, ...args] of calls) {
      expect(command).toBe('gh')
      expect(args[0]).toBe('api')
      expect(args.join(' ')).not.toMatch(/graphql|--method|-X|--input| -f | -F /)
    }
  })

  it('looks for an older comment when the pull request is older than the window', async () => {
    const old = pull(5, { created_at: '2026-10-01T10:00:00Z' })
    const { backend } = setup({ [PULLS]: page([old]), 'repos/acme/app/issues/5/comments?': page([comment(5, { updated_at: '2026-11-01T10:00:00Z' })]) })
    expect(await backend.readRepository()).toMatchObject({ value: { pulls: [{ number: 5 }], withoutReview: 0 } })
  })

  it('stops at the end of the window, and reads all pages before that', async () => {
    const full = Array.from({ length: 100 }, (_, index) => pull(index + 1))
    const older = pull(200, { updated_at: '2026-10-01T10:00:00Z', merged_at: '2026-10-01T10:00:00Z' })
    const { backend, calls } = setup({ [PULLS]: page([...full.slice(1), older], 100) })
    expect(await backend.readRepository()).toMatchObject({ value: { complete: true, stats: { merged: 99 } } })
    expect(calls.filter(call => call[2]!.startsWith(PULLS))).toHaveLength(1)
  })

  it('says so when the repository has more than it reads', async () => {
    const full = Array.from({ length: 100 }, (_, index) => pull(index + 1))
    expect(await setup({ [PULLS]: page(full) }).backend.readRepository()).toMatchObject({ value: { complete: false, stats: { reviewed: { missing: expect.any(String) } } } })
    expect(await setup({ [PULLS]: page([pull(1)]), [COMMENTS]: page([], 100) }).backend.readRepository()).toMatchObject({ value: { complete: false } })
  })

  it('never turns a failed read into an empty list', async () => {
    const read = async (answer: unknown, path = PULLS) => {
      const result = await setup({ [PULLS]: page([pull(1)]), [path]: answer }).backend.readRepository()
      return result._tag === 'Err' ? result.error.message : 'no error'
    }
    expect(await read('gh: Not Found (HTTP 404)')).toMatch(/did not find acme\/app/)
    expect(await read('gh: Server Error (HTTP 502)', COMMENTS)).toMatch(/did not answer/)
    expect(await read('To get started with GitHub CLI, please run:  gh auth login')).toMatch(/gh auth login/)
    expect(await read(Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }))).toMatch(/needs the GitHub CLI/)
    expect(await read({ message: 'surprise' })).toMatch(/cannot read/)
  })

  it('asks GitHub again after a failure, after a minute, or when a person asks', async () => {
    const answers: Record<string, unknown> = { [PULLS]: 'gh: Server Error (HTTP 502)' }
    const { backend, calls, clock } = setup(answers)
    const reads = () => calls.filter(call => call[2]!.startsWith(PULLS)).length
    expect((await backend.readRepository())._tag).toBe('Err')
    answers[PULLS] = page([pull(1)])
    await Promise.all([backend.readRepository(), backend.readRepository()])
    expect(reads()).toBe(2)
    await backend.readRepository({ fresh: true })
    expect(reads()).toBe(3)
    clock.now += 61_000
    await backend.readRepository()
    expect(reads()).toBe(4)
  })
})

describe('the repository of the page', () => {
  it('uses the GitHub address of the current folder', async () => {
    const { backend } = setup({ [PULLS]: page([pull(1)]) }, { origin: 'git@github.com:acme/app.git' })
    expect(await backend.readRepository()).toMatchObject({ value: { repository: 'acme/app' } })
  })

  it('gives one next step without a repository, or with one on another server', async () => {
    for (const origin of [undefined, 'https://gitlab.example/acme/app.git']) {
      const { backend, calls } = setup({}, origin ? { origin } : {})
      const result = await backend.readRepository()
      expect(result).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration', message: expect.stringContaining('npx pulldemon ui --repo owner/name') } })
      expect(calls.filter(([command]) => command === 'gh')).toEqual([])
    }
  })
})

describe('reading one pull request', () => {
  const PULL = 'repos/acme/app/pulls/7'
  const runs = (...items: Record<string, unknown>[]) => ({ count: items.length, items })
  const read = async (checks: unknown, statuses: unknown = runs()) => setup({
    [PULL]: pull(7, { state: 'open', merged_at: null }),
    'repos/acme/app/issues/7/comments?': page([comment(7)]),
    [`repos/acme/app/commits/${SHA}/check-runs`]: checks,
    [`repos/acme/app/commits/${SHA}/status`]: statuses,
  }).backend.readReport(7)

  it('adds the checks of the newest commit', async () => {
    expect(await read(runs({ name: 'test', result: 'success' }))).toMatchObject({ value: { number: 7, answer: 'No problems found.', checks: { text: 'The checks passed.', failed: [] } } })
    expect(await read(runs({ name: 'test', result: 'success' }, { name: 'lint', result: 'failure', url: 'https://github.com/acme/app/actions/runs/1' }, { name: 'docs', result: 'failure', url: 'https://ci.example/1' })))
      .toMatchObject({ value: { checks: { text: '2 checks failed.', failed: [{ text: 'lint', url: 'https://github.com/acme/app/actions/runs/1' }, { text: 'docs' }] } } })
    expect(await read(runs({ name: 'test', result: 'in_progress' }))).toMatchObject({ value: { checks: { text: 'The checks are still running.' } } })
    expect(await read(runs({ name: 'test', result: 'skipped' }))).toMatchObject({ value: { checks: { text: 'Every check was skipped.' } } })
    expect(await read(runs())).toMatchObject({ value: { checks: { text: 'We found no checks on this commit.' } } })
    expect(await read(runs({ name: 'pulld', result: 'failure' }), runs({ name: 'deploy', result: 'pending' }))).toMatchObject({ value: { checks: { text: 'The checks are still running.' } } })
  })

  it('never says passed when it did not read every check', async () => {
    expect(await read({ count: 140, items: [{ name: 'test', result: 'success' }] })).toMatchObject({ value: { checks: { text: 'GitHub has more checks than this page reads.' } } })
    expect(await read('gh: Resource not accessible (HTTP 403)')).toMatchObject({ value: { answer: 'No problems found.', checks: { text: 'GitHub did not show the checks.' } } })
  })

  it('says when the number is not a pull request', async () => {
    expect(await setup({ [PULL]: 'gh: Not Found (HTTP 404)' }).backend.readReport(7)).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('did not find pull request #7') } })
  })
})
