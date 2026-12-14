import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { parseDigestCliArgs } from '../src/cli-arguments.ts'
import { matchCodeownersForPath, matchCodeownersForPaths, parseCodeowners } from '../src/codeowners.ts'
import { runFleetDigest } from '../src/fleet.ts'
import { applyOrgPulldPolicy } from '../src/org-policy.ts'
import { parseRepoPulldConfigYaml } from '../src/repo-policy.ts'

describe('codeowners parsing and matching', () => {
  it('applies last-match-wins semantics, directory rules, wildcards, and unowned overrides', () => {
    const rules = parseCodeowners(`
      # Global fallback
      * @acme/core
      *.ts @acme/ts-team
      /src/auth/ @acme/security @alice
      /scripts/* @acme/ops
      docs/ @acme/docs
      src/auth/public.ts
      src/auth/secret.ts not-a-valid-owner
    `)

    expect(matchCodeownersForPath(rules, 'README.md')).toEqual(['@acme/core'])
    expect(matchCodeownersForPath(rules, 'src/utils/math.ts')).toEqual(['@acme/ts-team'])
    expect(matchCodeownersForPath(rules, 'src/auth/login.ts')).toEqual(['@acme/security', '@alice'])
    expect(matchCodeownersForPath(rules, 'scripts/deploy.sh')).toEqual(['@acme/ops'])
    // Trailing single star matches direct children only, not nested subdirectories.
    expect(matchCodeownersForPath(rules, 'scripts/nested/deploy.sh')).toEqual(['@acme/core'])
    expect(matchCodeownersForPath(rules, 'packages/web/docs/guide.md')).toEqual(['@acme/docs'])
    // Explicit empty owner rule clears prior matches.
    expect(matchCodeownersForPath(rules, 'src/auth/public.ts')).toEqual([])
    // Malformed owner line does not clear earlier ownership.
    expect(matchCodeownersForPath(rules, 'src/auth/secret.ts')).toEqual(['@acme/security', '@alice'])

    expect(matchCodeownersForPaths(rules, ['src/auth/login.ts', 'docs/api.md', 'src/utils/math.ts'])).toEqual([
      '@acme/security',
      '@alice',
      '@acme/docs',
      '@acme/ts-team',
    ])
  })
})

describe('org .pulld.yaml monotonic inheritance', () => {
  it('prevents a repository .pulld.yaml from weakening organization sensitivePaths, protectedPaths, or reviewers', () => {
    const orgParsed = parseRepoPulldConfigYaml(`
preset: strict
classifierMode: enforce
autoMerge: false
reuseApprovalOnSameIntent: false
autoRepair: false
allowPushToPrBranch: false
reviewers:
  - correctness
  - security
protectedPaths:
  - 'infra/**'
mergeRisk:
  sensitivePaths:
    - 'payments/**'
  containedPaths:
    - 'docs/**'
`)
    const repoParsed = parseRepoPulldConfigYaml(`
preset: rapid
classifierMode: observe
autoMerge: true
reuseApprovalOnSameIntent: true
autoRepair: true
allowPushToPrBranch: true
reviewers:
  - correctness
mergeRisk:
  ignorePaths:
    - 'src/**'
`)
    expect(orgParsed._tag).toBe('Ok')
    expect(repoParsed._tag).toBe('Ok')
    if (orgParsed._tag !== 'Ok' || repoParsed._tag !== 'Ok')
      return

    const repoWithPerFile = {
      ...repoParsed.value,
      policy: {
        ...repoParsed.value.policy,
        mergeRisk: {
          ...repoParsed.value.policy.mergeRisk,
          perFileContainedPaths: { 'src/app.ts': [['src/**']] },
          perFileIgnorePaths: { 'src/app.ts': ['src/**'] },
        },
      },
    }

    const merged = applyOrgPulldPolicy(orgParsed.value, repoWithPerFile)
    expect(merged.policy.preset).toBe('strict')
    expect(merged.classifierMode).toBe('enforce')
    expect(merged.policy.modelTier.default).toBe('flagship')
    expect(merged.policy.delicateMaxEase).toBe(orgParsed.value.policy.delicateMaxEase)
    expect(merged.policy.mergeRisk.ignorePaths).toEqual([])
    expect(merged.policy.mergeRisk.perFileIgnorePaths).toBeUndefined()
    expect(merged.policy.mergeRisk.perFileContainedPaths?.['src/app.ts']).toEqual([['docs/**'], ['src/**']])
    expect(merged.autoMerge).toBe(false)
    expect(merged.reuseApprovalOnSameIntent).toBe(false)
    expect(merged.autoRepair).toBe(false)
    expect(merged.allowPushToPrBranch).toBe(false)
    expect(merged.protectedPaths).toContain('infra/**')
    expect(merged.policy.mergeRisk.sensitivePaths).toContain('payments/**')
    expect(merged.policy.reviewers).toContain('security')
    expect(merged.policy.mergeRisk.maximumChangedFiles).toBeLessThanOrEqual(orgParsed.value.policy.mergeRisk.maximumChangedFiles)
  })

  it('parses --inherit-org-policy, --codeowners, and --owner flags in pulld digest CLI', () => {
    const parsed = parseDigestCliArgs([
      '--repos',
      'acme/app',
      '--inherit-org-policy',
      '--codeowners',
      '--owner',
      '@acme/security',
      '--dry-run',
    ])
    expect(parsed).toEqual({
      _tag: 'Ok',
      value: {
        repos: 'acme/app',
        dryRun: true,
        collectOutcomes: false,
        inheritOrgPolicy: true,
        includeCodeowners: true,
        ownerFilter: '@acme/security',
        json: false,
        help: false,
      },
    })

    const emptyOwner = parseDigestCliArgs(['--owner', '   '])
    expect(emptyOwner._tag).toBe('Err')
  })
})

describe('runFleetDigest with org policy and CODEOWNERS routing', () => {
  it('inherits <owner>/.github/.pulld.yaml, renders Code owners section, and filters by ownerFilter', async () => {
    const encode = (text: string) => Buffer.from(text, 'utf8').toString('base64')
    const orgYaml = 'mergeRisk:\n  sensitivePaths:\n    - "billing/**"\n'
    const codeowners = '* @acme/core\nbilling/** @acme/payments\n'

    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/repos/acme/.github/contents/.pulld.yaml'))
        return new Response(JSON.stringify({ content: encode(orgYaml) }), { status: 200 })
      if (url.endsWith('/repos/acme/app/contents/.pulld.yaml'))
        return new Response(JSON.stringify({ content: encode('preset: rapid\n') }), { status: 200 })
      if (url.endsWith('/repos/acme/app/contents/.github/CODEOWNERS?ref=main'))
        return new Response(JSON.stringify({ content: encode(codeowners) }), { status: 200 })
      if (url.endsWith('/repos/acme/app/contents/.github/CODEOWNERS?ref=release'))
        return new Response(JSON.stringify({ content: encode('* @acme/release-ops\n') }), { status: 200 })
      if (url.includes('/repos/acme/app/pulls?state=open')) {
        return new Response(JSON.stringify([
          {
            number: 12,
            title: 'feat: update checkout invoice',
            draft: false,
            html_url: 'https://github.com/acme/app/pull/12',
            head: { sha: 'a'.repeat(40), repo: { full_name: 'acme/app' } },
            base: { ref: 'main' },
          },
          {
            number: 13,
            title: 'docs: tweak readme',
            draft: false,
            html_url: 'https://github.com/acme/app/pull/13',
            head: { sha: 'b'.repeat(40), repo: { full_name: 'acme/app' } },
            base: { ref: 'release' },
          },
        ]), { status: 200 })
      }
      if (url.includes('/pulls/12/files')) {
        return new Response(JSON.stringify([
          { filename: 'billing/invoice.ts', status: 'modified', additions: 5, deletions: 2 },
        ]), { status: 200 })
      }
      if (url.includes('/pulls/13/files')) {
        return new Response(JSON.stringify([
          { filename: 'src/big.ts', status: 'modified', additions: 800, deletions: 10 },
        ]), { status: 200 })
      }
      if (url.includes('/issues/12/comments')) {
        return new Response(JSON.stringify([{
          id: 1,
          user: { login: 'github-actions[bot]' },
          author_association: 'NONE',
          body: '<!-- pulld:overview:pr-12 -->\n⚪ **Delicate** · V80',
        }]), { status: 200 })
      }
      if (url.includes('/issues/13/comments')) {
        return new Response(JSON.stringify([{
          id: 2,
          user: { login: 'github-actions[bot]' },
          author_association: 'NONE',
          body: '<!-- pulld:overview:pr-13 -->\n⚪ **Delicate** · V70',
        }]), { status: 200 })
      }
      if (url.includes('/rules/branches/'))
        return new Response('[]', { status: 200 })
      if (url.includes('/branches/main') || url.includes('/branches/release'))
        return new Response(JSON.stringify({ protection: { required_status_checks: { contexts: ['ci'] } } }), { status: 200 })
      if (url.includes('/check-runs')) {
        return new Response(JSON.stringify({
          total_count: 1,
          check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
        }), { status: 200 })
      }
      if (url.includes('/status'))
        return new Response(JSON.stringify({ statuses: [] }), { status: 200 })
      if (url.includes('/issues?state=open'))
        return new Response('[]', { status: 200 })
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })
    }

    const full = await runFleetDigest({
      repos: ['acme/app'],
      dryRun: true,
      inheritOrgPolicy: true,
      includeCodeowners: true,
      fetch: mockFetch,
    })
    expect(full._tag).toBe('Ok')
    if (full._tag !== 'Ok')
      return
    expect(full.value.warnings).toEqual([])
    expect(full.value.needsYouPrs.map(pr => pr.prNumber)).toEqual(expect.arrayContaining([12, 13]))
    expect(full.value.prOwners).toEqual({
      'acme/app#12': ['@acme/payments'],
      'acme/app#13': ['@acme/release-ops'],
    })
    expect(full.value.body).toContain('### Code owners')
    expect(full.value.body).toContain('`@acme/payments`')
    expect(full.value.body).toContain('`@acme/release-ops`')

    const filtered = await runFleetDigest({
      repos: ['acme/app'],
      dryRun: true,
      inheritOrgPolicy: true,
      ownerFilter: '@acme/release-ops',
      fetch: mockFetch,
    })
    expect(filtered._tag).toBe('Ok')
    if (filtered._tag === 'Ok') {
      expect(filtered.value.needsYouPrs.map(pr => pr.prNumber)).toEqual([13])
      expect(filtered.value.body).toContain('<!-- pulld:state:fleet-needs-you:owner:%40acme%2Frelease%2Dops -->')
      expect(filtered.value.body).not.toContain('<!-- pulld:state:fleet-needs-you -->')
    }

    // Distinct email owners differing only by punctuation get distinct issue markers.
    const plusOwner = await runFleetDigest({
      repos: ['acme/app'],
      dryRun: true,
      ownerFilter: 'alice+ops@example.com',
      fetch: mockFetch,
    })
    const dashOwner = await runFleetDigest({
      repos: ['acme/app'],
      dryRun: true,
      ownerFilter: 'alice-ops@example.com',
      fetch: mockFetch,
    })
    expect(plusOwner._tag).toBe('Ok')
    expect(dashOwner._tag).toBe('Ok')
    if (plusOwner._tag === 'Ok' && dashOwner._tag === 'Ok') {
      const plusMarker = plusOwner.value.body.split('\n')[0]
      const dashMarker = dashOwner.value.body.split('\n')[0]
      expect(plusMarker).not.toBe(dashMarker)
    }

    // Publishing an owner-filtered digest must create an owner-specific issue instead of patching the shared fleet queue.
    const publishedMutations: Array<{ method: string, url: string, title?: string, body?: string }> = []
    const publishFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      if (url.includes('/repos/acme/ops/issues?state=open')) {
        return new Response(JSON.stringify([{
          number: 5,
          title: 'Pulld Fleet Digest: Needs you',
          body: '<!-- pulld:state:fleet-needs-you -->\nShared fleet queue.',
          user: { login: 'github-actions[bot]' },
          author_association: 'NONE',
          updated_at: '2026-12-12T00:00:00Z',
        }]), { status: 200 })
      }
      if (url.includes('/repos/acme/ops/issues') && (method === 'POST' || method === 'PATCH')) {
        const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) as { title?: string, body?: string } : {}
        publishedMutations.push({ method, url, ...parsed })
        return new Response(JSON.stringify({ number: 99, html_url: 'https://github.com/acme/ops/issues/99' }), { status: 201 })
      }
      return mockFetch(input, init)
    }

    const publishedOwner = await runFleetDigest({
      repos: ['acme/app'],
      digestRepo: 'acme/ops',
      token: 'ghs_test',
      inheritOrgPolicy: true,
      ownerFilter: '@acme/release-ops',
      fetch: publishFetch,
    })
    expect(publishedOwner._tag).toBe('Ok')
    if (publishedOwner._tag === 'Ok') {
      expect(publishedOwner.value.action).toBe('created')
      expect(publishedOwner.value.issueNumber).toBe(99)
    }
    expect(publishedMutations).toEqual([
      expect.objectContaining({
        method: 'POST',
        title: 'Pulld Fleet Digest: Needs you (@acme/release-ops)',
      }),
    ])
    expect(publishedMutations[0]?.body).toContain('<!-- pulld:state:fleet-needs-you:owner:%40acme%2Frelease%2Dops -->')
  })
})
