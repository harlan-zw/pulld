import type { JobSpec } from '../src/protocol.ts'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runDoctor, runLocalReview } from '../src/index.ts'
import { DEFAULT_DAEMON_PROFILE } from '../src/profile.ts'
import { buildSeatbeltCommand, buildSeatbeltProfile, prepareJobSandbox } from '../src/sandbox.ts'

const dirs: string[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true })
})

const review = { type: 'post_review', prNumber: 1, event: 'COMMENT', body: 'checked', comments: [], findings: [] }
const answer = JSON.stringify({ type: 'result', is_error: false, result: `\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [review] })}\n\`\`\`` })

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
if [ "$1" = auth ]; then
  echo "$place auth" >> "$folder/calls"
  [ "$state" = silent ] && { echo 'Something broke'; exit 1; }
  [ "$state" = yes ] || [ "$state" = expired ] || [ "$state" = endless ] || [ -n "$CLAUDE_CODE_OAUTH_TOKEN" ] && { echo '{"loggedIn":true}'; exit 0; }
  echo '{"loggedIn":false}'; exit 1
fi
input=$(cat)
if [ "$place" = outside ]; then
  echo "outside $input" >> "$folder/calls"
  echo yes > "$folder/inside"
  exit 0
fi
echo "inside review token=$CLAUDE_CODE_OAUTH_TOKEN settings=\${CLAUDE_CONFIG_DIR##*/}" >> "$folder/calls"
[ "$state" = endless ] && { echo $$ > "$folder/pid"; sleep 300; }
[ "$state" = expired ] && { echo 'OAuth token has expired (401)' >&2; exit 1; }
cat <<'ANSWER'
${answer}
ANSWER
`

type State = 'yes' | 'no' | 'silent' | 'expired' | 'endless'

async function onMac(options: { inside?: State, outside?: State, token?: string, keychain?: 'locked' | 'open' | 'unknown' } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'pulld-mac-login-'))
  dirs.push(home)
  const bin = join(home, 'bin')
  const cwd = join(home, 'app')
  await mkdir(bin)
  await mkdir(cwd)
  await writeFile(join(bin, 'sandbox-exec'), FAKE_SEATBELT, { mode: 0o755 })
  await writeFile(join(bin, 'claude'), FAKE_CLAUDE, { mode: 0o755 })
  // 1 means open, 2 means that it may be read once it is open. macOS answers this without a password window.
  const status = { locked: 'echo 0 2', open: 'echo 0 3', unknown: 'exit 1' }[options.keychain ?? 'open']
  await writeFile(join(bin, 'osascript'), `#!/bin/sh\n${status}\n`, { mode: 0o755 })
  await writeFile(join(bin, 'inside'), options.inside ?? 'yes')
  await writeFile(join(bin, 'outside'), options.outside ?? 'yes')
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
  return { start, doctor, bin, cwd, env }
}

describe('your own Claude login on a Mac', () => {
  it('asks Claude Code inside the sandbox, then reviews', async () => {
    const { start } = await onMac()
    const { result, calls } = await start()
    expect(result).toMatchObject({ _tag: 'Ok', value: { status: 'reviewed', backend: 'claude' } })
    expect(calls).toEqual(['inside auth', 'inside review token= settings='])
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

  it('says that the Keychain is locked, and never makes macOS ask for a password', async () => {
    const { start, doctor } = await onMac({ keychain: 'locked' })
    const { result, calls } = await start()
    expect(result).toMatchObject({ _tag: 'Err', error: { message: expect.stringMatching(/Your Keychain is locked[\s\S]*\n {2}security unlock-keychain\n/) } })
    const report = await doctor()
    expect(report.checks.find(check => check.id === 'drivers')).toMatchObject({ status: 'fail', detail: 'Your Keychain is locked, so Claude Code cannot open your login.', remedy: 'Run security unlock-keychain' })
    // Starting Claude Code or `security` would open a password window. A background service would do that all day.
    expect(calls).toEqual([])
  })

  it('needs no Keychain when you set a token', async () => {
    const { start } = await onMac({ keychain: 'locked', token: 'my-token' })
    expect((await start()).result).toMatchObject({ _tag: 'Ok' })
  })

  it('asks Claude Code when macOS does not say if the Keychain is locked', async () => {
    const { start } = await onMac({ keychain: 'unknown' })
    expect((await start()).result).toMatchObject({ _tag: 'Ok' })
  })

  it.each(['SIGKILL', 'SIGTERM'] as const)('ends Claude when Pulldemon itself ends (%s)', async (signal) => {
    const { bin, cwd, env } = await onMac({ inside: 'endless' })
    const script = `
      import { runLocalReview } from ${JSON.stringify(join(import.meta.dirname, '../src/index.ts'))}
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
