import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runDoctor, runLocalReview } from '../src/index.ts'
import { checkClaude } from '../src/setup-help.ts'

const dirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true })
})

/** A checkout with edits, a login file, and a `claude` program that does what the test says. */
async function machine(claude: string | null, options: { login?: boolean, mode?: number } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'pulld-setup-'))
  dirs.push(home)
  const bin = join(home, 'bin')
  await mkdir(join(home, '.claude'), { recursive: true })
  await mkdir(bin)
  if (options.login !== false)
    await writeFile(join(home, '.claude/.credentials.json'), 'fake login', { mode: 0o600 })
  if (claude !== null) {
    await writeFile(join(bin, 'claude'), claude)
    await chmod(join(bin, 'claude'), options.mode ?? 0o755)
  }
  const cwd = join(home, 'app')
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', '-C', cwd, ...args], { stdio: 'pipe' })
  await mkdir(cwd)
  git('init', '-q', '-b', 'main')
  await writeFile(join(cwd, 'README.md'), 'a\n')
  git('add', '.')
  git('commit', '-qm', 'init')
  await writeFile(join(cwd, 'README.md'), 'b\n')
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin` }
  const refusal = async (extra: Parameters<typeof runLocalReview>[0] = {}) => {
    const review = await runLocalReview({ baseRef: 'main', cwd, env, bwrapAvailable: true, ...extra })
    return review._tag === 'Err' ? review.error.message : 'reviewed'
  }
  return { home, bin, cwd, env, refusal }
}

const script = (body: string): string => `#!/bin/sh\n${body}\n`

describe('why Claude Code is not ready', () => {
  it.each<[string, string, string, string]>([
    ['signed out', script('echo \'{"loggedIn":false}\'; exit 1'), 'Claude Code is not signed in.', 'claude auth login'],
    ['too old', script('echo "error: unknown option \'--json\'" >&2; exit 1'), 'Your Claude Code is too old to say if you are signed in.', 'claude update'],
    ['too old for its own review', script('case "$*" in *" auth "*) echo \'{"loggedIn":true}\' ;; --help) echo "  --print  Print the answer" ;; *) echo "error: unknown option" >&2; exit 1 ;; esac'), 'Your Claude Code is too old for this review.', 'claude update'],
    ['much older', script('[ "$1" = --version ] && echo "1.0.100 (Claude Code)" && exit 0; exit 1'), 'Your Claude Code is too old to say if you are signed in.', 'claude update'],
    ['confused', script('[ "$1" = --version ] && echo "2.1.352 (Claude Code)" && exit 0; echo hello'), 'Claude Code could not say if you are signed in.', 'claude auth status'],
    ['broken', script('echo "Segmentation fault" >&2; exit 139'), 'Claude Code cannot start. Install it again.', 'curl -fsSL https://claude.ai/install.sh | bash'],
    ['made for a program that is missing', '#!/no/such/node\n', 'Claude Code cannot start. Install it again.', 'curl -fsSL https://claude.ai/install.sh | bash'],
  ])('says so when it is %s', async (_name, claude, cause, command) => {
    const { refusal } = await machine(claude)
    expect(await refusal()).toBe(`Can't review yet. ${cause}\n\nRun this, then try again:\n  ${command}\n\nNo code was sent. No files changed.`)
  })

  it('tells doctor too that it is too old for its own review, but lets it run a prompt of the repository', async () => {
    const { cwd, env, refusal } = await machine(script('case "$*" in *" auth "*) echo \'{"loggedIn":true}\' ;; --help) echo "  --print  Print the answer" ;; *) echo "error: unknown option" >&2; exit 1 ;; esac'))
    const doctor = await runDoctor({ env, platform: 'linux', checkSandbox: () => ({ status: 'pass', detail: 'Ready.' }) })
    expect(doctor.checks.find(check => check.id === 'drivers')).toMatchObject({ status: 'fail', detail: 'Your Claude Code is too old for this review.', remedy: expect.stringContaining('claude update') })
    await writeFile(join(cwd, '.pulld.yaml'), 'reviewPrompt: Look for slow queries.\n')
    execFileSync('git', ['-C', cwd, 'add', '.pulld.yaml'])
    execFileSync('git', ['-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', '-C', cwd, 'commit', '-qm', 'chore: policy', '.pulld.yaml'])
    expect(await refusal()).not.toContain('too old')
  })

  it('starts no Claude Code that nobody waits for', async () => {
    const { home, refusal } = await machine(script('touch "$HOME/started"; echo \'{"loggedIn":true}\''))
    const driver = {
      id: 'codex' as const,
      probe: async () => ({ kind: 'codex' as const, id: 'codex', ready: true }),
      run: async () => ({ _tag: 'Err' as const, error: { _tag: 'Permanent' as const, message: 'done' } }),
      resume: async () => ({ _tag: 'Err' as const, error: { _tag: 'Permanent' as const, message: 'unused' } }),
    }
    await refusal({ drivers: [driver] })
    await setTimeout(300)
    expect(existsSync(join(home, 'started'))).toBe(false)
  })

  it('says so when the program file may not run', async () => {
    const { refusal } = await machine(script('exit 0'), { mode: 0o644 })
    expect(await refusal()).toContain('Claude Code cannot start.')
  })

  it('says so when it does not answer', async () => {
    const { env } = await machine(script('exec sleep 30'))
    expect(await checkClaude(env, undefined, 100)).toEqual({ _tag: 'Err', error: { detail: 'Claude Code did not answer.', command: 'claude auth status' } })
  })

  it('says so when the login file belongs to another user', async () => {
    const { refusal } = await machine(script('exit 0'))
    vi.spyOn(process, 'getuid').mockReturnValue(4242)
    expect(await refusal()).toMatch(/belongs to another user.*\n {2}sudo chown "\$USER" /s)
  })

  it('names a token variable that it cannot use', async () => {
    const { env, refusal } = await machine(script('echo \'{"loggedIn":false}\'; exit 1'), { login: false })
    expect(await refusal({ env: { ...env, CLAUDE_CODE_OAUTH_TOKEN: 'fake' } })).toMatch(/can't use CLAUDE_CODE_OAUTH_TOKEN yet.*\n {2}claude auth login\n/s)
  })

  it('names the sign-in command without the sandbox too', async () => {
    const { refusal } = await machine(script('echo \'{"loggedIn":false}\'; exit 1'), { login: false })
    expect(await refusal({ unsafeNoSandbox: true })).toContain('Run this, then try again:\n  claude auth login')
  })

  it('says what to do after a review that took too long', async () => {
    const { refusal } = await machine(null)
    const slow = {
      id: 'claude' as const,
      probe: async () => ({ kind: 'claude' as const, id: 'claude', ready: true }),
      run: async () => ({ _tag: 'Err' as const, error: { _tag: 'Transient' as const, message: 'Claude turn timed out.', outOfTime: true as const } }),
      resume: async () => ({ _tag: 'Err' as const, error: { _tag: 'Permanent' as const, message: 'unused' } }),
    }
    expect(await refusal({ drivers: [slow] })).toBe('Time ran out after 6 minutes, before Claude Code listed any problem.\n\nTry again, or review a smaller change:\n  npx pulldemon review --base main\n\nNo files changed.')
    // Without the agent that the person chose, the same command could send the code to another company.
    expect(await refusal({ drivers: [slow], driver: 'claude', model: 'opus 4' })).toContain('  npx pulldemon review --base main --driver claude --model \'opus 4\'\n')
  })

  it('keeps what you typed in the next command', async () => {
    const { refusal } = await machine(null, { login: false })
    expect(await refusal({ preset: 'strict' })).toContain('    npx pulldemon review --base main --preset strict --driver http')
  })

  it('quotes a branch name that a terminal could run', async () => {
    const { cwd, refusal } = await machine(null, { login: false })
    execFileSync('git', ['-C', cwd, 'branch', 'a;id>b'])
    expect(await refusal({ baseRef: 'a;id>b' })).toContain('npx pulldemon review --base \'a;id>b\' --driver http')
    expect(await refusal({ baseRef: 'HEAD~0' })).toContain('npx pulldemon review --base HEAD~0 --driver http')
  })
})

it('stops a review without a sandbox, and offers no way around it', async () => {
  const { bin, env, refusal } = await machine(null)
  await writeFile(join(bin, 'pacman'), '', { mode: 0o755 })
  expect(await refusal({ env: { ...env, PATH: bin }, bwrapAvailable: false })).toBe('Can\'t review yet. Bubblewrap is not installed.\n\nRun this, then try again:\n  sudo pacman -S bubblewrap\n\nNo code was sent. No files changed.')
})
