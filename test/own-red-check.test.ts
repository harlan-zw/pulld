import type { OnboardExecFn } from '../src/onboard.ts'
import type { PulldToolExecRequest } from '../src/tools.ts'
import type { Scenario } from './fixtures/pull-request.ts'
import { expect, it } from 'vitest'
import { fetchDefaultBranchHealth } from '../src/action/baseline.ts'
import { collectCiReview } from '../src/collectors.ts'
import { createGitHubRestHelper } from '../src/github.ts'
import { createReportsBackend } from '../src/reports/github.ts'
import { firstLine } from './fixtures/one-answer.ts'
import { reviewed, reviewPullRequest } from './fixtures/pull-request.ts'

// A review that finds a blocking problem makes our check and our job red. That says nothing about the tests of the change.
const test = { name: 'test', status: 'completed', conclusion: 'success' }
const ownJob = { name: 'review / pulld', status: 'completed', conclusion: 'failure', details_url: 'https://github.com/acme/app/actions/runs/1/job/2' }

it.each<[string, Partial<Scenario>]>([
  ['with a GitHub App', { askedBy: 'command' }],
  ['without one', { askedBy: 'command', withoutApp: true }],
])('a new review does not count the red job of the last one, %s', async (_, scenario) => {
  const seen = await reviewPullRequest({ checks: [test, ownJob], jobs: [reviewed([])], ...scenario })
  expect(firstLine(seen.comment)).toBe('🟢 No problems found.')
  expect(seen).toMatchObject({ labels: ['pulld:ready'], jobFails: false })
})

it('still counts that job when GitHub requires it, because then the merge does wait for it', async () => {
  const seen = await reviewPullRequest({ checks: [test, ownJob], required: ['review / pulld'], jobs: [reviewed([])], askedBy: 'command' })
  expect(firstLine(seen.comment)).toBe('🟡 No problems found, but a check failed.')
  expect(seen.labels).toEqual(['pulld:blocked'])
})

it('still counts a red job of somebody else with a similar name', async () => {
  const seen = await reviewPullRequest({ checks: [test, { ...ownJob, name: 'pulld-integration' }], jobs: [reviewed([])], askedBy: 'command' })
  expect(seen.labels).toEqual(['pulld:blocked'])
})

it('the default branch stays healthy when a review that somebody asked for in a comment is red', async () => {
  // GitHub shows a job for a comment on the newest commit of the default branch.
  const github = createGitHubRestHelper({ token: 'token', fetch: async url => Response.json(String(url).includes('/check-runs') ? { check_runs: [{ id: 1, ...test }, { id: 2, ...ownJob }] } : { sha: 'c'.repeat(40) }) })
  expect(await fetchDefaultBranchHealth(github, '/repos/acme/app', 'main')).toMatchObject({ value: { _tag: 'Healthy' } })
})

it('the CI review does not wake an agent for our red job', async () => {
  const jobs: Record<string, object[]> = {
    1: [{ name: 'review / pulld', conclusion: 'failure' }, { name: 'review / retarget-stack', conclusion: 'skipped' }],
    2: [{ name: 'review / pulld', conclusion: 'failure' }, { name: 'test', conclusion: 'failure' }],
  }
  const answer = (stdout: unknown) => ({ exitCode: 0, stdout: JSON.stringify(stdout), stderr: '', stdoutTruncated: false, stderrTruncated: false })
  const exec = async ({ args }: PulldToolExecRequest) => args[1] === 'view'
    ? answer(args.includes('jobs') ? { jobs: jobs[args[2]!] } : 'Failed.')
    : answer(args[0] === 'run' && args.includes('failure') ? Object.keys(jobs).map(id => ({ databaseId: Number(id), name: 'Pull requests', workflowName: 'Pull requests', headBranch: 'main', headSha: 'c'.repeat(40), event: 'issue_comment', conclusion: 'failure', createdAt: '2026-12-26T10:00:00Z', url: '' })) : [])
  const seen = await collectCiReview({ repository: 'acme/app', defaultBranch: 'main', now: () => Date.parse('2026-12-26T12:00:00Z'), exec })
  expect(seen).toMatchObject({ value: { failedRuns: [{ databaseId: 2 }] } })
  expect(seen._tag === 'Ok' && seen.value.failedRuns).toHaveLength(1)
})

it('the reports page names no failed check for our red job', async () => {
  const sha = 'c'.repeat(40)
  const pull = { number: 1, title: 'Change', body: null, state: 'open', draft: false, merged_at: null, created_at: '2026-12-19T10:00:00Z', updated_at: '2026-12-20T10:00:00Z', merge_commit_sha: sha, head: sha, repository: 'acme/app' }
  const exec: OnboardExecFn = async (_command, [, path]) => ({
    exitCode: 0,
    stdout: JSON.stringify(path!.includes('/check-runs') ? { count: 2, items: [{ name: 'test', result: 'success', url: '' }, { name: 'review / pulld', result: 'failure', url: '' }] } : /pulls\/1$/.test(path!) ? pull : { count: 0, items: [] }),
    stderr: '',
  })
  const report = await createReportsBackend({ exec, cwd: '/work', repository: 'acme/app' }).readReport(1)
  expect(report).toMatchObject({ value: { checks: { text: 'The checks passed.', failed: [] } } })
})
