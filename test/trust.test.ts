import type { UnknownCommit } from '../src/local-origin.ts'
import type { ProviderAccess, ReviewedChange, ReviewMachine, TrustedPerson } from '../src/trust.ts'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runLocalReview } from '../src/index.ts'
import { createLocalReviewDrivers } from '../src/local-readiness.ts'
import { DEFAULT_DAEMON_PROFILE, mergeDaemonProfile } from '../src/profile.ts'
import { readAccountId, readPullRequestChange, readReviewMachine } from '../src/trust-facts.ts'
import { decideProviderAccess } from '../src/trust.ts'

const ME = 1
const AGENT = 2
const RENOVATE = 3
const MARIA = 4

const person: TrustedPerson = { id: ME, mineIds: [AGENT], mineOnPublicRepos: false, allowKeyFor: [], profilePath: '/home/ana/.config/pulld/profile.yaml' }
const machine: ReviewMachine = { sandbox: 'bwrap', ci: false, root: false }
const ownEdits: ReviewedChange = { _tag: 'LocalChange' }
const unknownBranch: ReviewedChange = { _tag: 'LocalChange', unknownCommit: { tip: 'd'.repeat(40), count: 1, first: 'ccccccc  "Fix the parser" by "Maria Lopez"' } }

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
  it('refuses a ChatGPT login on a Mac, where a Claude login works', () => {
    const mac = decideProviderAccess({ change: ownEdits, person, machine: { ...machine, sandbox: 'seatbelt', mac: true } })
    expect(allowed(mac)).toEqual(everything)
    expect(mac.chatGptLogin).toMatchObject({ _tag: 'Refused', reason: 'Pulldemon cannot use your ChatGPT login on a Mac yet. Use Claude Code or a local model.' })
  })

  // OpenAI asks for an API key when a program runs Codex without a person.
  it('keeps a ChatGPT login for reviews that a person starts', () => {
    const alone = decideProviderAccess({ change: ownEdits, person, machine: { ...machine, unattended: true } })
    expect(allowed(alone)).toEqual(everything)
    expect(alone.chatGptLogin).toMatchObject({ _tag: 'Refused', reason: expect.stringContaining('OpenAI asks for a key when nobody starts the review.') })
  })

  it.each<[string, ReviewedChange, ReturnType<typeof allowed>]>([
    ['your own edits', ownEdits, everything],
    ['a local branch with a commit from somewhere else', unknownBranch, localOnly],
    ['your pull request', pullRequest(ME), everything],
    ['your pull request on a public repo', pullRequest(ME, { publicRepo: true }), everything],
    ['a pull request from an account in your "mine" list', pullRequest(AGENT, { bot: true }), everything],
    ['a teammate\'s pull request', pullRequest(MARIA), localOnly],
    ['a bot\'s pull request', pullRequest(RENOVATE, { bot: true }), localOnly],
    ['a fork', pullRequest(MARIA, { fork: true }), localOnly],
    ['your own fork', pullRequest(ME, { fork: true }), localOnly],
    ['a fork from an account in your "mine" list', pullRequest(AGENT, { fork: true }), localOnly],
    ['a pull request with no known author', { _tag: 'PullRequest', fork: false, publicRepo: false }, localOnly],
  ])('%s', (_name, change, expected) => {
    expect(allowed(decideProviderAccess({ change, person, machine }))).toEqual(expected)
    // A ChatGPT login follows the same rule when a person starts the review, with or without a sandbox.
    for (const sandbox of ['bwrap', 'none'] as const) {
      const byHand = decideProviderAccess({ change, person, machine: { ...machine, sandbox } })
      expect(byHand.chatGptLogin).toEqual(byHand.planLogin)
      const alone = decideProviderAccess({ change, person, machine: { ...machine, sandbox, unattended: true } })
      expect(allowed(alone)).toEqual(allowed(byHand))
      expect(alone.chatGptLogin._tag).toBe('Refused')
    }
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
    expect(off.apiKey).toMatchObject({ _tag: 'Refused', setting: expect.stringContaining(`allowKeyFor: [${scope}]`) })
    const on = decideProviderAccess({ change, person: { ...person, allowKeyFor: [scope] }, machine })
    expect(allowed(on)).toEqual({ planLogin: false, apiKey: true, localModel: true })
    const others = (['teammates', 'bots', 'forks'] as const).filter(name => name !== scope)
    expect(allowed(decideProviderAccess({ change, person: { ...person, allowKeyFor: others }, machine }))).toEqual(localOnly)
  })

  it.each<[string, Partial<ReviewMachine>, string]>([
    ['CI', { ci: true }, 'CI'],
    ['root', { root: true }, 'root'],
    ['Docker', { sandbox: 'docker' }, 'Docker'],
  ])('keeps your login out of %s', (_name, override, reason) => {
    for (const change of [ownEdits, pullRequest(ME)]) {
      const access = decideProviderAccess({ change, person, machine: { ...machine, ...override } })
      expect(allowed(access)).toEqual({ planLogin: false, apiKey: true, localModel: true })
      expect(access.planLogin).toMatchObject({ reason: expect.stringContaining(reason) })
    }
  })

  it('without a sandbox, spends nothing on a change that is not yours', () => {
    const open: ReviewMachine = { ...machine, sandbox: 'none' }
    const generous = { ...person, allowKeyFor: ['teammates', 'bots', 'forks'] as const }
    for (const change of [unknownBranch, pullRequest(MARIA), pullRequest(RENOVATE, { bot: true })])
      expect(allowed(decideProviderAccess({ change, person: generous, machine: open }))).toEqual(localOnly)
    expect(allowed(decideProviderAccess({ change: ownEdits, person, machine: open }))).toEqual(everything)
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
      return reply(JSON.stringify({ id: ACCOUNTS[path], login: 'ana' }))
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

  // A provider has rules of its own, for a key or a model. None of them may answer before the refusal.
  it.each([
    ['everything set up', { ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k', CODEX_API_KEY: 'k', PULLD_OPENCODE_MODEL: 'openai/gpt-5.5', PULLD_HTTP_BASE_URL: 'http://127.0.0.1:9', PULLD_HTTP_MODEL: 'local' }],
    ['no key and no model', { PULLD_HTTP_BASE_URL: 'http://127.0.0.1:9' }],
  ])('keeps every provider away from a refused credential, with %s', async (_name, vars) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [{ id: 'local' }] }))
    const refused = (reason: string) => ({ _tag: 'Refused' as const, reason })
    const access = { planLogin: refused('no login'), chatGptLogin: refused('no login'), apiKey: refused('no key'), localModel: refused('no model') }
    for (const sandboxed of [true, false]) {
      const drivers = createLocalReviewDrivers({ env: { HOME: '/nowhere', PATH: '/nowhere', ...vars }, sandboxed, access })
      expect(drivers.map(driver => driver.id).sort()).toEqual(['agy', 'claude', 'codex', 'http', 'opencode'])
      for (const driver of drivers)
        expect(await driver.probe(), driver.id).toMatchObject({ ready: false, detail: expect.stringMatching(/^no (?:login|key|model)$/) })
    }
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
  git('clone', '-q', join(model.home, 'origin.git'), 'stranger')
  git('-C', join(model.home, 'stranger'), 'commit', '-q', '--allow-empty', '-m', 'their work')
  git('-C', join(model.home, 'stranger'), 'push', '-q', 'origin', 'main:refs/pull/12/head')
  const review = async () => {
    await writeFile(join(cwd, 'README.md'), 'b\n')
    return runLocalReview({ baseRef: 'main', cwd, env: { ...process.env, ...model.env, PATH: process.env.PATH }, profilePath: model.profilePath, bwrapAvailable: true })
  }
  return { ...model, cwd, git: inRepo, review }
}

it.each(['codex', 'http'] as const)('says once how to allow a key when you name %s', async (driver) => {
  const { env, home, profilePath } = await paidModel(12)
  const review = await runLocalReview({ prNumber: 12, driver, cwd: home, env: { ...env, OPENAI_API_KEY: 'test-key' }, profilePath, bwrapAvailable: true, exec: github({ author: maria }) })
  const message = review._tag === 'Err' ? review.error.message : ''
  expect(message.split('To use an API key anyway')).toHaveLength(2)
  expect(message).toContain('maria opened this pull request.')
})

describe('a local review asks whose branch it is', () => {
  it('names the commit and one command, which is enough to go on', async () => {
    const { git, review, calls } = await checkout()
    git('fetch', '-q', 'origin', 'pull/12/head:pr-12')
    git('switch', '-q', 'pr-12')
    const tip = String(git('rev-parse', 'HEAD')).trim()
    const refused = await review()
    expect(refused).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining([
      'This change has a commit that you may not have written.',
      '',
      `  ${tip.slice(0, 7)}  "their work" by "Ana"`,
      '',
      'If you have read this code and trust it, run this, then try again:',
      `  git config --add pulldemon.trust ${tip}`,
    ].join('\n')) } })
    // No other way out, no setting and no file path. A person who works with a colleague meets this on day one.
    expect(refused).toMatchObject({ error: { message: expect.not.stringMatching(/allowKeyFor|OPENAI_API_KEY|--driver/) } })
    expect(calls).toEqual([])

    git('config', '--add', 'pulldemon.trust', tip)
    expect((await review())._tag).toBe('Ok')
  })

  it('reviews your own branch', async () => {
    const { git, review } = await checkout()
    git('switch', '-q', '-c', 'mine')
    git('commit', '-q', '--allow-empty', '-m', 'fix: read FETCH_HEAD and pull/12/head')
    expect((await review())._tag).toBe('Ok')
  })
})

describe('the words about unknown commits', () => {
  const refusal = (unknownCommit: Partial<UnknownCommit>): string => {
    const change = { _tag: 'LocalChange' as const, unknownCommit: { tip: 'd'.repeat(40), count: 1, first: 'ccccccc  "Fix"', ...unknownCommit } }
    const { planLogin } = decideProviderAccess({ change, person, machine })
    return planLogin._tag === 'Refused' ? `${planLogin.reason}\n${planLogin.next}` : ''
  }

  it.each([
    [1, 'This change has a commit that you may not have written.'],
    [3, 'This change has 3 commits that you may not have written. The first is:'],
    [1001, 'This change has more than 1,000 commits that you may not have written. The newest is:'],
    [undefined, 'This change has commits that Pulldemon could not count, and that you may not have written. The newest is:'],
  ])('says how many commits the command trusts: %s', (count, reason) => {
    expect(refusal({ count })).toContain(reason)
  })

  it('names the branch when another remote holds them', () => {
    expect(refusal({ foundOn: 'maria/x' })).toContain('If you have read this code, and trust everyone who can push there, run this, then try again:\n  git config --add pulldemon.trust maria/x')
  })

  it('prints no command with text that a terminal could run', () => {
    expect(refusal({ foundOn: 'maria/a;touch b' })).toContain(`pulldemon.trust ${'d'.repeat(40)}`)
    expect(refusal({ tip: 'feature/x' })).not.toContain('pulldemon.trust')
  })
})

describe('without the sandbox', () => {
  it('never spends a login or a key on a pull request that you checked out', async () => {
    const { git, home, cwd } = await checkout()
    git('fetch', '-q', 'origin', 'pull/12/head:pr-12')
    git('switch', '-q', 'pr-12')
    await writeFile(join(cwd, 'README.md'), 'b\n')
    await writeFile(join(home, 'codex'), `#!/bin/sh\ntouch ${join(home, 'started')}\n`, { mode: 0o755 })
    const env = { HOME: home, PATH: `${home}:/usr/bin:/bin`, CODEX_API_KEY: 'test-key' }
    const profile = { ...DEFAULT_DAEMON_PROFILE, allowKeyFor: ['forks' as const] }
    const review = await runLocalReview({ baseRef: 'main', driver: 'codex', cwd, env, profile, unsafeNoSandbox: true })
    const message = review._tag === 'Err' ? review.error.message : ''
    expect(message).toContain('may not have written')
    // Trusting the commit here would run a stranger's code in the real home folder.
    expect(message).toContain('Run the review again without --unsafe-no-sandbox.')
    expect(message).not.toContain('pulldemon.trust')
    expect(existsSync(join(home, 'started'))).toBe(false)
  })

  it.each([
    ['codex', 'OPENAI_API_KEY'],
    ['opencode', 'OPENAI_API_KEY'],
  ] as const)('counts %s with %s as a login, because it can prefer a stored login', async (driver, key) => {
    const { home, profilePath } = await paidModel(12)
    const own = { author: { id: ME, login: 'ana', type: 'User' } }
    const review = await runLocalReview({ prNumber: 12, driver, cwd: home, env: { HOME: home, PATH: home, [key]: 'test-key' }, profilePath, unsafeNoSandbox: true, exec: github(own) })
    expect(review).toMatchObject({ _tag: 'Err', error: { message: expect.stringMatching(/without --unsafe-no-sandbox.*CODEX_API_KEY/s) } })
  })
})

describe('the facts that the gate reads', () => {
  it.each([
    ['CI', { CI: 'true' }, { ci: true }],
    ['a CI value of 1', { CI: '1' }, { ci: true }],
    ['GitHub Actions', { GITHUB_ACTIONS: 'true' }, { ci: true }],
    ['a CI value that means no', { CI: 'false' }, { ci: false }],
    ['your own machine', {}, { ci: false }],
  ])('notices %s', (_name, env, expected) => {
    expect(readReviewMachine(env, 'bwrap', 'linux')).toMatchObject(expected)
  })

  it('notices root', () => {
    const getuid = vi.spyOn(process, 'getuid')
    expect(readReviewMachine({}, 'bwrap', 'linux').root).toBe(false)
    getuid.mockReturnValue(0)
    expect(readReviewMachine({}, 'bwrap', 'linux').root).toBe(true)
  })

  it('assumes a fork and a public repo when GitHub leaves out the facts', () => {
    const user = { id: ME, login: 'ana', type: 'User' }
    expect(readPullRequestChange({ user, base: {}, head: {} })).toMatchObject({ fork: true, publicRepo: true })
    expect(readPullRequestChange({ user, base: { repo: { full_name: 'acme/app' } }, head: { repo: { full_name: 'Acme/App' } } })).toMatchObject({ fork: false, publicRepo: true })
    expect(readPullRequestChange(null)).toMatchObject({ fork: true, publicRepo: true })
  })

  it.each([undefined, '', 'HTTP 404', '[]', '{"id":"1"}', '{"id":0}'])('knows no account from the answer %j', (answer) => {
    expect(readAccountId(answer)).toBeUndefined()
  })

  it('never takes trust settings from an override, which a plugin can supply', () => {
    const merged = mergeDaemonProfile({ ...DEFAULT_DAEMON_PROFILE, mine: ['ana-agent'] }, { mine: ['maria'], mineOnPublicRepos: true, allowKeyFor: ['forks'] })
    expect(merged.mine).toEqual(['ana-agent'])
    expect(merged.mineOnPublicRepos).toBeUndefined()
    expect(merged.allowKeyFor).toBeUndefined()
  })
})
