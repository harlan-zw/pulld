import type { FakeAnthropic, ToolRequest } from './fixtures/fake-anthropic.ts'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkClaudeAuthentication } from '../src/claude-readiness.ts'
import { runDoctor, runLocalReview } from '../src/index.ts'
import { startFakeAnthropic } from './fixtures/fake-anthropic.ts'

/*
 * The real Claude Code, the real sandbox and a fake login. No model runs and nothing leaves the machine.
 * It is off by default. On a Mac it writes to the login Keychain, so run it only on a throwaway machine:
 *   PULLD_TEST_REAL_CLAUDE=1 pnpm test:run test/claude-login.real.test.ts
 */
const enabled = process.env.PULLD_TEST_REAL_CLAUDE === '1'
const isMac = process.platform === 'darwin'
const KEYCHAIN_ITEM = 'Claude Code-credentials'
const user = process.env.USER ?? 'runner'
const cleanups: (() => unknown)[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
})

const review = { type: 'post_review', prNumber: 1, event: 'COMMENT', body: 'checked', comments: [], findings: [] }
const finalText = `\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [review] })}\n\`\`\``

function fakeLogin(name: string, secondsLeft: number): string {
  return JSON.stringify({ claudeAiOauth: {
    accessToken: `sk-ant-oat01-FAKE-${name}`,
    refreshToken: `sk-ant-ort01-FAKE-${name}`,
    expiresAt: Date.now() + secondsLeft * 1000,
    scopes: ['user:inference', 'user:profile'],
    subscriptionType: 'max',
  } })
}

const security = (...args: string[]) => spawnSync('security', args, { encoding: 'utf8' }).stdout

/** Makes an empty Keychain the default one, because a test cannot know the password of the real one. */
function useOwnKeychain() {
  const name = 'pulldemon-test.keychain-db'
  const password = 'test only'
  const quoted = (text: string) => [...text.matchAll(/"([^"]+)"/g)].map(match => match[1]!)
  const [before] = quoted(security('default-keychain'))
  const listed = quoted(security('list-keychains'))
  security('create-keychain', '-p', password, name)
  security('set-keychain-settings', name)
  security('list-keychains', '-s', name, ...listed)
  security('default-keychain', '-s', name)
  cleanups.push(() => {
    security('default-keychain', '-s', before!)
    security('list-keychains', '-s', ...listed)
    security('delete-keychain', name)
  })
  return { lock: () => security('lock-keychain', name), unlock: () => security('unlock-keychain', '-p', password, name) }
}

/** Shows the message when a review stops, so a failed run on a far machine explains itself. */
const outcome = (result: Awaited<ReturnType<typeof runLocalReview>>) => result._tag === 'Ok' ? result.value.status : result.error.message

interface Setup { login?: { name: string, secondsLeft: number }, token?: string, tools?: (home: string, change: string) => ToolRequest[], endless?: boolean, renewalMs?: number }

async function setup({ login, token, tools, endless, renewalMs }: Setup) {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'pulld-real-claude-')))
  // Claude Code can still write there after a stop, because nothing may end it while it renews the login.
  cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))
  // The Keychain belongs to the real account, so a Mac keeps its own home folder.
  const home = isMac ? homedir() : join(root, 'home')
  const loginFile = join(home, '.claude/.credentials.json')
  if (isMac) {
    const remove = () => spawnSync('security', ['delete-generic-password', '-s', KEYCHAIN_ITEM])
    remove()
    cleanups.push(remove)
    if (login)
      execFileSync('security', ['add-generic-password', '-U', '-a', user, '-s', KEYCHAIN_ITEM, '-w', fakeLogin(login.name, login.secondsLeft)])
  }
  else if (login) {
    await mkdir(dirname(loginFile), { recursive: true })
    await writeFile(loginFile, fakeLogin(login.name, login.secondsLeft), { mode: 0o600 })
  }
  const readLogin = async () => isMac
    ? execFileSync('security', ['find-generic-password', '-a', user, '-s', KEYCHAIN_ITEM, '-w'], { encoding: 'utf8' })
    : await readFile(loginFile, 'utf8')

  const change = join(root, 'change')
  await mkdir(change)
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', '-C', change, ...args], { stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  await writeFile(join(change, 'app.ts'), 'export const a = 1\n')
  git('add', '.')
  git('commit', '-qm', 'init')
  await writeFile(join(change, 'app.ts'), 'export const marker = 2\n')

  // A folder on PATH is readable in the sandbox, so Claude can read the certificate there.
  const bin = join(root, 'bin')
  await mkdir(bin)
  const claude = execFileSync('/bin/sh', ['-c', 'command -v claude'], { encoding: 'utf8' }).trim()
  await symlink(realpathSync(claude), join(bin, 'claude'))
  const api: FakeAnthropic = await startFakeAnthropic(bin, tools?.(home, change) ?? [], finalText, { endless, renewalMs })
  cleanups.push(api.close)
  const path = `${bin}:${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`
  vi.stubEnv('PATH', path)
  const env = {
    HOME: home,
    USER: user,
    PATH: path,
    HTTPS_PROXY: api.proxy,
    NODE_EXTRA_CA_CERTS: api.certificate,
    ...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}),
  }
  return { root, change, api, env, readLogin, start: () => runLocalReview({ baseRef: 'main', cwd: change, env }) }
}

describe.skipIf(!enabled)('the real Claude Code with a fake login', () => {
  it('reviews with your own login, and its tools cannot reach that login', async () => {
    const { api, env, start, readLogin } = await setup({
      login: { name: 'SAVED', secondsLeft: 86_400 },
      tools: home => [
        { name: 'Read', input: { file_path: join(home, isMac ? 'Library/Keychains/login.keychain-db' : '.claude/.credentials.json') } },
        { name: 'Read', input: { file_path: join(home, '.claude.json') } },
        { name: 'Glob', input: { pattern: '**/*', path: join(home, isMac ? 'Library/Keychains' : '.claude') } },
        { name: 'Grep', input: { pattern: 'FAKE', path: home } },
        { name: 'Bash', input: { command: `security find-generic-password -s "${KEYCHAIN_ITEM}" -w` } },
        { name: 'Grep', input: { pattern: 'marker', output_mode: 'content' } },
      ],
    })
    const doctor = await runDoctor({ env })
    expect(doctor.drivers.find(driver => driver.kind === 'claude')).toMatchObject({ ready: true })

    expect(outcome(await start())).toBe('reviewed')
    expect(new Set(api.logins)).toEqual(new Set(['SAVED']))
    expect(api.toolNames).not.toContain('Bash')
    expect(api.answers).toHaveLength(6)
    // Claude Code looks at several places at once, and the first answer that is ready comes first.
    const own = api.answers.find(({ input }) => input.pattern === 'marker')
    expect(own).toMatchObject({ refused: false, text: expect.stringContaining('marker') })
    for (const answer of api.answers.filter(answer => answer !== own))
      expect(answer, JSON.stringify(answer)).toMatchObject({ refused: true })
    expect(JSON.stringify(api.answers.map(answer => answer.text))).not.toContain('sk-ant')
    expect(await readLogin()).toContain('FAKE-SAVED')
  })

  it('leaves an expired login alone when it only asks for it', async () => {
    const { api, env, readLogin } = await setup({ login: { name: 'EXPIRED', secondsLeft: -3600 } })
    // The settings of the person must not change this question.
    if (!isMac)
      await writeFile(join(env.HOME, '.claude/settings.json'), JSON.stringify({ env: { https_proxy: api.proxy, NO_PROXY: '' } }))
    expect(await checkClaudeAuthentication({ env })).toMatchObject({ _tag: 'Ok' })
    // Claude Code can still be busy with the login after it answered.
    await new Promise(resolve => setTimeout(resolve, 2000))
    expect(api.renewed).toEqual([])
    expect(await readLogin()).toContain('FAKE-EXPIRED')
  })

  // On a Mac, doctor only asks. See the second try of a review there.
  it.skipIf(isMac)('renews an expired login in doctor, so that a review right after it can start', async () => {
    const { api, env, readLogin } = await setup({ login: { name: 'EXPIRED', secondsLeft: -3600 }, renewalMs: 3000 })
    const doctor = await runDoctor({ env })
    expect(doctor.drivers.find(driver => driver.kind === 'claude')).toMatchObject({ ready: true })
    expect(api.renewed).toEqual(['EXPIRED'])
    expect(await readLogin()).toContain('FAKE-RENEWED')
  })

  it('renews an expired login, and saves the new one for you', async () => {
    // A slow answer, because `claude auth status` gives up after 8.5 seconds and then nobody has the new login.
    const { root, api, start, readLogin } = await setup({ login: { name: 'EXPIRED', secondsLeft: -3600 }, renewalMs: 10_000 })
    expect(outcome(await start())).toBe('reviewed')
    // The renewal must not show up in the person's own list of sessions.
    if (!isMac)
      expect((await readdir(join(root, 'home/.claude'), { recursive: true })).filter(name => name.endsWith('.jsonl'))).toEqual([])
    expect(api.renewed).toEqual(['EXPIRED'])
    expect(api.logins.at(-1)).toBe('RENEWED')
    expect(await readLogin()).toContain('FAKE-RENEWED')
  })

  it.each<[string, NodeJS.Signals]>([
    ['Ctrl+C', 'SIGINT'],
    ['a request to end', 'SIGTERM'],
    ['a crash of Pulldemon', 'SIGKILL'],
  ])('keeps you signed in after %s while Claude Code renews your login', async (_how, stopSignal) => {
    const { change, api, env, readLogin } = await setup({ login: { name: 'EXPIRED', secondsLeft: -3600 }, renewalMs: 3000 })
    const child = spawn(process.execPath, ['--experimental-strip-types', join(import.meta.dirname, '../src/cli-entry.ts'), 'review', '--base', 'main', '--driver', 'claude'], { cwd: change, env, stdio: 'ignore' })
    const ended = new Promise(resolve => child.once('exit', resolve))
    await vi.waitFor(() => expect(api.renewed).toEqual(['EXPIRED']), { timeout: 60_000, interval: 20 })
    child.kill(stopSignal)
    await ended
    await vi.waitFor(async () => expect(await readLogin()).toContain('FAKE-RENEWED'), { timeout: 10_000, interval: 100 })
    expect(api.renewed).toEqual(['EXPIRED'])
  })

  it.each<[string, NodeJS.Signals | undefined]>([
    ['Ctrl+C', 'SIGINT'],
    ['a request to end', 'SIGTERM'],
    ['a closed terminal', undefined],
    ['a crash of Pulldemon', 'SIGKILL'],
  ])('ends Claude, and its use of your plan, after %s', async (how, stopSignal) => {
    const { root, change, api, env } = await setup({
      login: { name: 'SAVED', secondsLeft: 86_400 },
      tools: () => [{ name: 'Grep', input: { pattern: 'marker' } }],
      endless: true,
    })
    const temporary = join(root, 'tmp')
    await mkdir(temporary)
    const command = [process.execPath, '--experimental-strip-types', join(import.meta.dirname, '../src/cli-entry.ts'), 'review', '--base', 'main', '--driver', 'claude']
    // script(1) is a terminal of its own. When it dies, the system tells the programs in it that their terminal is gone.
    const terminal = isMac ? ['script', '-q', '/dev/null', ...command] : ['script', '-qec', command.join(' '), '/dev/null']
    const [program, ...args] = stopSignal ? command : terminal
    const child = spawn(program!, args, { cwd: change, env: { ...env, TMPDIR: temporary }, stdio: 'ignore' })
    const claudes = () => spawnSync('pgrep', ['-f', `${temporary}.*path-guard`], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean)
    await vi.waitFor(() => expect(api.logins.length).toBeGreaterThan(4), { timeout: 60_000, interval: 100 })
    expect(claudes().length).toBeGreaterThan(0)

    child.kill(stopSignal ?? 'SIGKILL')
    await vi.waitFor(() => expect(claudes(), how).toEqual([]), { timeout: 10_000, interval: 100 })
    const wait = (milliseconds: number) => new Promise(done => setTimeout(done, milliseconds))
    // One request can already be on its way.
    await wait(500)
    const asked = api.logins.length
    await wait(3000)
    expect(api.logins.length, how).toBe(asked)
    // A crash leaves the folder, because nothing is there to delete it.
    if (how !== 'a crash of Pulldemon')
      // Claude Code keeps folders of its own there, as in every start by the person.
      expect((await readdir(temporary)).filter(name => !/^(?:cc-socks|claude-\d+)$/.test(name)), how).toEqual([])
  })

  it.runIf(isMac)('uses the token that you set, and leaves the Keychain closed', async () => {
    const { api, start, readLogin } = await setup({
      login: { name: 'SAVED', secondsLeft: 86_400 },
      token: 'sk-ant-oat01-FAKE-TOKEN',
      tools: home => [{ name: 'Glob', input: { pattern: '*', path: join(home, 'Library/Keychains') } }],
    })
    expect(outcome(await start())).toBe('reviewed')
    expect(new Set(api.logins)).toEqual(new Set(['TOKEN']))
    expect(api.answers).toMatchObject([{ refused: true }])
    expect(await readLogin()).toContain('FAKE-SAVED')
  })

  it.runIf(isMac)('waits for a locked Keychain without a password window, and works once it is open', async () => {
    const keychain = useOwnKeychain()
    const { api, start } = await setup({ login: { name: 'SAVED', secondsLeft: 86_400 } })
    const passwordWindow = () => spawnSync('pgrep', ['-x', 'SecurityAgent']).status === 0

    keychain.lock()
    expect(outcome(await start())).toContain('Your Keychain is locked')
    expect(passwordWindow()).toBe(false)
    expect(api.logins).toEqual([])

    keychain.unlock()
    expect(outcome(await start())).toBe('reviewed')
    expect(api.logins).toContain('SAVED')
  })

  it.runIf(isMac)('never says that you are signed out', async () => {
    const { api, start } = await setup({})
    const result = await start()
    expect(result).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('Claude Code found no login that it can open on this Mac.') } })
    expect(JSON.stringify(result)).not.toMatch(/not signed in|signed out/)
    expect(api.logins).toEqual([])
  })
})
