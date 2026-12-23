import type { Scope, Truth, Unknown, Value } from './expression.ts'
import { FILLED, UNKNOWN } from './expression.ts'

/** The moments that a person asks about, in the order they happen to a pull request. */
export type MomentId = 'opened' | 'pushed' | 'draft' | 'ready' | 'fork' | 'bot' | 'comment'

export interface Moment {
  id: MomentId
  question: string
}

export const MOMENTS: Moment[] = [
  { id: 'opened', question: 'Someone on your team opens a pull request' },
  { id: 'pushed', question: 'They push a fix' },
  { id: 'draft', question: 'The pull request is a draft' },
  { id: 'ready', question: 'A draft is marked ready' },
  { id: 'fork', question: 'It comes from a fork' },
  { id: 'bot', question: 'A bot such as Dependabot opens it' },
  { id: 'comment', question: 'Someone with write access asks in a comment' },
]

export const PULL_REQUEST_EVENTS = ['pull_request', 'pull_request_target']
export const COMMENT_EVENTS = ['issue_comment', 'pull_request_review_comment', 'pull_request_review']

/** One GitHub event. The scopes differ in who the person is, such as an owner or a member. */
export interface EventCase {
  event: string
  action?: string
  /** The words that someone writes on the pull request. */
  comment?: string
  bot?: string
  scopes: Scope[]
}

const isRepositoryName = (text: string): Truth => text.includes('/') ? 'maybe' : 'no'
const REPOSITORY: Unknown = { kind: 'unknown', name: 'repository', isFilled: true, isNamedInFile: 'here or elsewhere', equals: isRepositoryName }
/** The branch of the pull request is in this repository, so a name in the file is this one. */
const HEAD_REPOSITORY: Unknown = { ...REPOSITORY, isNamedInFile: 'here' }
const FORK_REPOSITORY: Unknown = { kind: 'unknown', name: 'fork', differsFrom: 'repository', isFilled: true, equals: () => 'no' }
const OWNER: Unknown = { kind: 'unknown', name: 'owner', isFilled: true, isNamedInFile: 'here or elsewhere', equals: text => text.includes('[') ? 'no' : 'maybe' }
const FORK_OWNER: Unknown = { kind: 'unknown', name: 'fork owner', differsFrom: 'owner', isFilled: true, equals: () => 'no' }

const KNOWN_BOTS = /^(?:dependabot|renovate|renovate-bot|github-actions|claude|copilot)$/i
/** A person's name has no brackets, and is not the name of a well-known bot. */
const isPersonName = (text: string): Truth => /[^\w-]/.test(text) || KNOWN_BOTS.test(text) ? 'no' : 'maybe'
const hasPersonName = (text: string): Truth => /[^\w-]/.test(text) || /^(?:dependabot|renovate|github-actions)/i.test(text) ? 'no' : 'maybe'
const PERSON: Unknown = { kind: 'unknown', name: 'person', isFilled: true, equals: isPersonName, contains: hasPersonName }
const STRANGER: Unknown = { ...PERSON, name: 'stranger', differsFrom: 'owner' }

const TEAM = ['OWNER', 'MEMBER', 'COLLABORATOR']
const OUTSIDERS = ['NONE', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR']
/** The last one stands for every bot that the file does not name. */
export const BOTS = ['dependabot[bot]', 'renovate[bot]', 'another-app[bot]']

interface PullRequest {
  isDraft?: boolean
  isFork?: boolean
  bot?: string
}

function repository(isFork = false, name: Unknown = REPOSITORY): Scope {
  return {
    full_name: isFork ? FORK_REPOSITORY : name,
    default_branch: FILLED,
    name: FILLED,
    private: UNKNOWN,
    fork: isFork,
    owner: { login: isFork ? FORK_OWNER : OWNER },
  }
}

function pullRequest(author: Value, association: Value, { isDraft = false, isFork = false }: PullRequest): Value {
  return {
    draft: isDraft,
    state: 'open',
    merged: false,
    number: FILLED,
    title: FILLED,
    body: UNKNOWN,
    labels: UNKNOWN,
    html_url: FILLED,
    user: author,
    author_association: association,
    base: { ref: FILLED, sha: FILLED, repo: repository() },
    head: { ref: FILLED, sha: FILLED, repo: repository(isFork, HEAD_REPOSITORY) },
  }
}

/** Parts of `github.event` that only some events have. */
const NO_EVENT: Scope = { pull_request: null, issue: null, comment: null, review: null, label: null, inputs: null, workflow_run: null }

function scopeOf(event: string, actor: Value, fields: Scope, github: Scope = {}): Scope {
  return {
    github: {
      event_name: event,
      actor,
      triggering_actor: actor,
      repository: REPOSITORY,
      repository_owner: OWNER,
      ref: FILLED,
      ref_name: FILLED,
      sha: FILLED,
      run_id: FILLED,
      workflow: FILLED,
      base_ref: '',
      head_ref: '',
      ...github,
      event: { ...NO_EVENT, repository: repository(), sender: { login: actor, type: 'User' }, ...fields },
    },
    inputs: null,
    vars: UNKNOWN,
    // The file names a secret because it is there.
    secrets: FILLED,
  }
}

function pullRequestScopes(event: string, action: string, options: PullRequest): Scope[] {
  const associations = options.isFork ? OUTSIDERS : options.bot ? ['NONE', 'CONTRIBUTOR'] : TEAM
  return associations.map((association) => {
    const actor: Value = options.bot ?? (options.isFork ? STRANGER : PERSON)
    const author: Value = { login: actor, type: options.bot ? 'Bot' : 'User' }
    return scopeOf(event, actor, { action, number: FILLED, sender: author, pull_request: pullRequest(author, association, options) }, { base_ref: FILLED, head_ref: FILLED })
  })
}

function commentScopes(event: string, body: Value, isFork: boolean): Scope[] {
  return TEAM.map((association) => {
    const writer: Value = { login: PERSON, type: 'User' }
    const said: Value = { body, user: writer, author_association: association, id: FILLED, state: 'commented' }
    const author: Value = { login: isFork ? STRANGER : UNKNOWN, type: UNKNOWN }
    if (event === 'issue_comment') {
      const issue: Value = { number: FILLED, state: 'open', title: FILLED, body: UNKNOWN, user: author, labels: UNKNOWN, html_url: FILLED, pull_request: { url: FILLED, html_url: FILLED } }
      return scopeOf(event, PERSON, { action: 'created', comment: said, issue })
    }
    const isReview = event === 'pull_request_review'
    return scopeOf(event, PERSON, { action: isReview ? 'submitted' : 'created', [isReview ? 'review' : 'comment']: said, pull_request: pullRequest(author, UNKNOWN, { isFork }) }, { base_ref: FILLED, head_ref: FILLED })
  })
}

/** The same people in a repository that every name in the file is, or that none is. */
export function inRepository(scopes: Scope[], isNamed: boolean): Scope[] {
  const equals = (): Truth => isNamed ? 'yes' : 'no'
  const [name, owner]: Unknown[] = [{ kind: 'unknown', name: 'repository', isFilled: true, equals }, { kind: 'unknown', name: 'owner', isFilled: true, equals }]
  return scopes.map((scope) => {
    const github = scope.github as Scope
    const event = github.event as Scope
    return { ...scope, github: { ...github, repository: name!, repository_owner: owner!, event: { ...event, repository: { ...event.repository as Scope, full_name: name!, owner: { login: owner! } } } } }
  })
}

const PULL_REQUEST_MOMENTS: Record<Exclude<MomentId, 'comment'>, [actions: string[], options: PullRequest[]]> = {
  opened: [['opened'], [{}]],
  pushed: [['synchronize'], [{}]],
  draft: [['opened', 'synchronize'], [{ isDraft: true }]],
  ready: [['ready_for_review'], [{}]],
  // A fork or a bot also pushes, and its draft becomes ready.
  fork: [['opened', 'synchronize', 'ready_for_review'], [{ isFork: true }]],
  bot: [['opened', 'synchronize', 'ready_for_review'], BOTS.map(bot => ({ bot }))],
}

/** Comments on a pull request, in the conversation, on a line or with a review. A body can be unknown. */
export function commentEvents(body: string | Unknown, isFork = false): EventCase[] {
  return COMMENT_EVENTS.map(event => ({
    event,
    action: event === 'pull_request_review' ? 'submitted' : 'created',
    ...typeof body === 'string' && { comment: body },
    scopes: commentScopes(event, body, isFork),
  }))
}

export function eventsFor(moment: Exclude<MomentId, 'comment'>, bots = BOTS): EventCase[] {
  const [actions, usual] = PULL_REQUEST_MOMENTS[moment]
  const options = moment === 'bot' ? bots.map(bot => ({ bot })) : usual
  const cases: EventCase[] = PULL_REQUEST_EVENTS.flatMap(event => actions.flatMap(action => options.map((option: PullRequest) => ({
    event,
    action,
    ...option.bot && { bot: option.bot },
    scopes: pullRequestScopes(event, action, option),
  }))))
  if (moment === 'pushed' || moment === 'draft')
    cases.push({ event: 'push', scopes: [scopeOf('push', PERSON, {})] })
  return cases
}

/** Every pull request event that the file lists, with nothing known about the person, the draft or the label. */
export function anyEvent(event: string, action: string | undefined): Scope[] {
  const label: Value = { name: UNKNOWN }
  if (PULL_REQUEST_EVENTS.includes(event)) {
    return [true, false].flatMap(isDraft => [{}, { isFork: true }, { bot: BOTS[0]! }, { bot: BOTS[2]! }].flatMap(option => pullRequestScopes(event, action ?? 'opened', { ...option, isDraft }).map((scope) => {
      const github = scope.github as Scope
      return { ...scope, github: { ...github, event: { ...github.event as Scope, label: action === 'labeled' || action === 'unlabeled' ? label : null, pull_request: { ...(github.event as Scope).pull_request as Scope, state: UNKNOWN, merged: UNKNOWN } } } }
    })))
  }
  return []
}

/** The same event with real values, to see which runs share a name. */
export function exampleScope(event: string, pull: number, run: number): Scope {
  const head = `fix-${pull}`
  const isPullRequest = PULL_REQUEST_EVENTS.includes(event)
  const isComment = COMMENT_EVENTS.includes(event)
  const isOnPullRequest = isPullRequest || (isComment && event !== 'issue_comment')
  const isOnBase = event === 'pull_request_target' || event === 'issue_comment'
  const ref = event === 'push' ? `refs/heads/${head}` : isOnBase ? 'refs/heads/main' : `refs/pull/${pull}/merge`
  const url = `https://github.com/acme/app/pull/${pull}`
  const person: Value = { login: 'octocat', type: 'User', id: 1 }
  const pullRequest: Value = {
    number: pull,
    id: 1000 + pull,
    node_id: `PR_${pull}`,
    title: UNKNOWN,
    html_url: url,
    url,
    draft: false,
    user: person,
    head: { ref: head, sha: `head${pull}${run}`, label: `acme:${head}`, repo: { full_name: 'acme/app', owner: person } },
    base: { ref: 'main', sha: 'base', repo: { full_name: 'acme/app', owner: person } },
  }
  return {
    github: {
      event_name: event,
      workflow: 'workflow',
      workflow_ref: 'acme/app/.github/workflows/claude.yml@refs/heads/main',
      repository: 'acme/app',
      repository_owner: 'acme',
      job: 'job',
      actor: 'octocat',
      triggering_actor: 'octocat',
      run_id: 10 * pull + run,
      run_number: 10 * pull + run,
      run_attempt: 1,
      ref,
      ref_name: ref.replace(/^refs\/(?:heads\/|pull\/)/, ''),
      sha: isOnBase ? 'base' : `sha${pull}${run}`,
      head_ref: isOnPullRequest ? head : '',
      base_ref: isOnPullRequest ? 'main' : '',
      event: {
        ...NO_EVENT,
        action: isPullRequest ? 'synchronize' : isComment ? 'created' : null,
        number: isPullRequest ? pull : null,
        after: `head${pull}${run}`,
        repository: { full_name: 'acme/app', name: 'app', owner: person },
        sender: person,
        pull_request: isOnPullRequest ? pullRequest : null,
        issue: event === 'issue_comment' ? { number: pull, html_url: url, id: 1000 + pull, node_id: `I_${pull}`, pull_request: { url, html_url: url } } : null,
        comment: isComment && event !== 'pull_request_review' ? { id: 100 * pull + run, body: 'Thanks', user: person } : null,
        review: event === 'pull_request_review' ? { id: 100 * pull + run, body: 'Thanks', user: person } : null,
      },
    },
    inputs: null,
    vars: UNKNOWN,
    secrets: FILLED,
  }
}
