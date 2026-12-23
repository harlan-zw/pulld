import type { GitHubRestHelper } from './github.ts'
import { githubObject } from './github-auth.ts'
import { isTrustedMaintainerAuthor } from './publisher/types.ts'

/** Whose text may reach the agent besides people in the repository: nobody, these logins, or everybody. */
export type OutsideAuthors = boolean | readonly string[]

const LOGIN = /^[a-z\d][a-z\d-]{0,38}(?:\[bot\])?$/

export function parseOutsideAuthors(value: unknown): OutsideAuthors | undefined {
  if (typeof value === 'boolean')
    return value
  if (!Array.isArray(value) || value.length > 100)
    return
  const logins = value.map(login => typeof login === 'string' ? login.trim().toLowerCase() : '')
  return logins.every(login => LOGIN.test(login)) ? logins : undefined
}

export function allowsOutsideAuthor(allowed: OutsideAuthors | undefined, login: unknown): boolean {
  return allowed === true || (Array.isArray(allowed) && typeof login === 'string' && allowed.includes(login.toLowerCase()))
}

/**
 * True when GitHub says that the author of this issue or pull request belongs to the repository.
 * Pass the object that GitHub sent. Nothing that the author wrote counts.
 */
export async function isInsideAuthor(item: Record<string, unknown>, repository: {
  owner: string
  repoPath: string
  /** Leave out when no token is available. */
  github?: Pick<GitHubRestHelper, 'request'> | undefined
}): Promise<boolean> {
  const user = githubObject(item.user)
  const login = typeof user?.login === 'string' ? user.login.trim() : ''
  if (!login || user?.type === 'Bot' || /\[bot\]$/i.test(login))
    return false
  if (login.toLowerCase() === repository.owner.toLowerCase() || isTrustedMaintainerAuthor(item))
    return true
  // Some tokens cannot see a private membership. The permission itself still counts.
  const read = await repository.github?.request('read', `${repository.repoPath}/collaborators/${encodeURIComponent(login)}/permission`)
  return read?._tag === 'Ok' && ['admin', 'maintain', 'write'].includes(String(githubObject(read.value.data)?.permission))
}
