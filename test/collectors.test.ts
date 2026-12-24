import type { PulldToolExecRequest } from '../src/tools.ts'
import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import {
  buildMainBranchWorkflowRunsSnapshot,
  collectCiReview,
  collectDependencyUpdates,
  collectMainBranchWorkflowRunsSnapshot,
  collectStalePrs,
  filterActiveFailedRuns,
} from '../src/collectors.ts'

describe('filterActiveFailedRuns and collectCiReview', () => {
  const nowMs = Date.parse('2026-12-07T12:00:00Z')

  it('filters stale, closed-branch, dynamic, startup_failure, Dependabot, Octorun, and superseded runs', () => {
    const failedRuns = [
      // Active failure on main
      {
        databaseId: 101,
        name: 'CI',
        workflowName: 'CI',
        headBranch: 'main',
        headSha: 'aaaa111',
        event: 'push',
        conclusion: 'failure',
        createdAt: '2026-12-06T12:00:00Z',
        url: 'https://github.com/acme/widget/actions/runs/101',
      },
      // Active failure on open PR branch
      {
        databaseId: 102,
        name: 'CI',
        workflowName: 'CI',
        headBranch: 'feat/open-pr',
        headSha: 'bbbb222',
        event: 'pull_request',
        conclusion: 'failure',
        createdAt: '2026-12-07T10:00:00Z',
        url: 'https://github.com/acme/widget/actions/runs/102',
      },
      // Older than 7 days -> excluded
      {
        databaseId: 103,
        name: 'CI',
        workflowName: 'CI',
        headBranch: 'main',
        headSha: 'cccc333',
        event: 'push',
        conclusion: 'failure',
        createdAt: '2026-11-29T00:00:00Z',
        url: 'https://github.com/acme/widget/actions/runs/103',
      },
      // Closed PR branch -> excluded
      {
        databaseId: 104,
        name: 'CI',
        workflowName: 'CI',
        headBranch: 'feat/closed-pr',
        headSha: 'dddd444',
        event: 'pull_request',
        conclusion: 'failure',
        createdAt: '2026-12-07T09:00:00Z',
        url: 'https://github.com/acme/widget/actions/runs/104',
      },
      // dynamic event -> excluded
      {
        databaseId: 105,
        name: 'CodeQL',
        workflowName: 'CodeQL',
        headBranch: 'main',
        headSha: 'eeee555',
        event: 'dynamic',
        conclusion: 'failure',
        createdAt: '2026-12-07T08:00:00Z',
        url: 'https://github.com/acme/widget/actions/runs/105',
      },
      // Dependabot Updates -> excluded
      {
        databaseId: 106,
        name: 'Dependabot Updates',
        workflowName: 'Dependabot Updates',
        headBranch: 'main',
        headSha: 'ffff666',
        event: 'schedule',
        conclusion: 'failure',
        createdAt: '2026-12-07T08:00:00Z',
        url: 'https://github.com/acme/widget/actions/runs/106',
      },
      // startup_failure -> excluded
      {
        databaseId: 107,
        name: 'Lint',
        workflowName: 'Lint',
        headBranch: 'main',
        headSha: '1111777',
        event: 'push',
        conclusion: 'startup_failure',
        createdAt: '2026-12-07T08:00:00Z',
        url: 'https://github.com/acme/widget/actions/runs/107',
      },
      // Legacy Octorun workflow superseded by newer green run on main -> excluded
      {
        databaseId: 108,
        name: 'Octorun Review',
        workflowName: 'Octorun Review',
        headBranch: 'main',
        headSha: '2222888',
        event: 'push',
        conclusion: 'failure',
        createdAt: '2026-12-05T08:00:00Z',
        url: 'https://github.com/acme/widget/actions/runs/108',
      },
      // Superseded by newer green run for same workflow+branch -> excluded
      {
        databaseId: 109,
        name: 'Release',
        workflowName: 'Release',
        headBranch: 'main',
        headSha: '3333999',
        event: 'push',
        conclusion: 'failure',
        createdAt: '2026-12-05T08:00:00Z',
        url: 'https://github.com/acme/widget/actions/runs/109',
      },
    ]

    const successRuns = [
      {
        databaseId: 201,
        workflowName: 'Release',
        headBranch: 'main',
        createdAt: '2026-12-06T08:00:00Z',
      },
    ]

    const active = filterActiveFailedRuns({
      failedRuns,
      successRuns,
      openPrBranches: ['feat/open-pr'],
      defaultBranch: 'main',
      nowMs,
    })

    expect(active.map(r => r.databaseId)).toEqual([101, 102])
  })

  it('collects ci-review runs, drops 0-job runs, and attaches scrubbed log tails', async () => {
    const exec = async (req: PulldToolExecRequest) => {
      if (req.command === 'gh' && req.args[0] === 'run' && req.args[1] === 'list') {
        if (req.args.includes('failure')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                databaseId: 501,
                name: 'Check',
                workflowName: 'Check',
                headBranch: 'main',
                headSha: 'abc1234',
                event: 'push',
                conclusion: 'failure',
                createdAt: '2026-12-07T10:00:00Z',
                url: 'https://github.com/acme/widget/actions/runs/501',
              },
              {
                databaseId: 502,
                name: 'Ghost',
                workflowName: 'Ghost',
                headBranch: 'main',
                headSha: 'def5678',
                event: 'push',
                conclusion: 'failure',
                createdAt: '2026-12-07T09:00:00Z',
                url: 'https://github.com/acme/widget/actions/runs/502',
              },
            ]),
            stderr: '',
            stdoutTruncated: false,
            stderrTruncated: false,
          }
        }
        return { exitCode: 0, stdout: '[]', stderr: '', stdoutTruncated: false, stderrTruncated: false }
      }
      if (req.command === 'gh' && req.args[0] === 'pr' && req.args[1] === 'list') {
        return { exitCode: 0, stdout: '[]', stderr: '', stdoutTruncated: false, stderrTruncated: false }
      }
      if (req.command === 'gh' && req.args[0] === 'run' && req.args[1] === 'view') {
        const runId = req.args[2]
        if (req.args.includes('jobs')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ jobs: runId === '502' ? [] : [{ name: 'test' }] }),
            stderr: '',
            stdoutTruncated: false,
            stderrTruncated: false,
          }
        }
        if (req.args.includes('--log-failed')) {
          return {
            exitCode: 0,
            stdout: 'AssertionError: expected 1 to be 2\nauth=ghp_secret1234567890abcdef1234\n',
            stderr: '',
            stdoutTruncated: false,
            stderrTruncated: false,
          }
        }
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected', stdoutTruncated: false, stderrTruncated: false }
    }

    const res = await collectCiReview({
      repository: 'acme/widget',
      defaultBranch: 'main',
      githubToken: 'ghs_collect_token_1234567890',
      now: () => nowMs,
      exec,
    })

    expect(res._tag).toBe('Ok')
    if (res._tag === 'Ok') {
      expect(res.value.routine).toBe('ci-review')
      expect(res.value.failedRuns).toHaveLength(1)
      expect(res.value.failedRuns[0]?.databaseId).toBe(501)
      expect(res.value.failedRuns[0]?.logTail).toContain('AssertionError')
      expect(res.value.failedRuns[0]?.logTail).not.toContain('ghp_secret1234567890')
      expect(res.value.warnings).toBeUndefined()
    }
  })

  it('records warnings in collectCiReview when auxiliary gh queries fail instead of silently swallowing them', async () => {
    const exec = async (req: PulldToolExecRequest) => {
      if (req.command === 'gh' && req.args[0] === 'run' && req.args[1] === 'list') {
        if (req.args.includes('failure')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                databaseId: 601,
                name: 'CI',
                workflowName: 'CI',
                headBranch: 'main',
                headSha: 'abc1234',
                event: 'push',
                conclusion: 'failure',
                createdAt: '2026-12-07T10:00:00Z',
                url: 'https://github.com/acme/widget/actions/runs/601',
              },
            ]),
            stderr: '',
            stdoutTruncated: false,
            stderrTruncated: false,
          }
        }
        return { exitCode: 1, stdout: '', stderr: 'rate limit exceeded for success runs', stdoutTruncated: false, stderrTruncated: false }
      }
      if (req.command === 'gh' && req.args[0] === 'pr' && req.args[1] === 'list') {
        return { exitCode: 1, stdout: '', stderr: 'pr list unavailable', stdoutTruncated: false, stderrTruncated: false }
      }
      if (req.command === 'gh' && req.args[0] === 'run' && req.args[1] === 'view') {
        if (req.args.includes('jobs'))
          return { exitCode: 0, stdout: JSON.stringify({ jobs: [{ name: 'test' }] }), stderr: '', stdoutTruncated: false, stderrTruncated: false }
        return { exitCode: 0, stdout: 'test failure output', stderr: '', stdoutTruncated: false, stderrTruncated: false }
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected', stdoutTruncated: false, stderrTruncated: false }
    }

    const res = await collectCiReview({
      repository: 'acme/widget',
      defaultBranch: 'main',
      now: () => nowMs,
      env: { PATH: '/usr/bin' },
      exec,
    })

    expect(res._tag).toBe('Ok')
    if (res._tag === 'Ok') {
      expect(res.value.failedRuns).toHaveLength(1)
      expect(res.value.warnings).toHaveLength(2)
      expect(res.value.warnings?.[0]).toContain('rate limit exceeded for success runs')
      expect(res.value.warnings?.[1]).toContain('pr list unavailable')
    }
  })
})

describe('collectDependencyUpdates and collectStalePrs', () => {
  it('collects open PRs and pnpm outdated JSON without passing GH_TOKEN to pnpm', async () => {
    const calls: PulldToolExecRequest[] = []
    const exec = async (req: PulldToolExecRequest) => {
      calls.push(req)
      if (req.command === 'gh') {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            {
              number: 12,
              title: 'chore(deps): update yaml',
              author: { login: 'pulld[bot]' },
              isDraft: false,
              createdAt: '2026-12-01T00:00:00Z',
              updatedAt: '2026-12-02T00:00:00Z',
              headRefName: 'deps/yaml',
              baseRefName: 'main',
              url: 'https://github.com/acme/widget/pull/12',
            },
          ]),
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
        }
      }
      return {
        exitCode: 1,
        stdout: JSON.stringify({ eslint: { current: '10.11.0', latest: '10.12.0' } }),
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
      }
    }

    const depRes = await collectDependencyUpdates({
      repository: 'acme/widget',
      workspaceDir: '/tmp/repo',
      githubToken: 'ghs_secret_token_999999',
      exec,
      fileExists: p => p.endsWith('pnpm-lock.yaml'),
    })
    expect(depRes._tag).toBe('Ok')
    if (depRes._tag === 'Ok') {
      expect(depRes.value.routine).toBe('dependency-updates')
      expect(depRes.value.openPullRequests).toHaveLength(1)
      expect(depRes.value.outdatedDependencies).toEqual({
        eslint: { current: '10.11.0', latest: '10.12.0' },
      })
    }
    const pnpmCall = calls.find(c => c.command === 'pnpm')
    expect(pnpmCall?.env?.GH_TOKEN).toBeUndefined()

    const staleRes = await collectStalePrs({
      repository: 'acme/widget',
      githubToken: 'ghs_secret_token_999999',
      exec,
    })
    expect(staleRes._tag).toBe('Ok')
    if (staleRes._tag === 'Ok') {
      expect(staleRes.value.routine).toBe('stale-prs')
      expect(staleRes.value.openPullRequests[0]?.number).toBe(12)
      expect(staleRes.value.openPullRequests[0]?.author).toBe('pulld[bot]')
    }

    // Failed pnpm outdated omits outdatedDependencies so zero-token gate will not close tracking issue
    const failedDepRes = await collectDependencyUpdates({
      repository: 'acme/widget',
      workspaceDir: '/tmp/repo',
      githubToken: 'ghs_secret_token_999999',
      exec: async (req) => {
        if (req.command === 'gh')
          return { exitCode: 0, stdout: '[]', stderr: '', stdoutTruncated: false, stderrTruncated: false }
        return { exitCode: 2, stdout: '', stderr: 'registry unavailable', stdoutTruncated: false, stderrTruncated: false }
      },
      fileExists: p => p.endsWith('pnpm-lock.yaml'),
    })
    expect(failedDepRes._tag).toBe('Ok')
    if (failedDepRes._tag === 'Ok') {
      expect(failedDepRes.value.outdatedDependencies).toBeUndefined()
      expect(failedDepRes.value.outdatedError).toContain('registry unavailable')
    }

    // Wraps package manager outdated invocation in read-only bwrap when bwrapAvailable is true
    const bwrapCalls: PulldToolExecRequest[] = []
    const bwrapDepRes = await collectDependencyUpdates({
      repository: 'acme/widget',
      workspaceDir: '/tmp/repo',
      githubToken: 'ghs_secret_token_999999',
      bwrapAvailable: true,
      env: { PATH: '/custom/bin' },
      exec: async (req) => {
        bwrapCalls.push(req)
        if (req.command === 'gh')
          return { exitCode: 0, stdout: '[]', stderr: '', stdoutTruncated: false, stderrTruncated: false }
        return { exitCode: 0, stdout: '{}', stderr: '', stdoutTruncated: false, stderrTruncated: false }
      },
      fileExists: p => p.endsWith('pnpm-lock.yaml'),
    })
    expect(bwrapDepRes._tag).toBe('Ok')
    const bwrapCall = bwrapCalls.find(c => /(?:^|\/)bwrap$/.test(c.command))
    expect(bwrapCall).toBeDefined()
    expect(bwrapCall?.args).toContain('--ro-bind')
    expect(bwrapCall?.args).toContain('pnpm')
    expect(bwrapCall?.env?.GH_TOKEN).toBeUndefined()
    expect(bwrapCall?.env?.npm_config_ignore_scripts).toBe('true')
    expect(bwrapCall?.env?.PNPM_MANAGE_PACKAGE_MANAGER_VERSIONS).toBe('false')
  })
})

describe('buildMainBranchWorkflowRunsSnapshot and collectMainBranchWorkflowRunsSnapshot', () => {
  const observedAt = '2026-12-12T02:00:00.000Z'
  const shaA = 'a'.repeat(40)
  const shaB = 'b'.repeat(40)

  it('sorts runs descending, keeps truncated false when total_count exceeds page size, and normalizes entries', () => {
    const snapshot = buildMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/gscdump.com',
      branch: 'main',
      observedAt,
      payload: {
        total_count: 420,
        workflow_runs: [
          {
            id: 101,
            name: 'CI',
            head_branch: 'main',
            head_repository: { full_name: 'harlan-zw/gscdump.com' },
            head_sha: shaA,
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-12T01:00:00Z',
            updated_at: '2026-12-12T01:02:00Z',
            html_url: 'https://github.com/harlan-zw/gscdump.com/actions/runs/101',
          },
          {
            id: 102,
            name: 'Deploy to Cloudflare',
            head_branch: 'main',
            head_repository: { full_name: 'Harlan-ZW/gscdump.com' },
            head_sha: shaB,
            status: 'in_progress',
            created_at: '2026-12-12T01:30:00Z',
            updated_at: '2026-12-12T01:31:00Z',
          },
          {
            id: 103,
            name: 'PR Check',
            head_branch: 'feat/other',
            head_repository: { full_name: 'harlan-zw/gscdump.com' },
            head_sha: shaB,
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-12T01:45:00Z',
            updated_at: '2026-12-12T01:46:00Z',
          },
          {
            id: 104,
            name: 'Fork PR on main',
            head_branch: 'main',
            head_repository: { full_name: 'external-fork/gscdump.com' },
            head_sha: shaB,
            status: 'completed',
            conclusion: 'failure',
            created_at: '2026-12-12T01:50:00Z',
            updated_at: '2026-12-12T01:51:00Z',
          },
          {
            id: 105,
            name: 'Deleted Fork PR on main',
            head_branch: 'main',
            head_repository: null,
            head_sha: shaB,
            status: 'completed',
            conclusion: 'failure',
            created_at: '2026-12-12T01:52:00Z',
            updated_at: '2026-12-12T01:53:00Z',
          },
        ],
      },
    })

    expect(snapshot).toEqual({
      schemaVersion: 1,
      repository: 'harlan-zw/gscdump.com',
      branch: 'main',
      observedAt,
      workflowRuns: {
        _tag: 'Available',
        truncated: false,
        entries: [
          {
            id: 102,
            name: 'Deploy to Cloudflare',
            head_branch: 'main',
            head_sha: shaB,
            status: 'in_progress',
            conclusion: null,
            created_at: '2026-12-12T01:30:00Z',
            updated_at: '2026-12-12T01:31:00Z',
            html_url: 'https://github.com/harlan-zw/gscdump.com/actions/runs/102',
          },
          {
            id: 101,
            name: 'CI',
            head_branch: 'main',
            head_sha: shaA,
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-12T01:00:00Z',
            updated_at: '2026-12-12T01:02:00Z',
            html_url: 'https://github.com/harlan-zw/gscdump.com/actions/runs/101',
          },
        ],
      },
    })
  })

  it('marks truncated when run names exceed 500 chars, page exceeds limit, or malformed entries are dropped', () => {
    const longNameSnapshot = buildMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/gscdump.com',
      branch: 'main',
      observedAt,
      payload: {
        total_count: 1,
        workflow_runs: [
          {
            id: 201,
            name: 'x'.repeat(550),
            head_branch: 'main',
            head_repository: { full_name: 'harlan-zw/gscdump.com' },
            head_sha: shaA,
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-12T01:00:00Z',
            updated_at: '2026-12-12T01:01:00Z',
          },
        ],
      },
    })
    expect(longNameSnapshot.workflowRuns._tag).toBe('Available')
    if (longNameSnapshot.workflowRuns._tag === 'Available') {
      expect(longNameSnapshot.workflowRuns.truncated).toBe(true)
      expect(longNameSnapshot.workflowRuns.entries[0]?.name).toHaveLength(500)
    }

    const cappedSnapshot = buildMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/gscdump.com',
      branch: 'main',
      observedAt,
      limit: 2,
      payload: {
        total_count: 3,
        workflow_runs: [1, 2, 3].map(id => ({
          id,
          name: `Run ${id}`,
          head_branch: 'main',
          head_repository: { full_name: 'harlan-zw/gscdump.com' },
          head_sha: shaA,
          status: 'completed',
          conclusion: 'success',
          created_at: `2026-12-12T01:0${id}:00Z`,
          updated_at: `2026-12-12T01:0${id}:30Z`,
        })),
      },
    })
    expect(cappedSnapshot.workflowRuns._tag).toBe('Available')
    if (cappedSnapshot.workflowRuns._tag === 'Available') {
      expect(cappedSnapshot.workflowRuns.truncated).toBe(true)
      expect(cappedSnapshot.workflowRuns.entries.map(e => e.id)).toEqual([3, 2])
    }

    const droppedMalformed = buildMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/gscdump.com',
      branch: 'main',
      observedAt,
      payload: {
        total_count: 2,
        workflow_runs: [
          {
            id: 301,
            name: 'Valid',
            head_branch: 'main',
            head_repository: { full_name: 'harlan-zw/gscdump.com' },
            head_sha: shaA,
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-12T01:00:00Z',
            updated_at: '2026-12-12T01:01:00Z',
          },
          {
            id: 302,
            name: 'Bad SHA',
            head_branch: 'main',
            head_repository: { full_name: 'harlan-zw/gscdump.com' },
            head_sha: 'not-a-sha',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-12T01:02:00Z',
            updated_at: '2026-12-12T01:03:00Z',
          },
        ],
      },
    })
    expect(droppedMalformed.workflowRuns._tag).toBe('Available')
    if (droppedMalformed.workflowRuns._tag === 'Available') {
      expect(droppedMalformed.workflowRuns.truncated).toBe(true)
      expect(droppedMalformed.workflowRuns.entries).toHaveLength(1)
    }
  })

  it('fetches via GitHub REST API and degrades to Unavailable without throwing on errors', async () => {
    const requestedUrls: string[] = []
    const authHeaders: string[] = []
    const okSnapshot = await collectMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/gscdump.com',
      branch: 'main',
      githubToken: 'ghs_test_actions_read_token',
      now: () => Date.parse(observedAt),
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        requestedUrls.push(url)
        const headers = new Headers(init?.headers)
        authHeaders.push(headers.get('authorization') ?? '')
        if (url.includes('/git/ref/heads/')) {
          return new Response(JSON.stringify({
            ref: 'refs/heads/main',
            object: { sha: shaA, type: 'commit' },
          }), { status: 200 })
        }
        if (url.includes('/actions/workflows?')) {
          return new Response(JSON.stringify({
            total_count: 1,
            workflows: [
              {
                id: 77,
                name: 'Deploy to Cloudflare',
                path: '.github/workflows/deploy.yml',
                state: 'active',
              },
            ],
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          total_count: 99,
          workflow_runs: [
            {
              id: 555,
              workflow_id: 77,
              name: 'Deploy to Cloudflare',
              path: '.github/workflows/deploy.yml',
              head_branch: 'main',
              head_repository: { full_name: 'harlan-zw/gscdump.com' },
              head_sha: shaA,
              event: 'push',
              status: 'completed',
              conclusion: 'success',
              created_at: '2026-12-12T01:50:00Z',
              updated_at: '2026-12-12T01:52:00Z',
            },
          ],
        }), { status: 200 })
      }) as unknown as typeof globalThis.fetch,
    })

    expect(requestedUrls).toEqual([
      'https://api.github.com/repos/harlan-zw/gscdump.com/actions/runs?branch=main&per_page=20',
      'https://api.github.com/repos/harlan-zw/gscdump.com/actions/workflows?per_page=100',
      'https://api.github.com/repos/harlan-zw/gscdump.com/actions/runs?per_page=100',
      'https://api.github.com/repos/harlan-zw/gscdump.com/git/ref/heads/main',
    ])
    expect(authHeaders).toEqual([
      'Bearer ghs_test_actions_read_token',
      'Bearer ghs_test_actions_read_token',
      'Bearer ghs_test_actions_read_token',
      'Bearer ghs_test_actions_read_token',
    ])
    expect(okSnapshot.branchHeadSha).toBe(shaA)
    expect(okSnapshot.workflowRuns).toMatchObject({
      _tag: 'Available',
      truncated: false,
      entries: [{ id: 555, name: 'Deploy to Cloudflare' }],
    })
    expect(okSnapshot.latestByWorkflow).toMatchObject({
      _tag: 'Available',
      truncated: false,
      entries: [
        {
          workflowId: 77,
          name: 'Deploy to Cloudflare',
          path: '.github/workflows/deploy.yml',
          latest: { id: 555, conclusion: 'success', event: 'push' },
          latestNonSkipped: { id: 555, conclusion: 'success', event: 'push' },
        },
      ],
    })

    const httpErrSnapshot = await collectMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/gscdump.com',
      branch: 'main',
      githubToken: 'ghs_test_actions_read_token',
      now: () => Date.parse(observedAt),
      fetch: (async () => new Response('Forbidden', { status: 403 })) as unknown as typeof globalThis.fetch,
    })
    expect(httpErrSnapshot).toEqual({
      schemaVersion: 1,
      repository: 'harlan-zw/gscdump.com',
      branch: 'main',
      observedAt,
      workflowRuns: {
        _tag: 'Unavailable',
        reason: 'GitHub workflow runs API returned HTTP 403.',
      },
    })

    const networkErrSnapshot = await collectMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/gscdump.com',
      branch: 'main',
      githubToken: 'ghs_test_actions_read_token',
      now: () => Date.parse(observedAt),
      fetch: (async () => {
        throw new Error('ECONNRESET ghs_test_actions_read_token')
      }) as unknown as typeof globalThis.fetch,
    })
    expect(networkErrSnapshot.workflowRuns._tag).toBe('Unavailable')
    if (networkErrSnapshot.workflowRuns._tag === 'Unavailable')
      expect(networkErrSnapshot.workflowRuns.reason).not.toContain('ghs_test_actions_read_token')

    const missingTokenSnapshot = await collectMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/gscdump.com',
      branch: 'main',
      now: () => Date.parse(observedAt),
    })
    expect(missingTokenSnapshot.workflowRuns._tag).toBe('Unavailable')
  })

  it('captures same-repo PR-branch verdicts in latestByWorkflow while rejecting fork PR runs', () => {
    const snapshot = buildMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/skilld.dev',
      branch: 'main',
      observedAt,
      payload: {
        total_count: 1,
        workflow_runs: [
          {
            id: 401,
            workflow_id: 12,
            name: 'Deploy',
            head_branch: 'main',
            head_repository: { full_name: 'harlan-zw/skilld.dev' },
            head_sha: shaA,
            event: 'push',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-12T01:00:00Z',
            updated_at: '2026-12-12T01:02:00Z',
          },
        ],
      },
      workflowsPayload: {
        total_count: 3,
        workflows: [
          { id: 12, name: 'Deploy', path: '.github/workflows/deploy.yml', state: 'active' },
          { id: 11, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' },
          { id: 13, name: 'Legacy', path: '.github/workflows/legacy.yml', state: 'disabled_manually' },
        ],
      },
      allRunsPayload: {
        total_count: 4,
        workflow_runs: [
          {
            id: 404,
            workflow_id: 11,
            name: 'CI',
            path: '.github/workflows/ci.yml',
            head_branch: 'feat/spoof',
            head_repository: { full_name: 'attacker/skilld.dev' },
            head_sha: shaB,
            event: 'pull_request',
            status: 'completed',
            conclusion: 'failure',
            created_at: '2026-12-12T01:55:00Z',
            updated_at: '2026-12-12T01:56:00Z',
            html_url: 'https://evil.example/runs/404',
          },
          {
            id: 403,
            workflow_id: 11,
            name: 'CI',
            path: '.github/workflows/ci.yml',
            head_branch: 'feat/deleted-fork',
            head_repository: null,
            head_sha: shaB,
            event: 'pull_request',
            status: 'completed',
            conclusion: 'failure',
            created_at: '2026-12-12T01:50:00Z',
            updated_at: '2026-12-12T01:51:00Z',
          },
          {
            id: 402,
            workflow_id: 11,
            name: 'CI',
            path: '.github/workflows/ci.yml',
            head_branch: 'feat/foo',
            head_repository: { full_name: 'Harlan-ZW/skilld.dev' },
            head_sha: shaB,
            event: 'pull_request',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-12T01:40:00Z',
            updated_at: '2026-12-12T01:42:00Z',
            html_url: 'https://evil.example/runs/402',
          },
          {
            id: 401,
            workflow_id: 12,
            name: 'Deploy',
            path: '.github/workflows/deploy.yml',
            head_branch: 'main',
            head_repository: { full_name: 'harlan-zw/skilld.dev' },
            head_sha: shaA,
            event: 'push',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-12T01:00:00Z',
            updated_at: '2026-12-12T01:02:00Z',
          },
        ],
      },
    })

    expect(snapshot.latestByWorkflow).toEqual({
      _tag: 'Available',
      truncated: false,
      entries: [
        {
          workflowId: 11,
          name: 'CI',
          path: '.github/workflows/ci.yml',
          latest: {
            id: 402,
            name: 'CI',
            head_branch: 'feat/foo',
            head_sha: shaB,
            event: 'pull_request',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-12T01:40:00Z',
            updated_at: '2026-12-12T01:42:00Z',
            html_url: 'https://github.com/harlan-zw/skilld.dev/actions/runs/402',
          },
          latestNonSkipped: {
            id: 402,
            name: 'CI',
            head_branch: 'feat/foo',
            head_sha: shaB,
            event: 'pull_request',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-12T01:40:00Z',
            updated_at: '2026-12-12T01:42:00Z',
            html_url: 'https://github.com/harlan-zw/skilld.dev/actions/runs/402',
          },
        },
        {
          workflowId: 12,
          name: 'Deploy',
          path: '.github/workflows/deploy.yml',
          latest: {
            id: 401,
            name: 'Deploy',
            head_branch: 'main',
            head_sha: shaA,
            event: 'push',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-12T01:00:00Z',
            updated_at: '2026-12-12T01:02:00Z',
            html_url: 'https://github.com/harlan-zw/skilld.dev/actions/runs/401',
          },
          latestNonSkipped: {
            id: 401,
            name: 'Deploy',
            head_branch: 'main',
            head_sha: shaA,
            event: 'push',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-12T01:00:00Z',
            updated_at: '2026-12-12T01:02:00Z',
            html_url: 'https://github.com/harlan-zw/skilld.dev/actions/runs/401',
          },
        },
      ],
    })
  })

  it('preserves latestNonSkipped when the newest runs are skipped, cancelled, neutral, or in_progress', () => {
    const snapshot = buildMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/unlighthouse.dev',
      branch: 'main',
      observedAt,
      payload: { total_count: 0, workflow_runs: [] },
      workflowsPayload: {
        total_count: 2,
        workflows: [
          { id: 21, name: 'Deploy', path: '.github/workflows/deploy.yml', state: 'active' },
          { id: 22, name: 'First Run', path: '.github/workflows/first.yml', state: 'active' },
        ],
      },
      allRunsPayload: {
        total_count: 5,
        workflow_runs: [
          {
            id: 503,
            workflow_id: 21,
            name: 'Deploy',
            head_branch: 'feat/docs',
            head_repository: { full_name: 'harlan-zw/unlighthouse.dev' },
            head_sha: shaB,
            event: 'workflow_run',
            status: 'completed',
            conclusion: 'skipped',
            created_at: '2026-12-12T01:50:00Z',
            updated_at: '2026-12-12T01:50:10Z',
          },
          {
            id: 502,
            workflow_id: 21,
            name: 'Deploy',
            head_branch: 'main',
            head_repository: { full_name: 'harlan-zw/unlighthouse.dev' },
            head_sha: shaB,
            event: 'push',
            status: 'completed',
            conclusion: 'cancelled',
            created_at: '2026-12-12T01:40:00Z',
            updated_at: '2026-12-12T01:40:10Z',
          },
          {
            id: 501,
            workflow_id: 21,
            name: 'Deploy',
            head_branch: 'main',
            head_repository: { full_name: 'harlan-zw/unlighthouse.dev' },
            head_sha: shaB,
            event: 'push',
            status: 'completed',
            conclusion: 'neutral',
            created_at: '2026-12-12T01:30:00Z',
            updated_at: '2026-12-12T01:30:10Z',
          },
          {
            id: 500,
            workflow_id: 21,
            name: 'Deploy',
            head_branch: 'main',
            head_repository: { full_name: 'harlan-zw/unlighthouse.dev' },
            head_sha: shaA,
            event: 'push',
            status: 'completed',
            conclusion: 'failure',
            created_at: '2026-12-12T01:20:00Z',
            updated_at: '2026-12-12T01:25:00Z',
          },
          {
            id: 504,
            workflow_id: 22,
            name: 'First Run',
            head_branch: 'main',
            head_repository: { full_name: 'harlan-zw/unlighthouse.dev' },
            head_sha: shaA,
            event: 'workflow_dispatch',
            status: 'in_progress',
            conclusion: null,
            created_at: '2026-12-12T01:55:00Z',
            updated_at: '2026-12-12T01:55:30Z',
          },
        ],
      },
    })

    expect(snapshot.latestByWorkflow?._tag).toBe('Available')
    if (snapshot.latestByWorkflow?._tag === 'Available') {
      const deploy = snapshot.latestByWorkflow.entries.find(e => e.workflowId === 21)
      const first = snapshot.latestByWorkflow.entries.find(e => e.workflowId === 22)
      expect(deploy?.latest?.id).toBe(503)
      expect(deploy?.latest?.conclusion).toBe('skipped')
      expect(deploy?.latestNonSkipped?.id).toBe(500)
      expect(deploy?.latestNonSkipped?.conclusion).toBe('failure')
      expect(first?.latest?.id).toBe(504)
      expect(first?.latest?.status).toBe('in_progress')
      expect(first?.latestNonSkipped).toBeNull()
    }
  })

  it('fetches bounded per-workflow runs for active workflows missing verdicts from the first page', async () => {
    const requestedUrls: string[] = []
    const snapshot = await collectMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/skilld.dev',
      branch: 'main',
      githubToken: 'ghs_test_token',
      now: () => Date.parse(observedAt),
      maxFallbackFetches: 2,
      fetch: (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        requestedUrls.push(url)
        if (url.includes('/git/ref/heads/')) {
          return new Response(JSON.stringify({
            ref: 'refs/heads/main',
            object: { sha: shaA, type: 'commit' },
          }), { status: 200 })
        }
        if (url.includes('/actions/workflows?')) {
          return new Response(JSON.stringify({
            total_count: 4,
            workflows: [
              { id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' },
              { id: 2, name: 'Deploy', path: '.github/workflows/deploy.yml', state: 'active' },
              { id: 3, name: 'SEO Review', path: '.github/workflows/seo-review.yml', state: 'active' },
              { id: 4, name: 'Vitals Review', path: '.github/workflows/vitals-review.yml', state: 'active' },
            ],
          }), { status: 200 })
        }
        if (url.includes('/actions/runs?branch=main')) {
          return new Response(JSON.stringify({
            total_count: 1,
            workflow_runs: [
              {
                id: 601,
                workflow_id: 2,
                name: 'Deploy',
                head_branch: 'main',
                head_repository: { full_name: 'harlan-zw/skilld.dev' },
                head_sha: shaA,
                event: 'push',
                status: 'completed',
                conclusion: 'skipped',
                created_at: '2026-12-12T01:50:00Z',
                updated_at: '2026-12-12T01:50:05Z',
              },
            ],
          }), { status: 200 })
        }
        if (url.includes('/actions/runs?per_page=100')) {
          return new Response(JSON.stringify({
            total_count: 2,
            workflow_runs: [
              {
                id: 600,
                workflow_id: 1,
                name: 'CI',
                head_branch: 'feat/pr',
                head_repository: { full_name: 'harlan-zw/skilld.dev' },
                head_sha: shaB,
                event: 'pull_request',
                status: 'completed',
                conclusion: 'success',
                created_at: '2026-12-12T01:55:00Z',
                updated_at: '2026-12-12T01:56:00Z',
              },
              {
                id: 601,
                workflow_id: 2,
                name: 'Deploy',
                head_branch: 'main',
                head_repository: { full_name: 'harlan-zw/skilld.dev' },
                head_sha: shaA,
                event: 'push',
                status: 'completed',
                conclusion: 'skipped',
                created_at: '2026-12-12T01:50:00Z',
                updated_at: '2026-12-12T01:50:05Z',
              },
            ],
          }), { status: 200 })
        }
        if (url.includes('/actions/workflows/2/runs?per_page=10')) {
          return new Response(JSON.stringify({
            total_count: 2,
            workflow_runs: [
              {
                id: 601,
                workflow_id: 2,
                name: 'Deploy',
                head_branch: 'main',
                head_repository: { full_name: 'harlan-zw/skilld.dev' },
                head_sha: shaA,
                event: 'push',
                status: 'completed',
                conclusion: 'skipped',
                created_at: '2026-12-12T01:50:00Z',
                updated_at: '2026-12-12T01:50:05Z',
              },
              {
                id: 599,
                workflow_id: 2,
                name: 'Deploy',
                head_branch: 'main',
                head_repository: { full_name: 'harlan-zw/skilld.dev' },
                head_sha: shaA,
                event: 'push',
                status: 'completed',
                conclusion: 'success',
                created_at: '2026-12-11T01:00:00Z',
                updated_at: '2026-12-11T01:05:00Z',
              },
            ],
          }), { status: 200 })
        }
        if (url.includes('/actions/workflows/3/runs?per_page=10')) {
          return new Response(JSON.stringify({
            total_count: 2,
            workflow_runs: [
              {
                id: 598,
                workflow_id: 3,
                name: 'SEO Review',
                head_branch: 'main',
                head_repository: { full_name: 'attacker/skilld.dev' },
                head_sha: shaB,
                event: 'pull_request',
                status: 'completed',
                conclusion: 'failure',
                created_at: '2026-12-10T01:00:00Z',
                updated_at: '2026-12-10T01:05:00Z',
              },
              {
                id: 597,
                workflow_id: 3,
                name: 'SEO Review',
                head_branch: 'main',
                head_repository: { full_name: 'harlan-zw/skilld.dev' },
                head_sha: shaA,
                event: 'schedule',
                status: 'completed',
                conclusion: 'success',
                created_at: '2026-12-08T01:00:00Z',
                updated_at: '2026-12-08T01:05:00Z',
              },
            ],
          }), { status: 200 })
        }
        return new Response('Unexpected URL', { status: 404 })
      }) as unknown as typeof globalThis.fetch,
    })

    // CI (id: 1) already had a non-skipped run on page 1; Deploy (2) and SEO Review (3) fetched; Vitals (4) capped by maxFallbackFetches=2.
    expect(requestedUrls).toEqual([
      'https://api.github.com/repos/harlan-zw/skilld.dev/actions/runs?branch=main&per_page=20',
      'https://api.github.com/repos/harlan-zw/skilld.dev/actions/workflows?per_page=100',
      'https://api.github.com/repos/harlan-zw/skilld.dev/actions/runs?per_page=100',
      'https://api.github.com/repos/harlan-zw/skilld.dev/git/ref/heads/main',
      'https://api.github.com/repos/harlan-zw/skilld.dev/actions/workflows/2/runs?per_page=10',
      'https://api.github.com/repos/harlan-zw/skilld.dev/actions/workflows/3/runs?per_page=10',
    ])
    expect(snapshot.latestByWorkflow?._tag).toBe('Available')
    if (snapshot.latestByWorkflow?._tag === 'Available') {
      expect(snapshot.latestByWorkflow.truncated).toBe(true)
      const byId = new Map(snapshot.latestByWorkflow.entries.map(e => [e.workflowId, e]))
      expect(byId.get(1)?.latestNonSkipped?.id).toBe(600)
      expect(byId.get(2)?.latest?.id).toBe(601)
      expect(byId.get(2)?.latestNonSkipped?.id).toBe(599)
      expect(byId.get(3)?.latest?.id).toBe(597)
      expect(byId.get(3)?.latestNonSkipped?.id).toBe(597)
      expect(byId.get(4)?.latest).toBeNull()
    }
  })

  it('enforces the 60 KiB byte budget by degrading latestByWorkflow without breaking workflowRuns', () => {
    const longPrefix = 'w'.repeat(450)
    const mainRuns = Array.from({ length: 20 }, (_, i) => ({
      id: 700 + i,
      workflow_id: 100 + i,
      name: `${longPrefix}-${i}`,
      head_branch: 'main',
      head_repository: { full_name: 'harlan-zw/gscdump.com' },
      head_sha: shaA,
      event: 'push',
      status: 'completed',
      conclusion: 'success',
      created_at: `2026-12-12T01:${String(i).padStart(2, '0')}:00Z`,
      updated_at: `2026-12-12T01:${String(i).padStart(2, '0')}:30Z`,
    }))
    const workflows = Array.from({ length: 30 }, (_, i) => ({
      id: 100 + i,
      name: `${longPrefix}-wf-${i}`,
      path: `.github/workflows/${'p'.repeat(400)}-${i}.yml`,
      state: 'active',
    }))
    const allRuns = workflows.map((wf, i) => ({
      id: 800 + i,
      workflow_id: wf.id,
      name: wf.name,
      path: wf.path,
      head_branch: `feat/${'b'.repeat(200)}-${i}`,
      head_repository: { full_name: 'harlan-zw/gscdump.com' },
      head_sha: shaB,
      event: 'pull_request',
      status: 'completed',
      conclusion: 'success',
      created_at: `2026-12-12T01:${String(i % 60).padStart(2, '0')}:00Z`,
      updated_at: `2026-12-12T01:${String(i % 60).padStart(2, '0')}:30Z`,
    }))

    const snapshot = buildMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/gscdump.com',
      branch: 'main',
      observedAt,
      payload: { total_count: 20, workflow_runs: mainRuns },
      workflowsPayload: { total_count: 30, workflows },
      allRunsPayload: { total_count: 30, workflow_runs: allRuns },
    })

    const prettyBytes = Buffer.byteLength(`${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
    expect(prettyBytes).toBeLessThanOrEqual(60 * 1024)
    expect(prettyBytes).toBeLessThan(64 * 1024)
    expect(snapshot.workflowRuns._tag).toBe('Available')
    if (snapshot.workflowRuns._tag === 'Available')
      expect(snapshot.workflowRuns.entries).toHaveLength(20)
    expect(snapshot.latestByWorkflow).toEqual({
      _tag: 'Unavailable',
      reason: 'Workflow verdicts snapshot exceeded size limit.',
    })
  })

  it('degrades only latestByWorkflow when secondary workflow or multi-branch runs API calls fail', async () => {
    const mainResponse = () => new Response(JSON.stringify({
      total_count: 1,
      workflow_runs: [
        {
          id: 901,
          workflow_id: 1,
          name: 'Deploy',
          head_branch: 'main',
          head_repository: { full_name: 'harlan-zw/gscdump.com' },
          head_sha: shaA,
          status: 'completed',
          conclusion: 'success',
          created_at: '2026-12-12T01:50:00Z',
          updated_at: '2026-12-12T01:52:00Z',
        },
      ],
    }), { status: 200 })

    const workflowsHttpErr = await collectMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/gscdump.com',
      branch: 'main',
      githubToken: 'ghs_secret_token',
      now: () => Date.parse(observedAt),
      fetch: (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.includes('/actions/runs?branch=main'))
          return mainResponse()
        if (url.includes('/actions/workflows?'))
          return new Response('Internal Server Error', { status: 500 })
        return mainResponse()
      }) as unknown as typeof globalThis.fetch,
    })

    expect(workflowsHttpErr.workflowRuns).toMatchObject({
      _tag: 'Available',
      entries: [{ id: 901, name: 'Deploy' }],
    })
    expect(workflowsHttpErr.latestByWorkflow).toEqual({
      _tag: 'Unavailable',
      reason: 'GitHub workflows API returned HTTP 500.',
    })

    const allRunsNetworkErr = await collectMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/gscdump.com',
      branch: 'main',
      githubToken: 'ghs_secret_token',
      now: () => Date.parse(observedAt),
      fetch: (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.includes('/actions/runs?branch=main'))
          return mainResponse()
        if (url.includes('/git/ref/heads/')) {
          return new Response(JSON.stringify({
            ref: 'refs/heads/main',
            object: { sha: shaA, type: 'commit' },
          }), { status: 200 })
        }
        if (url.includes('/actions/workflows?')) {
          return new Response(JSON.stringify({
            total_count: 1,
            workflows: [{ id: 1, name: 'Deploy', path: '.github/workflows/deploy.yml', state: 'active' }],
          }), { status: 200 })
        }
        throw new Error('ECONNRESET ghs_secret_token')
      }) as unknown as typeof globalThis.fetch,
    })

    expect(allRunsNetworkErr.workflowRuns).toMatchObject({
      _tag: 'Available',
      entries: [{ id: 901, name: 'Deploy' }],
    })
    expect(allRunsNetworkErr.latestByWorkflow?._tag).toBe('Unavailable')
    if (allRunsNetworkErr.latestByWorkflow?._tag === 'Unavailable')
      expect(allRunsNetworkErr.latestByWorkflow.reason).not.toContain('ghs_secret_token')
  })

  it('remains backwards-compatible with existing consumer schema v1 validation', () => {
    const snapshot = buildMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/gscdump.com',
      branch: 'main',
      observedAt,
      payload: {
        total_count: 1,
        workflow_runs: [
          {
            id: 950,
            workflow_id: 1,
            name: 'Deploy to Cloudflare',
            head_branch: 'main',
            head_repository: { full_name: 'harlan-zw/gscdump.com' },
            head_sha: shaA,
            event: 'push',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-12T01:50:00Z',
            updated_at: '2026-12-12T01:52:00Z',
          },
        ],
      },
      workflowsPayload: {
        total_count: 2,
        workflows: [
          { id: 1, name: 'Deploy to Cloudflare', path: '.github/workflows/deploy.yml', state: 'active' },
          { id: 2, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' },
        ],
      },
      allRunsPayload: {
        total_count: 2,
        workflow_runs: [
          {
            id: 951,
            workflow_id: 2,
            name: 'CI',
            head_branch: 'feat/check',
            head_repository: { full_name: 'harlan-zw/gscdump.com' },
            head_sha: shaB,
            event: 'pull_request',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-12T01:55:00Z',
            updated_at: '2026-12-12T01:56:00Z',
          },
          {
            id: 950,
            workflow_id: 1,
            name: 'Deploy to Cloudflare',
            head_branch: 'main',
            head_repository: { full_name: 'harlan-zw/gscdump.com' },
            head_sha: shaA,
            event: 'push',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-12T01:50:00Z',
            updated_at: '2026-12-12T01:52:00Z',
          },
        ],
      },
    })

    // Mirror gscdump.com readCheckinGitHubSnapshot checks verbatim.
    const serialized = `${JSON.stringify(snapshot, null, 2)}\n`
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(64 * 1024)
    const body = JSON.parse(serialized) as Record<string, unknown>
    expect(body.schemaVersion).toBe(1)
    expect(body.repository).toBe('harlan-zw/gscdump.com')
    expect(body.branch).toBe('main')
    expect(Number.isFinite(Date.parse(String(body.observedAt)))).toBe(true)
    const section = body.workflowRuns as { _tag: string, truncated: boolean, entries: Array<Record<string, unknown>> }
    expect(section._tag).toBe('Available')
    expect(typeof section.truncated).toBe('boolean')
    expect(section.entries.length).toBeLessThanOrEqual(20)
    for (const entry of section.entries) {
      expect(Number.isSafeInteger(entry.id) && (entry.id as number) > 0).toBe(true)
      expect(typeof entry.name === 'string' && entry.name.length > 0 && entry.name.length <= 500).toBe(true)
      expect(entry.head_branch).toBe('main')
      expect(/^[a-f\d]{40}$/i.test(String(entry.head_sha))).toBe(true)
      expect(['queued', 'in_progress', 'completed', 'waiting', 'requested', 'pending']).toContain(entry.status)
      expect(entry.conclusion === null || typeof entry.conclusion === 'string').toBe(true)
      expect(Number.isFinite(Date.parse(String(entry.created_at)))).toBe(true)
      expect(Number.isFinite(Date.parse(String(entry.updated_at)))).toBe(true)
      expect(entry.html_url).toBe(`https://github.com/harlan-zw/gscdump.com/actions/runs/${entry.id}`)
    }
    const verdicts = body.latestByWorkflow as { _tag: string, entries: Array<{ workflowId: number }> }
    expect(verdicts._tag).toBe('Available')
    expect(verdicts.entries).toHaveLength(2)
  })

  it('prioritizes .github/workflows over dynamic workflows when capped and marks fallback errors truncated', async () => {
    const capped = buildMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/skilld.dev',
      branch: 'main',
      observedAt,
      maxWorkflows: 2,
      payload: { total_count: 0, workflow_runs: [] },
      workflowsPayload: {
        total_count: 3,
        workflows: [
          { id: 1, name: 'Dependabot', path: 'dynamic/dependabot/dependabot-updates', state: 'active' },
          { id: 2, name: 'Deploy', path: '.github/workflows/deploy.yml', state: 'active' },
          { id: 3, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' },
        ],
      },
      allRunsPayload: { total_count: 0, workflow_runs: [] },
    })

    expect(capped.latestByWorkflow?._tag).toBe('Available')
    if (capped.latestByWorkflow?._tag === 'Available') {
      expect(capped.latestByWorkflow.truncated).toBe(true)
      expect(capped.latestByWorkflow.entries.map(e => e.path)).toEqual([
        '.github/workflows/ci.yml',
        '.github/workflows/deploy.yml',
      ])
    }

    const partialFallback = await collectMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/skilld.dev',
      branch: 'main',
      githubToken: 'ghs_test_token',
      now: () => Date.parse(observedAt),
      fetch: (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.includes('/actions/runs?branch=main'))
          return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), { status: 200 })
        if (url.includes('/git/ref/heads/')) {
          return new Response(JSON.stringify({
            ref: 'refs/heads/main',
            object: { sha: shaA, type: 'commit' },
          }), { status: 200 })
        }
        if (url.includes('/actions/workflows?')) {
          return new Response(JSON.stringify({
            total_count: 2,
            workflows: [
              { id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' },
              { id: 2, name: 'Broken', path: '.github/workflows/broken.yml', state: 'active' },
            ],
          }), { status: 200 })
        }
        if (url.includes('/actions/runs?per_page=100')) {
          return new Response(JSON.stringify({
            total_count: 1,
            workflow_runs: [
              {
                id: 960,
                workflow_id: 1,
                name: 'CI',
                head_branch: 'feat/ok',
                head_repository: { full_name: 'harlan-zw/skilld.dev' },
                head_sha: shaA,
                event: 'pull_request',
                status: 'completed',
                conclusion: 'success',
                created_at: '2026-12-12T01:55:00Z',
                updated_at: '2026-12-12T01:56:00Z',
              },
            ],
          }), { status: 200 })
        }
        return new Response('Not Found', { status: 404 })
      }) as unknown as typeof globalThis.fetch,
    })

    expect(partialFallback.latestByWorkflow?._tag).toBe('Available')
    if (partialFallback.latestByWorkflow?._tag === 'Available') {
      expect(partialFallback.latestByWorkflow.truncated).toBe(true)
      expect(partialFallback.latestByWorkflow.entries.map(e => e.path)).toEqual([
        '.github/workflows/broken.yml',
        '.github/workflows/ci.yml',
      ])
      expect(partialFallback.latestByWorkflow.entries[0]?.latest).toBeNull()
      expect(partialFallback.latestByWorkflow.entries[1]?.latestNonSkipped?.id).toBe(960)
    }
  })

  it('fetches fallback even when an older main-branch success exists and marks unresolved page limits truncated', async () => {
    const requestedUrls: string[] = []
    const staleMainSnapshot = await collectMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/skilld.dev',
      branch: 'main',
      githubToken: 'ghs_test_token',
      now: () => Date.parse(observedAt),
      fetch: (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        requestedUrls.push(url)
        if (url.includes('/actions/runs?branch=main')) {
          return new Response(JSON.stringify({
            total_count: 1,
            workflow_runs: [
              {
                id: 100,
                workflow_id: 1,
                name: 'CI',
                head_branch: 'main',
                head_repository: { full_name: 'harlan-zw/skilld.dev' },
                head_sha: shaA,
                event: 'push',
                status: 'completed',
                conclusion: 'success',
                created_at: '2026-12-01T01:00:00Z',
                updated_at: '2026-12-01T01:02:00Z',
              },
            ],
          }), { status: 200 })
        }
        if (url.includes('/git/ref/heads/')) {
          return new Response(JSON.stringify({
            ref: 'refs/heads/main',
            object: { sha: shaA, type: 'commit' },
          }), { status: 200 })
        }
        if (url.includes('/actions/workflows?')) {
          return new Response(JSON.stringify({
            total_count: 2,
            workflows: [
              { id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' },
              { id: 2, name: 'Deploy', path: '.github/workflows/deploy.yml', state: 'active' },
            ],
          }), { status: 200 })
        }
        if (url.includes('/actions/runs?per_page=100')) {
          // Global page has 100 newer runs from other workflows; CI (1) is absent.
          return new Response(JSON.stringify({
            total_count: 150,
            workflow_runs: [
              {
                id: 250,
                workflow_id: 2,
                name: 'Deploy',
                head_branch: 'main',
                head_repository: { full_name: 'harlan-zw/skilld.dev' },
                head_sha: shaB,
                event: 'push',
                status: 'completed',
                conclusion: 'success',
                created_at: '2026-12-12T01:55:00Z',
                updated_at: '2026-12-12T01:56:00Z',
              },
            ],
          }), { status: 200 })
        }
        if (url.includes('/actions/workflows/1/runs?per_page=10')) {
          return new Response(JSON.stringify({
            total_count: 2,
            workflow_runs: [
              {
                id: 240,
                workflow_id: 1,
                name: 'CI',
                head_branch: 'feat/broken',
                head_repository: { full_name: 'harlan-zw/skilld.dev' },
                head_sha: shaB,
                event: 'pull_request',
                status: 'completed',
                conclusion: 'failure',
                created_at: '2026-12-11T01:00:00Z',
                updated_at: '2026-12-11T01:05:00Z',
              },
              {
                id: 100,
                workflow_id: 1,
                name: 'CI',
                head_branch: 'main',
                head_repository: { full_name: 'harlan-zw/skilld.dev' },
                head_sha: shaA,
                event: 'push',
                status: 'completed',
                conclusion: 'success',
                created_at: '2026-12-01T01:00:00Z',
                updated_at: '2026-12-01T01:02:00Z',
              },
            ],
          }), { status: 200 })
        }
        return new Response('Unexpected URL', { status: 404 })
      }) as unknown as typeof globalThis.fetch,
    })

    expect(requestedUrls).toContain('https://api.github.com/repos/harlan-zw/skilld.dev/actions/workflows/1/runs?per_page=10')
    expect(staleMainSnapshot.latestByWorkflow?._tag).toBe('Available')
    if (staleMainSnapshot.latestByWorkflow?._tag === 'Available') {
      expect(staleMainSnapshot.latestByWorkflow.truncated).toBe(false)
      const ci = staleMainSnapshot.latestByWorkflow.entries.find(e => e.workflowId === 1)
      expect(ci?.latest?.id).toBe(240)
      expect(ci?.latest?.conclusion).toBe('failure')
      expect(ci?.latestNonSkipped?.id).toBe(240)
    }

    // Ten skipped runs in a fallback page with total_count > 10 hides an 11th verdict -> truncated=true.
    const skippedRuns = Array.from({ length: 10 }, (_, idx) => ({
      id: 900 + idx,
      workflow_id: 2,
      name: 'Deploy',
      head_branch: 'feat/docs',
      head_repository: { full_name: 'harlan-zw/skilld.dev' },
      head_sha: shaB,
      event: 'workflow_run',
      status: 'completed',
      conclusion: 'skipped',
      created_at: `2026-12-12T01:${String(idx).padStart(2, '0')}:00Z`,
      updated_at: `2026-12-12T01:${String(idx).padStart(2, '0')}:10Z`,
    }))

    const hiddenByFallbackPage = buildMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/skilld.dev',
      branch: 'main',
      observedAt,
      payload: { total_count: 0, workflow_runs: [] },
      workflowsPayload: {
        total_count: 1,
        workflows: [{ id: 2, name: 'Deploy', path: '.github/workflows/deploy.yml', state: 'active' }],
      },
      allRunsPayload: { total_count: 150, workflow_runs: [] },
      perWorkflowRunsPayloads: new Map([
        [2, { total_count: 15, workflow_runs: skippedRuns }],
      ]),
    })
    expect(hiddenByFallbackPage.latestByWorkflow?._tag).toBe('Available')
    if (hiddenByFallbackPage.latestByWorkflow?._tag === 'Available') {
      expect(hiddenByFallbackPage.latestByWorkflow.truncated).toBe(true)
      expect(hiddenByFallbackPage.latestByWorkflow.entries[0]?.latestNonSkipped).toBeNull()
    }

    // Same 10 skipped runs when total_count === 10 (complete history) -> truncated=false.
    const completeFallbackPage = buildMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/skilld.dev',
      branch: 'main',
      observedAt,
      payload: { total_count: 0, workflow_runs: [] },
      workflowsPayload: {
        total_count: 1,
        workflows: [{ id: 2, name: 'Deploy', path: '.github/workflows/deploy.yml', state: 'active' }],
      },
      allRunsPayload: { total_count: 150, workflow_runs: [] },
      perWorkflowRunsPayloads: new Map([
        [2, { total_count: 10, workflow_runs: skippedRuns }],
      ]),
    })
    expect(completeFallbackPage.latestByWorkflow?._tag).toBe('Available')
    if (completeFallbackPage.latestByWorkflow?._tag === 'Available')
      expect(completeFallbackPage.latestByWorkflow.truncated).toBe(false)

    // Missing workflow on a truncated global page with no fallback payload -> truncated=true.
    const unresolvedGlobalPage = buildMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/skilld.dev',
      branch: 'main',
      observedAt,
      payload: { total_count: 0, workflow_runs: [] },
      workflowsPayload: {
        total_count: 1,
        workflows: [{ id: 2, name: 'Deploy', path: '.github/workflows/deploy.yml', state: 'active' }],
      },
      allRunsPayload: { total_count: 150, workflow_runs: [] },
    })
    expect(unresolvedGlobalPage.latestByWorkflow?._tag).toBe('Available')
    if (unresolvedGlobalPage.latestByWorkflow?._tag === 'Available')
      expect(unresolvedGlobalPage.latestByWorkflow.truncated).toBe(true)
  })

  it('collects validated branchHeadSha, URL-encodes branch names, omits on errors/invalid SHA, and keeps 60 KiB cap', async () => {
    const requestedUrls: string[] = []
    const mainRunsBody = {
      total_count: 1,
      workflow_runs: [
        {
          id: 970,
          workflow_id: 1,
          name: 'Deploy',
          head_branch: 'release/v1',
          head_repository: { full_name: 'harlan-zw/unlighthouse.dev' },
          head_sha: shaA,
          event: 'push',
          status: 'completed',
          conclusion: 'success',
          created_at: '2026-12-12T01:50:00Z',
          updated_at: '2026-12-12T01:52:00Z',
        },
      ],
    }

    const withEncodedBranch = await collectMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/unlighthouse.dev',
      branch: 'release/v1',
      githubToken: 'ghs_test_token',
      now: () => Date.parse(observedAt),
      fetch: (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        requestedUrls.push(url)
        if (url.includes('/git/ref/heads/release%2Fv1'))
          return new Response(JSON.stringify({ object: { sha: shaB } }), { status: 200 })
        if (url.includes('/actions/workflows?')) {
          return new Response(JSON.stringify({
            total_count: 1,
            workflows: [{ id: 1, name: 'Deploy', path: '.github/workflows/deploy.yml', state: 'active' }],
          }), { status: 200 })
        }
        return new Response(JSON.stringify(mainRunsBody), { status: 200 })
      }) as unknown as typeof globalThis.fetch,
    })

    expect(requestedUrls).toContain('https://api.github.com/repos/harlan-zw/unlighthouse.dev/git/ref/heads/release%2Fv1')
    expect(withEncodedBranch.branchHeadSha).toBe(shaB)
    expect(withEncodedBranch.workflowRuns._tag).toBe('Available')
    expect(withEncodedBranch.latestByWorkflow?._tag).toBe('Available')

    // Invalid ref SHA (short/non-hex) and HTTP failure omit branchHeadSha cleanly without failing workflowRuns or latestByWorkflow.
    for (const refResponder of [
      () => new Response(JSON.stringify({ object: { sha: 'abc123' } }), { status: 200 }),
      () => new Response(JSON.stringify({ object: { sha: 'z'.repeat(40) } }), { status: 200 }),
      () => new Response('Not Found', { status: 404 }),
      () => { throw new Error('network down') },
    ]) {
      const degraded = await collectMainBranchWorkflowRunsSnapshot({
        repository: 'harlan-zw/unlighthouse.dev',
        branch: 'release/v1',
        githubToken: 'ghs_test_token',
        now: () => Date.parse(observedAt),
        fetch: (async (input: string | URL | Request) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
          if (url.includes('/git/ref/heads/'))
            return refResponder()
          if (url.includes('/actions/workflows?')) {
            return new Response(JSON.stringify({
              total_count: 1,
              workflows: [{ id: 1, name: 'Deploy', path: '.github/workflows/deploy.yml', state: 'active' }],
            }), { status: 200 })
          }
          return new Response(JSON.stringify(mainRunsBody), { status: 200 })
        }) as unknown as typeof globalThis.fetch,
      })

      expect(degraded.branchHeadSha).toBeUndefined()
      expect('branchHeadSha' in degraded).toBe(false)
      expect(degraded.workflowRuns._tag).toBe('Available')
      expect(degraded.latestByWorkflow?._tag).toBe('Available')
    }

    // 60 KiB serialized size guard stays intact with branchHeadSha present.
    const hugeRuns = Array.from({ length: 20 }, (_, i) => ({
      id: 1000 + i,
      workflow_id: 1,
      name: `${'X'.repeat(480)}-${i}`,
      head_branch: 'main',
      head_repository: { full_name: 'harlan-zw/unlighthouse.dev' },
      head_sha: shaA,
      event: 'push',
      status: 'completed',
      conclusion: 'success',
      created_at: '2026-12-12T01:50:00Z',
      updated_at: '2026-12-12T01:52:00Z',
    }))
    const bounded = buildMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/unlighthouse.dev',
      branch: 'main',
      branchHeadSha: shaB,
      observedAt,
      payload: { total_count: 20, workflow_runs: hugeRuns },
      workflowsPayload: {
        total_count: 30,
        workflows: Array.from({ length: 30 }, (_, i) => ({
          id: i + 1,
          name: `${'W'.repeat(450)}-${i}`,
          path: `.github/workflows/${'p'.repeat(200)}-${i}.yml`,
          state: 'active',
        })),
      },
      allRunsPayload: {
        total_count: 30,
        workflow_runs: Array.from({ length: 30 }, (_, i) => ({
          id: 2000 + i,
          workflow_id: i + 1,
          name: `${'W'.repeat(450)}-${i}`,
          head_branch: 'main',
          head_repository: { full_name: 'harlan-zw/unlighthouse.dev' },
          head_sha: shaA,
          event: 'push',
          status: 'completed',
          conclusion: 'success',
          created_at: '2026-12-12T01:50:00Z',
          updated_at: '2026-12-12T01:52:00Z',
        })),
      },
    })
    expect(bounded.branchHeadSha).toBe(shaB)
    expect(Buffer.byteLength(`${JSON.stringify(bounded, null, 2)}\n`, 'utf8')).toBeLessThanOrEqual(60 * 1024)

    // Slow branch ref lookup does not block or suppress per-workflow verdict fallback fetches.
    let releaseSlowRef!: () => void
    let fallbackStartedBeforeRefResolved = false
    const slowRefSnapshotPromise = collectMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/unlighthouse.dev',
      branch: 'main',
      githubToken: 'ghs_test_token',
      now: () => Date.parse(observedAt),
      fetch: (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.includes('/git/ref/heads/main')) {
          await new Promise<void>((resolve) => {
            releaseSlowRef = resolve
          })
          return new Response(JSON.stringify({ object: { sha: shaB } }), { status: 200 })
        }
        if (url.includes('/actions/runs?branch=main'))
          return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), { status: 200 })
        if (url.includes('/actions/workflows?')) {
          return new Response(JSON.stringify({
            total_count: 1,
            workflows: [{ id: 9, name: 'Deploy', path: '.github/workflows/deploy.yml', state: 'active' }],
          }), { status: 200 })
        }
        if (url.includes('/actions/runs?per_page=100'))
          return new Response(JSON.stringify({ total_count: 150, workflow_runs: [] }), { status: 200 })
        if (url.includes('/actions/workflows/9/runs?per_page=10')) {
          fallbackStartedBeforeRefResolved = true
          releaseSlowRef()
          return new Response(JSON.stringify({
            total_count: 1,
            workflow_runs: [{
              id: 999,
              workflow_id: 9,
              name: 'Deploy',
              head_branch: 'main',
              head_repository: { full_name: 'harlan-zw/unlighthouse.dev' },
              head_sha: shaA,
              event: 'push',
              status: 'completed',
              conclusion: 'success',
              created_at: '2026-12-12T01:50:00Z',
              updated_at: '2026-12-12T01:52:00Z',
            }],
          }), { status: 200 })
        }
        return new Response('Not Found', { status: 404 })
      }) as unknown as typeof globalThis.fetch,
    })

    const slowRefSnapshot = await slowRefSnapshotPromise
    expect(fallbackStartedBeforeRefResolved).toBe(true)
    expect(slowRefSnapshot.branchHeadSha).toBe(shaB)
    expect(slowRefSnapshot.latestByWorkflow?._tag).toBe('Available')
    if (slowRefSnapshot.latestByWorkflow?._tag === 'Available')
      expect(slowRefSnapshot.latestByWorkflow.entries[0]?.latestNonSkipped?.id).toBe(999)
  })

  it('preserves default-branch latest verdicts in latestByWorkflow when PR runs interleave', async () => {
    const requestedUrls: string[] = []
    const snapshot = await collectMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/pulld',
      branch: 'main',
      githubToken: 'ghs_test_branch_verdict',
      now: () => Date.parse(observedAt),
      fetch: (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        requestedUrls.push(url)
        if (url.includes('/actions/runs?branch=main')) {
          return new Response(JSON.stringify({
            total_count: 2,
            workflow_runs: [
              {
                id: 801,
                workflow_id: 10,
                name: 'Check',
                head_branch: 'main',
                head_repository: { full_name: 'harlan-zw/pulld' },
                head_sha: shaA,
                event: 'push',
                status: 'completed',
                conclusion: 'failure',
                created_at: '2026-12-12T01:00:00Z',
                updated_at: '2026-12-12T01:02:00Z',
              },
              {
                id: 802,
                workflow_id: 20,
                name: 'Deploy',
                head_branch: 'main',
                head_repository: { full_name: 'harlan-zw/pulld' },
                head_sha: shaA,
                event: 'push',
                status: 'completed',
                conclusion: 'skipped',
                created_at: '2026-12-12T01:05:00Z',
                updated_at: '2026-12-12T01:05:05Z',
              },
            ],
          }), { status: 200 })
        }
        if (url.includes('/actions/workflows?per_page=100')) {
          return new Response(JSON.stringify({
            total_count: 2,
            workflows: [
              { id: 10, name: 'Check', path: '.github/workflows/check.yml', state: 'active' },
              { id: 20, name: 'Deploy', path: '.github/workflows/deploy.yml', state: 'active' },
            ],
          }), { status: 200 })
        }
        if (url.includes('/actions/runs?per_page=100')) {
          // Global runs page filled by newer PR runs that pushed Check's main run off page 1.
          return new Response(JSON.stringify({
            total_count: 150,
            workflow_runs: [
              {
                id: 901,
                workflow_id: 10,
                name: 'Check',
                head_branch: 'feat/pr-a',
                head_repository: { full_name: 'harlan-zw/pulld' },
                head_sha: shaB,
                event: 'pull_request',
                status: 'completed',
                conclusion: 'success',
                created_at: '2026-12-12T02:00:00Z',
                updated_at: '2026-12-12T02:01:00Z',
              },
              {
                id: 902,
                workflow_id: 20,
                name: 'Deploy',
                head_branch: 'feat/pr-b',
                head_repository: { full_name: 'harlan-zw/pulld' },
                head_sha: shaB,
                event: 'pull_request',
                status: 'completed',
                conclusion: 'success',
                created_at: '2026-12-12T02:05:00Z',
                updated_at: '2026-12-12T02:06:00Z',
              },
            ],
          }), { status: 200 })
        }
        if (url.includes('/actions/workflows/20/runs?branch=main')) {
          return new Response(JSON.stringify({
            total_count: 2,
            workflow_runs: [
              {
                id: 802,
                workflow_id: 20,
                name: 'Deploy',
                head_branch: 'main',
                head_repository: { full_name: 'harlan-zw/pulld' },
                head_sha: shaA,
                event: 'push',
                status: 'completed',
                conclusion: 'skipped',
                created_at: '2026-12-12T01:05:00Z',
                updated_at: '2026-12-12T01:05:05Z',
              },
              {
                id: 799,
                workflow_id: 20,
                name: 'Deploy',
                head_branch: 'main',
                head_repository: { full_name: 'harlan-zw/pulld' },
                head_sha: shaA,
                event: 'push',
                status: 'completed',
                conclusion: 'failure',
                created_at: '2026-12-11T23:00:00Z',
                updated_at: '2026-12-11T23:02:00Z',
              },
            ],
          }), { status: 200 })
        }
        if (url.includes('/git/ref/heads/main'))
          return new Response(JSON.stringify({ object: { sha: shaA } }), { status: 200 })
        return new Response('Not Found', { status: 404 })
      }) as unknown as typeof globalThis.fetch,
    })

    expect(snapshot.latestByWorkflow?._tag).toBe('Available')
    if (snapshot.latestByWorkflow?._tag === 'Available') {
      const checkEntry = snapshot.latestByWorkflow.entries.find(e => e.workflowId === 10)
      const deployEntry = snapshot.latestByWorkflow.entries.find(e => e.workflowId === 20)
      expect(checkEntry?.latest?.id).toBe(901)
      expect(checkEntry?.latestOnBranch?.id).toBe(801)
      expect(checkEntry?.latestNonSkippedOnBranch?.id).toBe(801)
      expect(checkEntry?.latestNonSkippedOnBranch?.conclusion).toBe('failure')

      expect(deployEntry?.latest?.id).toBe(902)
      expect(deployEntry?.latestOnBranch?.id).toBe(802)
      expect(deployEntry?.latestNonSkippedOnBranch?.id).toBe(799)
      expect(deployEntry?.latestNonSkippedOnBranch?.conclusion).toBe('failure')
    }
    expect(requestedUrls.some(u => u.includes('/actions/workflows/20/runs?branch=main'))).toBe(true)

    // Older duplicate run record must not overwrite a newer updated_at verdict, and partial branch lookup marks truncated.
    const dupAndPartial = buildMainBranchWorkflowRunsSnapshot({
      repository: 'harlan-zw/pulld',
      branch: 'main',
      observedAt,
      payload: {
        total_count: 2,
        workflow_runs: [
          {
            id: 810,
            workflow_id: 10,
            name: 'Check',
            head_branch: 'main',
            head_repository: { full_name: 'harlan-zw/pulld' },
            head_sha: shaA,
            event: 'push',
            status: 'in_progress',
            conclusion: null,
            created_at: '2026-12-12T01:00:00Z',
            updated_at: '2026-12-12T01:01:00Z',
          },
          {
            id: 811,
            workflow_id: 20,
            name: 'Deploy',
            head_branch: 'main',
            head_repository: { full_name: 'harlan-zw/pulld' },
            head_sha: shaA,
            event: 'push',
            status: 'completed',
            conclusion: 'skipped',
            created_at: '2026-12-12T01:00:00Z',
            updated_at: '2026-12-12T01:01:00Z',
          },
        ],
      },
      workflowsPayload: {
        total_count: 2,
        workflows: [
          { id: 10, name: 'Check', path: '.github/workflows/check.yml', state: 'active' },
          { id: 20, name: 'Deploy', path: '.github/workflows/deploy.yml', state: 'active' },
        ],
      },
      allRunsPayload: {
        total_count: 2,
        workflow_runs: [
          {
            id: 810,
            workflow_id: 10,
            name: 'Check',
            head_branch: 'main',
            head_repository: { full_name: 'harlan-zw/pulld' },
            head_sha: shaA,
            event: 'push',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-12T01:00:00Z',
            updated_at: '2026-12-12T01:05:00Z',
          },
          {
            id: 911,
            workflow_id: 20,
            name: 'Deploy',
            head_branch: 'feat/pr',
            head_repository: { full_name: 'harlan-zw/pulld' },
            head_sha: shaB,
            event: 'pull_request',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-12T02:00:00Z',
            updated_at: '2026-12-12T02:05:00Z',
          },
        ],
      },
      perWorkflowRunsPayloads: new Map([
        [20, {
          total_count: 25,
          workflow_runs: [
            {
              id: 811,
              workflow_id: 20,
              name: 'Deploy',
              head_branch: 'main',
              head_repository: { full_name: 'harlan-zw/pulld' },
              head_sha: shaA,
              event: 'push',
              status: 'completed',
              conclusion: 'skipped',
              created_at: '2026-12-12T01:00:00Z',
              updated_at: '2026-12-12T01:01:00Z',
            },
          ],
        }],
      ]),
    })
    expect(dupAndPartial.latestByWorkflow?._tag).toBe('Available')
    if (dupAndPartial.latestByWorkflow?._tag === 'Available') {
      const checkEntry = dupAndPartial.latestByWorkflow.entries.find(e => e.workflowId === 10)
      expect(checkEntry?.latest?.conclusion).toBe('success')
      expect(dupAndPartial.latestByWorkflow.truncated).toBe(true)
    }
  })
})
