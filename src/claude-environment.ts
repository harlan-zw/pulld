import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const inheritedVariables = [
  'HOME',
  'PATH',
  'USER',
  'LOGNAME',
  'SHELL',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'CLAUDE_CONFIG_DIR',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_ADDRESS',
  'LC_COLLATE',
  'LC_CTYPE',
  'LC_IDENTIFICATION',
  'LC_MEASUREMENT',
  'LC_MESSAGES',
  'LC_MONETARY',
  'LC_NAME',
  'LC_NUMERIC',
  'LC_PAPER',
  'LC_TELEPHONE',
  'LC_TIME',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'HOMEDRIVE',
  'HOMEPATH',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'NODE_USE_SYSTEM_CA',
  'NODE_USE_ENV_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'PNPM_HOME',
  'PNPM_STORE_DIR',
  'pnpm_config_store_dir',
  'pnpm_config_manage_package_manager_versions',
  'npm_config_cache',
] as const

/** Keep stored-login settings. Exclude controller secrets, injected code, and alternate authentication or backend settings. */
export function claudeEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(inheritedVariables.flatMap(name => source[name] === undefined ? [] : [[name, source[name]]]))
}

/** Where Claude Code keeps its login on Linux. */
export function claudeLoginPath(env: NodeJS.ProcessEnv): string {
  return resolve(env.CLAUDE_CONFIG_DIR?.trim() || join(env.HOME?.trim() || homedir(), '.claude'), '.credentials.json')
}

/**
 * A config folder for one job, with a link to the login. Claude writes only to the folders in `write`.
 * The folder around them stays closed, so a job can neither replace nor renew the login.
 * A shell also needs a home folder that it can write to. The settings that it leaves there end with the job.
 */
export function claudeReviewFolders(agentConfigDir: string, hasShell = false): { home: string, config: string, link: string, tmp: string, write: string[] } {
  const start = join(agentConfigDir, 'start')
  const home = hasShell ? join(start, 'home') : start
  const config = join(start, 'claude')
  const tmp = join(start, 'tmp')
  const names = ['projects', 'sessions', 'plugins', 'backups', 'debug', 'plans', 'todos', 'shell-snapshots']
  return { home, config, link: join(config, '.credentials.json'), tmp, write: [...names.map(name => join(config, name)), tmp] }
}
