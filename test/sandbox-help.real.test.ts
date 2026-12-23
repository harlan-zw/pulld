import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
const loadedRules = () => Object.keys((JSON.parse(shell('sudo aa-status --json')) as { profiles: Record<string, string> }).profiles).sort()
/** The rules that AppArmor did not have before. */
const newRules = (before: string[]) => loadedRules().filter(name => !before.includes(name))
const ubuntu = () => shell('. /etc/os-release; echo $VERSION_ID')

/** The lines below "Run this, then try again:", without a change. */
function readCommand(text: string): string {
  const command = /Run this, then try again:\n((?: {2}.*\n)+)/.exec(text)?.[1]
  expect(command, text).toBeTruthy()
  return command!
}

/** Pastes text into a new terminal session, types the answer to a question, and returns where the session ends. */
function paste(command: string, cwd: string, answer = ''): string {
  show(`$ paste\n${command}`)
  const { stdout, stderr } = spawnSync('bash', { cwd, input: `${command}${answer}echo "at $PWD"\n`, encoding: 'utf8' })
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

/** Leaves only the rules that a start of the machine loads from the disk. */
function restartRules(before: string[]): void {
  for (const name of newRules(before))
    spawnSync('sudo', ['tee', '/sys/kernel/security/apparmor/.remove'], { input: name })
  shell('sudo systemctl restart apparmor')
}

describe.skipIf(!enabled)('a fresh Ubuntu', () => {
  it.runIf(enabled && ubuntu() === '24.04')('is as before after the older steps of the guide and their undo', async () => {
    const guide = await readFile(join(import.meta.dirname, '../docs/limits-and-failures.md'), 'utf8')
    const undo = /undo them[^`]*```bash\n([^`]+)```/.exec(guide)![1]!
    const before = loadedRules()
    shell('sudo apt-get install -y apparmor-profiles && sudo ln -s /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap && sudo systemctl reload apparmor')
    const added = newRules(before)
    show(`The older steps turned on: ${added.join(', ')}`)
    expect(added).toEqual(expect.arrayContaining(['bwrap', 'dnsmasq', 'php-fpm', 'smbd']))
    paste(undo, tmpdir(), 'y\n')
    restartRules(before)
    expect(loadedRules()).toEqual(before)
  }, 300_000)

  it('gets to a first review with the printed commands alone', async () => {
    const { cwd, expectReview, refusal } = await startPerson()
    const version = ubuntu()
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
      const before = loadedRules()
      expect(paste(readCommand(text), cwd)).toBe(`at ${cwd}`)
      expect(newRules(before)).toEqual(['bwrap', 'unpriv_bwrap'])
      expect(shell('cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns')).toBe('1')
      restartRules(before)
      expect(newRules(before)).toEqual(['bwrap', 'unpriv_bwrap'])
    }
    show(`Ubuntu ${version}: ${causes.join(', then ') || 'nothing in the way'}`)
    await expectReview()
  }, 300_000)

  it.runIf(enabled && ubuntu() === '24.04')('replaces a link to nothing, which the older steps can leave', async () => {
    const { cwd, expectReview, refusal } = await startPerson()
    shell('sudo apparmor_parser -R /etc/apparmor.d/bwrap; sudo rm /etc/apparmor.d/bwrap; sudo ln -s /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap')
    paste(readCommand(await refusal()), cwd)
    expect(shell('stat -c %F /etc/apparmor.d/bwrap')).toBe('regular file')
    await expectReview()
  }, 300_000)

  it.runIf(enabled && ubuntu() === '26.04')('still works after an upgrade from 24.04, with the rule that a person copied there', async () => {
    const { expectReview } = await startPerson()
    const rule = shell('docker run --rm ubuntu:24.04 bash -c "apt-get update -qq && cd /tmp && apt-get download -qq apparmor-profiles && dpkg-deb -x apparmor-profiles_*.deb . && cat usr/share/apparmor/extra-profiles/bwrap-userns-restrict" 2>/dev/null')
    expect(rule).toContain('profile bwrap /usr/bin/bwrap')
    cleanups.push(() => shell('sudo rm /etc/apparmor.d/bwrap'))
    spawnSync('sudo', ['tee', '/etc/apparmor.d/bwrap'], { input: `${rule}\n` })
    // This is what a start of the machine does.
    shell('sudo systemctl restart apparmor')
    expect(shell('systemctl is-active apparmor')).toBe('active')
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
