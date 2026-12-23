import type { ReviewResult, StoredProblem } from '../core/result.ts'
import type { Result, TaskFailure } from '../types.ts'
import type { TrustedStateAuthorOptions } from './types.ts'
import { readProblemMarker } from '../core/result.ts'
import { githubObject } from '../github-auth.ts'
import { isBlockingFinding } from '../presets/scoring.ts'
import { extractFindingFingerprints, isFixedThread, readVisibleFindingStatus } from '../review-format.ts'
import { isReviewAuthor } from './types.ts'

const PR_REVIEW_THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          id
          isResolved
          comments(first: 1) {
            nodes {
              databaseId
              body
              path
              line
              author {
                __typename
                login
              }
            }
          }
        }
      }
    }
  }
}`

/** Out of sight in a thread that we closed. Without it, an open thread can also mean that GitHub refused to close it. */
export const THREAD_CLOSED_MARKER = '<!-- pulld:thread-closed -->'

export interface OwnThread {
  id: string
  comment: { id: unknown, body: string }
  problem: StoredProblem
}

/** Reads the review threads. An error returns nothing, because the token may not read them and that must not stop a review. */
export async function readReviewThreads(
  graphql: (query: string, variables: Record<string, unknown>) => Promise<Result<Record<string, unknown> | null, TaskFailure>>,
  pull: { owner: string, name: string, number: number },
): Promise<unknown[] | undefined> {
  const read = await graphql(PR_REVIEW_THREADS_QUERY, { ...pull })
  if (read._tag === 'Err')
    return
  const threads = githubObject(githubObject(githubObject(read.value?.repository)?.pullRequest)?.reviewThreads)
  return Array.isArray(threads?.nodes) ? threads.nodes : []
}

/** A thread that we opened and that is still open, with the problem in it. */
export function readOwnOpenThread(node: unknown, trustOptions: TrustedStateAuthorOptions): OwnThread | undefined {
  const thread = githubObject(node)
  const comments = githubObject(thread?.comments)
  const comment = Array.isArray(comments?.nodes) ? githubObject(comments.nodes[0]) : null
  if (!thread || thread.isResolved === true || typeof thread.id !== 'string' || !thread.id.trim() || typeof comment?.body !== 'string')
    return
  const { body } = comment
  const login = readAuthorLogin(githubObject(comment.author))
  const id = extractFindingFingerprints(body)[0]
  if (!login || !id || !isReviewAuthor({ user: { login } }, trustOptions))
    return
  return {
    id: thread.id,
    comment: { id: comment.databaseId, body },
    problem: {
      // Older threads show the problem only in words.
      ...(readProblemMarker(body) ?? { ...readVisibleFindingStatus(body), state: isFixedThread(body) ? 'fixed' : 'open' }),
      id,
      ...(typeof comment.path === 'string' ? { path: comment.path.trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/, '') } : {}),
      ...(typeof comment.line === 'number' ? { line: comment.line } : {}),
    },
  }
}

/** GraphQL leaves `[bot]` out of the login of an app. */
function readAuthorLogin(author: Record<string, unknown> | null): string | undefined {
  const login = typeof author?.login === 'string' ? author.login.trim() : ''
  if (!login)
    return
  return author?.__typename === 'Bot' && !login.toLowerCase().endsWith('[bot]') ? `${login}[bot]` : login
}

/**
 * What we know about earlier problems, from our comment and from our open threads.
 *
 * A person can delete the comment, and an older release overwrites its hidden result. The threads survive both.
 * They also know where a line is now. `lostBlockers` counts what neither of them holds.
 */
export function recallProblems(input: {
  review: ReviewResult | undefined
  threads: readonly unknown[] | undefined
  trustOptions: TrustedStateAuthorOptions
  dismissed?: ReadonlySet<string> | undefined
  diffText?: string | undefined
}): { problems: StoredProblem[], lostBlockers: number } {
  const renamed = new Map([...(input.diffText ?? '').matchAll(/^rename from (.+)\nrename to (.+)$/gm)].map(([, from, to]) => [from!, to!]))
  const problems = new Map((input.review?.problems ?? []).map(problem => [problem.id, problem]))
  let found = 0
  for (const node of input.threads ?? []) {
    const thread = readOwnOpenThread(node, input.trustOptions)
    if (!thread)
      continue
    const { problem } = thread
    // We closed it, and a person opened it again. They do not believe that it is fixed.
    const reopened = thread.comment.body.includes(THREAD_CLOSED_MARKER)
    const known = problems.get(problem.id)
    if (known) {
      problems.set(problem.id, {
        ...known,
        ...(problem.line !== undefined ? { path: problem.path!, line: problem.line } : {}),
        ...(reopened && known.state === 'fixed' ? { state: 'not checked' as const } : {}),
      })
    }
    else if (problem.state !== 'fixed') {
      problems.set(problem.id, problem)
      found += isBlockingFinding(problem) ? 1 : 0
    }
  }
  return {
    problems: [...problems.values()]
      .filter(problem => !input.dismissed?.has(problem.id))
      .map(problem => problem.path !== undefined && renamed.has(problem.path) ? { ...problem, path: renamed.get(problem.path)! } : problem),
    lostBlockers: Math.max(0, (input.review?.lostBlockers ?? 0) - found),
  }
}
