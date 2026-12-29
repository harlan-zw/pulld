import type { LocalReviewResult } from '../src/local-review.ts'
import type { DaemonProfile } from '../src/profile.ts'
import type { ReviewComment } from '../src/pull-request-comment.ts'
import type { Result, TaskFailure } from '../src/types.ts'
import type { ReviewRequest } from '../src/watch/loop.ts'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { DEFAULT_DAEMON_PROFILE } from '../src/profile.ts'
import { err, ok } from '../src/types.ts'
import { createReadyCheck } from '../src/watch/setup.ts'
import { createOwnerReader, createReviewSteps } from '../src/watch/steps.ts'

const ANA = { id: 7, login: 'ana', type: 'User' }
const AGENT = { id: 8, login: 'ana-agent[bot]', type: 'Bot' }
const BEN = { id: 9, login: 'ben', type: 'User' }

function pull(user: unknown, changes: { fork?: boolean, private?: boolean } = {}): Record<string, unknown> {
  const repo = { full_name: 'acme/app', private: changes.private ?? true }
  return { user, base: { ref: 'main', repo }, head: { sha: 'a', repo: changes.fork ? { full_name: 'ana/app' } : repo } }
}

function owners(profile: Partial<DaemonProfile> = {}, ids: Record<string, number | undefined> = { 'user': 7, 'users/ana-agent%5Bbot%5D': 8 }) {
  const lookups: string[] = []
  const read = createOwnerReader({
    profile: { ...DEFAULT_DAEMON_PROFILE, ...profile },
    profilePath: '/home/ana/.config/pulld/profile.yaml',
    readAccountId: async (path) => {
      lookups.push(path)
      return ids[path]
    },
  })
  return { read, lookups }
}

describe('whose pull requests pulldemon watch reviews', () => {
  it('reviews your own, and asks GitHub once who you are', async () => {
    const { read, lookups } = owners()
    expect(await read(pull(ANA))).toEqual(ok({ _tag: 'Yours' }))
    expect(await read(pull(ANA, { private: false }))).toEqual(ok({ _tag: 'Yours' }))
    expect(lookups).toEqual(['user'])
  })

  it('leaves other people and their bots alone', async () => {
    const { read } = owners({ allowKeyFor: ['teammates', 'bots', 'forks'] })
    expect(await read(pull(BEN))).toEqual(ok({ _tag: 'SomeoneElse' }))
    expect(await read(pull({ id: 10, login: 'renovate[bot]', type: 'Bot' }))).toEqual(ok({ _tag: 'SomeoneElse' }))
    expect(await read(pull(BEN, { fork: true }))).toEqual(ok({ _tag: 'SomeoneElse' }))
    expect(await read(pull(null))).toEqual(ok({ _tag: 'SomeoneElse' }))
  })

  it('explains why your own fork gets no review', async () => {
    expect(await owners().read(pull(ANA, { fork: true }))).toMatchObject(ok({ _tag: 'Excluded', reason: expect.stringContaining('comes from a fork') }))
  })

  it('follows your "mine" list as the trust gate does', async () => {
    expect(await owners({ mine: ['ana-agent[bot]'] }).read(pull(AGENT))).toEqual(ok({ _tag: 'Yours' }))
    expect(await owners({ mine: ['ana-agent[bot]'] }).read(pull(AGENT, { private: false }))).toMatchObject(ok({ _tag: 'Excluded', reason: expect.stringContaining('public') }))
    expect(await owners({ mine: ['ana-agent[bot]'], mineOnPublicRepos: true }).read(pull(AGENT, { private: false }))).toEqual(ok({ _tag: 'Yours' }))
  })

  it('never calls a pull request someone else\'s when GitHub did not say who you are', async () => {
    const { read, lookups } = owners({}, {})
    expect(await read(pull(ANA))).toMatchObject({ _tag: 'Err', error: { _tag: 'Authorization' } })
    expect(await read(pull(ANA))).toMatchObject({ _tag: 'Err' })
    // A failed answer is not remembered.
    expect(lookups).toEqual(['user', 'user'])
  })

  it('marks ownership unknown instead of hiding or stalling when a "mine" lookup fails', async () => {
    const { read, lookups } = owners({ mine: ['ana-agent[bot]'] }, { user: 7 })
    expect(await read(pull(AGENT))).toEqual(ok({ _tag: 'Unknown' }))
    expect(await read(pull(AGENT))).toEqual(ok({ _tag: 'Unknown' }))
    expect(lookups).toEqual(['user', 'users/ana-agent%5Bbot%5D', 'users/ana-agent%5Bbot%5D'])
  })
})

const request: ReviewRequest = { repository: 'acme/app', number: 12, url: 'https://github.com/acme/app/pull/12', headSha: 'a'.repeat(40), baseRef: 'main', signal: new AbortController().signal }

function result(changes: Partial<LocalReviewResult> = {}): LocalReviewResult {
  return { status: 'reviewed', targetLabel: '', preset: 'balanced', verdict: 'ready', summary: '', findings: [], blockingCount: 0, followUpCount: 0, renderedMarkdown: 'body', headSha: request.headSha, baseSha: 'b'.repeat(40), ...changes } as LocalReviewResult
}

function steps(answer: Result<LocalReviewResult, TaskFailure>, notReady?: { detail: string, remedy: string }) {
  const runReview = vi.fn(async () => answer)
  const publish = vi.fn(async (_comment: ReviewComment) => ok({ url: 'https://github.com/acme/app/pull/12#issuecomment-1', action: 'created' as const }))
  return { runReview, publish, steps: createReviewSteps({ cwd: '/', exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }), checkReady: async () => notReady ? err(notReady) : ok({ env: { PULLD_HTTP_MODEL: 'from the check' } }), runReview, publish }) }
}

describe('the setup check of pulldemon watch', () => {
  const bin = mkdtempSync(join(tmpdir(), 'pulld-codex-'))
  afterAll(() => rmSync(bin, { recursive: true, force: true }))

  /** A person who has only Codex, signed in with ChatGPT or with a key. */
  async function check(env: NodeJS.ProcessEnv, defaultAgent: 'auto' | 'codex' = 'auto') {
    writeFileSync(join(bin, 'codex'), '#!/bin/sh\necho "codex-cli 0.162.1"\n', { mode: 0o755 })
    mkdirSync(join(bin, '.codex'), { recursive: true })
    writeFileSync(join(bin, '.codex', 'auth.json'), '{"tokens":{"access_token":"fake"}}', { mode: 0o600 })
    return createReadyCheck({
      repositories: [],
      json: false,
      cwd: bin,
      stdout: () => {},
      platform: 'linux',
      probeSandbox: () => true,
      env: { HOME: bin, PATH: bin, ...env },
    }, { ...DEFAULT_DAEMON_PROFILE, defaultAgent })()
  }

  it.each(['auto', 'codex'] as const)('refuses a ChatGPT login, because nobody starts the review: %s', async (agent) => {
    expect(await check({}, agent)).toEqual(err({
      detail: 'Automatic reviews use Claude, an API key or a model on this machine. OpenAI asks for a key when nobody starts the review.',
      remedy: 'Sign in to Claude Code with claude auth login, or set OPENAI_API_KEY for Codex.',
    }))
  })

  it('does not give that reason to a person with a key', async () => {
    const ready = await check({ OPENAI_API_KEY: 'fake' })
    expect(ready._tag === 'Err' ? ready.error.detail : '').not.toContain('OpenAI asks for a key')
  })
})

describe('the review step of pulldemon watch', () => {
  it('reviews the pull request without posting, and passes the stop signal on', async () => {
    const { runReview, steps: { review } } = steps(ok(result()))
    expect(await review(request)).toEqual(ok({ result: { _tag: 'Clear' }, headSha: request.headSha, baseSha: 'b'.repeat(40), body: 'body' }))
    expect(runReview).toHaveBeenCalledWith(expect.objectContaining({ target: request.url, post: false, unattended: true, signal: request.signal, env: { PULLD_HTTP_MODEL: 'from the check' } }))
  })

  it.each([
    ['problems', { verdict: 'blocked', blockingCount: 2 }, { _tag: 'Problems', count: 2 }],
    ['a request for changes with no listed problem', { verdict: 'blocked', blockingCount: 0 }, { _tag: 'Problems', count: 1 }],
    ['a warning', { verdict: 'review', riskFlag: { kind: 'delicate', label: 'protected paths', reason: 'It changes who can deploy.' } }, { _tag: 'Look', reason: 'It changes who can deploy.' }],
    ['a diff that was cut', { verdict: 'review', riskFlag: { kind: 'review', label: 'incomplete diff', reason: '2 files were too large.' } }, { _tag: 'Partial', reason: '2 files were too large.' }],
    ['a missing security pass', { verdict: 'review', riskFlag: { kind: 'review', label: 'security review incomplete', reason: 'It failed.' } }, { _tag: 'Partial', reason: 'It failed.' }],
    ['checks that still run', { verdict: 'review', riskFlag: { kind: 'review', label: 'CI pending', reason: 'CI checks are still pending.' } }, { _tag: 'Clear' }],
    ['a dismissal', { verdict: 'dismiss' }, { _tag: 'Look', reason: 'The review says that this change should not merge.' }],
  ] as [string, Partial<LocalReviewResult>, unknown][])('reads %s from the finished review', async (_name, changes, expected) => {
    expect(await steps(ok(result(changes))).steps.review(request)).toMatchObject(ok({ result: expected }))
  })

  it('never calls a partial review clear, whatever the flag says', async () => {
    const partial = result({ verdict: 'review', context: 'diff_only', riskFlag: { kind: 'review', label: 'CI pending', reason: 'CI checks are still pending.' } })
    expect(await steps(ok(partial)).steps.review(request)).toMatchObject(ok({ result: { _tag: 'Partial', reason: 'It could read only the diff, not the whole files.' } }))
  })

  it('asks a person to look when outcome is look even while checks still run', async () => {
    const look = result({
      verdict: 'review',
      outcome: 'look',
      riskFlag: { kind: 'review', label: 'CI pending', reason: 'CI checks are still pending.' },
      report: { problems: [], possible: [], notes: [], files: 1, read: { path: 'db/schema.sql', reason: 'Drops a table.' } },
    })
    expect(await steps(ok(look)).steps.review(request)).toMatchObject(ok({ result: { _tag: 'Look', reason: 'Drops a table.' } }))
  })

  it.each([
    ['ran out of time', { partial: { reason: 'Time ran out after 30 minutes.' }, riskFlag: { kind: 'review', label: 'partial review', reason: 'This review is partial. Run it again.' } }, 'Time ran out after 30 minutes.'],
    ['did not see every file', { reading: { leftOut: '2 built files were not read.' }, riskFlag: { kind: 'review', label: 'file not read', reason: '2 built files were not read.' } }, '2 built files were not read.'],
    ['did not see every file, and the checks still run', { outcome: 'partial', riskFlag: { kind: 'review', label: 'CI pending', reason: 'CI checks are still pending.' } }, 'It could not read the whole change.'],
  ] as [string, Partial<LocalReviewResult>, string][])('calls a review partial when it %s', async (_name, changes, reason) => {
    expect(await steps(ok(result({ verdict: 'review', ...changes }))).steps.review(request)).toMatchObject(ok({ result: { _tag: 'Partial', reason } }))
  })

  it('pays for nothing when this machine is not ready, and names the fix', async () => {
    const { runReview, steps: { review } } = steps(ok(result()), { detail: 'Claude Code is not signed in.', remedy: 'Run claude auth login.' })
    expect(await review(request)).toEqual(err({ _tag: 'Authorization', message: 'Claude Code is not signed in. Run claude auth login.', beforeStart: true }))
    expect(runReview).not.toHaveBeenCalled()
  })

  it('sends a person to doctor for help that does not fit on one line', async () => {
    const { steps: { review } } = steps(ok(result()), { detail: 'AppArmor blocks Bubblewrap.', remedy: 'Run this, then try again:\n  one &&\n  two\n\nIt needs sudo.' })
    expect(await review(request)).toMatchObject({ error: { message: 'AppArmor blocks Bubblewrap. Run npx pulldemon doctor to see how to fix it.' } })
  })

  it('turns a long terminal message into one line that keeps the command', async () => {
    const message = 'The review stopped. Claude did not accept your login.\n\nRun this, then try again:\n  claude auth login\n\nNo files changed.'
    expect(await steps(err({ _tag: 'Authorization', message })).steps.review(request))
      .toEqual(err({ _tag: 'Authorization', message: 'The review stopped. Claude did not accept your login. Run claude auth login.' }))
  })

  it('keeps the reset time of a plan limit', async () => {
    const limit: TaskFailure = { _tag: 'Capacity', message: 'Claude reached its usage limit.', retryAt: '2026-12-24T17:00:00.000Z' }
    expect(await steps(err(limit)).steps.review(request)).toEqual(err(limit))
  })

  it('keeps no review that compared with another branch', async () => {
    expect(await steps(ok(result({ baseRef: 'next' }))).steps.review(request))
      .toEqual(err({ _tag: 'Transient', message: 'The pull request now targets next.' }))
  })

  it('posts the saved review for the commit that it read', async () => {
    const { publish, steps: { post } } = steps(ok(result()))
    const review = { result: { _tag: 'Clear' as const }, headSha: 'c'.repeat(40), baseSha: 'b'.repeat(40), body: 'saved' }
    expect(await post(request, review)).toEqual(ok({ url: 'https://github.com/acme/app/pull/12#issuecomment-1' }))
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ repository: 'acme/app', prNumber: 12, headSha: 'c'.repeat(40), baseRef: 'main' }))
    expect(publish.mock.calls[0]![0].body(undefined)).toBe('saved')
  })

  it('skips publishing a blank comment for an empty diff so earlier reviews stay intact', async () => {
    const empty = result({ status: 'no_changes', verdict: 'no_changes', renderedMarkdown: '' })
    const { publish, steps: { review, post } } = steps(ok(empty))
    const reviewed = await review(request)
    expect(reviewed).toEqual(ok({ result: { _tag: 'NoChanges' }, headSha: request.headSha, baseSha: 'b'.repeat(40), body: '' }))
    if (reviewed._tag !== 'Ok')
      return
    expect(await post(request, reviewed.value)).toEqual(ok({}))
    expect(publish).not.toHaveBeenCalled()
  })
})
