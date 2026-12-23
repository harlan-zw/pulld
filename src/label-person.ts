import type { GitHubRestHelper } from './github.ts'
import type { Result } from './types.ts'
import { githubObject } from './github-auth.ts'
import { canPush } from './outside-authors.ts'
import { ok } from './types.ts'

const MAX_PAGES = 10

/**
 * The person who set this label last, when that person can push to the repository.
 * Undefined when the label is gone, when an app or an outside person set it, or when GitHub has too many events to read.
 */
export async function findLabelPerson({ github, repoPath, number, label }: {
  github: Pick<GitHubRestHelper, 'request' | 'paginate'>
  repoPath: string
  number: number
  label: string
}): Promise<Result<string | undefined>> {
  const events = await github.paginate('read', `${repoPath}/issues/${number}/events?per_page=100`, { maxPages: MAX_PAGES })
  if (events._tag === 'Err')
    return events
  if (events.value.truncated)
    return ok(undefined)
  // GitHub lists the oldest event first.
  const last = events.value.items.map(githubObject).findLast(event =>
    (event?.event === 'labeled' || event?.event === 'unlabeled') && String(githubObject(event.label)?.name).toLowerCase() === label.toLowerCase())
  const actor = githubObject(last?.actor)
  if (last?.event !== 'labeled' || typeof actor?.login !== 'string' || actor.type !== 'User' || last.performed_via_github_app)
    return ok(undefined)
  const allowed = await canPush(actor.login, { repoPath, github })
  return allowed._tag === 'Err' ? allowed : ok(allowed.value ? actor.login : undefined)
}
