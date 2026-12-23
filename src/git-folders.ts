import { comparableName } from './agent-files.ts'

/**
 * Git takes any folder with the right file names for a repository, and its settings can start a program.
 * With this setting, Git opens such a folder only when a caller names it.
 */
export function withExplicitGitFolders(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const next = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined))
  return {
    ...next,
    // One variable, so nothing can drop half of it. Git before 2.31 reads only this spelling.
    GIT_CONFIG_PARAMETERS: [next.GIT_CONFIG_PARAMETERS, `'safe.bareRepository=explicit'`].filter(Boolean).join(' '),
  }
}

/**
 * True when Git would take a folder with these names for a repository.
 * `commondir` lets a folder borrow `objects` and `refs` from another one.
 */
export function isGitFolder(names: readonly string[]): boolean {
  const known = new Set(names.map(comparableName))
  return known.has('head') && ((known.has('objects') && known.has('refs')) || known.has('commondir'))
}

/** The one file that makes such a folder a repository. Without it, the other files are ordinary. */
export function isGitHeadFile(name: string): boolean {
  return comparableName(name) === 'head'
}
