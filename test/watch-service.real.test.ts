import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { afterEach, expect, it, vi } from 'vitest'
import { startFakeAnthropic } from './fixtures/fake-anthropic.ts'
import { fakeGitHub } from './fixtures/fake-github.ts'
import { hasPasswordWindow, security, useOwnKeychain } from './fixtures/own-keychain.ts'

/*
 * The background service on a real machine: systemd or launchd, the real Claude Code, the real sandbox,
 * a made-up login, and a stand-in for GitHub and for Anthropic. No model runs.
 * It installs a service for your user and writes your Claude login, so it runs only on a throwaway machine.
 * .github/workflows/watch-service.yml installs `pulldemon` and starts it there.
 */
const enabled = process.env.PULLD_TEST_SERVICE === 'throwaway-machine' && process.env.GITHUB_ACTIONS === 'true'
const run = promisify(execFile)
const MINUTE = 60_000
const cleanups: (() => unknown)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
})

const which = (name: string) => realpathSync(execFileSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim())
const pause = (ms: number) => new Promise(done => setTimeout(done, ms))

function savedLogin(name: string, minutesLeft = 24 * 60): string {
  return JSON.stringify({ claudeAiOauth: {
    accessToken: `sk-ant-oat01-FAKE-${name}`,
    refreshToken: `sk-ant-ort01-FAKE-${name}`,
    expiresAt: Date.now() + minutesLeft * MINUTE,
    scopes: ['user:inference', 'user:profile'],
    subscriptionType: 'max',
  } })
}

/** One pull request on a stand-in for GitHub, and the installed `pulldemon` with everything that it needs on PATH. */
async function startWorld(loginFile: string, readLog: () => Promise<string> | string) {
  const github = await fakeGitHub({ 'src/a.ts': 'export const a = 1\n' }, { 'src/a.ts': 'export const a = 2\n' })
  cleanups.push(github.remove)
  const bin = join(github.root, 'bin')
  const hold = join(bin, 'hold')
  const review = { type: 'post_review', prNumber: 7, event: 'APPROVE', body: 'Checked in the background.', comments: [], worth: 4, value: 80, visionFit: 'Aligned', scopeFit: 'Focused', findings: [] }
  // Each review asks for one file: the saved login, which it must not get.
  const api = await startFakeAnthropic(bin, [{ name: 'Read', input: { file_path: loginFile } }], `\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [review] })}\n\`\`\``)
  cleanups.push(api.close)
  // A background service gets no proxy and no Git settings from this terminal, so each program on PATH brings its own.
  execFileSync('cp', process.platform === 'darwin' ? ['-c', which('claude'), join(bin, 'claude-real')] : [which('claude'), join(bin, 'claude-real')])
  await writeFile(join(bin, 'claude'), `#!/bin/sh
export HTTPS_PROXY=${api.proxy} NODE_EXTRA_CA_CERTS=${api.certificate}
case "$*" in *--print*) while [ -e ${hold} ]; do sleep 1; done ;; esac
exec ${bin}/claude-real "$@"
`, { mode: 0o755 })
  await writeFile(join(bin, 'git'), `#!/bin/sh\nexport GIT_CONFIG_GLOBAL=${github.root}/gitconfig\nexec ${which('git')} "$@"\n`, { mode: 0o755 })

  const env: NodeJS.ProcessEnv = {
    HOME: homedir(),
    USER: process.env.USER!,
    PATH: `${bin}:${dirname(realpathSync(process.execPath))}:/usr/bin:/bin:/usr/sbin:/sbin`,
    ...(process.platform === 'linux' ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR! } : {}),
  }
  const program = which('pulldemon')
  const pulldemon = async (...args: string[]) => {
    const result = await run(process.execPath, [program, ...args], { env, cwd: github.root }).catch((error: { stdout: string, stderr: string }) => error)
    return `${result.stdout}${result.stderr}`
  }

  const started = Date.now()
  const note = (text: string) => process.stdout.write(`${Math.round((Date.now() - started) / 1000)}s ${text}\n`)
  cleanups.push(async () => {
    note(`last log:\n${await readLog()}`)
    note(`last status:\n${await pulldemon('status')}`)
    await pulldemon('watch', '--uninstall')
  })
  const until = async (what: string, check: () => unknown, timeout = 5 * MINUTE) => {
    await vi.waitFor(async () => expect(await check(), what).toBeTruthy(), { timeout, interval: 1000 })
    note(what)
  }

  const describePush = async () => {
    Object.assign(github.state.api['repos/acme/app/pulls/7'] as object, { updated_at: new Date().toISOString(), html_url: 'https://github.com/acme/app/pull/7', user: { id: 1, login: 'octo', type: 'User' } })
    github.state.api.user = { id: 1 }
    await github.save()
  }
  await describePush()
  let value = 2
  /** Pushes a commit to the pull request, the way an agent does. */
  const push = async () => {
    value++
    const sha = await github.commit({ 'src/a.ts': `export const a = ${value}\n` }, `feat: use ${value}`)
    github.git(github.author, 'push', '-q', github.server, 'feature')
    github.state.comments = await github.comments()
    await github.openPullRequest(sha)
    await describePush()
    return sha
  }
  const commentFor = async (sha: string) => {
    const comments = await github.comments()
    expect(comments.length).toBeLessThanOrEqual(1)
    return comments[0]?.body.includes(sha.slice(0, 7))
  }
  /** Finished reviews. Each one asked the sandbox for the login, and never got it. */
  const reviews = async () => {
    expect(new Set(api.answers.map(answer => answer.refused))).toEqual(new Set([true]))
    return Number(/Finished in total: (\d+)\./.exec(await pulldemon('status'))?.[1])
  }
  return { api, commentFor, env, github, hold, note, pulldemon, push, reviews, until }
}

const unit = 'pulldemon-watch.service'
function systemctl(...args: string[]) {
  const { stdout, stderr } = spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8' })
  return `${stdout}${stderr}`.trim()
}
function programs() {
  return spawnSync('pgrep', ['-af', 'bin/claude|pulld.mjs watch'], { encoding: 'utf8' }).stdout.trim()
}

/** A login session, like one over SSH. A job of GitHub Actions has none of its own. */
const session = {
  open: () => execFileSync('sudo', ['systemd-run', '--quiet', '--unit=test-session', `--uid=${process.getuid!()}`, '--property=PAMName=login', 'sleep', 'infinity']),
  close: () => execFileSync('sudo', ['systemctl', 'stop', 'test-session']),
}

async function startLinuxWorld() {
  const home = homedir()
  const loginFile = join(home, '.claude/.credentials.json')
  // A real login here means that this is somebody's own machine.
  expect(existsSync(loginFile)).toBe(false)
  vi.stubEnv('XDG_RUNTIME_DIR', `/run/user/${process.getuid!()}`)
  await mkdir(dirname(loginFile), { recursive: true })
  const logIn = (login: string) => writeFile(loginFile, login, { mode: 0o600 })
  await logIn(savedLogin('SAVED'))
  cleanups.push(() => rm(loginFile, { force: true }))
  // The command that a failed start names.
  const log = () => spawnSync('journalctl', ['--user', '-u', unit, '-n', '200', '--no-pager'], { encoding: 'utf8' }).stdout
  const world = await startWorld(loginFile, log)
  const servicePid = () => Number(systemctl('show', unit, '--property=MainPID', '--value'))
  /** No unit, no link, no process, and nothing for the next start of this machine. */
  const expectNothingLeft = () => {
    expect(systemctl('list-unit-files', 'pulldemon*', '--no-legend')).toBe('')
    expect(systemctl('list-units', '--all', 'pulldemon*', '--no-legend', '--plain')).toBe('')
    expect(spawnSync('find', [join(home, '.config/systemd'), world.github.root, '-name', 'pulldemon-watch*'], { encoding: 'utf8' }).stdout).toBe('')
    expect(programs()).toBe('')
  }
  return { ...world, expectNothingLeft, home, log, logIn, loginFile, servicePid }
}

/**
 * Installs the service on a machine as it comes. A new Ubuntu has no Bubblewrap, and Ubuntu 24.04 blocks it.
 * Each refusal prints the next command, and this copies it. It returns the last answer.
 */
async function installOnNewMachine(pulldemon: (...args: string[]) => Promise<string>, note: (text: string) => void) {
  for (const step of ['install Bubblewrap', 'turn its rule on', 'watch']) {
    const answer = await pulldemon('watch', 'acme/app', '--install')
    const command = /Run this, then try again:\n((?: {2}.*\n)+)/.exec(answer)?.[1]
    if (!command)
      return answer
    note(`${step}:\n${answer}`)
    expect(answer).toMatch(/^Not installed\. Bubblewrap/)
    expect(programs()).toBe('')
    spawnSync('bash', { input: command, encoding: 'utf8' })
  }
  return 'Still not installed.'
}

it.skipIf(!enabled || process.platform !== 'linux')('reviews in the background on Linux, through every stop until it is removed', async () => {
  const { api, commentFor, expectNothingLeft, github, hold, home, log, logIn, loginFile, note, pulldemon, push, reviews, servicePid, until } = await startLinuxWorld()
  const unitFile = join(home, '.config/systemd/user', unit)

  // Without lingering, Linux ends the service at log out. The person hears it, with the command that helps.
  session.open()
  execFileSync('loginctl', ['disable-linger', process.env.USER!])
  const first = await installOnNewMachine(pulldemon, note)
  note(first)
  expect(first).toContain('Pulldemon now watches acme/app in the background')
  const stayOn = /^ {2}(loginctl enable-linger.*)$/m.exec(first)?.[1]
  expect(stayOn).toBeTruthy()
  expect(await readFile(unitFile, 'utf8')).not.toMatch(/sk-ant|TOKEN|PROXY/)
  await until('the first comment is there', () => commentFor(github.headSha))
  expect(await reviews()).toBe(1)
  expect(new Set(api.logins)).toEqual(new Set(['SAVED']))
  expect(api.toolNames).not.toContain('Bash')
  expect(log()).toContain('acme/app #7')

  // The person logs out, and a commit arrives. The next login starts it again.
  session.close()
  await until('it ended with the login session', () => programs() === '', MINUTE)
  const afterLogout = await push()
  session.open()
  await until('it runs again after a new login', async () => /^Watching acme\/app/.test(await pulldemon('status')))
  await until('the review came after a new login', () => commentFor(afterLogout))
  expect(await reviews()).toBe(2)
  execFileSync('/bin/sh', ['-c', stayOn!])
  session.close()

  // Installing again replaces the running copy, and reviews nothing twice.
  const firstPid = servicePid()
  const again = await pulldemon('watch', '--install')
  note(again)
  expect(again).toContain('Pulldemon now watches acme/app in the background')
  expect(again).not.toContain('enable-linger')
  expect(servicePid()).not.toBe(firstPid)

  // A person stops it, and a commit arrives. `status` says that nothing runs, and a start catches up.
  systemctl('stop', unit)
  const second = await push()
  const stopped = await pulldemon('status')
  note(stopped)
  expect(stopped).toContain('Pulldemon is not running on this machine. New commits wait.')
  expect(systemctl('is-failed', unit)).not.toBe('failed')
  systemctl('start', unit)
  await until('the review came after the stop', () => commentFor(second))
  expect(await reviews()).toBe(3)

  // The process dies in the middle of a review. Claude ends with it, and systemd starts Pulldemon again.
  await writeFile(hold, '')
  const third = await push()
  await until('Claude works on it', () => /bin\/claude .*--print/.test(programs()))
  expect(await pulldemon('status')).toContain('Reviewing now.')
  const killed = servicePid()
  process.kill(killed, 'SIGKILL')
  await until('Claude ended with it', () => programs() === '', 30_000)
  await rm(hold)
  await until('the review came after the kill', () => commentFor(third))
  expect(servicePid()).toBeGreaterThan(0)
  expect(await reviews()).toBe(4)

  // systemd restarts itself, for example after an update. The same process goes on.
  const beforeUpdate = servicePid()
  systemctl('daemon-reexec')
  expect(servicePid()).toBe(beforeUpdate)

  // Everything of this user ends and starts again, as in a reboot. Nobody logs in.
  execFileSync('sudo', ['systemctl', 'stop', `user@${process.getuid!()}.service`])
  expect(programs()).toBe('')
  const fourth = await push()
  execFileSync('sudo', ['systemctl', 'start', `user@${process.getuid!()}.service`])
  await until('it runs again after the reboot', async () => /^Watching acme\/app/.test(await pulldemon('status')))
  await until('the review came after the reboot', () => commentFor(fourth))
  expect(await reviews()).toBe(5)

  // A stopped process sees the same as a sleep: no time passes for it, and then the clock has jumped.
  const asleep = servicePid()
  process.kill(asleep, 'SIGSTOP')
  const fifth = await push()
  await pause(7 * MINUTE)
  process.kill(asleep, 'SIGCONT')
  await until('the review came after the sleep', () => commentFor(fifth))
  expect(servicePid()).toBe(asleep)
  expect(await reviews()).toBe(6)

  // The login ends. It waits, says so, posts nothing, and goes on after a new login.
  await logIn(savedLogin('ENDED', -60))
  const sixth = await push()
  await until('status names the ended login', async () => /Paused\. .*claude auth login/.test(await pulldemon('status')))
  note(await pulldemon('status'))
  expect(await commentFor(sixth)).toBe(false)
  await rm(loginFile)
  await until('status names the missing login', async () => /Claude Code is not signed in\./.test(await pulldemon('status')), 8 * MINUTE)
  note(await pulldemon('status'))
  await logIn(savedLogin('SAVED'))
  await until('the review came after a new login', () => commentFor(sixth), 8 * MINUTE)
  expect(await reviews()).toBe(7)
  expect(await github.comments()).toHaveLength(1)

  note(await pulldemon('watch', '--uninstall'))
  expect(existsSync(unitFile)).toBe(false)
  expectNothingLeft()
  const left = [...await readdir(join(home, '.config/pulld')), ...await readdir(join(home, '.local/state/pulld'))]
  note(`left: ${left.join(', ')}`)
  expect(left.filter(name => name.endsWith('.sock'))).toEqual([])
  expect(await pulldemon('watch', '--uninstall')).toContain('Nothing changed.')
}, 50 * MINUTE)

it.skipIf(!enabled || process.platform !== 'linux')('runs with a settings folder that systemd does not know', async () => {
  const { commentFor, env, expectNothingLeft, github, note, pulldemon, servicePid, until } = await startLinuxWorld()
  Object.assign(env, { XDG_CONFIG_HOME: join(github.root, 'settings') })
  const installed = await pulldemon('watch', 'acme/app', '--install')
  note(installed)
  expect(installed).toContain('Pulldemon now watches acme/app in the background')
  expect(systemctl('is-enabled', unit)).toBe('enabled')
  expect(servicePid()).toBeGreaterThan(0)
  await until('the comment is there', () => commentFor(github.headSha))
  expect(await pulldemon('watch', '--uninstall')).toContain('no longer runs in the background')
  expectNothingLeft()
}, 10 * MINUTE)

it.skipIf(!enabled || process.platform !== 'darwin')('reviews in the background on a Mac, waits for a locked Keychain and catches up after a sleep', async () => {
  const home = homedir()
  const keychain = useOwnKeychain()
  cleanups.push(keychain.remove)
  security('add-generic-password', '-U', '-a', process.env.USER!, '-s', 'Claude Code-credentials', '-w', savedLogin('SAVED'))

  const service = `gui/${process.getuid!()}/dev.pulld.watch`
  const plist = join(home, 'Library/LaunchAgents/dev.pulld.watch.plist')
  const servicePid = () => /\bpid = (\d+)/.exec(spawnSync('launchctl', ['print', service], { encoding: 'utf8' }).stdout)?.[1]
  const log = () => readFile(join(home, 'Library/Logs/pulld/watch.log'), 'utf8').catch(() => 'no log')
  const { api, commentFor, github, note, pulldemon, push, reviews, until } = await startWorld(join(home, 'Library/Keychains/pulldemon-test.keychain-db'), log)

  // A push, a review in the background, and one comment.
  const installed = await pulldemon('watch', 'acme/app', '--install')
  note(installed)
  expect(installed).toContain('Pulldemon now watches acme/app in the background')
  expect(existsSync(plist)).toBe(true)
  expect(servicePid()).toBeTruthy()
  expect(await readFile(plist, 'utf8')).not.toMatch(/sk-ant|TOKEN|PROXY/)
  await until('the first comment is there', () => commentFor(github.headSha))
  expect(new Set(api.logins)).toEqual(new Set(['SAVED']))
  expect(api.toolNames).not.toContain('Bash')
  expect(await reviews()).toBe(1)

  // Installing again replaces the running copy.
  const firstPid = servicePid()
  expect(await pulldemon('watch', '--install')).toContain('in the background')
  expect(servicePid()).not.toBe(firstPid)
  note('installed again')

  // A locked Keychain: it waits, says so, posts nothing and opens no password window.
  keychain.lock()
  const second = await push()
  await until('status names the locked Keychain', async () => /Keychain is locked/.test(await pulldemon('status')))
  note(await pulldemon('status'))
  expect(await pulldemon('status')).not.toMatch(/not reviewed/i)
  expect(await commentFor(second)).toBe(false)
  expect(hasPasswordWindow()).toBe(false)
  keychain.unlock()
  await until('the review came after the Keychain opened', () => commentFor(second), 8 * MINUTE)

  // A stopped process sees the same as a sleep: no time passes for it, and then the clock has jumped.
  const pid = Number(servicePid())
  process.kill(pid, 'SIGSTOP')
  const third = await push()
  await pause(7 * MINUTE)
  process.kill(pid, 'SIGCONT')
  await until('the review came after the sleep', () => commentFor(third))
  expect(Number(servicePid())).toBe(pid)
  expect(await reviews()).toBe(3)
  expect(await github.comments()).toHaveLength(1)

  expect(await pulldemon('watch', '--uninstall')).toContain('no longer runs in the background')
  expect(existsSync(plist)).toBe(false)
  expect(servicePid()).toBeUndefined()
}, 35 * MINUTE)
