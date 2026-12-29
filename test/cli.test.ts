import type { OnboardExecFn, OnboardExecOptions, OnboardRepoResult } from '../src/cli.ts'
import type { GitHubAppAuth } from '../src/github-auth.ts'
import type { SandboxProblem } from '../src/sandbox-help.ts'
import type { ServiceFs } from '../src/service.ts'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { parseCliArguments } from '../src/cli-arguments.ts'
import { runCli, runFleetDigest, runOnboardRepo } from '../src/cli.ts'
import { loadOrCreateE2eeKeyPair, resolveDefaultE2eeKeyPath } from '../src/crypto.ts'
import { startPulldDaemon } from '../src/daemon.ts'
import { DEFAULT_DAEMON_PROFILE } from '../src/profile.ts'
import { FLEET_NEEDS_YOU_MARKER, parseRepoPulldConfigYaml } from '../src/repo-policy.ts'
import { err, ok } from '../src/types.ts'
import { fleetOverview, fleetRevision, headSha } from './fixtures/fleet.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('cli init and digest commands', () => {
  it('keeps machine setup separate from connecting a repository with the login key', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-first-review-'))
    tempDirs.push(dir)
    const env = { HOME: dir, XDG_CONFIG_HOME: dir }
    const login = await loadOrCreateE2eeKeyPair(resolveDefaultE2eeKeyPath(env))
    if (login._tag === 'Err')
      throw new Error(login.error.message)
    const output: string[] = []
    const deps = {
      cwd: dir,
      env,
      drivers: [],
      stdout: (text: string) => output.push(text),
      stderr: (text: string) => output.push(text),
      exec: async () => { throw new Error('Unexpected command') },
    }
    expect(await runCli(['init', '--mode', 'review-only'], deps)).toBe(0)
    expect(existsSync(join(dir, '.github'))).toBe(false)
    output.length = 0
    expect(await runCli(['onboard', 'alice/demo', '--review-only', '--dir', '.', '--dry-run', '--json'], deps)).toBe(0)
    const preview = output.join('')
    const plan = JSON.parse(preview) as OnboardRepoResult
    expect(plan.variables).toEqual(expect.arrayContaining([
      { name: 'PULLD_RELAY_URL', value: 'https://relay.pulld.dev' },
      { name: 'PULLD_PUBLIC_KEY', value: login.value.keyPair.publicKey },
    ]))
    expect(preview).not.toContain(login.value.keyPair.privateKey)
    expect(existsSync(join(dir, '.github'))).toBe(false)
  })

  it('writes a workflow with explicit secrets when requested during init', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-cli-test-'))
    tempDirs.push(dir)

    const exitCode = await runCli(['init', '--with-workflow', '--force'], {
      cwd: dir,
      env: { HOME: dir, XDG_CONFIG_HOME: dir },
      stdout: () => {},
      stderr: () => {},
    })

    expect(exitCode).toBe(0)
    const workflowPath = join(dir, '.github', 'workflows', 'pulld.yml')
    const workflowText = await readFile(workflowPath, 'utf8')
    expect(workflowText).toContain('uses: harlan-zw/pulld/.github/workflows/pulld.yml@v0')
    expect(workflowText).not.toContain('secrets: inherit')

    const parsed = parseYaml(workflowText) as {
      on?: { pull_request?: { types?: string[] } }
      jobs?: { pulld?: { if?: string, uses?: string, secrets?: Record<string, string> } }
    }
    expect(parsed).toMatchObject({ name: 'Pull requests', jobs: { pulld: { name: 'review' } } })
    expect(parsed.on?.pull_request?.types).toContain('closed')
    expect(parsed.jobs?.pulld?.if).toContain('github.event.action != \'closed\'')
    expect(parsed.jobs?.pulld?.if).toContain('github.event.pull_request.merged == true')
    expect(parsed.jobs?.pulld?.uses).toBe('harlan-zw/pulld/.github/workflows/pulld.yml@v0')
    expect(parsed.jobs?.pulld?.secrets).toEqual({
      PULLD_APP_PRIVATE_KEY: `\${{ secrets.PULLD_APP_PRIVATE_KEY }}`,
      PULLD_GITHUB_TOKEN: `\${{ secrets.PULLD_GITHUB_TOKEN }}`,
      PULLD_LICENSE_KEY: `\${{ secrets.PULLD_LICENSE_KEY }}`,
    })

    const reusableText = await readFile(join(process.cwd(), '.github', 'workflows', 'pulld.yml'), 'utf8')
    const reusable = parseYaml(reusableText) as {
      jobs?: {
        'pulld'?: { if?: string }
        'retarget-stack'?: { if?: string }
      }
    }
    expect(reusable.jobs?.pulld?.if).toContain('github.event.action != \'closed\'')
    expect(reusable.jobs?.['retarget-stack']?.if).toContain('github.event.action == \'closed\'')
    expect(reusable.jobs?.['retarget-stack']?.if).toContain('github.event.pull_request.merged == true')
  })

  it('runs pulld digest --dry-run from env vars without mutating GitHub issues', async () => {
    const stdout: string[] = []
    const stderr: string[] = []
    const requests: string[] = []

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      requests.push(`${method} ${url}`)

      if (url.endsWith('/user'))
        return jsonResponse({ message: 'Resource not accessible by integration' }, 403)
      if (url.endsWith('/repos/harlan-zw/pulld/contents/.pulld.yaml'))
        return jsonResponse({ message: 'Not Found' }, 404)
      if (url.includes('/repos/harlan-zw/pulld/pulls?state=open'))
        return jsonResponse([])
      if (url.includes('/repos/harlan-zw/pulld/issues?state=open'))
        return jsonResponse([])
      return jsonResponse({ message: `Unexpected ${method} ${url}` }, 500)
    }

    const code = await runCli(['digest', '--dry-run'], {
      env: {
        PULLD_FLEET_REPOS: 'harlan-zw/pulld',
        GITHUB_REPOSITORY: 'harlan-zw/pulld',
        GITHUB_TOKEN: 'ghs_test_token',
      },
      stdout: chunk => stdout.push(chunk),
      stderr: chunk => stderr.push(chunk),
      fetch: mockFetch,
    })

    expect(code).toBe(0)
    expect(stderr.join('')).toBe('')
    expect(stdout.join('')).toContain(FLEET_NEEDS_YOU_MARKER)
    expect(stdout.join('')).toContain('Queue clear')
    expect(requests.some(entry => entry.startsWith('POST ') || entry.startsWith('PATCH '))).toBe(false)
  })

  it('prints usage for pulld digest --help and rejects invalid flags or app ids', async () => {
    const helpOut: string[] = []
    const helpCode = await runCli(['digest', '--help'], {
      stdout: chunk => helpOut.push(chunk),
      stderr: () => {},
    })
    expect(helpCode).toBe(0)
    expect(helpOut.join('')).toContain('pulld digest')

    const errOut: string[] = []
    const badFlagCode = await runCli(['digest', '--unknown'], {
      stdout: () => {},
      stderr: chunk => errOut.push(chunk),
    })
    expect(badFlagCode).toBe(1)
    expect(errOut.join('')).toContain('Unknown option')

    const appErrOut: string[] = []
    const badAppIdCode = await runCli(['digest', '--dry-run'], {
      env: {
        PULLD_FLEET_REPOS: 'harlan-zw/pulld',
        PULLD_APP_ID: 'not-a-number',
      },
      stdout: () => {},
      stderr: chunk => appErrOut.push(chunk),
    })
    expect(badAppIdCode).toBe(1)
    expect(appErrOut.join('')).toContain('PULLD_APP_ID')
  })

  it('falls back to GITHUB_TOKEN for read requests when appAuth fails on a non-installed public repo while keeping writes strict', async () => {
    const authHeadersByPath = new Map<string, string | null>()
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const headers = new Headers(init?.headers)
      authHeadersByPath.set(`${init?.method ?? 'GET'} ${url.pathname}`, headers.get('authorization'))

      if (url.pathname.endsWith('/contents/.pulld.yaml'))
        return jsonResponse({ message: 'Not Found' }, 404)
      if (url.pathname === '/repos/harlan-zw/pulld/pulls')
        return jsonResponse([])
      if (url.pathname === '/repos/harlan-zw/pulld/issues')
        return jsonResponse([])
      if (url.pathname === '/repos/nuxt-modules/robots/pulls') {
        return jsonResponse([{
          number: 77,
          title: 'Fix sitemap robots directive',
          html_url: 'https://github.com/nuxt-modules/robots/pull/77',
          draft: false,
          ...fleetRevision('nuxt-modules/robots'),
        }])
      }
      if (url.pathname === '/repos/nuxt-modules/robots/rules/branches/main')
        return jsonResponse([{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci / test' }] } }])
      if (url.pathname === '/repos/nuxt-modules/robots/branches/main')
        return jsonResponse({ protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } } })
      if (url.pathname === `/repos/nuxt-modules/robots/commits/${headSha}/check-runs`)
        return jsonResponse({ total_count: 1, check_runs: [{ name: 'ci / test', status: 'completed', conclusion: 'success' }] })
      if (url.pathname === `/repos/nuxt-modules/robots/commits/${headSha}/status`)
        return jsonResponse({ statuses: [] })
      if (url.pathname === '/repos/nuxt-modules/robots/pulls/77/files')
        return jsonResponse([{ filename: '.github/workflows/ci.yml', status: 'modified', additions: 10, deletions: 2 }])
      if (url.pathname === '/repos/nuxt-modules/robots/issues/77/comments') {
        return jsonResponse([{
          id: 7701,
          user: { login: 'github-actions[bot]' },
          author_association: 'NONE',
          body: fleetOverview(77, 90),
        }])
      }
      if (url.pathname === '/repos/nuxt-modules/robots/issues')
        return jsonResponse([])
      return jsonResponse({ message: `Unexpected ${init?.method ?? 'GET'} ${url.pathname}` }, 500)
    }

    const appAuth: GitHubAppAuth = {
      appId: 4579275,
      invalidate: () => {},
      identity: async () => ok({ id: 4579275, slug: 'harlan-github-agent' }),
      token: async (repository) => {
        if (repository === 'harlan-zw/pulld') {
          return ok({
            token: 'ghs_app_pulld_token',
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            installationId: 153392988,
          })
        }
        return err({ _tag: 'Permanent', message: 'GitHub returned HTTP 404.' })
      },
    }

    const result = await runFleetDigest({
      repos: ['harlan-zw/pulld', 'nuxt-modules/robots'],
      digestRepo: 'harlan-zw/pulld',
      appAuth,
      token: 'ghs_fallback_github_token',
      dryRun: true,
      fetch: mockFetch,
    })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return
    expect(result.value.warnings).toEqual([])
    expect(result.value.needsYouPrs).toHaveLength(1)
    expect(result.value.needsYouPrs[0]?.repo).toBe('nuxt-modules/robots')
    expect(result.value.needsYouPrs[0]?.prNumber).toBe(77)
    expect(authHeadersByPath.get('GET /repos/harlan-zw/pulld/pulls')).toBe('Bearer ghs_app_pulld_token')
    expect(authHeadersByPath.get('GET /repos/nuxt-modules/robots/pulls')).toBe('Bearer ghs_fallback_github_token')
    expect(authHeadersByPath.get('GET /repos/nuxt-modules/robots/pulls/77/files')).toBe('Bearer ghs_fallback_github_token')
    expect(authHeadersByPath.get('GET /repos/nuxt-modules/robots/issues')).toBe('Bearer ghs_fallback_github_token')

    // Write operations on the digest repository must still require the App token and not fall back to GITHUB_TOKEN.
    const writeFail = await runFleetDigest({
      repos: ['nuxt-modules/robots'],
      digestRepo: 'nuxt-modules/robots',
      appAuth,
      token: 'ghs_fallback_github_token',
      dryRun: false,
      fetch: mockFetch,
    })
    expect(writeFail._tag).toBe('Err')
    if (writeFail._tag === 'Err')
      expect(writeFail.error.message).toContain('HTTP 404')
  })
})

interface RecordedExecCall {
  command: string
  args: readonly string[]
  options: OnboardExecOptions | undefined
}

describe('cli onboard command', () => {
  it('validates repo, relay URL, ai-policy URL, app ID, preset, and CLI arguments', async () => {
    const badRepo = await runOnboardRepo({
      repo: 'not-a-valid-repo',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      dryRun: true,
    })
    expect(badRepo._tag).toBe('Err')

    const httpRelay = await runOnboardRepo({
      repo: 'harlan-zw/pulld',
      relayUrl: 'http://pulld-relay.example.workers.dev',
      dryRun: true,
    })
    expect(httpRelay._tag).toBe('Err')

    const credRelay = await runOnboardRepo({
      repo: 'harlan-zw/pulld',
      relayUrl: 'https://user:pass@pulld-relay.example.workers.dev',
      dryRun: true,
    })
    expect(credRelay._tag).toBe('Err')

    const badPolicy = await runOnboardRepo({
      repo: 'harlan-zw/pulld',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      aiPolicyUrl: 'http://harlanzw.com/blog/ai-in-open-source',
      dryRun: true,
    })
    expect(badPolicy._tag).toBe('Err')

    const badPreset = await runOnboardRepo({
      repo: 'harlan-zw/pulld',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      preset: 'turbo',
      dryRun: true,
    })
    expect(badPreset._tag).toBe('Err')

    const badAppId = await runOnboardRepo({
      repo: 'harlan-zw/pulld',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      appId: '0',
      dryRun: true,
    })
    expect(badAppId._tag).toBe('Err')

    const helpOut: string[] = []
    const helpCode = await runCli(['onboard', '--help'], {
      stdout: chunk => helpOut.push(chunk),
      stderr: () => {},
    })
    expect(helpCode).toBe(0)
    expect(helpOut.join('')).toContain('pulld onboard')

    const missingRepoErr: string[] = []
    expect(await runCli(['onboard', '--relay-url', 'https://relay.example.com'], {
      stdout: () => {},
      stderr: chunk => missingRepoErr.push(chunk),
    })).toBe(1)
    expect(missingRepoErr.join('')).toContain('<owner/repo>')

    const missingRelayErr: string[] = []
    expect(await runCli(['onboard', 'harlan-zw/pulld'], {
      env: {},
      stdout: () => {},
      stderr: chunk => missingRelayErr.push(chunk),
    })).toBe(1)
    expect(missingRelayErr.join('')).toContain('--relay-url')

    const unknownFlagErr: string[] = []
    expect(await runCli(['onboard', 'harlan-zw/pulld', '--relay-url', 'https://relay.example.com', '--nope'], {
      stdout: () => {},
      stderr: chunk => unknownFlagErr.push(chunk),
    })).toBe(1)
    expect(unknownFlagErr.join('')).toContain('Unknown option')

    const extraPosErr: string[] = []
    expect(await runCli(['onboard', 'harlan-zw/pulld', 'extra/repo', '--relay-url', 'https://relay.example.com'], {
      stdout: () => {},
      stderr: chunk => extraPosErr.push(chunk),
    })).toBe(1)
    expect(extraPosErr.join('')).toContain('Unexpected argument')
  })

  it('plans variables, secrets, and workspace files in --dry-run without calling gh or writing files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-onboard-dry-'))
    tempDirs.push(dir)

    let execCalled = false
    let readCalled = false
    const stdout: string[] = []
    const stderr: string[] = []

    const code = await runCli([
      'onboard',
      'harlan-zw/pulld',
      '--relay-url',
      'https://pulld-relay.example.workers.dev/',
      '--app-id',
      '424242',
      '--app-private-key-file',
      '/secure/app.pem',
      '--ai-policy-url',
      'https://harlanzw.com/blog/ai-in-open-source',
      '--preset',
      'strict',
      '--pr-conformance',
      '--dir',
      dir,
      '--dry-run',
      '--json',
    ], {
      stdout: chunk => stdout.push(chunk),
      stderr: chunk => stderr.push(chunk),
      exec: async () => {
        execCalled = true
        return { exitCode: 0, stdout: '', stderr: '' }
      },
      readFile: async () => {
        readCalled = true
        return 'SHOULD_NOT_BE_READ'
      },
    })

    expect(code).toBe(0)
    expect(stderr.join('')).toBe('')
    expect(execCalled).toBe(false)
    expect(readCalled).toBe(false)
    expect(existsSync(join(dir, '.pulld.yaml'))).toBe(false)

    const parsed = JSON.parse(stdout.join('')) as OnboardRepoResult
    expect(parsed.action).toBe('dry_run')
    expect(parsed.repo).toBe('harlan-zw/pulld')
    expect(parsed.variables).toEqual([
      { name: 'PULLD_RELAY_URL', value: 'https://pulld-relay.example.workers.dev' },
      { name: 'PULLD_APP_ID', value: '424242' },
      { name: 'PULLD_AI_POLICY_URL', value: 'https://harlanzw.com/blog/ai-in-open-source' },
    ])
    expect(parsed.secrets).toEqual([
      { name: 'PULLD_APP_PRIVATE_KEY', sourceFile: '/secure/app.pem' },
    ])
    expect(parsed.plannedFiles.map(file => file.relativePath)).toEqual([
      join('.github', 'workflows', 'pulld.yml'),
      join('.github', 'workflows', 'pulld-automations.yml'),
      '.pulld.yaml',
    ])
    expect(parsed.writtenFiles).toEqual([])
  })

  it('sets variables via gh, pipes secrets strictly over stdin without leaking, and writes valid workflows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-onboard-apply-'))
    tempDirs.push(dir)

    const secretPem = '-----BEGIN RSA PRIVATE KEY-----\nSUPER_SECRET_PEM_PAYLOAD_987654321\n-----END RSA PRIVATE KEY-----'
    const secretToken = 'ghp_SUPER_SECRET_TOKEN_VALUE_123456789'
    const calls: RecordedExecCall[] = []
    const mockExec: OnboardExecFn = async (command, args, options) => {
      calls.push({ command, args: [...args], options })
      return { exitCode: 0, stdout: '', stderr: '' }
    }

    const stdout: string[] = []
    const stderr: string[] = []

    const code = await runCli([
      'onboard',
      'harlan-zw/example-pkg',
      '--relay-url=https://pulld-relay.example.workers.dev/',
      '--app-id=123456',
      '--app-private-key-file',
      '/secrets/app.pem',
      '--github-token-file',
      '/secrets/token.txt',
      '--ai-policy-url',
      'https://harlanzw.com/blog/ai-in-open-source',
      '--preset',
      'strict',
      '--pr-conformance',
      '--dir',
      dir,
    ], {
      stdout: chunk => stdout.push(chunk),
      stderr: chunk => stderr.push(chunk),
      exec: mockExec,
      readFile: async (filePath) => {
        if (filePath === '/secrets/app.pem')
          return `${secretPem}\n`
        if (filePath === '/secrets/token.txt')
          return `${secretToken}\n`
        throw new Error(`Unexpected file read: ${filePath}`)
      },
    })

    expect(code).toBe(0)
    expect(stderr.join('')).toBe('')
    const combinedOutput = stdout.join('')
    expect(combinedOutput).not.toContain('SUPER_SECRET_PEM_PAYLOAD_987654321')
    expect(combinedOutput).not.toContain(secretToken)

    expect(calls.map(c => [c.command, ...c.args])).toEqual([
      ['gh', 'variable', 'set', 'PULLD_RELAY_URL', '--body', 'https://pulld-relay.example.workers.dev', '-R', 'harlan-zw/example-pkg'],
      ['gh', 'variable', 'set', 'PULLD_APP_ID', '--body', '123456', '-R', 'harlan-zw/example-pkg'],
      ['gh', 'variable', 'set', 'PULLD_AI_POLICY_URL', '--body', 'https://harlanzw.com/blog/ai-in-open-source', '-R', 'harlan-zw/example-pkg'],
      ['gh', 'secret', 'set', 'PULLD_APP_PRIVATE_KEY', '-R', 'harlan-zw/example-pkg'],
      ['gh', 'secret', 'set', 'PULLD_GITHUB_TOKEN', '-R', 'harlan-zw/example-pkg'],
    ])

    // Secrets must NEVER appear on argv and MUST be piped over stdin.
    for (const call of calls) {
      const joinedArgs = call.args.join(' ')
      expect(joinedArgs).not.toContain('SUPER_SECRET_PEM_PAYLOAD_987654321')
      expect(joinedArgs).not.toContain(secretToken)
    }
    expect(calls[3]?.options?.input).toBe(secretPem)
    expect(calls[4]?.options?.input).toBe(secretToken)

    const pulldWorkflowText = await readFile(join(dir, '.github', 'workflows', 'pulld.yml'), 'utf8')
    expect(pulldWorkflowText).not.toContain('secrets: inherit')
    const pulldWorkflow = parseYaml(pulldWorkflowText) as {
      concurrency?: { group?: string }
      jobs?: { pulld?: { if?: string, uses?: string, secrets?: Record<string, string> } }
    }
    expect(pulldWorkflow.concurrency?.group).toContain('pulld-')
    expect(pulldWorkflow.jobs?.pulld?.uses).toBe('harlan-zw/pulld/.github/workflows/pulld.yml@v0')
    expect(pulldWorkflow.jobs?.pulld?.secrets).toEqual({
      PULLD_APP_PRIVATE_KEY: `\${{ secrets.PULLD_APP_PRIVATE_KEY }}`,
      PULLD_GITHUB_TOKEN: `\${{ secrets.PULLD_GITHUB_TOKEN }}`,
      PULLD_LICENSE_KEY: `\${{ secrets.PULLD_LICENSE_KEY }}`,
    })
    expect(pulldWorkflow.jobs?.pulld?.if).toContain('!github.event.pull_request.draft')
    expect(pulldWorkflow.jobs?.pulld?.if).toContain('issue_comment')
    expect(pulldWorkflow.jobs?.pulld?.if).toContain('pull_request_review_comment')
    expect(pulldWorkflow.jobs?.pulld?.if).toContain('PULLD_BOT_HANDLE')
    expect(pulldWorkflow.jobs?.pulld?.if).toContain('PULLD_APP_ID')
    expect(pulldWorkflow.jobs?.pulld?.if).toContain('<!-- pulld:state:')

    // pulld-commands.yml is opt-in via --fork-commands
    expect(existsSync(join(dir, '.github', 'workflows', 'pulld-commands.yml'))).toBe(false)

    const automationsWorkflowText = await readFile(join(dir, '.github', 'workflows', 'pulld-automations.yml'), 'utf8')
    expect(automationsWorkflowText).not.toContain('secrets: inherit')
    const automationsWorkflow = parseYaml(automationsWorkflowText) as {
      jobs?: { automation?: { uses?: string, secrets?: Record<string, string> } }
    }
    expect(automationsWorkflow.jobs?.automation?.uses).toBe('harlan-zw/pulld/.github/workflows/automations.yml@v0')
    expect(automationsWorkflow.jobs?.automation?.secrets).toEqual({
      PULLD_APP_PRIVATE_KEY: `\${{ secrets.PULLD_APP_PRIVATE_KEY }}`,
      PULLD_GITHUB_TOKEN: `\${{ secrets.PULLD_GITHUB_TOKEN }}`,
    })

    const pulldConfigRaw = await readFile(join(dir, '.pulld.yaml'), 'utf8')
    const parsedConfig = parseRepoPulldConfigYaml(pulldConfigRaw)
    expect(parsedConfig._tag).toBe('Ok')
    if (parsedConfig._tag === 'Ok') {
      expect(parsedConfig.value.policy.preset).toBe('strict')
      expect(parsedConfig.value.prConformance).toBe(true)
    }

    // Re-running without --force skips existing files; --force overwrites them.
    await writeFile(join(dir, '.pulld.yaml'), 'preset: frugal\n', 'utf8')
    const skippedRes = await runOnboardRepo({
      repo: 'harlan-zw/example-pkg',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      preset: 'rapid',
      dir,
      exec: mockExec,
    })
    expect(skippedRes._tag).toBe('Ok')
    if (skippedRes._tag === 'Ok') {
      expect(skippedRes.value.writtenFiles).toEqual([])
      expect(skippedRes.value.skippedFiles).toHaveLength(3)
    }
    expect(await readFile(join(dir, '.pulld.yaml'), 'utf8')).toBe('preset: frugal\n')

    const forcedRes = await runOnboardRepo({
      repo: 'harlan-zw/example-pkg',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      preset: 'rapid',
      dir,
      force: true,
      exec: mockExec,
    })
    expect(forcedRes._tag).toBe('Ok')
    if (forcedRes._tag === 'Ok') {
      expect(forcedRes.value.writtenFiles).toHaveLength(3)
      expect(forcedRes.value.skippedFiles).toEqual([])
    }
    expect(await readFile(join(dir, '.pulld.yaml'), 'utf8')).toBe('preset: rapid\n')

    // Opt-in --fork-commands generates pulld-commands.yml and --bot-handle sets PULLD_BOT_HANDLE
    const forkStdout: string[] = []
    const forkStderr: string[] = []
    const forkCode = await runCli([
      'onboard',
      'harlan-zw/example-pkg',
      '--relay-url',
      'https://pulld-relay.example.workers.dev',
      '--bot-handle',
      '@harlan-github-agent[bot]',
      '--fork-commands',
      '--dir',
      dir,
    ], {
      stdout: chunk => forkStdout.push(chunk),
      stderr: chunk => forkStderr.push(chunk),
      exec: mockExec,
    })
    expect(forkCode).toBe(0)
    expect(forkStderr.join('')).toBe('')
    expect(calls.some(c => c.args.join(' ') === 'variable set PULLD_BOT_HANDLE --body harlan-github-agent -R harlan-zw/example-pkg')).toBe(true)
    const commandsWorkflowText = await readFile(join(dir, '.github', 'workflows', 'pulld-commands.yml'), 'utf8')
    expect(commandsWorkflowText).not.toContain('secrets: inherit')
    expect(commandsWorkflowText).toContain('pull_request_target')
    const commandsWorkflow = parseYaml(commandsWorkflowText) as {
      jobs?: { command?: { uses?: string, secrets?: Record<string, string> } }
    }
    expect(commandsWorkflow.jobs?.command?.uses).toBe('harlan-zw/pulld/.github/workflows/run-fork-review.yml@v0')
    expect(commandsWorkflow.jobs?.command?.secrets).toEqual({
      PULLD_APP_PRIVATE_KEY: `\${{ secrets.PULLD_APP_PRIVATE_KEY }}`,
      PULLD_GITHUB_TOKEN: `\${{ secrets.PULLD_GITHUB_TOKEN }}`,
      PULLD_LICENSE_KEY: `\${{ secrets.PULLD_LICENSE_KEY }}`,
    })
  })

  it('skips workflow and config generation when --vars-only is set', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-onboard-vars-only-'))
    tempDirs.push(dir)

    const calls: RecordedExecCall[] = []
    const res = await runOnboardRepo({
      repo: 'harlan-zw/example-pkg',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      varsOnly: true,
      dir,
      exec: async (command, args, options) => {
        calls.push({ command, args: [...args], options })
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    })

    expect(res._tag).toBe('Ok')
    if (res._tag === 'Ok') {
      expect(res.value.plannedFiles).toEqual([])
      expect(res.value.writtenFiles).toEqual([])
    }
    expect(calls).toHaveLength(1)
    expect(existsSync(join(dir, '.pulld.yaml'))).toBe(false)
    expect(existsSync(join(dir, '.github', 'workflows', 'pulld.yml'))).toBe(false)
  })

  it('fails fast on unreadable or empty secret files and redacts secrets if gh stderr echoes them', async () => {
    let execCalled = false
    const missingFileRes = await runOnboardRepo({
      repo: 'harlan-zw/example-pkg',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      githubTokenFile: '/missing/token.txt',
      readFile: async () => {
        throw new Error('ENOENT')
      },
      exec: async () => {
        execCalled = true
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    })
    expect(missingFileRes._tag).toBe('Err')
    expect(execCalled).toBe(false)

    const emptyFileRes = await runOnboardRepo({
      repo: 'harlan-zw/example-pkg',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      githubTokenFile: '/empty/token.txt',
      readFile: async () => '   \n  ',
      exec: async () => {
        execCalled = true
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    })
    expect(emptyFileRes._tag).toBe('Err')
    expect(execCalled).toBe(false)

    const leakedSecret = 'ghp_SENSITIVE_TOKEN_NEVER_ECHO_999'
    const ghFailRes = await runOnboardRepo({
      repo: 'harlan-zw/example-pkg',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      githubTokenFile: '/valid/token.txt',
      readFile: async () => leakedSecret,
      exec: async (_command, args) => {
        if (args[0] === 'secret')
          return { exitCode: 1, stdout: '', stderr: `invalid secret value: ${leakedSecret}` }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    })
    expect(ghFailRes._tag).toBe('Err')
    if (ghFailRes._tag === 'Err') {
      expect(ghFailRes.error.message).not.toContain(leakedSecret)
      expect(ghFailRes.error.message).toContain('[REDACTED]')
    }
  })

  it('supports pulld collect and pulld tool CLI subcommands with loopback enforcement', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-collect-cli-'))
    tempDirs.push(dir)
    const outPath = join(dir, 'context.json')

    let collectStdout = ''
    const collectCode = await runCli(
      ['collect', 'stale-prs', '--repo', 'harlan-zw/pulld', '--out', outPath, '--json'],
      {
        cwd: dir,
        env: { GH_TOKEN: 'ghs_test_token' },
        stdout: (chunk) => {
          collectStdout += chunk
        },
        stderr: () => {},
        toolExec: async () => ({
          exitCode: 0,
          stdout: JSON.stringify([
            {
              number: 5,
              title: 'Open PR',
              author: { login: 'harlan-zw' },
              isDraft: false,
              createdAt: '2026-12-01T00:00:00Z',
              updatedAt: '2026-12-02T00:00:00Z',
              headRefName: 'feat/x',
              baseRefName: 'main',
              url: 'https://github.com/harlan-zw/pulld/pull/5',
            },
          ]),
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
        }),
      },
    )

    expect(collectCode).toBe(0)
    const written = JSON.parse(await readFile(outPath, 'utf8')) as { routine: string, openPullRequests: Array<{ number: number }> }
    expect(written.routine).toBe('stale-prs')
    expect(written.openPullRequests[0]?.number).toBe(5)
    expect(JSON.parse(collectStdout)).toEqual(written)

    // pulld tool rejects non-loopback broker URLs
    let toolErr = ''
    const badHostCode = await runCli(['tool', 'list', '--json'], {
      env: {
        PULLD_TOOL_BROKER_URL: 'https://evil.example.com',
        PULLD_TOOL_TOKEN: 'secret-token',
      },
      stdout: () => {},
      stderr: (chunk) => {
        toolErr += chunk
      },
    })
    expect(badHostCode).toBe(1)
    expect(toolErr).toContain('loopback')

    // pulld tool list and pulld tool <name> --run-id 42 --json work against local broker
    const brokerRequests: Array<{ url: string, auth: string | null, body: unknown }> = []
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = new Headers(init?.headers)
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      brokerRequests.push({ url, auth: headers.get('authorization'), body })
      if (url.endsWith('/tools'))
        return jsonResponse({ ok: true, tools: ['ci-run-log', 'pr-list'] })
      return jsonResponse({ ok: true, output: 'failed test output' })
    }

    let listOut = ''
    const listCode = await runCli(['tool', 'list', '--json'], {
      env: {
        PULLD_TOOL_BROKER_URL: 'http://127.0.0.1:43210',
        PULLD_TOOL_TOKEN: 'tok123',
      },
      fetch: mockFetch,
      stdout: (chunk) => {
        listOut += chunk
      },
      stderr: () => {},
    })
    expect(listCode).toBe(0)
    expect(JSON.parse(listOut)).toEqual({ ok: true, tools: ['ci-run-log', 'pr-list'] })

    let callOut = ''
    const callCode = await runCli(['tool', 'ci-run-log', '--run-id', '42', '--json'], {
      env: {
        PULLD_TOOL_BROKER_URL: 'http://127.0.0.1:43210',
        PULLD_TOOL_TOKEN: 'tok123',
      },
      fetch: mockFetch,
      stdout: (chunk) => {
        callOut += chunk
      },
      stderr: () => {},
    })
    expect(callCode).toBe(0)
    expect(JSON.parse(callOut)).toEqual({ ok: true, tool: 'ci-run-log', output: 'failed test output' })
    expect(brokerRequests[1]?.auth).toBe('Bearer tok123')
    expect(brokerRequests[1]?.body).toEqual({ tool: 'ci-run-log', args: { runId: 42 } })

    // Human stdout mode (without --json) wraps tool output as untrusted XML
    let humanOut = ''
    const humanCode = await runCli(['tool', 'ci-run-log', '--run-id', '42'], {
      env: {
        PULLD_TOOL_BROKER_URL: 'http://127.0.0.1:43210',
        PULLD_TOOL_TOKEN: 'tok123',
      },
      fetch: mockFetch,
      stdout: (chunk) => {
        humanOut += chunk
      },
      stderr: () => {},
    })
    expect(humanCode).toBe(0)
    expect(humanOut).toBe('<tool_output tool="ci-run-log" untrusted="true">\nfailed test output\n</tool_output>\n')

    // Unix domain socket transport via PULLD_TOOL_SOCKET works without PULLD_TOOL_BROKER_URL
    if (process.platform !== 'win32') {
      const sockDir = await mkdtemp(join(tmpdir(), 'pulld-cli-sock-'))
      tempDirs.push(sockDir)
      const socketPath = join(sockDir, 'tool-broker.sock')
      const unixBroker = createServer((req, res) => {
        const auth = req.headers.authorization
        if (auth !== 'Bearer unix-tok-99') {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'Unauthorized.' }))
          return
        }
        if (req.url === '/tools') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, tools: ['pr-list'] }))
          return
        }
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { tool: string, args: Record<string, unknown> }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, output: `unix:${parsed.tool}:${JSON.stringify(parsed.args)}` }))
        })
      })
      await new Promise<void>(resolveListen => unixBroker.listen(socketPath, resolveListen))
      try {
        let unixListOut = ''
        const unixListCode = await runCli(['tool', 'list', '--json'], {
          env: {
            PULLD_TOOL_SOCKET: socketPath,
            PULLD_TOOL_TOKEN: 'unix-tok-99',
          },
          stdout: (chunk) => {
            unixListOut += chunk
          },
          stderr: () => {},
        })
        expect(unixListCode).toBe(0)
        expect(JSON.parse(unixListOut)).toEqual({ ok: true, tools: ['pr-list'] })

        let unixCallOut = ''
        const unixCallCode = await runCli(['tool', 'pr-list', '--state', 'open'], {
          env: {
            PULLD_TOOL_SOCKET: socketPath,
            PULLD_TOOL_TOKEN: 'unix-tok-99',
          },
          stdout: (chunk) => {
            unixCallOut += chunk
          },
          stderr: () => {},
        })
        expect(unixCallCode).toBe(0)
        expect(unixCallOut).toBe('<tool_output tool="pr-list" untrusted="true">\nunix:pr-list:{"state":"open"}\n</tool_output>\n')
      }
      finally {
        await new Promise<void>(resolveClose => unixBroker.close(() => resolveClose()))
      }
    }
  })

  it('supports formatted pulld tool list, per-tool --help, leading-zero string args, and --local developer testing', async () => {
    const descriptors = [
      {
        name: 'sentry-issue',
        description: 'Fetch one Sentry issue.',
        args: {
          issueId: { type: 'string' as const, required: true, description: 'Sentry issue ID.' },
          limit: { type: 'int' as const, min: 1, max: 50, default: 10, description: 'Max events.' },
        },
      },
      {
        name: 'pr-list',
        description: 'List pull requests.',
        args: {
          state: { type: 'enum' as const, values: ['open', 'closed', 'all'] as const, default: 'open' },
        },
      },
    ]

    const calls: Array<{ url: string, body: unknown }> = []
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, body })
      if (url.endsWith('/tools'))
        return jsonResponse({ ok: true, tools: ['sentry-issue', 'pr-list'], descriptors })
      return jsonResponse({ ok: true, output: JSON.stringify(body) })
    }

    const brokerEnv = {
      PULLD_TOOL_BROKER_URL: 'http://127.0.0.1:43210',
      PULLD_TOOL_TOKEN: 'tok-disc',
    }

    // 1. Formatted table for `pulld tool list`
    let tableOut = ''
    const tableCode = await runCli(['tool', 'list'], {
      env: brokerEnv,
      fetch: mockFetch,
      stdout: (chunk) => {
        tableOut += chunk
      },
      stderr: () => {},
    })
    expect(tableCode).toBe(0)
    expect(tableOut).toContain('sentry-issue --issue-id <string> [--limit <int>]')
    expect(tableOut).toContain('Fetch one Sentry issue.')
    expect(tableOut).toContain('pr-list [--state <open|closed|all>]')

    // 2. Per-tool `--help` prints descriptor usage instead of global CLI_HELP_TEXT
    let helpOut = ''
    const helpCode = await runCli(['tool', 'sentry-issue', '--help'], {
      env: brokerEnv,
      fetch: mockFetch,
      stdout: (chunk) => {
        helpOut += chunk
      },
      stderr: () => {},
    })
    expect(helpCode).toBe(0)
    expect(helpOut).toContain('Usage: pulld tool sentry-issue --issue-id <string> [--limit <int>] [--json]')
    expect(helpOut).toContain('--issue-id')
    expect(helpOut).toContain('required')
    expect(helpOut).toContain('default: 10')
    expect(helpOut).toContain('min: 1, max: 50')
    expect(helpOut).not.toContain('pulld onboard')

    // 3. Leading-zero numeric string `--issue-id 00123` is preserved as string "00123"
    let callOut = ''
    const callCode = await runCli(['tool', 'sentry-issue', '--issue-id', '00123', '--limit', '5', '--json'], {
      env: brokerEnv,
      fetch: mockFetch,
      stdout: (chunk) => {
        callOut += chunk
      },
      stderr: () => {},
    })
    expect(callCode).toBe(0)
    expect(calls[calls.length - 1]?.body).toEqual({
      tool: 'sentry-issue',
      args: { issueId: '00123', limit: 5 },
    })
    expect(JSON.parse(callOut).ok).toBe(true)

    // 4. Local developer mode: `--local --tools <path> --env-file <path>` runs through real registry + scrubber
    const localDir = await mkdtemp(join(tmpdir(), 'pulld-cli-local-tool-'))
    tempDirs.push(localDir)
    await writeFile(
      join(localDir, 'local-tool.ts'),
      `export const tools = {
  'local-echo': {
    description: 'Echoes an ID and confirms scoped secret without leaking it.',
    args: {
      issueId: { type: 'string', required: true, description: 'String ID.' },
    },
    secrets: ['DEMO_API_TOKEN'],
    async run(args: { issueId: string }, ctx: { secrets?: Readonly<Record<string, string>> }) {
      return {
        issueId: args.issueId,
        tokenPresent: Boolean(ctx.secrets?.DEMO_API_TOKEN),
        leakedAttempt: 'secret=' + (ctx.secrets?.DEMO_API_TOKEN ?? ''),
        parentGhLeak: process.env.GITHUB_TOKEN ?? null,
      }
    },
  },
}
`,
      'utf8',
    )
    await writeFile(join(localDir, '.env.tools'), 'DEMO_API_TOKEN=super-local-secret-8888\n', 'utf8')

    let localListOut = ''
    const localListCode = await runCli(['tool', 'list', '--local', '--tools', 'local-tool.ts', '--json'], {
      cwd: localDir,
      env: { PATH: process.env.PATH },
      stdout: (chunk) => {
        localListOut += chunk
      },
      stderr: () => {},
    })
    expect(localListCode).toBe(0)
    const parsedLocalList = JSON.parse(localListOut) as { ok: boolean, tools: string[] }
    expect(parsedLocalList.ok).toBe(true)
    expect(parsedLocalList.tools).toContain('ci-run-log')
    expect(parsedLocalList.tools).toContain('local-echo')

    let localHelpOut = ''
    const localHelpCode = await runCli(['tool', 'local-echo', '-h', '--local', '--tools', 'local-tool.ts'], {
      cwd: localDir,
      env: { PATH: process.env.PATH },
      stdout: (chunk) => {
        localHelpOut += chunk
      },
      stderr: () => {},
    })
    expect(localHelpCode).toBe(0)
    expect(localHelpOut).toContain('Usage: pulld tool local-echo --issue-id <string> [--json]')

    let localRunOut = ''
    const localRunCode = await runCli(
      ['tool', 'local-echo', '--local', '--tools', 'local-tool.ts', '--env-file', '.env.tools', '--issue-id', '00123', '--json'],
      {
        cwd: localDir,
        env: { PATH: process.env.PATH, GITHUB_TOKEN: 'ghp_parent_secret_never_exposed_1234' },
        stdout: (chunk) => {
          localRunOut += chunk
        },
        stderr: () => {},
      },
    )
    expect(localRunCode).toBe(0)
    const parsedLocalRun = JSON.parse(localRunOut) as { ok: boolean, output: string }
    expect(parsedLocalRun.ok).toBe(true)
    expect(parsedLocalRun.output).not.toContain('super-local-secret-8888')
    const toolPayload = JSON.parse(parsedLocalRun.output) as Record<string, unknown>
    expect(toolPayload.issueId).toBe('00123')
    expect(toolPayload.tokenPresent).toBe(true)
    expect(toolPayload.parentGhLeak).toBeNull()
  })

  it('sends bearer credentials in WebSocket headers instead of query params on pulld watch', async () => {
    const seenUrls: string[] = []
    const seenHeaders: Array<Record<string, string> | undefined> = []
    const code = await runCli(['watch', 'job_watch_01', '--relay', 'https://relay.example.dev', '--token', 'bridge-secret-xyz'], {
      stdout: () => {},
      stderr: () => {},
      createWebSocket: (url, wsOptions) => {
        seenUrls.push(url)
        seenHeaders.push(wsOptions?.headers)
        const listeners = new Map<string, Array<(event: unknown) => void>>()
        const socket = {
          readyState: 1,
          send: () => {},
          close: () => {},
          addEventListener: (type: string, listener: (event: unknown) => void) => {
            const list = listeners.get(type) ?? []
            list.push(listener)
            listeners.set(type, list)
          },
        }
        queueMicrotask(() => {
          for (const fn of listeners.get('open') ?? [])
            fn({})
          for (const fn of listeners.get('message') ?? []) {
            fn({
              data: JSON.stringify({
                _tag: 'RelayEvent',
                event: { seq: 1, ts: 1, jobId: 'job_watch_01', type: 'job.completed', status: 'succeeded' },
              }),
            })
          }
        })
        return socket
      },
    })
    expect(code).toBe(0)
    expect(seenUrls).toHaveLength(1)
    expect(seenUrls[0]).not.toContain('token=')
    expect(seenUrls[0]).not.toContain('bridge-secret-xyz')
    expect(seenHeaders[0]).toEqual({ authorization: 'Bearer bridge-secret-xyz' })
  })

  it('parses --drain-timeout on pulld start and renders draining status in pulld ps', async () => {
    const valid = parseCliArguments(['start', '--drain-timeout', '120'])
    expect(valid._tag).toBe('Ok')
    if (valid._tag === 'Ok' && valid.value._tag === 'Start')
      expect(valid.value.drainTimeoutSec).toBe(120)

    const immediate = parseCliArguments(['start', '--drain-timeout', '0'])
    expect(immediate._tag).toBe('Ok')
    if (immediate._tag === 'Ok' && immediate.value._tag === 'Start')
      expect(immediate.value.drainTimeoutSec).toBe(0)

    expect(parseCliArguments(['start', '--drain-timeout', '-1'])._tag).toBe('Err')
    expect(parseCliArguments(['start', '--drain-timeout', 'abc'])._tag).toBe('Err')

    let psOut = ''
    const psCode = await runCli(['ps', '--relay', 'https://relay.example.dev', '--token', 'tok'], {
      stdout: (chunk) => {
        psOut += chunk
      },
      stderr: () => {},
      fetch: async () => new Response(JSON.stringify({
        ok: true,
        daemons: [{
          daemonId: 'hogwild',
          hostname: 'hogwild',
          maxConcurrency: 4,
          activeJobs: 1,
          connectedAt: 1700000000000,
          draining: true,
          drivers: [{ kind: 'codex', id: 'codex', ready: true }],
        }],
        jobs: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    })
    expect(psCode).toBe(0)
    expect(psOut).toContain('hogwild')
    expect(psOut).toContain('draining')
  })

  it('parses sandbox flags on pulld start, requires explicit --docker-image for docker sandbox, and fails closed when no OS sandbox is available', async () => {
    const parsedDocker = parseCliArguments(['start', '--sandbox', 'docker', '--docker-image', 'my/pulld:1'])
    expect(parsedDocker._tag).toBe('Ok')
    if (parsedDocker._tag === 'Ok' && parsedDocker.value._tag === 'Start') {
      expect(parsedDocker.value.sandbox).toBe('docker')
      expect(parsedDocker.value.dockerImage).toBe('my/pulld:1')
      expect(parsedDocker.value.unsafeNoSandbox).toBe(false)
    }

    const parsedUnsafe = parseCliArguments(['start', '--unsafe-no-sandbox'])
    expect(parsedUnsafe._tag).toBe('Ok')
    if (parsedUnsafe._tag === 'Ok' && parsedUnsafe.value._tag === 'Start')
      expect(parsedUnsafe.value.unsafeNoSandbox).toBe(true)

    expect(parseCliArguments(['start', '--sandbox', 'bogus'])._tag).toBe('Err')

    let errOut = ''
    const failCode = await runCli(
      ['start', '--relay', 'https://relay.example.dev', '--token', 'secret'],
      {
        env: {},
        platform: 'linux',
        probeSandbox: () => false,
        explainSandbox: () => ({ detail: 'Bubblewrap is installed, but something blocks it.', command: 'fix it' }),
        stdout: () => {},
        stderr: (chunk) => {
          errOut += chunk
        },
      },
    )
    expect(failCode).toBe(1)
    // Bubblewrap can be there and still not start, so the daemon says what really failed.
    expect(errOut).toContain('The daemon did not start. Bubblewrap is installed, but something blocks it.\n\nRun this, then try again:\n  fix it')
    expect(errOut).not.toContain('unsafe')

    // Our service file asks for Bubblewrap by name. In a container, the setting of its owner counts there too.
    const startBlocked = async (args: string[], env: Record<string, string>, problem: SandboxProblem, unit = 'app-terminal.scope') => {
      let text = ''
      await runCli(['start', '--relay', 'https://relay.example.dev', '--token', 'secret', ...args], {
        env,
        platform: 'linux',
        pulldBin: '/usr/local/lib/node_modules/pulldemon/bin/pulld.mjs',
        nodeBin: '/usr/local/bin/node',
        probeSandbox: () => false,
        explainSandbox: () => problem,
        serviceFs: { exists: () => true, readFile: async (path: string) => path === '/proc/self/cgroup' ? `0::/user.slice/app.slice/${unit}\n` : '[Unit]\nDescription=Pulld local agent daemon (laptop)\n' } as unknown as ServiceFs,
        stdout: (chunk) => {
          // Here the daemon would go on and connect.
          if (chunk.includes('sandbox isolation'))
            throw new Error(chunk)
        },
        stderr: chunk => void (text += chunk),
      }).catch((error: Error) => text += error.message)
      return text
    }
    const container = { detail: 'It cannot start here.', note: 'Open a terminal outside.', inContainer: true } as const
    for (const args of [[], ['--sandbox', 'bwrap']]) {
      expect(await startBlocked(args, {}, container)).toBe('The daemon did not start. It cannot start here.\n\nStart the daemon on the machine itself, outside the container.\n\nDoes the container hide your own files and logins? Then you can set PULLD_OUTER_SANDBOX=1 instead. Pulldemon then starts no sandbox of its own.\n')
      expect(await startBlocked(args, { PULLD_OUTER_SANDBOX: '1' }, container)).toContain('delegated (outer sandbox)')
    }
    // On a normal machine, a person who asked for Bubblewrap never loses it.
    const otherCopy = { detail: 'AppArmor blocks this copy.', note: 'Put /usr/bin first in your PATH, and try again.', changesPath: true } as const
    expect(await startBlocked(['--sandbox', 'bwrap'], { PULLD_OUTER_SANDBOX: '1' }, otherCopy)).toBe('The daemon did not start. AppArmor blocks this copy.\n\nPut /usr/bin first in your PATH, and try again.\n')
    expect(await startBlocked([], {}, otherCopy, 'pulld-daemon.service')).toContain('and try again.\n\nThe service has a PATH of its own, so then run:\n  pulldemon service install --force\n')

    // A service file of an older version stops the sandbox, so the text names the one command for it.
    const group = (unit: string) => `0::/user.slice/user-1000.slice/user@1000.service/app.slice/${unit}\n`
    const start = async (unit: string, file: string) => {
      const files: Record<string, string> = { '/proc/self/cgroup': group(unit), '/home/ana/.config/systemd/user/pulld-daemon.service': file }
      let text = ''
      await runCli(['start', '--relay', 'https://relay.example.dev', '--token', 'secret', '--sandbox', 'bwrap'], {
        env: { HOME: '/home/ana' },
        platform: 'linux',
        pulldBin: '/usr/local/lib/node_modules/pulldemon/bin/pulld.mjs',
        nodeBin: '/usr/local/bin/node',
        probeSandbox: () => false,
        serviceFs: { exists: path => path in files, readFile: async path => files[path]! } as ServiceFs,
        stdout: () => {},
        stderr: chunk => void (text += chunk),
      })
      return text
    }
    const ours = '[Unit]\nDescription=Pulld local agent daemon (laptop)\n\n[Service]\n'
    const told = 'The daemon did not start. An older Pulldemon wrote PrivateTmp=yes into the service file, and then no sandbox can start in this service.\n\nRun this:\n  pulldemon service install --force\n'
    expect(await start('pulld-daemon.service', `${ours}PrivateTmp=yes\n`)).toBe(told)
    for (const [unit, file] of [['pulld-daemon.service', ours], ['app-terminal.scope', `${ours}PrivateTmp=yes\n`], ['pulld-daemon.service', '[Service]\nPrivateTmp=yes\n']] as const)
      expect(await start(unit, file)).not.toContain('PrivateTmp')

    let dockerErr = ''
    const dockerNoImageCode = await runCli(
      ['start', '--relay', 'https://relay.example.dev', '--token', 'secret', '--sandbox', 'docker'],
      {
        env: {},
        platform: 'darwin',
        probeSandbox: () => true,
        stdout: () => {},
        stderr: (chunk) => {
          dockerErr += chunk
        },
      },
    )
    expect(dockerNoImageCode).toBe(1)
    expect(dockerErr).toContain('--docker-image')
  })

  it('parses and runs pulld login and pulld ui commands cleanly', async () => {
    const parsedLogin = parseCliArguments(['login', '--relay', 'https://custom.relay.test', '--pool', 'staging', '--no-open', '--timeout', '30', '--json'])
    expect(parsedLogin._tag).toBe('Ok')
    if (parsedLogin._tag === 'Ok' && parsedLogin.value._tag === 'Login') {
      expect(parsedLogin.value.relayUrl).toBe('https://custom.relay.test')
      expect(parsedLogin.value.pool).toBe('staging')
      expect(parsedLogin.value.noOpen).toBe(true)
      expect(parsedLogin.value.timeoutSec).toBe(30)
      expect(parsedLogin.value.json).toBe(true)
    }

    const parsedUi = parseCliArguments(['ui', '--port', '0', '--socket', '/tmp/pulld.sock', '--no-open', '--json'])
    expect(parsedUi._tag).toBe('Ok')
    if (parsedUi._tag === 'Ok' && parsedUi.value._tag === 'Ui') {
      expect(parsedUi.value.port).toBe(0)
      expect(parsedUi.value.socketPath).toBe('/tmp/pulld.sock')
      expect(parsedUi.value.noOpen).toBe(true)
      expect(parsedUi.value.json).toBe(true)
    }

    expect(parseCliArguments(['ui', '--repo', 'acme/app', '--bot-name', 'review-app[bot]'])).toMatchObject({ value: { repository: 'acme/app', botName: 'review-app[bot]' } })
    for (const wrong of [['--repo', 'acme'], ['--repo', '../user'], ['--repo', 'acme/app/x'], ['--bot-name', 'ana']])
      expect(parseCliArguments(['ui', ...wrong])).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration' } })

    const dir = await mkdtemp(join(tmpdir(), 'pulld-cli-ui-login-'))
    try {
      let uiOut = ''
      let uiStatusCode = 0
      const exitCode = await runCli(['ui', '--port', '0', '--socket', join(dir, 'missing.sock'), '--no-open', '--json'], {
        env: { XDG_CONFIG_HOME: join(dir, 'config') },
        cwd: dir,
        stdout: (chunk) => {
          uiOut += chunk
        },
        stderr: () => {},
        onUiReady: async (handle) => {
          // This folder is no project, and the page says what to do next.
          const reports = await fetch(`${handle.origin}/api/reports`, { headers: { authorization: `Bearer ${handle.token}` } })
          expect(await reports.json()).toMatchObject({ error: expect.stringContaining('npx pulldemon ui --repo owner/name') })
          const res = await fetch(`${handle.origin}/api/status`, {
            headers: { authorization: `Bearer ${handle.token}` },
          })
          uiStatusCode = res.status
          const body = await res.json() as { online: boolean, message: string }
          expect(body.online).toBe(false)
          expect(body.message).toContain('pulldemon start')
        },
      })
      expect(exitCode).toBe(0)
      expect(uiStatusCode).toBe(200)
      const parsedOut = JSON.parse(uiOut.trim()) as { url: string, port: number }
      expect(parsedOut.url).toContain('http://127.0.0.1:')
      expect(parsedOut.url).toContain('/#token=')

      // Configured PULLD_UI_TOKEN + --allowed-origin never logs the secret to stdout or JSON.
      let proxyOut = ''
      const configuredSecret = 'pulld_ui_secret_value_0123456789abcdef0123456789'
      const proxyCode = await runCli(
        ['ui', '--port', '0', '--socket', join(dir, 'missing.sock'), '--allowed-origin', 'https://hogwild.tailcad325.ts.net:4319', '--no-open', '--json'],
        {
          env: {
            XDG_CONFIG_HOME: join(dir, 'config'),
            PULLD_UI_TOKEN: configuredSecret,
          },
          stdout: (chunk) => {
            proxyOut += chunk
          },
          stderr: () => {},
          onUiReady: async (handle) => {
            expect(handle.tokenSource).toBe('configured')
            expect(handle.allowedOrigins).toEqual(['https://hogwild.tailcad325.ts.net:4319'])
          },
        },
      )
      expect(proxyCode).toBe(0)
      expect(proxyOut).not.toContain(configuredSecret)
      expect(JSON.parse(proxyOut)).toMatchObject({
        tokenConfigured: true,
        allowedOrigins: ['https://hogwild.tailcad325.ts.net:4319'],
      })
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('wires guided pulld init (--mode, --include-skills, --profile-only) without auto-installing OS services', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-cli-guided-init-'))
    tempDirs.push(dir)

    await mkdir(join(dir, '.claude', 'skills', 'ts-design-patterns'), { recursive: true })
    await writeFile(
      join(dir, '.claude', 'skills', 'ts-design-patterns', 'SKILL.md'),
      '---\nname: ts-design-patterns\ndescription: TypeScript craft skill.\n---\n',
      'utf8',
    )
    await mkdir(join(dir, '.claude', 'skills', 'pr'), { recursive: true })
    await writeFile(
      join(dir, '.claude', 'skills', 'pr', 'SKILL.md'),
      '---\nname: pr\ndescription: Host-only PR skill.\n---\n',
      'utf8',
    )

    let execCalled = false
    let defaultOut = ''
    const defaultCode = await runCli(
      ['init', '--mode', 'laptop', '--profile-only', '--relay', 'https://pulld-relay.alice.workers.dev', '--json'],
      {
        cwd: dir,
        env: { HOME: dir, XDG_CONFIG_HOME: join(dir, '.config') },
        stdout: (chunk) => {
          defaultOut += chunk
        },
        stderr: () => {},
        exec: async () => {
          execCalled = true
          return { exitCode: 0, stdout: '', stderr: '' }
        },
      },
    )
    expect(defaultCode).toBe(0)
    expect(execCalled).toBe(false)
    expect(existsSync(join(dir, '.github', 'workflows', 'pulld.yml'))).toBe(false)

    const defaultJson = JSON.parse(defaultOut) as {
      mode: string
      includedSkills: string[]
      discoveredSkills: { craftSuggestions: Array<{ name: string }>, excludedHostOnly: Array<{ name: string }> }
    }
    expect(defaultJson.mode).toBe('laptop')
    expect(defaultJson.includedSkills).toEqual([])
    expect(defaultJson.discoveredSkills.craftSuggestions.map(s => s.name)).toEqual(['ts-design-patterns'])
    expect(defaultJson.discoveredSkills.excludedHostOnly.map(s => s.name)).toEqual(['pr'])

    const defaultProfile = parseYaml(await readFile(join(dir, '.config', 'pulld', 'profile.yaml'), 'utf8')) as {
      mode: string
      skills: string[]
      lanes: { review: { maxConcurrency: number, skills: string[] }, patch: { maxConcurrency: number, maxJobsPerDay: number, skills: string[] } }
    }
    expect(defaultProfile.mode).toBe('laptop')
    expect(defaultProfile.skills).toEqual([])
    expect(defaultProfile.lanes.patch.skills).toEqual([])
    expect(defaultProfile.lanes.review.maxConcurrency).toBe(2)

    // Opt-in --include-skills in server mode includes ONLY craft skills (never host-only)
    let optInOut = ''
    const optInCode = await runCli(
      ['init', '--mode', 'server', '--include-skills', '--profile-only', '--force', '--json'],
      {
        cwd: dir,
        env: { HOME: dir, XDG_CONFIG_HOME: join(dir, '.config') },
        stdout: (chunk) => {
          optInOut += chunk
        },
        stderr: () => {},
      },
    )
    expect(optInCode).toBe(0)
    const optInJson = JSON.parse(optInOut) as { mode: string, includedSkills: string[] }
    expect(optInJson.mode).toBe('server')
    expect(optInJson.includedSkills).toHaveLength(1)
    expect(optInJson.includedSkills[0]).toContain('ts-design-patterns')
    expect(optInJson.includedSkills[0]).not.toMatch(/\/pr$/)

    const serverProfile = parseYaml(await readFile(join(dir, '.config', 'pulld', 'profile.yaml'), 'utf8')) as {
      mode: string
      lanes: { review: { maxConcurrency: number, skills: string[] }, patch: { maxConcurrency: number, maxJobsPerDay: number, skills: string[] } }
    }
    expect(serverProfile.mode).toBe('server')
    expect(serverProfile.lanes.review.maxConcurrency).toBe(3)
    expect(serverProfile.lanes.review.skills).toEqual([])
    expect(serverProfile.lanes.patch.maxJobsPerDay).toBe(10)
    expect(serverProfile.lanes.patch.skills).toHaveLength(1)

    // review-only mode pauses patches and caps patch jobs at 0
    let reviewOnlyOut = ''
    const reviewOnlyCode = await runCli(
      ['init', '--mode', 'review-only', '--profile-only', '--force', '--json'],
      {
        cwd: dir,
        env: { HOME: dir, XDG_CONFIG_HOME: join(dir, '.config') },
        stdout: (chunk) => {
          reviewOnlyOut += chunk
        },
        stderr: () => {},
      },
    )
    expect(reviewOnlyCode).toBe(0)
    expect((JSON.parse(reviewOnlyOut) as { mode: string }).mode).toBe('review-only')
    const reviewOnlyProfile = parseYaml(await readFile(join(dir, '.config', 'pulld', 'profile.yaml'), 'utf8')) as {
      mode: string
      allowedLanes?: string[]
      lanes: { patch: { paused?: boolean, maxJobsPerDay: number, skills: string[] } }
    }
    expect(reviewOnlyProfile.mode).toBe('laptop')
    expect(reviewOnlyProfile.allowedLanes).toEqual(['review'])
    expect(reviewOnlyProfile.lanes.patch.paused).toBe(true)
    expect(reviewOnlyProfile.lanes.patch.maxJobsPerDay).toBe(0)
    expect(reviewOnlyProfile.lanes.patch.skills).toEqual([])

    // Invalid --relay URLs fail immediately without writing a broken profile.yaml
    const badInitDir = await mkdtemp(join(tmpdir(), 'pulld-cli-bad-relay-'))
    tempDirs.push(badInitDir)
    let badRelayErr = ''
    const badRelayCode = await runCli(
      ['init', '--relay', 'http://insecure.example.com', '--profile-only'],
      {
        cwd: badInitDir,
        env: { HOME: badInitDir, XDG_CONFIG_HOME: join(badInitDir, '.config') },
        stdout: () => {},
        stderr: (c) => {
          badRelayErr += c
        },
      },
    )
    expect(badRelayCode).toBe(1)
    expect(badRelayErr).toContain('https://')
    expect(existsSync(join(badInitDir, '.config', 'pulld', 'profile.yaml'))).toBe(false)

    let credRelayErr = ''
    const credRelayCode = await runCli(
      ['init', '--relay', 'https://user:pass@relay.example.com', '--profile-only'],
      {
        cwd: badInitDir,
        env: { HOME: badInitDir, XDG_CONFIG_HOME: join(badInitDir, '.config') },
        stdout: () => {},
        stderr: (c) => {
          credRelayErr += c
        },
      },
    )
    expect(credRelayCode).toBe(1)
    expect(credRelayErr).toContain('credentials')
    expect(existsSync(join(badInitDir, '.config', 'pulld', 'profile.yaml'))).toBe(false)
  })

  it('wires pulld service, pulld relay deploy, and pulld monitors run CLI subcommands', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-cli-ops-'))
    tempDirs.push(dir)

    // 1. pulld service --help and install --dry-run --json
    let serviceHelp = ''
    expect(await runCli(['service', '--help'], {
      stdout: (c) => {
        serviceHelp += c
      },
      stderr: () => {},
    })).toBe(0)
    expect(serviceHelp).toContain('pulld service')

    let serviceDryOut = ''
    const serviceDryCode = await runCli(
      ['service', 'install', '--relay', 'https://pulld-relay.alice.workers.dev', '--mode', 'laptop', '--with-catchup', '--dry-run', '--json'],
      {
        cwd: dir,
        env: { HOME: dir, PATH: '/usr/bin:/bin' },
        platform: 'darwin',
        pulldBin: '/usr/local/lib/node_modules/pulldemon/bin/pulld.mjs',
        stdout: (c) => {
          serviceDryOut += c
        },
        stderr: () => {},
      },
    )
    expect(serviceDryCode).toBe(0)
    const serviceDry = JSON.parse(serviceDryOut) as { action: string, manager: string, sandbox: string, withCatchup: boolean }
    expect(serviceDry.action).toBe('dry_run')
    expect(serviceDry.manager).toBe('launchd')
    expect(serviceDry.sandbox).toBe('seatbelt')
    expect(serviceDry.withCatchup).toBe(true)

    // 2. pulld relay deploy --dry-run --json
    await mkdir(join(dir, 'relay'), { recursive: true })
    await writeFile(
      join(dir, 'relay', 'wrangler.jsonc'),
      '{ "name": "pulld-relay", "durable_objects": { "bindings": [{ "name": "BRIDGE_RELAY", "class_name": "BridgeRelay" }] } }\n',
      'utf8',
    )
    let relayDryOut = ''
    const relayDryCode = await runCli(
      ['relay', 'deploy', '--name', 'alice-relay', '--owners', 'alice', '--dir', join(dir, 'relay'), '--dry-run', '--json'],
      {
        cwd: dir,
        env: { HOME: dir },
        stdout: (c) => {
          relayDryOut += c
        },
        stderr: () => {},
      },
    )
    expect(relayDryCode).toBe(0)
    const relayDry = JSON.parse(relayDryOut) as { action: string, workerName: string, secretsToSet: string[], commands: string[] }
    expect(relayDry.action).toBe('dry_run')
    expect(relayDry.workerName).toBe('alice-relay')
    expect(relayDry.secretsToSet).toEqual(['PULLD_DAEMON_TOKEN', 'PULLD_OIDC_ALLOWED_OWNERS'])
    expect(relayDry.commands[0]).toBe('wrangler deploy --name alice-relay')

    // 3. pulld monitors run with repeatable --repo flags
    const ghCalls: Array<{ cmd: string, args: readonly string[] }> = []
    let monitorsOut = ''
    const monitorsCode = await runCli(
      ['monitors', 'run', '--repo', 'alice/one', '--repo', 'alice/two', '--workflow', 'pulld-automations.yml', '--json'],
      {
        cwd: dir,
        env: { HOME: dir, XDG_STATE_HOME: join(dir, 'state') },
        now: () => Date.parse('2026-12-14T10:00:00.000Z'),
        exec: async (cmd, args) => {
          ghCalls.push({ cmd, args: [...args] })
          return { exitCode: 0, stdout: '', stderr: '' }
        },
        stdout: (c) => {
          monitorsOut += c
        },
        stderr: () => {},
      },
    )
    expect(monitorsCode).toBe(0)
    const monitorsRes = JSON.parse(monitorsOut) as { ok: boolean, dispatchedCount: number }
    expect(monitorsRes.ok).toBe(true)
    expect(monitorsRes.dispatchedCount).toBe(2)
    expect(ghCalls).toEqual([
      { cmd: 'gh', args: ['workflow', 'run', 'pulld-automations.yml', '--repo', 'alice/one'] },
      { cmd: 'gh', args: ['workflow', 'run', 'pulld-automations.yml', '--repo', 'alice/two'] },
    ])
  })

  it('parses status, pause, resume, and start pool/socket flags, operates a live daemon control socket, and falls back to profile.relayUrl', async () => {
    const parsedStart = parseCliArguments(['start', '--pool', 'my-pool', '--socket', '/tmp/s.sock', '--no-control-socket'])
    expect(parsedStart._tag).toBe('Ok')
    if (parsedStart._tag === 'Ok' && parsedStart.value._tag === 'Start') {
      expect(parsedStart.value.pool).toBe('my-pool')
      expect(parsedStart.value.socketPath).toBe('/tmp/s.sock')
      expect(parsedStart.value.noControlSocket).toBe(true)
    }

    expect(parseCliArguments(['status', '--review-budget', '-1'])._tag).toBe('Err')
    expect(parseCliArguments(['status', '--review-budget', '1.5'])._tag).toBe('Err')
    const defaultPause = parseCliArguments(['pause'])
    expect(defaultPause._tag).toBe('Ok')
    if (defaultPause._tag === 'Ok' && defaultPause.value._tag === 'Pause')
      expect(defaultPause.value.lane).toBe('patch')

    const defaultResume = parseCliArguments(['resume'])
    expect(defaultResume._tag).toBe('Ok')
    if (defaultResume._tag === 'Ok' && defaultResume.value._tag === 'Resume')
      expect(defaultResume.value.lane).toBe('all')

    expect(parseCliArguments(['pause', 'invalid'])._tag).toBe('Err')
    expect(parseCliArguments(['resume', 'invalid'])._tag).toBe('Err')

    const dir = await mkdtemp(join(tmpdir(), 'pulld-cli-ctrl-'))
    tempDirs.push(dir)
    const socketPath = join(dir, 'control.sock')
    const profilePath = join(dir, 'profile.yaml')
    await writeFile(profilePath, 'relayUrl: https://relay-from-profile.example.com\npool: profile-pool\n', 'utf8')

    // Fallback to profile.relayUrl in `pulld ps` when --relay and PULLD_RELAY_URL are unset.
    let psUrl = ''
    let psOut = ''
    const psCode = await runCli(['ps'], {
      env: { PULLD_PROFILE: profilePath },
      stdout: (chunk) => {
        psOut += chunk
      },
      stderr: () => {},
      fetch: async (input) => {
        psUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        return jsonResponse({ daemons: [], jobs: [] })
      },
    })
    expect(psCode).toBe(0)
    expect(psUrl).toBe('https://relay-from-profile.example.com/v1/ps')
    expect(psOut).toContain('DAEMONS (0)')

    // Start live daemon with control socket and exercise status, pause, and resume CLI commands.
    const fakeWs = {
      readyState: 1,
      addEventListener: () => {},
      send: () => {},
      close: () => {},
    } as unknown as WebSocket
    const daemon = startPulldDaemon({
      relayUrl: 'https://relay.example.com',
      token: 'secret',
      daemonId: 'cli-status-daemon',
      pool: 'laptop',
      profile: {
        ...DEFAULT_DAEMON_PROFILE,
        mode: 'laptop',
        lanes: {
          review: { maxJobsPerDay: 20 },
          patch: { maxJobsPerDay: 5 },
        },
      },
      drivers: [{
        id: 'claude',
        probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
        run: async () => ok({ sessionId: 's1', finalText: 'ok', proposals: [] }),
        resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
      }],
      stateDir: dir,
      controlSocketPath: socketPath,
      createWebSocket: () => fakeWs,
    })

    try {
      await daemon.controlReady

      let pauseOut = ''
      const pauseCode = await runCli(['pause', 'patch', '--socket', socketPath], {
        env: {},
        stdout: (c) => {
          pauseOut += c
        },
        stderr: () => {},
      })
      expect(pauseCode).toBe(0)
      expect(pauseOut).toContain('Paused patch lane')

      let statusOut = ''
      const statusCode = await runCli(['status', '--socket', socketPath], {
        env: {},
        stdout: (c) => {
          statusOut += c
        },
        stderr: () => {},
      })
      expect(statusCode).toBe(0)
      expect(statusOut).toContain('Pulld Daemon: cli-status-daemon')
      expect(statusOut).toContain('pool=laptop')
      expect(statusOut).toContain('mode=laptop')
      expect(statusOut).toContain('patch')
      expect(statusOut).toContain('state=paused  Paused until you run "npx pulldemon resume patch".')

      let resumeOut = ''
      const resumeCode = await runCli(['resume', '--socket', socketPath, '--json'], {
        env: {},
        stdout: (c) => {
          resumeOut += c
        },
        stderr: () => {},
      })
      expect(resumeCode).toBe(0)
      expect(JSON.parse(resumeOut)).toMatchObject({
        lane: 'all',
        lanes: { review: false, patch: false },
      })

      let statusJsonOut = ''
      let statusRelayPoolHeader: string | null = null
      const statusJsonCode = await runCli(['status', '--socket', socketPath, '--relay', 'https://relay.example.com', '--json'], {
        env: {},
        stdout: (c) => {
          statusJsonOut += c
        },
        stderr: () => {},
        fetch: async (_input, init) => {
          statusRelayPoolHeader = new Headers(init?.headers).get('x-pulld-pool')
          return jsonResponse({ daemons: [{ daemonId: 'cli-status-daemon', activeJobs: 0, maxConcurrency: 2, drivers: [] }], jobs: [] })
        },
      })
      expect(statusJsonCode).toBe(0)
      expect(statusRelayPoolHeader).toBe('laptop')
      const parsedStatus = JSON.parse(statusJsonOut) as Record<string, unknown>
      expect(parsedStatus.daemonId).toBe('cli-status-daemon')
      expect(((parsedStatus.relay as Record<string, unknown>).daemons as unknown[]).length).toBe(1)

      // When local socket is offline, pulld status falls back to profile.pool / PULLD_POOL for x-pulld-pool.
      let offlinePoolHeader: string | null = null
      const offlineStatusCode = await runCli(['status', '--socket', join(dir, 'missing.sock'), '--json'], {
        env: { PULLD_PROFILE: profilePath },
        stdout: () => {},
        stderr: () => {},
        fetch: async (_input, init) => {
          offlinePoolHeader = new Headers(init?.headers).get('x-pulld-pool')
          return jsonResponse({ daemons: [], jobs: [] })
        },
      })
      expect(offlineStatusCode).toBe(0)
      expect(offlinePoolHeader).toBe('profile-pool')
    }
    finally {
      await daemon.stop('done')
    }
  })
})
