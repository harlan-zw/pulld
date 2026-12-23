import type { SetupProblem } from '../src/setup-help.ts'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runLocalReview } from '../src/index.ts'
import { checkClaude, explainMissingSandbox } from '../src/setup-help.ts'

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
    ['much older', script('[ "$1" = --version ] && echo "1.0.100 (Claude Code)" && exit 0; exit 1'), 'Your Claude Code is too old to say if you are signed in.', 'claude update'],
    ['confused', script('[ "$1" = --version ] && echo "2.1.352 (Claude Code)" && exit 0; echo hello'), 'Claude Code could not say if you are signed in.', 'claude auth status'],
    ['broken', script('echo "Segmentation fault" >&2; exit 139'), 'Claude Code cannot start. Install it again.', 'curl -fsSL https://claude.ai/install.sh | bash'],
    ['made for a program that is missing', '#!/no/such/node\n', 'Claude Code cannot start. Install it again.', 'curl -fsSL https://claude.ai/install.sh | bash'],
  ])('says so when it is %s', async (_name, claude, cause, command) => {
    const { refusal } = await machine(claude)
    expect(await refusal()).toBe(`Can't review yet. ${cause}\n\nRun this, then try again:\n  ${command}\n\nNo code was sent. No files changed.`)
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
      run: async () => ({ _tag: 'Err' as const, error: { _tag: 'Transient' as const, message: 'Claude turn timed out.' } }),
      resume: async () => ({ _tag: 'Err' as const, error: { _tag: 'Permanent' as const, message: 'unused' } }),
    }
    expect(await refusal({ drivers: [slow] })).toBe('The review stopped, because it took longer than 5 minutes.\n\nReview fewer files at a time, or try again:\n  npx pulldemon review --base main\n\nNo files changed.')
  })

  it('keeps what you typed in the next command', async () => {
    const { refusal } = await machine(null)
    expect(await refusal({ preset: 'strict' })).toContain('    npx pulldemon review --base main --preset strict --driver http')
  })

  it('quotes a branch name that a terminal could run', async () => {
    const { cwd, refusal } = await machine(null)
    execFileSync('git', ['-C', cwd, 'branch', 'a;id>b'])
    expect(await refusal({ baseRef: 'a;id>b' })).toContain('npx pulldemon review --base \'a;id>b\' --driver http')
    expect(await refusal({ baseRef: 'HEAD~0' })).toContain('npx pulldemon review --base HEAD~0 --driver http')
  })
})

describe('why the sandbox is not ready', () => {
  it('says what it means on a Mac when the next command finds no fault', () => {
    // The command allows everything, so it can succeed while our own rules do not.
    expect(explainMissingSandbox('darwin', undefined)).toEqual({
      detail: 'macOS did not start a program in our sandbox. If the next command prints nothing, the fault is in our rules. Please tell us: https://github.com/harlan-zw/pulld/issues',
      command: 'sandbox-exec -p "(version 1)(allow default)" /usr/bin/true',
    })
  })

  const linux = (programs: Record<string, string>, settings: Record<string, string> = {}, files: string[] = []) => explainMissingSandbox('linux', undefined, {
    find: name => programs[name],
    readSetting: name => settings[name],
    exists: file => files.includes(String(file)),
  })

  it.each([
    ['apt-get', 'sudo apt install bubblewrap'],
    ['dnf', 'sudo dnf install bubblewrap'],
    ['pacman', 'sudo pacman -S bubblewrap'],
    ['zypper', 'sudo zypper install bubblewrap'],
    ['apk', 'sudo apk add bubblewrap'],
  ])('gives the install command for %s', (manager, command) => {
    expect(linux({ [manager]: `/usr/bin/${manager}` })).toEqual({ detail: 'Bubblewrap is not installed.', command })
  })

  const restricted = { 'kernel/apparmor_restrict_unprivileged_userns': '1' }
  it.each<[string, SetupProblem, string]>([
    ['AppArmor', linux({ bwrap: '/usr/bin/bwrap' }, restricted), '/usr/share/apparmor/extra-profiles/bwrap-userns-restrict'],
    ['something else, while Ubuntu\'s profile is on', linux({ bwrap: '/usr/bin/bwrap' }, restricted, ['/etc/apparmor.d/bwrap-userns-restrict']), 'bwrap --ro-bind / / true'],
    ['AppArmor, for a copy that no profile covers', linux({ bwrap: '/opt/bin/bwrap' }, restricted), 'bwrap --ro-bind / / true'],
    ['a Debian setting', linux({ bwrap: '/usr/bin/bwrap' }, { 'kernel/unprivileged_userns_clone': '0' }), 'sudo sysctl -w kernel.unprivileged_userns_clone=1'],
    ['a limit of zero', linux({ bwrap: '/usr/bin/bwrap' }, { 'user/max_user_namespaces': '0' }), 'sudo sysctl -w user.max_user_namespaces=15000'],
    ['something else', linux({ bwrap: '/usr/bin/bwrap' }), 'bwrap --ro-bind / / true'],
  ])('gives the command when %s blocks it', (_name, problem, command) => {
    expect(problem.detail).toContain('Bubblewrap is installed')
    expect(problem.command).toContain(command)
  })

  it('stops a review with that command', async () => {
    const { bin, env, refusal } = await machine(null)
    await writeFile(join(bin, 'pacman'), '', { mode: 0o755 })
    expect(await refusal({ env: { ...env, PATH: bin }, bwrapAvailable: false })).toMatch(/^Can't review yet\. Bubblewrap is not installed\.\n\nRun this, then try again:\n {2}sudo pacman -S bubblewrap/)
  })
})
