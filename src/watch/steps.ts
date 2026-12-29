import type { LocalReviewOptions, LocalReviewResult } from '../local-review.ts'
import type { OnboardExecFn } from '../onboard.ts'
import type { DaemonProfile } from '../profile.ts'
import type { ReviewComment } from '../pull-request-comment.ts'
import type { Result, TaskFailure } from '../types.ts'
import type { Owner } from './github.ts'
import type { WatchSteps } from './loop.ts'
import type { ReviewResult } from './state.ts'
import { runLocalReview } from '../local-review.ts'
import { publishReviewComment } from '../pull-request-comment.ts'
import { readPullRequestChange, readTrustedPerson } from '../trust-facts.ts'
import { decideProviderAccess } from '../trust.ts'
import { err, ok } from '../types.ts'
import { explainNotReadyBriefly } from './setup.ts'

/** Asks the trust gate whose pull request it is. The review asks the gate again before it uses a login. */
export function createOwnerReader({ profile, profilePath, readAccountId }: {
  profile: DaemonProfile
  profilePath: string
  /** Reads a numeric account id from GitHub, for example from `user` or `users/ana`. */
  readAccountId: (path: string) => Promise<number | undefined>
}): (pullRequest: Record<string, unknown>) => Promise<Result<Owner, TaskFailure>> {
  const known = new Map<string, number>()
  const readId = async (path: string): Promise<number | undefined> => {
    const id = known.get(path) ?? await readAccountId(path)
    if (id !== undefined)
      known.set(path, id)
    return id
  }

  return async (pullRequest) => {
    const you = await readId('user')
    if (you === undefined)
      return err({ _tag: 'Authorization', message: 'GitHub did not say who you are. Run gh auth login.' })
    const change = readPullRequestChange(pullRequest)
    let missedMineLookup = false
    const readForPullRequest = async (path: string): Promise<number | undefined> => {
      const id = await readId(path)
      if (id === undefined && path !== 'user')
        missedMineLookup = true
      return id
    }
    const person = await readTrustedPerson(readForPullRequest, profile, profilePath, change)
    // This asks only about ownership, so it describes a machine that has everything it needs.
    const { planLogin } = decideProviderAccess({ change, person, machine: { sandbox: 'bwrap', ci: false, root: false } })
    if (planLogin._tag === 'Allowed')
      return ok({ _tag: 'Yours' })
    const author = change._tag === 'PullRequest' ? change.author?.id : undefined
    if (author !== undefined && (author === you || person.mineIds.includes(author)))
      return ok({ _tag: 'Excluded', reason: planLogin.reason })
    if (author !== undefined && missedMineLookup)
      return ok({ _tag: 'Unknown' })
    return ok({ _tag: 'SomeoneElse' })
  }
}

/** Reasons that say nothing about the change. Right after a push, the checks of the repository still run. */
const CHECKS_STILL_RUN = new Set(['CI pending', 'CI unverified'])

function readResult({ status, verdict, blockingCount, riskFlag, context, partial, reading, outcome, report }: LocalReviewResult): ReviewResult {
  if (status === 'no_changes')
    return reading?.leftOut ? { _tag: 'NoChanges', reason: reading.leftOut } : { _tag: 'NoChanges' }
  if (verdict === 'blocked')
    return { _tag: 'Problems', count: Math.max(1, blockingCount) }
  if (verdict === 'dismiss')
    return { _tag: 'Look', reason: 'The review says that this change should not merge.' }
  if (context === 'diff_only')
    return { _tag: 'Partial', reason: 'It could read only the diff, not the whole files.' }
  if (partial)
    return { _tag: 'Partial', reason: partial.reason }
  const waitsForChecks = !riskFlag || CHECKS_STILL_RUN.has(riskFlag.label)
  if (outcome === 'partial' || Boolean(reading?.leftOut) || Boolean(report?.leftOut) || riskFlag?.label.includes('incomplete'))
    return { _tag: 'Partial', reason: (waitsForChecks ? undefined : riskFlag?.reason) ?? reading?.leftOut ?? report?.leftOut ?? 'It could not read the whole change.' }
  if (outcome === 'look')
    return { _tag: 'Look', reason: (waitsForChecks ? undefined : riskFlag?.reason) ?? report?.read?.reason ?? report?.caution ?? report?.doubt ?? 'The review asks you to look before you merge.' }
  return waitsForChecks ? { _tag: 'Clear' } : { _tag: 'Look', reason: riskFlag!.reason ?? `${riskFlag!.label}.` }
}

/** Messages for a person at a terminal use several lines. The log and `status` have room for one. */
function toOneLine(failure: TaskFailure): TaskFailure {
  const cause = failure.message.split('\n\n')[0]!
  const command = /then try again:\n {2}(\S.*)$/m.exec(failure.message)?.[1]
  return { ...failure, message: command ? `${cause} Run ${command}.` : cause }
}

export function createReviewSteps({ cwd, exec, checkReady, runReview = runLocalReview, publish = publishReviewComment }: {
  cwd: string
  exec: OnboardExecFn
  /** Checks the AI login before each review, and gives the settings for it. It spends nothing. */
  checkReady: () => Promise<Result<{ env: NodeJS.ProcessEnv }, { detail: string, remedy: string }>>
  runReview?: (options: LocalReviewOptions) => Promise<Result<LocalReviewResult, TaskFailure>>
  publish?: (comment: ReviewComment) => Promise<Result<{ url: string }, TaskFailure>>
}): WatchSteps {
  return {
    review: async ({ url, signal, baseRef }) => {
      const ready = await checkReady()
      if (ready._tag === 'Err')
        return err({ _tag: 'Authorization', message: explainNotReadyBriefly(ready.error), beforeStart: true })
      const answer = await runReview({ target: url, post: false, unattended: true, signal, env: ready.value.env, cwd })
      if (answer._tag === 'Err')
        return err(toOneLine(answer.error))
      const { status, headSha, baseSha, renderedMarkdown } = answer.value
      // The next check finds the new target and starts again. A comment must never describe another comparison.
      if (answer.value.baseRef && answer.value.baseRef !== baseRef)
        return err({ _tag: 'Transient', message: `The pull request now targets ${answer.value.baseRef}.` })
      if (!headSha || !baseSha)
        return err({ _tag: 'Permanent', message: 'The review did not say which commit it read.' })
      if (status !== 'no_changes' && renderedMarkdown.trim().length === 0)
        return err({ _tag: 'Permanent', message: 'The review did not produce a comment.' })
      return ok({ result: readResult(answer.value), headSha, baseSha, body: status === 'no_changes' ? '' : renderedMarkdown })
    },
    post: async ({ repository, number, baseRef }, { headSha, body }) => {
      if (body.trim().length === 0)
        return ok({})
      const posted = await publish({ exec, cwd, repository, prNumber: number, headSha, baseRef, body: () => body })
      return posted._tag === 'Ok' ? ok({ url: posted.value.url }) : posted
    },
  }
}
