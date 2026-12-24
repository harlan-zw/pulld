import type { ActionRunResult, ActionWebSocket } from '../src/action.ts'
import type { JobEventPayload, ReviewFindingProposal, SafeOutputProposal } from '../src/protocol.ts'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runAction } from '../src/action.ts'
import { reviewOutputs } from '../src/action/review-outputs.ts'
import { markPartialReview } from '../src/partial-review.ts'
import { readReviewResult } from '../src/review-format.ts'
import { ok } from '../src/types.ts'

let repo = ''
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
async function commit(files: Record<string, string>, message: string) {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(repo, name)), { recursive: true })
    await writeFile(join(repo, name), text)
  }
  git('add', '-A')
  git('commit', '-m', message)
  return git('rev-parse', 'HEAD')
}

const FILE = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n'

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'pulld-same-change-'))
  git('init', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  await commit({ 'app.ts': FILE, 'other.ts': 'a\n', 'AGENTS.md': 'Be careful.\n', '.pulld.yaml': 'preset: balanced\n' }, 'base')
  git('checkout', '-b', 'feature')
  await commit({ 'app.ts': FILE.replace('five', 'FIVE') }, 'feature')
})
afterEach(() => rm(repo, { recursive: true, force: true }))

/** Moves main, then puts the feature branch on top of it. */
async function rebaseOnto(main: Record<string, string>) {
  git('checkout', 'main')
  await commit(main, 'main moves')
  git('checkout', 'feature')
  git('rebase', 'main')
}

const problem: ReviewFindingProposal = { summary: 'The value is wrong', proof: 'It breaks the total.', severity: 'high', confidence: 95, path: 'app.ts', line: 5, scope: 'change' }

/** One pull request on a fake GitHub that keeps its comment and labels between runs. */
function pullRequest() {
  const state = { comment: '', jobs: 0, labels: new Set<string>(), check: undefined as string | undefined, refuseEdit: false }
  async function push(options: { findings?: ReviewFindingProposal[], limit?: 'review' | 'security', dismissed?: boolean, unread?: string } = {}) {
    const headSha = git('rev-parse', 'feature')
    const base = { ref: 'main', sha: git('rev-parse', 'main') }
    const pr = () => ({
      number: 7,
      state: 'open',
      draft: false,
      title: 'Change',
      body: '',
      user: { login: 'dev', type: 'User' },
      head: { ref: 'feature', sha: headSha, repo: { full_name: 'acme/app' } },
      base: { ...base, repo: { full_name: 'acme/app' } },
      merge_commit_sha: 'c'.repeat(40),
      labels: [...state.labels].map(name => ({ name })),
    })
    const author = { user: { login: 'pulld-bot[bot]', type: 'Bot' }, performed_via_github_app: { id: 42 } }
    const jobsBefore = state.jobs
    state.check = undefined
    let jobId = ''
    const result = await runAction({
      relayUrl: 'https://relay.example.com',
      repository: 'acme/app',
      headSha,
      baseRef: 'main',
      workspaceDir: repo,
      eventName: 'pull_request',
      eventPayload: { action: 'synchronize', number: 7, pull_request: pr(), repository: { full_name: 'acme/app' } },
      relayToken: 'static-client-token',
      skipSnapshot: true,
      reportReview: true,
      onLog: () => {},
      appAuth: {
        appId: 42,
        token: async () => ok({ token: 'ghs_app_token', expiresAt: '2099-01-01T00:00:00Z', installationId: 1 }),
        identity: async () => ok({ id: 42, slug: 'pulld-bot' }),
        invalidate: () => {},
      },
      fetch: async (input, init) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        const method = init?.method ?? 'GET'
        const body = init?.body ? JSON.parse(String(init.body)) : {}
        const path = url.pathname.replace('/repos/acme/app', '')
        if (path === '/v1/jobs') {
          state.jobs++
          jobId = body.id
          return Response.json({ id: jobId, connectedWorkers: 1 }, { status: 201 })
        }
        if (path === '/pulls/7')
          return Response.json(pr())
        if (path === '/pulls/7/files') {
          return Response.json(git('diff', '--numstat', 'main...feature').split('\n').map((line) => {
            const [additions, deletions, filename] = line.split('\t')
            return { filename, status: 'modified', additions: Number(additions), deletions: Number(deletions), patch: '@@ -1 +1 @@' }
          }))
        }
        if (path === '/issues/7/comments' && method === 'GET') {
          const dismissal = { id: 92, body: `<!-- pulld:dismissed:${'0'.repeat(64)} -->`, ...author }
          return Response.json([...(state.comment ? [{ id: 91, body: state.comment, ...author }] : []), ...(options.dismissed ? [dismissal] : [])])
        }
        if (path === '/issues/comments/91' && method === 'PATCH' && state.refuseEdit) {
          state.refuseEdit = false
          return Response.json({}, { status: 403 })
        }
        if (path === '/issues/7/comments' || (path === '/issues/comments/91' && method === 'PATCH'))
          state.comment = body.body
        if (path === '/issues/7/comments' || path === '/issues/comments/91')
          return Response.json({ id: 91, body: state.comment, ...author }, { status: method === 'POST' ? 201 : 200 })
        if (path === '/issues/7/labels' && method === 'POST')
          body.labels.forEach((label: string) => state.labels.add(label))
        if (path.startsWith('/issues/7/labels/') && method === 'DELETE')
          state.labels.delete(decodeURIComponent(path.split('/').at(-1)!))
        if (path.startsWith('/check-runs')) {
          state.check = body.conclusion ?? state.check
          return Response.json({ id: 5 }, { status: 201 })
        }
        if (/^\/commits\/\w+\/check-runs$/.test(path))
          return Response.json({ total_count: 1, check_runs: [{ id: 8, name: 'test', status: 'completed', conclusion: 'success', app: { id: 15368, slug: 'github-actions' } }] })
        if (/^\/commits\/\w+\/status$/.test(path))
          return Response.json({ state: 'success', statuses: [], total_count: 0 })
        if (path === '/branches/main')
          return Response.json({ protected: false })
        if (path.startsWith('/contents/'))
          return Response.json({}, { status: 404 })
        return Response.json(/labels\/pulld/.test(path) ? {} : [])
      },
      createWebSocket: () => {
        const listeners = new Map<string, (event: unknown) => void>()
        const socket: ActionWebSocket = {
          readyState: 1,
          send: () => {},
          close: () => listeners.get('close')?.({}),
          addEventListener: (type, listener) => listeners.set(type, listener),
        }
        const review: Extract<SafeOutputProposal, { type: 'post_review' }> = { type: 'post_review', prNumber: 7, event: 'COMMENT', body: '', comments: [], findings: options.findings ?? [] }
        const events: JobEventPayload[] = options.limit === (state.jobs - jobsBefore === 1 ? 'review' : 'security')
          ? [{ type: 'job.claimed', daemonId: 'd1', backend: 'claude' }, { type: 'job.completed', status: 'failed', failureReason: 'provider_capacity', limitConfirmed: true }]
          : [
              { type: 'job.claimed', daemonId: 'd1', backend: 'claude' },
              { type: 'job.proposal', round: 1, proposal: options.unread ? markPartialReview(review, options.unread) : review },
              { type: 'job.completed', status: 'succeeded' },
            ]
        queueMicrotask(() => {
          listeners.get('open')?.({})
          events.forEach((event, index) => listeners.get('message')?.({ data: JSON.stringify({ _tag: 'RelayEvent', event: { ...event, seq: index + 1, ts: index + 1, jobId } }) }))
        })
        return socket
      },
    })
    expect(result._tag).toBe('Ok')
    return { value: (result as { value: ActionRunResult }).value, outputs: reviewOutputs(result), reviewed: state.jobs > jobsBefore, headSha }
  }
  return { state, push }
}

describe('a push that leaves the change the same', () => {
  it('keeps the review after a rebase, shows the new commit and calls no agent', async () => {
    const { state, push } = pullRequest()
    const first = await push()
    expect(first.reviewed).toBe(true)
    expect([...state.labels]).toEqual(['pulld:ready'])

    await rebaseOnto({ 'other.ts': 'b\n' })
    const second = await push()
    expect(second.headSha).not.toBe(first.headSha)
    expect(second.reviewed).toBe(false)
    expect(second.outputs).toMatchObject({ 'review-status': 'reused', 'review-reason': 'same_change', 'reviewed-sha': first.headSha })
    expect(state.comment).toContain('🟢 **Ready**')
    expect(state.comment).toContain(`<!-- pulld:reviewed-sha:${second.headSha} -->`)
    expect(state.comment).toContain(`[\`${second.headSha.slice(0, 7)}\`]`)
    expect([...state.labels]).toEqual(['pulld:ready'])

    // The next rebase replaces the note. It does not add another one.
    await rebaseOnto({ 'other.ts': 'c\n' })
    const third = await push()
    expect(third.reviewed).toBe(false)
    expect(third.outputs['reviewed-sha']).toBe(first.headSha)
    expect(state.comment).not.toContain(second.headSha)
    expect(state.comment.match(/makes the same change/g)).toHaveLength(1)
  })

  it('keeps a blocker', async () => {
    const { state, push } = pullRequest()
    await push({ findings: [problem] })
    await rebaseOnto({ 'other.ts': 'b\n' })
    const second = await push()
    expect(second.reviewed).toBe(false)
    expect(second.value.shouldFail).toBe(true)
    expect(state.check).toBe('failure')
    expect(readReviewResult(state.comment)).toMatchObject({ result: 'blocked', problems: [{ summary: problem.summary, state: 'open' }] })
    expect([...state.labels]).toEqual(['pulld:blocked'])
  })

  it('never turns a review with a file that was not read into Ready', async () => {
    await mkdir(join(repo, 'dist'))
    await commit({ 'dist/action.mjs': 'built\n' }, 'build')
    const { state, push } = pullRequest()
    await push()
    expect([...state.labels]).toEqual(['pulld:needs-review'])
    const shown = state.comment

    await rebaseOnto({ 'other.ts': 'b\n' })
    expect((await push()).outputs['review-reason']).toBe('same_change')
    expect(shown).toContain('Not read: `dist/action.mjs`')
    expect(state.comment).toContain('Not read: `dist/action.mjs`')
    expect(state.comment).not.toContain('**Ready**')
    expect([...state.labels]).toEqual(['pulld:needs-review'])

    await commit({ 'dist/action.mjs': 'other code\n' }, 'build')
    expect((await push()).reviewed).toBe(true)
  })

  it('keeps only the newest note under the result', async () => {
    const { state, push } = pullRequest()
    await push({ findings: [problem] })
    await rebaseOnto({ 'other.ts': 'a2\n' })
    await push()
    const reviewed = git('rev-parse', 'feature')
    expect(state.comment).toContain('makes the same change')

    // Another change reaches a plan limit, so the comment shows the earlier review with a new note.
    await commit({ 'app.ts': FILE.replace('five', '5') }, 'try something else')
    await push({ limit: 'review' })
    expect(state.comment).toContain('The newest review stopped.')
    expect(state.comment).not.toContain('makes the same change')

    git('reset', '--hard', reviewed)
    await rebaseOnto({ 'other.ts': 'b\n' })
    expect((await push()).outputs['review-reason']).toBe('same_change')
    expect(state.comment).toContain('makes the same change')
    expect(state.comment).not.toContain('The newest review stopped.')
    expect([...state.labels]).toEqual(['pulld:blocked'])
  })

  it('never reuses a review that could only be read in part', async () => {
    const { state, push } = pullRequest()
    await push({ unread: 'One finding could not be read.' })
    expect([...state.labels]).toEqual(['pulld:needs-review'])
    await rebaseOnto({ 'other.ts': 'b\n' })
    expect((await push()).reviewed).toBe(true)
    expect([...state.labels]).toEqual(['pulld:ready'])
  })

  it.each(['review', 'security'] as const)('never reuses a result when the %s pass did not finish', async (limit) => {
    git('checkout', 'main')
    await commit({ '.pulld.yaml': 'preset: strict\nmergeRisk:\n  sensitivePaths: [app.ts]\n' }, 'strict')
    git('checkout', 'feature')
    git('rebase', 'main')
    const { state, push } = pullRequest()
    expect((await push({ limit })).outputs).toMatchObject({ 'review-status': 'incomplete', 'review-reason': 'provider_capacity' })
    expect(readReviewResult(state.comment)?.change).toBeUndefined()
    await rebaseOnto({ 'other.ts': 'b\n' })
    expect((await push()).reviewed).toBe(true)
    expect([...state.labels]).not.toContain('pulld:ready')

    // The complete review is worth keeping.
    await rebaseOnto({ 'other.ts': 'c\n' })
    expect((await push()).reviewed).toBe(false)
    expect([...state.labels]).not.toContain('pulld:ready')
  })

  it.each([
    ['one line', () => commit({ 'app.ts': FILE.replace('five', 'FIVE!') }, 'edit')],
    ['one space', () => commit({ 'app.ts': FILE.replace('five', 'FIVE ') }, 'edit')],
    ['a new file', () => commit({ 'new.ts': 'x\n' }, 'edit')],
    ['a file mode', async () => {
      git('update-index', '--chmod=+x', 'app.ts')
      git('commit', '-m', 'mode')
    }],
    ['the rules on main', () => rebaseOnto({ 'AGENTS.md': 'Be fast.\n' })],
    ['the rules of one folder on main', () => rebaseOnto({ 'web/AGENTS.md': 'Be fast.\n' })],
    ['a skill on main', () => rebaseOnto({ '.agents/skills/style/SKILL.md': 'Be fast.\n' })],
    ['the project context on main', () => rebaseOnto({ 'CONTEXT.md': 'Be fast.\n' })],
    ['the policy on main', () => rebaseOnto({ '.pulld.yaml': 'preset: strict\n' })],
    ['another part of the same file on main', () => rebaseOnto({ 'app.ts': FILE.replace('one', 'ONE') })],
  ])('reviews again when the push changes %s', async (_name, change) => {
    const { push } = pullRequest()
    await push()
    await change()
    expect((await push()).reviewed).toBe(true)
  })

  it('reviews again when the same lines move to another place in the file', async () => {
    git('checkout', 'main')
    await commit({ 'app.ts': `${FILE}${FILE}${FILE}` }, 'repeat')
    git('checkout', '-B', 'feature', 'main')
    await commit({ 'app.ts': `${FILE}${FILE.replace('five', 'FIVE')}${FILE}` }, 'second block')
    const { push } = pullRequest()
    await push()
    git('checkout', '-B', 'feature', 'main')
    await commit({ 'app.ts': `${FILE}${FILE}${FILE.replace('five', 'FIVE')}` }, 'third block')
    expect((await push()).reviewed).toBe(true)
  })

  it.each([
    ['the owner turned reuse off', 'preset: balanced\nreuseApprovalOnSameIntent: false\n'],
    ['the policy enforces the classifier', 'preset: balanced\nclassifierMode: enforce\n'],
  ])('reviews again when %s', async (_name, policy) => {
    git('checkout', 'main')
    await commit({ '.pulld.yaml': policy }, 'policy')
    git('checkout', 'feature')
    git('rebase', 'main')
    const { push } = pullRequest()
    await push()
    await rebaseOnto({ 'other.ts': 'b\n' })
    expect((await push()).reviewed).toBe(true)
  })

  it('reviews again when a rule file is a link that leaves the rules', async () => {
    git('checkout', 'main')
    await symlink('other.ts', join(repo, 'CLAUDE.md'))
    await commit({}, 'link')
    git('checkout', 'feature')
    git('rebase', 'main')
    const { push } = pullRequest()
    await push()
    await rebaseOnto({ 'unrelated.ts': 'b\n' })
    expect((await push()).reviewed).toBe(true)
  })

  it('reviews again when a dismissal can clear the blocker, or GitHub refuses the edit', async () => {
    const { state, push } = pullRequest()
    await push({ findings: [problem] })
    await rebaseOnto({ 'other.ts': 'b\n' })
    state.refuseEdit = true
    expect((await push({ findings: [problem] })).reviewed).toBe(true)
    await rebaseOnto({ 'other.ts': 'c\n' })
    expect((await push({ dismissed: true })).reviewed).toBe(true)
  })
})
