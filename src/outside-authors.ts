import type { GitHubRestHelper } from './github.ts'
import type { Result } from './types.ts'
import { githubObject } from './github-auth.ts'
import { isTrustedMaintainerAuthor } from './publisher/types.ts'
import { ok } from './types.ts'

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

/** True when this account can push to the repository. An error means that GitHub did not answer, so nobody knows. */
export async function canPush(login: string, repository: { repoPath: string, github: Pick<GitHubRestHelper, 'request'> }): Promise<Result<boolean>> {
  const read = await repository.github.request('read', `${repository.repoPath}/collaborators/${encodeURIComponent(login)}/permission`)
  if (read._tag === 'Err')
    return read.error.status === 404 ? ok(false) : read
  return ok(['admin', 'maintain', 'write'].includes(String(githubObject(read.value.data)?.permission)))
}

/**
 * An App says what its owner lets it say. So its text counts like the text of its owner, and GitHub names that owner.
 * This keeps out Apps of companies that copy text by strangers, such as release notes, also when they can push.
 */
async function belongsToInsider(app: string, repository: { owner: string, repoPath: string, github: Pick<GitHubRestHelper, 'request'> }): Promise<Result<boolean>> {
  const read = await repository.github.request('read', `/apps/${encodeURIComponent(app)}`)
  // GitHub shows a private App only to its owner.
  if (read._tag === 'Err')
    return read.error.status === 404 ? ok(false) : read
  const owner = githubObject(githubObject(read.value.data)?.owner)
  if (typeof owner?.login !== 'string')
    return ok(false)
  if (owner.login.toLowerCase() === repository.owner.toLowerCase())
    return ok(true)
  return owner.type === 'User' ? canPush(owner.login, repository) : ok(false)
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
}): Promise<Result<boolean>> {
  const user = githubObject(item.user)
  const login = typeof user?.login === 'string' ? user.login.trim() : ''
  const app = /^([\w-]+)\[bot\]$/.exec(login)?.[1]
  if (user?.type === 'Bot' && app && repository.github)
    return belongsToInsider(app, { ...repository, github: repository.github })
  if (!login || user?.type === 'Bot' || login.endsWith('[bot]'))
    return ok(false)
  if (login.toLowerCase() === repository.owner.toLowerCase() || isTrustedMaintainerAuthor(item))
    return ok(true)
  // Some tokens cannot see a private membership. The permission itself still counts.
  return repository.github ? canPush(login, { repoPath: repository.repoPath, github: repository.github }) : ok(false)
}

/** For text that stays out when GitHub does not answer. */
export async function isKnownInsideAuthor(...args: Parameters<typeof isInsideAuthor>): Promise<boolean> {
  const inside = await isInsideAuthor(...args)
  return inside._tag === 'Ok' && inside.value
}
