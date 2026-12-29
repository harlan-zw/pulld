import type { ClosedFinding } from '../core/closing.ts'
import type { Memory } from '../core/memory.ts'
import type { GitHubRestHelper } from '../github.ts'
import type { InteractiveAction } from '../interactive-controls.ts'
import type { Result, TaskFailure } from '../types.ts'
import type { TrustedStateAuthorOptions } from './types.ts'
import { isMemoryPhrase, isSmallRemark, rememberProblem } from '../core/memory.ts'
import { RERUN_JOB } from '../core/reply.ts'
import { formatDecisionMarker, readDecisionMarker, readResultMarker } from '../core/result.ts'
import { githubId, githubObject } from '../github-auth.ts'
import { canPush } from '../outside-authors.ts'
import { isBlockingFinding } from '../presets/scoring.ts'
import { formatDismissedMarker, formatOverviewMarker } from '../review-format.ts'
import { neutralizeGitHubMarkdown } from '../scrubber.ts'
import { err, ok } from '../types.ts'
import { isOwnBot, nodesOf, readAuthorLogin } from './earlier.ts'

/**
 * Stands on each pull request with a memory. It finds them all with one question, however old they are, and it shows a
 * person where they are. The memory itself is our comment. Without that comment, the label means nothing.
 */
const MEMORY_LABEL = { name: 'pulld:memory', color: 'c5def5', description: 'Pulldemon remembers something from here. Remove this label, and it forgets.' }

/** Marks the pull request. Without the mark nobody finds the memory later, so then we promise nothing. */
export async function markMemory(github: Pick<GitHubRestHelper, 'request'>, repoPath: string, prNumber: number, signal?: AbortSignal): Promise<boolean> {
  // GitHub refuses a label that is there already. Only the second answer counts.
  await github.request('comment', `${repoPath}/labels`, { method: 'POST', body: MEMORY_LABEL, signal })
  return (await github.request('comment', `${repoPath}/issues/${prNumber}/labels`, { method: 'POST', body: { labels: [MEMORY_LABEL.name] }, signal }))._tag === 'Ok'
}

const COMMENT_FIELDS = 'body url createdAt lastEditedAt author { __typename login }'
const MEMORIES_QUERY = `query($owner: String!, $name: String!, $label: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(labels: [$label], first: 20, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number
        comments(last: 100) { nodes { ${COMMENT_FIELDS} } }
        reviewThreads(last: 50) { nodes { comments(last: 10) { nodes { ${COMMENT_FIELDS} replyTo { databaseId } } } } }
      }
    }
  }
}`
const MAX_MEMORIES = 20

/**
 * What people called intentional on other pull requests, newest first. Our comments on GitHub are the only store.
 * A memory counts only while the person who gave it can push. That is one question for each person.
 */
export async function readMemories({ github, graphql, repoPath, owner, name, prNumber, trustOptions }: {
  github: Pick<GitHubRestHelper, 'request'>
  graphql: (query: string, variables: Record<string, unknown>) => Promise<Result<Record<string, unknown> | null, TaskFailure>>
  repoPath: string
  owner: string
  name: string
  prNumber: number
  trustOptions: TrustedStateAuthorOptions
}): Promise<Result<Memory[], TaskFailure>> {
  const read = await graphql(MEMORIES_QUERY, { owner, name, label: MEMORY_LABEL.name })
  if (read._tag === 'Err')
    return read
  const pulls = githubObject(read.value?.repository)?.pullRequests
  if (!pulls)
    return err({ _tag: 'Transient', message: 'GitHub did not return them.' })
  // This pull request knows its own decisions already. `place` is where a decision must say that it stands.
  const comments = nodesOf(pulls).filter(({ number }) => number !== prNumber).flatMap(({ number, comments, reviewThreads }) => [
    ...nodesOf(comments).map(comment => ({ comment, place: number })),
    ...nodesOf(reviewThreads).flatMap(thread => nodesOf(thread.comments)).map(comment => ({ comment, place: githubObject(comment.replyTo)?.databaseId })),
  ])
  const memories = new Map<string, Memory & { by: string }>()
  const seen = new Set<string>()
  for (const { comment, place } of comments.toSorted((a, b) => String(b.comment.createdAt).localeCompare(String(a.comment.createdAt)))) {
    const isOurs = comment.lastEditedAt === null && isOwnBot({ user: { login: readAuthorLogin(githubObject(comment.author)) } }, trustOptions)
    const { id, thread, by, remember } = (isOurs && readDecisionMarker(String(comment.body))) || {}
    // The newest decision about a finding wins here too, so "open again" also ends the memory.
    if (!id || thread !== place || seen.has(id))
      continue
    seen.add(id)
    const isWhole = remember && by && (remember.said === undefined || isMemoryPhrase(remember.said))
    if (isWhole && memories.size < MAX_MEMORIES)
      memories.set(id, { memory: `m${id.slice(0, 8)}`, ...remember, url: String(comment.url), by })
  }
  const people = [...new Set([...memories.values()].map(({ by }) => by))]
  const rights = new Map(await Promise.all(people.map(async (by) => {
    const pushes = await canPush(by, { repoPath, github })
    return [by, pushes._tag === 'Ok' && pushes.value] as const
  })))
  return ok([...memories.values()].filter(({ by }) => rights.get(by)).map(({ by: _by, ...memory }) => memory))
}

/** What the reviewer gets to know about them. */
export function memoryContext(memories: readonly Memory[]) {
  return memories.map(({ memory, said, remark, path }) => ({ memory, remark, ...(said ? { said } : {}), ...(path ? { path } : {}) }))
}

/**
 * Answers a ticked box under one of our remarks. The caller checked that this person may dismiss.
 * A small remark also stays away from the next pull requests, when everything that a reply needs is true here as well.
 * Undefined when this box closed the finding before. A second answer would survive when a person deletes the first.
 */
export async function answerBox({ github, repoPath, prNumber, trustOptions }: {
  github: Pick<GitHubRestHelper, 'request'>
  repoPath: string
  prNumber: number
  trustOptions: TrustedStateAuthorOptions
}, { kind, fingerprint }: Extract<InteractiveAction, { fingerprint: string }>, { comment, closed, person, hasCheck, footer }: {
  /** Our comment with the box. */
  comment: Record<string, unknown>
  /** What is closed on this pull request now. */
  closed: readonly ClosedFinding[]
  person: { login: string, isPerson: boolean }
  /** Without a check of ours, only the job shows the result. */
  hasCheck: boolean
  footer: string
}): Promise<Result<{ id: number, url?: string } | undefined, TaskFailure>> {
  const id = fingerprint.toLowerCase()
  if (closed.some(one => one.id === id && one.decision === 'dismissed'))
    return ok(undefined)
  const body = String(comment.body ?? '')
  const problem = body.trimStart().startsWith(formatOverviewMarker(prNumber)) ? readResultMarker(body)?.problems.find(one => one.id === id) : undefined
  const mayTeach = async (): Promise<boolean> => {
    const pull = await github.request('read', `${repoPath}/pulls/${prNumber}`)
    const { head, base } = (pull._tag === 'Ok' && githubObject(pull.value.data)) || {}
    const [from, to] = [head, base].map(side => githubObject(githubObject(side)?.repo)?.full_name)
    if (typeof from !== 'string' || from !== to)
      return false
    const pushes = await canPush(person.login, { repoPath, github })
    return pushes._tag === 'Ok' && pushes.value
  }
  // Anybody who can push can change the box, so the hidden result decides. A very long comment loses the reason of a
  // remark, and then nobody can tell if it is about security.
  const isKept = kind === 'remember' && problem?.why !== undefined && isSmallRemark(problem)
    && person.isPerson && isOwnBot(comment, trustOptions) && await mayTeach() && await markMemory(github, repoPath, prNumber)
  const remember = isKept ? rememberProblem(problem) : undefined
  const posted = await github.request('comment', `${repoPath}/issues/${prNumber}/comments`, {
    method: 'POST',
    body: {
      body: [
        formatDismissedMarker(id),
        // The id alone would also hide a worse finding with the same title.
        ...(problem ? [formatDecisionMarker({ id, thread: prNumber, decision: 'dismissed', by: person.login, problem, remember })] : []),
        remember
          ? `I will leave out small remarks like this one until you delete this comment: **${neutralizeGitHubMarkdown(remember.remark, { mode: 'pr-body' })}${remember.remark.endsWith('…') ? '' : '.'}**`
          : '⚪ **Dismissed** · finding suppressed on future runs.',
        ...(problem && isBlockingFinding(problem) && !hasCheck ? ['', RERUN_JOB] : []),
        '',
        footer,
      ].join('\n'),
    },
  })
  if (posted._tag === 'Err')
    return posted
  const { id: commentId, html_url: url } = githubObject(posted.value.data) ?? {}
  return ok({ id: githubId(commentId) ? commentId : 0, ...(typeof url === 'string' ? { url } : {}) })
}
