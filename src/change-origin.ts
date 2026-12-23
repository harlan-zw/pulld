import type { GitHubRestHelper } from './github.ts'
import type { JsonObject } from './types.ts'
import { githubObject } from './github-auth.ts'
import { findLabelPerson } from './label-person.ts'
import { isKnownInsideAuthor } from './outside-authors.ts'
import { REVIEW_TRIGGER_LABEL } from './repo-policy.ts'

/**
 * Where a change comes from, for the daemon. It spends the plan login of its owner only on changes from inside.
 * The daemon has no access to GitHub, so the Action or the relay says it. `null` means that nobody could find out.
 */
export interface ChangeOrigin extends JsonObject {
  /** True when only people and apps that can push to the repository wrote this, and one of them asked for the job. */
  changeFromInside: boolean | null
  /** Everybody behind the job: who wrote the change, and who asked. The owner of the daemon can take an account off. */
  changeAuthors: string[] | null
  /**
   * The commit that a person with write access labeled for a review. A later commit needs the label again.
   * The GitHub App leaves this out, because it does not read that label yet.
   */
  labeledCommit?: string | null
}

function loginOf(item: unknown): string | undefined {
  const login = githubObject(githubObject(item)?.user)?.login
  return typeof login === 'string' && login.trim() ? login.trim() : undefined
}

/** True when both are the same repository. A name can move to another repository, so the number wins. */
function isSameRepository(head: unknown, base: { fullName: string, id?: unknown }): boolean {
  const repository = githubObject(head)
  if (!repository)
    return false
  if (typeof repository.id === 'number' && typeof base.id === 'number')
    return repository.id === base.id
  return typeof repository.full_name === 'string' && repository.full_name.toLowerCase() === base.fullName.toLowerCase()
}

/**
 * GitHub's own event names the head at the moment of the label, so a label from before a push never counts.
 * The API then says who set it. The date of a commit proves nothing, because its author chooses it.
 */
async function readLabeledCommit({ event, repoPath, prNumber, headSha, github }: Pick<ChangeQuestion, 'event' | 'repoPath' | 'prNumber' | 'headSha' | 'github'>): Promise<string | null> {
  const labeled = githubObject(event.pull_request)
  const label = githubObject(event.label)?.name
  if (event.action !== 'labeled' || label !== REVIEW_TRIGGER_LABEL || prNumber === undefined || labeled?.number !== prNumber || githubObject(labeled.head)?.sha !== headSha || !github)
    return null
  const person = await findLabelPerson({ github, repoPath, number: prNumber, label })
  return person._tag === 'Ok' && person.value !== undefined && person.value === githubObject(event.sender)?.login ? headSha : null
}

export interface ChangeQuestion {
  event: JsonObject
  repository: string
  owner: string
  repoPath: string
  prNumber: number | undefined
  headSha: string
  /** Leave out when no token is available. */
  github: Pick<GitHubRestHelper, 'request' | 'paginate'> | undefined
}

export async function readChangeOrigin(question: ChangeQuestion): Promise<ChangeOrigin> {
  const { event, repository, owner, repoPath, prNumber, github } = question
  const labeledCommit = await readLabeledCommit(question)
  const isInside = (item: Record<string, unknown>) => isKnownInsideAuthor(item, { owner, repoPath, github })
  const base = { fullName: repository, id: githubObject(event.repository)?.id }
  const comment = githubObject(event.comment)
  const run = githubObject(event.workflow_run)

  let fromInside: boolean
  let author: string | undefined
  if (prNumber !== undefined) {
    // The event names the head only in some cases, and a deleted fork has none.
    let pullRequest = githubObject(event.pull_request)
    if (!githubObject(githubObject(pullRequest?.head)?.repo)) {
      const read = await github?.request('read', `${repoPath}/pulls/${prNumber}`)
      if (read?._tag !== 'Ok')
        return { changeFromInside: null, changeAuthors: null, labeledCommit }
      pullRequest = githubObject(read.value.data)
    }
    fromInside = isSameRepository(githubObject(pullRequest?.head)?.repo, base)
    author = loginOf(pullRequest)
  }
  else if (run) {
    fromInside = isSameRepository(run.head_repository, base)
    author = loginOf({ user: run.actor })
    if (author === undefined)
      return { changeFromInside: fromInside ? null : false, changeAuthors: null, labeledCommit }
  }
  else {
    const issue = githubObject(event.issue)
    // Work on an issue counts for the person who asks for it, so a maintainer can ask for the issue of a visitor.
    const asked = comment !== null || event.action === 'labeled'
    fromInside = issue === null || asked || await isInside(issue)
    author = loginOf(issue)
  }

  const asker = comment ?? (event.action === 'labeled' ? { user: event.sender } : null)
  if (asker && fromInside)
    fromInside = await isInside(asker)
  return { changeFromInside: fromInside, changeAuthors: [...new Set([author, loginOf(asker)].filter(login => login !== undefined))], labeledCommit }
}
