import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { afterEach, expect, it, vi } from 'vitest'
import { startFakeAnthropic } from './fixtures/fake-anthropic.ts'
import { fakeGitHub } from './fixtures/fake-github.ts'
import { hasPasswordWindow, security, useOwnKeychain } from './fixtures/own-keychain.ts'

/*
 * The background service on a real Mac: launchd, the real Claude Code, the real sandbox, a made-up login
 * in a Keychain of its own, and a stand-in for GitHub and for Anthropic. No model runs.
 * It installs a service for your user, so run it only on a throwaway machine. Build the package first:
 *   pnpm build && PULLD_TEST_REAL_CLAUDE=1 pnpm test:run test/watch-mac.real.test.ts
 */
const enabled = process.env.PULLD_TEST_REAL_CLAUDE === '1' && process.platform === 'darwin'
const run = promisify(execFile)
const MINUTE = 60_000
const cleanups: (() => unknown)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
})

it.skipIf(!enabled)('reviews in the background, waits for a locked Keychain and catches up after a sleep', async () => {
  const which = (name: string) => realpathSync(execFileSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim())
  const realClaude = which('claude')
  const realGit = which('git')
  const home = homedir()
  const keychain = useOwnKeychain()
  cleanups.push(keychain.remove)
  security('add-generic-password', '-U', '-a', process.env.USER!, '-s', 'Claude Code-credentials', '-w', JSON.stringify({ claudeAiOauth: {
    accessToken: 'sk-ant-oat01-FAKE-SAVED',
    refreshToken: 'sk-ant-ort01-FAKE-SAVED',
    expiresAt: Date.now() + 24 * 60 * MINUTE,
    scopes: ['user:inference', 'user:profile'],
    subscriptionType: 'max',
  } }))

  const github = await fakeGitHub({ 'src/a.ts': 'export const a = 1\n' }, { 'src/a.ts': 'export const a = 2\n' })
  cleanups.push(github.remove)
  const bin = join(github.root, 'bin')
  const review = { type: 'post_review', prNumber: 7, event: 'APPROVE', body: 'Checked on a Mac.', comments: [], worth: 4, value: 80, visionFit: 'Aligned', scopeFit: 'Focused', findings: [] }
  const api = await startFakeAnthropic(bin, [{ name: 'Read', input: { file_path: join(home, 'Library/Keychains/pulldemon-test.keychain-db') } }], `\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [review] })}\n\`\`\``)
  cleanups.push(api.close)
  // launchd passes on no proxy and no Git settings, so each program on PATH brings its own.
  execFileSync('cp', ['-c', realClaude, join(bin, 'claude-real')])
  await writeFile(join(bin, 'claude'), `#!/bin/sh\nexport HTTPS_PROXY=${api.proxy} NODE_EXTRA_CA_CERTS=${api.certificate}\nexec ${bin}/claude-real "$@"\n`, { mode: 0o755 })
  await writeFile(join(bin, 'git'), `#!/bin/sh\nexport GIT_CONFIG_GLOBAL=${github.root}/gitconfig\nexec ${realGit} "$@"\n`, { mode: 0o755 })

  const env = { HOME: home, USER: process.env.USER!, XDG_CONFIG_HOME: github.root, XDG_STATE_HOME: join(github.root, 'state'), PATH: `${bin}:${dirname(realpathSync(process.execPath))}:/usr/bin:/bin:/usr/sbin:/sbin` }
  const pulldemon = async (...args: string[]) => {
    const result = await run(process.execPath, [resolve(import.meta.dirname, '../bin/pulld.mjs'), ...args], { env, cwd: github.root }).catch((error: { stdout: string, stderr: string }) => error)
    return `${result.stdout}${result.stderr}`
  }
  const service = `gui/${process.getuid!()}/dev.pulld.watch`
  const plist = join(home, 'Library/LaunchAgents/dev.pulld.watch.plist')
  const log = () => readFile(join(home, 'Library/Logs/pulld/watch.log'), 'utf8').catch(() => 'no log')
  const servicePid = () => /\bpid = (\d+)/.exec(spawnSync('launchctl', ['print', service], { encoding: 'utf8' }).stdout)?.[1]
  const started = Date.now()
  const note = (text: string) => console.log(`${Math.round((Date.now() - started) / 1000)}s ${text}`)
  cleanups.push(async () => {
    note(`last log:\n${await log()}`)
    note(`last status:\n${await pulldemon('status')}`)
    await pulldemon('watch', '--uninstall')
  })
  const until = (what: string, check: () => unknown, timeout: number) => vi.waitFor(async () => expect(await check(), what).toBeTruthy(), { timeout, interval: 1000 }).then(() => note(what))

  /** Pushes a commit to the pull request, the way an agent does. */
  const push = async (value: number) => {
    const sha = await github.commit({ 'src/a.ts': `export const a = ${value}\n` }, `feat: use ${value}`)
    github.git(github.author, 'push', '-q', github.server, 'feature')
    github.state.comments = await github.comments()
    await github.openPullRequest(sha)
    await describePush()
    return sha
  }
  const describePush = async () => {
    Object.assign(github.state.api['repos/acme/app/pulls/7'] as object, { updated_at: new Date().toISOString(), html_url: 'https://github.com/acme/app/pull/7', user: { id: 1, login: 'octo', type: 'User' } })
    github.state.api.user = { id: 1 }
    await github.save()
  }
  const commentFor = async (sha: string) => {
    const comments = await github.comments()
    expect(comments.length).toBeLessThanOrEqual(1)
    return comments[0]?.body.includes(sha.slice(0, 7))
  }

  // A push, a review in the background, and one comment.
  await describePush()
  const installed = await pulldemon('watch', 'acme/app', '--install')
  note(installed)
  expect(installed).toContain('Pulldemon now watches acme/app in the background')
  expect(existsSync(plist)).toBe(true)
  expect(servicePid()).toBeTruthy()
  expect(await readFile(plist, 'utf8')).not.toMatch(/sk-ant|TOKEN|PROXY/)
  await until('the first comment is there', () => commentFor(github.headSha), 5 * MINUTE)
  expect(new Set(api.logins)).toEqual(new Set(['SAVED']))
  expect(api.toolNames).not.toContain('Bash')
  expect(api.answers.map(answer => answer.refused)).toContain(true)
  expect(api.answers.map(answer => answer.refused)).not.toContain(false)

  // Installing again replaces the running copy.
  const firstPid = servicePid()
  expect(await pulldemon('watch', '--install')).toContain('in the background')
  expect(servicePid()).not.toBe(firstPid)
  note('installed again')

  // A locked Keychain: it waits, says so, posts nothing and opens no password window.
  keychain.lock()
  const second = await push(3)
  await until('status names the locked Keychain', async () => /Keychain is locked/.test(await pulldemon('status')), 5 * MINUTE)
  note(await pulldemon('status'))
  expect(await pulldemon('status')).not.toMatch(/not reviewed/i)
  expect(await commentFor(second)).toBe(false)
  expect(hasPasswordWindow()).toBe(false)
  keychain.unlock()
  await until('the review came after the Keychain opened', () => commentFor(second), 8 * MINUTE)

  // A stopped process sees the same as a sleep: no time passes for it, and then the clock has jumped.
  const pid = Number(servicePid())
  process.kill(pid, 'SIGSTOP')
  const third = await push(4)
  await new Promise(done => setTimeout(done, 7 * MINUTE))
  process.kill(pid, 'SIGCONT')
  await until('the review came after the sleep', () => commentFor(third), 5 * MINUTE)
  expect(Number(servicePid())).toBe(pid)
  expect(await github.comments()).toHaveLength(1)

  expect(await pulldemon('watch', '--uninstall')).toContain('no longer runs in the background')
  expect(existsSync(plist)).toBe(false)
  expect(servicePid()).toBeUndefined()
}, 35 * MINUTE)
