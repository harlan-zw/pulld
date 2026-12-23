import type { GitHubRestHelper } from './github.ts'
import type { JobTrigger } from './protocol.ts'
import type { JsonObject } from './types.ts'
import { githubObject } from './github-auth.ts'
import { findLabelPerson } from './label-person.ts'
import { isInsideAuthor } from './outside-authors.ts'
import { REVIEW_TRIGGER_LABEL } from './repo-policy.ts'

/**
 * Where a change comes from, for the daemon. It spends the plan login of its owner only on changes from inside.
 * The daemon has no access to GitHub, so the Action or the relay says it. `null` means that nobody could find out.
 */
export interface ChangeOrigin extends JsonObject {
  /** True when only people and apps with a branch in the repository wrote this, and somebody who belongs to it asked for the job. */
  changeFromInside: boolean | null
  /** Everybody behind the job: who wrote the change, who asked, and who started it. The owner of the daemon can take an account off. */
  changeAuthors: string[] | null
  /**
   * The commit that a person with write access labeled for a review. A later commit needs the label again.
   * The GitHub App leaves this out, because it does not read that label yet.
   */
  labeledCommit?: string | null
}

export interface ChangeQuestion {
  eventName: string | undefined
  event: JsonObject
  repository: string
  owner: string
  repoPath: string
  prNumber: number | undefined
  headSha: string
  /** Leave out when no token is available. */
  github: Pick<GitHubRestHelper, 'request' | 'paginate'> | undefined
}

/** The owner's own runs. Only people and apps that can push to the repository start them. */
const OWN_EVENTS = new Set(['schedule', 'push', 'workflow_dispatch', 'repository_dispatch', 'release', 'merge_group'])
/** For these events, the branch says enough about who started a run. */
const BRANCH_EVENTS = new Set([...OWN_EVENTS, 'pull_request', 'pull_request_target'])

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
 * For a job without an event of GitHub. A person at a terminal asks for the owner's own work.
 * In a workflow, a job for a pull request or an issue can hold the words of anybody, and nobody can tell.
 */
export function readOriginWithoutEvent({ prNumber, issueNumber, trigger, atTerminal }: {
  prNumber: number | undefined
  issueNumber: number | undefined
  trigger: JobTrigger | undefined
  atTerminal: boolean
}): ChangeOrigin {
  return atTerminal || (prNumber === undefined && issueNumber === undefined && trigger !== 'ci_failure')
    ? { changeFromInside: true, changeAuthors: [] }
    : { changeFromInside: null, changeAuthors: null }
}

/**
 * GitHub's own event names the head at the moment of the label, so a label from before a push never counts.
 * The API then says who set it. The date of a commit proves nothing, because its author chooses it.
 */
async function readLabeledCommit({ event, repoPath, prNumber, headSha, github }: ChangeQuestion): Promise<string | null> {
  const labeled = githubObject(event.pull_request)
  const label = githubObject(event.label)?.name
  if (event.action !== 'labeled' || label !== REVIEW_TRIGGER_LABEL || prNumber === undefined || labeled?.number !== prNumber || githubObject(labeled.head)?.sha !== headSha || !github)
    return null
  const person = await findLabelPerson({ github, repoPath, number: prNumber, label })
  return person._tag === 'Ok' && person.value !== undefined && person.value === githubObject(event.sender)?.login ? headSha : null
}

export async function readChangeOrigin(question: ChangeQuestion): Promise<ChangeOrigin> {
  const { eventName, event, repository, owner, repoPath, prNumber, github } = question
  const base = { fullName: repository, id: githubObject(event.repository)?.id }
  const [comment, review, issue, run] = [event.comment, event.review, event.issue, event.workflow_run].map(githubObject)
  const authors = new Set<string>()
  const addAuthor = (user: unknown): void => {
    const login = githubObject(user)?.login
    if (typeof login === 'string' && login.trim())
      authors.add(login.trim())
  }
  const belongs = async (item: Record<string, unknown>): Promise<boolean | null> => {
    const inside = await isInsideAuthor(item, { owner, repoPath, github })
    return inside._tag === 'Ok' ? inside.value : null
  }
  const readPullRequest = async (number: unknown): Promise<Record<string, unknown> | null> => {
    const read = await github?.request('read', `${repoPath}/pulls/${number}`)
    return read?._tag === 'Ok' ? githubObject(read.value.data) : null
  }
  // One "no" is enough. Without one, one open question leaves the answer open.
  const answers: (boolean | null)[] = []

  if (prNumber !== undefined) {
    // The event names the head only in some cases, and a deleted fork has none.
    const known = githubObject(event.pull_request)
    const pullRequest = known?.number === prNumber && githubObject(githubObject(known.head)?.repo) ? known : await readPullRequest(prNumber)
    addAuthor(pullRequest?.user)
    answers.push(pullRequest && isSameRepository(githubObject(pullRequest.head)?.repo, base))
  }
  else if (run) {
    answers.push(isSameRepository(run.head_repository, base))
    const number = githubObject((Array.isArray(run.pull_requests) ? run.pull_requests : [])[0])?.number
    // GitHub names no pull request after it is closed, and then nobody knows its author.
    if (number !== undefined || String(run.event).startsWith('pull_request')) {
      const pullRequest = number === undefined ? null : await readPullRequest(number)
      addAuthor(pullRequest?.user)
      answers.push(pullRequest ? true : null)
    }
    // A comment of a visitor can start a run too, and then its log holds the words of that visitor.
    if (!BRANCH_EVENTS.has(String(run.event)))
      answers.push(run.actor ? await belongs({ user: run.actor }) : null)
  }
  else if (issue) {
    // A label is an order, so a maintainer can ask for work on the issue of a visitor. A comment gets its own answer below.
    const asked = comment !== null || (event.action === 'labeled' && await belongs({ user: event.sender }))
    const written = asked === true || await belongs(issue)
    answers.push(written || asked === null ? written || null : false)
  }
  else {
    answers.push(OWN_EVENTS.has(eventName ?? ''))
  }

  // An edited comment can be our own, with a box that a person ticks.
  const words = comment ?? review
  if (words)
    answers.push(await belongs(event.action === 'edited' ? { user: event.sender } : words))

  for (const user of [issue?.user, words?.user, event.sender, run?.actor, run?.triggering_actor])
    addAuthor(user)
  const changeFromInside = answers.includes(false) ? false : answers.includes(null) ? null : true
  return { changeFromInside, changeAuthors: authors.size > 0 || changeFromInside === true ? [...authors] : null, labeledCommit: await readLabeledCommit(question) }
}
