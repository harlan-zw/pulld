import { describe, expect, it } from 'vitest'
import { fetchHeadCiAssessment, fetchHeadCiStatus, fetchRequiredContexts, verifyPendingCiBlockedByGitHub } from '../src/action/state.ts'
import { createGitHubRestHelper } from '../src/github.ts'

const repoPath = '/repos/acme/app'
const headSha = 'abc123'

function jsonResponse(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', ...headers } })
}

function helperFor(routes: (url: URL) => Response | undefined) {
  const requested: string[] = []
  const github = createGitHubRestHelper({
    repository: 'acme/app',
    token: 'ghs_test',
    fetch: async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      requested.push(`${url.pathname}${url.search}`)
      return routes(url) ?? jsonResponse({ message: `Unhandled ${url.pathname}` }, 500)
    },
  })
  return { github, requested }
}

function rulesWith(contexts: string[]) {
  return [
    { type: 'deletion' },
    { type: 'required_status_checks', parameters: { required_status_checks: contexts.map(context => ({ context })) } },
  ]
}
const unprotectedBranch = { protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } } }

describe('fetchRequiredContexts', () => {
  it('reads ruleset and classic protection contexts for the base branch', async () => {
    const { github } = helperFor((url) => {
      if (url.pathname === `${repoPath}/rules/branches/main`)
        return jsonResponse(rulesWith(['ci / build', 'ci / test']))
      if (url.pathname === `${repoPath}/branches/main`)
        return jsonResponse({ protection: { enabled: true, required_status_checks: { contexts: ['legacy'], checks: [{ context: 'ci / test' }] } } })
      return undefined
    })
    const read = await fetchRequiredContexts(repoPath, 'main', github)
    expect(read._tag).toBe('Known')
    if (read._tag === 'Known')
      expect([...read.contexts].sort()).toEqual(['ci / build', 'ci / test', 'legacy'])
  })

  it('paginates rulesets', async () => {
    const { github } = helperFor((url) => {
      if (url.pathname === `${repoPath}/rules/branches/main`) {
        return url.searchParams.get('page') === '2'
          ? jsonResponse(rulesWith(['ci / lint']))
          : jsonResponse(rulesWith(['ci / build']), 200, { link: `<https://api.github.com${repoPath}/rules/branches/main?per_page=100&page=2>; rel="next"` })
      }
      if (url.pathname === `${repoPath}/branches/main`)
        return jsonResponse(unprotectedBranch)
      return undefined
    })
    const read = await fetchRequiredContexts(repoPath, 'main', github)
    expect(read._tag).toBe('Known')
    if (read._tag === 'Known')
      expect(read.contexts).toEqual(['ci / build', 'ci / lint'])
  })

  it('preserves required check app/integration IDs and enforces source matching', async () => {
    const { github } = helperFor((url) => {
      if (url.pathname === `${repoPath}/rules/branches/main`) {
        return jsonResponse([
          { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci / build', integration_id: 15368 }] } },
        ])
      }
      if (url.pathname === `${repoPath}/branches/main`)
        return jsonResponse(unprotectedBranch)
      if (url.pathname === `${repoPath}/commits/${headSha}/check-runs`) {
        // Wrong app ID (99999) reports passing for `ci / build` -> must NOT satisfy app 15368.
        return jsonResponse({ total_count: 1, check_runs: [{ name: 'ci / build', status: 'completed', conclusion: 'success', app: { id: 99999 } }] })
      }
      if (url.pathname === `${repoPath}/commits/${headSha}/status`)
        return jsonResponse({ total_count: 0, statuses: [] })
      return undefined
    })
    const requiredRead = await fetchRequiredContexts(repoPath, 'main', github)
    expect(requiredRead).toEqual({
      _tag: 'Known',
      contexts: ['ci / build'],
      checks: [{ context: 'ci / build', appId: 15368 }],
    })
    expect(await fetchHeadCiAssessment(repoPath, headSha, github, requiredRead)).toEqual({
      status: 'pending',
      pendingBlockedByGitHub: true,
    })

    // Matching app ID (15368) satisfies the required check.
    const matching = helperFor((url) => {
      if (url.pathname === `${repoPath}/commits/${headSha}/check-runs`)
        return jsonResponse({ total_count: 1, check_runs: [{ name: 'ci / build', status: 'completed', conclusion: 'success', app: { id: 15368 } }] })
      if (url.pathname === `${repoPath}/commits/${headSha}/status`)
        return jsonResponse({ total_count: 0, statuses: [] })
      return undefined
    })
    expect(await fetchHeadCiAssessment(repoPath, headSha, matching.github, requiredRead)).toEqual({
      status: 'passed',
      pendingBlockedByGitHub: false,
    })
  })

  it('requests statuses_read access when reading commit statuses with a GitHub App', async () => {
    const requestedAccess: string[] = []
    const github = createGitHubRestHelper({
      repository: 'acme/app',
      appAuth: {
        appId: 42,
        invalidate: () => {},
        identity: async () => ({ _tag: 'Ok', value: { id: 42, slug: 'pulld-bot' } }),
        token: async (_repo, access) => {
          requestedAccess.push(access)
          return { _tag: 'Ok', value: { token: `tok_${access}`, expiresAt: new Date(Date.now() + 3600_000).toISOString(), installationId: 1 } }
        },
      },
      fetch: async (input) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
        if (url.pathname === `${repoPath}/commits/${headSha}/check-runs`)
          return jsonResponse({ total_count: 1, check_runs: [{ name: 'ci / build', status: 'completed', conclusion: 'success' }] })
        if (url.pathname === `${repoPath}/commits/${headSha}/status`)
          return jsonResponse({ total_count: 0, statuses: [] })
        return jsonResponse({ message: 'Not Found' }, 404)
      },
    })
    expect(await fetchHeadCiStatus(repoPath, headSha, github, { _tag: 'Known', contexts: ['ci / build'] })).toBe('passed')
    expect(requestedAccess).toContain('statuses_read')
  })

  it('verifies PR mergeable_state and test merge commit before trusting pending CI to block merge', async () => {
    const req = { _tag: 'Known' as const, contexts: ['ci / build'] }
    const mergeSha = 'deadbeef1234567890deadbeef1234567890dead'

    // Clean PR (not blocked by GitHub) -> refuses to defer pending CI.
    const cleanPr = helperFor((url) => {
      if (url.pathname === `${repoPath}/pulls/12`)
        return jsonResponse({ state: 'open', head: { sha: headSha }, mergeable_state: 'clean' })
      return undefined
    })
    expect(await verifyPendingCiBlockedByGitHub(repoPath, 12, headSha, cleanPr.github, req)).toEqual({ blocked: false, failed: false })

    // Blocked PR whose test merge commit already passed required checks -> refuses to defer pending head CI.
    const passingMergeCommit = helperFor((url) => {
      if (url.pathname === `${repoPath}/pulls/12`)
        return jsonResponse({ state: 'open', head: { sha: headSha }, mergeable_state: 'blocked', merge_commit_sha: mergeSha })
      if (url.pathname === `${repoPath}/commits/${mergeSha}/check-runs`)
        return jsonResponse({ total_count: 1, check_runs: [{ name: 'ci / build', status: 'completed', conclusion: 'success' }] })
      if (url.pathname === `${repoPath}/commits/${mergeSha}/status`)
        return jsonResponse({ total_count: 0, statuses: [] })
      return undefined
    })
    expect(await verifyPendingCiBlockedByGitHub(repoPath, 12, headSha, passingMergeCommit.github, req)).toEqual({ blocked: false, failed: false })

    // Blocked PR whose test merge commit is also pending on required checks -> confirmed blocked.
    const pendingMergeCommit = helperFor((url) => {
      if (url.pathname === `${repoPath}/pulls/12`)
        return jsonResponse({ state: 'open', head: { sha: headSha }, mergeable_state: 'blocked', merge_commit_sha: mergeSha })
      if (url.pathname === `${repoPath}/commits/${mergeSha}/check-runs`)
        return jsonResponse({ total_count: 1, check_runs: [{ name: 'ci / build', status: 'in_progress', conclusion: null }] })
      if (url.pathname === `${repoPath}/commits/${mergeSha}/status`)
        return jsonResponse({ total_count: 0, statuses: [] })
      return undefined
    })
    expect(await verifyPendingCiBlockedByGitHub(repoPath, 12, headSha, pendingMergeCommit.github, req)).toEqual({ blocked: true, failed: false })
  })

  it('reads unknown when the ruleset read fails', async () => {
    const { github } = helperFor((url) => {
      if (url.pathname === `${repoPath}/rules/branches/main`)
        return jsonResponse({ message: 'Forbidden' }, 403)
      if (url.pathname === `${repoPath}/branches/main`)
        return jsonResponse(unprotectedBranch)
      return undefined
    })
    expect((await fetchRequiredContexts(repoPath, 'main', github))._tag).toBe('Unknown')
  })

  it('reads unknown when the base branch is not known', async () => {
    const { github, requested } = helperFor(() => undefined)
    expect((await fetchRequiredContexts(repoPath, undefined, github))._tag).toBe('Unknown')
    expect(requested).toEqual([])
  })
})

describe('fetchHeadCiStatus', () => {
  const required = { _tag: 'Known' as const, contexts: ['ci / build'] }
  const run = (name: string, conclusion = 'success') => ({ name, status: 'completed', conclusion })

  it('paginates check runs beyond the first 100', async () => {
    const { github, requested } = helperFor((url) => {
      if (url.pathname === `${repoPath}/commits/${headSha}/check-runs`) {
        const page = url.searchParams.get('page') ?? '1'
        return page === '1'
          ? jsonResponse({ total_count: 101, check_runs: [run('ci / build'), ...Array.from({ length: 99 }, (_, i) => run(`matrix ${i}`))] })
          : jsonResponse({ total_count: 101, check_runs: [run('ci / e2e', 'failure')] })
      }
      if (url.pathname === `${repoPath}/commits/${headSha}/status`)
        return jsonResponse({ statuses: [] })
      return undefined
    })
    expect(await fetchHeadCiStatus(repoPath, headSha, github, required)).toBe('failed')
    expect(requested.filter(path => path.includes('/check-runs'))).toHaveLength(2)
  })

  it('reads pending when the check runs read fails', async () => {
    const { github } = helperFor((url) => {
      if (url.pathname === `${repoPath}/commits/${headSha}/check-runs`)
        return jsonResponse({ message: 'Forbidden' }, 403)
      if (url.pathname === `${repoPath}/commits/${headSha}/status`)
        return jsonResponse({ statuses: [{ context: 'ci / build', state: 'success' }] })
      return undefined
    })
    expect(await fetchHeadCiStatus(repoPath, headSha, github, required)).toBe('pending')
  })

  it('reads pending when the head has no runs', async () => {
    const { github } = helperFor((url) => {
      if (url.pathname === `${repoPath}/commits/${headSha}/check-runs`)
        return jsonResponse({ total_count: 0, check_runs: [] })
      if (url.pathname === `${repoPath}/commits/${headSha}/status`)
        return jsonResponse({ statuses: [] })
      return undefined
    })
    expect(await fetchHeadCiStatus(repoPath, headSha, github, { _tag: 'Known', contexts: [] })).toBe('pending')
  })

  it('preserves known commit status failures across partial or paginated status pages', async () => {
    const { github, requested } = helperFor((url) => {
      if (url.pathname === `${repoPath}/commits/${headSha}/check-runs`)
        return jsonResponse({ total_count: 1, check_runs: [run('ci / build')] })
      if (url.pathname === `${repoPath}/commits/${headSha}/status`) {
        const page = url.searchParams.get('page') ?? '1'
        return page === '1'
          ? jsonResponse({ total_count: 101, statuses: [{ context: 'legacy / lint', state: 'failure' }] })
          : jsonResponse({ message: 'Forbidden' }, 403)
      }
      return undefined
    })
    const assessment = await fetchHeadCiAssessment(repoPath, headSha, github, required)
    expect(assessment).toEqual({ status: 'failed', pendingBlockedByGitHub: false })
    expect(requested.filter(path => path.includes('/status'))).toHaveLength(2)
  })

  it('only marks pending CI blocked by GitHub when every unresolved check is required and reads completed', async () => {
    // Required check pending, no unresolved non-required checks -> GitHub holds merge.
    const requiredPending = helperFor((url) => {
      if (url.pathname === `${repoPath}/commits/${headSha}/check-runs`)
        return jsonResponse({ total_count: 1, check_runs: [{ name: 'ci / build', status: 'in_progress', conclusion: null }] })
      if (url.pathname === `${repoPath}/commits/${headSha}/status`)
        return jsonResponse({ total_count: 0, statuses: [] })
      return undefined
    })
    expect(await fetchHeadCiAssessment(repoPath, headSha, requiredPending.github, required)).toEqual({
      status: 'pending',
      pendingBlockedByGitHub: true,
    })

    // Required check passed, non-required check still running -> GitHub would merge early.
    const nonRequiredPending = helperFor((url) => {
      if (url.pathname === `${repoPath}/commits/${headSha}/check-runs`)
        return jsonResponse({ total_count: 2, check_runs: [run('ci / build'), { name: 'ci / e2e', status: 'in_progress', conclusion: null }] })
      if (url.pathname === `${repoPath}/commits/${headSha}/status`)
        return jsonResponse({ total_count: 0, statuses: [] })
      return undefined
    })
    expect(await fetchHeadCiAssessment(repoPath, headSha, nonRequiredPending.github, required)).toEqual({
      status: 'pending',
      pendingBlockedByGitHub: false,
    })

    // Required check pending AND non-required check pending -> GitHub does not block on the non-required check.
    const mixedPending = helperFor((url) => {
      if (url.pathname === `${repoPath}/commits/${headSha}/check-runs`)
        return jsonResponse({ total_count: 2, check_runs: [{ name: 'ci / build', status: 'in_progress', conclusion: null }, { name: 'ci / e2e', status: 'in_progress', conclusion: null }] })
      if (url.pathname === `${repoPath}/commits/${headSha}/status`)
        return jsonResponse({ total_count: 0, statuses: [] })
      return undefined
    })
    expect(await fetchHeadCiAssessment(repoPath, headSha, mixedPending.github, required)).toEqual({
      status: 'pending',
      pendingBlockedByGitHub: false,
    })
  })
})
