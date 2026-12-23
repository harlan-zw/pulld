import type { Scope, Unknown, Value } from './expression.ts'
import { UNKNOWN } from './expression.ts'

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

/** One GitHub event that a moment sends. The scopes differ in who the person is, such as an owner or a member. */
export interface EventCase {
  event: string
  action?: string
  /** The words that someone writes on the pull request. */
  comment?: string
  scopes: Scope[]
}

// People write the name of their own repository in a condition, so a name in the file is this repository.
const REPOSITORY: Unknown = { kind: 'unknown', name: 'this repository', is: text => text.includes('/'), isFilled: true }
const FORK_REPOSITORY: Unknown = { kind: 'unknown', name: 'the fork', not: () => true, isFilled: true }
const PERSON: Unknown = { kind: 'unknown', name: 'the person', isFilled: true, not: text => /bot(?:\[bot\])?$|\[bot\]$|^(?:renovate|github-actions|claude)$/i.test(text) }
const TEAM = ['OWNER', 'MEMBER', 'COLLABORATOR']
const OUTSIDERS = ['NONE', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR']
const BOTS = ['NONE', 'CONTRIBUTOR']
const BOT = 'dependabot[bot]'
/** The file names a secret because it is there. */
const SECRETS: Unknown = { kind: 'unknown', isFilled: true }

interface PullRequest {
  isDraft?: boolean
  isFork?: boolean
  isBot?: boolean
}

const OWNER: Unknown = { kind: 'unknown', name: 'the owner', is: text => text !== '', isFilled: true }
const FORK_OWNER: Unknown = { kind: 'unknown', name: 'the owner of the fork', not: () => true, isFilled: true }

function repository(isFork = false): Scope {
  return {
    full_name: isFork ? FORK_REPOSITORY : REPOSITORY,
    default_branch: UNKNOWN,
    name: UNKNOWN,
    private: UNKNOWN,
    fork: isFork,
    owner: { login: isFork ? FORK_OWNER : OWNER },
  }
}

function pullRequestScope(event: string, action: string, association: string, { isDraft = false, isFork = false, isBot = false }: PullRequest): Scope {
  const author: Value = { login: isBot ? BOT : PERSON, type: isBot ? 'Bot' : 'User' }
  return {
    github: {
      event_name: event,
      actor: isBot ? BOT : PERSON,
      triggering_actor: isBot ? BOT : PERSON,
      repository: REPOSITORY,
      repository_owner: OWNER,
      base_ref: UNKNOWN,
      head_ref: UNKNOWN,
      ref: UNKNOWN,
      event: {
        action,
        number: UNKNOWN,
        repository: repository(),
        sender: author,
        issue: null,
        comment: null,
        review: null,
        inputs: null,
        workflow_run: null,
        label: null,
        pull_request: {
          draft: isDraft,
          state: 'open',
          merged: false,
          number: SECRETS,
          title: UNKNOWN,
          body: UNKNOWN,
          labels: UNKNOWN,
          user: author,
          author_association: association,
          base: { ref: UNKNOWN, sha: UNKNOWN, repo: repository() },
          head: { ref: UNKNOWN, sha: UNKNOWN, repo: repository(isFork) },
        },
      },
    },
    inputs: null,
    secrets: SECRETS,
  }
}

function commentScope(body: string, association: string): Scope {
  const author: Value = { login: PERSON, type: 'User' }
  return {
    github: {
      event_name: 'issue_comment',
      actor: PERSON,
      triggering_actor: PERSON,
      repository: REPOSITORY,
      repository_owner: OWNER,
      base_ref: '',
      head_ref: '',
      ref: UNKNOWN,
      event: {
        action: 'created',
        repository: repository(),
        sender: author,
        pull_request: null,
        review: null,
        workflow_run: null,
        inputs: null,
        comment: { body, user: author, author_association: association, id: UNKNOWN },
        issue: { number: UNKNOWN, state: 'open', title: UNKNOWN, body: UNKNOWN, user: UNKNOWN, labels: UNKNOWN, pull_request: { url: UNKNOWN } },
      },
    },
    inputs: null,
    secrets: SECRETS,
  }
}

function pushScope(): Scope {
  return {
    github: {
      event_name: 'push',
      actor: PERSON,
      triggering_actor: PERSON,
      repository: REPOSITORY,
      repository_owner: OWNER,
      base_ref: '',
      head_ref: '',
      ref: UNKNOWN,
      event: { repository: repository(), sender: { login: PERSON, type: 'User' }, pull_request: null, issue: null, comment: null, review: null },
    },
    inputs: null,
    secrets: SECRETS,
  }
}

const PULL_REQUEST_MOMENTS: Record<Exclude<MomentId, 'comment'>, [action: string, pullRequest: PullRequest]> = {
  opened: ['opened', {}],
  pushed: ['synchronize', {}],
  draft: ['opened', { isDraft: true }],
  ready: ['ready_for_review', {}],
  fork: ['opened', { isFork: true }],
  bot: ['opened', { isBot: true }],
}

export function eventsFor(moment: MomentId, comment: string): EventCase[] {
  if (moment === 'comment')
    return [{ event: 'issue_comment', action: 'created', comment, scopes: TEAM.map(association => commentScope(comment, association)) }]
  const [action, pullRequest] = PULL_REQUEST_MOMENTS[moment]
  const associations = pullRequest.isFork ? OUTSIDERS : pullRequest.isBot ? BOTS : TEAM
  const cases: EventCase[] = ['pull_request', 'pull_request_target'].map(event => ({
    event,
    action,
    scopes: associations.map(association => pullRequestScope(event, action, association, pullRequest)),
  }))
  if (moment === 'pushed')
    cases.push({ event: 'push', scopes: [pushScope()] })
  return cases
}
