import type { PulldToolExecRequest } from '../src/tools.ts'
import { describe, expect, it } from 'vitest'
import {
  collectCiReview,
  collectDependencyUpdates,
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
