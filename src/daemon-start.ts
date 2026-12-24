import type { Result, TaskFailure } from './types.ts'
import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { err, isPlainObject, ok } from './types.ts'

/** Names the file that carries the private variables over a restart. */
const START_FILE = 'PULLD_START_FILE'
const START_FILE_PREFIX = 'pulld-start-'
const NO_DEBUGGER = '--disable-sigusr1'

/** Node, Git, Docker and the system tools read these from the process itself. None of them holds a secret. */
const PUBLIC_VARIABLES = new Set([
  ...['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PWD', 'OLDPWD', 'SHLVL', 'TERM', 'LANG', 'LANGUAGE', 'TZ', 'NO_COLOR', 'FORCE_COLOR'],
  ...['TMPDIR', 'TMP', 'TEMP', 'LD_LIBRARY_PATH', 'DBUS_SESSION_BUS_ADDRESS'],
  ...['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR'],
  ...['NODE_ENV', 'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY', 'NODE_USE_SYSTEM_CA', 'SSL_CERT_FILE', 'SSL_CERT_DIR'],
  ...['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY', 'DOCKER_API_VERSION'],
])

export interface DaemonStart {
  args: string[]
  env: NodeJS.ProcessEnv
}

type Restart = (args: readonly string[], env: NodeJS.ProcessEnv) => void

const failure = (message: string): Result<never, TaskFailure> => err({ _tag: 'Configuration', message })

/** Runs this program again in the same process, so the first environment and command line are gone. Windows cannot do that. */
function restartProcess(args: readonly string[], env: NodeJS.ProcessEnv): void {
  const options = process.execArgv.includes(NO_DEBUGGER) ? process.execArgv : [...process.execArgv, NO_DEBUGGER]
  process.execve?.(process.execPath, [process.execPath, ...options, process.argv[1]!, ...args], env)
}

/** Keeps Node's debugger off. A listener of our own replaces the one of Node. */
export function ignoreDebuggerSignal(): void {
  process.on('SIGUSR1', () => {})
}

/** Takes the options in `names` out of the arguments, with their values. */
function takeOptions(args: readonly string[], names: readonly string[]): { values: Map<string, string | undefined>, rest: string[] } {
  const values = new Map<string, string | undefined>()
  const rest: string[] = []
  for (let i = 0; i < args.length; i++) {
    const [name, ...value] = args[i]!.split('=')
    if (!names.includes(name!))
      rest.push(args[i]!)
    else
      values.set(name!, value.length > 0 ? value.join('=') : args[++i])
  }
  return { values, rest }
}

/** One `NAME=value` line, with the value in single quotes, in double quotes, or as it is. */
const SETTING = /^(?:export\s+)?([a-z_]\w*)\s*=\s*(?:'([^']*)'|"((?:\\.|[^"\\])*)"|([^'"\s].*)?)$/i

/** Reads the file as systemd reads an EnvironmentFile, because the same file serves both. A `#` inside a value belongs to it. */
export function parseSecrets(text: string): Result<NodeJS.ProcessEnv, TaskFailure> {
  const values: NodeJS.ProcessEnv = {}
  for (const [index, line] of text.split(/\r?\n/).map(line => line.trim()).entries()) {
    if (line === '' || line.startsWith('#') || line.startsWith(';'))
      continue
    const setting = SETTING.exec(line)
    // systemd adds the next line after a backslash. That is rare, so say no instead of a wrong value.
    const goesOn = /(?:^|[^\\])(?:\\\\)*\\$/.test(line)
    // Never repeat the line, because it can hold a secret.
    if (goesOn)
      return failure(`Line ${index + 1} ends with a backslash. Write the whole value on one line, in single quotes.`)
    if (!setting)
      return failure(`Line ${index + 1} is not NAME=value. Put a value with quotes or spaces at its ends in single quotes.`)
    const [, name, single, double, plain = ''] = setting
    values[name!] = single ?? double?.replace(/\\(["\\`$])/g, '$1') ?? plain.replace(/\\(.)/g, '$1')
  }
  return ok(values)
}

function readSecretsFile(path: string): Result<NodeJS.ProcessEnv, TaskFailure> {
  // A parent can open the file for us. Close it after the read, so nothing else can use it.
  const opened = /^\/(?:dev|proc\/self)\/fd\/(\d+)$/.exec(path)?.[1]
  const file = opened === undefined ? path : Number(opened)
  try {
    const { mode } = typeof file === 'number' ? fstatSync(file) : statSync(file)
    const text = readFileSync(file, 'utf8')
    if (typeof file === 'number')
      closeSync(file)
    if ((mode & 0o077) !== 0)
      process.stderr.write(`[pulld] Warning: other people on this machine can read or change the file with your secrets (${path}). Run chmod 600 on that file.\n`)
    const values = parseSecrets(text)
    return values._tag === 'Err' ? failure(`Cannot read --secrets-file ${path}. ${values.error.message}`) : values
  }
  catch (error) {
    return failure(`Cannot read --secrets-file ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function readStartFile(path: string): Result<NodeJS.ProcessEnv, TaskFailure> {
  try {
    const values: unknown = JSON.parse(readFileSync(path, 'utf8'))
    rmSync(path)
    return isPlainObject(values) ? ok(values as NodeJS.ProcessEnv) : failure(`${START_FILE} is only for Pulldemon itself. Unset it.`)
  }
  catch {
    return failure(`Cannot read the start file of the daemon at ${path}. Unset ${START_FILE} and start again.`)
  }
}

/** Removes what a start left behind when somebody stopped it halfway. */
function removeOldStartFiles(folder: string): void {
  for (const name of readdirSync(folder).filter(name => name.startsWith(START_FILE_PREFIX))) {
    const path = join(folder, name)
    const file = lstatSync(path, { throwIfNoEntry: false })
    // Another daemon can start at this moment, and needs its own file for less than a second.
    if (file && file.uid === process.getuid?.() && Date.now() - file.mtimeMs > 10_000)
      rmSync(path, { force: true })
  }
}

/** The first of these folders that takes the file wins. The runtime folder is in memory, and only this person can open it. */
function writeStartFile(values: NodeJS.ProcessEnv, runtimeFolder: string | undefined): Result<string, TaskFailure> {
  const problems: string[] = []
  for (const folder of [...(runtimeFolder ? [runtimeFolder] : []), tmpdir()]) {
    const path = join(folder, `${START_FILE_PREFIX}${randomUUID()}`)
    try {
      removeOldStartFiles(folder)
      writeFileSync(path, JSON.stringify(values), { mode: 0o600, flag: 'wx' })
      return ok(path)
    }
    catch (error) {
      rmSync(path, { force: true })
      problems.push(error instanceof Error ? error.message : String(error))
    }
  }
  return failure(`The secrets of the daemon stay in its environment. ${problems.join('. ')}`)
}

/** True for a variable that Node or a system tool must find in the process itself. */
function isPublicVariable(name: string, all: NodeJS.ProcessEnv): boolean {
  // The address of a proxy can hold a password, so it stays only when Node itself uses it.
  const nodeUsesProxy = Boolean(all.NODE_USE_ENV_PROXY) || all.NODE_OPTIONS?.includes('--use-env-proxy') === true
  return PUBLIC_VARIABLES.has(name) || name.startsWith('LC_') || (nodeUsesProxy && name.toUpperCase().endsWith('_PROXY'))
}

/**
 * The system shows the environment and the arguments that a process started with to other programs of the same person.
 * So the daemon starts again without its secrets, and gets them back from a file that it removes at once.
 */
export function hideStartSecrets(args: readonly string[], env: NodeJS.ProcessEnv = process.env, restart: Restart = restartProcess): Result<DaemonStart, TaskFailure> {
  const { [START_FILE]: startFile, ...own } = env
  if (startFile) {
    const values = readStartFile(startFile)
    return values._tag === 'Err' ? values : ok({ args: [...args], env: { ...own, ...values.value } })
  }

  const { values, rest } = takeOptions(args, ['--token', '--secrets-file'])
  if (values.has('--secrets-file') && !values.get('--secrets-file'))
    return failure('Option --secrets-file requires a path.')
  const secretsFile = values.get('--secrets-file')
  const fromFile = secretsFile ? readSecretsFile(secretsFile) : ok({})
  if (fromFile._tag === 'Err')
    return fromFile
  const token = values.get('--token')
  const all: NodeJS.ProcessEnv = { ...fromFile.value, ...own, ...(token ? { PULLD_DAEMON_TOKEN: token } : {}) }
  const shown = Object.fromEntries(Object.entries(all).filter(([name]) => isPublicVariable(name, all)))

  // Node reads its own settings only at the start, so a setting for Node in the file needs a restart too.
  if (!token && Object.keys(own).length === Object.keys(shown).length && Object.keys(own).every(name => name in shown))
    return ok({ args: rest, env: all })

  const path = writeStartFile(all, own.XDG_RUNTIME_DIR)
  if (path._tag === 'Err') {
    process.stderr.write(`[pulld] Warning: ${path.error.message}\n`)
    return ok({ args: rest, env: all })
  }
  try {
    restart(rest, { ...shown, [START_FILE]: path.value })
  }
  finally {
    rmSync(path.value, { force: true })
  }
  // This system cannot restart a process in place.
  return ok({ args: rest, env: all })
}

/** Finds another process that started with this secret, such as the first process of an outer sandbox. */
export function findSecretHolder(secret: string): string | undefined {
  const read = (id: string, name: string): string => {
    try {
      return readFileSync(`/proc/${id}/${name}`, 'utf8')
    }
    catch {
      // The process is gone, or belongs to somebody else. An agent cannot read it either.
      return ''
    }
  }
  const id = readdirSync('/proc').find(name => /^\d+$/.test(name) && Number(name) !== process.pid && `${read(name, 'environ')}\0${read(name, 'cmdline')}`.includes(secret))
  return id && `process ${id} (${read(id, 'comm').trim()})`
}
