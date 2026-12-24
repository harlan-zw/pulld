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
  if (!login || user?.type === 'Bot' || /\[bot\]$/i.test(login))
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

/**
 * True when GitHub says that this author is an App of the owner, or of a person who can push. Use it only to let a
 * review read the title and description of a pull request, or to let the App ask for no review. An App can copy words
 * by strangers, so for everything that starts a job, or gives it more rights, `isInsideAuthor` keeps every App outside.
 */
export async function isOwnApp(author: unknown, repository: { owner: string, repoPath: string, github?: Pick<GitHubRestHelper, 'request'> | undefined }): Promise<boolean> {
  const { owner, repoPath, github } = repository
  const user = githubObject(author)
  const app = typeof user?.login === 'string' ? /^([\w-]+)\[bot\]$/.exec(user.login)?.[1] : undefined
  if (user?.type !== 'Bot' || !app || !github)
    return false
  // GitHub shows a private App only to its owner, so that one stays outside.
  const read = await github.request('read', `/apps/${encodeURIComponent(app)}`)
  const appOwner = read._tag === 'Ok' ? githubObject(githubObject(read.value.data)?.owner) : undefined
  if (typeof appOwner?.login !== 'string')
    return false
  if (appOwner.login.toLowerCase() === owner.toLowerCase())
    return true
  // The App of a company copies text by strangers, such as release notes, also when it can push.
  if (appOwner.type !== 'User')
    return false
  const pushes = await canPush(appOwner.login, { repoPath, github })
  return pushes._tag === 'Ok' && pushes.value
}
