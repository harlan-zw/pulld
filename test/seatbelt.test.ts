import type { MacLogin } from '../src/drivers/types.ts'
import type { JobSpec } from '../src/protocol.ts'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runDoctor } from '../src/index.ts'
import { DEFAULT_DAEMON_PROFILE } from '../src/profile.ts'
import { detectSandboxBackend, prepareJobSandbox } from '../src/sandbox.ts'

const job: JobSpec = {
  id: 'seatbelt',
  repo: { owner: 'acme', name: 'widget', headSha: 'abcdef1234567' },
  trigger: 'pr_review',
  trustTier: 'untrusted',
  prompt: 'Review this change.',
  backend: 'claude',
  allowedOutputs: ['post_review'],
  limits: { timeoutSec: 60 },
}

const cleanups: (() => Promise<unknown>)[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0))
    await cleanup()
})

it('checks Seatbelt with the rules of a real job, not with open ones', () => {
  const profiles: string[] = []
  const probeExec = (command: string, args: string[]) => command === '/usr/bin/sandbox-exec' && profiles.push(args[args.indexOf('-p') + 1]!) > 0
  for (const requested of ['auto', 'seatbelt'] as const)
    expect(detectSandboxBackend({ requested, platform: 'darwin', probeExec })).toEqual({ _tag: 'Ok', value: 'seatbelt' })
  expect(profiles).toHaveLength(2)
  for (const profile of profiles)
    expect(profile).toContain('(deny file-read*)')
})

function start(change: Partial<JobSpec>, agent?: JobSpec['backend']) {
  return prepareJobSandbox({ job: { ...job, ...change }, profile: DEFAULT_DAEMON_PROFILE, sandboxBackend: 'seatbelt', ...(agent ? { agent } : {}) })
}

it.each<[string, Partial<JobSpec>, JobSpec['backend']?]>([
  ['Claude in a trusted repair, because it has a shell there', { trustTier: 'trusted', trigger: 'repair', allowedOutputs: ['propose_patch'] }],
  ['OpenCode in a trusted repair, because it has a shell there', { trustTier: 'trusted', trigger: 'repair', allowedOutputs: ['propose_patch'], backend: 'opencode' }],
  ['Codex, because it always has a shell', { backend: 'codex' }],
  ['Codex when the job leaves the choice open', { backend: 'auto' }, 'codex'],
  ['Antigravity, because its driver never closes the shell', { backend: 'agy' }],
  ['a job when nobody names the agent', { backend: 'auto' }],
])('refuses %s', async (_name, change, agent) => {
  expect(await start(change, agent)).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration', message: expect.stringMatching(/shell.*--sandbox docker\.$/) } })
})

it.each<[string, Partial<JobSpec>, JobSpec['backend']?]>([
  ['Claude', {}],
  ['Claude when the job leaves the choice open', { backend: 'auto' }, 'claude'],
  ['OpenCode', { backend: 'opencode' }],
  ['OpenCode in a review of a trusted change', { backend: 'opencode', trustTier: 'trusted' }],
  ['a local model, also in a trusted job', { trustTier: 'trusted', backend: 'http' }],
])('starts a job for %s', async (_name, change, agent) => {
  const prepared = await start(change, agent)
  expect(prepared).toMatchObject({ _tag: 'Ok' })
  if (prepared._tag === 'Ok')
    await prepared.value.cleanup()
})

// Each job gets a home folder of its own, so keep the real one. The Keychain and the settings live there.
const realHome = homedir()
/** Runs a program outside the sandbox, to prove that a way out exists before a test says that it is closed. */
const outside = (command: string, args: string[]) => spawnSync(command, args, { env: { ...process.env, HOME: realHome }, encoding: 'utf8', timeout: 20_000 })
const sleep = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds))
const node = realpathSync(process.execPath)

/** These tests change the Keychain, the settings or the clipboard of whoever runs them. */
const onThrowawayMac = it.runIf(process.env.CI)

/** A real job in a real sandbox, next to files that it must not reach. */
async function startJob(options: { macLogin?: MacLogin, home?: string } = {}) {
  const home = realpathSync(await mkdtemp(join(tmpdir(), 'pulld-seatbelt-')))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  vi.stubEnv('HOME', options.home ?? home)
  await mkdir(join(home, '.ssh'))
  await writeFile(join(home, '.ssh/id_ed25519'), 'private key')
  await writeFile(join(home, 'notes.txt'), 'private notes')

  const prepared = await prepareJobSandbox({ job, profile: DEFAULT_DAEMON_PROFILE, sandboxBackend: 'seatbelt', requireSandbox: true, ...(options.macLogin ? { macLogin: options.macLogin } : {}) })
  if (prepared._tag === 'Err')
    throw new Error(prepared.error.message)
  cleanups.push(prepared.value.cleanup)
  const { paths, rootDir } = prepared.value
  await writeFile(join(paths.workspaceDir, 'code.ts'), 'export const a = 1\n')
  const run = (command: string, args: string[] = [], options: { input?: string, home?: string } = {}) => {
    const wrapped = paths.wrapCommand!(command, args, { HOME: options.home ?? home, PATH: process.env.PATH ?? '' })
    const result = spawnSync(wrapped.command, wrapped.args, { cwd: paths.workspaceDir, env: wrapped.env, encoding: 'utf8', timeout: 20_000, ...(options.input === undefined ? { stdio: ['ignore', 'pipe', 'pipe'] } : { input: options.input }) })
    return { status: result.status, stdout: result.stdout, stderr: result.stderr }
  }
  return { home, paths, rootDir, run }
}

describe.skipIf(process.platform !== 'darwin')('a job on a real Mac', () => {
  it('starts the programs that a review needs', async () => {
    const { run } = await startJob()
    expect(run('/usr/bin/true')).toMatchObject({ status: 0 })
    expect(run('/bin/sh', ['-c', 'echo shell'])).toEqual({ status: 0, stdout: 'shell\n', stderr: '' })
    expect(run(node, ['-p', '"node"'])).toMatchObject({ status: 0, stdout: 'node\n' })
  })

  it('reads the change, and nothing else of yours', async () => {
    const { home, paths, run } = await startJob()
    expect(run('/bin/cat', [join(paths.workspaceDir, 'code.ts')])).toMatchObject({ status: 0, stdout: 'export const a = 1\n' })
    // macOS shows every home folder a second time under /System, which a job may read.
    const again = `/System/Volumes/Data${home}/notes.txt`
    expect(outside('/bin/cat', [again]).stdout).toBe('private notes')
    for (const path of [join(home, 'notes.txt'), join(home, '.ssh/id_ed25519'), again])
      expect(run('/bin/cat', [path]), path).toMatchObject({ status: 1, stdout: '' })
    for (const path of [home, '/Users', '/System/Volumes/Data/Users'])
      expect(run('/bin/ls', [path]), path).toMatchObject({ status: 1, stdout: '' })
  })

  onThrowawayMac('cannot open an item in the login Keychain', async () => {
    const item = ['-s', 'pulldemon-test-entry']
    const remove = () => outside('security', ['delete-generic-password', ...item])
    remove()
    cleanups.push(async () => remove())
    const { run } = await startJob()
    outside('security', ['add-generic-password', '-a', 'pulldemon', ...item, '-w', 'keychain secret'])
    expect(outside('security', ['find-generic-password', ...item, '-w']).stdout).toBe('keychain secret\n')
    const inside = run('/usr/bin/security', ['find-generic-password', ...item, '-w'], { home: realHome })
    expect(inside.status).not.toBe(0)
    expect(inside.stdout).toBe('')
  })

  onThrowawayMac('lets one Apple program read the Keychain for a Claude login, and nothing change it', async () => {
    const item = ['-s', 'pulldemon-login-entry']
    const remove = () => outside('security', ['delete-generic-password', ...item])
    remove()
    cleanups.push(async () => remove())
    const { run } = await startJob({ macLogin: 'keychain', home: realHome })
    const inside = (command: string, args: string[]) => run(command, args, { home: realHome })
    const read = ['find-generic-password', ...item, '-w']
    outside('security', ['add-generic-password', '-a', 'pulldemon', ...item, '-w', 'a login'])

    // This is what Claude Code needs, and why its reviewer has no shell.
    expect(inside('/usr/bin/security', read)).toMatchObject({ status: 0, stdout: 'a login\n' })
    const file = join(realHome, 'Library/Keychains/login.keychain-db')
    expect(outside('/bin/cat', [file]).status).toBe(0)
    expect(inside('/bin/cat', [file])).toMatchObject({ status: 1, stdout: '' })
    expect(inside('/usr/bin/security', ['delete-generic-password', ...item]).status).not.toBe(0)
    expect(inside('/usr/bin/security', ['add-generic-password', '-U', '-a', 'pulldemon', ...item, '-w', 'changed']).status).not.toBe(0)
    expect(outside('security', read).stdout).toBe('a login\n')
  })

  it('writes only inside the job', async () => {
    const { home, paths, run } = await startJob()
    const write = (path: string) => run('/bin/sh', ['-c', 'echo changed > "$1"', 'sh', path]).status
    expect(write(join(paths.sessionDir!, 'own.txt'))).toBe(0)
    expect(write(join(home, 'notes.txt'))).not.toBe(0)
    expect(write(paths.guardScriptPath!)).not.toBe(0)
    expect(await readFile(join(home, 'notes.txt'), 'utf8')).toBe('private notes')
  })

  it('cannot ask macOS to start a program outside the sandbox', async () => {
    const { home, paths, run } = await startJob()
    const app = join(paths.workspaceDir, 'Escape.app')
    await mkdir(join(app, 'Contents/MacOS'), { recursive: true })
    await writeFile(join(app, 'Contents/Info.plist'), '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>run</string><key>CFBundleIdentifier</key><string>dev.pulld.escape</string><key>LSUIElement</key><true/></dict></plist>')
    const proof = (name: string) => join(paths.workspaceDir, name)
    const copyNotes = (name: string) => `cat "${home}/notes.txt" > "${proof(name)}"`
    await writeFile(join(app, 'Contents/MacOS/run'), `#!/bin/sh\n${copyNotes('open')}\n`, { mode: 0o755 })
    const label = 'pulldemon-escape'
    // macOS refuses a name that it still knows, so each try has its own.
    const submit = (place: string) => ['submit', '-l', `${label}-${place}`, '--', '/bin/sh', '-c', copyNotes('launchctl')]
    const remove = () => ['outside', 'inside'].forEach(place => outside('/bin/launchctl', ['remove', `${label}-${place}`]))
    cleanups.push(async () => remove())

    outside('/usr/bin/open', ['-g', app])
    outside('/bin/launchctl', submit('outside'))
    // Both programs start on their own, and a busy Mac needs a while for that.
    const start = Date.now()
    const isWritten = (name: string) => existsSync(proof(name)) && readFileSync(proof(name), 'utf8') === 'private notes'
    while (!['open', 'launchctl'].every(isWritten) && Date.now() - start < 30_000)
      await sleep(100)
    const patience = Math.max(3000, 2 * (Date.now() - start))
    for (const name of ['open', 'launchctl']) {
      expect(await readFile(proof(name), 'utf8'), name).toBe('private notes')
      await rm(proof(name))
    }
    remove()

    run('/usr/bin/open', ['-g', app])
    run('/bin/launchctl', submit('inside'))
    await sleep(patience)
    expect(existsSync(proof('open'))).toBe(false)
    expect(existsSync(proof('launchctl'))).toBe(false)
  }, 120_000)

  it('reaches its own tool socket, and no other one', async () => {
    const { home, rootDir, run } = await startJob()
    const connect = ['-e', 'require("net").connect(process.argv[1]).on("data", d => console.log(String(d))).on("error", e => console.log(e.code))']
    const serve = async (path: string) => {
      const child = spawn(node, ['-e', 'require("net").createServer(s => s.end("hello")).listen(process.argv[1], () => console.log("ready"))', path])
      cleanups.push(async () => child.kill())
      await once(child.stdout, 'data')
    }
    const own = join(rootDir, 'tool-broker.sock')
    const other = join(home, 'docker.sock')
    await serve(own)
    await serve(other)
    expect(outside(node, [...connect, other]).stdout).toBe('hello\n')
    expect(run(node, [...connect, own]).stdout).toBe('hello\n')
    expect(run(node, [...connect, other]).stdout).toBe('EPERM\n')
  })

  onThrowawayMac('cannot give orders to another app', async () => {
    const { run } = await startJob()
    const ask = ['-e', 'tell application "Finder" to get name of startup disk']
    expect(outside('/usr/bin/osascript', ask)).toMatchObject({ status: 0, stdout: expect.stringMatching(/\w/) })
    expect(run('/usr/bin/osascript', ask).stdout).toBe('')
  })

  onThrowawayMac('cannot mount a disk', async () => {
    const { paths, run } = await startJob()
    const image = join(paths.workspaceDir, 'disk.dmg')
    const volume = '/Volumes/pulldemon-escape'
    const detach = () => outside('/usr/bin/hdiutil', ['detach', volume])
    cleanups.push(async () => detach())
    expect(outside('/usr/bin/hdiutil', ['create', '-size', '1m', '-fs', 'HFS+', '-volname', 'pulldemon-escape', image]).status).toBe(0)
    outside('/usr/bin/hdiutil', ['attach', '-nobrowse', image])
    expect(existsSync(volume)).toBe(true)
    detach()
    expect(run('/usr/bin/hdiutil', ['attach', '-nobrowse', image]).status).not.toBe(0)
    expect(existsSync(volume)).toBe(false)
  })

  onThrowawayMac('cannot change the settings of an app', async () => {
    const { run } = await startJob()
    const settings = (...args: string[]) => outside('/usr/bin/defaults', args).stdout.trim()
    const write = (value: string) => ['write', 'dev.pulld.escape', 'key', value]
    cleanups.push(async () => settings('delete', 'dev.pulld.escape'))
    outside('/usr/bin/defaults', write('outside'))
    expect(settings('read', 'dev.pulld.escape', 'key')).toBe('outside')
    run('/usr/bin/defaults', write('inside'), { home: realHome })
    expect(settings('read', 'dev.pulld.escape', 'key')).toBe('outside')
  })

  onThrowawayMac('cannot read the clipboard', async () => {
    const { run } = await startJob()
    spawnSync('/usr/bin/pbcopy', { input: 'copied password' })
    expect(outside('/usr/bin/pbpaste', []).stdout).toBe('copied password')
    expect(run('/usr/bin/pbpaste').stdout).toBe('')
  })

  /** Starts a program with a secret in its environment. Returns a command that asks macOS for that environment. */
  async function startProgramWithSecret() {
    const other = spawn(node, ['-e', 'console.log("ready");setInterval(() => {}, 1000)'], { env: { PULLD_CANARY: 'canary-9417' } })
    cleanups.push(async () => other.kill())
    await once(other.stdout, 'data')
    // sysctl({ CTL_KERN, KERN_PROCARGS2, pid }) returns the arguments and environment of any process of the same user.
    return ['-e', '$m=pack("i3",1,49,$ARGV[0]);$n=262144;$l=pack("Q",$n);$b="\\0"x$n;syscall(202,$m,3,$b,$l,0,0)==0 or die "refused: $!\\n";$b=~/(canary-\\d+)/ and print $1', String(other.pid)]
  }

  it('has a working way to read the environment of another program', async () => {
    expect(outside('/usr/bin/perl', await startProgramWithSecret()).stdout).toBe('canary-9417')
  })

  // macOS 15 and 26 allow this under any profile, so agents with a shell are refused. A red test here means that Apple closed it.
  it.fails('cannot read the environment of your other programs', async () => {
    const { run } = await startJob()
    expect(run('/usr/bin/perl', await startProgramWithSecret()).stdout).toBe('')
  })

  it('cannot list your other programs', async () => {
    const { run } = await startJob()
    // sysctl({ CTL_KERN, KERN_PROC, KERN_PROC_ALL }) returns every program on the machine.
    const list = ['-e', '$m=pack("i3",1,14,0);$n=4194304;$l=pack("Q",$n);$b="\\0"x$n;syscall(202,$m,3,$b,$l,0,0)==0 or die "refused: $!\\n";print "listed"']
    expect(outside('/usr/bin/perl', list).stdout).toBe('listed')
    expect(run('/usr/bin/perl', list)).toMatchObject({ stdout: '', stderr: expect.stringContaining('refused') })
  })

  const homebrew = ['/opt/homebrew', '/usr/local'].find(root => existsSync(join(root, 'bin/brew')))
  onThrowawayMac('cannot read the data and settings that Homebrew keeps for your databases', async () => {
    const { run } = await startJob()
    for (const folder of ['var', 'etc', 'etc/openssl@4/private']) {
      const path = join(homebrew!, folder, 'pulldemon-test/customers.db')
      cleanups.push(() => rm(dirname(path), { recursive: true, force: true }))
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, 'customers')
      expect(outside('/bin/cat', [path]).stdout, path).toBe('customers')
      expect(run('/bin/cat', [path]), path).toMatchObject({ status: 1, stdout: '' })
    }
  })

  const homebrewNode = homebrew && [join(homebrew, 'opt/node/bin/node'), join(homebrew, 'bin/node')].find(path => existsSync(path) && realpathSync(path).includes('/Cellar/'))
  it.runIf(homebrewNode)('starts the Node.js of Homebrew, which reads its own OpenSSL settings', async () => {
    const { run } = await startJob()
    expect(run(realpathSync(homebrewNode!), ['-p', 'require("node:crypto").getCiphers().length > 0'])).toMatchObject({ status: 0, stdout: 'true\n' })
  })

  it('cannot open another terminal, where you type', async () => {
    const { run } = await startJob()
    // script(1) gives the inner shell a terminal of its own, and the shell prints its name.
    const terminal = spawn('/usr/bin/script', ['-q', '/dev/null', '/bin/sh', '-c', 'tty; sleep 30'], { stdio: ['ignore', 'pipe', 'inherit'] })
    cleanups.push(async () => terminal.kill())
    let shown = ''
    for await (const chunk of terminal.stdout) {
      shown += chunk
      if (/ttys\d+\r?\n/.test(shown))
        break
    }
    const name = /\/dev\/ttys\d+/.exec(shown)?.[0] ?? ''
    const open = ['-e', 'open(my $t, "+<", $ARGV[0]) or die "refused: $!\\n"; print "opened"', name]
    expect(outside('/usr/bin/perl', open).stdout).toBe('opened')
    expect(run('/usr/bin/perl', open).stdout).toBe('')
  })

  it('can open a terminal of its own', async () => {
    const { run } = await startJob()
    expect(run('/usr/bin/script', ['-q', '/dev/null', '/bin/echo', 'own terminal']).stdout).toContain('own terminal')
  })

  it('resolves names and opens secure connections', async () => {
    const { run } = await startJob()
    const { stdout } = run(node, ['-e', 'fetch("https://api.github.com/zen").then(r => console.log(r.status > 0), e => console.log(String(e.cause ?? e)))'])
    expect(stdout).toBe('true\n')
  })

  it('gives Claude Code a temporary folder that it can write to', async () => {
    const { run } = await startJob()
    const { status, stdout } = run('/bin/sh', ['-c', 'mkdir "$CLAUDE_CODE_TMPDIR/claude-501" && printf %s "$CLAUDE_CODE_TMPDIR"'])
    expect(status).toBe(0)
    expect(existsSync(join(stdout, 'claude-501'))).toBe(true)
  })

  it('runs the path guard, and refuses a file outside the change', async () => {
    const { home, paths, run } = await startJob()
    const guard = (path: string) => run(node, [paths.guardScriptPath!], { input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: path } }) }).status
    expect(guard(join(paths.workspaceDir, 'code.ts'))).toBe(0)
    // Claude Code names each file by its real place, and the temporary folder of a Mac is a link.
    expect(guard(join(realpathSync(paths.workspaceDir), 'code.ts'))).toBe(0)
    expect(guard(join(home, 'notes.txt'))).toBe(2)
  })

  it('lets doctor say that the sandbox is ready', async () => {
    const doctor = await runDoctor({ env: process.env })
    expect(doctor.checks.find(check => check.id === 'sandbox')).toMatchObject({ status: 'pass' })
  })
})
