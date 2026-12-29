import type { AgentDriver } from '../src/drivers/types.ts'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli.ts'
import { runDoctor, runLocalReview } from '../src/index.ts'
import { loadDaemonProfile } from '../src/profile.ts'

const dirs: string[] = []

async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), 'pulld-first-review-'))
  dirs.push(cwd)
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  git('init', '-b', 'main')
  await writeFile(join(cwd, 'README.md'), 'hello\n')
  git('add', 'README.md')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'chore: init')
  await writeFile(join(cwd, 'README.md'), 'hello world\n')
  return { cwd, env: { HOME: cwd, XDG_CONFIG_HOME: cwd, PATH: cwd } }
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true })
})

const readyDriver: AgentDriver = {
  id: 'codex',
  probe: async () => ({ kind: 'codex', id: 'codex', ready: true }),
  run: async () => ({ _tag: 'Err', error: { _tag: 'Permanent', message: 'unexpected invocation' } }),
  resume: async () => ({ _tag: 'Err', error: { _tag: 'Permanent', message: 'unexpected resume' } }),
}
const checkSandbox = () => ({ status: 'pass' as const, detail: 'Ready.' })

describe('first local review', () => {
  it('does not report a host-only OpenCode install as ready for local review', async () => {
    const { cwd, env } = await fixture()
    await writeFile(join(cwd, 'opencode'), '#!/bin/sh\necho opencode\n', { mode: 0o755 })
    const doctor = await runDoctor({ env, checkSandbox, platform: 'linux' })
    expect(doctor.ok).toBe(false)
    expect(doctor.drivers.some(driver => driver.id === 'http')).toBe(false)
    expect(doctor.checks.find(c => c.id === 'drivers')?.remedy).toContain('OPENAI_API_KEY')
    expect(doctor.drivers.find(driver => driver.id === 'opencode')).toMatchObject({
      ready: false,
      detail: expect.stringContaining('OPENROUTER_API_KEY'),
    })
  })

  describe('with OpenCode and a key', () => {
    async function check(extraEnv: Record<string, string>, profile = '', bwrapAvailable = true) {
      const { cwd, env: home } = await fixture()
      await writeFile(join(cwd, 'opencode'), '#!/bin/sh\necho opencode\n', { mode: 0o755 })
      const profilePath = join(cwd, 'profile.yaml')
      await writeFile(profilePath, `driverOrder: [opencode]\n${profile}`)
      const env = { ...home, OPENAI_API_KEY: 'key', ...extraEnv }
      const doctor = await runDoctor({ env, profilePath, checkSandbox })
      const review = await runLocalReview({ cwd, env, profilePath, ...(bwrapAvailable ? { bwrapAvailable } : { unsafeNoSandbox: true }) })
      return { ok: doctor.ok, driver: doctor.drivers.find(driver => driver.id === 'opencode'), check: doctor.checks.find(c => c.id === 'drivers'), review }
    }

    it('says in doctor what a review would say, when no model is named', async () => {
      const { ok, driver, check: drivers, review } = await check({})
      expect(ok).toBe(false)
      expect(driver).toMatchObject({ ready: false, detail: expect.stringContaining('PULLD_OPENCODE_MODEL') })
      expect(drivers).toMatchObject({ status: 'fail', remedy: expect.stringContaining('PULLD_OPENCODE_MODEL') })
      expect(review).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('PULLD_OPENCODE_MODEL') } })
    })

    it('needs a named model without a sandbox too', async () => {
      const { review } = await check({ OPENAI_API_KEY: '' }, '', false)
      expect(review).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('PULLD_OPENCODE_MODEL') } })
    })

    it('says why a model needs its provider', async () => {
      const { ok, driver } = await check({ PULLD_OPENCODE_MODEL: 'gpt-5.5' })
      expect(ok).toBe(false)
      expect(driver?.detail).toContain('several providers can offer the same model')
    })

    it.each([
      [{ PULLD_OPENCODE_MODEL: 'openai/gpt-5.5' }, ''],
      [{}, 'models:\n  opencode: openai/gpt-5.5\n'],
    ])('is ready with a named model: %j %j', async (env, profile) => {
      const { ok, driver } = await check(env as Record<string, string>, profile)
      expect(driver?.ready).toBe(true)
      expect(ok).toBe(true)
    })
  })

  it('selects the configured HTTP model without a profile and keeps it through init', async () => {
    const { cwd, env: home } = await fixture()
    const env = { ...home, PULLD_HTTP_BASE_URL: 'http://127.0.0.1:11434', PULLD_HTTP_MODEL: 'local-model' }
    const models: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url) === `${env.PULLD_HTTP_BASE_URL}/v1/models`)
        return Response.json({ data: [{ id: 'local-model' }] })
      if (String(url) !== `${env.PULLD_HTTP_BASE_URL}/v1/chat/completions`)
        throw new Error(`Unexpected URL: ${url}`)
      models.push(JSON.parse(String(init?.body)).model)
      const proposal = { type: 'post_review', prNumber: 1, event: 'COMMENT', body: '', comments: [], findings: [] }
      const content = ['```pulld-proposals', JSON.stringify({ proposals: [proposal] }), '```'].join('\n')
      return Response.json({ choices: [{ message: { role: 'assistant', content } }] })
    })

    const doctor = await runDoctor({ env, checkSandbox })
    expect(doctor.drivers.find(driver => driver.id === 'http')?.ready).toBe(true)
    expect(doctor.ok).toBe(true)
    const review = await runLocalReview({ cwd, env, bwrapAvailable: true })
    expect(review).toMatchObject({ _tag: 'Ok', value: { status: 'reviewed', backend: 'http' } })
    expect(models).toEqual(['local-model'])

    expect(await runCli(['init', '--mode', 'review-only'], { cwd, env, stdout: () => {} })).toBe(0)
    const profile = await loadDaemonProfile(join(cwd, 'pulld', 'profile.yaml'))
    expect(profile).toMatchObject({ _tag: 'Ok', value: { driverOrder: ['http'] } })

    await writeFile(join(cwd, 'pulld', 'profile.yaml'), 'driverOrder: [claude, codex, agy, opencode]\n')
    expect((await runDoctor({ env, checkSandbox })).ok).toBe(false)
    expect((await runLocalReview({ cwd, env, bwrapAvailable: true }))._tag).toBe('Err')
    expect(models).toEqual(['local-model'])
  })

  it('reports a missing HTTP model before contacting the provider', async () => {
    const options = await fixture()
    const env = { ...options.env, PULLD_HTTP_BASE_URL: 'http://127.0.0.1:1' }
    const doctor = await runDoctor({ env, checkSandbox })
    const review = await runLocalReview({ ...options, env, driver: 'http', bwrapAvailable: true })
    expect(doctor.drivers.find(driver => driver.id === 'http')?.detail).toContain('PULLD_HTTP_MODEL')
    expect(review).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('PULLD_HTTP_MODEL') } })
  })

  it('can configure HTTP after init when no provider was ready yet', async () => {
    const { cwd, env } = await fixture()
    expect(await runCli(['init', '--mode', 'review-only'], { cwd, env, stdout: () => {} })).toBe(0)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [{ id: 'local-model' }] }))
    const doctor = await runDoctor({
      env: { ...env, OLLAMA_HOST: '127.0.0.1:11434', OLLAMA_MODEL: 'local-model' },
      checkSandbox,
    })
    expect(doctor.ok).toBe(true)
  })

  it('respects an explicit provider order in both doctor and local review', async () => {
    const options = await fixture()
    const profilePath = join(options.cwd, 'profile.yaml')
    await writeFile(profilePath, 'driverOrder: [opencode]\n')
    const params = { ...options, profilePath, drivers: [readyDriver] }
    const doctor = await runDoctor({ ...params, checkSandbox })
    const review = await runLocalReview({ ...params, bwrapAvailable: true })
    expect(doctor.ok).toBe(false)
    expect(doctor.checks.find(c => c.id === 'drivers')?.remedy).toContain('--driver codex')
    expect(review).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('--driver codex') } })
  })

  it('reports malformed local configuration before selecting another provider', async () => {
    const options = await fixture()
    const profilePath = join(options.cwd, 'profile.yaml')
    await writeFile(profilePath, 'driverOrder: [')
    const params = { ...options, profilePath, drivers: [readyDriver] }
    const doctor = await runDoctor({ ...params, checkSandbox })
    const review = await runLocalReview({ ...params, bwrapAvailable: true })
    expect(doctor.checks.find(c => c.id === 'drivers')).toMatchObject({ status: 'fail', detail: expect.stringContaining('Invalid YAML') })
    expect(review).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration', message: expect.stringContaining('Invalid YAML') } })
  })

  it.each(['codex', undefined] as const)('explains on a Mac why an installed Codex with a key cannot review, and names what can (asked for: %s)', async (driver) => {
    const { env, ...options } = await fixture()
    await writeFile(join(options.cwd, 'codex'), '#!/bin/sh\necho codex\n', { mode: 0o755 })
    const withKey = { ...env, OPENAI_API_KEY: 'a key that would work on Linux' }
    const doctor = await runDoctor({ env: withKey, platform: 'darwin', checkSandbox })
    const review = await runLocalReview({ ...options, env: withKey, ...(driver ? { driver } : {}), platform: 'darwin', probeSandbox: () => true })
    if (review._tag === 'Ok')
      throw new Error('This review must not start.')
    const { message } = review.error
    const reason = 'Pulldemon cannot review with Codex on a Mac yet, because macOS lets an agent with a shell read secrets'
    expect(doctor.drivers.find(status => status.kind === 'codex')).toMatchObject({ ready: false, detail: expect.stringContaining(reason) })
    if (driver)
      expect(message).toContain(reason)
    // Nobody can fix this, so the next step must be another agent.
    const drivers = doctor.checks.find(check => check.id === 'drivers')
    expect(`${message}${drivers?.remedy}`).not.toContain('Fix that')
    expect(drivers).toMatchObject({ status: 'fail', remedy: expect.stringMatching(/OpenCode.*review --driver http/) })
    for (const kind of ['http', 'opencode'])
      expect(message).toContain(`review --driver ${kind}`)
    expect(message).not.toContain('--driver codex')
  })

  it.each([{}, { unsafeNoSandbox: true }])('never sends a Mac user to a ChatGPT login: %o', async (extra) => {
    const { env, ...options } = await fixture()
    const review = await runLocalReview({ ...options, env, platform: 'darwin', probeSandbox: () => true, ...extra })
    expect(review).toMatchObject({ _tag: 'Err', error: { message: expect.not.stringContaining('codex login') } })
    expect(review).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('claude auth login') } })
  })

  it.each(['linux', 'darwin'] as const)('does not send you to a login that it refuses (%s)', async (platform) => {
    const { env } = await fixture()
    const remedy = async (extra: NodeJS.ProcessEnv) => (await runDoctor({ env: { ...env, ...extra }, platform, checkSandbox })).checks.find(check => check.id === 'drivers')?.remedy
    // A CI job may never use a person's own login.
    expect(await remedy({ CI: 'true' })).toMatch(/^Configure .*OpenCode with OPENAI_API_KEY.*, or select a local model/)
    if (platform === 'linux')
      expect(await remedy({})).toMatch(/^Sign in to Claude Code, configure /)
  })

  it('uses Seatbelt for a macOS review if the native probe succeeds', async () => {
    const options = await fixture()
    let command: string | undefined
    const review = await runLocalReview({
      ...options,
      platform: 'darwin',
      probeSandbox: binary => binary === '/usr/bin/sandbox-exec',
      drivers: [{
        ...readyDriver,
        id: 'claude',
        probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
        run: async (ctx) => {
          command = ctx.sandbox.wrapCommand?.('codex', [], {})?.command
          return { _tag: 'Ok', value: { finalText: '', proposals: [{
            type: 'post_review',
            prNumber: 1,
            event: 'COMMENT',
            body: '',
            comments: [],
            findings: [],
          }] } }
        },
      }],
    })
    expect(review).toMatchObject({ _tag: 'Ok', value: { status: 'reviewed' } })
    expect(command).toBe('/usr/bin/sandbox-exec')
  })

  it.each([
    { flag: true, wrapped: false },
    { flag: false, wrapped: true },
  ])('wraps the agent when a sandbox works, unless --unsafe-no-sandbox is set (flag: $flag)', async ({ flag, wrapped }) => {
    const options = await fixture()
    let hasWrapper: boolean | undefined
    const review = await runLocalReview({
      ...options,
      platform: 'linux',
      probeSandbox: binary => binary === 'bwrap',
      unsafeNoSandbox: flag,
      drivers: [{
        ...readyDriver,
        run: async (ctx) => {
          hasWrapper = ctx.sandbox.wrapCommand !== undefined
          return { _tag: 'Ok', value: { finalText: '', proposals: [{
            type: 'post_review',
            prNumber: 1,
            event: 'COMMENT',
            body: '',
            comments: [],
            findings: [],
          }] } }
        },
      }],
    })
    expect(review).toMatchObject({ _tag: 'Ok', value: { status: 'reviewed' } })
    expect(hasWrapper).toBe(wrapped)
  })

  it('fails doctor when the platform has no supported local sandbox', async () => {
    const doctor = await runDoctor({ platform: 'win32', env: { PULLD_OUTER_SANDBOX: '1' }, drivers: [readyDriver] })
    expect(doctor.checks.find(c => c.id === 'sandbox')?.status).toBe('fail')
    expect(doctor.ok).toBe(false)
  })

  it('warns about review settings that do nothing, and still passes', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'pulld-settings-'))
    const settings = async (yaml: string) => {
      await writeFile(join(cwd, '.pulld.yaml'), yaml)
      const doctor = await runDoctor({ cwd, drivers: [readyDriver], checkSandbox })
      return { ok: doctor.ok, check: doctor.checks.find(({ id }) => id === 'settings') }
    }
    try {
      expect(await settings('preset: balanced\n')).toEqual({ ok: true, check: undefined })
      expect(await settings('gate:\n  directionMode: live\n')).toMatchObject({ ok: true, check: { status: 'warn', detail: 'Pulldemon does not know this setting in .pulld.yaml, so it does nothing: gate.directionMode.', remedy: expect.stringContaining('workflows.md') } })
      expect(await settings('autoMerge: perhaps\n')).toMatchObject({ ok: true, check: { status: 'warn', detail: 'autoMerge must be a boolean.' } })
    }
    finally {
      await rm(cwd, { recursive: true })
    }
  })

  it('preserves an explicit zero daemon count from a private relay', async () => {
    const report = await runDoctor({
      relayUrl: 'https://relay.example.com',
      drivers: [readyDriver],
      checkSandbox,
      fetch: async () => Response.json({ ok: true, connectedWorkers: 0 }),
    })
    expect(report.checks.find(check => check.id === 'relay')).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('0 daemons'),
    })
  })

  it('distinguishes public relay health from connected daemon count', async () => {
    const report = await runDoctor({
      relayUrl: 'https://relay.pulld.dev',
      drivers: [readyDriver],
      checkSandbox,
      fetch: async () => Response.json({ ok: true, mode: 'multi_tenant' }),
    })
    expect(report.checks.find(check => check.id === 'relay')).toMatchObject({
      detail: expect.stringContaining('unknown'),
      remedy: expect.stringContaining('pulldemon status'),
    })
  })
})
