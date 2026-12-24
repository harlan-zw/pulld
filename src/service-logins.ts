import type { Result } from './types.ts'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { err, ok } from './types.ts'

const isOn = (value: string | undefined): boolean => ['1', 'true'].includes(value?.trim().toLowerCase() ?? '')

export function isInOuterSandbox(env: NodeJS.ProcessEnv): boolean {
  return isOn(env.PULLD_OUTER_SANDBOX)
}

/**
 * True when the folders with the logins belong to the service alone, as the example unit makes them.
 * The daemon cannot see that from inside its sandbox, so the unit says it.
 */
export function hasOwnLogins(env: NodeJS.ProcessEnv): boolean {
  return isInOuterSandbox(env) && isOn(env.PULLD_OWN_LOGINS)
}

/** Where Codex keeps its login. */
export function codexLoginFolder(env: NodeJS.ProcessEnv): string {
  return resolve(env.CODEX_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.codex'))
}

export type LoginProgram = 'claude' | 'codex'

const PROGRAMS: Record<LoginProgram, { name: string, variable: string, file: string, args: string[] }> = {
  claude: { name: 'Claude Code', variable: 'CLAUDE_CONFIG_DIR', file: '.credentials.json', args: ['auth', 'login'] },
  codex: { name: 'Codex', variable: 'CODEX_HOME', file: 'auth.json', args: ['login'] },
}

export function isLoginProgram(value: string | undefined): value is LoginProgram {
  return value === 'claude' || value === 'codex'
}

/** The folder on this machine that holds only the login of the service, and never a setting. */
export function serviceLoginFolder(program: LoginProgram, env: NodeJS.ProcessEnv): string {
  const data = env.XDG_DATA_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.local/share')
  return join(resolve(data), 'pulld/agents', program)
}

/**
 * Lets a person sign in for the service, with the program's own command. It starts in an empty folder, and only the login
 * moves on. So a setting that a job left in the login folder cannot send this sign-in somewhere else.
 */
export async function signInForService(program: LoginProgram, { env, platform = process.platform }: { env: NodeJS.ProcessEnv, platform?: NodeJS.Platform }): Promise<Result<{ folder: string, name: string }>> {
  const { name, variable, file, args } = PROGRAMS[program]
  if (platform !== 'linux')
    return err({ _tag: 'Configuration', message: 'A service has its own login only on Linux. Other systems keep it outside of any folder.' })
  const folder = serviceLoginFolder(program, env)
  // The example unit for an outer sandbox mounts the folder of each program.
  for (const each of Object.keys(PROGRAMS).filter(isLoginProgram))
    await mkdir(serviceLoginFolder(each, env), { recursive: true, mode: 0o700 })
  const signIn = await mkdtemp(join(dirname(folder), '.sign-in-'))
  try {
    const failure = await new Promise<string | undefined>((resolve) => {
      const child = spawn(program, args, { env: { ...env, [variable]: signIn }, stdio: 'inherit' })
      child.once('error', () => resolve(`${name} did not start. Install it, then try again.`))
      child.once('exit', code => resolve(code === 0 ? undefined : `${name} did not finish the sign-in. The service keeps the login that it had.`))
    })
    if (failure)
      return err({ _tag: 'Authorization', message: failure })
    if (!existsSync(join(signIn, file)))
      return err({ _tag: 'Configuration', message: `${name} saved its login in another place, so the service cannot use it.` })
    await chmod(join(signIn, file), 0o600)
    await rename(join(signIn, file), join(folder, file))
    return ok({ folder, name })
  }
  finally {
    await rm(signIn, { recursive: true, force: true })
  }
}

/** Without an outer sandbox, the service takes its own Claude login when there is one, and else the login of the person. */
export function useServiceLogin(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const folder = serviceLoginFolder('claude', env)
  return !isInOuterSandbox(env) && !env.CLAUDE_CONFIG_DIR?.trim() && existsSync(join(folder, PROGRAMS.claude.file))
    ? { ...env, CLAUDE_CONFIG_DIR: folder }
    : env
}

/** The logins that a service in an outer sandbox shares with its owner. A repair could change the settings beside them. */
export function findSharedLogins(env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME?.trim() || homedir()
  return isInOuterSandbox(env) && !hasOwnLogins(env)
    ? ['.claude/.credentials.json', '.codex/auth.json'].filter(path => existsSync(join(home, path))).map(path => `~/${dirname(path)}`)
    : []
}
