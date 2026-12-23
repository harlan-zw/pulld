import type { ReportedChecks } from '../src/core/render.ts'
import type { LocalReviewResult } from '../src/local-review.ts'
import type { DaemonProfile } from '../src/profile.ts'
import type { Result, TaskFailure } from '../src/types.ts'
import type { ReviewRequest } from '../src/watch/loop.ts'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { renderReview } from '../src/core/render.ts'
import { formatResultMarker } from '../src/core/result.ts'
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
})

const CLEAR = { outcome: 'clear', headline: 'No problems found.' } as const
const request: ReviewRequest = { repository: 'acme/app', number: 12, url: 'https://github.com/acme/app/pull/12', headSha: 'a'.repeat(40), baseRef: 'main', signal: new AbortController().signal }

function result(changes: Partial<LocalReviewResult> = {}): LocalReviewResult {
  return { status: 'reviewed', outcome: 'clear', report: { problems: [], possible: [], notes: [], files: 1 }, targetLabel: '', preset: 'balanced', verdict: 'ready', summary: '', findings: [], blockingCount: 0, followUpCount: 0, renderedMarkdown: 'body', headSha: request.headSha, baseSha: 'b'.repeat(40), ...changes } as LocalReviewResult
}

function steps(answer: Result<LocalReviewResult, TaskFailure>, notReady?: { detail: string, remedy: string }) {
  const runReview = vi.fn(async () => answer)
  const publish = vi.fn(async () => ok({ url: 'https://github.com/acme/app/pull/12#issuecomment-1', action: 'created' as const }))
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

/** Our own comment, as a review writes it while the checks run. */
function renderedWithRunningChecks(): string {
  const report = { problems: [], possible: [], notes: [], files: 1, repository: 'acme/app', headSha: request.headSha, checks: { state: 'running' as const } }
  return `<!-- pulld:cli-review:pr-12 -->\n${formatResultMarker({ result: 'review', problems: [], checks: 'running' })}\n${renderReview(report, 'label')}`
}

describe('the review step of pulldemon watch', () => {
  it('reviews the pull request without posting, and passes the stop signal on', async () => {
    const { runReview, steps: { review } } = steps(ok(result()))
    expect(await review(request)).toEqual(ok({ result: CLEAR, headSha: request.headSha, baseSha: 'b'.repeat(40), body: 'body' }))
    expect(runReview).toHaveBeenCalledWith(expect.objectContaining({ target: request.url, post: false, unattended: true, newLines: true, signal: request.signal, env: { PULLD_HTTP_MODEL: 'from the check' } }))
  })

  it('follows the problems of other reviewers only when the person chose it', async () => {
    for (const follow of [true, false]) {
      const runReview = vi.fn(async () => ok(result()))
      const { review } = createReviewSteps({ cwd: '/', exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }), checkReady: async () => ok({ env: {} }), runReview, follow })
      await review(request)
      expect(runReview).toHaveBeenCalledWith(expect.objectContaining({ followProblems: follow }))
    }
  })

  it('uses the words of the comment, without its links', async () => {
    const report = { problems: [], possible: [], notes: [], files: 2, repository: 'acme/app', headSha: request.headSha, read: { path: 'release.yml', line: 3, reason: 'It can publish.' } }
    expect(await steps(ok(result({ outcome: 'look', report }))).steps.review(request)).toMatchObject(ok({ result: { outcome: 'look', headline: 'Please read release.yml yourself. No problems found.' } }))
  })

  it('does not call an empty pull request reviewed', async () => {
    expect(await steps(ok(result({ status: 'no_changes', renderedMarkdown: '' }))).steps.review(request)).toEqual(err({ _tag: 'Permanent', message: 'It changes nothing.' }))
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
    const review = { result: CLEAR, headSha: 'c'.repeat(40), baseSha: 'b'.repeat(40), body: 'saved' }
    expect(await post(request, review)).toEqual(ok({ url: 'https://github.com/acme/app/pull/12#issuecomment-1' }))
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ repository: 'acme/app', prNumber: 12, headSha: 'c'.repeat(40), baseRef: 'main', body: 'saved' }))
  })

  describe('after the checks of the repository', () => {
    const waiting = { outcome: 'running', headline: 'No problems found so far. Checks are still running.' } as const
    const stored = renderedWithRunningChecks()
    function look(checks: ReportedChecks | undefined, current: string | undefined = stored) {
      const bodies: string[] = []
      const { recheck } = createReviewSteps({
        cwd: '/',
        exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        checkReady: async () => ok({ env: {} }),
        readChecks: async () => ({ checks }),
        publish: async ({ body }) => {
          bodies.push(typeof body === 'function' ? body(current) : body)
          return ok({ url: 'https://github.com/acme/app/pull/12#issuecomment-1' })
        },
      })
      return { bodies, answer: recheck(request, waiting) }
    }

    it('writes nothing while they run, or when GitHub gave no answer', async () => {
      for (const checks of [{ state: 'running' }, undefined] as const) {
        const { bodies, answer } = look(checks)
        expect(await answer).toEqual(ok(undefined))
        expect(bodies).toEqual([])
      }
    })

    it('turns the comment green when they pass', async () => {
      const { bodies, answer } = look({ state: 'passed' })
      expect(await answer).toEqual(ok(CLEAR))
      expect(bodies[0]).toContain('🟢 **No problems found.**')
      expect(bodies[0]).not.toContain('still running')
    })

    it('names the check that failed', async () => {
      const { bodies, answer } = look({ state: 'failed', name: 'test' })
      expect(await answer).toEqual(ok({ outcome: 'look', headline: 'No problems found, but a check failed.' }))
      expect(bodies[0]).toContain('`test` failed on this commit.')
    })

    it('never brings back a comment that somebody deleted', async () => {
      const { recheck } = createReviewSteps({
        cwd: '/',
        exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        checkReady: async () => ok({ env: {} }),
        readChecks: async () => ({ checks: { state: 'passed' } }),
        publish: async ({ body }) => ok({ url: typeof body === 'function' ? body(undefined) : body }),
      })
      expect(await recheck(request, waiting)).toMatchObject({ _tag: 'Err' })
    })
  })
})
