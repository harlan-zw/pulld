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

const CACHE_VARIABLE = /^(?:CLAUDE_CODE_(?:SUBAGENT_)?PROMPT_CACHE_TTL|(?:FORCE|ENABLE|DISABLE)_PROMPT_CACHING(?:_[A-Z\d]+)*)$/

/**
 * On a plan, Claude Code keeps its prompt cache for one hour, and each write then costs more than with five minutes.
 * A review ends long before that, so the short time saves about a quarter. A person who set one of these variables knows better.
 */
export function reviewCacheEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  const chosen = Object.entries(source).filter((entry): entry is [string, string] => CACHE_VARIABLE.test(entry[0]) && Boolean(entry[1]?.trim()))
  return chosen.length > 0 ? Object.fromEntries(chosen) : { FORCE_PROMPT_CACHING_5M: '1' }
}

/** Where Claude Code keeps its login on Linux. */
export function claudeLoginPath(env: NodeJS.ProcessEnv): string {
  return resolve(env.CLAUDE_CONFIG_DIR?.trim() || join(env.HOME?.trim() || homedir(), '.claude'), '.credentials.json')
}
