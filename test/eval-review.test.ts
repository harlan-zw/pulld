import type { StateIssueContext } from '../src/action.ts'
import type { AutomationContext } from '../src/automation.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import evalReview, {
  computeEvalReviewFingerprint,
  extractEvalDismissedSignals,
} from '../src/automations/eval-review.ts'
import { evalReviewAutomation, resolveBuiltinAutomation } from '../src/automations/index.ts'
import { collectEvalFixturesFromGitHub, parseEvalFixturesJsonl, runEvalReplay, serializeEvalFixturesJsonl } from '../src/index.ts'

function makeStateIssue(body: string, updatedAt = new Date().toISOString()): StateIssueContext {
  return {
    stateKey: 'eval-review',
    number: 99,
    title: 'Eval review',
    state: 'open',
    url: 'https://github.com/acme/app/issues/99',
    updatedAt,
    labels: ['pulld'],
    body,
    comments: [],
  }
}

function makeCtx(overrides: {
  stateIssue?: StateIssueContext | null
  env?: Readonly<Record<string, string>>
  trustOptions?: AutomationContext['trustOptions']
  ghJson: (args: readonly string[]) => Promise<unknown>
}): AutomationContext {
  return {
    repository: 'acme/app',
    headSha: 'a'.repeat(40),
    workspaceDir: '/tmp',
    stateIssue: overrides.stateIssue ?? null,
    ...(overrides.env ? { env: overrides.env } : {}),
    ...(overrides.trustOptions ? { trustOptions: overrides.trustOptions } : {}),
    exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    gh: {
      text: async () => '',
      json: overrides.ghJson as AutomationContext['gh']['json'],
    },
    log: () => {},
  }
}

describe('eval-review automation and dismissal-aware fixtures', () => {
  const earlier = new Date(Date.now() - 60_000).toISOString()

  it('includes protected files from later pages and refuses a truncated file list', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-eval-files-'))
    const collect = (next: string) => collectEvalFixturesFromGitHub({
      repo: 'acme/app',
      outFile: join(dir, 'history.jsonl'),
      includeDismissals: false,
      token: 'tok',
      fetch: async (url) => {
        if (String(url).includes('/pulls?'))
          return Response.json([{ number: 1, title: 'Update docs', merged_at: earlier }])
        if (String(url).endsWith('&page=2'))
          return Response.json([{ filename: '.github/workflows/check.yml', additions: 1 }])
        return Response.json([{ filename: 'README.md', additions: 1 }], { headers: { link: `<${next}>; rel="next"` } })
      },
    })
    try {
      const result = await collect('https://api.github.com/repos/acme/app/pulls/1/files?per_page=100&page=2')
      if (result._tag === 'Err')
        throw new Error(result.error.message)
      expect((await runEvalReplay({ fixtures: result.value.fixtures })).cleanFlagged).toBe(1)
      expect(await collect('https://other.example/files')).toMatchObject({ _tag: 'Err' })
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.each([
    ['Reverts #1', true],
    ['Reverts other/repo#1', false],
    ['Reverts #3', false],
    ['', false],
  ] as const)('checks the PR reference "%s" against a shared commit', async (reference, expected) => {
    const shared = 'a'.repeat(40)
    const history = [
      { number: 4, title: 'Revert', body: `${reference}\nThis reverts commit ${shared}.`, merged_at: new Date().toISOString() },
      { number: 3, title: 'Unrelated', head: { sha: 'b'.repeat(40) }, merged_at: earlier },
      { number: 2, title: 'Backport', head: { sha: shared }, merged_at: earlier },
      { number: 1, title: 'Original', head: { sha: shared }, merged_at: earlier },
    ]
    const decision = await evalReviewAutomation.default(makeCtx({
      ghJson: async args => args[1]?.includes('/pulls?') ? history : [],
    }))
    if (expected)
      expect(decision).toMatchObject({ context: { escapes: [{ prNumber: 1, outcome: 'reverted', remedialPrNumber: 4 }] } })
    else
      expect(decision).toBeNull()
  })

  it('links only earlier local changes by PR number or unique commit in both replay and monitoring', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-eval-links-'))
    const now = new Date().toISOString()
    const history = [
      { number: 10, body: 'Reverts other/repo#1', merged_at: now },
      { number: 9, body: 'This reverts commit a123456.', merged_at: now },
      { number: 8, body: 'Fixes regression from commit b123456', merged_at: now },
      { number: 7, body: 'This reverts commit c123456.', merged_at: now },
      { number: 6, body: 'Fixes regression from #1', merged_at: earlier },
      { number: 5, merge_commit_sha: 'c1234560', merged_at: earlier },
      { number: 4, merge_commit_sha: 'c1234561', merged_at: earlier },
      { number: 3, head: { sha: 'b1234567' }, merged_at: earlier },
      { number: 2, merge_commit_sha: 'a1234567', merged_at: earlier },
      { number: 1, merged_at: now },
    ].map(pr => ({ title: 'Update', ...pr }))
    try {
      const result = await collectEvalFixturesFromGitHub({
        repo: 'acme/app',
        outFile: join(dir, 'history.jsonl'),
        token: 'tok',
        fetch: async url => Response.json(String(url).includes('/pulls?') ? history : []),
      })
      if (result._tag === 'Err')
        throw new Error(result.error.message)
      expect(result.value.fixtures.map(f => [f.prNumber, f.label, f.linkedTargetPr])).toEqual([
        [2, 'reverted', 9],
        [3, 'fix_forward', 8],
        [5, 'clean', undefined],
        [4, 'clean', undefined],
        [1, 'clean', undefined],
      ])
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
    const decision = await evalReviewAutomation.default(makeCtx({
      ghJson: async args => args[1]?.includes('/pulls?') ? history : [],
    }))
    expect(decision).toMatchObject({ context: { escapes: [
      { prNumber: 3, outcome: 'fix_forward', remedialPrNumber: 8 },
      { prNumber: 2, outcome: 'reverted', remedialPrNumber: 9 },
    ] } })
  })

  it('harvests trusted dismissed finding markers into eval fixtures and preserves them across JSONL round-trip', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-eval-dismiss-'))
    const fp = 'a'.repeat(64)
    const untrustedFp = 'b'.repeat(64)
    try {
      const outFile = join(dir, 'fixtures.jsonl')
      const res = await collectEvalFixturesFromGitHub({
        repo: 'acme/app',
        outFile,
        token: 'tok',
        fetch: async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
          if (url.includes('/pulls?state=closed')) {
            return new Response(JSON.stringify([{
              number: 10,
              title: 'feat: add widget',
              body: '',
              merged_at: '2026-12-10T00:00:00Z',
              base: { sha: '1'.repeat(40) },
              head: { sha: '2'.repeat(40) },
            }]), { status: 200 })
          }
          if (url.includes('/pulls/10/files')) {
            return new Response(JSON.stringify([
              { filename: 'src/widget.ts', status: 'added', additions: 20, deletions: 0 },
            ]), { status: 200 })
          }
          if (url.includes('/issues/10/comments')) {
            return new Response(JSON.stringify([
              {
                user: { login: 'github-actions[bot]' },
                author_association: 'NONE',
                body: `<!-- pulld:dismissed:${fp} -->\n⚪ **Dismissed**`,
              },
              {
                user: { login: 'random-user' },
                author_association: 'NONE',
                body: `<!-- pulld:dismissed:${untrustedFp} -->`,
              },
            ]), { status: 200 })
          }
          return new Response('[]', { status: 200 })
        },
      })

      expect(res._tag).toBe('Ok')
      if (res._tag !== 'Ok')
        return
      expect(res.value.dismissedFindings).toBe(1)
      expect(res.value.fixtures[0]?.dismissedFingerprints).toEqual([fp])

      const parsed = parseEvalFixturesJsonl(serializeEvalFixturesJsonl(res.value.fixtures))
      expect(parsed._tag).toBe('Ok')
      if (parsed._tag === 'Ok')
        expect(parsed.value[0]?.dismissedFingerprints).toEqual([fp])
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('skips at 0 tokens when outcomes are clean and dismissals stay below threshold', async () => {
    const mod = resolveBuiltinAutomation('eval-review')
    expect(mod?.name).toBe('eval-review')

    const now = new Date().toISOString()
    const res = await evalReview(makeCtx({
      ghJson: async (args) => {
        const endpoint = args[1] ?? ''
        if (endpoint.includes('/pulls?')) {
          return [{
            number: 20,
            title: 'fix: tidy helper',
            body: '',
            created_at: now,
            merged_at: now,
            auto_merge: null,
            head: { sha: 'c'.repeat(40) },
          }]
        }
        return []
      },
    }))

    expect(res).toBeNull()
  })

  it('wakes with read-only issue proposals on post-merge revert escapes and skips unchanged runs within cooldown', async () => {
    const now = new Date().toISOString()
    const ghJson = async (args: readonly string[]) => {
      const endpoint = args[1] ?? ''
      if (endpoint.includes('/pulls?')) {
        return [
          {
            number: 22,
            title: 'Revert "feat: cache layer"',
            body: 'Reverts #21',
            created_at: now,
            merged_at: now,
            auto_merge: null,
            head: { sha: 'd'.repeat(40) },
          },
          {
            number: 21,
            title: 'feat: cache layer',
            body: '',
            created_at: earlier,
            merged_at: earlier,
            auto_merge: { enabled_by: { login: 'pulld-app[bot]' } },
            head: { sha: 'e'.repeat(40) },
          },
        ]
      }
      return []
    }

    const first = await evalReview(makeCtx({ ghJson }))
    expect(first).not.toBeNull()
    if (!first || typeof first !== 'object' || !('prompt' in first))
      throw new Error('Expected active eval-review wake result')

    expect(first.allowedOutputs).toEqual(['upsert_issue'])

    const expectedFp = computeEvalReviewFingerprint({
      breakerTag: 'Tripped',
      escapes: [{
        prNumber: 21,
        title: 'feat: cache layer',
        outcome: 'reverted',
        autoMerged: true,
        mergedAt: earlier,
        remedialPrNumber: 22,
      }],
      dismissals: [],
    })
    expect(first.prompt).toContain(`<!-- pulld:state-data:eval-fingerprint:${expectedFp} -->`)
    expect((first.context as { fingerprint?: string } | undefined)?.fingerprint).toBe(expectedFp)

    // Repeat run with identical fingerprint inside cooldown returns null (0 LLM spend).
    const second = await evalReview(makeCtx({
      stateIssue: makeStateIssue(`<!-- pulld:state-data:eval-fingerprint:${expectedFp} -->\nTracked.`),
      ghJson,
    }))
    expect(second).toBeNull()
  })

  it('matches commit-SHA reverts, ignores cross-repo reverts, counts repeated dismissals across PRs, and refuses to close state issue on truncated scans', async () => {
    const now = new Date().toISOString()
    const mergeSha = '1234567890abcdef1234567890abcdef12345678'
    const commitRevert = await evalReview(makeCtx({
      ghJson: async (args) => {
        const endpoint = args[1] ?? ''
        if (endpoint.includes('/pulls?')) {
          return [
            {
              number: 32,
              title: 'Revert "fix: cross-repo"',
              body: 'Reverts other/repo#30',
              created_at: now,
              updated_at: now,
              merged_at: now,
              auto_merge: null,
              head: { sha: 'a'.repeat(40) },
              merge_commit_sha: 'b'.repeat(40),
            },
            {
              number: 31,
              title: 'Revert "feat: router"',
              body: `This reverts commit ${mergeSha}.`,
              created_at: now,
              updated_at: now,
              merged_at: now,
              auto_merge: null,
              head: { sha: 'c'.repeat(40) },
              merge_commit_sha: 'd'.repeat(40),
            },
            {
              number: 30,
              title: 'feat: router',
              body: '',
              created_at: earlier,
              updated_at: now,
              merged_at: earlier,
              auto_merge: null,
              head: { sha: 'e'.repeat(40) },
              merge_commit_sha: mergeSha,
            },
          ]
        }
        return []
      },
    }))
    expect(commitRevert).not.toBeNull()
    if (!commitRevert || typeof commitRevert !== 'object' || !('prompt' in commitRevert))
      throw new Error('Expected wake on commit-SHA revert')
    const ctxObj = commitRevert.context as { escapes?: Array<{ prNumber: number, remedialPrNumber?: number }> }
    expect(ctxObj.escapes).toEqual([expect.objectContaining({ prNumber: 30, remedialPrNumber: 31 })])

    // Repeated dismissal of the same fingerprint on two different PRs counts as 2 signals.
    const sameFp = 'f'.repeat(64)
    const repeated = extractEvalDismissedSignals([
      {
        user: { login: 'github-actions[bot]' },
        author_association: 'NONE',
        issue_url: 'https://api.github.com/repos/acme/app/issues/40',
        updated_at: now,
        body: `<!-- pulld:dismissed:${sameFp} -->`,
      },
      {
        user: { login: 'github-actions[bot]' },
        author_association: 'NONE',
        issue_url: 'https://api.github.com/repos/acme/app/issues/41',
        updated_at: now,
        body: `<!-- pulld:dismissed:${sameFp} -->`,
      },
    ])
    expect(repeated).toHaveLength(2)

    // Truncated comments pagination must surface incomplete coverage via upsertStateIssue instead of closing.
    const fullPage = Array.from({ length: 25 }, (_, idx) => ({
      id: idx + 1,
      user: { login: 'alice' },
      author_association: 'MEMBER',
      body: 'normal comment',
    }))
    const truncated = await evalReview(makeCtx({
      stateIssue: makeStateIssue('Existing open tracker'),
      ghJson: async (args) => {
        const endpoint = args[1] ?? ''
        if (endpoint.includes('/pulls?'))
          return []
        return fullPage
      },
    }))
    expect(truncated).toMatchObject({
      upsertStateIssue: true,
      title: 'Eval review: incomplete scan coverage',
    })
  })

  it('retries oversized GitHub API pages with a smaller page size', async () => {
    const now = new Date().toISOString()
    const requestedPaths: string[] = []
    const decision = await evalReview(makeCtx({
      ghJson: async (args) => {
        const endpoint = args[1] ?? ''
        requestedPaths.push(endpoint)
        if (endpoint.includes('/pulls?') && endpoint.includes('per_page=25'))
          throw new Error('Command stdout exceeded maxBuffer output limit')
        if (endpoint.includes('/pulls?') && endpoint.includes('per_page=10') && endpoint.includes('page=1')) {
          return [
            {
              number: 60,
              title: 'feat: payment webhook',
              body: '',
              created_at: earlier,
              updated_at: now,
              merged_at: earlier,
              auto_merge: { enabled_by: { login: 'bot' } },
              head: { sha: 'a'.repeat(40) },
              merge_commit_sha: 'b'.repeat(40),
            },
            {
              number: 61,
              title: 'Revert "feat: payment webhook"',
              body: 'Reverts #60',
              created_at: now,
              updated_at: now,
              merged_at: now,
              auto_merge: null,
              head: { sha: 'c'.repeat(40) },
              merge_commit_sha: 'd'.repeat(40),
            },
          ]
        }
        return []
      },
    }))
    expect(requestedPaths.some(p => p.includes('/pulls?') && p.includes('per_page=25'))).toBe(true)
    expect(requestedPaths.some(p => p.includes('/pulls?') && p.includes('per_page=10'))).toBe(true)
    expect(decision).not.toBeNull()
    if (!decision || typeof decision !== 'object' || !('prompt' in decision))
      throw new Error('Expected wake after shrinking page size')
    expect((decision.context as { escapes?: unknown[] }).escapes).toHaveLength(1)
  })

  it('follows PR comment pagination and flags incomplete dismissal scans in collectEvalFixturesFromGitHub', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-eval-dismiss-pages-'))
    const fpPage2 = '9'.repeat(64)

    const page1Comments = Array.from({ length: 100 }, (_, idx) => ({
      id: idx + 1,
      user: { login: 'alice' },
      author_association: 'MEMBER',
      body: 'regular review discussion',
    }))
    const page2Comments = [
      {
        id: 101,
        user: { login: 'github-actions[bot]' },
        author_association: 'NONE',
        body: `<!-- pulld:dismissed:${fpPage2} -->`,
      },
    ]

    const paginatedFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/pulls?state=closed')) {
        return new Response(JSON.stringify([
          {
            number: 70,
            title: 'feat: multi-page comments',
            body: '',
            merged_at: '2026-12-10T00:00:00Z',
            base: { sha: 'a'.repeat(40) },
            head: { sha: 'b'.repeat(40) },
          },
          {
            number: 71,
            title: 'feat: comment error pr',
            body: '',
            merged_at: '2026-12-11T00:00:00Z',
            base: { sha: 'c'.repeat(40) },
            head: { sha: 'd'.repeat(40) },
          },
        ]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/files')) {
        return new Response(JSON.stringify([{ filename: 'src/index.ts', status: 'modified', additions: 4, deletions: 1 }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/issues/70/comments') && url.includes('&page=1'))
        return new Response(JSON.stringify(page1Comments), { status: 200, headers: { 'content-type': 'application/json' } })
      if (url.includes('/issues/70/comments') && url.includes('&page=2'))
        return new Response(JSON.stringify(page2Comments), { status: 200, headers: { 'content-type': 'application/json' } })
      if (url.includes('/issues/71/comments'))
        return new Response(JSON.stringify({ message: 'Forbidden' }), { status: 403, headers: { 'content-type': 'application/json' } })
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
    }

    try {
      const res = await collectEvalFixturesFromGitHub({
        repo: 'acme/app',
        token: 'ghs_test',
        outFile: join(dir, 'fixtures.jsonl'),
        fetch: paginatedFetch,
      })
      expect(res._tag).toBe('Ok')
      if (res._tag !== 'Ok')
        return
      const pr70 = res.value.fixtures.find(f => f.prNumber === 70)
      const pr71 = res.value.fixtures.find(f => f.prNumber === 71)
      expect(pr70?.dismissedFingerprints).toEqual([fpPage2])
      expect(pr70?.dismissalsIncomplete).toBeUndefined()
      expect(pr71?.dismissalsIncomplete).toBe(true)
      expect(res.value.dismissalsIncomplete).toBe(true)
      expect(res.value.incompleteDismissalPrs).toEqual([71])
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('ignores untrusted dismissed comments in extractEvalDismissedSignals', () => {
    const trustedFp = '1'.repeat(64)
    const spoofedFp = '2'.repeat(64)
    const signals = extractEvalDismissedSignals([
      {
        user: { login: 'github-actions[bot]' },
        author_association: 'NONE',
        issue_url: 'https://api.github.com/repos/acme/app/issues/55',
        html_url: 'https://github.com/acme/app/pull/55#issuecomment-1',
        updated_at: '2026-12-12T00:00:00Z',
        body: `<!-- pulld:dismissed:${trustedFp} -->`,
      },
      {
        user: { login: 'stranger' },
        author_association: 'NONE',
        issue_url: 'https://api.github.com/repos/acme/app/issues/55',
        body: `<!-- pulld:dismissed:${spoofedFp} -->`,
      },
    ])
    expect(signals).toEqual([
      {
        fingerprint: trustedFp,
        prNumber: 55,
        updatedAt: '2026-12-12T00:00:00Z',
        htmlUrl: 'https://github.com/acme/app/pull/55#issuecomment-1',
      },
    ])

    // Custom GitHub App bot dismissals are accepted when trustOptions supplies appId/actorLogin.
    const appSignals = extractEvalDismissedSignals([
      {
        user: { login: 'pulld-app[bot]' },
        performed_via_github_app: { id: 98765 },
        author_association: 'NONE',
        issue_url: 'https://api.github.com/repos/acme/app/issues/56',
        updated_at: '2026-12-12T00:00:00Z',
        body: `<!-- pulld:dismissed:${trustedFp} -->`,
      },
    ], { appId: 98765, actorLogin: 'pulld-app[bot]' })
    expect(appSignals).toHaveLength(1)
  })
})
