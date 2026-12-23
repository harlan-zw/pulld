import type { GitHubRestHelper } from '../github.ts'
import type { JsonObject, Result } from '../types.ts'
import { githubId, githubObject } from '../github-auth.ts'
import { isKnownInsideAuthor } from '../outside-authors.ts'
import { ok } from '../types.ts'

/** With a personal token, our answer is a comment of that person and starts a run of its own. */
const REPLY_MARK = '<!-- pulld:not-started -->'

/**
 * Tells the person who asked in a comment, or with a label, why nothing starts. Only a review has a check for that.
 * A visitor gets no answer, and neither does a run that nobody asked for. Returns false then.
 */
export async function replyToAsker({ event, sentence, owner, repoPath, github }: {
  event: JsonObject
  sentence: string
  owner: string
  repoPath: string
  github: Pick<GitHubRestHelper, 'request'>
}): Promise<Result<boolean>> {
  const comment = githubObject(event.comment)
  const target = githubObject(event.pull_request) ?? githubObject(event.issue)
  // Only people and apps with triage rights can set a label. Anybody can write a comment.
  const isAsked = event.action === 'labeled'
    || (comment !== null && await isKnownInsideAuthor(event.action === 'edited' ? { user: event.sender } : comment, { owner, repoPath, github }))
  const isOurs = typeof comment?.body === 'string' && comment.body.startsWith(REPLY_MARK)
  if (!isAsked || isOurs || !githubId(target?.number))
    return ok(false)
  // Only the event of a comment on the code holds both. GitHub takes an answer only for the first comment of a thread.
  const path = comment && event.pull_request
    ? `${repoPath}/pulls/${target.number}/comments/${comment.in_reply_to_id ?? comment.id}/replies`
    : `${repoPath}/issues/${target.number}/comments`
  const posted = await github.request('comment', path, { method: 'POST', body: { body: `${REPLY_MARK}\n${sentence}` } })
  return posted._tag === 'Ok' ? ok(true) : posted
}
