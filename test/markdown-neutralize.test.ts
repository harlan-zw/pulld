import { describe, expect, it, vi } from 'vitest'
import {
  createSafeOutputsPublisher,
  formatIdempotencyMarker,
  formatStateMarker,
} from '../src/publisher.ts'
import {
  findingFingerprint,
  formatOverviewMarker,
  formatTriageMarker,
  renderInlineFindingComment,
} from '../src/review-format.ts'
import { extractClosingIssueRefs, neutralizeGitHubMarkdown, neutralizeGitHubTitle, scrubProposal } from '../src/scrubber.ts'

const ZWSP = '\u200B'

describe('neutralizeGitHubMarkdown', () => {
  it('keeps related work outside the closing permission list', () => {
    expect([...extractClosingIssueRefs('Refs #12. Stacked on #42. Fixes #4.')]).toEqual(['#4'])
  })

  // GitHub reaches a team only from its own organization. Every other `@name/name` is a package.
  it('defuses a team of the repository, in any case', () => {
    const text = 'Ask @acme/admins, @ACME/ops or @types/node.'
    expect(neutralizeGitHubMarkdown(text, { mode: 'pr-body', repository: 'Acme/app' })).toBe('Ask @\u200Bacme/admins, @\u200BACME/ops or @types/node.')
    expect(neutralizeGitHubMarkdown(text, { mode: 'pr-body' })).toContain('@acme/admins')
  })

  // A person copies this command.
  it.each(['Run `pnpm add @acme/ui` first.', '```sh\npnpm add @acme/ui\n```'])('keeps a package of the repository inside code: %s', (text) => {
    for (const mode of ['pr-body', 'comment'] as const)
      expect(neutralizeGitHubMarkdown(text, { mode, repository: 'acme/app' })).toBe(text)
  })

  it('defuses unintended @mentions while preserving emails, scoped npm packages, URLs, and package versions', () => {
    const input = [
      'Ping @alice and (@harlan-zw) and **@Bob_1**.',
      'Email user@example.com or first.last+tag@sub.example.co.uk.',
      'Deps: @scope/pkg, @types/node, @antfu/eslint-config@9.5.1, pnpm@11.22.0, actions/checkout@v4.',
      'URL: https://example.com/@alice and https://github.com/org/repo/blob/main/packages/@scope/pkg.',
      'Trailing mention after link: [docs](https://example.com/@safe)@mallory',
    ].join('\n')

    const out = neutralizeGitHubMarkdown(input, { mode: 'comment' })

    expect(out).toContain(`@${ZWSP}alice`)
    expect(out).toContain(`(@${ZWSP}harlan-zw)`)
    expect(out).toContain(`**@${ZWSP}Bob_1**`)
    expect(out).toContain('user@example.com')
    expect(out).toContain('first.last+tag@sub.example.co.uk')
    expect(out).toContain('@scope/pkg')
    expect(out).toContain('@types/node')
    expect(out).toContain('@antfu/eslint-config@9.5.1')
    expect(out).toContain('pnpm@11.22.0')
    expect(out).toContain('actions/checkout@v4')
    expect(out).toContain('https://example.com/@alice')
    expect(out).toContain('https://github.com/org/repo/blob/main/packages/@scope/pkg')
    expect(out).toContain(`[docs](https://example.com/@safe)@${ZWSP}mallory`)
  })

  it('preserves inline code spans and fenced code blocks in comment mode', () => {
    const input = [
      'Outside @alice and Fixes #123.',
      'Inline `@bob` and `Closes #456` and `` `Resolves #789` ``.',
      '```ts',
      '// @charlie',
      '// Fixes #999',
      'const pkg = "@scope/pkg"',
      '```',
    ].join('\n')

    const out = neutralizeGitHubMarkdown(input, { mode: 'comment' })

    expect(out).toContain(`Outside @${ZWSP}alice and F${ZWSP}ixes #123.`)
    expect(out).toContain('Inline `@bob` and `Closes #456` and `` `Resolves #789` ``.')
    expect(out).toContain('// @charlie')
    expect(out).toContain('// Fixes #999')
  })

  it('defuses closing keywords inside fenced code blocks and inline code spans in pr-body mode', () => {
    const input = [
      'Summary prose.',
      'Inline `Fixes #12` and `Closes owner/repo#34`.',
      '```md',
      'Resolves #56',
      'Fixed https://github.com/harlan-zw/pulld/issues/78',
      'Ping @alice',
      '```',
    ].join('\n')

    const out = neutralizeGitHubMarkdown(input, { mode: 'pr-body' })

    expect(out).toContain(`\`F${ZWSP}ixes #12\``)
    expect(out).toContain(`\`C${ZWSP}loses owner/repo#34\``)
    expect(out).toContain(`R${ZWSP}esolves #56`)
    expect(out).toContain(`F${ZWSP}ixed https://github.com/harlan-zw/pulld/issues/78`)
    expect(out).toContain(`@${ZWSP}alice`)
  })

  it('defuses all GitHub auto-closing keyword forms including ligature ﬁ and entity/markdown wrappers', () => {
    const cases = [
      ['close #1', `c${ZWSP}lose #1`],
      ['Closes #12', `C${ZWSP}loses #12`],
      ['CLOSED: #34', `C${ZWSP}LOSED: #34`],
      ['fix #5', `f${ZWSP}ix #5`],
      ['Fixes owner/repo#67', `F${ZWSP}ixes owner/repo#67`],
      ['fixed GH-89', `f${ZWSP}ixed GH-89`],
      ['resolve #10', `r${ZWSP}esolve #10`],
      ['Resolves https://github.com/harlan-zw/pulld/issues/11', `R${ZWSP}esolves https://github.com/harlan-zw/pulld/issues/11`],
      ['Resolved <https://github.com/harlan-zw/pulld/issues/12>', `R${ZWSP}esolved <https://github.com/harlan-zw/pulld/issues/12>`],
      ['Fixes [issue 13](https://github.com/harlan-zw/pulld/issues/13)', `F${ZWSP}ixes [issue 13](https://github.com/harlan-zw/pulld/issues/13)`],
      ['\uFB01xes #14', `\uFB01${ZWSP}xes #14`],
      ['\uFB01xed owner/repo#15', `\uFB01${ZWSP}xed owner/repo#15`],
      ['**Fixes** #16', `**F${ZWSP}ixes** #16`],
      ['__Closes__: #17', `__C${ZWSP}loses__: #17`],
      ['Fixes &num;18', `F${ZWSP}ixes &num;18`],
      ['Fixes &#35;19', `F${ZWSP}ixes &#35;19`],
      ['Fixes &#x23;20', `F${ZWSP}ixes &#x23;20`],
      ['Fixes\n#21', `F${ZWSP}ixes\n#21`],
      ['Fixes <b>#22</b>', `F${ZWSP}ixes <b>#22</b>`],
      ['Fixes [#23](https://example.com)', `F${ZWSP}ixes [#23](https://example.com)`],
    ] as const

    for (const [input, expected] of cases)
      expect(neutralizeGitHubMarkdown(input, { mode: 'pr-body' })).toBe(expected)
  })

  it('preserves conventional fix: headers, URLs/paths, normal prose, and words containing keywords', () => {
    const safe = [
      'fix: handle null input safely',
      'fix(scrubber)!: avoid double escaping',
      'This fixes the race condition when closing a socket.',
      'Path src/fix/index.ts and fix.ts and fix-up.',
      'URL https://example.com/a/fixes and ?state=closed&x=1.',
      'Word boundaries: prefix #12, fixture #34, enclosed #56.',
    ].join('\n')

    expect(neutralizeGitHubMarkdown(safe, { mode: 'pr-body' })).toBe(safe)
    expect(neutralizeGitHubMarkdown(safe, { mode: 'comment' })).toBe(safe)
  })

  it('fails closed on unclosed fences or bare carriage returns in comment mode', () => {
    const unclosed = '```ts\n@alice\nFixes #42'
    const outUnclosed = neutralizeGitHubMarkdown(unclosed, { mode: 'comment' })
    expect(outUnclosed).toContain(`@${ZWSP}alice`)
    expect(outUnclosed).toContain(`F${ZWSP}ixes #42`)

    const loneCr = '```ts\r@alice\rFixes #42\r```'
    const outCr = neutralizeGitHubMarkdown(loneCr, { mode: 'comment' })
    expect(outCr).toContain(`@${ZWSP}alice`)
    expect(outCr).toContain(`F${ZWSP}ixes #42`)

    // Escaped opening backtick does not open an inline code span in CommonMark.
    const escapedTick = 'Literal \\` @alice Fixes #42 `'
    const outEscaped = neutralizeGitHubMarkdown(escapedTick, { mode: 'comment' })
    expect(outEscaped).toContain(`@${ZWSP}alice`)
    expect(outEscaped).toContain(`F${ZWSP}ixes #42`)

    // Reserved Pulld markers must be neutralized even inside inline code spans and fenced code blocks
    // so agent-authored examples cannot spoof trusted finding dismissals, while ordinary HTML comments in code stay intact.
    const spoofedMarkers = [
      'Example: `<!-- pulld:action:dismiss:deadbeef -->` and `<!-- ordinary html comment -->`',
      '```md',
      '- [x] Dismiss <!-- pulld:action:dismiss:cafebabe -->',
      `- [x] Dismiss <!--${' '.repeat(48)}pulld:action:dismiss:12345678 -->`,
      '<!-- another ordinary comment -->',
      '```',
    ].join('\n')
    const outSpoofed = neutralizeGitHubMarkdown(spoofedMarkers, { mode: 'comment' })
    expect(outSpoofed).toContain(`\`<${ZWSP}!-- pulld:action:dismiss:deadbeef -->\``)
    expect(outSpoofed).toContain(`<${ZWSP}!-- pulld:action:dismiss:cafebabe -->`)
    expect(outSpoofed).toContain(`<${ZWSP}!--${' '.repeat(48)}pulld:action:dismiss:12345678 -->`)
    expect(outSpoofed).toContain('`<!-- ordinary html comment -->`')
    expect(outSpoofed).toContain('<!-- another ordinary comment -->')

    // Control characters splitting markers, mentions, or closing keywords must be stripped BEFORE
    // neutralization so downstream line/text cleaners cannot reconstruct forged markers or mentions.
    const splitInput = 'Check <\u0000!-- pulld:action:dismiss:evil123 --> and @\u0007alice and F\u0001ixes #77'
    const outSplit = neutralizeGitHubMarkdown(splitInput, { mode: 'pr-body' })
    expect(outSplit).toContain(`<${ZWSP}!-- pulld:action:dismiss:evil123 -->`)
    expect(outSplit).not.toContain('<!-- pulld:action:dismiss:evil123 -->')
    expect(outSplit).toContain(`@${ZWSP}alice`)
    expect(outSplit).toContain(`F${ZWSP}ixes #77`)

    // Lone carriage returns (\r) must become whitespace/newlines in review rendering rather than
    // being deleted into '', so private hostnames split by \r cannot be reconstructed after scrubbing.
    const renderedFinding = renderInlineFindingComment({
      path: 'src/a.ts',
      line: 1,
      severity: 'medium',
      confidence: 95,
      summary: 'See priv\rate.internal',
      proof: 'Body priv\rate.internal',
    })
    expect(renderedFinding).not.toContain('private.internal')

    // Patch diff bytes containing form-feed (\f) must stay byte-identical through scrubProposal.
    const patchWithFormFeed = scrubProposal({
      type: 'propose_patch',
      title: 'Fix priv\u0000ate.internal',
      body: 'Body priv\u0000ate.internal',
      diff: '+const pageBreak = "\f"\n',
    }, { privateDetails: ['private.internal'] })
    expect(patchWithFormFeed.type).toBe('propose_patch')
    if (patchWithFormFeed.type === 'propose_patch') {
      expect(patchWithFormFeed.diff).toBe('+const pageBreak = "\f"\n')
      expect(patchWithFormFeed.title).not.toContain('private.internal')
      expect(patchWithFormFeed.body).not.toContain('private.internal')
    }
  })

  it('neutralizes titles while preserving conventional fix: headers without issue references', () => {
    expect(neutralizeGitHubTitle('fix: handle empty config')).toBe('fix: handle empty config')
    expect(neutralizeGitHubTitle('fix(publisher): neutralize @alice and Fixes #9')).toBe(
      `fix(publisher): neutralize @${ZWSP}alice and F${ZWSP}ixes #9`,
    )
    expect(neutralizeGitHubTitle('fix: #42 crash')).toBe(`f${ZWSP}ix: #42 crash`)
    expect(neutralizeGitHubTitle('chore(deps): bump @types/node')).toBe('chore(deps): bump @types/node')
  })

  it('keeps findingFingerprint invariant across raw and neutralized summaries', () => {
    const raw = { path: 'src/a.ts', summary: 'Null deref from @alice (Fixes #12)' }
    const neutralized = { path: 'src/a.ts', summary: neutralizeGitHubMarkdown(raw.summary, { mode: 'comment' }) }
    expect(neutralized.summary).not.toBe(raw.summary)
    expect(findingFingerprint(neutralized)).toBe(findingFingerprint(raw))
  })
})

describe('publisher outbound markdown neutralization', () => {
  it('neutralizes agent-authored text across comment, issue, triage, review, and PR while preserving Pulld markers and @pulld footer commands', async () => {
    const posted: Array<{ url: string, method: string, body: Record<string, unknown> }> = []
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined
      if (method === 'POST' || method === 'PATCH')
        posted.push({ url, method, body: body ?? {} })
      if (method === 'GET' && url.includes('/comments'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'GET' && url.includes('/issues?'))
        return new Response(JSON.stringify([]), { status: 200 })
      if (method === 'GET' && url.includes('/pulls?'))
        return new Response(JSON.stringify([]), { status: 200 })
      return new Response(JSON.stringify({ id: 101, number: 55, html_url: 'https://github.com/harlan-zw/pulld/issues/55' }), { status: 201 })
    }) as unknown as typeof globalThis.fetch

    const publisher = createSafeOutputsPublisher({
      repository: 'harlan-zw/pulld',
      allowedOutputs: ['comment', 'create_issue', 'upsert_issue', 'triage_issue', 'post_review', 'propose_patch'],
      allowedStateKey: 'ci-review',
      token: 'ghs_test_token_1234567890123456',
      idempotencyKey: 'job-neutralize-1',
      workspaceDir: '/tmp/fake-ws',
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      commands: ['@pulld review', '@pulld repair'],
      identity: {
        actorLogin: 'pulld[bot]',
        disclosure: '_Automated by pulld[bot]_',
      },
      fetch: mockFetch,
      runGit: async () => ({ _tag: 'Ok', value: '' }),
    })

    // 1. comment (including control-char-split secret and private detail: must be redacted BEFORE neutralization)
    const commentRes = await publisher.publish({
      type: 'comment',
      target: 'pr',
      number: 10,
      body: 'Thanks @alice, Closes #12. Keep `@bob` and @scope/pkg and user@example.com. Split token ghs_\u00001234567890abcdef1234.',
    })
    expect(commentRes._tag).toBe('Ok')
    const commentBody = String(posted.at(-1)?.body.body ?? '')
    expect(commentBody).toContain(`@${ZWSP}alice`)
    expect(commentBody).toContain(`C${ZWSP}loses #12`)
    expect(commentBody).toContain('`@bob`')
    expect(commentBody).toContain('@scope/pkg')
    expect(commentBody).toContain('user@example.com')
    expect(commentBody).toContain('ghs_***')
    expect(commentBody).not.toContain('1234567890abcdef1234')
    expect(commentBody).toContain(formatIdempotencyMarker('job-neutralize-1'))

    // 2. create_issue
    const issueRes = await publisher.publish({
      type: 'create_issue',
      title: 'fix: crash reported by @alice',
      body: 'Resolves #99 and mentions @bob.',
    })
    expect(issueRes._tag).toBe('Ok')
    const issuePost = posted.at(-1)?.body
    expect(issuePost?.title).toBe(`fix: crash reported by @${ZWSP}alice`)
    expect(String(issuePost?.body)).toContain(`R${ZWSP}esolves #99`)
    expect(String(issuePost?.body)).toContain(`@${ZWSP}bob`)
    expect(String(issuePost?.body)).toContain(formatIdempotencyMarker('job-neutralize-1'))

    // 3. upsert_issue (preserves automation cooldown/cursor markers while still defusing raw HTML comments and mentions)
    const perfMarker = '<!-- pulld:perf-opportunity:bench-1:2026-12-11T00:00:00Z -->'
    const checkinMarker = '<!-- pulld:checkin-sha:abcdef1234567890 -->'
    const upsertRes = await publisher.publish({
      type: 'upsert_issue',
      stateKey: 'ci-review',
      title: 'CI watch for @alice',
      body: `Fixes #44 in CI.\n${perfMarker}\n${checkinMarker}\n<!-- raw hidden comment -->`,
    })
    expect(upsertRes._tag).toBe('Ok')
    const upsertPost = posted.at(-1)?.body
    expect(upsertPost?.title).toBe(`CI watch for @${ZWSP}alice`)
    expect(String(upsertPost?.body)).toContain(`F${ZWSP}ixes #44`)
    expect(String(upsertPost?.body)).toContain(formatStateMarker('ci-review'))
    expect(String(upsertPost?.body)).toContain(perfMarker)
    expect(String(upsertPost?.body)).toContain(checkinMarker)
    expect(String(upsertPost?.body)).toContain(`<${ZWSP}!-- raw hidden comment -->`)

    // 4. triage_issue
    const triageRes = await publisher.publish({
      type: 'triage_issue',
      issueNumber: 20,
      outcome: 'ready',
      summary: 'Reported by @alice; Fixes #21.',
      plan: '1. Update @scope/pkg and notify @bob.',
      showImplementCheckbox: true,
    })
    expect(triageRes._tag).toBe('Ok')
    const triageBody = String(posted.at(-1)?.body.body ?? '')
    expect(triageBody).toContain(formatTriageMarker(20))
    expect(triageBody).toContain('<!-- pulld:action:implement-plan -->')
    expect(triageBody).toContain(`@${ZWSP}alice`)
    expect(triageBody).toContain(`F${ZWSP}ixes #21`)
    expect(triageBody).toContain('@scope/pkg')
    expect(triageBody).toContain(`@${ZWSP}bob`)

    // 5. post_review (preserves markers, suggestion code blocks, and @pulld review / @pulld repair footer!)
    const reviewRes = await publisher.publish({
      type: 'post_review',
      prNumber: 30,
      event: 'COMMENT',
      body: 'Note for @alice: Closes #31.',
      comments: [],
      findings: [
        {
          summary: 'Unhandled null for @bob (Fixes #32)',
          proof: 'Triggered by @carol in src/a.ts.',
          fix: 'Ask @dave to guard null.',
          suggestion: '// @ts-expect-error keep intact\nreturn value ?? ""',
          severity: 'high',
          confidence: 95,
          path: 'src/a.ts',
          line: 10,
        },
      ],
    })
    expect(reviewRes._tag).toBe('Ok')
    const overviewPost = posted.find(p => p.url.includes('/issues/30/comments'))
    const overviewBody = String(overviewPost?.body.body ?? '')
    expect(overviewBody).toContain(formatOverviewMarker(30))
    expect(overviewBody).toContain('`@pulld review`')
    expect(overviewBody).toContain('`@pulld repair`')
    expect(overviewBody).not.toContain(`@${ZWSP}pulld`)
    expect(overviewBody).toContain(`@${ZWSP}bob`)
    expect(overviewBody).toContain(`F${ZWSP}ixes #32`)
    expect(overviewBody).toContain(`@${ZWSP}dave`)

    const inlinePost = posted.find(p => p.url.includes('/pulls/30/reviews'))
    const inlineComments = (inlinePost?.body.comments ?? []) as Array<{ body: string }>
    expect(inlineComments[0]?.body).toContain('<!-- pulld:finding:')
    expect(inlineComments[0]?.body).toContain('// @ts-expect-error keep intact')
    expect(inlineComments[0]?.body).toContain(`@${ZWSP}carol`)

    // 6. propose_patch (PR body neutralized in pr-body mode including fenced code blocks)
    const patchRes = await publisher.publish({
      type: 'propose_patch',
      title: 'fix: avoid crash for @alice',
      body: 'Context:\n```\nFixes #77\n```\nTouches @scope/pkg.',
      diff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n',
    })
    expect(patchRes._tag).toBe('Ok')
    const prPost = posted.find(p => p.url.endsWith('/pulls'))
    expect(prPost?.body.title).toBe(`fix: avoid crash for @${ZWSP}alice`)
    expect(String(prPost?.body.body)).toContain(`F${ZWSP}ixes #77`)
    expect(String(prPost?.body.body)).toContain('@scope/pkg')
    expect(String(prPost?.body.body)).toContain(formatIdempotencyMarker('job-neutralize-1'))
  })

  it('preserves existing human-authored issue closures during update_pr while neutralizing newly added ones and mentions', async () => {
    const patches: Array<Record<string, unknown>> = []
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined
      if (method === 'GET' && url.endsWith('/pulls/42')) {
        return new Response(JSON.stringify({
          number: 42,
          state: 'open',
          title: 'wip',
          body: '### Linked issue\n\nCloses #42\n\n    Fixes #102\n\n> ```ts\n> Fixes #101\n> ```\n\n<details><summary>Notes</summary>\n<!-- Fixes #99 -->\n```md\nResolves #100\n```\n</details>',
          user: { login: 'harlan-zw' },
          head: { repo: { full_name: 'harlan-zw/pulld' } },
          html_url: 'https://github.com/harlan-zw/pulld/pull/42',
        }), { status: 200 })
      }
      if (method === 'PATCH' && url.endsWith('/pulls/42')) {
        if (body)
          patches.push(body)
        return new Response(JSON.stringify({ number: 42, html_url: 'https://github.com/harlan-zw/pulld/pull/42' }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as unknown as typeof globalThis.fetch

    const publisher = createSafeOutputsPublisher({
      repository: 'harlan-zw/pulld',
      allowedOutputs: ['update_pr'],
      allowedPrConformanceAuthors: ['harlan-zw'],
      token: 'ghs_test_token_1234567890123456',
      fetch: mockFetch,
    })

    const res = await publisher.publish({
      type: 'update_pr',
      prNumber: 42,
      title: 'fix: conform description',
      body: '### Linked issue\n\nCloses https://github.com/harlan-zw/pulld/issues/42\n\nAlso Fixes #99, Resolves #100, Fixes #101, and Fixes #102 for @alice.',
    })
    expect(res._tag).toBe('Ok')
    expect(patches).toHaveLength(1)
    expect(String(patches[0]?.body)).toContain('Closes https://github.com/harlan-zw/pulld/issues/42')
    expect(String(patches[0]?.body)).toContain(`F${ZWSP}ixes #99`)
    expect(String(patches[0]?.body)).toContain(`R${ZWSP}esolves #100`)
    expect(String(patches[0]?.body)).toContain(`F${ZWSP}ixes #101`)
    expect(String(patches[0]?.body)).toContain(`F${ZWSP}ixes #102`)
    expect(String(patches[0]?.body)).toContain(`@${ZWSP}alice`)
  })
})
