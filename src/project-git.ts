import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { delimiter, isAbsolute } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const COMMAND_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  // Without this, Git lists the changed files, also inside a submodule.
  checkout: ['--quiet'],
  fetch: ['--no-recurse-submodules'],
  push: ['--no-recurse-submodules'],
}

/** The arguments of our own Git calls in a project: no hooks, and nothing in a submodule. */
export function projectGitArgs(args: readonly string[]): string[] {
  let command = 0
  while (args[command]?.startsWith('-'))
    command += args[command] === '-c' || args[command] === '-C' ? 2 : 1
  return [
    ...['core.hooksPath=/dev/null', 'core.fsmonitor=false', 'submodule.recurse=false'].flatMap(setting => ['-c', setting]),
    ...args.slice(0, command + 1),
    ...(COMMAND_OPTIONS[args[command] ?? ''] ?? []),
    ...args.slice(command + 1),
  ]
}

/** Our Git calls start in the project, so a relative folder on PATH would be a folder of the project. */
export function withMachinePath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env.PATH === undefined ? env : { ...env, PATH: env.PATH.split(delimiter).filter(isAbsolute).join(delimiter) || '/usr/bin:/bin' }
}

export interface GitHubLogin {
  server: string
  token: string
  /** Where Git will go. */
  address: string
  cwd: string
  env: NodeJS.ProcessEnv
}

/** What Git needs from our environment. The app key and the inputs of the Action are not for Git. */
export function projectGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name, value]) =>
    value !== undefined && (name.startsWith('GIT_') || !/^(?:INPUT|ACTIONS|PULLD)_|SECRET|PASSWORD|PRIVATE_KEY|API_KEY/i.test(name)),
  ))
}

/**
 * Gives Git our login for one GitHub server, unless it has one for this address. actions/checkout leaves its own login
 * in the project, and GitHub refuses a request with two.
 */
export async function gitHubLogin({ server, token, address, cwd, env }: GitHubLogin): Promise<Record<string, string>> {
  // Git fails here when it knows no header.
  const ask = (args: string[], options: { cwd: string, env: NodeJS.ProcessEnv }) =>
    execFileAsync('git', projectGitArgs(['config', ...args]), options).then(({ stdout }) => stdout, () => '')
  const settings = await ask(['-z', '--get-regexp', String.raw`^http\.(.*\.)?extraheader$`], { cwd, env })
  let headers: string[] = []
  for (const setting of settings.split('\0').filter(Boolean)) {
    const [key = '', header = ''] = setting.split('\n')
    // Git itself decides if a setting is for this address, so give it only that one.
    const only = { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: 'yes' }
    if (await ask(['--get-urlmatch', 'http.extraheader', address], { cwd: '/', env: only }))
      headers = header === '' ? [] : [...headers, header]
  }
  if (headers.some(header => /^authorization:/i.test(header)))
    return {}
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${server}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')}`,
  }
}
