import type { ReviewResult, StoredProblem } from '../core/result.ts'
import type { PullRequestFile } from '../presets/merge-risk.ts'
import type { Result, TaskFailure } from '../types.ts'
import type { TrustedStateAuthorOptions } from './types.ts'
import { readProblemMarker } from '../core/result.ts'
import { githubObject } from '../github-auth.ts'
import { isBlockingFinding } from '../presets/scoring.ts'
import { extractFindingFingerprints, findingFingerprint, isFixedThread, numberId, readVisibleFindingStatus } from '../review-format.ts'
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
  const path = typeof comment.path === 'string' ? comment.path.trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/, '') : undefined
  // Older threads show the problem only in words.
  const problem = readProblemMarker(body) ?? { ...readVisibleFindingStatus(body), state: isFixedThread(body) ? 'fixed' as const : 'open' as const }
  return {
    id: thread.id,
    comment: { id: comment.databaseId, body },
    problem: {
      ...problem,
      id,
      // Our comment drops a problem without a title, and then nobody would check it.
      summary: problem.summary || `An earlier problem${path ? ` in ${path}` : ''}`,
      ...(path !== undefined ? { path } : {}),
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

/** Old name to new name. GitHub also knows a rename with so many edits that Git shows two files. */
export function readRenames(files: readonly Pick<PullRequestFile, 'path' | 'previousFilename'>[] | undefined, diffText: string | undefined): Map<string, string> {
  return new Map([
    ...[...(diffText ?? '').matchAll(/^rename from (.+)\nrename to (.+)$/gm)].map(([, from, to]) => [from!, to!] as const),
    ...(files ?? []).flatMap(file => file.previousFilename ? [[file.previousFilename, file.path] as const] : []),
  ])
}

/** A problem goes along when its file gets a new name, and so does its link. */
export function followRenames(problems: readonly StoredProblem[], renames: ReadonlyMap<string, string> | undefined): StoredProblem[] {
  return problems.map(problem => problem.path !== undefined && renames?.has(problem.path) ? { ...problem, path: renames.get(problem.path)! } : problem)
}

/**
 * What we know about earlier problems, from our comment and from our open threads.
 *
 * A person can delete the comment, and an older release overwrites its hidden result. The threads survive both.
 * They also know where a line is now. `lostBlockers` counts what neither of them holds. Only a thread lowers it, because
 * nobody can know if a new blocker is a lost one.
 */
export function recallProblems(input: {
  review: ReviewResult | undefined
  threads: readonly unknown[] | undefined
  trustOptions: TrustedStateAuthorOptions
  renames?: ReadonlyMap<string, string> | undefined
}): { problems: StoredProblem[], threads: OwnThread[], lostBlockers: number } {
  const used = new Set<string>()
  const problems = (input.review?.problems ?? []).map(problem => ({ ...problem, id: numberId(problem.id, used) }))
  const matched = new Set<number>()
  const threads: OwnThread[] = []
  let found = 0
  for (const node of input.threads ?? []) {
    const thread = readOwnOpenThread(node, input.trustOptions)
    if (!thread)
      continue
    // Older releases gave two problems with one title the same id, so then the closest line decides.
    const at = problems
      .map((problem, index) => ({ index, problem, far: Math.abs((problem.line ?? 0) - (thread.problem.line ?? problem.line ?? 0)) }))
      .filter(({ index, problem }) => !matched.has(index) && (problem.id === thread.problem.id || findingFingerprint(problem) === thread.problem.id))
      .sort((a, b) => Number(b.problem.id === thread.problem.id) - Number(a.problem.id === thread.problem.id) || a.far - b.far)[0]
      ?.index ?? problems.length
    const known = problems[at]
    const problem = known
      ? { ...known, ...(thread.problem.line !== undefined ? { path: thread.problem.path!, line: thread.problem.line } : {}) }
      : { ...thread.problem, id: numberId(thread.problem.id, used) }
    // Two threads say "fixed" without proof: one that a person opened again, and one that an older release closed on silence.
    if (problem.state === 'fixed' && (thread.comment.body.includes(THREAD_CLOSED_MARKER) || problem.commit === undefined))
      problem.state = 'not checked'
    matched.add(at)
    problems[at] = problem
    threads.push({ ...thread, problem })
    found += !known && isBlockingFinding(problem) && problem.state !== 'fixed' ? 1 : 0
  }
  return { problems: followRenames(problems, input.renames), threads, lostBlockers: Math.max(0, (input.review?.lostBlockers ?? 0) - found) }
}
