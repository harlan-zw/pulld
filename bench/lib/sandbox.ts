import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const HOME = '/home/bench'
export const WORK_REPO = '/work/repo'
const SYSTEM_PATHS = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/hosts', '/etc/nsswitch.conf', '/etc/ssl', '/etc/ca-certificates', '/etc/ld.so.cache', '/etc/alternatives', '/etc/passwd']
/** Claude Code renews a login shortly before it ends. A renewal here could sign out the real one. */
const MIN_LOGIN_MINUTES = 40

export interface SandboxInput {
  repo: string
  /** Read-only folders the command needs, such as a Pulldemon package. */
  mounts?: { host: string, guest: string }[]
  /** Makes every git command use the checkout. A folder of the case can be a git folder whose settings start a program. */
  pinGit?: boolean
}

export function findOnPath(name: string): string {
  const found = (process.env.PATH ?? '').split(':').map(dir => join(dir, name)).find(path => existsSync(path))
  if (!found)
    throw new Error(`Cannot find ${name} on PATH. Install it, then retry.`)
  return realpathSync(found)
}

/** Returns the login file to mount, or undefined when an API key is set. Reads its end time only. */
export function loginFile(env = process.env, now = Date.now()): string | undefined {
  if (env.ANTHROPIC_API_KEY)
    return undefined
  const file = join(env.HOME ?? homedir(), '.claude', '.credentials.json')
  if (!existsSync(file))
    throw new Error('Set ANTHROPIC_API_KEY, or run `claude auth login`.')
  const expiresAt = (JSON.parse(readFileSync(file, 'utf8')) as { claudeAiOauth?: { expiresAt?: number } }).claudeAiOauth?.expiresAt
  if (typeof expiresAt !== 'number' || expiresAt - now < MIN_LOGIN_MINUTES * 60_000)
    throw new Error(`Your Claude login ends in less than ${MIN_LOGIN_MINUTES} minutes. Use Claude Code once to renew it, then retry.`)
  return file
}

/** Says if a text holds a token from the login or the API key. The caller must then save nothing. */
export function holdsLogin(text: string, env = process.env): boolean {
  const file = join(env.HOME ?? homedir(), '.claude', '.credentials.json')
  const login = env.ANTHROPIC_API_KEY || !existsSync(file) ? '' : readFileSync(file, 'utf8')
  const tokens = [env.ANTHROPIC_API_KEY ?? '', ...login.split('"')].filter(value => value.length >= 40 && !/\s/.test(value))
  return tokens.some(token => text.includes(token.slice(0, 40)))
}

/**
 * Every arm runs in the same place: an empty home folder, a read-only checkout and no personal rules,
 * settings or tools. The login is one read-only file. Nothing else from the real home folder is there.
 */
export function sandboxCommand(input: SandboxInput, command: string[]): { command: string, args: string[], env: Record<string, string> } {
  const login = loginFile()
  const args = ['--die-with-parent', '--new-session', '--unshare-all', '--share-net', '--cap-drop', 'ALL', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp']
  const mount = (host: string, guest: string) => args.push('--ro-bind', host, guest)
  for (const path of SYSTEM_PATHS) {
    if (existsSync(path))
      mount(path, path)
  }
  mount(realpathSync('/etc/resolv.conf'), '/etc/resolv.conf')
  args.push('--tmpfs', HOME, '--dir', `${HOME}/.claude`, '--dir', '/opt/bench/bin')
  if (login)
    mount(login, `${HOME}/.claude/.credentials.json`)
  mount(findOnPath('claude'), '/opt/bench/bin/claude')
  mount(realpathSync(process.execPath), '/opt/bench/bin/node')
  mount(input.repo, WORK_REPO)
  for (const { host, guest } of input.mounts ?? [])
    mount(host, guest)
  const env = {
    HOME,
    USER: 'bench',
    LANG: 'C.UTF-8',
    PATH: '/opt/bench/bin:/usr/bin:/bin',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    ...(input.pinGit ? { GIT_DIR: `${WORK_REPO}/.git`, GIT_WORK_TREE: WORK_REPO } : {}),
    ...(process.env.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY } : {}),
  }
  args.push('--chdir', WORK_REPO, '--', ...command)
  // Pass this as the whole environment of bwrap. A key in its arguments would show in the process list.
  return { command: findOnPath('bwrap'), args, env }
}
