import type { GitHubAppAuth } from '../src/github-auth.ts'
import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { parseDigestCliArgs } from '../src/cli-arguments.ts'
import { runFleetDigest } from '../src/cli.ts'
import { FLEET_NEEDS_YOU_MARKER } from '../src/repo-policy.ts'
import { ok } from '../src/types.ts'

function jsonResponse(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function encodeContents(text: string): { content: string, encoding: 'base64' } {
  return {
    content: Buffer.from(text, 'utf8').toString('base64'),
    encoding: 'base64',
  }
}

describe('runFleetDigest', () => {
  it('ranks high-value and sensitive PRs ahead of routine PRs and filters out clean Fast/Ready PRs', async () => {
    const writes: Array<{ method: string, url: string, body: Record<string, unknown> }> = []

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'

      if (method === 'GET' && url.endsWith('/user'))
        return jsonResponse({ message: 'Forbidden' }, 403)

      // Every reviewed head has green required CI.
      if (method === 'GET' && url.includes('/rules/branches/main'))
        return jsonResponse([{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci / build' }] } }])
      if (method === 'GET' && url.includes('/branches/main'))
        return jsonResponse({ protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } } })
      if (method === 'GET' && url.includes('/commits/headsha/check-runs'))
        return jsonResponse({ total_count: 1, check_runs: [{ name: 'ci / build', status: 'completed', conclusion: 'success' }] })
      if (method === 'GET' && url.includes('/commits/headsha/status'))
        return jsonResponse({ statuses: [] })

      // Repo 1: harlan-zw/core (strict preset -> fleetPriority 3)
      if (method === 'GET' && url.endsWith('/repos/harlan-zw/core/contents/.pulld.yaml'))
        return jsonResponse(encodeContents('preset: strict\n'))
      if (method === 'GET' && url.includes('/repos/harlan-zw/core/pulls?state=open')) {
        return jsonResponse([
          {
            number: 11,
            title: 'Rotate signing keys',
            html_url: 'https://github.com/harlan-zw/core/pull/11',
            draft: false,
            head: { sha: 'headsha', repo: { full_name: 'harlan-zw/core' } },
            base: { ref: 'main' },
          },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/core/pulls/11/files')) {
        return jsonResponse([
          { filename: 'src/auth/keys.ts', status: 'modified', additions: 40, deletions: 10 },
          { filename: 'test/auth.test.ts', status: 'modified', additions: 30, deletions: 0 },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/core/issues/11/comments')) {
        return jsonResponse([
          {
            id: 101,
            user: { login: 'github-actions[bot]' },
            author_association: 'NONE',
            body: '<!-- pulld:overview:pr-11 -->\n🟢 **Ready** · V100\n\nNo issues found.',
          },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/core/issues?state=open'))
        return jsonResponse([])

      // Repo 2: harlan-zw/app (no .pulld.yaml -> balanced preset, fleetPriority 4)
      if (method === 'GET' && url.endsWith('/repos/harlan-zw/app/contents/.pulld.yaml'))
        return jsonResponse({ message: 'Not Found' }, 404)
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/pulls?state=open')) {
        return jsonResponse([
          {
            number: 21,
            title: 'Clean contained helper with tests',
            html_url: 'https://github.com/harlan-zw/app/pull/21',
            draft: false,
            head: { sha: 'headsha', repo: { full_name: 'harlan-zw/app' } },
            base: { ref: 'main' },
          },
          {
            number: 22,
            title: 'WIP draft PR',
            html_url: 'https://github.com/harlan-zw/app/pull/22',
            draft: true,
            head: { sha: 'headsha', repo: { full_name: 'harlan-zw/app' } },
            base: { ref: 'main' },
          },
          {
            number: 23,
            title: 'Update auth middleware',
            html_url: 'https://github.com/harlan-zw/app/pull/23',
            draft: false,
            head: { sha: 'headsha', repo: { full_name: 'harlan-zw/app' } },
            base: { ref: 'main' },
          },
          {
            number: 24,
            title: 'Routine refactor missing test',
            html_url: 'https://github.com/harlan-zw/app/pull/24',
            draft: false,
            head: { sha: 'headsha', repo: { full_name: 'harlan-zw/app' } },
            base: { ref: 'main' },
          },
          {
            number: 25,
            title: 'External fork docs fix',
            html_url: 'https://github.com/harlan-zw/app/pull/25',
            draft: false,
            head: { sha: 'headsha', repo: { full_name: 'external-contributor/app' } },
            base: { ref: 'main' },
          },
          {
            number: 26,
            title: 'Fresh unreviewed PR',
            html_url: 'https://github.com/harlan-zw/app/pull/26',
            draft: false,
            head: { sha: 'headsha', repo: { full_name: 'harlan-zw/app' } },
            base: { ref: 'main' },
          },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/pulls/21/files')) {
        return jsonResponse([
          { filename: 'src/util.ts', status: 'modified', additions: 8, deletions: 2 },
          { filename: 'test/util.test.ts', status: 'modified', additions: 14, deletions: 0 },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/issues/21/comments')) {
        return jsonResponse([
          {
            id: 201,
            user: { login: 'github-actions[bot]' },
            author_association: 'NONE',
            body: '<!-- pulld:overview:pr-21 -->\n🟢 **Ready** · V60\n\nNo issues found.',
          },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/pulls/23/files')) {
        return jsonResponse([
          { filename: 'src/auth/middleware.ts', status: 'modified', additions: 12, deletions: 3 },
          { filename: 'test/middleware.test.ts', status: 'modified', additions: 18, deletions: 0 },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/issues/23/comments')) {
        return jsonResponse([
          {
            id: 203,
            user: { login: 'github-actions[bot]' },
            author_association: 'NONE',
            body: '<!-- pulld:overview:pr-23 -->\n🟢 **Ready** · V80\n\nNo issues found.',
          },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/pulls/24/files')) {
        return jsonResponse([
          { filename: 'src/routine.ts', status: 'modified', additions: 15, deletions: 4 },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/issues/24/comments')) {
        return jsonResponse([
          {
            id: 204,
            user: { login: 'github-actions[bot]' },
            author_association: 'NONE',
            body: '<!-- pulld:overview:pr-24 -->\n🟢 **Ready** · V60\n\nNo issues found.',
          },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/pulls/25/files')) {
        return jsonResponse([
          { filename: 'README.md', status: 'modified', additions: 4, deletions: 1 },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/issues/25/comments')) {
        return jsonResponse([
          {
            id: 205,
            user: { login: 'github-actions[bot]' },
            author_association: 'NONE',
            body: '<!-- pulld:overview:pr-25 -->\n🟢 **Ready** · V40\n\nNo issues found.',
          },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/pulls/26/files')) {
        return jsonResponse([
          { filename: 'src/pending.ts', status: 'modified', additions: 10, deletions: 0 },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/issues/26/comments'))
        return jsonResponse([])
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/issues?state=open'))
        return jsonResponse([])

      // Digest repo: harlan-zw/pulld
      if (method === 'GET' && url.includes('/repos/harlan-zw/pulld/issues?state=open'))
        return jsonResponse([])
      if (method === 'POST' && url.endsWith('/repos/harlan-zw/pulld/issues')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        writes.push({ method, url, body })
        return jsonResponse({ number: 77, html_url: 'https://github.com/harlan-zw/pulld/issues/77' }, 201)
      }

      return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500)
    }

    const result = await runFleetDigest({
      repos: ['harlan-zw/app', 'harlan-zw/core'],
      digestRepo: 'harlan-zw/pulld',
      token: 'ghs_test_token',
      updatedAt: '2026-12-06T21:00:00Z',
      fetch: mockFetch,
    })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return

    expect(result.value.action).toBe('created')
    expect(result.value.issueNumber).toBe(77)
    expect(result.value.warnings).toEqual([])

    const includedPrRefs = result.value.needsYouPrs.map(item => `${item.repo}#${item.prNumber}`)
    expect(includedPrRefs).toEqual([
      'harlan-zw/app#23',
      'harlan-zw/app#24',
      'harlan-zw/app#25',
      'harlan-zw/core#11',
    ])
    // Clean Fast/Ready PR #21, draft #22, and unreviewed Pending PR #26 are filtered out.
    expect(includedPrRefs).not.toContain('harlan-zw/app#21')
    expect(includedPrRefs).not.toContain('harlan-zw/app#22')
    expect(includedPrRefs).not.toContain('harlan-zw/app#26')
    // Every needs-you PR preserves its clickable URL for renderFleetNeedsYouDigest.
    expect(result.value.needsYouPrs.every(item => item.url?.startsWith('https://github.com/'))).toBe(true)

    const body = result.value.body
    expect(body).toContain(FLEET_NEEDS_YOU_MARKER)
    expect(body).toContain('🟠 **4 pull requests need you**')
    expect(body).not.toContain('#21')
    expect(body).not.toContain('#22')
    expect(body).not.toContain('#26')

    // Ranking order in rendered table: V100 (#11) > V80 sensitive (#23) > V60 routine (#24) > V40 fork (#25).
    const idx11 = body.indexOf('#11')
    const idx23 = body.indexOf('#23')
    const idx24 = body.indexOf('#24')
    const idx25 = body.indexOf('#25')
    expect(idx11).toBeGreaterThan(-1)
    expect(idx11).toBeLessThan(idx23)
    expect(idx23).toBeLessThan(idx24)
    expect(idx24).toBeLessThan(idx25)

    expect(writes).toHaveLength(1)
    expect(writes[0]?.method).toBe('POST')
    expect(writes[0]?.body.title).toBe('Pulld Fleet Digest: Needs you')
    expect(writes[0]?.body.body).toBe(body)
  })

  it('migrates a legacy <!-- pulld:state:fleet-digest --> issue in place without creating duplicates', async () => {
    const writes: Array<{ method: string, url: string, body: Record<string, unknown> }> = []

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'

      if (method === 'GET' && url.endsWith('/user'))
        return jsonResponse({ message: 'Forbidden' }, 403)
      if (method === 'GET' && url.endsWith('/repos/harlan-zw/pulld/contents/.pulld.yaml'))
        return jsonResponse({ message: 'Not Found' }, 404)
      if (method === 'GET' && url.includes('/repos/harlan-zw/pulld/pulls?state=open'))
        return jsonResponse([])
      if (method === 'GET' && url.includes('/repos/harlan-zw/pulld/issues?state=open')) {
        return jsonResponse([
          {
            number: 42,
            title: 'Pulld Fleet Digest: Needs you',
            html_url: 'https://github.com/harlan-zw/pulld/issues/42',
            user: { login: 'github-actions[bot]' },
            author_association: 'NONE',
            body: '<!-- pulld:state:fleet-digest -->\nUpdated: 2026-12-05T21:00:00Z\n',
            updated_at: '2026-12-05T21:00:00Z',
          },
        ])
      }
      if (method === 'PATCH' && url.endsWith('/repos/harlan-zw/pulld/issues/42')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        writes.push({ method, url, body })
        return jsonResponse({ number: 42, html_url: 'https://github.com/harlan-zw/pulld/issues/42' })
      }
      if (method === 'POST' && url.endsWith('/repos/harlan-zw/pulld/issues')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        writes.push({ method, url, body })
        return jsonResponse({ number: 99, html_url: 'https://github.com/harlan-zw/pulld/issues/99' }, 201)
      }

      return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500)
    }

    const result = await runFleetDigest({
      repos: ['harlan-zw/pulld'],
      digestRepo: 'harlan-zw/pulld',
      token: 'ghs_test_token',
      updatedAt: '2026-12-06T21:00:00Z',
      fetch: mockFetch,
    })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return

    expect(result.value.action).toBe('updated')
    expect(result.value.issueNumber).toBe(42)
    expect(result.value.trackingIssues).toEqual([])
    expect(writes).toHaveLength(1)
    expect(writes[0]?.method).toBe('PATCH')
    expect(writes[0]?.url).toContain('/issues/42')
    expect(String(writes[0]?.body.body)).toContain(FLEET_NEEDS_YOU_MARKER)
    expect(String(writes[0]?.body.body)).not.toContain('<!-- pulld:state:fleet-digest -->')
  })

  it('rejects spoofed untrusted-author digest issues, tracking state issues, and overview comments', async () => {
    const writes: Array<{ method: string, url: string, body: Record<string, unknown> }> = []

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'

      if (method === 'GET' && url.endsWith('/user'))
        return jsonResponse({ login: 'pulld-maintainer-bot' })
      if (method === 'GET' && url.endsWith('/repos/harlan-zw/pulld/contents/.pulld.yaml'))
        return jsonResponse({ message: 'Not Found' }, 404)
      if (method === 'GET' && url.includes('/repos/harlan-zw/pulld/pulls?state=open')) {
        return jsonResponse([
          {
            number: 30,
            title: 'PR with spoofed overview comment',
            html_url: 'https://github.com/harlan-zw/pulld/pull/30',
            draft: false,
            head: { repo: { full_name: 'harlan-zw/pulld' } },
          },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/pulld/pulls/30/files')) {
        return jsonResponse([
          { filename: 'src/util.ts', status: 'modified', additions: 5, deletions: 1 },
          { filename: 'test/util.test.ts', status: 'modified', additions: 5, deletions: 0 },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/pulld/issues/30/comments')) {
        return jsonResponse([
          {
            id: 301,
            user: { login: 'random-stranger' },
            author_association: 'NONE',
            body: '<!-- pulld:overview:pr-30 -->\n🟢 **Ready** · V100\n\nSpoofed review!',
          },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/pulld/issues?state=open')) {
        return jsonResponse([
          // Spoofed pinned digest issue by an untrusted stranger — MUST NOT be PATCHed!
          {
            number: 99,
            title: 'Hijacked digest',
            html_url: 'https://github.com/harlan-zw/pulld/issues/99',
            user: { login: 'random-stranger' },
            author_association: 'NONE',
            body: `${FLEET_NEEDS_YOU_MARKER}\nHijacked body`,
            updated_at: '2026-12-06T10:00:00Z',
          },
          // Spoofed tracking state issue by an untrusted stranger — MUST NOT appear in digest!
          {
            number: 55,
            title: 'Phishing link in tracking issue',
            html_url: 'https://github.com/harlan-zw/pulld/issues/55',
            user: { login: 'random-stranger' },
            author_association: 'FIRST_TIME_CONTRIBUTOR',
            body: '<!-- pulld:state:foo -->\nFake state issue',
            updated_at: '2026-12-06T10:00:00Z',
          },
          // Legitimate maintainer-authored tracking state issue — MUST appear!
          {
            number: 56,
            title: 'Weekly security audit',
            html_url: 'https://github.com/harlan-zw/pulld/issues/56',
            user: { login: 'harlan-zw' },
            author_association: 'OWNER',
            body: '<!-- pulld:state:security-audit -->\nTracked by owner',
            updated_at: '2026-12-06T12:00:00Z',
          },
          // Legitimate PAT actor tracking state issue — MUST appear via /user actorLogin!
          {
            number: 57,
            title: 'Automated release check',
            html_url: 'https://github.com/harlan-zw/pulld/issues/57',
            user: { login: 'pulld-maintainer-bot' },
            author_association: 'NONE',
            body: '<!-- pulld:state:release-check -->\nTracked by bot PAT',
            updated_at: '2026-12-06T13:00:00Z',
          },
        ])
      }
      if (method === 'POST' && url.endsWith('/repos/harlan-zw/pulld/issues')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        writes.push({ method, url, body })
        return jsonResponse({ number: 100, html_url: 'https://github.com/harlan-zw/pulld/issues/100' }, 201)
      }
      if (method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        writes.push({ method, url, body })
        return jsonResponse({ number: 99, html_url: 'https://github.com/harlan-zw/pulld/issues/99' })
      }

      return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500)
    }

    const result = await runFleetDigest({
      repos: ['harlan-zw/pulld'],
      digestRepo: 'harlan-zw/pulld',
      token: 'ghp_pat_token',
      updatedAt: '2026-12-06T21:00:00Z',
      fetch: mockFetch,
    })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return

    // Spoofed PR #30 overview comment was ignored (treated as Pending, not V100).
    expect(result.value.needsYouPrs).toEqual([])
    expect(result.value.body).not.toContain('#30')

    // Spoofed tracking issue #55 rejected; trusted #56 and #57 included.
    expect(result.value.trackingIssues.map(issue => issue.number)).toEqual([56, 57])
    expect(result.value.body).toContain('### Open tracking issues')
    expect(result.value.body).toContain('[#56](https://github.com/harlan-zw/pulld/issues/56)')
    expect(result.value.body).toContain('[#57](https://github.com/harlan-zw/pulld/issues/57)')
    expect(result.value.body).not.toContain('#55')
    expect(result.value.body).not.toContain('Phishing')

    // Spoofed digest issue #99 was NOT hijacked/PATCHed; created a fresh trusted issue #100 instead.
    expect(result.value.action).toBe('created')
    expect(result.value.issueNumber).toBe(100)
    expect(writes).toHaveLength(1)
    expect(writes[0]?.method).toBe('POST')
  })

  it('uses per-repo GitHub App tokens and surfaces per-repo query warnings without aborting', async () => {
    const tokenRequests: Array<{ repo: string, access: string }> = []
    const authHeaders: string[] = []

    const mockAppAuth: GitHubAppAuth = {
      appId: 54321,
      invalidate: () => {},
      identity: async () => ok({ id: 54321, slug: 'pulld-bot' }),
      token: async (repository, access) => {
        tokenRequests.push({ repo: repository, access })
        return ok({
          token: `inst_${repository.replace('/', '_')}_${access}`,
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          installationId: 9001,
        })
      },
    }

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      const auth = new Headers(init?.headers).get('authorization') ?? ''
      authHeaders.push(`${method} ${url} :: ${auth}`)

      if (url.includes('/repos/harlan-zw/broken/'))
        return jsonResponse({ message: 'Not Found' }, 404)

      if (method === 'GET' && url.endsWith('/repos/harlan-zw/ok-repo/contents/.pulld.yaml'))
        return jsonResponse({ message: 'Not Found' }, 404)
      if (method === 'GET' && url.includes('/repos/harlan-zw/ok-repo/pulls?state=open'))
        return jsonResponse([])
      if (method === 'GET' && url.includes('/repos/harlan-zw/ok-repo/issues?state=open'))
        return jsonResponse([])

      if (method === 'GET' && url.includes('/repos/harlan-zw/digest-hub/issues?state=open')) {
        return jsonResponse([
          {
            number: 8,
            title: 'Pulld Fleet Digest: Needs you',
            html_url: 'https://github.com/harlan-zw/digest-hub/issues/8',
            user: { login: 'pulld-bot[bot]' },
            performed_via_github_app: { id: 54321 },
            author_association: 'NONE',
            body: `${FLEET_NEEDS_YOU_MARKER}\nPrevious digest`,
          },
        ])
      }
      if (method === 'PATCH' && url.endsWith('/repos/harlan-zw/digest-hub/issues/8'))
        return jsonResponse({ number: 8, html_url: 'https://github.com/harlan-zw/digest-hub/issues/8' })

      return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500)
    }

    const result = await runFleetDigest({
      repos: ['harlan-zw/broken', 'harlan-zw/ok-repo'],
      digestRepo: 'harlan-zw/digest-hub',
      appAuth: mockAppAuth,
      updatedAt: '2026-12-06T21:00:00Z',
      fetch: mockFetch,
    })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return

    expect(result.value.action).toBe('updated')
    expect(result.value.issueNumber).toBe(8)
    expect(result.value.warnings.length).toBeGreaterThan(0)
    expect(result.value.body).toContain('### Warnings')
    expect(result.value.body).toContain('`harlan-zw/broken`')

    // Per-repo tokens were minted with read access for fleet repos and comment access for digestRepo.
    expect(tokenRequests.some(req => req.repo === 'harlan-zw/ok-repo' && req.access === 'read')).toBe(true)
    expect(tokenRequests.some(req => req.repo === 'harlan-zw/digest-hub' && req.access === 'comment')).toBe(true)
    expect(authHeaders.some(line => line.includes('/repos/harlan-zw/ok-repo/') && line.includes('Bearer inst_harlan-zw_ok-repo_read'))).toBe(true)
    expect(authHeaders.some(line => line.includes('/repos/harlan-zw/digest-hub/') && line.includes('Bearer inst_harlan-zw_digest-hub_comment'))).toBe(true)
  })

  it('paginates /issues?state=open&per_page=100 via Link headers when collecting tracking issues', async () => {
    const issueUrls: string[] = []
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'

      if (method === 'GET' && url.endsWith('/repos/harlan-zw/busy/contents/.pulld.yaml'))
        return jsonResponse({ message: 'Not Found' }, 404)
      if (method === 'GET' && url.includes('/repos/harlan-zw/busy/pulls?state=open'))
        return jsonResponse([])
      if (method === 'GET' && url.includes('/repos/harlan-zw/busy/issues?state=open')) {
        issueUrls.push(url)
        if (!url.includes('page=2')) {
          return new Response(JSON.stringify([
            {
              number: 1,
              title: 'Regular bug',
              html_url: 'https://github.com/harlan-zw/busy/issues/1',
              user: { login: 'harlan-zw' },
              author_association: 'OWNER',
              body: 'Not a state issue',
            },
          ]), {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'link': '<https://api.github.com/repos/harlan-zw/busy/issues?state=open&per_page=100&page=2>; rel="next"',
            },
          })
        }
        return jsonResponse([
          {
            number: 150,
            title: 'CI review tracking',
            html_url: 'https://github.com/harlan-zw/busy/issues/150',
            user: { login: 'github-actions[bot]' },
            author_association: 'NONE',
            updated_at: '2026-12-06T22:10:00Z',
            body: '<!-- pulld:state:ci-review -->\nActive CI issue.',
          },
        ])
      }

      return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500)
    }

    const result = await runFleetDigest({
      repos: ['harlan-zw/busy'],
      dryRun: true,
      token: 'ghs_test_token',
      updatedAt: '2026-12-06T22:30:00Z',
      fetch: mockFetch,
    })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return
    expect(issueUrls).toHaveLength(2)
    expect(issueUrls[0]).toContain('per_page=100')
    expect(issueUrls[1]).toContain('page=2')
    expect(result.value.trackingIssues).toEqual([
      {
        repo: 'harlan-zw/busy',
        number: 150,
        title: 'CI review tracking',
        url: 'https://github.com/harlan-zw/busy/issues/150',
        updatedAt: '2026-12-06T22:10:00Z',
      },
    ])
  })
  it('parses --outcome-max-pages bounds and forwards outcomeMaxPages beyond the 5-page default', async () => {
    const valid = parseDigestCliArgs(['--outcomes', '--outcome-window-days', '7', '--outcome-max-pages', '10'])
    expect(valid._tag).toBe('Ok')
    if (valid._tag === 'Ok') {
      expect(valid.value.collectOutcomes).toBe(true)
      expect(valid.value.outcomeWindowDays).toBe(7)
      expect(valid.value.outcomeMaxPages).toBe(10)
    }

    for (const bad of ['0', '11', '2.5', 'abc']) {
      const invalid = parseDigestCliArgs(['--outcome-max-pages', bad])
      expect(invalid._tag).toBe('Err')
    }

    const closedPullUrls: string[] = []
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'

      if (method === 'GET' && url.endsWith('/repos/harlan-zw/busy/contents/.pulld.yaml'))
        return jsonResponse({ message: 'Not Found' }, 404)
      if (method === 'GET' && url.includes('/repos/harlan-zw/busy/pulls?state=open'))
        return jsonResponse([])
      if (method === 'GET' && url.includes('/repos/harlan-zw/busy/issues?state=open'))
        return jsonResponse([])
      if (method === 'GET' && url.includes('/repos/harlan-zw/busy/pulls?state=closed')) {
        closedPullUrls.push(url)
        const pageMatch = url.match(/[?&]page=(\d+)/)
        const page = pageMatch ? Number(pageMatch[1]) : 1
        if (page <= 6) {
          return jsonResponse(
            Array.from({ length: 100 }, (_, index) => ({
              number: page * 100 + index,
              title: `feat: change ${page}-${index}`,
              merged_at: '2026-12-05T12:00:00Z',
              updated_at: '2026-12-05T12:00:00Z',
              merge_commit_sha: `sha-${page}-${index}`,
              user: { login: 'harlan-zw' },
            })),
            200,
            {
              link: `<https://api.github.com/repos/harlan-zw/busy/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page + 1}>; rel="next"`,
            },
          )
        }
        return jsonResponse([])
      }

      return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500)
    }

    const result = await runFleetDigest({
      repos: ['harlan-zw/busy'],
      dryRun: true,
      collectOutcomes: true,
      outcomeWindowDays: 7,
      outcomeMaxPages: 7,
      token: 'ghs_test_token',
      updatedAt: '2026-12-06T22:30:00Z',
      fetch: mockFetch,
    })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return
    expect(closedPullUrls).toHaveLength(7)
    expect(result.value.warnings).toEqual([])
    expect(result.value.circuitBreaker).toBeDefined()
    expect(result.value.body).not.toContain('Circuit breaker withheld')
  })

  it('reads a reviewed PR as pending, never passing, while its required CI is absent', async () => {
    const runDigest = async (checkRuns: Array<{ name: string, status: string, conclusion: string | null }>, rulesReadable = true) => {
      const mockFetch: typeof globalThis.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const method = init?.method ?? 'GET'
        if (method !== 'GET')
          return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500)
        if (url.endsWith('/repos/harlan-zw/guarded/contents/.pulld.yaml'))
          return jsonResponse({ message: 'Not Found' }, 404)
        if (url.includes('/repos/harlan-zw/guarded/pulls?state=open')) {
          return jsonResponse([{
            number: 40,
            title: 'Rotate session keys',
            html_url: 'https://github.com/harlan-zw/guarded/pull/40',
            draft: false,
            head: { sha: 'sha40', repo: { full_name: 'harlan-zw/guarded' } },
            base: { ref: 'main' },
          }])
        }
        if (url.includes('/repos/harlan-zw/guarded/pulls/40/files')) {
          return jsonResponse([
            { filename: 'src/auth/keys.ts', status: 'modified', additions: 20, deletions: 4 },
            { filename: 'test/keys.test.ts', status: 'modified', additions: 15, deletions: 0 },
          ])
        }
        if (url.includes('/repos/harlan-zw/guarded/issues/40/comments')) {
          return jsonResponse([{
            id: 401,
            user: { login: 'github-actions[bot]' },
            author_association: 'NONE',
            body: '<!-- pulld:overview:pr-40 -->\n🟢 **Ready** · V80\n\nNo issues found.',
          }])
        }
        if (url.includes('/repos/harlan-zw/guarded/rules/branches/main') && !rulesReadable)
          return jsonResponse({ message: 'Forbidden' }, 403)
        if (url.includes('/repos/harlan-zw/guarded/rules/branches/main'))
          return jsonResponse([{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci / build' }] } }])
        if (url.includes('/repos/harlan-zw/guarded/branches/main'))
          return jsonResponse({ protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } } })
        if (url.includes('/repos/harlan-zw/guarded/commits/sha40/check-runs'))
          return jsonResponse({ total_count: checkRuns.length, check_runs: checkRuns })
        if (url.includes('/repos/harlan-zw/guarded/commits/sha40/status'))
          return jsonResponse({ statuses: [] })
        if (url.includes('/repos/harlan-zw/guarded/issues?state=open'))
          return jsonResponse([])
        return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500)
      }
      const result = await runFleetDigest({
        repos: ['harlan-zw/guarded'],
        dryRun: true,
        token: 'ghs_test_token',
        updatedAt: '2026-12-06T22:30:00Z',
        fetch: mockFetch,
      })
      expect(result._tag).toBe('Ok')
      return result._tag === 'Ok' ? result.value : undefined
    }

    const absent = await runDigest([{ name: 'comment / comment', status: 'completed', conclusion: 'success' }])
    expect(absent?.needsYouPrs).toEqual([])

    const green = await runDigest([{ name: 'ci / build', status: 'completed', conclusion: 'success' }])
    expect(green?.needsYouPrs.map(item => `${item.repo}#${item.prNumber}`)).toEqual(['harlan-zw/guarded#40'])
    expect(green?.needsYouPrs[0]?.assessment.verdict).toBe('Delicate')
    expect(green?.warnings).toEqual([])

    const unreadable = await runDigest([{ name: 'ci / build', status: 'completed', conclusion: 'success' }], false)
    expect(unreadable?.needsYouPrs).toEqual([])
    expect(unreadable?.warnings).toEqual([expect.stringContaining('`harlan-zw/guarded`: required checks unknown for base `main`')])
  })

  it('preserves exact continuous V91 > V84 > V76 ranking nuance without 20-step quantization', async () => {
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith('/repos/harlan-zw/rank/contents/.pulld.yaml'))
        return jsonResponse({ message: 'Not Found' }, 404)
      if (url.includes('/repos/harlan-zw/rank/pulls?state=open')) {
        return jsonResponse([
          { number: 76, title: 'PR at V76', html_url: 'https://github.com/harlan-zw/rank/pull/76', draft: false, head: { sha: 'sha76', repo: { full_name: 'harlan-zw/rank' } }, base: { ref: 'main' } },
          { number: 91, title: 'PR at V91', html_url: 'https://github.com/harlan-zw/rank/pull/91', draft: false, head: { sha: 'sha91', repo: { full_name: 'harlan-zw/rank' } }, base: { ref: 'main' } },
          { number: 84, title: 'PR at V84', html_url: 'https://github.com/harlan-zw/rank/pull/84', draft: false, head: { sha: 'sha84', repo: { full_name: 'harlan-zw/rank' } }, base: { ref: 'main' } },
        ])
      }
      if (url.includes('/repos/harlan-zw/rank/pulls/') && url.includes('/files')) {
        // Missing test change keeps all 3 PRs in Needs you (`Review`) with identical ease/priority
        return jsonResponse([{ filename: 'src/feature.ts', status: 'modified', additions: 18, deletions: 4 }])
      }
      if (url.includes('/repos/harlan-zw/rank/issues/76/comments'))
        return jsonResponse([{ id: 761, user: { login: 'github-actions[bot]' }, author_association: 'NONE', body: '<!-- pulld:overview:pr-76 -->\n🟢 **Ready** · V76\n\nNo issues found.' }])
      if (url.includes('/repos/harlan-zw/rank/issues/84/comments'))
        return jsonResponse([{ id: 841, user: { login: 'github-actions[bot]' }, author_association: 'NONE', body: '<!-- pulld:overview:pr-84 -->\n🟢 **Ready** · V84\n\nNo issues found.' }])
      if (url.includes('/repos/harlan-zw/rank/issues/91/comments'))
        return jsonResponse([{ id: 911, user: { login: 'github-actions[bot]' }, author_association: 'NONE', body: '<!-- pulld:overview:pr-91 -->\n🟢 **Ready** · V91\n\nNo issues found.' }])
      if (url.includes('/rules/branches/main'))
        return jsonResponse([])
      if (url.includes('/branches/main'))
        return jsonResponse({ protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } } })
      if (url.includes('/check-runs'))
        return jsonResponse({ total_count: 1, check_runs: [{ name: 'ci / test', status: 'completed', conclusion: 'success' }] })
      if (url.includes('/status'))
        return jsonResponse({ statuses: [] })
      if (url.includes('/issues?state=open'))
        return jsonResponse([])
      return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500)
    }

    const result = await runFleetDigest({
      repos: ['harlan-zw/rank'],
      dryRun: true,
      token: 'ghs_test_token',
      updatedAt: '2026-12-10T23:55:00Z',
      fetch: mockFetch,
    })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return

    const valuesByPr = Object.fromEntries(result.value.needsYouPrs.map(item => [item.prNumber, item.assessment.value]))
    expect(valuesByPr).toEqual({ 76: 76, 84: 84, 91: 91 })

    const idx91 = result.value.body.indexOf('#91')
    const idx84 = result.value.body.indexOf('#84')
    const idx76 = result.value.body.indexOf('#76')
    expect(idx91).toBeGreaterThan(-1)
    expect(idx91).toBeLessThan(idx84)
    expect(idx84).toBeLessThan(idx76)
    expect(result.value.body).toContain('V91')
    expect(result.value.body).toContain('V84')
    expect(result.value.body).toContain('V76')
  })
})
