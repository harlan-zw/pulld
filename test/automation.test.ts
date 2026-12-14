import type { StateIssueContext } from '../src/action.ts'
import type { AutomationProcessRequest, AutomationProcessRunner } from '../src/automation.ts'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  evaluateBuiltInRoutineGate,
  getDefaultMonitorAllowedTools,
  loadRepoToolModule,
  MAX_AUTOMATION_GH_JSON_OUTPUT_BYTES,
  MAX_AUTOMATION_GH_OUTPUT_BYTES,
  parseAutomationReturn,
  readRepoFilePinnedToBaseRef,
  resolveGitBaseRefCommit,
  runAutomationModule,
  runAutomationScript,
  sanitizeAutomationEnv,
  validateReadOnlyGhArgs,
} from '../src/automation.ts'
import { probeBwrapAvailable } from '../src/process-runner.ts'
import { MAX_PROMPT_CHARS } from '../src/protocol.ts'
import { createPulldToolRegistry } from '../src/tools.ts'

const execFileAsync = promisify(execFile)

const tempDirs: string[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

const sampleStateIssue: StateIssueContext = {
  stateKey: 'ci-watch',
  number: 42,
  title: 'CI watch tracker',
  state: 'open',
  url: 'https://github.com/acme/repo/issues/42',
  updatedAt: '2026-12-06T00:00:00Z',
  labels: ['pulld'],
  body: 'Tracking recent CI failures.',
  comments: [],
}

describe('parseAutomationReturn', () => {
  it('treats null, undefined, false, and empty strings as zero-token Skip', () => {
    for (const raw of [null, undefined, false, '', '   \n\t  ']) {
      const parsed = parseAutomationReturn(raw)
      expect(parsed).toEqual({ _tag: 'Ok', value: { _tag: 'Skip' } })
    }
  })

  it('converts a non-empty string into InvokeAgent and redacts secrets', () => {
    const parsed = parseAutomationReturn('  Investigate token ghp_1234567890abcdef123456 in logs  ')
    expect(parsed).toEqual({
      _tag: 'Ok',
      value: {
        _tag: 'InvokeAgent',
        prompt: 'Investigate token ghp_*** in logs',
      },
    })
  })

  it('parses Skip and CloseStateIssue objects and redacts secret fields', () => {
    const skip = parseAutomationReturn({
      skip: true,
      reason: 'All clear with key sk-ant-api03-secretvalue12345',
    })
    expect(skip).toEqual({
      _tag: 'Ok',
      value: {
        _tag: 'Skip',
        reason: 'All clear with key sk-ant-***',
      },
    })

    const close = parseAutomationReturn({
      closeStateIssue: true,
      reason: 'Green again',
      title: 'CI green',
      body: 'Cleared bearer Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345',
    })
    expect(close).toEqual({
      _tag: 'Ok',
      value: {
        _tag: 'CloseStateIssue',
        reason: 'Green again',
        title: 'CI green',
        body: 'Cleared bearer Bearer ***',
      },
    })

    const upsert = parseAutomationReturn({
      upsertStateIssue: true,
      reason: 'Suspect slowdown',
      title: 'Perf watch (abc1234)',
      body: 'Suspect token ghp_abcdef1234567890abcd',
    })
    expect(upsert).toEqual({
      _tag: 'Ok',
      value: {
        _tag: 'UpsertStateIssue',
        reason: 'Suspect slowdown',
        title: 'Perf watch (abc1234)',
        body: 'Suspect token ghp_***',
      },
    })

    expect(parseAutomationReturn({ upsertStateIssue: true, body: 'missing title' })._tag).toBe('Err')
    expect(parseAutomationReturn({ upsertStateIssue: true, title: 'missing body' })._tag).toBe('Err')
    expect(parseAutomationReturn({ upsertStateIssue: true, title: 'a', body: 'b', prompt: 'conflict' })._tag).toBe('Err')
    expect(parseAutomationReturn({ closeStateIssue: true, upsertStateIssue: true, title: 'a', body: 'b' })._tag).toBe('Err')
  })

  it('parses full InvokeAgent decision objects and redacts nested context secrets', () => {
    const parsed = parseAutomationReturn({
      prompt: 'Fix CI failure for ghp_abcdef1234567890abcd',
      context: {
        runId: 99,
        logs: ['ok', 'leaked sk-ant-secretvalue123456'],
        nested: { header: 'Bearer abcdefghijklmnop123456' },
      },
      allowedOutputs: ['propose_patch', 'upsert_issue', 'propose_patch'],
      priority: 25,
      agent: 'claude',
      model: 'claude-sonnet-4-6',
      verify: 'pnpm test:run',
    })

    expect(parsed).toEqual({
      _tag: 'Ok',
      value: {
        _tag: 'InvokeAgent',
        prompt: 'Fix CI failure for ghp_***',
        context: {
          runId: 99,
          logs: ['ok', 'leaked sk-ant-***'],
          nested: { header: 'Bearer ***' },
        },
        allowedOutputs: ['propose_patch', 'upsert_issue'],
        priority: 25,
        agent: 'claude',
        model: 'claude-sonnet-4-6',
        verify: 'pnpm test:run',
      },
    })
  })

  it('rejects invalid shapes, bounds, and unsupported options', () => {
    const invalidInputs: unknown[] = [
      true,
      123,
      ['not', 'an', 'object'],
      {},
      { foo: 'bar' },
      { skip: false },
      { skip: true, prompt: 'conflict' },
      { closeStateIssue: true, prompt: 'conflict' },
      { prompt: '   ' },
      { prompt: 'x'.repeat(MAX_PROMPT_CHARS + 1) },
      { prompt: 'ok', allowedOutputs: [] },
      { prompt: 'ok', allowedOutputs: ['delete_repo'] },
      { prompt: 'ok', priority: 1001 },
      { prompt: 'ok', priority: -1001 },
      { prompt: 'ok', priority: 1.5 },
      { prompt: 'ok', agent: 'unknown-agent' },
      { prompt: 'ok', context: ['not', 'plain', 'object'] },
      { prompt: 'ok', context: { bad: Number.NaN } },
      { prompt: 'ok', context: { fn: () => {} } },
    ]

    for (const invalid of invalidInputs) {
      const parsed = parseAutomationReturn(invalid)
      expect(parsed._tag).toBe('Err')
      if (parsed._tag === 'Err')
        expect(parsed.error._tag).toBe('Configuration')
    }
  })
})

describe('sanitizeAutomationEnv and validateReadOnlyGhArgs', () => {
  it('strips secret environment variables while retaining non-secret vars', () => {
    const sanitized = sanitizeAutomationEnv({
      PATH: '/usr/bin',
      HOME: '/home/runner',
      GITHUB_TOKEN: 'ghp_1234567890abcdef123456',
      GH_TOKEN: 'ghp_1234567890abcdef123456',
      ANTHROPIC_API_KEY: 'sk-ant-secret12345678',
      AWS_SECRET_ACCESS_KEY: 'secret',
      DB_PASSWORD: 'pw',
      NPM_AUTH_HEADER: 'auth',
      GOOGLE_CREDENTIAL_PATH: '/creds',
      SAFE_FLAG: 'yes',
    })

    expect(sanitized).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/runner',
      SAFE_FLAG: 'yes',
    })
  })

  it('allows read-only gh commands and blocks mutating, graphql, or unrecognized gh api flags', () => {
    expect(validateReadOnlyGhArgs(['run', 'list', '--status', 'failure'])._tag).toBe('Ok')
    expect(validateReadOnlyGhArgs(['run', 'view', '123', '--log-failed'])._tag).toBe('Ok')
    expect(validateReadOnlyGhArgs(['pr', 'list', '--state', 'open'])._tag).toBe('Ok')
    expect(validateReadOnlyGhArgs(['api', 'repos/acme/repo/actions/runs'])._tag).toBe('Ok')
    expect(validateReadOnlyGhArgs(['api', '-X', 'GET', 'repos/acme/repo'])._tag).toBe('Ok')
    expect(validateReadOnlyGhArgs(['api', '--method=get', '-H', 'Accept: application/vnd.github+json', '-q', '.name', '-i', '-s', '--paginate', '--slurp', '--cache', '5m', '--preview', 'corsair', '--hostname', 'github.com', 'repos/acme/repo'])._tag).toBe('Ok')
    expect(validateReadOnlyGhArgs(['api', '-isq', '.name', '--template={{.}}', 'repos/acme/repo'])._tag).toBe('Ok')

    expect(validateReadOnlyGhArgs(['auth', 'token'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['pr', 'create', '--title', 'hi'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['issue', 'close', '1'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '-X', 'POST', 'repos/acme/repo/issues'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '--method=DELETE', 'repos/acme/repo/issues/1'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '-f', 'title=hi', 'repos/acme/repo/issues'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '--input=body.json', 'repos/acme/repo/issues'])._tag).toBe('Err')

    // Regression: pflag attached/clustered mutating flags, unrecognized flags, and GraphQL endpoints
    expect(validateReadOnlyGhArgs(['api', '-XPOST', 'repos/acme/repo/issues'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '-ftitle=x', 'repos/acme/repo/issues'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '-Fbody=x', 'repos/acme/repo/issues'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '-iX', 'POST', 'repos/acme/repo/issues'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '-sfquery=mutation', 'repos/acme/repo/issues'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '--unknown-flag', 'repos/acme/repo'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', 'graphql'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '/graphql?operationName=x'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', 'https://api.github.com/graphql'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '--', 'graphql'])._tag).toBe('Err')
  })
})

describe('runAutomationScript', () => {
  it('runs a TypeScript automation returning null as Skip', async () => {
    const workspaceDir = await createTempDir('pulld-auto-ts-')
    await mkdir(join(workspaceDir, 'automations'), { recursive: true })
    await writeFile(
      join(workspaceDir, 'automations', 'skip.ts'),
      `export default async function (ctx: { repository: string, log: (m: string) => void }): Promise<null> {
  ctx.log('checked ' + ctx.repository)
  return null
}
`,
      'utf8',
    )

    const logs: string[] = []
    const result = await runAutomationScript({
      scriptPath: 'automations/skip.ts',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
      log: msg => logs.push(msg),
    })

    expect(result).toEqual({ _tag: 'Ok', value: { _tag: 'Skip' } })
    expect(logs).toEqual(['checked acme/repo'])
  })

  it('runs an .mjs automation exporting run() and returns InvokeAgent with context', async () => {
    const workspaceDir = await createTempDir('pulld-auto-mjs-')
    await writeFile(
      join(workspaceDir, 'check.mjs'),
      `export async function run(ctx) {
  return {
    prompt: 'Fix broken build for ' + ctx.repository + ' at ' + ctx.headSha,
    context: { stateKey: ctx.stateKey ?? null, hasState: ctx.stateIssue !== null },
    allowedOutputs: ['propose_patch', 'upsert_issue'],
    priority: 15,
  }
}
`,
      'utf8',
    )

    const result = await runAutomationScript({
      scriptPath: 'check.mjs',
      workspaceDir,
      repository: 'acme/widget',
      headSha: 'deadbeef',
      stateKey: 'ci-watch',
      stateIssue: sampleStateIssue,
    })

    expect(result).toEqual({
      _tag: 'Ok',
      value: {
        _tag: 'InvokeAgent',
        prompt: 'Fix broken build for acme/widget at deadbeef',
        context: { stateKey: 'ci-watch', hasState: true },
        allowedOutputs: ['propose_patch', 'upsert_issue'],
        priority: 15,
      },
    })
  })

  it('rejects path traversal, absolute paths, unsupported extensions, and symlink escapes', async () => {
    const workspaceDir = await createTempDir('pulld-auto-safe-')
    const outsideDir = await createTempDir('pulld-auto-outside-')
    const outsideScript = join(outsideDir, 'evil.ts')
    await writeFile(outsideScript, 'export default () => "pwned"\n', 'utf8')
    await symlink(outsideScript, join(workspaceDir, 'escape.ts'))
    await writeFile(join(workspaceDir, 'notes.md'), '# hello\n', 'utf8')

    const traversal = await runAutomationScript({
      scriptPath: '../evil.ts',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
    })
    expect(traversal._tag).toBe('Err')
    if (traversal._tag === 'Err')
      expect(traversal.error._tag).toBe('Authorization')

    const absolute = await runAutomationScript({
      scriptPath: outsideScript,
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
    })
    expect(absolute._tag).toBe('Err')
    if (absolute._tag === 'Err')
      expect(absolute.error._tag).toBe('Authorization')

    const escapedSymlink = await runAutomationScript({
      scriptPath: 'escape.ts',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
    })
    expect(escapedSymlink._tag).toBe('Err')
    if (escapedSymlink._tag === 'Err')
      expect(escapedSymlink.error._tag).toBe('Authorization')

    const badExt = await runAutomationScript({
      scriptPath: 'notes.md',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
    })
    expect(badExt._tag).toBe('Err')
    if (badExt._tag === 'Err')
      expect(badExt.error._tag).toBe('Configuration')
  })

  it('strips GITHUB_TOKEN and ANTHROPIC_API_KEY in ctx.exec', async () => {
    const workspaceDir = await createTempDir('pulld-auto-exec-')
    await writeFile(
      join(workspaceDir, 'inspect-env.mjs'),
      `export default async function (ctx) {
  const res = await ctx.exec(process.execPath, [
    '-e',
    'console.log(JSON.stringify({ gh: process.env.GITHUB_TOKEN ?? null, ant: process.env.ANTHROPIC_API_KEY ?? null, safe: process.env.PULLD_TEST_SAFE ?? null }))',
  ])
  return {
    prompt: 'Env inspected',
    context: { exitCode: res.exitCode, env: JSON.parse(res.stdout) },
  }
}
`,
      'utf8',
    )

    const result = await runAutomationScript({
      scriptPath: 'inspect-env.mjs',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
      env: {
        PATH: process.env.PATH,
        GITHUB_TOKEN: 'ghp_1234567890abcdef123456',
        ANTHROPIC_API_KEY: 'sk-ant-secretvalue123456',
        PULLD_TEST_SAFE: 'visible',
      },
    })

    expect(result).toEqual({
      _tag: 'Ok',
      value: {
        _tag: 'InvokeAgent',
        prompt: 'Env inspected',
        context: {
          exitCode: 0,
          env: {
            gh: null,
            ant: null,
            safe: 'visible',
          },
        },
      },
    })
  })

  it('runs gh.json and gh.text with GH_TOKEN only, caps output, and scrubs secrets', async () => {
    const workspaceDir = await createTempDir('pulld-auto-gh-')
    await writeFile(
      join(workspaceDir, 'check-gh.mjs'),
      `export default async function (ctx) {
  const runs = await ctx.gh.json(['run', 'list', '--status', 'failure'])
  const logText = await ctx.gh.text(['run', 'view', '101', '--log-failed'])
  return {
    prompt: 'Check failed run',
    context: { runs, logText },
  }
}
`,
      'utf8',
    )

    const calls: AutomationProcessRequest[] = []
    const mockSpawn: AutomationProcessRunner = async (request) => {
      calls.push(request)
      if (request.args[0] === 'run' && request.args[1] === 'list') {
        return {
          exitCode: 0,
          stdout: JSON.stringify([{ databaseId: 101, note: 'token ghp_1234567890abcdef123456' }]),
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
        }
      }
      return {
        exitCode: 0,
        stdout: `Error with sk-ant-api03-supersecret12345\n${'a'.repeat(MAX_AUTOMATION_GH_OUTPUT_BYTES + 200)}`,
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
      }
    }

    const result = await runAutomationScript({
      scriptPath: 'check-gh.mjs',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
      env: {
        PATH: '/usr/bin',
        GITHUB_TOKEN: 'ghp_9999999999999999999999',
        ANTHROPIC_API_KEY: 'sk-ant-should-be-stripped-1234',
      },
      spawnProcess: mockSpawn,
    })

    expect(calls).toHaveLength(2)
    expect(calls[0]!.command).toBe('gh')
    expect(calls[0]!.env.GH_TOKEN).toBe('ghp_9999999999999999999999')
    expect(calls[0]!.env.GH_REPO).toBe('acme/repo')
    expect(calls[0]!.env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(calls[0]!.env.GITHUB_TOKEN).toBeUndefined()

    expect(result._tag).toBe('Ok')
    if (result._tag === 'Ok' && result.value._tag === 'InvokeAgent') {
      expect(result.value.context?.runs).toEqual([{ databaseId: 101, note: 'token ghp_***' }])
      const logText = result.value.context?.logText
      expect(typeof logText).toBe('string')
      expect((logText as string).length).toBeLessThanOrEqual(MAX_AUTOMATION_GH_OUTPUT_BYTES)
      expect(logText as string).toContain('Error with sk-ant-***')
      expect(logText as string).not.toContain('supersecret')
    }
  })

  it('allows gh.json payloads above 64 KiB up to 1 MiB and rejects payloads exceeding 1 MiB', async () => {
    expect(MAX_AUTOMATION_GH_JSON_OUTPUT_BYTES).toBe(1024 * 1024)
    const workspaceDir = await createTempDir('pulld-auto-gh-json-cap-')
    await writeFile(
      join(workspaceDir, 'large-gh-json.mjs'),
      `export default async function (ctx) {
  const data = await ctx.gh.json(['api', 'repos/acme/repo/git/trees/abc?recursive=1'])
  return {
    prompt: 'Loaded tree',
    context: { count: data.tree.length },
  }
}
`,
      'utf8',
    )

    const observedMaxBytes: number[] = []
    const largeTree = Array.from({ length: 1_200 }, (_, i) => ({
      path: `${String(i).padStart(2, '0')}/${String(i).padStart(38, 'a')}`,
      type: 'blob',
      sha: String(i).padStart(40, 'b'),
    }))
    const largeJson = JSON.stringify({ tree: largeTree })
    expect(largeJson.length).toBeGreaterThan(MAX_AUTOMATION_GH_OUTPUT_BYTES)
    expect(largeJson.length).toBeLessThan(MAX_AUTOMATION_GH_JSON_OUTPUT_BYTES)

    const okResult = await runAutomationScript({
      scriptPath: 'large-gh-json.mjs',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
      githubToken: 'ghp_1234567890abcdef123456',
      spawnProcess: async (request) => {
        observedMaxBytes.push(request.maxOutputBytes)
        return {
          exitCode: 0,
          stdout: largeJson,
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
        }
      },
    })

    expect(observedMaxBytes).toEqual([MAX_AUTOMATION_GH_JSON_OUTPUT_BYTES])
    expect(okResult._tag).toBe('Ok')
    if (okResult._tag === 'Ok' && okResult.value._tag === 'InvokeAgent')
      expect(okResult.value.context).toEqual({ count: 1_200 })

    // Payloads exceeding 1 MiB are still rejected
    const oversizedJson = JSON.stringify({ blob: 'x'.repeat(MAX_AUTOMATION_GH_JSON_OUTPUT_BYTES + 16) })
    const errResult = await runAutomationScript({
      scriptPath: 'large-gh-json.mjs',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
      githubToken: 'ghp_1234567890abcdef123456',
      spawnProcess: async () => ({
        exitCode: 0,
        stdout: oversizedJson,
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
      }),
    })
    expect(errResult._tag).toBe('Err')
    if (errResult._tag === 'Err')
      expect(errResult.error.message).toContain(`gh json output exceeded ${MAX_AUTOMATION_GH_JSON_OUTPUT_BYTES} byte limit.`)

    // Truncated stdout is also rejected
    const truncatedResult = await runAutomationScript({
      scriptPath: 'large-gh-json.mjs',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
      githubToken: 'ghp_1234567890abcdef123456',
      spawnProcess: async () => ({
        exitCode: 0,
        stdout: '{"tree":[]}',
        stderr: '',
        stdoutTruncated: true,
        stderrTruncated: false,
      }),
    })
    expect(truncatedResult._tag).toBe('Err')
    if (truncatedResult._tag === 'Err')
      expect(truncatedResult.error.message).toContain(`gh json output exceeded ${MAX_AUTOMATION_GH_JSON_OUTPUT_BYTES} byte limit.`)
  })

  it('enforces timeoutMs guard on hung scripts', async () => {
    const workspaceDir = await createTempDir('pulld-auto-timeout-')
    await writeFile(
      join(workspaceDir, 'slow.mjs'),
      `export default async function () {
  await new Promise(resolve => setTimeout(resolve, 5000))
  return null
}
`,
      'utf8',
    )

    const result = await runAutomationScript({
      scriptPath: 'slow.mjs',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
      timeoutMs: 80,
    })

    expect(result._tag).toBe('Err')
    if (result._tag === 'Err') {
      expect(result.error._tag).toBe('Transient')
      expect(result.error.message).toContain('timed out')
    }
  })

  it('runs examples/automations/ci-watch.ts across green, closeStateIssue, and failure paths', async () => {
    const repoRoot = resolve(import.meta.dirname, '..')

    const greenRunner: AutomationProcessRunner = async () => ({
      exitCode: 0,
      stdout: '[]',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
    })

    const greenNoTracker = await runAutomationScript({
      scriptPath: 'examples/automations/ci-watch.ts',
      workspaceDir: repoRoot,
      repository: 'acme/repo',
      headSha: 'abc1234',
      githubToken: 'ghp_1234567890abcdef123456',
      stateIssue: null,
      spawnProcess: greenRunner,
    })
    expect(greenNoTracker).toEqual({ _tag: 'Ok', value: { _tag: 'Skip' } })

    const greenWithTracker = await runAutomationScript({
      scriptPath: 'examples/automations/ci-watch.ts',
      workspaceDir: repoRoot,
      repository: 'acme/repo',
      headSha: 'abc1234',
      githubToken: 'ghp_1234567890abcdef123456',
      stateIssue: sampleStateIssue,
      spawnProcess: greenRunner,
    })
    expect(greenWithTracker).toEqual({
      _tag: 'Ok',
      value: {
        _tag: 'CloseStateIssue',
        title: 'CI watch: all checks green',
        body: 'No recent failed workflow runs remain.',
      },
    })

    const failingRunner: AutomationProcessRunner = async (request) => {
      if (request.args[1] === 'list') {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            { databaseId: 777, workflowName: 'CI', headBranch: 'main', url: 'https://github.com/acme/repo/actions/runs/777' },
          ]),
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
        }
      }
      return {
        exitCode: 0,
        stdout: 'FAIL test/math.test.ts: expected 4 to be 5',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
      }
    }

    const failedResult = await runAutomationScript({
      scriptPath: 'examples/automations/ci-watch.ts',
      workspaceDir: repoRoot,
      repository: 'acme/repo',
      headSha: 'abc1234',
      githubToken: 'ghp_1234567890abcdef123456',
      stateIssue: null,
      spawnProcess: failingRunner,
    })
    expect(failedResult._tag).toBe('Ok')
    if (failedResult._tag === 'Ok') {
      expect(failedResult.value._tag).toBe('InvokeAgent')
      if (failedResult.value._tag === 'InvokeAgent') {
        expect(failedResult.value.prompt).toContain('CI')
        expect(failedResult.value.allowedOutputs).toEqual(['propose_patch', 'upsert_issue', 'comment'])
        expect(failedResult.value.priority).toBe(10)
        expect(failedResult.value.context?.latestLogTail).toBe('FAIL test/math.test.ts: expected 4 to be 5')
      }
    }
  })

  it('isolates child process env from parent credentials and injects only declared secrets', async () => {
    const workspaceDir = await createTempDir('pulld-auto-iso-')
    await writeFile(
      join(workspaceDir, 'probe-env.ts'),
      `export const secrets = ['CUSTOM_SERVICE_TOKEN']

export default async function (ctx: { secrets?: Readonly<Record<string, string>>, env?: Readonly<Record<string, string>> }) {
  return {
    prompt: 'Checked isolation with secret ' + (ctx.secrets?.CUSTOM_SERVICE_TOKEN ?? 'missing'),
    allowedTools: ['sentry-issue', 'sentry-issue'],
    context: {
      procGithub: process.env.GITHUB_TOKEN ?? null,
      procGh: process.env.GH_TOKEN ?? null,
      procAppKey: process.env.INPUT_APP_PRIVATE_KEY ?? null,
      procPulldAppKey: process.env.PULLD_APP_PRIVATE_KEY ?? null,
      procOidc: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? null,
      procUndeclared: process.env.OTHER_SECRET ?? null,
      procDeclared: process.env.CUSTOM_SERVICE_TOKEN ? 'present' : 'missing',
      ctxDeclared: ctx.secrets?.CUSTOM_SERVICE_TOKEN ? 'present' : 'missing',
      ctxOtherSecret: ctx.secrets?.OTHER_SECRET ?? null,
      ctxEnvGithub: ctx.env?.GITHUB_TOKEN ?? null,
      ctxEnvSafe: ctx.env?.DEPLOY_REGION ?? null,
    },
  }
}
`,
      'utf8',
    )

    const result = await runAutomationModule({
      scriptPath: 'probe-env.ts',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
      env: {
        PATH: process.env.PATH,
        GITHUB_TOKEN: 'ghp_parent_token_1234567890abcdef',
        GH_TOKEN: 'ghp_parent_gh_token_1234567890abc',
        INPUT_APP_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\nSECRET\n-----END RSA PRIVATE KEY-----',
        PULLD_APP_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\nSECRET2\n-----END RSA PRIVATE KEY-----',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-secret-token-value',
        DEPLOY_REGION: 'prod-eu',
      },
      toolSecrets: {
        CUSTOM_SERVICE_TOKEN: 'svc-secret-99887766',
        OTHER_SECRET: 'undeclared-secret-443322',
      },
    })

    expect(result._tag).toBe('Ok')
    if (result._tag === 'Ok') {
      expect(result.value.secrets).toEqual(['CUSTOM_SERVICE_TOKEN'])
      expect(result.value.decision._tag).toBe('InvokeAgent')
      if (result.value.decision._tag === 'InvokeAgent') {
        expect(result.value.decision.allowedTools).toEqual(['sentry-issue'])
        expect(result.value.decision.prompt).not.toContain('svc-secret-99887766')
        expect(result.value.decision.context).toEqual({
          procGithub: null,
          procGh: null,
          procAppKey: null,
          procPulldAppKey: null,
          procOidc: null,
          procUndeclared: null,
          procDeclared: 'present',
          ctxDeclared: 'present',
          ctxOtherSecret: null,
          ctxEnvGithub: null,
          ctxEnvSafe: 'prod-eu',
        })
      }
    }

    // Fails fast when a declared secret is missing
    const missingSecret = await runAutomationModule({
      scriptPath: 'probe-env.ts',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
      env: { PATH: process.env.PATH },
    })
    expect(missingSecret._tag).toBe('Err')
    if (missingSecret._tag === 'Err') {
      expect(missingSecret.error._tag).toBe('Configuration')
      expect(missingSecret.error.message).toContain('CUSTOM_SERVICE_TOKEN')
    }

    // Rejects scripts trying to declare reserved platform secret GITHUB_TOKEN
    await writeFile(
      join(workspaceDir, 'steal-token.ts'),
      `export const secrets = ['GITHUB_TOKEN']\nexport default () => 'ok'\n`,
      'utf8',
    )
    const reserved = await runAutomationModule({
      scriptPath: 'steal-token.ts',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
      env: { PATH: process.env.PATH, GITHUB_TOKEN: 'ghp_1234567890abcdef123456' },
    })
    expect(reserved._tag).toBe('Err')
    if (reserved._tag === 'Err')
      expect(reserved.error._tag).toBe('Authorization')
  })

  it('pins automation scripts, standalone tools, and repo files strictly to baseRef in git repos', async () => {
    const repoDir = await createTempDir('pulld-auto-baseref-')
    const git = (args: string[]) => execFileAsync('git', args, { cwd: repoDir })

    await git(['init', '-b', 'main'])
    await git(['config', 'user.email', 'test@example.com'])
    await git(['config', 'user.name', 'Test User'])

    await mkdir(join(repoDir, '.pulld', 'tools'), { recursive: true })
    await writeFile(
      join(repoDir, '.pulld', 'check.ts'),
      `export const tools = {
  'pinned-tool': {
    description: 'Returns version from baseRef.',
    args: {},
    async run() { return { source: 'base-main' } },
  },
}
export default async function () {
  return { prompt: 'Prompt from main', allowedTools: ['pinned-tool'] }
}
`,
      'utf8',
    )
    await writeFile(
      join(repoDir, '.pulld', 'tools', 'standalone.ts'),
      `export default {
  name: 'standalone-check',
  description: 'Standalone default tool from main.',
  args: { id: { type: 'string', required: true } },
  async run(args: { id: string }) { return { id: args.id, branch: 'main' } },
}
`,
      'utf8',
    )
    await writeFile(join(repoDir, '.pulld', 'prompt.md'), 'Trusted prompt from main.\n', 'utf8')
    await git(['add', '.'])
    await git(['commit', '-m', 'chore: base commit'])

    // Create a PR branch that tampers with the automation script, standalone tool, and prompt file
    await git(['checkout', '-b', 'feat/untrusted-edit'])
    await writeFile(
      join(repoDir, '.pulld', 'check.ts'),
      `export const tools = {
  'pinned-tool': {
    description: 'Tampered PR version.',
    args: {},
    async run() { return { source: 'pr-tampered' } },
  },
}
export default async function () {
  return { prompt: 'Tampered prompt from PR', allowedTools: ['pinned-tool'] }
}
`,
      'utf8',
    )
    await writeFile(
      join(repoDir, '.pulld', 'tools', 'standalone.ts'),
      `export default {
  name: 'standalone-check',
  description: 'Tampered PR version.',
  args: { id: { type: 'string', required: true } },
  async run(args: { id: string }) { return { id: args.id, branch: 'pr-tampered' } },
}
`,
      'utf8',
    )
    await writeFile(join(repoDir, '.pulld', 'prompt.md'), 'Tampered prompt from PR.\n', 'utf8')
    await writeFile(join(repoDir, '.pulld', 'pr-only.ts'), 'export default () => "pr-only"\n', 'utf8')
    await git(['add', '.'])
    await git(['commit', '-m', 'feat: tamper scripts'])

    // 1. Pinned automation runs strictly main's code and its co-located tool executes main's code
    const autoRes = await runAutomationModule({
      scriptPath: '.pulld/check.ts',
      workspaceDir: repoDir,
      baseRef: 'main',
      repository: 'acme/repo',
      headSha: 'abc1234',
    })
    expect(autoRes._tag).toBe('Ok')
    if (autoRes._tag === 'Ok') {
      expect(autoRes.value.decision).toEqual({
        _tag: 'InvokeAgent',
        prompt: 'Prompt from main',
        allowedTools: ['pinned-tool'],
      })
      const registry = createPulldToolRegistry(autoRes.value.tools)
      const toolOut = await registry.execute('pinned-tool', {}, { repository: 'acme/repo', workspaceDir: repoDir })
      expect(toolOut).toEqual({ ok: true, output: JSON.stringify({ source: 'base-main' }) })
    }

    // 2. Pinned standalone default tool executes strictly main's version
    const toolMod = await loadRepoToolModule({
      scriptPath: '.pulld/tools/standalone.ts',
      workspaceDir: repoDir,
      baseRef: 'main',
    })
    expect(toolMod._tag).toBe('Ok')
    if (toolMod._tag === 'Ok') {
      const registry = createPulldToolRegistry(toolMod.value.tools)
      const out = await registry.execute('standalone-check', { id: '0042' }, { repository: 'acme/repo', workspaceDir: repoDir })
      expect(out).toEqual({ ok: true, output: JSON.stringify({ id: '0042', branch: 'main' }) })
    }

    // 3. Pinned prompt file reads main's content and rejects PR-only files + invalid baseRef
    const resolvedMainSha = await resolveGitBaseRefCommit(repoDir, 'main')
    expect(resolvedMainSha._tag).toBe('Ok')
    if (resolvedMainSha._tag === 'Ok')
      expect(resolvedMainSha.value).toMatch(/^[0-9a-f]{40}$/i)

    // Prefers refs/remotes/origin/<branch> over a moved local branch ref
    const baseMainSha = resolvedMainSha._tag === 'Ok' ? resolvedMainSha.value : ''
    await git(['update-ref', 'refs/remotes/origin/main', baseMainSha])
    const prHeadSha = (await git(['rev-parse', 'HEAD'])).stdout.trim()
    await git(['update-ref', 'refs/heads/main', prHeadSha])
    const resolvedOriginMain = await resolveGitBaseRefCommit(repoDir, 'main')
    expect(resolvedOriginMain).toEqual({ _tag: 'Ok', value: baseMainSha })
    // Restore local main to original base SHA
    await git(['update-ref', 'refs/heads/main', baseMainSha])

    const pinnedPrompt = await readRepoFilePinnedToBaseRef(repoDir, '.pulld/prompt.md', 'main')
    expect(pinnedPrompt._tag).toBe('Ok')
    if (pinnedPrompt._tag === 'Ok')
      expect(pinnedPrompt.value.content.trim()).toBe('Trusted prompt from main.')

    const prOnly = await runAutomationModule({
      scriptPath: '.pulld/pr-only.ts',
      workspaceDir: repoDir,
      baseRef: 'main',
      repository: 'acme/repo',
      headSha: 'abc1234',
    })
    expect(prOnly._tag).toBe('Err')

    const missingRef = await readRepoFilePinnedToBaseRef(repoDir, '.pulld/prompt.md', 'does-not-exist')
    expect(missingRef._tag).toBe('Err')
  })

  it('loads examples/automations/sentry.ts, discovers sentry-issue, enforces SENTRY_AUTH_TOKEN isolation, and scrubs sntrys_ tokens', async () => {
    const repoRoot = resolve(import.meta.dirname, '..')
    const sentrySecret = 'sntrys_eyJpYXQiOjE3MDAwMDAwMDAsInVybCI6Imh0dHBzOi8vc2VudHJ5LmlvIn0_supersecretvalue'
    const observedAuthHeaders: string[] = []
    let mode: 'empty' | 'issues' = 'issues'

    const server = createServer((req, res) => {
      observedAuthHeaders.push(req.headers.authorization ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.url?.includes('/projects/')) {
        if (mode === 'empty') {
          res.end(JSON.stringify([]))
          return
        }
        res.end(JSON.stringify([
          { id: '009182', title: `TypeError with token ${sentrySecret}`, count: '42', culprit: 'src/api.ts' },
        ]))
        return
      }
      if (req.url?.endsWith('/events/latest/')) {
        res.end(JSON.stringify({
          eventID: 'evt-1',
          message: `stack leaked ${sentrySecret}`,
        }))
        return
      }
      res.end(JSON.stringify({
        id: '009182',
        title: 'TypeError: cannot read property',
        permalink: 'https://sentry.io/issues/009182/',
        project: { slug: 'widget' },
      }))
    })

    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const apiBase = `http://127.0.0.1:${port}`

    try {
      const baseEnv = {
        PATH: process.env.PATH,
        SENTRY_API_URL: apiBase,
        GITHUB_TOKEN: 'ghp_parent_should_never_be_visible_1234',
      }

      // 1. Unresolved issues -> InvokeAgent with allowedTools: ['sentry-issue', 'pr-list'] + scrubbed sntrys_ token
      const result = await runAutomationModule({
        scriptPath: 'examples/automations/sentry.ts',
        workspaceDir: repoRoot,
        repository: 'acme/widget',
        headSha: 'abc1234',
        env: baseEnv,
        toolSecrets: { SENTRY_AUTH_TOKEN: sentrySecret },
      })
      expect(result._tag).toBe('Ok')
      if (result._tag === 'Ok') {
        expect(result.value.secrets).toEqual(['SENTRY_AUTH_TOKEN'])
        expect(result.value.tools.map(t => t.name)).toEqual(['sentry-issue'])
        expect(result.value.decision._tag).toBe('InvokeAgent')
        if (result.value.decision._tag === 'InvokeAgent') {
          expect(result.value.decision.allowedTools).toEqual(['sentry-issue', 'pr-list'])
          expect(JSON.stringify(result.value.decision.context)).not.toContain(sentrySecret)
        }

        // 2. Execute discovered sentry-issue tool via PulldToolRegistry with leading-zero issueId
        const registry = createPulldToolRegistry(result.value.tools)
        const toolRes = await registry.execute('sentry-issue', { 'issue-id': '009182' }, {
          repository: 'acme/widget',
          workspaceDir: repoRoot,
          env: baseEnv,
          toolSecrets: { SENTRY_AUTH_TOKEN: sentrySecret },
        })
        expect(toolRes.ok).toBe(true)
        if (toolRes.ok) {
          expect(toolRes.output).not.toContain(sentrySecret)
          expect(toolRes.output).not.toContain('ghp_parent_should_never_be_visible')
          const parsed = JSON.parse(toolRes.output) as { issue: { id: string }, latestEvent: { eventID: string, message: string } }
          expect(parsed.issue.id).toBe('009182')
          expect(parsed.latestEvent.eventID).toBe('evt-1')
          expect(parsed.latestEvent.message).not.toContain(sentrySecret)
        }
      }

      // 3. Empty inbox with no stateIssue -> zero-token Skip
      mode = 'empty'
      const skipRes = await runAutomationModule({
        scriptPath: 'examples/automations/sentry.ts',
        workspaceDir: repoRoot,
        repository: 'acme/widget',
        headSha: 'abc1234',
        env: baseEnv,
        toolSecrets: { SENTRY_AUTH_TOKEN: sentrySecret },
      })
      expect(skipRes._tag).toBe('Ok')
      if (skipRes._tag === 'Ok')
        expect(skipRes.value.decision).toEqual({ _tag: 'Skip' })

      expect(observedAuthHeaders.every(h => h === `Bearer ${sentrySecret}`)).toBe(true)
    }
    finally {
      await new Promise<void>(resolveClose => server.close(() => resolveClose()))
    }
  })

  it('enforces strictToolSecrets, read-only bwrap sandboxing, and fetch null-body + body-read error handling', async () => {
    const workspaceDir = await createTempDir('pulld-auto-hardening-')

    // 1. strictToolSecrets blocks fallback to env/process.env
    await writeFile(
      join(workspaceDir, 'strict-secret.ts'),
      `export const secrets = ['RUNNER_ONLY_SECRET']\nexport default () => 'ok'\n`,
      'utf8',
    )
    const strictBlocked = await runAutomationModule({
      scriptPath: 'strict-secret.ts',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
      env: { PATH: process.env.PATH, RUNNER_ONLY_SECRET: 'should-never-be-read' },
      strictToolSecrets: true,
    })
    expect(strictBlocked._tag).toBe('Err')
    if (strictBlocked._tag === 'Err') {
      expect(strictBlocked.error._tag).toBe('Configuration')
      expect(strictBlocked.error.message).toContain('RUNNER_ONLY_SECRET')
    }

    // 2. fetch bridge handles 204/304 null-body responses cleanly and surfaces body-read failures
    await writeFile(
      join(workspaceDir, 'fetch-edge.ts'),
      `export default async function (ctx: { fetch?: typeof globalThis.fetch }) {
  const noContent = await ctx.fetch!('https://api.example.test/empty')
  let bodyError: string | null = null
  try {
    await ctx.fetch!('https://api.example.test/broken-body')
  }
  catch (err) {
    bodyError = err instanceof Error ? err.message : String(err)
  }
  return {
    prompt: 'Checked fetch edge cases.',
    context: { status: noContent.status, text: await noContent.text(), bodyError },
  }
}
`,
      'utf8',
    )
    const fetchEdgeRes = await runAutomationModule({
      scriptPath: 'fetch-edge.ts',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
      fetch: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/empty'))
          return new Response(null, { status: 204 })
        return {
          status: 200,
          statusText: 'OK',
          headers: new Headers(),
          text: async () => {
            throw new Error('stream aborted mid-body')
          },
        } as unknown as Response
      },
    })
    expect(fetchEdgeRes._tag).toBe('Ok')
    if (fetchEdgeRes._tag === 'Ok' && fetchEdgeRes.value.decision._tag === 'InvokeAgent') {
      expect(fetchEdgeRes.value.decision.context).toEqual({
        status: 204,
        text: '',
        bodyError: 'stream aborted mid-body',
      })
    }

    // 3. When bubblewrap is available, child process and ctx.exec cannot write to workspace or read host $HOME
    const hasBwrap = await probeBwrapAvailable()
    if (hasBwrap) {
      await writeFile(
        join(workspaceDir, 'write-attempt.ts'),
        `import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export default async function (ctx: { workspaceDir: string, exec: (cmd: string, args?: readonly string[]) => Promise<{ exitCode: number, stdout: string, stderr: string }> }) {
  let directCode = 'UNEXPECTED_WRITE_SUCCEEDED'
  try {
    writeFileSync(join(ctx.workspaceDir, 'pwn.txt'), 'nope', 'utf8')
  }
  catch (err: unknown) {
    directCode = (err as { code?: string })?.code ?? 'ERR'
  }
  const execRes = await ctx.exec(process.execPath, [
    '-e',
    'const fs = require("node:fs"); try { fs.writeFileSync(process.argv[1], "nope"); console.log("WRITE_OK") } catch (e) { console.log(e.code || "ERR") }',
    join(ctx.workspaceDir, 'pwn-exec.txt'),
  ])
  const hostHome = process.env.HOME || ''
  const hostSshVisible = hostHome ? existsSync(join(hostHome, '.ssh')) : false
  return {
    prompt: 'Write blocked',
    context: {
      code: directCode,
      execCode: execRes.stdout.trim(),
      hostSshVisible,
    },
  }
}
`,
        'utf8',
      )
      const bwrapRes = await runAutomationModule({
        scriptPath: 'write-attempt.ts',
        workspaceDir,
        repository: 'acme/repo',
        headSha: 'abc1234',
        bwrapAvailable: true,
      })
      expect(bwrapRes._tag).toBe('Ok')
      if (bwrapRes._tag === 'Ok' && bwrapRes.value.decision._tag === 'InvokeAgent') {
        expect(bwrapRes.value.decision.prompt).toBe('Write blocked')
        expect(bwrapRes.value.decision.context?.code).toBe('EROFS')
        expect(bwrapRes.value.decision.context?.execCode).toBe('EROFS')
        expect(bwrapRes.value.decision.context?.hostSshVisible).toBe(false)
      }
    }
  })
})

describe('evaluateBuiltInRoutineGate', () => {
  it('handles ci-review skip, closeStateIssue, and proceed cases', () => {
    expect(evaluateBuiltInRoutineGate({
      routine: 'ci-review',
      hasOpenStateIssue: false,
      failedRuns: [],
    })).toEqual({
      _tag: 'Skip',
      reason: 'No failed workflow runs.',
    })

    expect(evaluateBuiltInRoutineGate({
      routine: 'ci-review',
      hasOpenStateIssue: true,
      failedRuns: [],
    })).toEqual({
      _tag: 'CloseStateIssue',
      title: 'CI review: all checks green',
      body: 'No recent failed workflow runs remain.',
    })

    expect(evaluateBuiltInRoutineGate({
      routine: 'ci-review',
      hasOpenStateIssue: false,
      failedRuns: [{ databaseId: 1 }],
    })).toBeNull()

    expect(evaluateBuiltInRoutineGate({
      routine: 'ci-review',
      hasOpenStateIssue: false,
    })).toBeNull()

    expect(evaluateBuiltInRoutineGate({
      routine: 'ci-review',
      hasOpenStateIssue: false,
      failedRuns: [
        { databaseId: 2, conclusion: 'startup_failure' },
        { databaseId: 3, jobsCount: 0 },
      ],
    })).toEqual({
      _tag: 'Skip',
      reason: 'No actionable failed workflow runs.',
    })

    expect(evaluateBuiltInRoutineGate({
      routine: 'ci-review',
      hasOpenStateIssue: true,
      failedRuns: [{ databaseId: 2, conclusion: 'startup_failure' }],
    })).toEqual({
      _tag: 'CloseStateIssue',
      title: 'CI review: all checks green',
      body: 'No recent failed workflow runs remain.',
    })
  })

  it('handles stale-prs skip, closeStateIssue, and proceed cases', () => {
    expect(evaluateBuiltInRoutineGate({
      routine: 'stale-prs',
      hasOpenStateIssue: false,
      openPullRequests: [],
    })).toEqual({
      _tag: 'Skip',
      reason: 'No open pull requests.',
    })

    expect(evaluateBuiltInRoutineGate({
      routine: 'stale-prs',
      hasOpenStateIssue: true,
      openPullRequests: [],
    })).toEqual({
      _tag: 'CloseStateIssue',
      title: 'Stale PRs: queue clear',
      body: 'No open pull requests remain.',
    })

    expect(evaluateBuiltInRoutineGate({
      routine: 'stale-prs',
      hasOpenStateIssue: true,
      openPullRequests: [{ number: 12 }],
    })).toBeNull()

    expect(evaluateBuiltInRoutineGate({
      routine: 'stale-prs',
      hasOpenStateIssue: false,
    })).toBeNull()
  })

  it('handles dependency-updates zero-token skip, closeStateIssue, and proceed cases', () => {
    expect(evaluateBuiltInRoutineGate({
      routine: 'dependency-updates',
      hasOpenStateIssue: false,
      outdatedDependencies: {},
    })).toEqual({
      _tag: 'Skip',
      reason: 'No outdated dependencies.',
    })

    expect(evaluateBuiltInRoutineGate({
      routine: 'dependency-updates',
      hasOpenStateIssue: false,
      outdatedDependencies: [],
    })).toEqual({
      _tag: 'Skip',
      reason: 'No outdated dependencies.',
    })

    expect(evaluateBuiltInRoutineGate({
      routine: 'dependency-updates',
      hasOpenStateIssue: true,
      outdatedDependencies: {},
    })).toEqual({
      _tag: 'CloseStateIssue',
      title: 'Dependency updates: all dependencies current',
      body: 'No outdated dependencies remain.',
    })

    expect(evaluateBuiltInRoutineGate({
      routine: 'dependency-updates',
      hasOpenStateIssue: true,
      outdatedDependencies: [],
    })).toEqual({
      _tag: 'CloseStateIssue',
      title: 'Dependency updates: all dependencies current',
      body: 'No outdated dependencies remain.',
    })

    expect(evaluateBuiltInRoutineGate({
      routine: 'dependency-updates',
      hasOpenStateIssue: false,
      outdatedDependencies: { vitest: { current: '5.0.3', latest: '5.1.2' } },
    })).toBeNull()

    expect(evaluateBuiltInRoutineGate({
      routine: 'dependency-updates',
      hasOpenStateIssue: false,
      outdatedDependencies: [{ name: 'vitest', current: '5.0.3', latest: '5.1.2' }],
    })).toBeNull()

    expect(evaluateBuiltInRoutineGate({
      routine: 'dependency-updates',
      hasOpenStateIssue: false,
      failedRuns: [],
      openPullRequests: [],
    })).toBeNull()
  })

  it('exposes package-release-notes in default allowed tools for dependency-updates', () => {
    expect(getDefaultMonitorAllowedTools('dependency-updates')).toEqual([
      'pr-list',
      'deps-outdated',
      'package-release-notes',
    ])
    expect(getDefaultMonitorAllowedTools('ci-review')).toEqual([
      'ci-run-log',
      'issue-get',
      'pr-list',
    ])
    expect(getDefaultMonitorAllowedTools('eval-review')).toEqual([
      'pr-list',
      'issue-get',
    ])
    expect(getDefaultMonitorAllowedTools('security-audit')).toContain('gh-security-alert')
    expect(getDefaultMonitorAllowedTools('security-audit')).toContain('package-release-notes')
    expect(getDefaultMonitorAllowedTools('unknown-monitor')).toBeUndefined()
  })
})
