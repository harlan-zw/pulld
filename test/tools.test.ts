import type { PulldToolExecRequest } from '../src/tools.ts'
import { describe, expect, it } from 'vitest'
import { MAX_TOOL_ERROR_CHARS, MAX_TOOL_OUTPUT_CHARS } from '../src/protocol.ts'
import {
  createBuiltinReadTools,
  createPulldToolRegistry,
  defaultToolProcessRunner,
  definePulldTool,
  parseToolArgsWithSchema,
} from '../src/tools.ts'
import { err, ok } from '../src/types.ts'

describe('definePulldTool and createPulldToolRegistry', () => {
  it('validates tool names and read-only access at definition time', () => {
    expect(() => definePulldTool({
      name: 'InvalidName',
      description: 'Bad slug',
      access: 'read',
      parseInput: () => ok({}),
      run: async () => ok('ok'),
    })).toThrow(/Invalid Pulld tool name/i)

    expect(() => definePulldTool({
      name: 'write-tool',
      description: 'Disallowed write',
      access: 'write' as unknown as 'read',
      parseInput: () => ok({}),
      run: async () => ok('ok'),
    })).toThrow(/read-only/i)
  })

  it('lists tools, validates inputs, enforces timeouts, truncates output, and scrubs secrets', async () => {
    const echoTool = definePulldTool<{ msg: string, delayMs?: number }>({
      name: 'echo-test',
      description: 'Echoes a message.',
      access: 'read',
      parseInput: (raw) => {
        if (typeof raw.msg !== 'string' || raw.msg.length === 0)
          return err({ _tag: 'Configuration', message: 'msg must be a non-empty string.' })
        const delayMs = typeof raw.delayMs === 'number' ? raw.delayMs : undefined
        return ok({ msg: raw.msg, ...(delayMs !== undefined ? { delayMs } : {}) })
      },
      run: async (input, ctx) => {
        if (input.delayMs !== undefined) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, input.delayMs)
            ctx.signal.addEventListener('abort', () => {
              clearTimeout(timer)
              reject(new Error('aborted'))
            }, { once: true })
          })
        }
        return ok(input.msg)
      },
    })

    const registry = createPulldToolRegistry([echoTool], { timeoutMs: 80 })
    expect(registry.list()).toEqual([
      { name: 'echo-test', description: 'Echoes a message.', access: 'read' },
    ])
    expect(registry.get('echo-test')).toBeDefined()
    expect(registry.get('missing')).toBeUndefined()

    const baseCtx = {
      repository: 'acme/widget',
      workspaceDir: '/tmp/workspace',
      githubToken: 'ghp_1234567890abcdef1234567890abcdef1234',
      privateDetails: ['secret-host.internal', 'custom-secret-val'],
    }

    // Input validation error
    const badInput = await registry.execute('echo-test', {}, baseCtx)
    expect(badInput.ok).toBe(false)
    if (!badInput.ok)
      expect(badInput.error).toContain('msg must be a non-empty string')

    // Unknown tool
    const missing = await registry.execute('nope', {}, baseCtx)
    expect(missing.ok).toBe(false)
    if (!missing.ok)
      expect(missing.error).toContain('Unknown tool')

    // Secret scrubbing (token regex + githubToken + privateDetails + PEM)
    const scrubbed = await registry.execute('echo-test', {
      msg: [
        'token=ghp_1234567890abcdef1234567890abcdef1234',
        'host=secret-host.internal',
        'custom=custom-secret-val',
        '-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQ==\n-----END PRIVATE KEY-----',
      ].join('\n'),
    }, baseCtx)
    expect(scrubbed.ok).toBe(true)
    if (scrubbed.ok) {
      expect(scrubbed.output).not.toContain('ghp_1234567890abcdef')
      expect(scrubbed.output).not.toContain('secret-host.internal')
      expect(scrubbed.output).not.toContain('custom-secret-val')
      expect(scrubbed.output).not.toContain('MIIEvAIBADANBgkqhkiG9w0BAQ')
      expect(scrubbed.output).toContain('[REDACTED_PRIVATE]')
      expect(scrubbed.output).toContain('[REDACTED_PRIVATE_KEY]')
    }

    // 16 KB output truncation
    const huge = await registry.execute('echo-test', { msg: 'x'.repeat(25_000) }, baseCtx)
    expect(huge.ok).toBe(true)
    if (huge.ok) {
      expect(huge.output.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_CHARS)
      expect(huge.output).toContain('...[truncated]')
    }

    // Timeout enforcement
    const timedOut = await registry.execute('echo-test', { msg: 'slow', delayMs: 500 }, baseCtx)
    expect(timedOut.ok).toBe(false)
    if (!timedOut.ok)
      expect(timedOut.error).toContain('timed out')

    // Error truncation (2 KB cap)
    const failTool = definePulldTool({
      name: 'big-err',
      description: 'Fails with a huge error.',
      access: 'read',
      parseInput: () => ok({}),
      run: async () => err({ _tag: 'Transient', message: 'e'.repeat(5_000) }),
    })
    const errRegistry = createPulldToolRegistry([failTool])
    const bigErr = await errRegistry.execute('big-err', {}, baseCtx)
    expect(bigErr.ok).toBe(false)
    if (!bigErr.ok)
      expect(bigErr.error.length).toBeLessThanOrEqual(MAX_TOOL_ERROR_CHARS)
  })
})

describe('createBuiltinReadTools', () => {
  it('executes ci-run-log, pr-list, issue-get, and deps-outdated with credential isolation', async () => {
    const calls: PulldToolExecRequest[] = []
    const mockExec = async (req: PulldToolExecRequest) => {
      calls.push(req)
      if (req.command === 'gh' && req.args[0] === 'run' && req.args[1] === 'view') {
        return {
          exitCode: 0,
          stdout: `${'old-line\n'.repeat(3000)}FAIL src/foo.test.ts\ntoken=ghp_9999999999abcdef9999999999abcdef9999\n`,
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
        }
      }
      if (req.command === 'gh' && req.args[0] === 'pr' && req.args[1] === 'list') {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            {
              number: 42,
              title: 'feat: add tools',
              headRefName: 'feat/tools',
              baseRefName: 'main',
              author: { login: 'harlan-zw' },
              isDraft: false,
              url: 'https://github.com/acme/widget/pull/42',
            },
          ]),
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
        }
      }
      if (req.command === 'gh' && req.args[0] === 'issue' && req.args[1] === 'view') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            number: 17,
            title: 'CI failure tracking',
            state: 'OPEN',
            labels: [{ name: 'ci' }],
            author: { login: 'pulld[bot]' },
            body: 'Leak check Bearer supersecrettoken1234567890',
            url: 'https://github.com/acme/widget/issues/17',
            comments: [
              { author: { login: 'harlan-zw' }, createdAt: '2026-12-07T00:00:00Z', body: 'Please inspect' },
            ],
          }),
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
        }
      }
      if (req.command === 'pnpm' && req.args[0] === 'outdated') {
        return {
          exitCode: 1,
          stdout: JSON.stringify({ yaml: { current: '2.8.0', latest: '2.9.1' } }),
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
        }
      }
      if (req.command === 'npm' && req.args[0] === 'outdated') {
        return {
          exitCode: 1,
          stdout: JSON.stringify({ vitest: { current: '4.0.0', latest: '5.0.3' } }),
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
        }
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected command', stdoutTruncated: false, stderrTruncated: false }
    }

    const registry = createPulldToolRegistry(createBuiltinReadTools())
    expect(registry.get('deps-outdated')?.requiresWorkspaceLock).toBe(true)
    expect(registry.get('ci-run-log')?.requiresWorkspaceLock).toBe(false)
    expect(registry.get('pr-list')?.requiresWorkspaceLock).toBe(false)
    expect(registry.get('issue-get')?.requiresWorkspaceLock).toBe(false)

    const ctx = {
      repository: 'acme/widget',
      workspaceDir: '/tmp/repo',
      githubToken: 'ghs_runner_secret_token_1234567890',
      env: { PATH: '/custom/bin', SECRET_LEAK: 'should-not-pass' },
      exec: mockExec,
      fileExists: (p: string) => p.endsWith('pnpm-lock.yaml'),
    }

    // 1. ci-run-log keeps failure tail and redacts token
    const logRes = await registry.execute('ci-run-log', { runId: 12345 }, ctx)
    expect(logRes.ok).toBe(true)
    if (logRes.ok) {
      expect(logRes.output).toContain('FAIL src/foo.test.ts')
      expect(logRes.output).not.toContain('ghp_9999999999abcdef')
      expect(logRes.output.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_CHARS)
    }
    expect(calls[0]?.env?.GH_TOKEN).toBe('ghs_runner_secret_token_1234567890')
    expect(calls[0]?.env?.PATH).toBe('/custom/bin')
    expect(calls[0]?.env?.SECRET_LEAK).toBeUndefined()

    // 2. pr-list returns compact JSON
    const prRes = await registry.execute('pr-list', { state: 'open', base: 'main', limit: 5 }, ctx)
    expect(prRes.ok).toBe(true)
    if (prRes.ok) {
      expect(JSON.parse(prRes.output)).toEqual([
        {
          number: 42,
          title: 'feat: add tools',
          headRefName: 'feat/tools',
          baseRefName: 'main',
          author: 'harlan-zw',
          isDraft: false,
          url: 'https://github.com/acme/widget/pull/42',
        },
      ])
    }

    // 3. issue-get returns normalized issue with scrubbed body
    const issueRes = await registry.execute('issue-get', { number: 17 }, ctx)
    expect(issueRes.ok).toBe(true)
    if (issueRes.ok) {
      const issueJson = JSON.parse(issueRes.output) as Record<string, unknown>
      expect(issueJson.number).toBe(17)
      expect(issueJson.labels).toEqual(['ci'])
      expect(issueJson.body).not.toContain('supersecrettoken1234567890')
      expect(issueJson.comments).toEqual([
        { author: 'harlan-zw', createdAt: '2026-12-07T00:00:00Z', body: 'Please inspect' },
      ])
    }

    // 4. deps-outdated uses pnpm when pnpm-lock.yaml exists, succeeds on exit code 1, omits GH_TOKEN, disables scripts
    const pnpmRes = await registry.execute('deps-outdated', {}, ctx)
    expect(pnpmRes.ok).toBe(true)
    if (pnpmRes.ok)
      expect(JSON.parse(pnpmRes.output)).toEqual({ yaml: { current: '2.8.0', latest: '2.9.1' } })
    const pnpmCall = calls.find(c => c.command === 'pnpm')
    expect(pnpmCall?.env?.GH_TOKEN).toBeUndefined()
    expect(pnpmCall?.env?.npm_config_ignore_scripts).toBe('true')
    expect(pnpmCall?.env?.PNPM_MANAGE_PACKAGE_MANAGER_VERSIONS).toBe('false')

    // 5. deps-outdated wraps in read-only bwrap when bwrapAvailable is true
    const bwrapCalls: PulldToolExecRequest[] = []
    const bwrapRes = await registry.execute('deps-outdated', {}, {
      ...ctx,
      bwrapAvailable: true,
      exec: async (req) => {
        bwrapCalls.push(req)
        return { exitCode: 0, stdout: '{}', stderr: '', stdoutTruncated: false, stderrTruncated: false }
      },
    })
    expect(bwrapRes.ok).toBe(true)
    expect(bwrapCalls[0]?.command).toMatch(/(?:^|\/)bwrap$/)
    expect(bwrapCalls[0]?.args).toContain('--unshare-pid')
    expect(bwrapCalls[0]?.args).toContain('--ro-bind')
    expect(bwrapCalls[0]?.args).toContain('pnpm')

    // 6. deps-outdated falls back to npm when no pnpm-lock.yaml exists
    const npmRes = await registry.execute('deps-outdated', {}, {
      ...ctx,
      fileExists: () => false,
    })
    expect(npmRes.ok).toBe(true)
    if (npmRes.ok)
      expect(JSON.parse(npmRes.output)).toEqual({ vitest: { current: '4.0.0', latest: '5.0.3' } })

    // 7. Rolling tail buffer retains the actual end of long process stdout
    const tailRes = await defaultToolProcessRunner({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("A".repeat(4000) + "FINAL_MARKER")'],
      cwd: process.cwd(),
      maxOutputBytes: 128,
      captureTail: true,
    })
    expect(tailRes.stdoutTruncated).toBe(true)
    expect(tailRes.stdout).toContain('FINAL_MARKER')
  })

  it('exposes declarative args schemas on all 4 built-in read tools', () => {
    const registry = createPulldToolRegistry(createBuiltinReadTools())
    const summaries = new Map(registry.list().map(s => [s.name, s]))

    expect(summaries.get('ci-run-log')?.args).toEqual({
      runId: {
        type: 'int',
        required: true,
        min: 1,
        description: 'GitHub Actions workflow run ID.',
      },
    })
    expect(summaries.get('pr-list')?.args?.state?.values).toEqual(['open', 'closed', 'all'])
    expect(summaries.get('pr-list')?.args?.limit).toMatchObject({ type: 'int', min: 1, max: 100, default: 20 })
    expect(summaries.get('issue-get')?.args?.number).toMatchObject({ type: 'int', required: true, min: 1 })
    expect(summaries.get('deps-outdated')?.args).toEqual({})
    expect(summaries.get('package-release-notes')?.args).toMatchObject({
      package: { type: 'string', required: true },
      fromVersion: { type: 'string' },
      toVersion: { type: 'string' },
      limit: { type: 'int', min: 1, max: 5, default: 3 },
    })
    expect(registry.get('package-release-notes')?.requiresWorkspaceLock).toBe(false)
  })

  it('validates package-release-notes inputs, blocks SSRF redirects, parses npm + GitHub release notes, scrubs secrets, and bounds output', async () => {
    const registry = createPulldToolRegistry(createBuiltinReadTools())

    // 1. Rejects invalid npm package names and SSRF attempts without calling fetch
    let fetchCount = 0
    const neverFetch: typeof globalThis.fetch = async () => {
      fetchCount++
      return new Response('{}', { status: 200 })
    }
    for (const badPkg of [
      '../etc/passwd',
      'https://169.254.169.254/latest/meta-data',
      'http://localhost:8080/secret',
      '@scope/..',
      'UPPERCASE_PKG',
      'pkg with spaces',
      '@scope/pkg?evil=1',
      '@scope/pkg#frag',
    ]) {
      const res = await registry.execute('package-release-notes', { package: badPkg }, {
        repository: 'acme/widget',
        workspaceDir: '/tmp',
        fetch: neverFetch,
      })
      expect(res.ok, `Expected "${badPkg}" to be rejected`).toBe(false)
      if (!res.ok)
        expect(res.validationError).toBe(true)
    }
    expect(fetchCount).toBe(0)

    // Rejects invalid semver and out-of-range limit
    const badFrom = await registry.execute('package-release-notes', { package: 'vitest', fromVersion: 'not-semver' }, {
      repository: 'acme/widget',
      workspaceDir: '/tmp',
      fetch: neverFetch,
    })
    expect(badFrom.ok).toBe(false)
    const badLimit = await registry.execute('package-release-notes', { package: 'vitest', limit: 9 }, {
      repository: 'acme/widget',
      workspaceDir: '/tmp',
      fetch: neverFetch,
    })
    expect(badLimit.ok).toBe(false)
    expect(fetchCount).toBe(0)

    // 2. Fetches npm metadata + GitHub releases, filters by version range, scrubs secrets, bounds body
    const seenRequests: Array<{ url: string, auth: string | null }> = []
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = new Headers(init?.headers)
      seenRequests.push({ url, auth: headers.get('authorization') })

      if (url === 'https://registry.npmjs.org/%40nuxt%2Fui') {
        return new Response(JSON.stringify({
          'name': '@nuxt/ui',
          'dist-tags': { latest: '4.0.0' },
          'homepage': 'https://ui.nuxt.com',
          'repository': { type: 'git', url: 'git+https://github.com/nuxt/ui.git' },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url === 'https://api.github.com/repos/nuxt/ui/releases?per_page=30') {
        return new Response(JSON.stringify([
          {
            tag_name: 'v4.1.0',
            name: 'v4.1.0',
            published_at: '2026-05-01T00:00:00Z',
            html_url: 'https://github.com/nuxt/ui/releases/tag/v4.1.0',
            prerelease: false,
            draft: false,
            body: 'Above toVersion so excluded',
          },
          {
            tag_name: 'v4.0.0',
            name: 'v4.0.0',
            published_at: '2026-04-01T00:00:00Z',
            html_url: 'https://github.com/nuxt/ui/releases/tag/v4.0.0',
            prerelease: false,
            draft: false,
            body: `BREAKING: drop legacy prop.\nToken leak ghp_1234567890abcdef1234567890abcdef1234\n${'x'.repeat(5000)}`,
          },
          {
            tag_name: 'v3.9.0',
            name: 'v3.9.0',
            published_at: '2026-03-01T00:00:00Z',
            html_url: 'https://github.com/nuxt/ui/releases/tag/v3.9.0',
            prerelease: false,
            draft: false,
            body: 'Minor prep release before v4.',
          },
          {
            tag_name: 'v3.0.0',
            name: 'v3.0.0',
            published_at: '2026-01-01T00:00:00Z',
            html_url: 'https://github.com/nuxt/ui/releases/tag/v3.0.0',
            prerelease: false,
            draft: false,
            body: 'At fromVersion so excluded',
          },
          {
            tag_name: 'v4.0.0-draft',
            name: 'Draft',
            published_at: '',
            html_url: 'https://github.com/nuxt/ui/releases/tag/draft',
            prerelease: false,
            draft: true,
            body: 'Draft excluded',
          },
        ]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('not found', { status: 404 })
    }

    const res = await registry.execute('package-release-notes', {
      'package': '@nuxt/ui',
      'from-version': '3.0.0',
      'to-version': '4.0.0',
      'limit': 2,
    }, {
      repository: 'acme/widget',
      workspaceDir: '/tmp',
      githubToken: 'ghs_secret_github_token_1234567890',
      fetch: mockFetch,
    })

    expect(res.ok).toBe(true)
    // Never sends GitHub token to npm registry OR to third-party GitHub repositories
    expect(seenRequests[0]).toEqual({ url: 'https://registry.npmjs.org/%40nuxt%2Fui', auth: null })
    expect(seenRequests[1]).toEqual({
      url: 'https://api.github.com/repos/nuxt/ui/releases?per_page=30',
      auth: null,
    })

    // Same-repo lookup (case-insensitive) authenticates only against api.github.com
    seenRequests.length = 0
    const sameRepoRes = await registry.execute('package-release-notes', {
      'package': '@nuxt/ui',
      'from-version': '3.0.0',
      'to-version': '4.0.0',
      'limit': 2,
    }, {
      repository: 'Nuxt/UI',
      workspaceDir: '/tmp',
      githubToken: 'ghs_secret_github_token_1234567890',
      fetch: mockFetch,
    })
    expect(sameRepoRes.ok).toBe(true)
    expect(seenRequests[0]).toEqual({ url: 'https://registry.npmjs.org/%40nuxt%2Fui', auth: null })
    expect(seenRequests[1]).toEqual({
      url: 'https://api.github.com/repos/nuxt/ui/releases?per_page=30',
      auth: 'Bearer ghs_secret_github_token_1234567890',
    })
    if (res.ok) {
      expect(res.output.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_CHARS)
      expect(res.output).not.toContain('ghp_1234567890abcdef')
      expect(res.output).not.toContain('ghs_secret_github_token_1234567890')
      const payload = JSON.parse(res.output) as {
        package: string
        latestVersion: string
        repository: string
        releases: Array<{ tagName: string, body: string }>
      }
      expect(payload.package).toBe('@nuxt/ui')
      expect(payload.latestVersion).toBe('4.0.0')
      expect(payload.repository).toBe('nuxt/ui')
      expect(payload.releases.map(r => r.tagName)).toEqual(['v4.0.0', 'v3.9.0'])
      expect(payload.releases[0]?.body).toContain('BREAKING: drop legacy prop.')
      expect(payload.releases[0]?.body).toContain('...[truncated]')
    }

    // 3. Refuses redirects to private IP / non-allowlisted hosts
    const redirectFetch: typeof globalThis.fetch = async () =>
      new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } })
    const blockedRedirect = await registry.execute('package-release-notes', { package: 'vitest' }, {
      repository: 'acme/widget',
      workspaceDir: '/tmp',
      fetch: redirectFetch,
    })
    expect(blockedRedirect.ok).toBe(false)
    if (!blockedRedirect.ok)
      expect(blockedRedirect.error).toContain('disallowed host')

    // 4. Ignores non-GitHub or lookalike repository URLs without calling api.github.com
    const lookalikeUrls: string[] = []
    const lookalikeFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      lookalikeUrls.push(url)
      return new Response(JSON.stringify({
        'name': 'lookalike-pkg',
        'dist-tags': { latest: '1.0.0' },
        'repository': { type: 'git', url: 'https://evil-github.com/owner/repo.git' },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const lookalikeRes = await registry.execute('package-release-notes', { package: 'lookalike-pkg' }, {
      repository: 'acme/widget',
      workspaceDir: '/tmp',
      fetch: lookalikeFetch,
    })
    expect(lookalikeRes.ok).toBe(true)
    expect(lookalikeUrls).toEqual(['https://registry.npmjs.org/lookalike-pkg'])
    if (lookalikeRes.ok) {
      const parsed = JSON.parse(lookalikeRes.output) as { repository?: string, releases: unknown[], note?: string }
      expect(parsed.repository).toBeUndefined()
      expect(parsed.releases).toEqual([])
      expect(parsed.note).toContain('does not reference a GitHub repository')
    }

    // 5. Falls back to /latest when full npm packument exceeds response byte cap
    const fallbackUrls: string[] = []
    const hugePackumentFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      fallbackUrls.push(url)
      if (url === 'https://registry.npmjs.org/huge-pkg') {
        return new Response('{}', {
          status: 200,
          headers: { 'content-length': String(10 * 1024 * 1024) },
        })
      }
      if (url === 'https://registry.npmjs.org/huge-pkg/latest') {
        return new Response(JSON.stringify({
          name: 'huge-pkg',
          version: '2.0.0',
          repository: { url: 'https://github.com/acme/huge-pkg.git' },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url === 'https://api.github.com/repos/acme/huge-pkg/releases?per_page=30') {
        return new Response(JSON.stringify([
          {
            tag_name: 'v2.0.0',
            name: 'v2.0.0',
            published_at: '2026-04-01T00:00:00Z',
            html_url: 'https://github.com/acme/huge-pkg/releases/tag/v2.0.0',
            prerelease: false,
            draft: false,
            body: 'Major rewrite.',
          },
        ]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('not found', { status: 404 })
    }
    const fallbackRes = await registry.execute('package-release-notes', { package: 'huge-pkg' }, {
      repository: 'acme/widget',
      workspaceDir: '/tmp',
      fetch: hugePackumentFetch,
    })
    expect(fallbackRes.ok).toBe(true)
    expect(fallbackUrls).toEqual([
      'https://registry.npmjs.org/huge-pkg',
      'https://registry.npmjs.org/huge-pkg/latest',
      'https://api.github.com/repos/acme/huge-pkg/releases?per_page=30',
    ])
  })
})

describe('declarative tool schemas, ergonomic definePulldTool, and scoped secrets', () => {
  it('parses camelCase and kebab-case args, preserves leading-zero strings, applies defaults, and rejects invalid inputs', () => {
    const schema = {
      issueId: { type: 'string' as const, required: true, description: 'Sentry issue ID.' },
      limit: { type: 'int' as const, min: 1, max: 50, default: 10 },
      includeEvents: { type: 'boolean' as const, default: false },
      state: { type: 'enum' as const, values: ['open', 'closed'] as const, default: 'open' },
    }

    // Kebab-case input with leading-zero string preserved
    const kebab = parseToolArgsWithSchema({ 'issue-id': '00123', 'limit': '25', 'include-events': 'true' }, schema)
    expect(kebab).toEqual({
      _tag: 'Ok',
      value: { issueId: '00123', limit: 25, includeEvents: true, state: 'open' },
    })

    // Numeric CLI-coerced value coerced back to string for type: 'string'
    const numericString = parseToolArgsWithSchema({ issueId: 98765 }, schema)
    expect(numericString).toEqual({
      _tag: 'Ok',
      value: { issueId: '98765', limit: 10, includeEvents: false, state: 'open' },
    })

    // Rejects missing required, out-of-range int, invalid enum, duplicate aliases, unknown flags
    expect(parseToolArgsWithSchema({}, schema)._tag).toBe('Err')
    expect(parseToolArgsWithSchema({ issueId: '1', limit: 99 }, schema)._tag).toBe('Err')
    expect(parseToolArgsWithSchema({ issueId: '1', state: 'invalid' }, schema)._tag).toBe('Err')
    expect(parseToolArgsWithSchema({ 'issueId': '1', 'issue-id': '2' }, schema)._tag).toBe('Err')
    expect(parseToolArgsWithSchema({ issueId: '1', bogusFlag: true }, schema)._tag).toBe('Err')
  })

  it('defaults access to read, auto-serializes plain JsonValue, catches thrown errors, scopes secrets, and flags validationError', async () => {
    const customTool = definePulldTool<{ issueId: string, limit: number }>({
      name: 'sentry-lookup',
      description: 'Lookup a Sentry issue.',
      args: {
        issueId: { type: 'string', required: true },
        limit: { type: 'int', min: 1, max: 20, default: 5 },
      },
      secrets: ['SENTRY_AUTH_TOKEN'],
      timeoutMs: 5_000,
      run: async (input, ctx) => ({
        issueId: input.issueId,
        limit: input.limit,
        hasSentry: Boolean(ctx.secrets?.SENTRY_AUTH_TOKEN),
        hasOther: Boolean(ctx.secrets?.OTHER_SECRET),
        leaked: `sntrys_${ctx.secrets?.SENTRY_AUTH_TOKEN ?? ''} other=super-other-secret`,
      }),
    })

    expect(customTool.access).toBe('read')
    expect(() => definePulldTool({
      name: 'bad-secret',
      description: 'Cannot request GITHUB_TOKEN.',
      secrets: ['GITHUB_TOKEN'],
      run: async () => 'ok',
    })).toThrow(/reserved/i)

    const throwingTool = definePulldTool({
      name: 'throw-test',
      description: 'Throws with secret value.',
      secrets: ['SENTRY_AUTH_TOKEN'],
      run: async (_input, ctx) => {
        throw new Error(`boom ${ctx.secrets?.SENTRY_AUTH_TOKEN}`)
      },
    })

    const registry = createPulldToolRegistry([customTool, throwingTool])

    // Validation error sets validationError: true without requiring secrets to exist
    const invalidRes = await registry.execute('sentry-lookup', {}, {
      repository: 'acme/widget',
      workspaceDir: '/tmp',
    })
    expect(invalidRes.ok).toBe(false)
    if (!invalidRes.ok) {
      expect(invalidRes.validationError).toBe(true)
      expect(invalidRes.error).toContain('issueId')
    }

    // Missing declared secret fails fast with validationError undefined
    const missingSecret = await registry.execute('sentry-lookup', { issueId: '00123' }, {
      repository: 'acme/widget',
      workspaceDir: '/tmp',
      env: {},
    })
    expect(missingSecret.ok).toBe(false)
    if (!missingSecret.ok) {
      expect(missingSecret.validationError).toBeUndefined()
      expect(missingSecret.error).toContain('SENTRY_AUTH_TOKEN')
    }

    // Scoped secret injection + auto-scrubbing of both declared and undeclared toolSecrets
    const okRes = await registry.execute('sentry-lookup', { 'issue-id': '00123' }, {
      repository: 'acme/widget',
      workspaceDir: '/tmp',
      env: {},
      toolSecrets: {
        SENTRY_AUTH_TOKEN: 'secret-sentry-value-9999',
        OTHER_SECRET: 'super-other-secret',
      },
    })
    expect(okRes.ok).toBe(true)
    if (okRes.ok) {
      const parsed = JSON.parse(okRes.output) as Record<string, unknown>
      expect(parsed.issueId).toBe('00123')
      expect(parsed.limit).toBe(5)
      expect(parsed.hasSentry).toBe(true)
      expect(parsed.hasOther).toBe(false)
      expect(okRes.output).not.toContain('secret-sentry-value-9999')
      expect(okRes.output).not.toContain('super-other-secret')
    }

    // Thrown error is caught cleanly and scrubs secret value
    const errRes = await registry.execute('throw-test', {}, {
      repository: 'acme/widget',
      workspaceDir: '/tmp',
      env: {},
      toolSecrets: { SENTRY_AUTH_TOKEN: 'secret-sentry-value-9999' },
    })
    expect(errRes.ok).toBe(false)
    if (!errRes.ok) {
      expect(errRes.validationError).toBeUndefined()
      expect(errRes.error).toContain('boom')
      expect(errRes.error).not.toContain('secret-sentry-value-9999')
    }

    // strictToolSecrets refuses env fallback when secret is absent from toolSecrets
    const strictBlocked = await registry.execute('sentry-lookup', { issueId: '1' }, {
      repository: 'acme/widget',
      workspaceDir: '/tmp',
      env: { SENTRY_AUTH_TOKEN: 'env-only-secret-1234' },
      strictToolSecrets: true,
    })
    expect(strictBlocked.ok).toBe(false)
    if (!strictBlocked.ok)
      expect(strictBlocked.error).toContain('SENTRY_AUTH_TOKEN')

    // Structured JSON outputs scrub secrets with quotes, backslashes, and newlines BEFORE JSON.stringify
    const trickySecret = 'my"secret\\with\nnewline-9999'
    const trickyTool = definePulldTool({
      name: 'tricky-json',
      description: 'Returns structured JSON containing a tricky secret.',
      secrets: ['TRICKY_SECRET'],
      run: async (_input, ctx) => ({
        nested: [{ raw: `prefix ${ctx.secrets?.TRICKY_SECRET ?? ''} suffix` }],
      }),
    })
    const trickyRegistry = createPulldToolRegistry([trickyTool])
    const trickyRes = await trickyRegistry.execute('tricky-json', {}, {
      repository: 'acme/widget',
      workspaceDir: '/tmp',
      toolSecrets: { TRICKY_SECRET: trickySecret },
      strictToolSecrets: true,
    })
    expect(trickyRes.ok).toBe(true)
    if (trickyRes.ok) {
      expect(trickyRes.output).not.toContain('my\\"secret')
      expect(trickyRes.output).not.toContain('newline-9999')
      expect(trickyRes.output).toContain('[REDACTED_PRIVATE]')
    }
  })
})
