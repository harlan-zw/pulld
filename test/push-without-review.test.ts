import type { JsonObject } from '../src/types.ts'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { runAction } from '../src/action.ts'
import { renderCanonicalReviewComment } from '../src/review-format.ts'
import { ok } from '../src/types.ts'

let repo = ''
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
async function commit(files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(repo, name)), { recursive: true })
    await writeFile(join(repo, name), text)
  }
  git('add', '-A')
  git('commit', '-m', 'change')
  return git('rev-parse', 'HEAD')
}

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'pulld-push-'))
  git('init', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
})
afterEach(() => rm(repo, { recursive: true, force: true }))

/** Says whether a push after a Ready review starts a new one. */
async function pushStartsReview(policy: string, push: Record<string, string>): Promise<boolean> {
  const baseSha = await commit({ '.pulld.yaml': policy, 'app.ts': 'a\n', 'README.md': 'a\n', 'dist/index.js': 'a\n', 'server/dist/pay.ts': 'a\n', 'pnpm-lock.yaml': 'a\n' })
  git('checkout', '-b', 'feature')
  const reviewed = await commit({ 'app.ts': 'b\n' })
  const headSha = await commit(push)
  const pull: JsonObject = {
    number: 7,
    state: 'open',
    draft: false,
    head: { sha: headSha, ref: 'feature', repo: { full_name: 'acme/app' } },
    base: { sha: baseSha, ref: 'main', repo: { full_name: 'acme/app' } },
  }
  const overview = {
    id: 91,
    user: { login: 'pulld-bot[bot]', type: 'Bot' },
    performed_via_github_app: { id: 42 },
    body: renderCanonicalReviewComment({ repository: 'acme/app', prNumber: 7, headSha: reviewed, baseRef: 'main', reviewedBaseSha: baseSha, findings: [] }),
  }
  let started = false
  const result = await runAction({
    relayUrl: 'https://relay.example.com',
    repository: 'acme/app',
    headSha,
    baseRef: 'main',
    workspaceDir: repo,
    eventName: 'pull_request',
    eventPayload: { action: 'synchronize', number: 7, pull_request: pull, repository: { full_name: 'acme/app' } },
    relayToken: 'static-client-token',
    skipSnapshot: true,
    postWorkingComment: false,
    dedicatedSecurityPass: false,
    onLog: () => {},
    appAuth: {
      appId: 42,
      token: async () => ok({ token: 'ghs_app_token', expiresAt: '2099-01-01T00:00:00Z', installationId: 1 }),
      identity: async () => ok({ id: 42, slug: 'pulld-bot' }),
      invalidate: () => {},
    },
    fetch: async (input, init) => {
      const path = new URL(String(input instanceof Request ? input.url : input)).pathname.replace('/repos/acme/app', '')
      if (path === '/v1/jobs') {
        started = true
        return Response.json({ message: 'offline' }, { status: 503 })
      }
      if (path === '/pulls/7')
        return Response.json(pull)
      if (path === '/pulls/7/files')
        return Response.json(git('diff', '--name-only', 'main...feature').split('\n').map(filename => ({ filename, status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b' })))
      if (path === '/issues/7/comments')
        return Response.json([overview])
      return Response.json(/\/(?:comments|reviews|labels)$/.test(path) ? [] : { id: 5 }, { status: init?.method === 'POST' ? 201 : 200 })
    },
  })
  expect(result._tag).toBe('Ok')
  return started
}

it.each([
  { 'dist/index.js': 'b\n' },
  { 'server/dist/pay.ts': 'b\n' },
  { 'pnpm-lock.yaml': 'b\n' },
  // A small edit of a text file used to hide the other change.
  { 'README.md': 'b\n', 'server/dist/pay.ts': 'b\n' },
])('reviews a push that changes %j', async (push) => {
  expect(await pushStartsReview('preset: balanced\n', push)).toBe(true)
})

it('keeps the review when the policy on the base branch lists every changed path', async () => {
  const policy = 'preset: balanced\nmergeRisk:\n  ignorePaths: ["**/dist/**"]\n'
  expect(await pushStartsReview(policy, { 'dist/index.js': 'b\n', 'server/dist/pay.ts': 'b\n' })).toBe(false)
})

it('reviews a push that changes an ignored path and another file', async () => {
  const policy = 'preset: balanced\nmergeRisk:\n  ignorePaths: ["**/dist/**"]\n'
  expect(await pushStartsReview(policy, { 'dist/index.js': 'b\n', 'app.ts': 'c\n' })).toBe(true)
})

it('still keeps the review for a small text edit', async () => {
  expect(await pushStartsReview('preset: balanced\n', { 'README.md': 'b\n' })).toBe(false)
})
