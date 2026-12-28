import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

/** The folder for our own files that nobody needs to keep. The XDG rules say to ignore a path that is not absolute. */
export function cacheFolder(env: NodeJS.ProcessEnv): string {
  const cache = env.XDG_CACHE_HOME?.trim()
  return join(cache && isAbsolute(cache) ? cache : join(env.HOME?.trim() || homedir(), '.cache'), 'pulldemon')
}
