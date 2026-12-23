import type { GitHubRestHelper } from './github.ts'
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
  /** True when the account of this Action wrote the comment. */
  isOwnComment: (comment: Record<string, unknown>) => boolean
  /** Leave out when no token is available. */
  github: Pick<GitHubRestHelper, 'request' | 'paginate'> | undefined
}

/** The owner's own runs. Only people and apps with write access to the repository start them. */
const OWN_EVENTS = new Set(['schedule', 'push', 'create', 'delete', 'workflow_dispatch', 'repository_dispatch', 'release', 'deployment', 'deployment_status', 'merge_group'])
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

/** True in GitHub Actions and in any other CI. A step can empty one of these, so each of them counts. */
export function runsInCi(env: NodeJS.ProcessEnv): boolean {
  return [env.CI, env.GITHUB_ACTIONS, env.GITHUB_RUN_ID].some(value => !['', '0', 'false'].includes(value?.trim().toLowerCase() ?? ''))
}

/**
 * For a job without an event of GitHub. A person at a terminal asks for the owner's own work.
 * In CI, the words of anybody can be in the job, except in a run of the owner that names no pull request and no issue.
 */
export function readOriginWithoutEvent({ prNumber, issueNumber, eventName, atTerminal }: {
  prNumber: number | undefined
  issueNumber: number | undefined
  eventName: string | undefined
  atTerminal: boolean
}): ChangeOrigin {
  return atTerminal || (prNumber === undefined && issueNumber === undefined && OWN_EVENTS.has(eventName ?? ''))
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
  const { eventName, event, repository, owner, repoPath, prNumber, isOwnComment, github } = question
  const base = { fullName: repository, id: githubObject(event.repository)?.id }
  const [comment, review, issue, run] = [event.comment, event.review, event.issue, event.workflow_run].map(githubObject)
  const suite = githubObject(event.check_suite ?? githubObject(event.check_run)?.check_suite)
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
  const readGitHub = async (path: string): Promise<unknown> => {
    const read = await github?.request('read', `${repoPath}${path}`)
    return read?._tag === 'Ok' ? read.value.data : null
  }
  const readPullRequest = async (number: unknown) => githubObject(await readGitHub(`/pulls/${number}`))
  // GitHub also names pull requests from our branch to a fork. Their numbers belong to that fork.
  const findOurs = (items: unknown) => (Array.isArray(items) ? items : []).map(githubObject).find((item) => {
    const target = githubObject(item?.base)?.repo
    return !target || isSameRepository(target, base)
  })
  const isFromOurBranch = (pullRequest: Record<string, unknown>) => isSameRepository(githubObject(pullRequest.head)?.repo, base)
  // One "no" is enough. Without one, one open question leaves the answer open.
  const answers: (boolean | null)[] = []

  if (prNumber !== undefined) {
    // The event names the head only in some cases, and a deleted fork has none.
    const known = githubObject(event.pull_request)
    const pullRequest = known?.number === prNumber && githubObject(githubObject(known.head)?.repo) ? known : await readPullRequest(prNumber)
    addAuthor(pullRequest?.user)
    answers.push(pullRequest ? isFromOurBranch(pullRequest) : null)
  }
  else if (run) {
    answers.push(isSameRepository(run.head_repository, base))
    const number = findOurs(run.pull_requests)?.number
    if (number !== undefined || String(run.event).startsWith('pull_request')) {
      // The event names no pull request after it is closed, but GitHub still knows the one of the commit.
      const pullRequest = number === undefined ? findOurs(await readGitHub(`/commits/${run.head_sha}/pulls`)) : await readPullRequest(number)
      addAuthor(pullRequest?.user)
      answers.push(pullRequest ? isFromOurBranch(pullRequest) : null)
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
  else if (suite) {
    // GitHub names no branch for a commit of a fork.
    answers.push(typeof suite.head_branch === 'string')
  }
  else {
    answers.push(OWN_EVENTS.has(eventName ?? ''))
  }

  const words = comment ?? review
  // A person ticks a box in our own comment. In any other comment, the words of its author are still there.
  if (words && !(event.action === 'edited' && isOwnComment(words)))
    answers.push(await belongs(words))
  if (words && event.action === 'edited')
    answers.push(await belongs({ user: event.sender }))

  for (const user of [issue?.user, words?.user, event.sender, run?.actor, run?.triggering_actor])
    addAuthor(user)
  const changeFromInside = answers.includes(false) ? false : answers.includes(null) ? null : true
  return { changeFromInside, changeAuthors: authors.size > 0 || changeFromInside === true ? [...authors] : null, labeledCommit: await readLabeledCommit(question) }
}
