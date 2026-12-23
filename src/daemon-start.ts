import type { Result, TaskFailure } from './types.ts'
import { randomUUID } from 'node:crypto'
import { closeSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { err, isPlainObject, ok } from './types.ts'

/** Names the file that carries the private variables over a restart. */
const START_FILE = 'PULLD_START_FILE'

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
  process.execve?.(process.execPath, [process.execPath, ...process.execArgv, process.argv[1]!, ...args], env)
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

function readEnvFile(path: string): Result<NodeJS.ProcessEnv, TaskFailure> {
  // A parent can open the file for us. Close it after the read, so nothing else can use it.
  const opened = /^\/(?:dev|proc\/self)\/fd\/(\d+)$/.exec(path)?.[1]
  try {
    const text = readFileSync(opened === undefined ? path : Number(opened), 'utf8')
    if (opened !== undefined)
      closeSync(Number(opened))
    return ok(parseEnv(text))
  }
  catch (error) {
    return failure(`Cannot read --env-file ${path}: ${error instanceof Error ? error.message : String(error)}`)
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

  const { values, rest } = takeOptions(args, ['--token', '--env-file'])
  for (const [name, value] of values) {
    if (!value)
      return failure(`Option ${name} requires a value.`)
  }
  const envFile = values.get('--env-file')
  const fromFile = envFile ? readEnvFile(envFile) : ok({})
  if (fromFile._tag === 'Err')
    return fromFile
  const token = values.get('--token')
  const all: NodeJS.ProcessEnv = { ...fromFile.value, ...own, ...(token ? { PULLD_DAEMON_TOKEN: token } : {}) }

  // The address of a proxy can hold a password.
  const nodeUsesProxy = Boolean(own.NODE_USE_ENV_PROXY) || own.NODE_OPTIONS?.includes('--use-env-proxy') === true
  const isPublic = (name: string) => PUBLIC_VARIABLES.has(name) || name.startsWith('LC_') || (nodeUsesProxy && name.toUpperCase().endsWith('_PROXY'))
  const names = Object.keys(own)
  if (!token && names.every(isPublic))
    return ok({ args: rest, env: all })

  const path = join(tmpdir(), `pulld-start-${randomUUID()}`)
  try {
    writeFileSync(path, JSON.stringify(all), { mode: 0o600, flag: 'wx' })
  }
  catch (error) {
    return failure(`Cannot hide the secrets of the daemon in ${tmpdir()}: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    restart(rest, { ...Object.fromEntries(names.filter(isPublic).map(name => [name, own[name]])), [START_FILE]: path })
  }
  finally {
    rmSync(path, { force: true })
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
