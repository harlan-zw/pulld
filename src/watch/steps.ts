import type { ReportedChecks } from '../core/render.ts'
import type { LocalReviewOptions, LocalReviewResult } from '../local-review.ts'
import type { OnboardExecFn } from '../onboard.ts'
import type { DaemonProfile } from '../profile.ts'
import type { ReviewComment } from '../pull-request-comment.ts'
import type { Result, TaskFailure } from '../types.ts'
import type { Owner } from './github.ts'
import type { WatchSteps } from './loop.ts'
import type { ReviewResult } from './state.ts'
import { checksHeadline, reviewHeadline } from '../core/render.ts'
import { updateChecks } from '../core/update-checks.ts'
import { fetchPrCiStatusViaGh, runLocalReview } from '../local-review.ts'
import { publishReviewComment } from '../pull-request-comment.ts'
import { readPullRequestChange, readTrustedPerson } from '../trust-facts.ts'
import { decideProviderAccess } from '../trust.ts'
import { err, ok } from '../types.ts'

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
    const person = await readTrustedPerson(readId, profile, profilePath, change)
    // This asks only about ownership, so it describes a machine that has everything it needs.
    const { planLogin } = decideProviderAccess({ change, person, machine: { sandbox: 'bwrap', ci: false, root: false } })
    if (planLogin._tag === 'Allowed')
      return ok({ _tag: 'Yours' })
    const author = change._tag === 'PullRequest' ? change.author?.id : undefined
    return ok(author !== undefined && (author === you || person.mineIds.includes(author))
      ? { _tag: 'Excluded', reason: planLogin.reason }
      : { _tag: 'SomeoneElse' })
  }
}

/** Uses the words of the comment, so a person never reads two versions. A terminal shows no links. */
function readResult({ outcome, report }: LocalReviewResult): ReviewResult | undefined {
  return outcome && report && { outcome, headline: reviewHeadline(report).replaceAll(/\[([^\]]+)\]\([^)]*\)/g, '$1').replaceAll('`', '') }
}

/** Messages for a person at a terminal use several lines. The log and `status` have room for one. */
function toOneLine(failure: TaskFailure): TaskFailure {
  const cause = failure.message.split('\n\n')[0]!
  const command = /then try again:\n {2}(\S.*)$/m.exec(failure.message)?.[1]
  return { ...failure, message: command ? `${cause} Run ${command}.` : cause }
}

export function createReviewSteps({ cwd, exec, checkReady, runReview = runLocalReview, publish = publishReviewComment, readChecks = fetchPrCiStatusViaGh, follow = false }: {
  cwd: string
  exec: OnboardExecFn
  /** Checks the AI login before each review, and gives the settings for it. It spends nothing. */
  checkReady: () => Promise<Result<{ env: NodeJS.ProcessEnv }, { detail: string, remedy: string }>>
  runReview?: (options: LocalReviewOptions) => Promise<Result<LocalReviewResult, TaskFailure>>
  publish?: (comment: ReviewComment) => Promise<Result<{ url: string }, TaskFailure>>
  /** Also check the problems that other reviewers raised. It uses more of the plan, so the person turns it on. */
  follow?: boolean
  /** Reads the checks of one commit from GitHub. */
  readChecks?: (exec: OnboardExecFn, cwd: string, repository: string, baseRef: string, headSha: string) => Promise<{ checks: ReportedChecks | undefined }>
}): WatchSteps {
  return {
    review: async ({ url, signal, baseRef }) => {
      const ready = await checkReady()
      if (ready._tag === 'Err')
        return err({ _tag: 'Authorization', message: `${ready.error.detail} ${ready.error.remedy}`, beforeStart: true })
      const answer = await runReview({ target: url, post: false, unattended: true, newLines: true, followProblems: follow, signal, env: ready.value.env, cwd })
      if (answer._tag === 'Err')
        return err(toOneLine(answer.error))
      const { headSha, baseSha, renderedMarkdown } = answer.value
      // The next check finds the new target and starts again. A comment must never describe another comparison.
      if (answer.value.baseRef && answer.value.baseRef !== baseRef)
        return err({ _tag: 'Transient', message: `The pull request now targets ${answer.value.baseRef}.` })
      if (answer.value.status === 'no_changes')
        return err({ _tag: 'Permanent', message: 'It changes nothing.' })
      const result = readResult(answer.value)
      return headSha && baseSha && result
        ? ok({ result, headSha, baseSha, body: renderedMarkdown })
        : err({ _tag: 'Permanent', message: 'The review did not say which commit it read.' })
    },
    post: async ({ repository, number, baseRef }, { headSha, body }) => {
      const posted = await publish({ exec, cwd, repository, prNumber: number, headSha, baseRef, body })
      return posted._tag === 'Ok' ? ok({ url: posted.value.url }) : posted
    },
    recheck: async ({ repository, number, headSha, baseRef }, { headline }) => {
      const { checks } = await readChecks(exec, cwd, repository, baseRef, headSha)
      if (!checks || checks.state === 'running')
        return ok(undefined)
      let updated: string | undefined
      const written = await publish({
        exec,
        cwd,
        repository,
        prNumber: number,
        headSha,
        baseRef,
        body: (current) => {
          // Somebody deleted the comment. A bare check result must not bring it back.
          if (current === undefined)
            throw new Error('The comment is gone.')
          updated = updateChecks(current, checks)
          return updated ?? current
        },
      }).catch((error: unknown) => err<TaskFailure>({ _tag: 'Permanent', message: String(error) }))
      return written._tag === 'Ok'
        ? ok({
            outcome: checks.state === 'passed' ? 'clear' : 'look',
            // The comment also counts the optional notes, so take its first line.
            headline: /\*\*(.+?)\*\*/.exec(updated ?? '')?.[1] ?? checksHeadline({ fixed: headline.startsWith('No problems left'), notes: 0 }, checks.state),
          })
        : written
    },
  }
}
