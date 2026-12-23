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
function read(event: JsonObject, prNumber: number | undefined, live?: JsonObject, labels: JsonObject[] = []) {
  return readChangeOrigin({
    event: { repository: inside, ...event },
    repository: 'acme/app',
    owner: 'acme',
    repoPath: '/repos/acme/app',
    prNumber,
    headSha: 'a'.repeat(40),
    github: {
      paginate: async () => ok({ items: labels, truncated: false }),
      request: async (_access, path) => {
        if (path.endsWith('/permission'))
          return ok({ status: 200, headers: new Headers(), data: { permission: path.includes('/visitor/') ? 'read' : 'write' } }) as never
        return live && path.endsWith('/pulls/7') ? ok({ status: 200, headers: new Headers(), data: live }) as never : { _tag: 'Err', error: { _tag: 'Transient', message: 'No answer.' } } as never
      },
    },
  })
}

describe('readChangeOrigin', () => {
  it.each([
    ['a branch of the repository', { action: 'opened', pull_request: pull(inside) }, 7, undefined, true, ['ana']],
    ['a branch of a bot', { action: 'opened', pull_request: pull(inside, 'renovate[bot]') }, 7, undefined, true, ['renovate[bot]']],
    ['a fork', { action: 'opened', pull_request: pull(fork) }, 7, undefined, false, ['ana']],
    ['another repository with the old name', { action: 'opened', pull_request: pull({ ...inside, id: 9 }) }, 7, undefined, false, ['ana']],
    ['a command of a member on a fork', { ...issue('visitor'), ...comment('ana') }, 7, pull(fork, 'visitor'), false, ['visitor', 'ana']],
    ['a command of a member on a branch', { ...issue('ana'), ...comment('ben') }, 7, pull(inside), true, ['ana', 'ben']],
    ['a question of a visitor on a branch', { ...issue('ana'), ...comment('visitor') }, 7, pull(inside), false, ['ana', 'visitor']],
    ['a rerun after the fork is gone', { action: 'rerequested' }, 7, pull(null, 'visitor'), false, ['visitor']],
    ['a pull request when GitHub does not answer', { action: 'rerequested' }, 7, undefined, null, null],
    ['a failed CI run of a branch', { workflow_run: { head_repository: inside, actor: user('renovate[bot]') } }, undefined, undefined, true, ['renovate[bot]']],
    ['a failed CI run that names nobody', { workflow_run: { head_repository: inside } }, undefined, undefined, null, null],
    ['a failed CI run of a fork', { workflow_run: { head_repository: fork, actor: user('visitor') } }, undefined, undefined, false, ['visitor']],
    ['an issue of a member', { action: 'opened', ...issue('ana') }, undefined, undefined, true, ['ana']],
    ['an issue of a visitor', { action: 'opened', ...issue('visitor') }, undefined, undefined, false, ['visitor']],
    ['an issue of a visitor that a member labels', { action: 'labeled', sender: user('ana'), ...issue('visitor') }, undefined, undefined, true, ['visitor', 'ana']],
    ['an issue of a visitor that a bot labels', { action: 'labeled', sender: user('helper[bot]'), ...issue('visitor') }, undefined, undefined, false, ['visitor', 'helper[bot]']],
    ['a run that a person starts', { inputs: {} }, undefined, undefined, true, []],
  ] as [string, JsonObject, number | undefined, JsonObject | undefined, boolean | null, string[] | null][])('%s', async (_name, event, prNumber, live, changeFromInside, changeAuthors) => {
    expect(await read(event, prNumber, live)).toEqual({ changeFromInside, changeAuthors, labeledCommit: null })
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
    expect((await read(event, 7, undefined, labels)).labeledCommit).toBe(counts ? 'a'.repeat(40) : null)
  })
})
