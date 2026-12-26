import type { Result } from '../types.ts'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, existsSync, openSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { cacheFolder } from '../cache-folder.ts'
import { claudeStartFolder as startFolder } from '../claude-readiness.ts'
import { withExplicitGitFolders } from '../git-folders.ts'
import { parseJsonSafely } from '../proposal-payload.ts'
import { findProgram } from '../sandbox.ts'
import { err, isPlainObject, ok } from '../types.ts'

/**
 * A review on a person's own ChatGPT login. Codex runs outside our sandbox, because Ubuntu refuses the
 * Codex command sandbox inside ours. So Codex holds the login, and its commands get a sandbox of their own:
 * they read the review files, and they have no login and no network. We test that before every review.
 */
export interface CodexCommand {
  binary: string
  env: Record<string, string>
}

const CHECK_TIMEOUT_MS = 20_000
const LOCK_WAIT_SEC = 10 * 60
/** Older versions do not have every setting below, or ignore the ones that they do not know. */
const OLDEST_CODEX_MINOR = 147
export const CODEX_TOO_OLD = 'Your version of Codex does not know a setting that keeps your review safe. Run "codex update", then try again.'

const REVIEW_SETTINGS = [
  // Codex may ask to run a command outside its sandbox. This refuses every request.
  'approval_policy="never"',
  // These tools work outside the command sandbox, on the person's own accounts and machine.
  'web_search="disabled"',
  'agents.enabled=false',
  'features.apps=false',
  'features.plugins=false',
  'features.hooks=false',
  'features.browser_use=false',
  'features.computer_use=false',
  'features.image_generation=false',
  'features.view_image=false',
  'features.shell_snapshot=false',
  // "core" drops every key, and also the Git setting that our own environment holds.
  'shell_environment_policy.inherit="core"',
  `shell_environment_policy.set={${Object.entries(withExplicitGitFolders({})).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(',')}}`,
  // The review prompt already holds the trusted rules.
  'project_doc_max_bytes=0',
  'skills.include_instructions=false',
  'skills.bundled.enabled=false',
]

function reviewFlags(workspaceDir: string, codexFiles: readonly string[]): string[] {
  const paths = [':minimal', workspaceDir, ...codexFiles].map(path => `${JSON.stringify(path)}="read"`).join(',')
  return [
    'default_permissions="pulld_review"',
    `permissions.pulld_review.filesystem={${paths}}`,
    'permissions.pulld_review.network={enabled=false}',
    // Codex reads a `.codex` folder only in a trusted project.
    `projects.${JSON.stringify(workspaceDir)}.trust_level="untrusted"`,
    ...REVIEW_SETTINGS,
  ].flatMap(setting => ['-c', setting])
}

export function codexHome(env: NodeJS.ProcessEnv): string {
  return resolve(env.CODEX_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.codex'))
}

function lockFilePath(env: NodeJS.ProcessEnv): string {
  return join(cacheFolder(env), `codex-${createHash('sha256').update(codexHome(env)).digest('hex').slice(0, 16)}.lock`)
}

interface CodexOutput {
  exitCode: number
  stdout: string
  stderr: string
}

/** Runs a Codex command that needs no login. An empty Codex folder and a start outside the project keep all settings out of the answer. */
async function runWithoutLogin({ binary, env }: CodexCommand, args: string[], signal?: AbortSignal): Promise<CodexOutput> {
  const emptyHome = await mkdtemp(join(tmpdir(), 'pulld-codex-'))
  return new Promise<CodexOutput>((done) => {
    execFile(binary, args, {
      cwd: startFolder(env),
      env: { ...env, CODEX_HOME: emptyHome },
      timeout: CHECK_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    }, (error, stdout, stderr) => done({
      exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
      stdout,
      stderr: stderr || (error ? error.message : ''),
    }))
  }).finally(() => rm(emptyHome, { recursive: true, force: true }))
}

function readLink(path: string): string | undefined {
  try {
    return readlinkSync(path)
  }
  catch {
    // The process has ended, or it belongs to another person.
    return undefined
  }
}

/** Finds the process that started `bwrap`, below one process. That is Codex itself, behind any launcher script. */
function findSandboxStarter(pid: number): string | undefined {
  let children: number[]
  try {
    // Any thread of a process can start another one.
    children = readdirSync(`/proc/${pid}/task`).flatMap(task => readFileSync(`/proc/${pid}/task/${task}/children`, 'utf8').split(' ').filter(Boolean).map(Number))
  }
  catch {
    // The process has ended.
    return undefined
  }
  if (children.some(child => basename(readLink(`/proc/${child}/exe`) ?? '') === 'bwrap'))
    return readLink(`/proc/${pid}/exe`)
  return children.map(findSandboxStarter).find(program => program !== undefined)
}

/**
 * Finds the files that Codex needs to start its command sandbox. `codex` on PATH is often only a link or a script,
 * so this starts that sandbox once and looks at the running program. It uses no network.
 */
async function findCodexFiles({ binary, env }: CodexCommand, signal?: AbortSignal): Promise<Result<string[]>> {
  const emptyHome = await mkdtemp(join(tmpdir(), 'pulld-codex-'))
  return new Promise<Result<string[]>>((done) => {
    let started = false
    let program: string | undefined
    let errors = ''
    const child = execFile(binary, ['sandbox', '-P', ':read-only', '--', 'sh', '-c', 'echo started; read -r _'], {
      cwd: startFolder(env),
      env: { ...env, CODEX_HOME: emptyHome },
      timeout: CHECK_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    }, () => {
      const cause = errors.trim().split('\n').at(-1)?.slice(0, 300)
      if (!started)
        return done(err({ _tag: 'Configuration', message: /unexpected argument|unrecognized subcommand/.test(errors) ? CODEX_TOO_OLD : `The Codex command sandbox did not start${cause ? `: ${cause}` : '.'}` }))
      // Some systems do not say which program that is. The safety test then shows if Codex needs its files.
      if (!program)
        return done(ok([]))
      // Any folder around the program can hold private files, so open only the helpers that Codex keeps there.
      const folder = dirname(dirname(program))
      done(ok([program, ...['codex-resources', 'codex-path'].map(name => join(folder, name)).filter(existsSync)]))
    })
    child.stderr?.on('data', chunk => errors += chunk)
    child.stdout?.once('data', () => {
      started = true
      program = child.pid === undefined ? undefined : findSandboxStarter(child.pid)
      child.stdin?.end()
    })
    child.stdin?.on('error', () => {
      // The sandbox did not start, and the callback says why.
    })
  }).finally(() => rm(emptyHome, { recursive: true, force: true }))
}

/** A saved login in the project would go to the model with the other files. Many projects have an `auth.json` that is no login. */
async function findSavedLogin(workspaceDir: string): Promise<string | undefined> {
  const entries = await readdir(workspaceDir, { recursive: true, withFileTypes: true })
  for (const entry of entries) {
    if (entry.name !== 'auth.json' || !entry.isFile())
      continue
    const path = join(entry.parentPath, entry.name)
    const saved = parseJsonSafely(await readFile(path, 'utf8'))
    if (isPlainObject(saved) && isPlainObject(saved.tokens) && ('refresh_token' in saved.tokens || 'access_token' in saved.tokens))
      return relative(workspaceDir, path)
  }
  return undefined
}

const PROBE = `
[ -r "$1" ] && echo workspace
[ -w "$1" ] && echo writable
shift
for file; do [ -e "$file" ] && echo private; done
readlink /proc/self/ns/net
`

/** Proves that a Codex command can read the review files, and cannot reach the login or the network. */
export async function prepareCodexLogin(
  command: CodexCommand,
  workspaceDir: string,
  signal?: AbortSignal,
): Promise<Result<{ flags: string[] }>> {
  const refuse = (message: string): Result<never> => err({ _tag: 'Configuration', message })
  const saved = await findSavedLogin(workspaceDir)
  if (saved)
    return refuse(`${saved} holds a saved Codex login, so the review did not start. Remove that file from Git, then try again.`)
  const version = await runWithoutLogin(command, ['--version'], signal)
  const [number, minor] = /0\.(\d+)\.\d+/.exec(version.stdout) ?? []
  // A version that a person built says 0.0.0. The review still stops when that one does not know a setting.
  if (minor && Number(minor) > 0 && Number(minor) < OLDEST_CODEX_MINOR)
    return refuse(`Codex ${number} is too old for this review. Run "codex update", then try again.`)
  const files = await findCodexFiles(command, signal)
  if (files._tag === 'Err')
    return files
  const flags = reviewFlags(workspaceDir, files.value)
  const { exitCode, stdout, stderr } = await runWithoutLogin(command, [
    'sandbox',
    ...flags,
    '--',
    'sh',
    '-c',
    PROBE,
    'sh',
    workspaceDir,
    join(codexHome(command.env), 'auth.json'),
    dirname(lockFilePath(command.env)),
  ], signal)

  const seen = new Set(stdout.split('\n').map(line => line.trim()))
  const network = [...seen].find(line => line.startsWith('net:['))
  if (exitCode !== 0 || !seen.has('workspace') || !network) {
    const cause = stderr.trim().split('\n').at(-1)?.slice(0, 300)
    return refuse(`The Codex command sandbox did not start${cause ? `: ${cause}` : '.'}`)
  }
  if (seen.has('private') || seen.has('writable'))
    return refuse('A test command in the Codex sandbox could read your login or change files. Update Codex, then try again.')
  if (network === readlinkSync('/proc/self/ns/net'))
    return refuse('A test command in the Codex sandbox could use your network. Update Codex, then try again.')
  return ok({ flags })
}

/** A held lock. Codex inherits `file`, so the login stays locked until Codex ends, also when this program is killed. */
export interface CodexLock {
  file: number
  release: () => void
}

/** Waits until no other review uses this login. OpenAI says not to share one login file across concurrent jobs. */
export async function holdCodexLogin(
  env: Record<string, string>,
  signal: AbortSignal,
  onWait: () => void,
): Promise<Result<CodexLock>> {
  const path = lockFilePath(env)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const file = openSync(path, constants.O_RDONLY | constants.O_CREAT, 0o600)
  return new Promise((done) => {
    // `flock` locks the open file that it shares with us, so the lock stays when `flock` ends.
    const flockEnv = env.PATH ? env : { ...env, PATH: '/usr/bin:/bin' }
    const locker = spawn('flock', ['--wait', String(LOCK_WAIT_SEC), '--conflict-exit-code', '75', '3'], { env: flockEnv, stdio: ['ignore', 'ignore', 'ignore', file] })
    const notice = setTimeout(onWait, 200)
    const settle = (result: Result<CodexLock>): void => {
      clearTimeout(notice)
      signal.removeEventListener('abort', cancel)
      if (result._tag === 'Err')
        closeSync(file)
      done(result)
    }
    const cancel = (): void => {
      locker.removeAllListeners('exit').kill()
      settle(err({ _tag: 'Permanent', message: 'Codex turn was cancelled before starting.' }))
    }
    signal.addEventListener('abort', cancel, { once: true })
    locker.once('error', () => settle(err({ _tag: 'Configuration', message: 'Pulldemon needs the "flock" command to use your Codex login. Install util-linux, then try again.' })))
    locker.once('exit', code => settle(code === 0
      ? ok({ file, release: () => closeSync(file) })
      : err({ _tag: 'Transient', message: code === 75 ? 'Another review has used your Codex login for 10 minutes. Try again when it ends.' : `Pulldemon could not lock ${path}.` })))
    if (signal.aborted)
      cancel()
  })
}

/** Codex runs outside our sandbox, so nothing else ends it when this program is killed. */
export function endWithParent(command: string, args: string[], path: string | undefined): { command: string, args: string[] } {
  return findProgram('setpriv', path) ? { command: 'setpriv', args: ['--pdeathsig', 'TERM', '--', command, ...args] } : { command, args }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** Reads "try again at 3:05 PM" or "try again at Dec 26th, 2026 3:05 PM". Codex writes local time. */
export function readCodexRetryTime(diagnostic: string, now = new Date()): string | undefined {
  const match = /try again at (?:([A-Z][a-z]{2}) (\d{1,2})[a-z]{2}, (\d{4}) )?(\d{1,2}):(\d{2}) (AM|PM)/.exec(diagnostic)
  if (!match)
    return undefined
  const [, month, day, year, hour, minute, half] = match
  const time = new Date(now)
  if (month)
    time.setFullYear(Number(year), MONTHS.indexOf(month), Number(day))
  // Codex drops the seconds, so the limit can last until the next minute.
  time.setHours(Number(hour) % 12 + (half === 'PM' ? 12 : 0), Number(minute) + 1, 0, 0)
  return time > now ? time.toISOString() : undefined
}
