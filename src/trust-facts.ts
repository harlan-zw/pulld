import type { DaemonProfile } from './profile.ts'
import type { ReviewedChange, ReviewMachine, TrustedPerson } from './trust.ts'
import process from 'node:process'
import { githubId, githubObject } from './github-auth.ts'

function repositoryName(value: unknown): string | undefined {
  const name = githubObject(value)?.full_name
  return typeof name === 'string' && name ? name.toLowerCase() : undefined
}

/** Runs a read-only command. Returns its output, or undefined when it fails. */
export type ReadCommand = (command: 'git' | 'gh', args: string[]) => Promise<string | undefined>

/** Finds the local branch that holds a commit. Any doubt returns no branch, which means "not yours". */
async function findLocalBranch(read: ReadCommand, headSpec: string): Promise<string | undefined> {
  const ref = await read('git', ['rev-parse', '--symbolic-full-name', headSpec])
  if (ref)
    return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : undefined
  // A plain commit has no name. It counts only as part of the branch that is checked out.
  if (ref === undefined || await read('git', ['merge-base', '--is-ancestor', headSpec, 'HEAD']) === undefined)
    return undefined
  const current = await read('git', ['symbolic-ref', '--quiet', 'HEAD'])
  return current?.startsWith('refs/heads/') ? current.slice('refs/heads/'.length) : undefined
}

export async function readLocalChange(read: ReadCommand, headSpec: string): Promise<ReviewedChange> {
  const branch = await findLocalBranch(read, headSpec)
  if (!branch)
    return { _tag: 'LocalChange', fetchedFromPullRequest: false }
  const remote = await read('git', ['config', '--get', `branch.${branch}.remote`])
  const mergeRef = await read('git', ['config', '--get', `branch.${branch}.merge`])
  // `git fetch origin pull/12/head:name` leaves no branch settings. Only this log remembers it.
  // Other log lines quote commit messages, so read only the ones where Git itself names a source.
  const log = await read('git', ['reflog', 'show', '--format=%gs', `refs/heads/${branch}`]) ?? ''
  return {
    _tag: 'LocalChange',
    branch,
    ...(remote ? { remote } : {}),
    ...(mergeRef ? { mergeRef } : {}),
    fetchedFromPullRequest: /^(?:fetch|pull|merge|branch: Created from|reset: moving to) .*(?:\bpull\/\d+\/(?:head|merge)\b|\bFETCH_HEAD\b)/m.test(log),
  }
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

/** Finds out who runs the review. `mine` comes from their own profile, and GitHub turns each name into an id. */
export async function readTrustedPerson(
  readAccountId: (path: string) => Promise<number | undefined>,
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
  const id = await readAccountId('user')
  const mineIds = id !== undefined && id === change.author?.id
    ? []
    : await Promise.all((profile.mine ?? []).map(login => readAccountId(`users/${encodeURIComponent(login)}`)))
  return {
    ...settings,
    ...(id !== undefined ? { id } : {}),
    mineIds: mineIds.filter(mineId => mineId !== undefined),
  }
}

export function readReviewMachine(env: NodeJS.ProcessEnv, sandbox: ReviewMachine['sandbox']): ReviewMachine {
  const ci = env.CI?.trim().toLowerCase() ?? ''
  return {
    sandbox,
    ci: !['', '0', 'false'].includes(ci) || env.GITHUB_ACTIONS === 'true',
    root: process.getuid?.() === 0,
  }
}
