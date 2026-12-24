import type { UnknownCommit } from './local-origin.ts'
import type { JobSpec } from './protocol.ts'
import type { SandboxBackend } from './sandbox.ts'
import { isSafeInCommand, MAX_NEW_COMMITS } from './local-origin.ts'

/**
 * The only file that decides which of a person's credentials may review a change.
 * Every review route asks here first. No other code may decide to use or mount a login.
 *
 * | Whose change                    | Plan login | API key           | Local model |
 * | ------------------------------- | ---------- | ----------------- | ----------- |
 * | Your own edits                  | yes        | yes               | yes         |
 * | Your pull request, or `mine`    | yes        | yes               | yes         |
 * | A teammate's                    | no         | if you turn it on | yes         |
 * | A bot's                         | no         | if you turn it on | yes         |
 * | A fork                          | never      | if you turn it on | yes         |
 *
 * The daemon works for a whole repository, so it has its own rule: `decideDaemonAccess`.
 *
 * The caller must keep one more promise that this file cannot see. An agent provider may use a login
 * only when the reviewer's own tools cannot read it, and a test proves that before each review.
 * A login enters the sandbox only for a reviewer with no shell.
 * Without a sandbox, a review spends a login or a key only on the person's own changes.
 */

/** Whose changes an API key may review, besides your own. */
export const KEY_SCOPES = ['teammates', 'bots', 'forks'] as const
export type KeyScope = (typeof KEY_SCOPES)[number]

export type ReviewedChange
  = | {
    _tag: 'LocalChange'
    /** Present when Git cannot show that every commit is the person's own, or is on the main remote. */
    unknownCommit?: UnknownCommit
  }
  | {
    _tag: 'PullRequest'
    fork: boolean
    publicRepo: boolean
    author?: { id: number, login: string, bot: boolean }
  }

/** Who runs the review. Settings come from their own profile file, never from the repository. */
export interface TrustedPerson {
  /** Numeric id of the account that GitHub CLI is signed in to. */
  id?: number
  /** Numeric ids of the accounts in `mine`. */
  mineIds: readonly number[]
  mineOnPublicRepos: boolean
  allowKeyFor: readonly KeyScope[]
  /** Named in messages, so a person knows which file to edit. */
  profilePath: string
}

export interface ReviewMachine {
  sandbox: SandboxBackend
  ci: boolean
  root: boolean
  /** True when a program started the review, such as `pulldemon watch`. */
  unattended?: boolean
  mac?: boolean
}

export type AccessDecision
  = | { _tag: 'Allowed' }
    /**
     * `next` holds exact next steps that replace all other advice. `setting` is how the person can turn
     * this on in their own profile.
     */
    | { _tag: 'Refused', reason: string, next?: string, setting?: string }
/** `chatGptLogin` is a plan login with one more rule: a person must start the review. */
export type ProviderCredential = 'planLogin' | 'chatGptLogin' | 'apiKey' | 'localModel'
export type ProviderAccess = Record<ProviderCredential, AccessDecision>

type Owner = { _tag: 'You' } | {
  _tag: 'Other'
  scope: KeyScope
  reason: string
  /** Shown below the reason. */
  detail?: string
  /** What the person can do, when only the person can say whose change this is. */
  next?: string
}

const ALLOWED: AccessDecision = { _tag: 'Allowed' }
const refuse = (reason: string): AccessDecision => ({ _tag: 'Refused', reason })
function refuseFor({ reason, detail, next }: Extract<Owner, { _tag: 'Other' }>): Extract<AccessDecision, { _tag: 'Refused' }> {
  return { _tag: 'Refused', reason, ...(next ? { next: [detail, next].filter(Boolean).join('\n\n') } : {}) }
}

/** Says which commits these are, and gives the one command that states they are fine. */
function describeUnknown({ tip, count, first, foundOn }: UnknownCommit): Extract<Owner, { _tag: 'Other' }> {
  const branch = foundOn !== undefined && isSafeInCommand(foundOn) ? foundOn : undefined
  const origin = branch ? `from ${branch}, which is not your main remote.` : 'that you may not have written.'
  const reason = count === undefined
    ? 'This change has commits that Pulldemon could not count, and that you may not have written. The newest is:'
    : count > MAX_NEW_COMMITS
      ? `This change has more than ${MAX_NEW_COMMITS.toLocaleString('en-US')} commits ${origin} The newest is:`
      : count > 1
        ? `This change has ${count} commits ${origin} The first is:`
        : `This change has a commit ${origin}`
  return {
    _tag: 'Other',
    scope: 'forks',
    reason,
    detail: `  ${first}`,
    next: /^[0-9a-f]{40,64}$/.test(tip)
      ? `If you have read this code${branch ? ', and trust everyone who can push there' : ' and trust it'}, run this, then try again:\n  git config --add pulldemon.trust ${branch ?? tip}`
      : 'Pulldemon could not find this commit. Check the name, then try again.',
  }
}

function findOwner(change: ReviewedChange, person: TrustedPerson): Owner {
  if (change._tag === 'LocalChange')
    return change.unknownCommit ? describeUnknown(change.unknownCommit) : { _tag: 'You' }

  const { author } = change
  if (change.fork)
    return { _tag: 'Other', scope: 'forks', reason: 'This pull request comes from a fork. Pulldemon never uses your own login for a fork.' }
  if (author && author.id === person.id)
    return { _tag: 'You' }
  const scope = author?.bot ? 'bots' : 'teammates'
  if (author && person.mineIds.includes(author.id)) {
    // Strangers can write the issues that an agent works from, so its pull request can carry their text.
    return change.publicRepo && !person.mineOnPublicRepos
      ? { _tag: 'Other', scope, reason: `${author.login} is in your "mine" list, but this repo is public, so strangers can steer what it writes. To allow it anyway, add "mineOnPublicRepos: true" to ${person.profilePath}.` }
      : { _tag: 'You' }
  }
  if (person.id === undefined)
    return { _tag: 'Other', scope, reason: 'GitHub did not say who you are, so Pulldemon can\'t tell if this pull request is yours. Run gh auth login, then try again.' }
  return { _tag: 'Other', scope, reason: `${author?.login ?? 'Someone else'} opened this pull request. Pulldemon uses your own login only for your own changes.` }
}

function decidePlanLogin(change: ReviewedChange, machine: ReviewMachine, owner: Owner): AccessDecision {
  if (owner._tag === 'Other')
    return refuseFor(owner)
  if (machine.ci)
    return refuse('This is a CI job. Pulldemon uses your own login only on your own machine.')
  if (machine.root)
    return refuse('Pulldemon is running as root. Run it as your normal user to use your own login.')
  if (machine.sandbox === 'none') {
    return change._tag === 'LocalChange'
      ? ALLOWED
      : refuse('Pulldemon does not use your own login for a pull request without the sandbox. Run the review again without --unsafe-no-sandbox.')
  }
  // Bubblewrap holds the login file alone. Seatbelt opens the Keychain to Apple's `security` program alone.
  return machine.sandbox === 'docker'
    ? refuse('Pulldemon cannot use your own login in Docker. Run the review without --sandbox docker.')
    : ALLOWED
}

/** The extra rules for a ChatGPT login, when a plan login may review the change. */
function decideChatGptLogin(machine: ReviewMachine): AccessDecision {
  if (machine.mac)
    return refuse('Pulldemon cannot use your ChatGPT login on a Mac yet. Use Claude Code or a local model.')
  return machine.unattended
    ? refuse('Automatic reviews use Claude, an API key or a model on this machine. OpenAI asks for a key when nobody starts the review.')
    : ALLOWED
}

export function decideProviderAccess({ change, person, machine }: {
  change: ReviewedChange
  person: TrustedPerson
  machine: ReviewMachine
}): ProviderAccess {
  const owner = findOwner(change, person)
  if (owner._tag === 'Other' && machine.sandbox === 'none') {
    const isPullRequest = change._tag === 'PullRequest'
    const again = 'Run the review again without --unsafe-no-sandbox.'
    // Never offer to trust the change here. An agent without a sandbox would run it in the person's own home folder.
    const never = isPullRequest
      ? refuse(`Without the sandbox, Pulldemon reviews only your own changes. ${owner.reason} ${again}`)
      : refuseFor({ ...owner, reason: `Without the sandbox, Pulldemon reviews only your own changes. ${owner.reason}`, next: again })
    return { planLogin: never, chatGptLogin: never, apiKey: never, localModel: isPullRequest && change.fork ? never : ALLOWED }
  }
  const planLogin = decidePlanLogin(change, machine, owner)
  return {
    planLogin,
    chatGptLogin: planLogin._tag === 'Allowed' ? decideChatGptLogin(machine) : planLogin,
    apiKey: owner._tag === 'You' || person.allowKeyFor.includes(owner.scope)
      ? ALLOWED
      : { ...refuseFor(owner), setting: `To use an API key anyway, add "${owner.scope}" to allowKeyFor in ${person.profilePath}, for example allowKeyFor: [${owner.scope}].` },
    localModel: ALLOWED,
  }
}

type DaemonJob = Pick<JobSpec, 'trustTier' | 'metadata'> & Partial<Pick<JobSpec, 'repo' | 'trigger'>>

const normalizeLogin = (login: string): string => login.trim().toLowerCase().replace(/\[bot\]$/, '')

/** Nobody could say where a change comes from. A person can fix each of these, so the check is red, and not grey. */
export const UNKNOWN_ORIGIN = {
  oldAction: 'The Pulldemon Action in this repository is too old to say where this change comes from. Update it to get a review.',
  noAnswer: 'Pulldemon does not know where this change comes from. Try again, or give this machine an API key or a local model.',
  noAuthor: 'Pulldemon does not know who wrote this change, and this machine does not work on the changes of everybody. Try again, or give this machine an API key or a local model.',
} as const

/** Why the daemon may not spend the plan login of its owner on this job. Undefined when it may. */
function refusePlanLogin({ trustTier, metadata, repo, trigger }: DaemonJob, notFor: readonly string[]): string | undefined {
  const { changeFromInside, changeAuthors } = metadata ?? {}
  if (changeFromInside === undefined) {
    // Nobody else's text is in such a run. An older Action does not say where any other job comes from.
    const isOwnRun = trustTier === 'trusted' && repo?.prNumber === undefined && repo?.issueNumber === undefined && trigger !== 'ci_failure'
    return isOwnRun ? undefined : UNKNOWN_ORIGIN.oldAction
  }
  if (changeFromInside === null)
    return UNKNOWN_ORIGIN.noAnswer
  if (changeFromInside !== true)
    return 'This change is from outside. This machine works on such a change only with an API key or a local model.'
  if (notFor.length === 0)
    return undefined
  if (!Array.isArray(changeAuthors))
    return UNKNOWN_ORIGIN.noAuthor
  // A list without the "[bot]" of an app counts too, because the owner means that account.
  const listed = new Set(notFor.map(normalizeLogin))
  const author = changeAuthors.find(login => typeof login === 'string' && listed.has(normalizeLogin(login)))
  return typeof author === 'string'
    ? `This machine works on changes from ${author.replace(/[^\w[\]-]/g, '')} only with an API key or a local model.`
    : undefined
}

/** The owner's own settings, from the profile on the machine. No repository can change them. */
export interface DaemonLoginSettings {
  /** Accounts whose changes count as ones from outside. */
  planLoginNotFor?: readonly string[]
  /** True when a label from a maintainer lets the plan login review that one commit. */
  planLoginForLabeledChanges?: boolean
}

/** Which credentials of its owner the daemon may spend on this job. */
export function decideDaemonAccess(job: DaemonJob, { planLoginNotFor = [], planLoginForLabeledChanges = false }: DaemonLoginSettings): ProviderAccess {
  // The label counts for a review of the commit that had it, and for nothing else.
  const isLabeled = planLoginForLabeledChanges && job.trigger === 'pr_review' && job.repo !== undefined && job.metadata?.labeledCommit === job.repo.headSha
  const reason = isLabeled ? undefined : refusePlanLogin(job, planLoginNotFor)
  const isFromOutside = reason !== undefined && !Object.values<string>(UNKNOWN_ORIGIN).includes(reason)
  const next = isFromOutside && planLoginForLabeledChanges && job.trigger === 'pr_review' && job.metadata?.labeledCommit !== undefined ? ' A maintainer can allow it for this commit: add the label pulld:review, or take it off and add it again.' : ''
  const planLogin = reason === undefined ? ALLOWED : refuse(`${reason}${next}`)
  // The ChatGPT login is a plan of the owner too.
  return { planLogin, chatGptLogin: planLogin, apiKey: ALLOWED, localModel: ALLOWED }
}
