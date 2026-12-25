import type { ClosedFinding } from '../core/closing.ts'
import type { Refusal, ReplyThread } from '../core/reply.ts'
import type { StoredDecision } from '../core/result.ts'
import type { GitHubRestHelper } from '../github.ts'
import type { ReplyCheck, SafeOutputProposal } from '../protocol.ts'
import type { Result, TaskFailure } from '../types.ts'
import type { PublishedOutput, PublisherContext, TrustedStateAuthorOptions } from './types.ts'
import { describeClosed } from '../core/closing.ts'
import { isSmallRemark, readMemory, rememberProblem } from '../core/memory.ts'
import { sentence } from '../core/render.ts'
import { changesState, closeInOverview, describeDecision, describeState, describeUnproven, openInOverview, RERUN_JOB } from '../core/reply.ts'
import { formatDecisionMarker, readDecisionMarker } from '../core/result.ts'
import { githubId, githubObject } from '../github-auth.ts'
import { canPush } from '../outside-authors.ts'
import { isBlockingFinding } from '../presets/scoring.ts'
import { commitLink, extractReviewedSha, findingLocation, isFixedThread } from '../review-format.ts'
import { neutralizeGitHubMarkdown } from '../scrubber.ts'
import { ok } from '../types.ts'
import { codeOf, readClosed, readEarlierComment, readFileLines, readOwnFinding, readOwnThread, readReviewThreads } from './earlier.ts'
import { followOpenProblems } from './follow-check.ts'
import { markMemory } from './memory.ts'
import { closeOwnThread } from './review.ts'
import { decorateBody, isReviewAuthor, isTrustedMaintainerAuthor, MAX_STATE_ISSUE_PAGES } from './types.ts'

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
  const isOurs = (comment: Record<string, unknown>) => isReviewAuthor(comment, trustOptions)
  const replies = comments.filter(({ in_reply_to_id: thread }) => thread === root.id)
  return ok({
    rootId: root.id as number,
    problem,
    commit: typeof root.original_commit_id === 'string' ? root.original_commit_id : undefined,
    code: codeOf(root.diff_hunk),
    isFixed: isFixedThread(String(root.body)),
    reply: { login: String(user?.login ?? ''), isPerson: user?.type === 'User', text: text(reply) },
    // Anybody can write in a thread of a public repository, and this job can close a finding.
    earlier: replies.filter(comment => Number(comment.id) < commentId && (isOurs(comment) || isTrustedMaintainerAuthor(comment)))
      .map(comment => ({ from: isOurs(comment) ? 'you' : 'a person', text: text(comment) })),
    ours: replies.filter(isOurs).map(({ id, html_url: url, body }) => ({ id: Number(id), url: typeof url === 'string' ? url : undefined, body: String(body) })),
  })
}

const squash = (code: string) => code.replaceAll(/\s+/g, '')

/**
 * The line that proves a repair. The word of the agent is not enough: the line must stand in the file of the finding, the
 * last reviewed commit may not have it, and it may not hold the faulty line. Undefined when nothing proves it.
 */
async function findProof({ github, options, repoPath }: PublisherContext, prNumber: number, { problem, code }: ReplyThread, reviewed: string | undefined, check: ReplyCheck | undefined, signal?: AbortSignal): Promise<{ commit: string, line: number } | 'no new commit' | undefined> {
  const pull = await github.request('read', `${repoPath}/pulls/${prNumber}`, { signal })
  const commit = pull._tag === 'Ok' ? githubObject(githubObject(pull.value.data)?.head)?.sha : undefined
  if (typeof commit !== 'string' || !reviewed)
    return
  if (commit === reviewed)
    return 'no new commit'
  const { answer, path, line = 1, quote = '' } = check ?? {}
  // The agent read `headSha`. A later push needs a new look.
  if (answer !== 'gone' || commit !== options.headSha || !path || path !== problem.path || !/\w.*\w/.test(quote) || (code && squash(quote).includes(squash(code))))
    return
  const [now, before] = await Promise.all([commit, reviewed].map(at => readFileLines(github, repoPath, path, at, signal)))
  if (!now || !before || before.some(text => squash(text) === squash(quote)))
    return
  const [nearest] = now.flatMap((text, index) => squash(text) === squash(quote) ? [index + 1] : []).toSorted((a, b) => Math.abs(a - line) - Math.abs(b - line))
  return nearest ? { commit, line: nearest } : undefined
}

/** What GitHub shows about our findings on this pull request now. */
async function readPull(ctx: PublisherContext, prNumber: number, trustOptions: TrustedStateAuthorOptions, signal?: AbortSignal) {
  const [threads, comment] = await Promise.all([
    readReviewThreads((query, variables) => ctx.githubGraphql('review', query, variables, signal), { owner: ctx.owner, name: ctx.name, number: prNumber }),
    readEarlierComment(ctx.github, ctx.repoPath, prNumber, trustOptions),
  ])
  return { threads, comment, closed: readClosed({ threads, comments: comment?.own ?? [], trustOptions }) }
}

interface Answer {
  text: string
  /** Set when the finding changes its state. */
  change?: { decision: Exclude<StoredDecision['decision'], 'dismissed'>, remember?: StoredDecision['remember'] } | { fixedIn: string }
  warning?: string
}

/** Turns the answer of the agent into words that are true. The last sentence always says how the finding is now. */
async function settleReply(ctx: PublisherContext, { prNumber, body, decision, check, remember }: Reply, thread: ReplyThread, pull: Awaited<ReturnType<typeof readPull>>, signal?: AbortSignal): Promise<Answer> {
  const { repository, replyTo } = ctx.options
  const text = neutralizeGitHubMarkdown(body.replaceAll(/\s*—\s*/g, ', '), { mode: 'comment', repository })
  const state = pull.closed.some(({ id }) => id === thread.problem.id) ? 'closed' : thread.isFixed ? 'fixed' : 'open'
  if (decision === 'claims fixed' && check?.answer === 'still there')
    return { text: `This is not fixed yet, so it stays ${state === 'closed' ? 'closed only because a person said so' : 'open'}. ${text}` }
  // While a review runs, our comment names no commit, and nobody knows what the last review saw.
  const reviewed = pull.comment?.body ? extractReviewedSha(pull.comment.body) : thread.commit
  const proof = decision === 'claims fixed' ? await findProof(ctx, prNumber, thread, reviewed, check, signal) : undefined
  if (decision === 'claims fixed' && typeof proof !== 'object')
    return { text: state === 'fixed' ? describeState(state) : describeUnproven(state, !proof) }
  const fixed = typeof proof === 'object' ? { in: proof.commit, text: `Fixed as of ${commitLink(repository, proof.commit)}. See ${findingLocation(repository, proof.commit, thread.problem.path, proof.line)}.` } : undefined
  // Nobody needs to close what is fixed, or to open what is open.
  if (!fixed && (!changesState(decision) || state === (decision === 'open again' ? 'open' : 'fixed')))
    return { text: `${text} ${describeState(state)}` }
  // Asked now, because rights change.
  const pushes = replyTo?.isTrusted && thread.reply.isPerson ? await canPush(thread.reply.login, { repoPath: ctx.repoPath, github: ctx.github }) : ok(false)
  const refusal: Refusal | undefined = !replyTo?.isTrusted ? 'fork' : pushes._tag === 'Err' ? 'no answer' : pushes.value ? undefined : 'no right'
  if (refusal) {
    return {
      text: fixed?.text ?? `${text} ${describeState(state, refusal)}`,
      ...(pushes._tag === 'Err' ? { warning: `Could not check if ${thread.reply.login} can push, so nothing changed. ${pushes.error.message}` } : {}),
    }
  }
  if (fixed)
    return { text: fixed.text, change: { fixedIn: fixed.in } }
  if (!changesState(decision))
    return { text }
  const { problem } = thread
  const said = decision === 'on purpose' && isSmallRemark(problem) ? readMemory(remember, `${problem.summary} ${problem.why ?? ''}`) : undefined
  // The mark goes first. Without it nobody finds the memory later, so then we promise nothing.
  const isKept = said !== undefined && await markMemory(ctx.github, ctx.repoPath, prNumber, signal)
  const isBlocker = isBlockingFinding(problem)
  const answer = neutralizeGitHubMarkdown(describeDecision(decision, text, isBlocker, isKept ? said : undefined), { mode: 'comment', repository })
  return {
    text: isBlocker && decision !== 'open again' && !ctx.options.appAuth ? `${answer} ${RERUN_JOB}` : answer,
    change: { decision, ...(isKept ? { remember: rememberProblem(problem, said) } : {}) },
  }
}

const MAX_WRITES = 3

/**
 * Changes our comment on the pull request. A review or another reply can write at the same moment, and GitHub never refuses
 * an old version. So this reads right before it writes, and looks afterwards if the change is still there.
 */
async function changeComment(ctx: PublisherContext, id: unknown, change: (body: string) => string | undefined, signal?: AbortSignal): Promise<boolean> {
  const path = `${ctx.repoPath}/issues/comments/${id}`
  for (let writes = 0; writes <= MAX_WRITES; writes++) {
    const read = await ctx.github.request('comment', path, { signal })
    const body = read._tag === 'Ok' ? change(String(githubObject(read.value.data)?.body)) : undefined
    if (body === undefined)
      return read._tag === 'Ok'
    if (writes === MAX_WRITES || (await ctx.github.request('comment', path, { method: 'PATCH', body: { body }, signal }))._tag === 'Err')
      return false
  }
  return false
}

const REOPEN_THREAD_MUTATION = `mutation($threadId: ID!) {
  unresolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } }
}`

/** Makes the thread and our comment follow the new state. The reply is out, so a failure here only leaves a warning. */
async function followChange(ctx: PublisherContext, prNumber: number, thread: ReplyThread, { threads, comment, closed: before }: Awaited<ReturnType<typeof readPull>>, { text, change }: Required<Pick<Answer, 'text' | 'change'>>, url: string | undefined, trustOptions: TrustedStateAuthorOptions, signal?: AbortSignal): Promise<string | undefined> {
  const own = threads?.map(node => readOwnThread(node, trustOptions)).find(open => open?.comment.id === thread.rootId)
  const { problem } = thread
  const isOpenedAgain = 'decision' in change && change.decision === 'open again'
  const isMoved = !own
    ? false
    : isOpenedAgain
      ? !own.isResolved || (await ctx.githubGraphql('review', REOPEN_THREAD_MUTATION, { threadId: own.id }, signal))._tag === 'Ok'
      : own.isResolved || await closeOwnThread(ctx, own, 'fixedIn' in change ? change.fixedIn : undefined, { use: 'contents_write' }, signal)
  const closed = { ...'decision' in change ? change : {}, by: thread.reply.login, url, problem } as Omit<ClosedFinding, 'id'>
  const isWritten = comment?.body !== undefined && await changeComment(ctx, comment.id, body => isOpenedAgain
    ? openInOverview(body, problem, before.find(({ id }) => id === problem.id)?.url)
    : closeInOverview(body, problem, 'fixedIn' in change ? `~~${sentence(problem.summary)}~~ ${text}` : describeClosed(closed)), signal)
  // Our decision and the thread must be out, because the check reads both of them again.
  const { appAuth } = ctx.options
  const followed = appAuth && isBlockingFinding(problem)
    ? await followOpenProblems({ ...ctx, graphql: (query, variables) => ctx.githubGraphql('review', query, variables, signal), appAuth, prNumber, trustOptions, isOpenedAgain })
    : undefined
  return [
    !isMoved && `GitHub did not ${isOpenedAgain ? 'open' : 'close'} the thread.`,
    !isWritten && 'The comment on the pull request could not be updated.',
    followed?._tag === 'Err' && 'The review check could not be updated. Run the review again.',
  ].filter(Boolean).join(' ') || undefined
}

export async function publishReplyReviewComment(ctx: PublisherContext, proposal: Reply, signal?: AbortSignal): Promise<Result<PublishedOutput, TaskFailure>> {
  const { replyTo, repository, identity } = ctx.options
  const { prNumber } = proposal
  const trustOptions = replyTo ? await ctx.resolveTrustOptions(signal) : {}
  const read = replyTo ? await readReplyThread({ github: ctx.github, repoPath: ctx.repoPath, prNumber, commentId: replyTo.commentId, trustOptions }, signal) : ok(undefined)
  const thread = read._tag === 'Ok' ? read.value : undefined
  const pull = thread && await readPull(ctx, prNumber, trustOptions, signal)
  const answer: Answer = pull
    ? await settleReply(ctx, proposal, thread, pull, signal)
    : { text: neutralizeGitHubMarkdown(proposal.body, { mode: 'comment', repository }), ...(read._tag === 'Err' ? { warning: `Could not read the thread, so nothing changed. ${read.error.message}` } : {}) }
  // The thread decides where the answer goes. The agent could name another one.
  const commentId = thread?.rootId ?? proposal.commentId
  const published = (id: number, url: string | undefined, warning: string | undefined) => ok<PublishedOutput>({ type: 'reply_review_comment', id, prNumber, commentId, ...(url ? { url } : {}), ...(warning ? { warning } : {}) })
  const follow = async (url: string | undefined, change = answer.change) => pull && change ? followChange(ctx, prNumber, thread, pull, { text: answer.text, change }, url, trustOptions, signal) : answer.warning
  // GitHub can take a reply and lose its answer to us. The next try finds the reply here, and only finishes the rest.
  const posted = ctx.marker ? thread?.ours.find(({ body }) => body.includes(ctx.marker!)) : undefined
  if (posted) {
    const decision = readDecisionMarker(posted.body)?.decision
    return published(posted.id, posted.url, await follow(posted.url, changesState(decision) ? { decision } : answer.change))
  }
  const marker = answer.change && 'decision' in answer.change && thread
    ? formatDecisionMarker({ id: thread.problem.id, thread: thread.rootId, decision: answer.change.decision, by: thread.reply.login, remember: answer.change.remember })
    : undefined
  const created = await ctx.github.request(
    'review',
    `${ctx.repoPath}/pulls/${prNumber}/comments/${commentId}/replies`,
    {
      method: 'POST',
      body: { body: decorateBody([marker, answer.text].filter(Boolean).join('\n'), [ctx.marker], identity?.disclosure) },
      signal,
    },
  )
  if (created._tag === 'Err')
    return created
  const obj = githubObject(created.value.data)
  const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
  return published(githubId(obj?.id) ? obj.id : 0, url, await follow(url))
}
