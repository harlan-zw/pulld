import type { OnboardExecFn } from './onboard.ts'
import type { Result, TaskFailure } from './types.ts'
import { githubObject } from './github-auth.ts'
import { formatOverviewMarker } from './review-format.ts'
import { err, ok } from './types.ts'

/** One comment can hold 65,536 characters, so only a few bodies fit in one answer. */
const BODIES_PER_CALL = 5

const PULL_REQUEST_QUERY = `query($owner: String!, $name: String!, $number: Int!, $before: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id
      state
      headRefOid
      baseRefName
      comments(last: 100, before: $before) {
        nodes { id viewerDidAuthor isMinimized }
        pageInfo { hasPreviousPage startCursor }
      }
    }
  }
}`

const BODIES_QUERY = `query($ids: [ID!]!) {
  nodes(ids: $ids) { ... on IssueComment { id body } }
}`

const CREATE_MUTATION = `mutation($id: ID!, $body: String!) {
  addComment(input: { subjectId: $id, body: $body }) { commentEdge { node { url } } }
}`

const UPDATE_MUTATION = `mutation($id: ID!, $body: String!) {
  updateIssueComment(input: { id: $id, body: $body }) { issueComment { url } }
}`

/**
 * Marks the comment of this command. The Action finds its own comment by the overview marker, and it can
 * run with the same account. Two marks keep each from editing, or reading, the comment of the other.
 */
function formatCliReviewMarker(prNumber: number): string {
  return `<!-- pulld:cli-review:pr-${prNumber} -->`
}

export interface ReviewComment {
  /** Runs `gh`. The comment comes from the account that GitHub CLI is signed in to. */
  exec: OnboardExecFn
  cwd: string
  repository: string
  hostname?: string
  prNumber: number
  /** The commit that the review read. */
  headSha: string
  /** The branch that the review compared with. */
  baseRef: string
  /** The new text. It can depend on the comment that is there now, because another run may have changed it. */
  body: string | ((current: string | undefined) => string)
}

type PullRequestRead = Omit<ReviewComment, 'headSha' | 'baseRef' | 'body'>

export interface PublishedReviewComment {
  url: string
  action: 'created' | 'updated'
}

function nodeList(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(githubObject).filter(node => node !== null) : []
}

function askGitHub({ exec, cwd, hostname }: PullRequestRead) {
  return async (query: string, variables: Record<string, unknown>): Promise<Result<Record<string, unknown>, TaskFailure>> => {
    const args = ['api', 'graphql', '--input', '-', ...(hostname ? ['--hostname', hostname] : [])]
    return Promise.resolve()
      .then(() => exec('gh', args, { cwd, input: JSON.stringify({ query, variables }) }))
      .then((answer): Result<Record<string, unknown>, TaskFailure> => {
        if (answer.exitCode !== 0)
          return err({ _tag: 'Transient', message: `GitHub refused the request: ${(answer.stderr || answer.stdout).trim().replace(/^gh: /, '') || `exit code ${answer.exitCode}`}` })
        const data = githubObject(githubObject(JSON.parse(answer.stdout))?.data)
        return data ? ok(data) : err({ _tag: 'Transient', message: 'GitHub sent an answer without data.' })
      })
      .catch((error: unknown) => err<TaskFailure>({
        _tag: 'Transient',
        message: `Could not reach GitHub: ${error instanceof Error ? error.message : String(error)}`,
      }))
  }
}

interface FoundComment {
  pullRequest: Record<string, unknown>
  comment?: { id: string, body: string }
}

/**
 * Finds the review comment that this account wrote. Reading and writing both use this search, so they mean the same comment.
 * Newest first. A hidden comment stays hidden after an edit, so it does not count.
 */
async function findReviewComment(input: PullRequestRead, check: (pullRequest: Record<string, unknown>) => TaskFailure | undefined): Promise<Result<FoundComment, TaskFailure>> {
  const { repository, prNumber } = input
  const [owner, name] = repository.split('/')
  const graphql = askGitHub(input)
  const marker = formatCliReviewMarker(prNumber)
  let before: string | null = null
  while (true) {
    const answer = await graphql(PULL_REQUEST_QUERY, { owner, name, number: prNumber, before })
    if (answer._tag === 'Err')
      return answer
    const pullRequest = githubObject(githubObject(answer.value.repository)?.pullRequest)
    if (typeof pullRequest?.id !== 'string')
      return err({ _tag: 'Permanent', message: `GitHub did not find pull request #${prNumber}.` })
    const refusal = check(pullRequest)
    if (refusal)
      return err(refusal)

    const comments = githubObject(pullRequest.comments)
    const mine = nodeList(comments?.nodes)
      .filter(comment => comment.viewerDidAuthor === true && comment.isMinimized !== true)
      .map(comment => comment.id)
      .reverse()
    for (let index = 0; index < mine.length; index += BODIES_PER_CALL) {
      const ids = mine.slice(index, index + BODIES_PER_CALL)
      const bodies = await graphql(BODIES_QUERY, { ids })
      if (bodies._tag === 'Err')
        return bodies
      const ours = new Map(nodeList(bodies.value.nodes)
        .flatMap(comment => typeof comment.id === 'string' && typeof comment.body === 'string' && comment.body.trimStart().startsWith(marker) ? [[comment.id, comment.body] as const] : []))
      const id = ids.find((candidate): candidate is string => typeof candidate === 'string' && ours.has(candidate))
      if (id !== undefined)
        return ok({ pullRequest, comment: { id, body: ours.get(id)! } })
    }
    const page = githubObject(comments?.pageInfo)
    if (page?.hasPreviousPage !== true || typeof page.startCursor !== 'string')
      return ok({ pullRequest })
    before = page.startCursor
  }
}

/** Reads the comment that this account wrote earlier, with the problems it holds. It changes nothing. */
export async function readReviewComment(input: PullRequestRead): Promise<Result<string | undefined, TaskFailure>> {
  const found = await findReviewComment(input, () => undefined)
  return found._tag === 'Ok' ? ok(found.value.comment?.body) : found
}

/**
 * Keeps one review comment on a pull request. Edits the comment that this account wrote earlier, or creates it.
 *
 * It changes only a comment that starts with its own mark and that GitHub says this account wrote.
 * It posts nothing when the pull request is closed, has a newer commit or targets another branch.
 * A failed call is safe to repeat.
 * It writes no inline comment, closes no thread, and never says that an earlier problem is gone.
 */
export async function publishReviewComment(input: ReviewComment): Promise<Result<PublishedReviewComment, TaskFailure>> {
  const { prNumber, headSha, baseRef } = input
  const again = `run npx pulldemon review --pr ${prNumber} --post`
  const found = await findReviewComment(input, (pullRequest) => {
    if (pullRequest.state !== 'OPEN')
      return { _tag: 'Permanent', message: `Pull request #${prNumber} is no longer open.` }
    if (String(pullRequest.headRefOid).toLowerCase() !== headSha.toLowerCase())
      return { _tag: 'Permanent', message: `Pull request #${prNumber} has a newer commit, ${String(pullRequest.headRefOid).slice(0, 7)}. This review read ${headSha.slice(0, 7)}. To review the new commit, ${again}` }
    if (pullRequest.baseRefName !== baseRef)
      return { _tag: 'Permanent', message: `Pull request #${prNumber} now targets ${String(pullRequest.baseRefName)}. This review compared it with ${baseRef}. To review it again, ${again}` }
  })
  if (found._tag === 'Err')
    return found
  const { pullRequest, comment: current } = found.value

  const overviewMarker = formatOverviewMarker(prNumber)
  const review = (typeof input.body === 'string' ? input.body : input.body(current?.body)).trimStart()
  const body = `${formatCliReviewMarker(prNumber)}\n${(review.startsWith(overviewMarker) ? review.slice(overviewMarker.length) : review).trimStart()}`
  const graphql = askGitHub(input)
  const written = current === undefined
    ? await graphql(CREATE_MUTATION, { id: pullRequest.id, body })
    : await graphql(UPDATE_MUTATION, { id: current.id, body })
  if (written._tag === 'Err')
    return written
  const comment = current === undefined
    ? githubObject(githubObject(githubObject(written.value.addComment)?.commentEdge)?.node)
    : githubObject(githubObject(written.value.updateIssueComment)?.issueComment)
  return typeof comment?.url === 'string'
    ? ok({ url: comment.url, action: current === undefined ? 'created' : 'updated' })
    : err({ _tag: 'Transient', message: 'GitHub did not confirm the comment.' })
}
