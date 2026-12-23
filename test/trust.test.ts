import type { ProviderAccess, ReviewedChange, ReviewMachine, TrustedPerson } from '../src/trust.ts'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runLocalReview } from '../src/index.ts'
import { decideProviderAccess } from '../src/trust.ts'

const ME = 1
const AGENT = 2
const RENOVATE = 3
const MARIA = 4

const person: TrustedPerson = { id: ME, mineIds: [AGENT], mineOnPublicRepos: false, allowKeyFor: [], profilePath: '/home/ana/.config/pulld/profile.yaml' }
const machine: ReviewMachine = { sandbox: 'bwrap', ci: false, root: false }
const ownBranch: ReviewedChange = { _tag: 'LocalChange', branch: 'feat/export', remote: 'origin', mergeRef: 'refs/heads/feat/export', fetchedFromPullRequest: false }

function pullRequest(id: number, options: { bot?: boolean, fork?: boolean, publicRepo?: boolean } = {}): ReviewedChange {
  return {
    _tag: 'PullRequest',
    fork: options.fork ?? false,
    publicRepo: options.publicRepo ?? false,
    author: { id, login: `user-${id}`, bot: options.bot ?? false },
  }
}

function allowed(access: ProviderAccess) {
  return {
    planLogin: access.planLogin._tag === 'Allowed',
    apiKey: access.apiKey._tag === 'Allowed',
    localModel: access.localModel._tag === 'Allowed',
  }
}

const everything = { planLogin: true, apiKey: true, localModel: true }
const localOnly = { planLogin: false, apiKey: false, localModel: true }

describe('which login may review a change', () => {
  // OpenAI asks for an API key when a program runs Codex without a person.
  it('keeps a ChatGPT login for reviews that a person starts', () => {
    const byHand = decideProviderAccess({ change: ownBranch, person, machine })
    expect(byHand.chatGptLogin).toEqual({ _tag: 'Allowed' })
    const alone = decideProviderAccess({ change: ownBranch, person, machine: { ...machine, unattended: true } })
    expect(allowed(alone)).toEqual(everything)
    expect(alone.chatGptLogin).toMatchObject({ _tag: 'Refused', reason: expect.stringContaining('OpenAI asks for a key when nobody starts the review.') })
    // The reason that also covers Claude comes first.
    const teammate = decideProviderAccess({ change: pullRequest(MARIA), person, machine: { ...machine, unattended: true } })
    expect(teammate.chatGptLogin).toEqual(teammate.planLogin)
  })

  it.each<[string, ReviewedChange, ReturnType<typeof allowed>]>([
    ['your own edits', ownBranch, everything],
    ['your own edits on a branch you never pushed', { _tag: 'LocalChange', branch: 'new', fetchedFromPullRequest: false }, everything],
    ['your own edits on a branch that follows a local one', { _tag: 'LocalChange', branch: 'new', remote: '.', mergeRef: 'refs/heads/main', fetchedFromPullRequest: false }, everything],
    ['your pull request', pullRequest(ME), everything],
    ['your pull request on a public repo', pullRequest(ME, { publicRepo: true }), everything],
    ['a pull request from an account in your "mine" list', pullRequest(AGENT, { bot: true }), everything],
    ['a teammate\'s pull request', pullRequest(MARIA), localOnly],
    ['a bot\'s pull request', pullRequest(RENOVATE, { bot: true }), localOnly],
    ['a fork', pullRequest(MARIA, { fork: true }), localOnly],
    ['your own fork', pullRequest(ME, { fork: true }), localOnly],
    ['a fork from an account in your "mine" list', pullRequest(AGENT, { fork: true }), localOnly],
    ['a pull request with no known author', { _tag: 'PullRequest', fork: false, publicRepo: false }, localOnly],
    ['a branch that follows a pull request ref', { ...ownBranch, mergeRef: 'refs/pull/12/head' }, localOnly],
    ['a branch that follows another remote', { ...ownBranch, remote: 'https://github.com/stranger/app.git' }, localOnly],
    ['a branch fetched from a pull request', { ...ownBranch, fetchedFromPullRequest: true }, localOnly],
    ['a commit that is not on a branch', { _tag: 'LocalChange', fetchedFromPullRequest: false }, localOnly],
  ])('%s', (_name, change, expected) => {
    expect(allowed(decideProviderAccess({ change, person, machine }))).toEqual(expected)
  })

  it('leaves accounts in "mine" off on public repos until you turn them on', () => {
    const change = pullRequest(AGENT, { bot: true, publicRepo: true })
    const off = decideProviderAccess({ change, person, machine })
    expect(allowed(off)).toEqual(localOnly)
    expect(off.planLogin).toMatchObject({ reason: expect.stringContaining('mineOnPublicRepos: true') })
    expect(allowed(decideProviderAccess({ change, person: { ...person, mineOnPublicRepos: true }, machine }))).toEqual(everything)
  })

  it.each([
    ['teammates', pullRequest(MARIA)],
    ['bots', pullRequest(RENOVATE, { bot: true })],
    ['forks', pullRequest(MARIA, { fork: true })],
  ] as const)('uses an API key for %s only after you turn it on', (scope, change) => {
    const off = decideProviderAccess({ change, person, machine })
    expect(off.apiKey).toMatchObject({ _tag: 'Refused', reason: expect.stringContaining(`allowKeyFor: [${scope}]`) })
    const on = decideProviderAccess({ change, person: { ...person, allowKeyFor: [scope] }, machine })
    expect(allowed(on)).toEqual({ planLogin: false, apiKey: true, localModel: true })
    const others = (['teammates', 'bots', 'forks'] as const).filter(name => name !== scope)
    expect(allowed(decideProviderAccess({ change, person: { ...person, allowKeyFor: others }, machine }))).toEqual(localOnly)
  })

  it.each<[string, Partial<ReviewMachine>, string]>([
    ['CI', { ci: true }, 'CI'],
    ['root', { root: true }, 'root'],
    ['a Mac sandbox', { sandbox: 'seatbelt' }, 'Linux'],
    ['Docker', { sandbox: 'docker' }, 'Linux'],
  ])('keeps your login out of %s', (_name, override, reason) => {
    for (const change of [ownBranch, pullRequest(ME)]) {
      const access = decideProviderAccess({ change, person, machine: { ...machine, ...override } })
      expect(allowed(access)).toEqual({ planLogin: false, apiKey: true, localModel: true })
      expect(access.planLogin).toMatchObject({ reason: expect.stringContaining(reason) })
    }
  })

  it('without a sandbox, uses your login only for your own edits', () => {
    const open: ReviewMachine = { ...machine, sandbox: 'none' }
    expect(allowed(decideProviderAccess({ change: ownBranch, person, machine: open }))).toEqual(everything)
    expect(allowed(decideProviderAccess({ change: pullRequest(ME), person, machine: open }))).toEqual({ planLogin: false, apiKey: true, localModel: true })
    // A fork can be hostile, so nothing reviews one without a sandbox.
    expect(allowed(decideProviderAccess({ change: pullRequest(MARIA, { fork: true }), person: { ...person, allowKeyFor: ['forks'] }, machine: open })))
      .toEqual({ planLogin: false, apiKey: false, localModel: false })
  })

  it('does not trust an account when GitHub cannot say who you are', () => {
    const { id: _id, ...unknownPerson } = person
    const access = decideProviderAccess({ change: pullRequest(ME), person: unknownPerson, machine })
    expect(access.planLogin).toMatchObject({ _tag: 'Refused', reason: expect.stringContaining('gh auth login') })
  })
})

const dirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true })
})

/** A paid model over HTTP. It shows if a review ran, because a refused review never calls it. */
async function paidModel(prNumber: number, profileYaml = '') {
  const home = await mkdtemp(join(tmpdir(), 'pulld-trust-'))
  dirs.push(home)
  const profilePath = join(home, 'profile.yaml')
  await writeFile(profilePath, profileYaml)
  const calls: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    if (String(url).endsWith('/v1/models'))
      return Response.json({ data: [{ id: 'paid' }] })
    calls.push(String(url))
    const proposal = { type: 'post_review', prNumber, event: 'COMMENT', body: '', comments: [], findings: [] }
    return Response.json({ choices: [{ message: { role: 'assistant', content: `\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [proposal] })}\n\`\`\`` } }] })
  })
  const env = { HOME: home, PATH: home, PULLD_HTTP_BASE_URL: 'https://models.example.com', PULLD_HTTP_MODEL: 'paid', PULLD_HTTP_API_KEY: 'test-key' }
  return { home, env, profilePath, calls }
}

const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
const ACCOUNTS: Record<string, number> = { 'user': ME, 'users/ana-agent%5Bbot%5D': AGENT }

/** GitHub CLI for one pull request in a private repo, signed in as account 1. */
function github(options: { author: { id: number, login: string, type: string }, headRepo?: string | null, private?: boolean, config?: string }) {
  const reply = (stdout: string, exitCode = 0) => ({ exitCode, stdout, stderr: exitCode ? 'HTTP 404: Not Found' : '' })
  return async (command: string, args: readonly string[]) => {
    const path = args.find(arg => arg.startsWith('repos/') || arg.startsWith('user')) ?? ''
    if (command === 'git')
      return args[0] === 'remote' ? reply('https://github.com/acme/app.git\n') : reply('', 1)
    if (path in ACCOUNTS)
      return reply(`${ACCOUNTS[path]}\n`)
    if (path === 'repos/acme/app/pulls/12') {
      return reply(JSON.stringify({
        number: 12,
        state: 'open',
        title: 'Export rows',
        changed_files: 1,
        user: options.author,
        base: { ref: 'main', sha: BASE, repo: { full_name: 'acme/app', private: options.private ?? true } },
        head: { ref: 'x', sha: HEAD, repo: options.headRepo === null ? null : { full_name: options.headRepo ?? 'acme/app' } },
      }))
    }
    if (path.includes('/compare/')) {
      return reply(args.some(arg => arg.includes('diff'))
        ? 'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-a\n+b\n'
        : JSON.stringify({ files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b' }] }))
    }
    if (options.config && path.includes('/contents/.pulld.yaml'))
      return reply(JSON.stringify({ type: 'file', encoding: 'utf-8', content: options.config }))
    return reply('', 1)
  }
}

const maria = { id: MARIA, login: 'maria', type: 'User' }
const agent = { id: AGENT, login: 'ana-agent[bot]', type: 'Bot' }

describe('a pull request review asks before it spends a credential', () => {
  it.each([
    ['a teammate', { author: maria }, '', 'teammates'],
    ['a bot', { author: { id: RENOVATE, login: 'renovate[bot]', type: 'Bot' } }, '', 'bots'],
    ['a fork', { author: maria, headRepo: 'maria/app' }, '', 'forks'],
    ['a fork that was deleted', { author: maria, headRepo: null }, '', 'forks'],
    ['an account in "mine" on a public repo', { author: agent, private: false }, 'mine: ["ana-agent[bot]"]', 'bots'],
    ['settings that the repo added for itself', { author: maria, config: 'mine: [maria]\nallowKeyFor: [teammates]\n' }, '', 'teammates'],
  ])('refuses %s, and names the setting', async (_name, pull, profileYaml, scope) => {
    const { env, home, profilePath, calls } = await paidModel(12, profileYaml)
    const review = await runLocalReview({ prNumber: 12, cwd: home, env, profilePath, bwrapAvailable: true, exec: github(pull) })
    expect(review).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration', message: expect.stringContaining(`allowKeyFor: [${scope}]`) } })
    expect(review).toMatchObject({ error: { message: expect.stringContaining(profilePath) } })
    expect(calls).toEqual([])
  })

  it.each([
    ['your own', { author: { id: ME, login: 'ana', type: 'User' }, private: false }, ''],
    ['one from your agent', { author: agent }, 'mine: ["ana-agent[bot]"]'],
    ['one from your agent on a public repo, after you turn it on', { author: agent, private: false }, 'mine: ["ana-agent[bot]"]\nmineOnPublicRepos: true'],
    ['a teammate\'s, after you turn it on', { author: maria }, 'allowKeyFor: [teammates]'],
  ])('reviews %s', async (_name, pull, profileYaml) => {
    const { env, home, profilePath, calls } = await paidModel(12, profileYaml)
    const review = await runLocalReview({ prNumber: 12, cwd: home, env, profilePath, bwrapAvailable: true, exec: github(pull) })
    expect(review).toMatchObject({ _tag: 'Ok', value: { status: 'reviewed' } })
    expect(calls.length).toBeGreaterThan(0)
  })
})

describe('a local review asks whose branch it is', () => {
  /** A checkout with uncommitted edits, and an `origin` that offers pull request 12. */
  async function checkout() {
    const model = await paidModel(1)
    const cwd = join(model.home, 'app')
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', ...args], { cwd: model.home, stdio: 'pipe' })
    git('init', '-q', '-b', 'main', cwd)
    const inRepo = (...args: string[]) => git('-C', cwd, ...args)
    await writeFile(join(cwd, 'README.md'), 'a\n')
    inRepo('add', '.')
    inRepo('commit', '-qm', 'init')
    git('clone', '-q', '--bare', cwd, join(model.home, 'origin.git'))
    inRepo('remote', 'add', 'origin', join(model.home, 'origin.git'))
    inRepo('push', '-q', 'origin', 'main:refs/pull/12/head')
    const review = async () => {
      await writeFile(join(cwd, 'README.md'), 'b\n')
      return runLocalReview({ baseRef: 'main', cwd, env: { ...process.env, ...model.env, PATH: process.env.PATH }, profilePath: model.profilePath, bwrapAvailable: true })
    }
    return { ...model, git: inRepo, review }
  }

  it.each<[string, string[][]]>([
    ['fetched from a pull request by name', [['fetch', '-q', 'origin', 'pull/12/head:pr-12'], ['switch', '-q', 'pr-12']]],
    ['made from a fetched pull request', [['fetch', '-q', 'origin', 'pull/12/head'], ['switch', '-q', '-c', 'pr-12', 'FETCH_HEAD']]],
    ['that follows a pull request', [['switch', '-q', '-c', 'x'], ['config', 'branch.x.remote', 'origin'], ['config', 'branch.x.merge', 'refs/pull/12/head']]],
    ['that follows a fork', [['switch', '-q', '-c', 'x'], ['config', 'branch.x.remote', 'https://github.com/maria/app.git'], ['config', 'branch.x.merge', 'refs/heads/x']]],
    ['that is only a detached commit', [['switch', '-q', '--detach']]],
  ])('refuses a branch %s, until you say it is yours', async (_name, commands) => {
    const { git, review, calls } = await checkout()
    for (const command of commands)
      git(...command)
    expect(await review()).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('git switch -c my-change') } })
    expect(calls).toEqual([])

    git('switch', '-q', '-c', 'my-change')
    expect((await review())._tag).toBe('Ok')
  })
})
