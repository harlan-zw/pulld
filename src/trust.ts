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
}

export type AccessDecision
  = | { _tag: 'Allowed' }
    /**
     * `next` holds exact next steps that replace all other advice. `setting` is how the person can turn
     * this on in their own profile.
     */
    | { _tag: 'Refused', reason: string, next?: string, setting?: string }
export type ProviderCredential = 'planLogin' | 'apiKey' | 'localModel'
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
  // Bubblewrap can mount the login file alone. The other sandboxes cannot yet.
  return machine.sandbox === 'bwrap' ? ALLOWED : refuse('Pulldemon can use your own login only on Linux for now.')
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
    return { planLogin: never, apiKey: never, localModel: isPullRequest && change.fork ? never : ALLOWED }
  }
  return {
    planLogin: decidePlanLogin(change, machine, owner),
    apiKey: owner._tag === 'You' || person.allowKeyFor.includes(owner.scope)
      ? ALLOWED
      : { ...refuseFor(owner), setting: `To use an API key anyway, add "${owner.scope}" to allowKeyFor in ${person.profilePath}, for example allowKeyFor: [${owner.scope}].` },
    localModel: ALLOWED,
  }
}

type DaemonJob = Pick<JobSpec, 'trustTier' | 'metadata'> & { repo?: Pick<JobSpec['repo'], 'prNumber' | 'headSha'> }

/** The owner's own settings, from the profile on the machine. No repository can change them. */
export interface DaemonLoginSettings {
  /** Accounts whose changes count as ones from outside. */
  planLoginNotFor?: readonly string[]
  /** True when a label from a maintainer lets the plan login review that one commit from outside. */
  planLoginForLabeledChanges?: boolean
}

/**
 * True when only people and apps that can push to the repository wrote this. A trusted job never comes from a fork.
 * A workflow on `pull_request_target` marks all its jobs as untrusted, so the Action also says where the head branch is.
 */
function isFromInside({ trustTier, metadata, repo }: DaemonJob, notFor: readonly string[]): boolean {
  if (trustTier !== 'trusted' && metadata?.headInRepository !== true)
    return false
  if (notFor.length === 0 || (trustTier === 'trusted' && repo?.prNumber === undefined))
    return true
  const author = metadata?.changeAuthor
  // Without a name, nobody can say that the owner allows this account.
  return typeof author === 'string' && !notFor.some(login => login.toLowerCase() === author.toLowerCase())
}

/** Which credentials of its owner the daemon may spend on this job. */
export function decideDaemonAccess(job: DaemonJob, { planLoginNotFor = [], planLoginForLabeledChanges = false }: DaemonLoginSettings): ProviderAccess {
  // The label counts for the commit that had it, and for no other one.
  const isLabeled = planLoginForLabeledChanges && job.repo?.headSha !== undefined && job.metadata?.labeledHeadSha === job.repo.headSha
  return {
    planLogin: isLabeled || isFromInside(job, planLoginNotFor)
      ? ALLOWED
      : refuse(planLoginForLabeledChanges
          ? 'This change is from outside. A maintainer can add the label pulld:review again to have this commit reviewed.'
          : 'This change is from outside, and this machine reviews outside changes only with an API key or a local model.'),
    apiKey: ALLOWED,
    localModel: ALLOWED,
  }
}
