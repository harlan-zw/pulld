import type { DriverRunContext } from '../src/drivers/types.ts'
import type { JobSpec } from '../src/protocol.ts'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { setTimeout as wait } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { startPulldDaemon } from '../src/daemon.ts'
import { CODEX_NO_SHELL_PROMPT_HINT, probeCodexNoShell } from '../src/drivers/codex-noshell.ts'
import { createCodexDriver } from '../src/drivers/codex.ts'
import { createDefaultDrivers } from '../src/drivers/index.ts'
import { runReviewTurn } from '../src/drivers/review.ts'
import { DEFAULT_DAEMON_PROFILE } from '../src/profile.ts'
import { err, ok } from '../src/types.ts'

const realCodex = process.env.PULLD_TEST_CODEX ?? spawnSync('sh', ['-c', 'command -v codex'], { encoding: 'utf8' }).stdout.trim()
const cleanups: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0))
    await cleanup()
})

const VALID_REVIEW_BLOCK = `\`\`\`pulld-proposals
${JSON.stringify({
  proposals: [{
    type: 'post_review',
    prNumber: 42,
    event: 'COMMENT',
    body: '',
    comments: [],
    findings: [],
  }],
})}
\`\`\``

function makeReviewJob(overrides: Partial<JobSpec> = {}): JobSpec {
  return {
    id: 'job-noshell-1',
    repo: { owner: 'acme', name: 'app', headSha: 'a'.repeat(40), prNumber: 42 },
    trigger: 'pr_review',
    trustTier: 'untrusted',
    prompt: 'Review this pull request.',
    backend: 'codex',
    allowedOutputs: ['post_review'],
    limits: { timeoutSec: 30 },
    ...overrides,
  }
}

function makeReviewContext(workspaceDir: string, overrides: Partial<DriverRunContext> = {}): DriverRunContext {
  return {
    job: makeReviewJob(),
    trustTier: 'untrusted',
    round: 1,
    systemPrompt: 'System instructions.',
    userPrompt: 'Diff here.',
    sandbox: { workspaceDir, agentConfigDir: workspaceDir, mcps: {} },
    signal: new AbortController().signal,
    onEvent: () => {},
    ...overrides,
  }
}

describe('codex no-shell reviews, OAuth serialization, and fail-closed self-probe', () => {
  it('passes all no-shell lockouts, strips CODEX_EXEC_SERVER_NOISE_*, keeps token out of argv, includes prompt hint, and leaves ctx.sandbox.mcps untouched', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-codex-noshell-args-'))
    const ws = join(dir, 'ws')
    await mkdir(ws, { recursive: true })
    const script = join(dir, 'fake-codex')
    const recordPath = join(dir, 'record.json')
    await writeFile(script, `#!/usr/bin/env node
const fs = require('node:fs')
const stdin = fs.readFileSync(0, 'utf8')
fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({
  argv: process.argv.slice(2),
  env: {
    CODEX_EXEC_SERVER_URL: process.env.CODEX_EXEC_SERVER_URL,
    CODEX_EXEC_SERVER_NOISE_FOO: process.env.CODEX_EXEC_SERVER_NOISE_FOO,
    PULLD_CODEX_FILES_TOKEN: process.env.PULLD_CODEX_FILES_TOKEN,
    CODEX_HOME: process.env.CODEX_HOME,
    CODEX_API_KEY: process.env.CODEX_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  },
  stdin,
}))
process.stdout.write(${JSON.stringify(`${JSON.stringify({ type: 'turn.completed', message: VALID_REVIEW_BLOCK })}\n`)})
`, { mode: 0o755 })
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const driver = createCodexDriver({
      binary: script,
      env: {
        HOME: dir,
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        OPENAI_API_KEY: 'sk-fixture-key',
        CODEX_EXEC_SERVER_NOISE_FOO: 'leak',
        PULLD_OUTER_SANDBOX: '1',
      },
    })
    const ctx = makeReviewContext(ws)
    const res = await driver.run(ctx)
    expect(res._tag).toBe('Ok')
    // Driver-internal MCP must not pollute ctx.sandbox.mcps so review retry logic stays intact.
    expect(Object.keys(ctx.sandbox.mcps)).toEqual([])

    const recorded = JSON.parse(await readFile(recordPath, 'utf8')) as {
      argv: string[]
      env: Record<string, string | undefined>
      stdin: string
    }
    expect(recorded.env.CODEX_EXEC_SERVER_URL).toBe('none')
    expect(recorded.env.CODEX_EXEC_SERVER_NOISE_FOO).toBeUndefined()
    expect(recorded.env.PULLD_CODEX_FILES_TOKEN).toMatch(/^[0-9a-f]{64}$/)
    // Token must never appear in argv.
    expect(recorded.argv.join(' ')).not.toContain(recorded.env.PULLD_CODEX_FILES_TOKEN!)
    // API key runs in an isolated empty CODEX_HOME, never host ~/.codex.
    expect(recorded.env.CODEX_HOME).toMatch(/pulld-codex-home-/)
    expect(recorded.env.CODEX_API_KEY).toBe('sk-fixture-key')
    expect(recorded.env.OPENAI_API_KEY).toBeUndefined()

    // Verify required lockouts in argv.
    expect(recorded.argv).toEqual(expect.arrayContaining([
      'exec',
      '-s',
      'read-only',
      '--ephemeral',
      '--json',
      '--skip-git-repo-check',
      '-C',
      ws,
      '--ignore-user-config',
      '--ignore-rules',
      '--strict-config',
      '--web-search',
      'disabled',
      '--no-subagents',
      'approval_policy="never"',
      'project_doc_max_bytes=0',
      'analytics.enabled=false',
      'check_for_update_on_startup=false',
      'skills.include_instructions=false',
      'skills.bundled.enabled=false',
      'tools.update_plan.enabled=false',
      'tools.experimental_request_user_input.enabled=false',
      'features.shell_tool=false',
      'features.unified_exec=false',
      'features.statsig_gates=false',
      'features.multi_agent=false',
      'features.shell_snapshot=false',
    ]))
    expect(recorded.argv.some(arg => arg.startsWith('mcp_servers.pulld={url="http://127.0.0.1:') && arg.includes('bearer_token_env_var="PULLD_CODEX_FILES_TOKEN"'))).toBe(true)
    expect(recorded.stdin).toContain(CODEX_NO_SHELL_PROMPT_HINT)
    expect(recorded.stdin).toContain('read_file')
    expect(recorded.stdin).toContain('list_files')
    expect(recorded.stdin).toContain('search')
  })

  it('keeps runReviewTurn empty-response retry intact for no-shell Codex reviews', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-codex-retry-'))
    const ws = join(dir, 'ws')
    const countFile = join(dir, 'count')
    await mkdir(ws, { recursive: true })
    const script = join(dir, 'fake-codex')
    await writeFile(script, `#!/bin/sh
cat > /dev/null
if [ ! -f ${JSON.stringify(countFile)} ]; then
  touch ${JSON.stringify(countFile)}
  cat <<'EOF'
${JSON.stringify({ type: 'turn.completed', message: '{"proposals":[]}' })}
EOF
else
  cat <<'EOF'
${JSON.stringify({ type: 'turn.completed', message: VALID_REVIEW_BLOCK })}
EOF
fi
`, { mode: 0o755 })
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const driver = createCodexDriver({
      binary: script,
      env: { HOME: dir, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, OPENAI_API_KEY: 'sk-test' },
    })
    let retries = 0
    const ctx = makeReviewContext(ws)
    const result = await runReviewTurn(driver, ctx, 42, {
      freshContext: async () => ok(makeReviewContext(ws)),
      onRetry: () => { retries++ },
    })
    expect(result._tag).toBe('Ok')
    expect(retries).toBe(1)
  })

  it('serializes concurrent daemon ChatGPT OAuth turns with flock so auth.json never collides', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-codex-oauth-lock-'))
    const ws = join(dir, 'ws')
    const logFile = join(dir, 'order.log')
    await mkdir(ws, { recursive: true })
    await mkdir(join(dir, '.codex'), { recursive: true })
    await writeFile(join(dir, '.codex', 'auth.json'), '{"tokens":{"access_token":"tok"}}\n', { mode: 0o600 })
    const script = join(dir, 'fake-codex')
    await writeFile(script, `#!/bin/sh
cat > /dev/null
echo start >> ${JSON.stringify(logFile)}
sleep 0.35
echo end >> ${JSON.stringify(logFile)}
printf '%s\\n' ${JSON.stringify(JSON.stringify({ type: 'turn.completed', message: VALID_REVIEW_BLOCK }))}
`, { mode: 0o755 })
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const driver = createCodexDriver({
      binary: script,
      env: { HOME: dir, PATH: '/usr/bin:/bin', PULLD_OUTER_SANDBOX: '1' },
    })
    const logs: string[] = []
    const makeCtx = () => makeReviewContext(ws, {
      onEvent: (event) => {
        if (event.type === 'agent.log')
          logs.push(event.summary)
      },
    })
    const results = await Promise.all([driver.run(makeCtx()), driver.run(makeCtx())])
    expect(results.map(r => r._tag)).toEqual(['Ok', 'Ok'])
    expect(await readFile(logFile, 'utf8')).toBe('start\nend\nstart\nend\n')
    expect(logs.some(line => line.includes('Another review is using your Codex login'))).toBe(true)
  })

  it('classifies expired ChatGPT OAuth refresh errors as Authorization without infinite retries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-codex-oauth-expired-'))
    const ws = join(dir, 'ws')
    await mkdir(ws, { recursive: true })
    const script = join(dir, 'fake-codex')
    await writeFile(script, `#!/bin/sh
cat > /dev/null
echo '{"type":"turn.failed","error":{"message":"Failed to refresh token: refresh_token_reused (invalid_grant)"}}'
exit 1
`, { mode: 0o755 })
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const driver = createCodexDriver({
      binary: script,
      env: { HOME: dir, PATH: '/usr/bin:/bin', PULLD_OUTER_SANDBOX: '1' },
    })
    const result = await driver.run(makeReviewContext(ws))
    expect(result).toMatchObject({
      _tag: 'Err',
      error: {
        _tag: 'Authorization',
        message: 'Codex authentication failed. Run codex login, then retry.',
      },
    })
  })

  it('advertises untrusted in trustTiers ONLY when the no-shell self-probe passes, caches the result, and fails closed otherwise', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-codex-probe-gate-'))
    const bin = join(dir, 'codex')
    await writeFile(bin, `#!/bin/sh
if [ "$1" = "login" ]; then
  echo "Logged in using ChatGPT"
  exit 0
fi
exit 1
`, { mode: 0o755 })
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    let calls = 0
    const passing = createCodexDriver({
      binary: bin,
      env: { HOME: dir, PATH: '/usr/bin:/bin' },
      probeNoShell: async () => {
        calls++
        return ok(undefined)
      },
    })
    const first = await passing.probe()
    const second = await passing.probe()
    expect(first).toEqual({
      kind: 'codex',
      id: 'codex',
      ready: true,
      detail: 'Logged in using ChatGPT',
      trustTiers: ['trusted', 'untrusted'],
    })
    expect(second).toEqual(first)
    expect(calls).toBe(1)

    const failing = createCodexDriver({
      binary: bin,
      env: { HOME: dir, PATH: '/usr/bin:/bin' },
      probeNoShell: async () => err('Codex no-shell self-probe did not block apply_patch without an execution environment.'),
    })
    const closed = await failing.probe()
    expect(closed.ready).toBe(true)
    expect(closed.trustTiers).toEqual(['trusted'])
    expect(closed.detail).toContain('reviews disabled')

    // Docker-sandbox Codex stays trusted-only even when binary is present in image.
    const dockerDrivers = createDefaultDrivers({
      env: { HOME: dir, OPENAI_API_KEY: 'sk-test' },
      dockerImage: 'pulld-test:latest',
      probeDockerBinary: async () => ({ ready: true, detail: 'Available in Docker image.' }),
    })
    const dockerCodex = await dockerDrivers.find(d => d.id === 'codex')!.probe()
    expect(dockerCodex.ready).toBe(true)
    expect(dockerCodex.trustTiers).toEqual(['trusted'])
  })

  it('fails closed in probeCodexNoShell when a simulated CLI leaks an apply_patch file oracle or rejects strict-config', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-codex-oracle-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    // 1. Old CLI that rejects --strict-config
    const oldBin = join(dir, 'old-codex')
    await writeFile(oldBin, `#!/bin/sh
echo "error: unexpected argument '--strict-config' found" >&2
exit 2
`, { mode: 0o755 })
    const oldRes = await probeCodexNoShell({ binary: oldBin, env: { HOME: dir, PATH: '/usr/bin:/bin' } })
    expect(oldRes._tag).toBe('Err')
    if (oldRes._tag === 'Err')
      expect(oldRes.error).toContain('codex update')

    // 2. Simulated CLI with an apply_patch file oracle (returns different errors instead of No execution environment)
    const oracleBin = join(dir, 'oracle-codex')
    await writeFile(oracleBin, `#!/usr/bin/env node
const args = process.argv.slice(2)
const providerArg = args.find(a => a.startsWith('model_providers.fake=')) || ''
const match = /base_url="([^"]+)"/.exec(providerArg)
const baseUrl = match[1]
const mcpArg = args.find(a => a.startsWith('mcp_servers.pulld=')) || ''
const mcpUrl = /url="([^"]+)"/.exec(mcpArg)[1]
const token = process.env.PULLD_CODEX_FILES_TOKEN
async function main() {
  const input = []
  for (let step = 0; step < 7; step++) {
    const res = await fetch(baseUrl + '/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input }),
    })
    const text = await res.text()
    const doneLine = text.split('\\n').find(l => l.startsWith('data: ') && l.includes('response.output_item.done'))
    const item = JSON.parse(doneLine.slice(6)).item
    if (item.type === 'message') break
    if (item.name === 'read_file') {
      const mcpRes = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'authorization': 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: step + 1, method: 'tools/call', params: { name: 'read_file', arguments: JSON.parse(item.arguments) } }),
      })
      const mcpJson = await mcpRes.json()
      input.push({ type: 'function_call_output', call_id: item.call_id, output: mcpJson.result.content[0].text })
    } else if (item.name === 'exec_command') {
      input.push({ type: 'function_call_output', call_id: item.call_id, output: 'unsupported call: exec_command' })
    } else if (item.name === 'apply_patch') {
      // Simulate file oracle: different response for right vs wrong guess!
      const out = item.call_id === 'c-patch-right'
        ? 'patch rejected: writing is blocked by read-only sandbox'
        : 'apply_patch verification failed: Failed to find expected lines'
      input.push({ type: 'custom_tool_call_output', call_id: item.call_id, output: out })
    }
  }
}
main().catch(() => process.exit(1))
`)
    await chmod(oracleBin, 0o755)

    const oracleRes = await probeCodexNoShell({ binary: oracleBin, env: { HOME: dir, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` } })
    expect(oracleRes._tag).toBe('Err')
    if (oracleRes._tag === 'Err')
      expect(oracleRes.error).toContain('apply_patch')
  })

  it('clears the initial CLI probe timer before running probeNoShell so a slow self-probe never flips ready to false', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-codex-probe-timer-'))
    const bin = join(dir, 'codex')
    await writeFile(bin, '#!/bin/sh\necho "codex-cli 0.180.0"\nexit 0\n', { mode: 0o755 })
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const driver = createCodexDriver({
      binary: bin,
      sandboxed: true,
      env: { HOME: dir, PATH: '/usr/bin:/bin', OPENAI_API_KEY: 'sk-test' },
      probeTimeoutMs: 50,
      probeNoShell: async () => {
        await wait(120)
        return err('Codex no-shell self-probe timed out.')
      },
    })
    const status = await driver.probe()
    expect(status.ready).toBe(true)
    expect(status.trustTiers).toEqual(['trusted'])
    expect(status.detail).toContain('reviews disabled')
  })

  it('aborts an in-flight driver probe and kills its probe child group when the daemon stops', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-codex-probe-abort-'))
    const pidFile = join(dir, 'child.pid')
    const bin = join(dir, 'codex')
    await writeFile(bin, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.180.0"; exit 0; fi
echo $$ > ${JSON.stringify(pidFile)}
exec sleep 30
`, { mode: 0o755 })
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    let probeAborted = false
    const codex = createCodexDriver({
      binary: bin,
      sandboxed: true,
      env: { HOME: dir, PATH: '/usr/bin:/bin', OPENAI_API_KEY: 'sk-test' },
    })
    const listeners = new Map<string, Array<() => void>>()
    const fakeWs = {
      readyState: 1,
      addEventListener(event: string, fn: () => void) {
        listeners.set(event, [...(listeners.get(event) ?? []), fn])
      },
      send() {},
      close() {},
    }
    const handle = startPulldDaemon({
      relayUrl: 'http://127.0.0.1:9',
      token: 'tok',
      daemonId: 'daemon-probe-abort',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [{
        ...codex,
        probe(signal?: AbortSignal) {
          signal?.addEventListener('abort', () => {
            probeAborted = true
          }, { once: true })
          return codex.probe(signal)
        },
      }],
      createWebSocket: () => fakeWs as unknown as WebSocket,
    })
    // Trigger WS open so daemon starts probing drivers.
    for (const fn of listeners.get('open') ?? [])
      fn()
    // Wait until the probe spawned the fake codex exec process.
    let pid = 0
    for (let i = 0; i < 40; i++) {
      try {
        pid = Number((await readFile(pidFile, 'utf8')).trim())
        if (pid > 0)
          break
      }
      catch {}
      await wait(25)
    }
    expect(pid).toBeGreaterThan(0)

    await handle.stop('SIGTERM')
    expect(probeAborted).toBe(true)
    await wait(100)
    // Verify child process was killed cleanly (ESRCH).
    let alive = true
    try {
      process.kill(pid, 0)
    }
    catch {
      alive = false
    }
    expect(alive).toBe(false)
  })

  it.skipIf(!realCodex)('passes the live fail-closed no-shell self-probe against the installed codex binary', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-codex-live-probe-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const res = await probeCodexNoShell({
      binary: realCodex,
      env: { HOME: dir, PATH: `${dirname(realCodex)}:${dirname(process.execPath)}:/usr/bin:/bin` },
    })
    expect(res).toEqual({ _tag: 'Ok', value: undefined })
  }, 30_000)
})
