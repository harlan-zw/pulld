import type { ReadCommand } from './local-origin.ts'
import type { DaemonProfile } from './profile.ts'
import type { ReviewedChange, ReviewMachine, TrustedPerson } from './trust.ts'
import process from 'node:process'
import { githubId, githubObject } from './github-auth.ts'
import { findUnknownCommit } from './local-origin.ts'

function repositoryName(value: unknown): string | undefined {
  const name = githubObject(value)?.full_name
  return typeof name === 'string' && name ? name.toLowerCase() : undefined
}

export async function readLocalChange(read: ReadCommand, headSpec: string): Promise<ReviewedChange> {
  const unknownCommit = await findUnknownCommit(read, headSpec)
  return { _tag: 'LocalChange', ...(unknownCommit ? { unknownCommit } : {}) }
}

/** Reads a pull request from the GitHub API. A missing head repository means a fork. */
export function readPullRequestChange(pullRequest: Record<string, unknown> | null): ReviewedChange {
  const baseRepo = githubObject(githubObject(pullRequest?.base)?.repo)
  const headName = repositoryName(githubObject(pullRequest?.head)?.repo)
  const user = githubObject(pullRequest?.user)
  return {
    _tag: 'PullRequest',
    fork: headName === undefined || headName !== repositoryName(baseRepo),
    publicRepo: baseRepo?.private !== true,
    ...(githubId(user?.id) && typeof user.login === 'string'
      ? { author: { id: user.id, login: user.login, bot: user.type === 'Bot' } }
      : {}),
  }
}

/** Reads the numeric id from GitHub's answer about one account. */
export function readAccountId(answer: string | undefined): number | undefined {
  try {
    const id = githubObject(JSON.parse(answer ?? ''))?.id
    return githubId(id) ? id : undefined
  }
  catch {
    // Without a readable answer nobody counts as the author, so the change is not trusted.
    return undefined
  }
}

/** Finds out who runs the review. `mine` comes from their own profile, and GitHub turns each name into an id. */
export async function readTrustedPerson(
  findAccountId: (path: string) => Promise<number | undefined>,
  profile: DaemonProfile,
  profilePath: string,
  change: ReviewedChange,
): Promise<TrustedPerson> {
  const settings = {
    mineOnPublicRepos: profile.mineOnPublicRepos === true,
    allowKeyFor: profile.allowKeyFor ?? [],
    profilePath,
  }
  // No account can make a fork or a local change yours, so do not ask GitHub.
  if (change._tag === 'LocalChange' || change.fork)
    return { ...settings, mineIds: [] }
  const id = await findAccountId('user')
  const mineIds = id !== undefined && id === change.author?.id
    ? []
    : await Promise.all((profile.mine ?? []).map(login => findAccountId(`users/${encodeURIComponent(login)}`)))
  return {
    ...settings,
    ...(id !== undefined ? { id } : {}),
    mineIds: mineIds.filter(mineId => mineId !== undefined),
  }
}

export function readReviewMachine(env: NodeJS.ProcessEnv, sandbox: ReviewMachine['sandbox'], platform: NodeJS.Platform, unattended = false): ReviewMachine {
  const ci = env.CI?.trim().toLowerCase() ?? ''
  return {
    sandbox,
    ci: !['', '0', 'false'].includes(ci) || env.GITHUB_ACTIONS === 'true',
    root: process.getuid?.() === 0,
    unattended,
    mac: platform === 'darwin',
  }
}
