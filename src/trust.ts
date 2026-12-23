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
 * The caller must keep one more promise that this file cannot see. A login enters the sandbox only
 * for a reviewer with no shell, and only after its path guard refused a test path.
 */

/** Whose changes an API key may review, besides your own. */
export const KEY_SCOPES = ['teammates', 'bots', 'forks'] as const
export type KeyScope = (typeof KEY_SCOPES)[number]

export type ReviewedChange
  = | {
    _tag: 'LocalChange'
    /** Local branch under review. Absent when the commit is not on one. */
    branch?: string
    /** `branch.<name>.remote` and `branch.<name>.merge`. Absent when Git has none. */
    remote?: string
    mergeRef?: string
    /** Git's own log says that this branch received a GitHub pull request ref. */
    fetchedFromPullRequest: boolean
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

export type AccessDecision = { _tag: 'Allowed' } | { _tag: 'Refused', reason: string }
/** `chatGptLogin` is a plan login with one more rule: a person must start the review. */
export type ProviderCredential = 'planLogin' | 'chatGptLogin' | 'apiKey' | 'localModel'
export type ProviderAccess = Record<ProviderCredential, AccessDecision>

type Owner = { _tag: 'You' } | { _tag: 'Other', scope: KeyScope, reason: string }

const ALLOWED: AccessDecision = { _tag: 'Allowed' }
const refuse = (reason: string): AccessDecision => ({ _tag: 'Refused', reason })

function findOwner(change: ReviewedChange, person: TrustedPerson): Owner {
  if (change._tag === 'LocalChange') {
    const fromPullRequest = change.fetchedFromPullRequest || change.mergeRef?.startsWith('refs/pull/')
    const fromOtherRemote = change.remote !== undefined && change.remote !== 'origin' && change.remote !== '.'
    if (change.branch && !fromPullRequest && !fromOtherRemote)
      return { _tag: 'You' }
    const origin = change.branch
      ? `The branch ${change.branch} came from ${fromPullRequest ? 'a pull request' : 'another remote'}`
      : 'This commit is not on a local branch'
    return { _tag: 'Other', scope: 'forks', reason: `${origin}, so it may hold someone else's code. If it is all yours, run git switch -c my-change, then try again.` }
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
  // Bubblewrap can mount the login file alone. The other sandboxes cannot yet.
  return machine.sandbox === 'bwrap' ? ALLOWED : refuse('Pulldemon can use your own login only on Linux for now.')
}

export function decideProviderAccess({ change, person, machine }: {
  change: ReviewedChange
  person: TrustedPerson
  machine: ReviewMachine
}): ProviderAccess {
  if (change._tag === 'PullRequest' && change.fork && machine.sandbox === 'none') {
    const never = refuse('This pull request comes from a fork, so it needs the sandbox. Run the review again without --unsafe-no-sandbox.')
    return { planLogin: never, chatGptLogin: never, apiKey: never, localModel: never }
  }
  const owner = findOwner(change, person)
  const planLogin = decidePlanLogin(change, machine, owner)
  return {
    planLogin,
    chatGptLogin: planLogin._tag === 'Allowed' && machine.unattended
      ? refuse('Automatic reviews use Claude, an API key or a model on this machine. OpenAI asks for a key when nobody starts the review.')
      : planLogin,
    apiKey: owner._tag === 'You' || person.allowKeyFor.includes(owner.scope)
      ? ALLOWED
      : refuse(`An API key reviews changes from ${owner.scope} only after you turn it on. Add "allowKeyFor: [${owner.scope}]" to ${person.profilePath}.`),
    localModel: ALLOWED,
  }
}
