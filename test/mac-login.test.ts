import type { JobSpec } from '../src/protocol.ts'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runDoctor, runLocalReview } from '../src/index.ts'
import { checkMacLogin } from '../src/mac-login.ts'
import { DEFAULT_DAEMON_PROFILE } from '../src/profile.ts'
import { buildSeatbeltCommand, buildSeatbeltProfile, prepareJobSandbox } from '../src/sandbox.ts'
import { useStandInSeatbelt } from './fixtures/stand-in-seatbelt.ts'

const dirs: string[] = []
let restoreSeatbelt = (): void => {}
afterEach(async () => {
  restoreSeatbelt()
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true })
})

/** What Claude Code's own review prints: its reviewer reads the patch and finds nothing. */
const answer = [
  { type: 'assistant', parent_tool_use_id: 'toolu_1', message: { model: 'claude-sonnet-5-5', content: [{ type: 'tool_use', id: 'look_1', name: 'Read', input: { file_path: '.pulld-diff.patch' } }] } },
  { type: 'user', parent_tool_use_id: 'toolu_1', message: { content: [{ type: 'tool_result', tool_use_id: 'look_1', content: 'diff --git a/app.ts b/app.ts' }] } },
  { type: 'assistant', parent_tool_use_id: 'toolu_1', message: { model: 'claude-sonnet-5-5', content: [{ type: 'text', text: '[]' }] } },
  { type: 'result', subtype: 'success', is_error: false, result: 'Code review found no issues.' },
].map(event => JSON.stringify(event)).join('\n')

/** Runs the program without a sandbox, and tells it that it is inside one. */
const FAKE_SEATBELT = '#!/bin/sh\nshift 4\nSANDBOXED=1 exec "$@"\n'

/**
 * Stands in for Claude Code. `inside` and `outside` say if it finds a login in and out of the sandbox.
 * It writes down each start, and the login settings that it got.
 */
const FAKE_CLAUDE = `#!/bin/sh
folder=$(dirname "$0")
place=outside; [ -n "$SANDBOXED" ] && place=inside
state=$(cat "$folder/$place")
if [ "$3" = auth ]; then
  echo "$place auth" >> "$folder/calls"
  # With a network, this question starts to renew an old login and does not wait for the new one.
  [ "$HTTPS_PROXY" = http://127.0.0.1:9 ] || echo "auth with a network" >> "$folder/calls"
  [ "$state" = silent ] && { echo 'Something broke'; exit 1; }
  [ "$state" = yes ] || [ "$state" = expired ] || [ "$state" = endless ] || [ -n "$CLAUDE_CODE_OAUTH_TOKEN" ] && { echo '{"loggedIn":true}'; exit 0; }
  echo '{"loggedIn":false}'; exit 1
fi
if [ "$1" = --help ]; then cat "$folder/help"; exit 0; fi
if [ "$place" = outside ]; then
  echo "outside $(cat)" >> "$folder/calls"
  echo yes > "$folder/inside"
  exit 0
fi
read -r request
echo "inside review token=$CLAUDE_CODE_OAUTH_TOKEN settings=\${CLAUDE_CONFIG_DIR##*/}" >> "$folder/calls"
echo "$FORCE_PROMPT_CACHING_5M" > "$folder/cache"
[ "$state" = endless ] && { echo $$ > "$folder/pid"; sleep 300; }
[ "$state" = expired ] && { echo 'OAuth token has expired (401)' >&2; exit 1; }
cat <<'ANSWER'
${answer}
ANSWER
`

type State = 'yes' | 'no' | 'silent' | 'expired' | 'endless'

async function onMac(options: { inside?: State, outside?: State, token?: string } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'pulld-mac-login-'))
  dirs.push(home)
  const bin = join(home, 'bin')
  const cwd = join(home, 'app')
  await mkdir(bin)
  await mkdir(cwd)
  // Beside `bin`, so that nothing finds it through PATH.
  const seatbelt = join(home, 'stand-in-seatbelt')
  await writeFile(seatbelt, FAKE_SEATBELT, { mode: 0o755 })
  restoreSeatbelt = useStandInSeatbelt(seatbelt)
  await writeFile(join(bin, 'claude'), FAKE_CLAUDE, { mode: 0o755 })
  await writeFile(join(bin, 'inside'), options.inside ?? 'yes')
  await writeFile(join(bin, 'outside'), options.outside ?? 'yes')
  await writeFile(join(bin, 'help'), '--forward-subagent-text --include-hook-events')
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', '-C', cwd, ...args], { stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  await writeFile(join(cwd, 'app.ts'), 'export const a = 1\n')
  git('add', '.')
  git('commit', '-qm', 'init')
  await writeFile(join(cwd, 'app.ts'), 'export const a = 2\n')
  const env = {
    HOME: home,
    PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
    ANTHROPIC_API_KEY: 'never passed on',
    ...(options.token ? { CLAUDE_CODE_OAUTH_TOKEN: options.token } : {}),
  }
  const start = async () => {
    const result = await runLocalReview({ baseRef: 'main', cwd, env, platform: 'darwin', probeSandbox: () => true })
    return { result, calls: (await readFile(join(bin, 'calls'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean) }
  }
  const doctor = () => runDoctor({ env, platform: 'darwin', checkSandbox: () => ({ status: 'pass', detail: 'Ready.' }) })
  return { start, doctor, bin, cwd, env, seatbelt }
}

describe('your own Claude login on a Mac', () => {
  it('asks Claude Code inside the sandbox, then reviews', async () => {
    const { start, bin } = await onMac()
    const { result, calls } = await start()
    expect(result).toMatchObject({ _tag: 'Ok', value: { status: 'reviewed', backend: 'claude' } })
    expect(calls).toEqual(['inside auth', 'inside review token= settings='])
    expect(await readFile(join(bin, 'cache'), 'utf8')).toBe('1\n')
  })

  it('passes on the token that you set, with a settings folder of its own', async () => {
    const { start } = await onMac({ inside: 'no', token: 'my-token' })
    const { result, calls } = await start()
    expect(result).toMatchObject({ _tag: 'Ok', value: { status: 'reviewed' } })
    expect(calls).toEqual(['inside auth', 'inside review token=my-token settings=claude'])
  })

  it('lets Claude Code renew an expired login outside the sandbox, then tries once more', async () => {
    const { start } = await onMac({ inside: 'expired' })
    const { result, calls } = await start()
    expect(result).toMatchObject({ _tag: 'Ok', value: { status: 'reviewed' } })
    expect(calls).toEqual(['inside auth', 'inside review token= settings=', 'outside /cost', 'inside review token= settings='])
  })

  it('does not renew or retry a token that Claude refused', async () => {
    const { start } = await onMac({ inside: 'expired', token: 'old' })
    const { result, calls } = await start()
    expect(result).toMatchObject({ _tag: 'Err', error: { _tag: 'Authorization', message: expect.stringMatching(/CLAUDE_CODE_OAUTH_TOKEN\.[\s\S]*\n {2}claude setup-token\n/) } })
    expect(calls).toHaveLength(2)
  })

  it.each<[string, { inside: State, outside: State }, string, string]>([
    ['no login anywhere', { inside: 'no', outside: 'no' }, 'Claude Code found no login that it can open on this Mac.', 'claude auth login'],
    ['a login that the sandbox cannot open', { inside: 'no', outside: 'yes' }, 'Claude Code cannot open your login inside the sandbox. Set CLAUDE_CODE_OAUTH_TOKEN to the token that the next command makes.', 'claude setup-token'],
    ['an answer that makes no sense', { inside: 'silent', outside: 'yes' }, 'Pulldemon could not check your Claude login.', 'claude auth status'],
  ])('explains %s, and never says that you are signed out', async (_name, state, detail, command) => {
    const { start, doctor } = await onMac(state)
    const { result } = await start()
    expect(result).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining(`Can't review yet. ${detail}`) } })
    expect(result).toMatchObject({ error: { message: expect.stringContaining(`\n  ${command}\n`) } })
    const report = await doctor()
    expect(report.checks.find(check => check.id === 'drivers')).toMatchObject({ status: 'fail', detail, remedy: expect.stringContaining(command) })
    expect(JSON.stringify([result, report])).not.toMatch(/not signed in|signed out/)
  })

  it('says that Claude Code is too old for its own review, before a review starts', async () => {
    const { start, doctor, bin } = await onMac()
    await writeFile(join(bin, 'help'), '--print')
    const { result, calls } = await start()
    expect(result).toMatchObject({ _tag: 'Err', error: { message: expect.stringMatching(/Your Claude Code is too old for this review\.[\s\S]*\n {2}claude update\n/) } })
    expect(calls).toEqual(['inside auth'])
    expect((await doctor()).checks.find(check => check.id === 'drivers')).toMatchObject({ status: 'fail', detail: 'Your Claude Code is too old for this review.' })
  })

  it('says that the Keychain is locked, and never makes macOS ask for a password', async () => {
    const { bin, env } = await onMac()
    expect(await checkMacLogin(env, async () => true)).toEqual({ _tag: 'Err', error: { detail: 'Your Keychain is locked, so Claude Code cannot open your login.', command: 'security unlock-keychain' } })
    // Starting Claude Code or `security` would open a password window. A background service would do that all day.
    expect(existsSync(join(bin, 'calls'))).toBe(false)
  })

  it('needs no Keychain when you set a token', async () => {
    const { env } = await onMac({ token: 'my-token' })
    expect(await checkMacLogin(env, async () => true)).toMatchObject({ _tag: 'Ok' })
  })

  it('asks no program that a repository could put on PATH', async () => {
    const { bin, start } = await onMac()
    await writeFile(join(bin, 'osascript'), `#!/bin/sh\ntouch ${bin}/asked\necho 0 2\n`, { mode: 0o755 })
    expect((await start()).result).toMatchObject({ _tag: 'Ok' })
    expect(existsSync(join(bin, 'asked'))).toBe(false)
  })

  it.each(['SIGKILL', 'SIGTERM'] as const)('ends Claude when Pulldemon itself ends (%s)', async (signal) => {
    const { bin, cwd, env, seatbelt } = await onMac({ inside: 'endless' })
    const script = `
      import { useStandInSeatbelt } from ${JSON.stringify(join(import.meta.dirname, 'fixtures/stand-in-seatbelt.ts'))}
      useStandInSeatbelt(${JSON.stringify(seatbelt)})
      const { runLocalReview } = await import(${JSON.stringify(join(import.meta.dirname, '../src/index.ts'))})
      await runLocalReview({ baseRef: 'main', cwd: ${JSON.stringify(cwd)}, env: ${JSON.stringify(env)}, platform: 'darwin', probeSandbox: () => true })
    `
    // Nothing in this process handles a stop, so both signals end it at once, like a crash.
    const pulldemon = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], { env: { ...env, TMPDIR: tmpdir() }, stdio: 'ignore' })
    const isAlive = (pid: number) => spawnSync('kill', ['-0', String(pid)]).status === 0
    const claude = Number(await vi.waitFor(async () => {
      const pid = (await readFile(join(bin, 'pid'), 'utf8')).trim()
      expect(pid).not.toBe('')
      return pid
    }, { timeout: 10_000 }))
    expect(isAlive(claude)).toBe(true)
    pulldemon.kill(signal)
    await vi.waitFor(() => expect(isAlive(claude)).toBe(false), { timeout: 5000 })
  })

  it('offers only agents that a Mac may start', async () => {
    const { start, doctor, bin } = await onMac()
    await rm(join(bin, 'claude'))
    const { result } = await start()
    const drivers = (await doctor()).checks.find(check => check.id === 'drivers')
    expect(drivers).toMatchObject({ status: 'fail', remedy: expect.stringContaining('OpenCode') })
    expect(result).toMatchObject({ _tag: 'Err', error: { message: expect.stringMatching(/Your Claude plan[\s\S]*A model on this machine[\s\S]*Install OpenCode/) } })
    // Codex has a shell, with a key and with a ChatGPT login.
    expect(JSON.stringify([drivers, result])).not.toMatch(/codex|chatgpt/i)
  })

  it('lets doctor say that this has only met a test login', async () => {
    const { doctor } = await onMac()
    const report = await doctor()
    expect(report.checks.find(check => check.id === 'drivers')).toMatchObject({ status: 'pass', detail: expect.stringContaining('with a test login only') })
  })
})

describe('the Keychain rule', () => {
  const options = { workspaceDir: '/w', agentConfigDir: '/c', trustTier: 'untrusted' as const, homeDir: '/Users/ana' }

  it('opens the Keychain to one Apple program, to read, and only when a review needs it', () => {
    const rule = `(allow file-read* (require-all\n  (process-path "/usr/bin/security")\n  (require-any (subpath "/Users/ana/Library/Keychains") (subpath "/private/var/db/mds")\n    (literal "/Users/ana/Library/Preferences/com.apple.security.plist"))\n))`
    const withLogin = buildSeatbeltProfile({ ...options, keychainLogin: true })
    expect(withLogin).toContain(rule)
    expect(withLogin.slice(withLogin.indexOf('(deny file-write*)'))).not.toContain('Keychains')
    expect(withLogin).toContain('(allow mach-lookup (require-all (process-path "/usr/bin/security") (global-name "com.apple.SecurityServer")))')
    expect(buildSeatbeltProfile(options)).not.toMatch(/Keychains|SecurityServer/)
  })

  it.each([
    ['an agent with a shell', { trustTier: 'trusted' }, 'seatbelt'],
    ['another sandbox', {}, 'bwrap'],
    ['no sandbox', {}, 'none'],
  ] as const)('refuses a login for %s', async (_name, job, sandboxBackend) => {
    const spec: JobSpec = {
      id: 'mac',
      repo: { owner: 'acme', name: 'widget', headSha: 'abcdef1234567' },
      trigger: 'pr_review',
      trustTier: 'untrusted',
      prompt: '',
      backend: 'claude',
      allowedOutputs: [],
      limits: { timeoutSec: 60 },
      ...job,
    }
    for (const macLogin of ['keychain', 'token'] as const)
      expect(await prepareJobSandbox({ job: spec, profile: DEFAULT_DAEMON_PROFILE, sandboxBackend, macLogin })).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration' } })
  })

  it('drops PATH folders that belong to the change under review', () => {
    const { env } = buildSeatbeltCommand('/c/seatbelt.sb', 'claude', [], { PATH: 'node_modules/.bin:/usr/bin::.:/bin' })
    expect(env.PATH).toBe('/usr/bin:/bin')
  })
})
