import type { ClosedFinding, FindingState, FindingStep } from '../core/closing.ts'
import type { ReviewResult, StoredProblem } from '../core/result.ts'
import type { GitHubRestHelper } from '../github.ts'
import type { PullRequestFile } from '../presets/merge-risk.ts'
import type { ReviewFindingProposal, SafeOutputProposal } from '../protocol.ts'
import type { Result, TaskFailure } from '../types.ts'
import type { TrustedStateAuthorOptions } from './types.ts'
import { Buffer } from 'node:buffer'
import { findingState, isStillClosed, separateFromClosed } from '../core/closing.ts'
import { blocksMerge, readDecisionMarker, readProblemMarker } from '../core/result.ts'
import { endRequest } from '../core/settle.ts'
import { githubId, githubObject } from '../github-auth.ts'
import { isBlockingFinding } from '../presets/scoring.ts'
import { cleanFindingSummary, extractFindingFingerprints, findingFingerprint, formatOverviewMarker, isFixedThread, numberId, problemId, readDismissedMarker, readVisibleFindingStatus } from '../review-format.ts'
import { isOwnAuthor, isReviewAuthor, isTrustedBotAuthor, isUnsafeRawDiffPath, MAX_STATE_ISSUE_PAGES } from './types.ts'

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
              originalLine
              url
              diffHunk
              author {
                __typename
                login
              }
            }
          }
          replies: comments(last: 20) {
            nodes {
              body
              createdAt
              lastEditedAt
              url
              replyTo {
                databaseId
              }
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
  isResolved: boolean
  comment: { id: unknown, body: string }
  problem: StoredProblem
  /** GitHub still knows the line. An outdated thread has only the line of its first review. */
  isPlaced: boolean
  /** The line now, and the one where the thread began. */
  lines: number[]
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

/** Our comment on a pull request, and everything that our bot wrote there. Undefined when GitHub does not show the comments. */
export async function readEarlierComment(
  github: EarlierSource,
  repoPath: string,
  prNumber: number,
  trustOptions: TrustedStateAuthorOptions,
): Promise<{ id: number | undefined, body: string | undefined, own: Record<string, unknown>[] } | undefined> {
  const marker = formatOverviewMarker(prNumber)
  const own: Record<string, unknown>[] = []
  let id: number | undefined
  let body: string | undefined
  const listed = await github.paginate('comment', `${repoPath}/issues/${prNumber}/comments?per_page=100`, {
    maxPages: MAX_STATE_ISSUE_PAGES,
    onPage: (items) => {
      for (const item of items.map(githubObject)) {
        if (typeof item?.body !== 'string' || !isTrustedBotAuthor(item, trustOptions))
          continue
        own.push(item)
        if (body === undefined && isReviewAuthor(item, trustOptions) && item.body.trimStart().startsWith(marker))
          ({ id, body } = { id: githubId(item.id) ? item.id : undefined, body: item.body })
      }
    },
  })
  return listed._tag === 'Ok' ? { id, body, own } : undefined
}

export function nodesOf(connection: unknown): Record<string, unknown>[] {
  const nodes = githubObject(connection)?.nodes
  return Array.isArray(nodes) ? nodes.map(githubObject).filter(node => node !== null) : []
}

/** A thread that we opened, with the problem in it. `isRemarkBlocker` is for a review that asked for changes and rated nothing. */
export function readOwnThread(node: unknown, trustOptions: TrustedStateAuthorOptions, isRemarkBlocker = false): OwnThread | undefined {
  const thread = githubObject(node)
  const [comment] = nodesOf(thread?.comments)
  if (!thread || typeof thread.id !== 'string' || !thread.id.trim() || typeof comment?.body !== 'string')
    return
  const { body } = comment
  const login = readAuthorLogin(githubObject(comment.author))
  const id = extractFindingFingerprints(body)[0]
  if (!login || !id || !isReviewAuthor({ user: { login } }, trustOptions))
    return
  const path = typeof comment.path === 'string' ? comment.path.trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/, '') : undefined
  // Older threads show the problem only in words. Without a rating it is a remark, and nobody promised to check that.
  const shown = readVisibleFindingStatus(body) ?? (isRemarkBlocker ? { summary: '', severity: 'high' as const, confidence: 100 } : undefined)
  const stored = readProblemMarker(body)
  const problem = stored ?? (shown && { ...shown, state: isFixedThread(body) ? 'fixed' as const : 'open' as const })
  if (!problem)
    return
  return {
    id: thread.id,
    isResolved: thread.isResolved === true,
    comment: { id: comment.databaseId, body },
    isPlaced: typeof comment.line === 'number',
    lines: [comment.line, comment.originalLine, stored?.line].filter(line => typeof line === 'number'),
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

export function isBotLogin(login: unknown): boolean {
  return /\[bot\]$/i.test(String(login))
}

/** A person can run us with their own login. Then nobody can tell our words from theirs, so only a bot counts. */
export function isOwnBot(comment: Record<string, unknown>, trustOptions: TrustedStateAuthorOptions): boolean {
  return isBotLogin(githubObject(comment.user)?.login) && isReviewAuthor(comment, trustOptions)
}

/** The finding that a comment of our own bot shows, from the REST answer about that comment. */
export function readOwnFinding(comment: Record<string, unknown>, trustOptions: TrustedStateAuthorOptions): StoredProblem | undefined {
  const { id, body, path, line, original_line: originalLine, user: author } = comment
  return isOwnBot(comment, trustOptions) ? readOwnThread({ id: String(id), comments: { nodes: [{ databaseId: id, body, path, line, originalLine, author }] } }, trustOptions)?.problem : undefined
}

/** GitHub can need a moment between the two times of a new comment. */
const SAME_MOMENT_MS = 5_000
/** Later than every decision. GitHub does not say when a person opened a thread again. */
const LATEST = '9999-12-31T00:00:00Z'

/** The line of code that a review comment stands on, from the piece of the diff that GitHub shows above it. */
export function codeOf(diffHunk: unknown): string | undefined {
  return typeof diffHunk === 'string' ? diffHunk.split('\n').at(-1)?.slice(1).trim() : undefined
}

/**
 * Everything that is closed on this pull request, from our threads and from our answers to a ticked box.
 * A decision counts only in the first lines of a reply that our own bot wrote in that thread. Anybody who can push can
 * edit it later, so an edited one counts for nothing.
 */
export function readClosed({ threads, comments, trustOptions }: {
  threads: readonly unknown[] | undefined
  /** What our bot wrote in the conversation. */
  comments: readonly Record<string, unknown>[]
  trustOptions: TrustedStateAuthorOptions
}): ClosedFinding[] {
  const found = new Map<string, Pick<ClosedFinding, 'problem' | 'code'> & { steps: FindingStep[] }>()
  const entryOf = (id: string) => {
    const entry = found.get(id) ?? { steps: [] }
    found.set(id, entry)
    return entry
  }
  const isBot = (author: unknown) => isOwnBot({ user: { login: readAuthorLogin(githubObject(author)) } }, trustOptions)
  for (const node of threads ?? []) {
    const own = readOwnThread(node, trustOptions)
    const [root] = nodesOf(githubObject(node)?.comments)
    if (!own)
      continue
    const entry = Object.assign(entryOf(own.problem.id), { problem: own.problem, code: codeOf(root?.diffHunk) })
    for (const { body, createdAt, lastEditedAt, url, replyTo, author } of nodesOf(githubObject(node)?.replies)) {
      const decision = lastEditedAt === null && isBot(author) ? readDecisionMarker(String(body)) : undefined
      if (decision?.id === own.problem.id && decision.thread === own.comment.id && githubObject(replyTo)?.databaseId === own.comment.id)
        entry.steps.push({ at: String(createdAt), decision: decision.decision, by: decision.by, url: String(url) })
    }
    // We mark a thread when we close it, so a person opened this one again.
    if (!own.isResolved && own.comment.body.includes(THREAD_CLOSED_MARKER))
      entry.steps.push({ at: LATEST, decision: 'open again' })
  }
  for (const comment of comments) {
    const body = String(comment.body)
    const isUntouched = Date.parse(String(comment.updated_at)) - Date.parse(String(comment.created_at)) <= SAME_MOMENT_MS
    const decision = isUntouched && isOwnBot(comment, trustOptions) ? readDecisionMarker(body) : undefined
    const id = isOwnAuthor(comment, trustOptions) ? readDismissedMarker(body) : undefined
    if (id === undefined)
      continue
    const entry = entryOf(id)
    const known = decision?.id === id ? decision : undefined
    entry.problem ??= known?.problem
    entry.steps.push({ at: String(comment.created_at ?? ''), decision: 'dismissed', by: known?.by, url: typeof comment.html_url === 'string' ? comment.html_url : undefined })
  }
  return [...found].flatMap(([id, { steps, problem, code }]) => {
    const { is, ...state } = findingState(steps) as Extract<FindingState, { is: 'closed' }>
    return is === 'closed' ? [{ id, ...state, problem, code }] : []
  })
}

/** The lines of a file at a commit. Undefined when GitHub does not show them. */
export async function readFileLines(github: Pick<GitHubRestHelper, 'request'>, repoPath: string, path: string, commit: string, signal?: AbortSignal): Promise<string[] | undefined> {
  if (isUnsafeRawDiffPath(path))
    return
  const file = await github.request('read', `${repoPath}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(commit)}`, { signal })
  const content = file._tag === 'Ok' ? githubObject(file.value.data)?.content : undefined
  return typeof content === 'string' ? Buffer.from(content, 'base64').toString('utf8').split('\n') : undefined
}

/** Keeps a different or a worse finding apart from a closed one with the same title. Reads a file only when its lines moved. */
export async function keepApart(github: Pick<GitHubRestHelper, 'request'>, repoPath: string, headSha: string | undefined, findings: readonly ReviewFindingProposal[], closed: readonly ClosedFinding[]): Promise<ReviewFindingProposal[]> {
  const files = new Map<string, string[] | undefined>()
  for (const finding of headSha ? findings : []) {
    const match = closed.find(({ id }) => id === problemId(finding))
    if (match?.code && finding.path && !files.has(finding.path) && !isStillClosed(finding, match))
      files.set(finding.path, await readFileLines(github, repoPath, finding.path, headSha!))
  }
  return separateFromClosed(findings, closed, ({ path, line }) => files.get(path ?? '')?.[(line ?? 0) - 1])
}

/** One answer of a reviewer without what a person closed. Its request for changes can end with that. */
export async function leaveOutClosed(github: Pick<GitHubRestHelper, 'request'>, repoPath: string, headSha: string | undefined, review: Extract<SafeOutputProposal, { type: 'post_review' }>, closed: readonly ClosedFinding[]): Promise<Extract<SafeOutputProposal, { type: 'post_review' }>> {
  if (!review.findings || closed.length === 0)
    return review
  const findings = (await keepApart(github, repoPath, headSha, review.findings, closed)).filter(finding => !closed.some(({ id }) => id === problemId(finding)))
  return { ...endRequest(review, findings), findings }
}

/** What the reviewer gets to know about them. The id alone says nothing to it. */
export function closedContext(closed: readonly ClosedFinding[]): { path?: string, line?: number, summary: string }[] {
  return closed.flatMap(({ problem }) => problem ?? []).slice(0, 100).map(({ path, line, summary }) => ({ ...(path ? { path } : {}), ...(line !== undefined ? { line } : {}), summary }))
}

/** GraphQL leaves `[bot]` out of the login of an app. */
export function readAuthorLogin(author: Record<string, unknown> | null): string | undefined {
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
 * The problem in the list that a thread is about, or undefined when none is certain.
 *
 * Our comment remembers its threads, and a thread of this release has an id of its own. An older release gives one id to
 * two problems with the same title, and one thread for both. There, only the place can tell. GitHub can keep a repaired
 * thread open, so one problem can have two.
 */
function findProblem({ comment, problem: seen, lines }: OwnThread, problems: readonly StoredProblem[], taken: ReadonlySet<StoredProblem>): StoredProblem | undefined {
  const title = (problem: StoredProblem) => cleanFindingSummary(problem.summary).toLowerCase()
  const isSame = (problem: StoredProblem) => problem.id === seen.id || findingFingerprint(problem) === seen.id
    || (title(problem) === title(seen) && (problem.path === undefined || problem.path === seen.path))
  const far = ({ line }: StoredProblem) => line === undefined || lines.length === 0 ? 0 : Math.min(...lines.map(at => Math.abs(line - at)))
  return problems.find(problem => problem.threads?.includes(comment.id as number))
    ?? (seen.exact ? problems.find(problem => problem.exact && problem.id === seen.id) : undefined)
    ?? problems.filter(problem => isSame(problem) && far(problem) <= NEARBY_LINES).sort((a, b) => Number(taken.has(a)) - Number(taken.has(b)) || far(a) - far(b))[0]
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
  // An older release could ask for changes in plain words only. Then nobody can tell which of its remarks blocks.
  const isRemarkBlocker = blocksMerge(input.review) && !input.review?.problems.some(isBlockingFinding)
  const listed = (input.review?.problems ?? []).map(problem => ({ ...problem, id: numberId(problem.id, used) }))
  const problems = [...listed]
  const remembered = new Map(listed.map(problem => [problem, problem.threads]))
  const threads: OwnThread[] = []
  const placed = new Set<StoredProblem>()
  const taken = new Set<StoredProblem>()
  const doubts: [OwnThread, StoredProblem, StoredProblem[]][] = []
  let found = 0
  const open = (input.threads ?? []).flatMap(node => readOwnThread(node, input.trustOptions, isRemarkBlocker) ?? []).filter(({ isResolved }) => !isResolved).toSorted((a, b) => Number(isFixedThread(a.comment.body)) - Number(isFixedThread(b.comment.body)))
  // Without the threads, GitHub did not answer, and the memory stays as it is.
  const isOpen = (threadId: number) => !input.threads || open.some(({ comment }) => comment.id === threadId)
  for (const thread of open) {
    const { id, line, path } = thread.problem
    const known = findProblem(thread, problems, taken)
    const problem = known ?? { ...thread.problem, id: numberId(id, used) }
    if (!known)
      problems.push(problem)
    // The thread has the real id. A list from an older release only guessed it from the words.
    const holder = problems.find(other => other.id === id)
    if (!holder && !problem.exact)
      problem.id = numberId(id, used)
    else if (holder && holder !== problem && !holder.exact && !taken.has(holder))
      [holder.id, problem.id] = [problem.id, holder.id]
    if (!placed.has(problem) && line !== undefined && (thread.isPlaced || problem.line === undefined))
      Object.assign(problem, { path, line })
    if (thread.isPlaced)
      placed.add(problem)
    taken.add(problem)
    // An open thread doubts a "fixed" when somebody opened it again. We mark each thread that we close, and our comment
    // remembers the ones that were open. An older release closes a thread on silence, and it stores no commit of a check.
    const isRemembered = remembered.get(problem)?.includes(thread.comment.id as number)
    if (problem.state === 'fixed' && (!isRemembered || !isFixedThread(thread.comment.body) || thread.comment.body.includes(THREAD_CLOSED_MARKER) || problem.commit === undefined))
      problem.state = 'not checked'
    if (githubId(thread.comment.id))
      problem.threads = [...new Set([...problem.threads ?? [], thread.comment.id])]
    threads.push({ ...thread, problem })
    found += !known && isBlockingFinding(problem) && problem.state !== 'fixed' ? 1 : 0
    if (known || problem.state === 'fixed' || thread.problem.exact)
      continue
    // The thread names a place that the comment does not have. That can be a problem that moved, or a second one.
    const mixedUp = listed.filter(other => other.state !== 'fixed' && findingFingerprint(other) === findingFingerprint(problem))
    if (mixedUp.length > 0)
      doubts.push([thread, problem, mixedUp])
  }
  // With a thread at each place, there are two problems. Without that, nobody can tell.
  for (const [thread, problem, others] of doubts) {
    const mixedUp = others.filter(other => !thread.isPlaced || !placed.has(other))
    for (const one of mixedUp.length > 0 ? [problem, ...mixedUp] : [])
      one.unsure = true
  }
  for (const problem of problems) {
    problem.exact = true
    if (problem.threads)
      problem.threads = problem.threads.filter(isOpen)
  }
  return { problems: followRenames(problems, input.renames), threads, lostBlockers: Math.max(0, (input.review?.lostBlockers ?? 0) - found) }
}
