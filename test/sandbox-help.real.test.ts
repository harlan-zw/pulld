import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { startFakeAnthropic } from './fixtures/fake-anthropic.ts'

/*
 * A fresh Ubuntu, a person who copies what Pulldemon prints, and a first review. The Claude Code is real,
 * its login is made up, and a stand-in answers for Anthropic. No model runs.
 * It runs the printed commands with sudo and changes system settings, so it runs only on a throwaway machine.
 * .github/workflows/sandbox-help.yml installs `pulldemon` and starts it there.
 */
const enabled = process.env.PULLD_TEST_SANDBOX_HELP === 'throwaway-machine' && process.env.GITHUB_ACTIONS === 'true' && process.platform === 'linux'
const run = promisify(execFile)
const cleanups: (() => unknown)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
})

const shell = (command: string) => execFileSync('/bin/bash', ['-c', command], { encoding: 'utf8' }).trim()
const which = (name: string) => realpathSync(shell(`command -v ${name}`))
const show = (text: string) => process.stdout.write(`${text}\n`)
const programsWithRules = () => new Set(Object.keys((JSON.parse(shell('sudo aa-status --json')) as { profiles: Record<string, string> }).profiles))

/** The lines below "Run this, then try again:", without a change. */
function readCommand(text: string): string {
  const command = /Run this, then try again:\n((?: {2}.*\n)+)/.exec(text)?.[1]
  expect(command, text).toBeTruthy()
  return command!
}

/** Pastes text into a new terminal session, and returns where it ends. */
function paste(command: string, cwd: string): string {
  show(`$ paste\n${command}`)
  const { stdout, stderr } = spawnSync('bash', { cwd, input: `${command}echo "at $PWD"\n`, encoding: 'utf8' })
  show(`${stdout}${stderr}`)
  return stdout.trim().split('\n').at(-1)!
}

async function startPerson() {
  const home = homedir()
  const loginFile = join(home, '.claude/.credentials.json')
  // A real login here means that this is somebody's own machine.
  expect(existsSync(loginFile)).toBe(false)
  await mkdir(dirname(loginFile), { recursive: true })
  await writeFile(loginFile, JSON.stringify({ claudeAiOauth: {
    accessToken: 'sk-ant-oat01-FAKE-SAVED',
    refreshToken: 'sk-ant-ort01-FAKE-SAVED',
    expiresAt: Date.now() + 86_400_000,
    scopes: ['user:inference', 'user:profile'],
    subscriptionType: 'max',
  } }), { mode: 0o600 })
  cleanups.push(() => rm(loginFile, { force: true }))

  const root = realpathSync(await mkdtemp(join(tmpdir(), 'pulld-first-review-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, 'app')
  await mkdir(cwd)
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', '-C', cwd, ...args], { stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  await writeFile(join(cwd, 'app.ts'), 'export const a = 1\n')
  git('add', '.')
  git('commit', '-qm', 'init')
  await writeFile(join(cwd, 'app.ts'), 'export const a = 2\n')

  const review = { type: 'post_review', prNumber: 1, event: 'COMMENT', body: 'checked', comments: [], findings: [] }
  const bin = join(root, 'bin')
  await mkdir(bin)
  const api = await startFakeAnthropic(bin, [], `\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [review] })}\n\`\`\``)
  cleanups.push(api.close)
  const env = {
    HOME: home,
    USER: process.env.USER!,
    PATH: `${bin}:${dirname(shell('command -v claude'))}:${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HTTPS_PROXY: api.proxy,
    NODE_EXTRA_CA_CERTS: api.certificate,
  }
  const pulldemon = async (...args: string[]) => {
    const result = await run(process.execPath, [which('pulldemon'), ...args], { env, cwd }).then(output => ({ ...output, code: 0 }), (error: { stdout: string, stderr: string, code: number }) => error)
    const text = `${result.stdout}${result.stderr}`
    show(`$ pulldemon ${args.join(' ')}\n${text}`)
    return { code: result.code, text }
  }
  /** Each way to start says the same. Returns the words of the review. */
  const refusal = async () => {
    const { code, text } = await pulldemon('review', '--base', 'main')
    expect(code).toBe(1)
    expect(text).toMatch(/^Can't review yet\. /)
    expect(text).not.toMatch(/unsafe|sysctl/)
    const [cause] = /(?<=^Can't review yet\. ).*$/m.exec(text)!
    const doctor = (await pulldemon('doctor')).text
    expect(doctor).toContain(`[FAIL] OS sandbox: ${cause}\n`)
    return text
  }
  const expectReview = async () => {
    const before = api.logins.length
    expect((await pulldemon('review', '--base', 'main')).code).toBe(0)
    expect(api.logins.length).toBeGreaterThan(before)
    expect((await pulldemon('doctor')).text).toContain('[PASS] OS sandbox')
  }
  return { cwd, expectReview, pulldemon, refusal }
}

describe.skipIf(!enabled)('a fresh Ubuntu', () => {
  it('gets to a first review with the printed commands alone', async () => {
    const { cwd, expectReview, refusal } = await startPerson()
    const version = shell('. /etc/os-release; echo $VERSION_ID')
    const causes: string[] = []
    if (!existsSync('/usr/bin/bwrap')) {
      const text = await refusal()
      causes.push('missing')
      expect(text).toContain('Bubblewrap is not installed.')
      expect(paste(readCommand(text), cwd)).toBe(`at ${cwd}`)
    }
    if (version === '24.04') {
      const text = await refusal()
      causes.push('blocked')
      expect(text).toContain('AppArmor blocks it.')
      const before = programsWithRules()
      expect(paste(readCommand(text), cwd)).toBe(`at ${cwd}`)
      expect([...programsWithRules()].filter(name => !before.has(name)).sort()).toEqual(['bwrap', 'unpriv_bwrap'])
      expect(shell('cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns')).toBe('1')
      // A restart of the service, as after a restart of the machine, keeps it.
      shell('sudo systemctl restart apparmor')
    }
    show(`Ubuntu ${version}: ${causes.join(', then ') || 'nothing in the way'}`)
    await expectReview()
  }, 300_000)

  it('turns the rule on again when it is there and off', async () => {
    const file = ['/etc/apparmor.d/bwrap-userns-restrict', '/etc/apparmor.d/bwrap'].find(existsSync)
    if (!file)
      return
    const { cwd, expectReview, refusal } = await startPerson()
    shell(`sudo apparmor_parser -R ${file}`)
    const command = readCommand(await refusal())
    expect(command).toBe(`  sudo apparmor_parser -r ${file}\n`)
    paste(command, cwd)
    await expectReview()
  }, 300_000)

  it('names the system setting that turns every sandbox off, and gives no command for it', async () => {
    const { expectReview, refusal } = await startPerson()
    const limit = shell('cat /proc/sys/user/max_user_namespaces')
    cleanups.push(() => shell(`sudo sysctl -qw user.max_user_namespaces=${limit}`))
    shell('sudo sysctl -qw user.max_user_namespaces=0')
    const text = await refusal()
    expect(text).toContain('The setting user.max_user_namespaces is 0')
    expect(text).not.toContain('Run this')
    shell(`sudo sysctl -qw user.max_user_namespaces=${limit}`)
    await expectReview()
  }, 300_000)

  it('sends a person out of a container', () => {
    const { stdout } = spawnSync('docker', ['run', '--rm', '-v', `${dirname(dirname(which('pulldemon')))}:/pulldemon:ro`, 'node:24', 'node', '/pulldemon/bin/pulld.mjs', 'doctor'], { encoding: 'utf8' })
    show(stdout)
    expect(stdout).toContain('[FAIL] OS sandbox: The sandbox for reviews can\'t start inside this container.\n       Fix: Open a terminal on the machine itself')
  }, 300_000)
})
