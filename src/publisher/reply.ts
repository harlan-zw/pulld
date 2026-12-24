import type { ReplyThread } from '../core/reply.ts'
import type { GitHubRestHelper } from '../github.ts'
import type { ReplyCheck, SafeOutputProposal } from '../protocol.ts'
import type { Result, TaskFailure } from '../types.ts'
import type { PublishedOutput, PublisherContext, TrustedStateAuthorOptions } from './types.ts'
import { Buffer } from 'node:buffer'
import { closeInOverview, describeClosing, isClosing, NO_NEW_COMMIT, NOT_CONFIRMED } from '../core/reply.ts'
import { formatDecisionMarker } from '../core/result.ts'
import { githubId, githubObject } from '../github-auth.ts'
import { canPush } from '../outside-authors.ts'
import { commitLink, findingLocation } from '../review-format.ts'
import { neutralizeGitHubMarkdown } from '../scrubber.ts'
import { ok } from '../types.ts'
import { readEarlierComment, readOwnFinding, readOwnOpenThread, readReviewThreads } from './earlier.ts'
import { closeOwnThread } from './review.ts'
import { decorateBody, isReviewAuthor, isUnsafeRawDiffPath, MAX_STATE_ISSUE_PAGES } from './types.ts'

type Reply = Extract<SafeOutputProposal, { type: 'reply_review_comment' }>

/** Reads the thread of a reply, when it started with one of our findings. Undefined for every other thread. */
export async function readReplyThread({ github, repoPath, prNumber, commentId, trustOptions }: {
  github: Pick<GitHubRestHelper, 'paginate'>
  repoPath: string
  prNumber: number
  commentId: number
  trustOptions: TrustedStateAuthorOptions
}, signal?: AbortSignal): Promise<Result<ReplyThread | undefined, TaskFailure>> {
  const read = await github.paginate('review', `${repoPath}/pulls/${prNumber}/comments?per_page=100`, { maxPages: MAX_STATE_ISSUE_PAGES, signal })
  if (read._tag === 'Err')
    return read
  const comments = read.value.items.map(githubObject).filter(comment => comment !== null)
  const reply = comments.find(({ id }) => id === commentId)
  const root = comments.find(({ id }) => githubId(id) && id === reply?.in_reply_to_id)
  const problem = root && readOwnFinding(root, trustOptions)
  if (!reply || !root || !problem)
    return ok(undefined)
  const text = ({ body }: Record<string, unknown>) => String(body ?? '').replaceAll(/<!--[\s\S]*?(?:-->|$)/g, '').trim()
  const user = githubObject(reply.user)
  return ok({
    rootId: root.id as number,
    problem,
    commit: typeof root.original_commit_id === 'string' ? root.original_commit_id : undefined,
    faultyLine: typeof root.diff_hunk === 'string' ? root.diff_hunk.split('\n').at(-1)?.slice(1).trim() : undefined,
    reply: { login: String(user?.login ?? ''), isPerson: user?.type === 'User', text: text(reply) },
    earlier: comments.filter(({ id, in_reply_to_id: thread }) => thread === root.id && Number(id) < commentId)
      .map(comment => ({ from: isReviewAuthor(comment, trustOptions) ? 'you' : 'a person', text: text(comment) })),
  })
}

/**
 * The line in the newest code that proves a repair. The word of the agent is not enough: the line must be there, and it
 * may not be the faulty one. Undefined when nothing proves it.
 */
async function findProof({ github, options, repoPath }: PublisherContext, prNumber: number, thread: ReplyThread, check: ReplyCheck | undefined, signal?: AbortSignal): Promise<{ commit: string, path: string, line: number } | 'no new commit' | undefined> {
  const pull = await github.request('read', `${repoPath}/pulls/${prNumber}`, { signal })
  const commit = pull._tag === 'Ok' ? githubObject(githubObject(pull.value.data)?.head)?.sha : undefined
  if (typeof commit !== 'string')
    return
  if (commit === thread.commit)
    return 'no new commit'
  const { answer, path = '', line = 1, quote = '' } = check ?? {}
  // The agent read `headSha`. A later push needs a new look.
  if (answer !== 'gone' || commit !== options.headSha || isUnsafeRawDiffPath(path) || !/\w.*\w/.test(quote) || quote.trim() === thread.faultyLine)
    return
  const file = await github.request('read', `${repoPath}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${commit}`, { signal })
  const content = file._tag === 'Ok' ? githubObject(file.value.data)?.content : undefined
  const lines = typeof content === 'string' ? Buffer.from(content, 'base64').toString('utf8').split('\n') : []
  const [nearest] = lines.flatMap((text, index) => text.trim() === quote.trim() ? [index + 1] : []).toSorted((a, b) => Math.abs(a - line) - Math.abs(b - line))
  return nearest ? { commit, path, line: nearest } : undefined
}

interface Answer {
  text: string
  /** Set when the thread ends here. `how` goes into our comment on the pull request. */
  end?: { how: (url: string) => string, fixedIn?: string, marker?: string }
  warning?: string
}

/** An agent can also say it in its own words, without a decision. */
const SAYS_FIXED = /^\W*(?:(?:yes|ok|okay|this|it|that|looks|is|was|has|been|now)\W+)*fixed(?:[.,!:]|\s+(?:in|now|as|by|with|since)\b|$)/i

/** Turns the answer of the agent into words that are true. Without a decision, the text goes out as it is. */
async function settleReply(ctx: PublisherContext, { prNumber, body, decision, check }: Reply, thread: ReplyThread, signal?: AbortSignal): Promise<Answer> {
  const { repository, replyTo } = ctx.options
  const text = neutralizeGitHubMarkdown(body.replaceAll(/\s*\u2014\s*/g, ', '), { mode: 'comment', repository })
  const claimsFixed = decision === 'claims fixed' || SAYS_FIXED.test(text)
  if (claimsFixed && check?.answer === 'still there')
    return { text: `Not fixed yet. ${text}` }
  const proof = claimsFixed ? await findProof(ctx, prNumber, thread, check, signal) : undefined
  if (claimsFixed && typeof proof !== 'object')
    return { text: proof ? NO_NEW_COMMIT : NOT_CONFIRMED }
  const fixed = typeof proof === 'object' ? { in: proof.commit, text: `Fixed as of ${commitLink(repository, proof.commit)}. See ${findingLocation(repository, proof.commit, proof.path, proof.line)}.` } : undefined
  if (!fixed && !isClosing(decision))
    return { text }
  // Asked now, because rights change. A bot, a fork and a person who cannot push get an answer, and nothing closes.
  const pushes = replyTo?.isTrusted && thread.reply.isPerson ? await canPush(thread.reply.login, { repoPath: ctx.repoPath, github: ctx.github }) : ok(false)
  if (pushes._tag === 'Err')
    return { text: fixed?.text ?? text, warning: `Could not check if ${thread.reply.login} can push, so nothing was closed. ${pushes.error.message}` }
  if (fixed)
    return { text: fixed.text, ...(pushes.value ? { end: { how: () => fixed.text, fixedIn: fixed.in } } : {}) }
  if (!pushes.value || !isClosing(decision))
    return { text }
  return {
    text: describeClosing(decision, text),
    end: { how: url => `Closed in ${url ? `[its thread](${url})` : 'its thread'}.`, marker: formatDecisionMarker({ id: thread.problem.id, thread: thread.rootId, decision }) },
  }
}

/** Closes the thread and corrects our comment. The reply is out, so a failure here only leaves a warning. */
async function endThread(ctx: PublisherContext, prNumber: number, thread: ReplyThread, end: NonNullable<Answer['end']>, url: string, trustOptions: TrustedStateAuthorOptions, signal?: AbortSignal): Promise<string | undefined> {
  const threads = await readReviewThreads((query, variables) => ctx.githubGraphql('review', query, variables, signal), { owner: ctx.owner, name: ctx.name, number: prNumber })
  const own = threads?.map(node => readOwnOpenThread(node, trustOptions)).find(open => open?.comment.id === thread.rootId)
  const isClosed = own ? await closeOwnThread(ctx, own, end.fixedIn, { use: 'contents_write' }, signal) : false
  const overview = await readEarlierComment(ctx.github, ctx.repoPath, prNumber, trustOptions)
  const body = overview?.body && closeInOverview(overview.body, thread.problem, end.how(url))
  const written = body ? await ctx.github.request('comment', `${ctx.repoPath}/issues/comments/${overview.id}`, { method: 'PATCH', body: { body }, signal }) : undefined
  return [
    !isClosed && 'GitHub did not close the thread.',
    (!overview || written?._tag === 'Err') && 'The comment on the pull request could not be updated.',
  ].filter(Boolean).join(' ') || undefined
}

export async function publishReplyReviewComment(ctx: PublisherContext, proposal: Reply, signal?: AbortSignal): Promise<Result<PublishedOutput, TaskFailure>> {
  const { replyTo, repository, identity } = ctx.options
  const { prNumber } = proposal
  const trustOptions = replyTo ? await ctx.resolveTrustOptions(signal) : {}
  const read = replyTo ? await readReplyThread({ github: ctx.github, repoPath: ctx.repoPath, prNumber, commentId: replyTo.commentId, trustOptions }, signal) : ok(undefined)
  const thread = read._tag === 'Ok' ? read.value : undefined
  const answer: Answer = thread
    ? await settleReply(ctx, proposal, thread, signal)
    : { text: neutralizeGitHubMarkdown(proposal.body, { mode: 'comment', repository }), ...(read._tag === 'Err' ? { warning: `Could not read the thread, so nothing was closed. ${read.error.message}` } : {}) }
  // The thread decides where the answer goes. The agent could name another one.
  const commentId = thread?.rootId ?? proposal.commentId
  const created = await ctx.github.request(
    'review',
    `${ctx.repoPath}/pulls/${prNumber}/comments/${commentId}/replies`,
    {
      method: 'POST',
      body: { body: decorateBody([answer.end?.marker, answer.text].filter(Boolean).join('\n'), [ctx.marker], identity?.disclosure) },
      signal,
    },
  )
  if (created._tag === 'Err')
    return created
  const obj = githubObject(created.value.data)
  const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
  const warning = thread && answer.end ? await endThread(ctx, prNumber, thread, answer.end, url ?? '', trustOptions, signal) : answer.warning
  return ok({
    type: 'reply_review_comment',
    id: githubId(obj?.id) ? obj.id : 0,
    prNumber,
    commentId,
    ...(url ? { url } : {}),
    ...(warning ? { warning } : {}),
  })
}
