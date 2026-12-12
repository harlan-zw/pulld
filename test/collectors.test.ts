import type { PulldToolExecRequest } from '../src/tools.ts'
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
    const bwrapCall = bwrapCalls.find(c => c.command === 'bwrap')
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
        requestedUrls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
        const headers = new Headers(init?.headers)
        authHeaders.push(headers.get('authorization') ?? '')
        return new Response(JSON.stringify({
          total_count: 99,
          workflow_runs: [
            {
              id: 555,
              name: 'Deploy to Cloudflare',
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
      }) as unknown as typeof globalThis.fetch,
    })

    expect(requestedUrls).toEqual([
      'https://api.github.com/repos/harlan-zw/gscdump.com/actions/runs?branch=main&per_page=20',
    ])
    expect(authHeaders).toEqual(['Bearer ghs_test_actions_read_token'])
    expect(okSnapshot.workflowRuns).toMatchObject({
      _tag: 'Available',
      truncated: false,
      entries: [{ id: 555, name: 'Deploy to Cloudflare' }],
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
})
