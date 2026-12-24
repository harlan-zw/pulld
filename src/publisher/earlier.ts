import type { ReviewResult, StoredProblem } from '../core/result.ts'
import type { GitHubRestHelper } from '../github.ts'
import type { PullRequestFile } from '../presets/merge-risk.ts'
import type { Result, TaskFailure } from '../types.ts'
import type { TrustedStateAuthorOptions } from './types.ts'
import { blocksMerge, readProblemMarker } from '../core/result.ts'
import { githubObject } from '../github-auth.ts'
import { isBlockingFinding } from '../presets/scoring.ts'
import { cleanFindingSummary, extractDismissedFingerprints, extractFindingFingerprints, findingFingerprint, formatOverviewMarker, isFixedThread, numberId, readVisibleFindingStatus } from '../review-format.ts'
import { isReviewAuthor, isTrustedBotAuthor, MAX_STATE_ISSUE_PAGES } from './types.ts'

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
  /** GitHub still knows the line. An outdated thread has only the line of its first review. */
  isPlaced: boolean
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

type EarlierSource = Pick<GitHubRestHelper, 'paginate'>

/** Our comment on a pull request, and the problems that a person dismissed. Undefined when GitHub does not show the comments. */
export async function readEarlierComment(
  github: EarlierSource,
  repoPath: string,
  prNumber: number,
  trustOptions: TrustedStateAuthorOptions,
): Promise<{ body: string | undefined, dismissed: Set<string> } | undefined> {
  const marker = formatOverviewMarker(prNumber)
  const bodies: string[] = []
  let body: string | undefined
  const listed = await github.paginate('comment', `${repoPath}/issues/${prNumber}/comments?per_page=100`, {
    maxPages: MAX_STATE_ISSUE_PAGES,
    onPage: (items) => {
      for (const item of items.map(githubObject)) {
        if (typeof item?.body !== 'string' || !isTrustedBotAuthor(item, trustOptions))
          continue
        bodies.push(item.body)
        if (body === undefined && isReviewAuthor(item, trustOptions) && item.body.trimStart().startsWith(marker))
          body = item.body
      }
    },
  })
  return listed._tag === 'Ok' ? { body, dismissed: extractDismissedFingerprints(bodies) } : undefined
}

/** A thread that we opened and that is still open, with the problem in it. `isRemarkBlocker` is for a review that asked for changes and rated nothing. */
export function readOwnOpenThread(node: unknown, trustOptions: TrustedStateAuthorOptions, isRemarkBlocker = false): OwnThread | undefined {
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
  // Older threads show the problem only in words. Without a rating it is a remark, and nobody promised to check that.
  const shown = readVisibleFindingStatus(body) ?? (isRemarkBlocker ? { summary: '', severity: 'high' as const, confidence: 100 } : undefined)
  const problem = readProblemMarker(body) ?? (shown && { ...shown, state: isFixedThread(body) ? 'fixed' as const : 'open' as const })
  if (!problem)
    return
  return {
    id: thread.id,
    comment: { id: comment.databaseId, body },
    isPlaced: typeof comment.line === 'number',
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

const NEARBY_LINES = 5

/**
 * The place of a thread's problem in the list, or the end of the list for a new one.
 *
 * An id names one problem, except when an older release gave it to two with the same title. Then, and when the list does
 * not know the id, the closest problem with that title wins. GitHub can keep a repaired thread open, so one problem can
 * have two threads. But a thread far from a problem that has one already is about something else, and we ask about both.
 */
function findProblem({ comment, problem: seen, isPlaced }: OwnThread, problems: readonly StoredProblem[], threads: readonly OwnThread[], listed: number, shared: ReadonlySet<string>): number {
  const isShared = shared.has(seen.id)
  const title = (problem: StoredProblem) => cleanFindingSummary(problem.summary).toLowerCase()
  const [closest] = problems
    .map((problem, index) => ({
      index,
      isExact: problem.id === seen.id,
      isFree: !threads.some(thread => thread.problem.id === problem.id),
      // The line of an outdated thread is old. It only helps to tell two problems with one id apart.
      far: problem.line === undefined || seen.line === undefined || !(isPlaced || isShared) ? 0 : Math.abs(problem.line - seen.line),
      isSame: problem.id === seen.id || (index < listed
        && (findingFingerprint(problem) === seen.id || (title(problem) === title(seen) && (problem.path === undefined || problem.path === seen.path)))),
    }))
    .filter(({ isSame }) => isSame)
    .sort((a, b) => (isShared ? 0 : Number(b.isExact && b.isFree) - Number(a.isExact && a.isFree))
      || a.far - b.far
      || (isShared ? Number(b.isFree) - Number(a.isFree) : Number(b.isExact) - Number(a.isExact)))
  if (!closest)
    return problems.length
  const isNear = closest.far <= NEARBY_LINES
  const isKnown = problems.some(({ id }) => id === seen.id)
  const fits = closest.isFree ? isKnown || isNear : isKnown && (isNear || isFixedThread(comment.body))
  return fits ? closest.index : problems.length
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
  const stored = input.review?.problems ?? []
  const shared = new Set(stored.flatMap(({ id }, index) => stored.slice(0, index).some(problem => problem.id === id) ? [id] : []))
  // An older release could ask for changes in plain words only. Then nobody can tell which of its remarks blocks.
  const isRemarkBlocker = blocksMerge(input.review) && !stored.some(isBlockingFinding)
  const problems = stored.map(problem => ({ ...problem, id: numberId(problem.id, used) }))
  const listed = problems.length
  const threads: OwnThread[] = []
  let found = 0
  const isKnown = ({ problem }: OwnThread) => problems.some(({ id }) => id === problem.id)
  const open = (input.threads ?? []).flatMap(node => readOwnOpenThread(node, input.trustOptions, isRemarkBlocker) ?? []).toSorted((a, b) => Number(isKnown(b)) - Number(isKnown(a)) || Number(isFixedThread(a.comment.body)) - Number(isFixedThread(b.comment.body)))
  for (const thread of open) {
    const at = findProblem(thread, problems, threads, listed, shared)
    const known = problems[at]
    const isFirst = !threads.some(({ problem }) => problem.id === known?.id)
    // The id of an old comment is only a guess from its words. The thread has the real one.
    const isGuess = known !== undefined && at < listed && known.id !== thread.problem.id && findingFingerprint(known) !== thread.problem.id
    const problem = known
      ? { ...known, ...(isGuess ? { id: numberId(thread.problem.id, used) } : {}), ...(isFirst && thread.problem.line !== undefined && (thread.isPlaced || known.line === undefined) ? { path: thread.problem.path!, line: thread.problem.line } : {}) }
      : { ...thread.problem, id: numberId(thread.problem.id, used) }
    // Two threads say "fixed" without proof: one that a person opened again, and one that an older release closed on silence.
    if (problem.state === 'fixed' && (thread.comment.body.includes(THREAD_CLOSED_MARKER) || problem.commit === undefined))
      problem.state = 'not checked'
    problems[at] = problem
    threads.push({ ...thread, problem })
    found += !known && isBlockingFinding(problem) && problem.state !== 'fixed' ? 1 : 0
  }
  return { problems: followRenames(problems, input.renames), threads, lostBlockers: Math.max(0, (input.review?.lostBlockers ?? 0) - found) }
}
