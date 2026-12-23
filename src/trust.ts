import type { UnknownCommit } from './local-origin.ts'
import type { SandboxBackend } from './sandbox.ts'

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
}

export type AccessDecision
  = | { _tag: 'Allowed' }
    /** `setting` is how the person can turn this on in their own profile. */
    | { _tag: 'Refused', reason: string, setting?: string }
/** `chatGptLogin` is a plan login with one more rule: a person must start the review. */
export type ProviderCredential = 'planLogin' | 'chatGptLogin' | 'apiKey' | 'localModel'
export type ProviderAccess = Record<ProviderCredential, AccessDecision>

type Owner = { _tag: 'You' } | { _tag: 'Other', scope: KeyScope, reason: string }

const ALLOWED: AccessDecision = { _tag: 'Allowed' }
const refuse = (reason: string): AccessDecision => ({ _tag: 'Refused', reason })

function findOwner(change: ReviewedChange, person: TrustedPerson): Owner {
  if (change._tag === 'LocalChange') {
    if (!change.unknownCommit)
      return { _tag: 'You' }
    const { sha, tip, foundOn } = change.unknownCommit
    return { _tag: 'Other', scope: 'forks', reason: foundOn
      ? `Commit ${sha.slice(0, 7)} comes from ${foundOn}, which is not your main remote. If you trust everyone who can push there, run git config --add pulldemon.mine ${foundOn}, then try again.`
      : `Pulldemon can't tell where commit ${sha.slice(0, 7)} came from, so it may be someone else's code. If it is all yours, run git config --add pulldemon.mine ${tip}, then try again.` }
  }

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
    return refuse(owner.reason)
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

export function decideProviderAccess({ change, person, machine }: {
  change: ReviewedChange
  person: TrustedPerson
  machine: ReviewMachine
}): ProviderAccess {
  const owner = findOwner(change, person)
  if (owner._tag === 'Other' && machine.sandbox === 'none') {
    const isPullRequest = change._tag === 'PullRequest'
    const never = refuse(`Without the sandbox, Pulldemon reviews only your own changes. ${owner.reason}${isPullRequest ? ' Run the review again without --unsafe-no-sandbox.' : ''}`)
    return { planLogin: never, chatGptLogin: never, apiKey: never, localModel: isPullRequest && change.fork ? never : ALLOWED }
  }
  const planLogin = decidePlanLogin(change, machine, owner)
  return {
    planLogin,
    chatGptLogin: planLogin._tag === 'Allowed' && machine.unattended
      ? refuse('Automatic reviews use Claude, an API key or a model on this machine. OpenAI asks for a key when nobody starts the review.')
      : planLogin,
    apiKey: owner._tag === 'You' || person.allowKeyFor.includes(owner.scope)
      ? ALLOWED
      : { _tag: 'Refused', reason: owner.reason, setting: `To use an API key anyway, add "${owner.scope}" to allowKeyFor in ${person.profilePath}, for example allowKeyFor: [${owner.scope}].` },
    localModel: ALLOWED,
  }
}
