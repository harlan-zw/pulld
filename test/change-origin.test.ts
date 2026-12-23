import type { JsonObject } from '../src/types.ts'
import { describe, expect, it } from 'vitest'
import { readChangeOrigin } from '../src/change-origin.ts'
import { ok } from '../src/types.ts'

const inside = { id: 1, full_name: 'acme/app' }
const fork = { id: 2, full_name: 'visitor/app' }
const user = (login: string) => ({ login, type: login.endsWith('[bot]') ? 'Bot' : 'User' })
const pull = (repo: JsonObject | null, author = 'ana') => ({ number: 7, user: user(author), head: { repo } })
const comment = (login: string) => ({ comment: { user: user(login), author_association: login === 'visitor' ? 'NONE' : 'MEMBER' } })
const issue = (login: string) => ({ issue: { number: 9, user: user(login), author_association: login === 'visitor' ? 'NONE' : 'MEMBER' } })

/** `live` is what GitHub says about pull request 7 when the event does not hold it. */
function read(eventName: string, event: JsonObject, prNumber: number | undefined, live?: JsonObject, labels: JsonObject[] = []) {
  return readChangeOrigin({
    eventName,
    event: { repository: inside, ...event },
    repository: 'acme/app',
    owner: 'acme',
    repoPath: '/repos/acme/app',
    prNumber,
    headSha: 'a'.repeat(40),
    isOwnComment: comment => (comment.user as JsonObject).login === 'github-actions[bot]',
    github: {
      paginate: async () => ok({ items: labels, truncated: false }),
      request: async (_access, path) => {
        if (path.endsWith('/permission'))
          return ok({ status: 200, headers: new Headers(), data: { permission: path.includes('/visitor/') ? 'read' : 'write' } }) as never
        const reads = path.endsWith(`/commits/${'c'.repeat(40)}/pulls`) ? [live ?? null] : live
        return live && (path.endsWith('/pulls/7') || Array.isArray(reads)) ? ok({ status: 200, headers: new Headers(), data: reads }) as never : { _tag: 'Err', error: { _tag: 'Transient', message: 'No answer.' } } as never
      },
    },
  })
}

describe('readChangeOrigin', () => {
  const failed = (change: JsonObject): JsonObject => ({ workflow_run: { event: 'pull_request', head_repository: inside, pull_requests: [{ number: 7 }], actor: user('ana'), triggering_actor: user('ana'), ...change } })
  it.each([
    // Pull requests
    ['a branch of the repository', 'pull_request', { action: 'opened', sender: user('ana'), pull_request: pull(inside) }, 7, undefined, true, ['ana']],
    ['a branch of a bot that a person opens again', 'pull_request_target', { action: 'reopened', sender: user('ana'), pull_request: pull(inside, 'renovate[bot]') }, 7, undefined, true, ['renovate[bot]', 'ana']],
    ['a branch that a bot labels', 'pull_request', { action: 'labeled', sender: user('helper[bot]'), label: { name: 'pulld:repair' }, pull_request: pull(inside) }, 7, undefined, true, ['ana', 'helper[bot]']],
    ['a fork', 'pull_request_target', { action: 'opened', pull_request: pull(fork, 'visitor') }, 7, undefined, false, ['visitor']],
    ['another repository with the old name', 'pull_request_target', { action: 'opened', pull_request: pull({ ...inside, id: 9 }) }, 7, undefined, false, ['ana']],
    ['another pull request than the one in the event', 'pull_request_target', { action: 'opened', pull_request: { ...pull(inside), number: 8 } }, 7, pull(fork, 'visitor'), false, ['visitor']],
    ['a rerun after the fork is gone', 'check_run', { action: 'rerequested' }, 7, pull(null, 'visitor'), false, ['visitor']],
    ['a rerun when GitHub does not answer', 'check_run', { action: 'rerequested' }, 7, undefined, null, null],
    // Comments and reviews
    ['a command of a member on a fork', 'issue_comment', { action: 'created', ...issue('visitor'), ...comment('ana') }, 7, pull(fork, 'visitor'), false, ['visitor', 'ana']],
    ['a command of a member on a branch', 'issue_comment', { action: 'created', ...issue('ana'), ...comment('ben') }, 7, pull(inside), true, ['ana', 'ben']],
    ['a question of a visitor on a branch', 'issue_comment', { action: 'created', ...issue('ana'), ...comment('visitor') }, 7, pull(inside), false, ['ana', 'visitor']],
    ['a box in our own comment that a member ticks', 'issue_comment', { action: 'edited', sender: user('ana'), ...issue('ana'), ...comment('github-actions[bot]') }, 7, pull(inside), true, ['ana', 'github-actions[bot]']],
    ['a comment of a visitor that a member corrects', 'issue_comment', { action: 'edited', sender: user('ana'), ...issue('ana'), ...comment('visitor') }, 7, pull(inside), false, ['ana', 'visitor']],
    ['a comment of another bot that a member corrects', 'issue_comment', { action: 'edited', sender: user('ana'), ...issue('ana'), ...comment('helper[bot]') }, 7, pull(inside), false, ['ana', 'helper[bot]']],
    ['a comment of a member that the member corrects', 'issue_comment', { action: 'edited', sender: user('ana'), ...issue('ana'), ...comment('ana') }, 7, pull(inside), true, ['ana']],
    ['a review of a visitor on a branch', 'pull_request_review', { action: 'submitted', review: { user: user('visitor'), author_association: 'NONE' }, pull_request: pull(inside) }, 7, undefined, false, ['ana', 'visitor']],
    // Failed runs
    ['a failed run of a branch', 'workflow_run', failed({ actor: user('renovate[bot]') }), undefined, pull(inside, 'renovate[bot]'), true, ['renovate[bot]', 'ana']],
    ['a failed run of a branch of a bot that a person opened again', 'workflow_run', failed({}), undefined, pull(inside, 'renovate[bot]'), true, ['renovate[bot]', 'ana']],
    ['a failed run when GitHub does not answer', 'workflow_run', failed({}), undefined, undefined, null, ['ana']],
    ['a failed run of a branch whose pull request is closed', 'workflow_run', failed({ head_sha: 'c'.repeat(40), pull_requests: [] }), undefined, pull(inside, 'renovate[bot]'), true, ['renovate[bot]', 'ana']],
    ['a failed run of a fork, although GitHub names our repository', 'workflow_run', failed({ event: 'pull_request_target', head_sha: 'c'.repeat(40), pull_requests: [], actor: user('visitor') }), undefined, pull(fork, 'visitor'), false, ['visitor', 'ana']],
    ['a failed run when nobody knows its pull request', 'workflow_run', failed({ pull_requests: [] }), undefined, undefined, null, ['ana']],
    ['a failed run of a branch with a pull request in a fork too', 'workflow_run', failed({ pull_requests: [{ number: 3, base: { repo: { id: 99 } } }, { number: 7, base: { repo: { id: 1 } } }] }), undefined, pull(inside, 'renovate[bot]'), true, ['renovate[bot]', 'ana']],
    ['a failed run with a pull request only in a fork', 'workflow_run', failed({ pull_requests: [{ number: 7, base: { repo: { id: 99 } } }] }), undefined, undefined, null, ['ana']],
    ['a failed run after a push', 'workflow_run', failed({ event: 'push', pull_requests: [], actor: user('renovate[bot]'), triggering_actor: user('renovate[bot]') }), undefined, undefined, true, ['renovate[bot]']],
    ['a failed run of a fork', 'workflow_run', failed({ head_repository: fork, pull_requests: [], actor: user('visitor') }), undefined, undefined, false, ['visitor', 'ana']],
    ['a failed run that a comment of a visitor started', 'workflow_run', failed({ event: 'issue_comment', pull_requests: [], actor: user('visitor') }), undefined, undefined, false, ['visitor', 'ana']],
    // Issues
    ['an issue of a member', 'issues', { action: 'opened', ...issue('ana') }, undefined, undefined, true, ['ana']],
    ['an issue of a visitor', 'issues', { action: 'opened', ...issue('visitor') }, undefined, undefined, false, ['visitor']],
    ['an issue of a visitor that a member labels', 'issues', { action: 'labeled', sender: user('ana'), ...issue('visitor') }, undefined, undefined, true, ['visitor', 'ana']],
    ['an issue of a visitor that a bot labels', 'issues', { action: 'labeled', sender: user('helper[bot]'), ...issue('visitor') }, undefined, undefined, false, ['visitor', 'helper[bot]']],
    ['an issue of a member that a bot labels', 'issues', { action: 'labeled', sender: user('helper[bot]'), ...issue('ana') }, undefined, undefined, true, ['ana', 'helper[bot]']],
    ['a box in our own comment on an issue that a member ticks', 'issue_comment', { action: 'edited', sender: user('ana'), ...issue('visitor'), ...comment('github-actions[bot]') }, undefined, undefined, true, ['visitor', 'github-actions[bot]', 'ana']],
    // Everything else
    ['a run that a person starts', 'workflow_dispatch', { sender: user('ana'), inputs: {} }, undefined, undefined, true, ['ana']],
    ['a push of a bot', 'push', { sender: user('renovate[bot]') }, undefined, undefined, true, ['renovate[bot]']],
    ['a scheduled run', 'schedule', {}, undefined, undefined, true, []],
    ['a new branch', 'create', { sender: user('ana') }, undefined, undefined, true, ['ana']],
    ['a deployment', 'deployment_status', { sender: user('vercel[bot]') }, undefined, undefined, true, ['vercel[bot]']],
    ['checks of a branch', 'check_suite', { sender: user('ci[bot]'), check_suite: { head_branch: 'fix' } }, undefined, undefined, true, ['ci[bot]']],
    ['checks of a fork', 'check_suite', { sender: user('ci[bot]'), check_suite: { head_branch: null } }, undefined, undefined, false, ['ci[bot]']],
    ['a discussion', 'discussion', { action: 'created', sender: user('visitor'), discussion: { user: user('visitor') } }, undefined, undefined, false, ['visitor']],
    ['an event that we do not know', 'commit_comment', { action: 'created', ...comment('ana') }, undefined, undefined, false, ['ana']],
  ] as [string, string, JsonObject, number | undefined, JsonObject | undefined, boolean | null, string[] | null][])('%s', async (_name, eventName, event, prNumber, live, changeFromInside, changeAuthors) => {
    const origin = await read(eventName, event, prNumber, live)
    expect(origin.changeFromInside).toBe(changeFromInside)
    expect(origin.changeAuthors?.toSorted() ?? null).toEqual(changeAuthors?.toSorted() ?? null)
  })

  const label = (login: string, change: JsonObject = {}): JsonObject => ({ event: 'labeled', label: { name: 'pulld:review' }, actor: user(login), ...change })
  const labeled = (login: string, sha = 'a'.repeat(40)): JsonObject => ({ action: 'labeled', label: { name: 'pulld:review' }, sender: user(login), pull_request: { ...pull(fork, 'visitor'), head: { repo: fork, sha } } })
  it.each([
    ['a member', labeled('ana'), [label('ana')], true],
    ['a member, after somebody took the label off once', labeled('ana'), [label('ben'), label('ben', { event: 'unlabeled' }), label('ana')], true],
    ['a visitor', labeled('visitor'), [label('visitor')], false],
    ['an app', labeled('helper[bot]'), [label('helper[bot]')], false],
    ['an app in the name of a member', labeled('ana'), [label('ana', { performed_via_github_app: { id: 1 } })], false],
    ['a member, for an earlier commit', labeled('ana', 'b'.repeat(40)), [label('ana')], false],
    ['a member, and the label is gone again', labeled('ana'), [label('ana'), label('ana', { event: 'unlabeled' })], false],
    ['a member, but GitHub names another person', labeled('ana'), [label('ben')], false],
    ['a member before, and a push starts this run', { action: 'synchronize', pull_request: { ...pull(fork, 'visitor'), head: { repo: fork, sha: 'a'.repeat(40) } } }, [label('ana')], false],
    ['a member, with another label', { ...labeled('ana'), label: { name: 'bug' } }, [{ ...label('ana'), label: { name: 'bug' } }], false],
  ] as [string, JsonObject, JsonObject[], boolean][])('a label for this commit from %s', async (_name, event, labels, counts) => {
    expect((await read('pull_request_target', event, 7, undefined, labels)).labeledCommit).toBe(counts ? 'a'.repeat(40) : null)
  })
})
