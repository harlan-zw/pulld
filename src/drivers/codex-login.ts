import type { Result } from '../types.ts'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readlinkSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { withExplicitGitFolders } from '../git-folders.ts'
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
const LOCK_WAIT_MS = 10 * 60_000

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

function reviewFlags(workspaceDir: string, codexFiles: string): string[] {
  const paths = [':minimal', workspaceDir, codexFiles].map(path => `${JSON.stringify(path)}="read"`).join(',')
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
  const cache = env.XDG_CACHE_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.cache')
  return join(cache, 'pulldemon', `codex-${createHash('sha256').update(codexHome(env)).digest('hex').slice(0, 16)}.lock`)
}

interface CodexOutput {
  exitCode: number
  stdout: string
  stderr: string
}

/** Runs a Codex command that needs no login. An empty Codex folder keeps the person's own settings out of the answer. */
async function runWithoutLogin({ binary, env }: CodexCommand, args: string[], signal?: AbortSignal): Promise<CodexOutput> {
  const emptyHome = await mkdtemp(join(tmpdir(), 'pulld-codex-'))
  return new Promise<CodexOutput>((done) => {
    execFile(binary, args, {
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

/** Finds the files that Codex needs to start its command sandbox. `codex` on PATH is often only a link or a script. */
async function findCodexFiles(command: CodexCommand, signal?: AbortSignal): Promise<string | undefined> {
  const { stdout } = await runWithoutLogin(command, ['doctor', '--json'], signal)
  let report: unknown
  try {
    report = JSON.parse(stdout)
  }
  catch {
    return undefined
  }
  const checks = isPlainObject(report) && isPlainObject(report.checks) ? report.checks : {}
  const details = isPlainObject(checks.installation) && isPlainObject(checks.installation.details) ? checks.installation.details : {}
  const program = details['current executable']
  if (typeof program !== 'string' || !isAbsolute(program) || !existsSync(program))
    return undefined
  // A package keeps its helper programs beside the bin folder. Any other parent folder may hold private files.
  const folder = dirname(dirname(program))
  return existsSync(join(folder, 'codex-resources')) ? folder : program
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
  const files = await findCodexFiles(command, signal)
  if (!files)
    return refuse('This version of Codex does not say where it is installed. Update Codex, then try again.')
  const flags = reviewFlags(workspaceDir, files)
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

/**
 * Waits until no other review uses this login. OpenAI says not to share one login file across concurrent jobs.
 * `flock` holds the lock file, so the system frees it even when a review crashes.
 */
export async function holdCodexLogin(
  env: Record<string, string>,
  signal: AbortSignal,
  onWait: () => void,
): Promise<Result<() => void>> {
  const lockFile = lockFilePath(env)
  await mkdir(dirname(lockFile), { recursive: true, mode: 0o700 })
  return new Promise((done) => {
    const holder = spawn('flock', [lockFile, 'sh', '-c', 'echo held; exec cat'], { env, stdio: ['pipe', 'pipe', 'ignore'] })
    const release = (): void => {
      holder.stdin.end()
    }
    const notice = setTimeout(onWait, 200)
    const settle = (result: Result<() => void>): void => {
      clearTimeout(notice)
      clearTimeout(limit)
      signal.removeEventListener('abort', cancel)
      if (result._tag === 'Err') {
        release()
        holder.kill()
      }
      done(result)
    }
    const cancel = (): void => settle(err({ _tag: 'Permanent', message: 'Codex turn was cancelled before starting.' }))
    const limit = setTimeout(() => settle(err({ _tag: 'Transient', message: 'Another review has used your Codex login for 10 minutes. Try again when it ends.' })), LOCK_WAIT_MS)
    signal.addEventListener('abort', cancel, { once: true })
    holder.stdin.on('error', () => {
      // The holder has already ended, so there is nothing to release.
    })
    holder.stdout.once('data', () => settle(ok(release)))
    holder.once('error', () => settle(err({ _tag: 'Configuration', message: 'Pulldemon needs the "flock" command to use your Codex login. Install util-linux, then try again.' })))
    holder.once('exit', () => settle(err({ _tag: 'Transient', message: `Pulldemon could not lock ${lockFile}.` })))
    if (signal.aborted)
      cancel()
  })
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
