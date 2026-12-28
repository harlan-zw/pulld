import type { ClaudeAuthenticationOptions } from '../src/drivers/index.ts'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { renewClaudeLogin } from '../src/claude-readiness.ts'
import { checkClaudeAuthentication, withClaudeReadiness } from '../src/drivers/index.ts'
import { checkOwnReview } from '../src/setup-help.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0))
    await cleanup()
})

function fixture(scenario: string): ClaudeAuthenticationOptions {
  return {
    command: process.execPath,
    args: ['--experimental-strip-types', fileURLToPath(new URL('./fixtures/claude-auth.ts', import.meta.url)), scenario],
    env: { ...process.env },
    timeoutMs: 2000,
  }
}

/**
 * Does what the real Claude Code does with an old login: it answers at once, and starts to renew the login too.
 * 2.1.292 then ends without waiting. Anthropic made a new login by then, so the saved one works never again.
 */
async function claudeWithOldLogin() {
  const root = await mkdtemp(join(tmpdir(), 'pulld-old-login-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const renewals: string[] = []
  const server = createServer((request, response) => {
    renewals.push(request.url ?? '')
    response.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => server.close())
  const address = server.address()
  const proxy = `http://127.0.0.1:${typeof address === 'object' ? address?.port : ''}`
  await writeFile(join(root, 'claude'), `#!${process.execPath}
if (process.argv.includes('auth')) console.log('{"loggedIn":true}')
const { env } = process
require('node:fs').appendFileSync(process.env.HOME + '/starts', JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), reports: env.DISABLE_TELEMETRY !== '1' }) + '\\n')
const proxies = [env.HTTPS_PROXY, env.https_proxy, env.HTTP_PROXY, env.http_proxy, env.ALL_PROXY, env.all_proxy]
for (const proxy of proxies) {
  if (proxy) fetch(proxy + '/renew').catch(() => {})
  else fetch('${proxy}/direct').catch(() => {})
}
`)
  await chmod(join(root, 'claude'), 0o755)
  return { renewals, env: { HOME: root, PATH: root, HTTPS_PROXY: proxy, https_proxy: proxy, HTTP_PROXY: proxy, http_proxy: proxy, ALL_PROXY: proxy, all_proxy: proxy, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' } }
}

it('only asks for the saved login, and never starts to renew it', async () => {
  const { env, renewals } = await claudeWithOldLogin()
  expect(await checkClaudeAuthentication({ command: join(env.HOME, 'claude'), env })).toEqual({ _tag: 'Ok', value: { authenticated: true } })
  await new Promise(resolve => setTimeout(resolve, 300))
  expect(renewals).toEqual([])
})

it('starts Claude Code with no settings, in a private folder of its own', async () => {
  const { env } = await claudeWithOldLogin()
  await checkClaudeAuthentication({ command: join(env.HOME, 'claude'), env })
  await renewClaudeLogin({ command: join(env.HOME, 'claude'), env })
  await checkOwnReview(env)
  const starts = (await readFile(join(env.HOME, 'starts'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { args: string[], cwd: string, reports: boolean })
  const folder = join(await realpath(env.HOME), '.cache/pulldemon/start')
  expect(starts.map(({ cwd }) => cwd)).toEqual([folder, folder, folder])
  expect((await stat(folder)).mode & 0o777).toBe(0o700)
  // Settings can hold programs, and they can give the first question a network again.
  for (const { args } of starts.slice(0, 2))
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('')
  expect(starts[0]!.args).toEqual(['--setting-sources', '', 'auth', 'status', '--json'])
  // The renewal starts without a request of the person, so it sends no usage reports.
  expect(starts[1]!.reports).toBe(false)
})

it.each<[string, (home: string) => Promise<Record<string, string>>]>([
  // The folder would lie in the repository under review.
  ['the cache folder has no full path', async () => ({ XDG_CACHE_HOME: 'cache' })],
  ['nobody can open the start folder', async (home) => {
    await mkdir(join(home, '.cache/pulldemon/start'), { recursive: true })
    await chmod(join(home, '.cache/pulldemon/start'), 0o000)
    return {}
  }],
])('still starts Claude Code, in a folder of the person, when %s', async (_name, prepare) => {
  const { env } = await claudeWithOldLogin()
  const home = await realpath(env.HOME)
  const vars = { ...env, ...await prepare(home) }
  expect(await checkClaudeAuthentication({ command: join(home, 'claude'), env: vars })).toMatchObject({ _tag: 'Ok' })
  const { cwd } = JSON.parse(await readFile(join(home, 'starts'), 'utf8')) as { cwd: string }
  expect([home, join(home, '.cache/pulldemon/start')]).toContain(cwd)
  expect(existsSync('cache')).toBe(false)
})

/** Stands in for a Claude Code that needs a moment for the new login, and saves it at the very end. */
async function slowRenewal(seconds: number) {
  const root = await mkdtemp(join(tmpdir(), 'pulld-renewal-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'login'), 'old')
  await writeFile(join(root, 'claude'), `#!/bin/sh\n[ "$(cat)" = /cost ] || exit 1\necho asked > "$HOME/asked"\nsleep ${seconds}\necho new > "$HOME/login"\n`)
  await chmod(join(root, 'claude'), 0o755)
  return { root, env: { HOME: root, PATH: `${root}:/usr/bin:/bin` }, login: async () => (await readFile(join(root, 'login'), 'utf8')).trim() }
}

it('waits until Claude Code saved the new login', async () => {
  const { env, login } = await slowRenewal(0.5)
  await renewClaudeLogin({ env })
  expect(await login()).toBe('new')
})

it('stops waiting at once when the person stops the review, but never stops Claude Code', async () => {
  const { root, env, login } = await slowRenewal(1)
  const stop = new AbortController()
  const renewal = renewClaudeLogin({ env, signal: stop.signal })
  await vi.waitFor(() => readFile(join(root, 'asked')), { timeout: 5000, interval: 10 })
  const stoppedAt = Date.now()
  stop.abort()
  await renewal
  expect(Date.now() - stoppedAt).toBeLessThan(500)
  expect(await login()).toBe('old')
  await vi.waitFor(async () => expect(await login()).toBe('new'), { timeout: 5000, interval: 50 })
})

it('goes on when Claude Code cannot start', async () => {
  await expect(renewClaudeLogin({ env: { HOME: '/nowhere', PATH: '/nowhere' } })).resolves.toBeUndefined()
})

it('confirms authentication without returning account details', async () => {
  expect(await checkClaudeAuthentication(fixture('login'))).toEqual({ _tag: 'Ok', value: { authenticated: true } })
})

it.each(['logout', 'failure'])('reports %s without exposing captured output', async (scenario) => {
  const result = await checkClaudeAuthentication(fixture(scenario))
  expect(result).toMatchObject({ _tag: 'Err', error: { _tag: 'Authorization', message: expect.stringContaining('claude auth login') } })
  expect(JSON.stringify(result)).not.toContain('private')
})

it.each(['invalid', 'missing-status', 'oversize'])('rejects a %s authentication response', async (scenario) => {
  expect(await checkClaudeAuthentication(fixture(scenario))).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration' } })
})

it('limits an unresponsive authentication process', async () => {
  expect(await checkClaudeAuthentication({ ...fixture('timeout'), timeoutMs: 50 })).toMatchObject({ _tag: 'Err', error: { _tag: 'Transient' } })
})

it('reports a missing executable as a configuration error', async () => {
  expect(await checkClaudeAuthentication({ command: '/missing/claude/executable' })).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration', message: expect.stringContaining('PATH') } })
})

it('refuses an invalid process timeout before execution', async () => {
  expect(await checkClaudeAuthentication({ timeoutMs: 0 })).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration' } })
})

it('keeps App failures unready when Claude authentication succeeds', () => {
  expect(withClaudeReadiness({ _tag: 'Ok', value: { ready: false, provider: { model: 'test' } } }, { _tag: 'Ok', value: { authenticated: true } })).toMatchObject({
    _tag: 'Ok',
    value: { ready: false, provider: { configured: true, authenticated: true } },
  })
})

it('makes missing Claude authentication visible without hiding the App diagnostic', () => {
  expect(withClaudeReadiness({ _tag: 'Ok', value: { ready: true, repositories: ['checked'], provider: { model: 'test' } } }, { _tag: 'Err', error: { _tag: 'Authorization', message: 'Sign in.' } })).toMatchObject({
    _tag: 'Ok',
    value: { ready: false, repositories: ['checked'], provider: { model: 'test', configured: false, authenticated: false, error: 'Sign in.' } },
  })
})
