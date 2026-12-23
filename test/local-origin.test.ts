import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it } from 'vitest'
import { findUnknownCommit } from '../src/local-origin.ts'

const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true })
})

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'Ana', GIT_AUTHOR_EMAIL: 'ana@example.com', GIT_COMMITTER_NAME: 'Ana', GIT_COMMITTER_EMAIL: 'ana@example.com' }

/**
 * Ana's clone of `origin`. Maria, a stranger, has pull request 12 there and a fork of her own.
 * Her commits carry Ana's name, because anyone can write any name into a commit.
 */
async function clone() {
  const root = await mkdtemp(join(tmpdir(), 'pulld-origin-'))
  dirs.push(root)
  const at = (folder: string) => (...args: string[]) => execFileSync('git', ['-C', join(root, folder), ...args], { env, encoding: 'utf8', stdio: 'pipe' }).trim()
  execFileSync('git', ['init', '-q', '-b', 'main', join(root, 'maria')], { env })
  const maria = at('maria')
  maria('commit', '-q', '--allow-empty', '-m', 'init')
  execFileSync('git', ['clone', '-q', '--bare', join(root, 'maria'), join(root, 'origin')], { env })
  execFileSync('git', ['clone', '-q', join(root, 'origin'), join(root, 'app')], { env })
  maria('switch', '-q', '-c', 'x')
  maria('commit', '-q', '--allow-empty', '--date', '2026-01-02T03:04:05Z', '-m', 'hostile one')
  maria('commit', '-q', '--allow-empty', '--date', '2026-01-02T03:04:06Z', '-m', 'hostile two')
  maria('push', '-q', join(root, 'origin'), 'x:refs/pull/12/head')
  /** Someone with push access adds a commit to main. */
  const advanceMain = () => {
    maria('switch', '-q', 'main')
    maria('commit', '-q', '--allow-empty', '-m', 'teammate')
    maria('push', '-q', join(root, 'origin'), 'main')
    maria('switch', '-q', 'x')
  }
  const check = (folder = 'app', head = 'HEAD', onCall = () => {}) => findUnknownCommit(async (command, args) => {
    onCall()
    const result = spawnSync(command, args, { cwd: join(root, folder), env, encoding: 'utf8' })
    return result.status === 0 ? result.stdout.trim() : undefined
  }, head)
  return { root, at, git: at('app'), maria, advanceMain, check }
}

type Repo = Awaited<ReturnType<typeof clone>>

describe('code that may be someone else\'s', () => {
  it.each<[string, (repo: Repo) => void]>([
    ['a pull request fetched by name', ({ git }) => {
      git('fetch', '-q', 'origin', 'pull/12/head:pr-12')
      git('switch', '-q', 'pr-12')
    }],
    ['a branch made from FETCH_HEAD', ({ git }) => {
      git('fetch', '-q', 'origin', 'pull/12/head')
      git('switch', '-q', '-c', 'x', 'FETCH_HEAD')
    }],
    ['a branch made from the fetched commit id', ({ git }) => {
      git('fetch', '-q', 'origin', 'pull/12/head')
      git('switch', '-q', '-c', 'x', git('rev-parse', 'FETCH_HEAD'))
    }],
    ['a detached pull request', ({ git }) => {
      git('fetch', '-q', 'origin', 'pull/12/head')
      git('switch', '-q', '--detach', 'FETCH_HEAD')
    }],
    ['a fetch setting for pull requests', ({ git }) => {
      git('config', '--add', 'remote.origin.fetch', '+refs/pull/*/head:refs/remotes/origin/pr/*')
      git('fetch', '-q', 'origin')
      git('switch', '-q', 'pr/12')
    }],
    ['one fetch into the names of origin', ({ git }) => {
      git('fetch', '-q', 'origin', '+refs/pull/*/head:refs/remotes/origin/pr/*')
      git('switch', '-q', 'pr/12')
    }],
    ['a wildcard fetch', ({ git }) => {
      git('fetch', '-q', 'origin', '+refs/pull/*/head:refs/heads/pr/*')
      git('switch', '-q', 'pr/12')
    }],
    ['a fetch while Git keeps no log', ({ git }) => {
      git('config', 'core.logAllRefUpdates', 'false')
      git('fetch', '-q', 'origin', 'pull/12/head:pr-12')
      git('switch', '-q', 'pr-12')
    }],
    ['a fetch into the names of origin while Git keeps no log', ({ git }) => {
      git('config', 'core.logAllRefUpdates', 'false')
      git('fetch', '-q', 'origin', '+refs/pull/12/head:refs/remotes/origin/pr/12')
      git('switch', '-q', 'pr/12')
    }],
    ['a log that expired', ({ git }) => {
      git('fetch', '-q', 'origin', 'pull/12/head:pr-12')
      git('switch', '-q', 'pr-12')
      git('commit', '-q', '--amend', '--allow-empty', '-m', 'mine now')
      git('reflog', 'expire', '--expire=now', '--all')
    }],
    ['a branch from another remote', ({ git, root }) => {
      git('remote', 'add', 'maria', join(root, 'maria'))
      git('fetch', '-q', 'maria', 'x:x')
      git('switch', '-q', 'x')
    }],
    ['another remote, without tracking it', ({ git, root }) => {
      git('remote', 'add', 'maria', join(root, 'maria'))
      git('fetch', '-q', 'maria')
      git('switch', '-q', '--no-track', '-c', 'x', 'maria/x')
    }],
    ['a pull by address', ({ git, root }) => git('pull', '-q', join(root, 'maria'), 'x')],
    ['a merge of a pull request into your branch', ({ git }) => {
      git('switch', '-q', '-c', 'mine')
      git('commit', '-q', '--allow-empty', '-m', 'mine')
      git('pull', '-q', '--no-rebase', '--no-edit', 'origin', 'pull/12/head')
      git('commit', '-q', '--allow-empty', '-m', 'mine too')
    }],
    ['a reset onto a pull request', ({ git }) => {
      git('switch', '-q', '-c', 'x')
      git('fetch', '-q', 'origin', 'pull/12/head')
      git('reset', '-q', '--hard', 'FETCH_HEAD')
    }],
    ['a commit that you picked from a pull request', ({ git }) => {
      git('switch', '-q', '-c', 'mine')
      git('fetch', '-q', 'origin', 'pull/12/head')
      git('cherry-pick', '--allow-empty', 'FETCH_HEAD')
    }],
    ['a pull request that you changed', ({ git }) => {
      git('fetch', '-q', 'origin', 'pull/12/head:pr-12')
      git('switch', '-q', 'pr-12')
      git('commit', '-q', '--amend', '--allow-empty', '-m', 'better')
    }],
    ['a pull request that you rebased', ({ git, advanceMain }) => {
      git('fetch', '-q', 'origin', 'pull/12/head:pr-12')
      git('switch', '-q', 'pr-12')
      advanceMain()
      git('pull', '-q', '--rebase=true', 'origin', 'main')
    }],
    ['a branch on top of a rebased pull request', ({ git, advanceMain }) => {
      git('fetch', '-q', 'origin', 'pull/12/head:pr-12')
      git('switch', '-q', 'pr-12')
      advanceMain()
      git('fetch', '-q', 'origin')
      git('rebase', '-q', 'origin/main')
      git('switch', '-q', '-c', 'mine')
      git('commit', '-q', '--allow-empty', '-m', 'mine')
    }],
    ['your branch rebased onto a pull request', ({ git }) => {
      git('switch', '-q', '-c', 'mine')
      git('commit', '-q', '--allow-empty', '-m', 'mine')
      git('fetch', '-q', 'origin', 'pull/12/head')
      git('rebase', '-q', 'FETCH_HEAD')
    }],
    ['a pull request commit that you picked during a rebase', ({ git, root }) => {
      git('switch', '-q', '-c', 'mine')
      git('commit', '-q', '--allow-empty', '-m', 'mine')
      git('fetch', '-q', 'origin', 'pull/12/head')
      const picked = git('rev-parse', 'FETCH_HEAD')
      execFileSync('git', ['-C', join(root, 'app'), 'rebase', '-q', '--keep-empty', '--force-rebase', '--exec', `git cherry-pick --allow-empty ${picked}`, 'origin/main'], { env: { ...env, GIT_AUTHOR_DATE: '' }, stdio: 'pipe' })
    }],
    ['a changed pull request, after Git removed the step before it', ({ git }) => {
      git('switch', '-q', '-c', 'x')
      git('fetch', '-q', 'origin', 'pull/12/head')
      git('reset', '-q', '--hard', 'FETCH_HEAD~1')
      git('commit', '-q', '--amend', '--allow-empty', '-m', 'better')
      git('reflog', 'expire', '--expire=never', '--expire-unreachable=now', 'refs/heads/x')
    }],
    ['a rebased pull request, after Git removed the step before it', ({ git, advanceMain }) => {
      git('switch', '-q', '-c', 'x')
      git('fetch', '-q', 'origin', 'pull/12/head')
      git('reset', '-q', '--hard', 'FETCH_HEAD')
      advanceMain()
      git('pull', '-q', '--rebase=true', 'origin', 'main')
      git('reflog', 'expire', '--expire=never', '--expire-unreachable=now', 'refs/heads/x')
    }],
    ['a pull request in the names of origin, after its log expired', ({ git }) => {
      git('fetch', '-q', 'origin', '+refs/pull/12/head:refs/remotes/origin/pr/12')
      git('switch', '-q', 'pr/12')
      git('reflog', 'expire', '--expire=now', '--all')
    }],
    ['a stranger\'s branch fetched by address into the names of origin', ({ git, root }) => {
      git('fetch', '-q', join(root, 'maria'), '+refs/heads/x:refs/remotes/origin/x')
      git('switch', '-q', 'x')
    }],
    ['a remote that was removed', ({ git }) => {
      git('fetch', '-q', 'origin', 'pull/12/head')
      git('switch', '-q', '-c', 'x', 'FETCH_HEAD')
      git('remote', 'remove', 'origin')
    }],
  ])('notices %s, until you say it is yours', async (_name, act) => {
    const repo = await clone()
    act(repo)
    const unknown = await repo.check()
    expect(unknown).toMatchObject({ tip: repo.git('rev-parse', 'HEAD') })

    repo.git('config', '--add', 'pulldemon.trust', unknown!.tip)
    expect(await repo.check()).toBeUndefined()
    // A later commit from someone else is not covered by what you said.
    repo.maria('commit', '-q', '--allow-empty', '-m', 'hostile three')
    repo.git('fetch', '-q', join(repo.root, 'maria'), 'x')
    repo.git('reset', '-q', '--hard', 'FETCH_HEAD')
    expect(await repo.check()).toBeDefined()
  })

  // Git writes "<command>: <text>" in its log. For some commands the text is the commit subject.
  it.each([
    ['a rebase', (old: string) => `fix: typo (finish): a onto ${old}`, ['rebase', '-q', 'origin/main']],
    ['a pull', () => 'fix: typo: Merge made by hand', ['pull', '-q', '--rebase=true', 'origin', 'main']],
  ])('does not read the subject of a stranger\'s commit as the text of %s', async (_name, subject, command) => {
    const { git, maria, root, advanceMain, check } = await clone()
    advanceMain()
    advanceMain()
    git('fetch', '-q')
    // Everything that Maria copies here is public on main.
    const [old, date] = [git('rev-parse', 'origin/main~1'), git('log', '-1', '--format=%at', 'origin/main')]
    maria('switch', '-q', '-C', 'x', old)
    maria('commit', '-q', '--allow-empty', '--date', `${date} +0000`, '-m', subject(old))
    maria('push', '-q', '-f', join(root, 'origin'), 'x:refs/pull/12/head')
    git('fetch', '-q', 'origin', 'pull/12/head')
    git('switch', '-q', '--detach', 'FETCH_HEAD')
    git(...command)
    expect(await check()).toBeDefined()
  })

  it('shows the first commit on one line, and counts the rest', async () => {
    const { git, maria, root, check } = await clone()
    maria('switch', '-q', '-C', 'y', 'main')
    maria('-c', 'user.name=Maria\u001B[31m Lopez', 'commit', '-q', '--allow-empty', '--author', 'Maria\u001B[31m Lopez <maria@example.com>', '-m', `Fix\u202E the parser ${'and more '.repeat(20)}`)
    maria('commit', '-q', '--allow-empty', '-m', 'second')
    git('fetch', '-q', join(root, 'maria'), 'y:y')
    git('switch', '-q', 'y')
    const unknown = await check()
    expect(unknown).toMatchObject({ count: 2, first: expect.stringMatching(/^[0-9a-f]{7} {2}Fix the parser and more .*… {2}\(Maria\[31m Lopez\)$/) })
    expect(unknown!.first.length).toBeLessThan(110)
  })

  it('notices a pull request at the end of a range', async () => {
    const { git, check } = await clone()
    git('fetch', '-q', 'origin', '+refs/pull/12/head:refs/remotes/origin/pr/12')
    expect(await check('app', 'origin/pr/12')).toBeDefined()
    expect(await check('app', 'no-such-branch')).toBeDefined()
  })

  it.each<[string, (repo: Repo) => void]>([
    ['a branch', ({ git }) => {
      git('fetch', '-q', 'origin', 'refs/pull/12/head:upstream/main')
      git('switch', '-q', 'upstream/main')
    }],
    ['a tag', ({ git }) => {
      git('fetch', '-q', 'origin', 'refs/pull/12/head:refs/tags/upstream/main')
      git('switch', '-q', '--detach', 'refs/tags/upstream/main')
    }],
  ])('does not take %s for the remote branch that you trust', async (_name, act) => {
    const repo = await clone()
    repo.git('remote', 'add', 'upstream', join(repo.root, 'origin'))
    repo.git('fetch', '-q', 'upstream')
    repo.git('config', '--add', 'pulldemon.trust', 'upstream/main')
    act(repo)
    expect(await repo.check()).toBeDefined()
  })

  it('does not accept a short commit id, because a tag can have that name', async () => {
    const { git, check } = await clone()
    const short = git('rev-parse', '--short', 'HEAD')
    git('config', '--add', 'pulldemon.trust', short)
    git('fetch', '-q', 'origin', `refs/pull/12/head:refs/tags/${short}`)
    git('switch', '-q', '--detach', `refs/tags/${short}`)
    expect(await check()).toBeDefined()
  })

  it('notices a fetch by address in a repo without a remote, also from another worktree', async () => {
    const { root, at, check } = await clone()
    execFileSync('git', ['init', '-q', '-b', 'main', join(root, 'solo')], { env })
    at('solo')('commit', '-q', '--allow-empty', '-m', 'one')
    at('solo')('fetch', '-q', join(root, 'maria'), 'x')
    at('solo')('worktree', 'add', '-q', '-b', 'x', join(root, 'tree'), at('solo')('rev-parse', 'FETCH_HEAD'))
    expect(await check('tree')).toBeDefined()
  })

  it('names another remote\'s main branch, which you can trust once', async () => {
    const { git, maria, root, check } = await clone()
    maria('switch', '-q', 'main')
    maria('commit', '-q', '--allow-empty', '-m', 'upstream work')
    git('remote', 'add', 'upstream', join(root, 'maria'))
    git('fetch', '-q', 'upstream')
    git('switch', '-q', '-c', 'mine', 'upstream/main')
    git('commit', '-q', '--allow-empty', '-m', 'mine')
    expect(await check()).toMatchObject({ foundOn: 'upstream/main' })
    git('config', '--add', 'pulldemon.trust', 'upstream/main')
    expect(await check()).toBeUndefined()
  })
})

/** A teammate pushes one commit to a branch of the main remote. */
function pushTeammate({ maria, root }: Repo, branch: string) {
  maria('switch', '-q', '-C', 'theirs', 'main')
  maria('commit', '-q', '--allow-empty', '-m', `teammate on ${branch}`)
  maria('push', '-q', join(root, 'origin'), `HEAD:refs/heads/${branch}`)
}

describe('your own work', () => {
  it.each<[string, (repo: Repo) => void]>([
    ['edits in a fresh clone', () => {}],
    ['a detached copy of main', ({ git }) => git('switch', '-q', '--detach', 'origin/main')],
    ['new commits, also when a message names a pull request', ({ git }) => {
      git('switch', '-q', '-c', 'mine')
      git('commit', '-q', '--allow-empty', '-m', 'fix: fetch pull/12/head again')
      git('commit', '-q', '--allow-empty', '-m', 'two')
    }],
    ['commits that you changed, rebased, renamed and merged', ({ git, advanceMain }) => {
      git('switch', '-q', '-c', 'mine')
      git('commit', '-q', '--allow-empty', '-m', 'one')
      git('commit', '-q', '--amend', '--allow-empty', '-m', 'one, better')
      advanceMain()
      git('pull', '-q', '--rebase=true', 'origin', 'main')
      git('commit', '-q', '--allow-empty', '-m', 'two')
      git('branch', '-m', 'ours')
      git('switch', '-q', 'main')
      git('merge', '-q', '--no-ff', '--no-edit', 'ours')
    }],
    ['a branch on top of a branch that you changed', ({ git }) => {
      git('switch', '-q', '-c', 'first')
      git('commit', '-q', '--allow-empty', '-m', 'one')
      git('commit', '-q', '--amend', '--allow-empty', '-m', 'one, better')
      git('switch', '-q', '-c', 'second')
      git('commit', '-q', '--allow-empty', '-m', 'two')
    }],
    ['a branch made from a fetched main', ({ git, advanceMain }) => {
      advanceMain()
      git('fetch', '-q', 'origin', 'main')
      git('switch', '-q', '-c', 'mine', 'FETCH_HEAD')
    }],
    ['a branch from the parent of your fork, when GitHub CLI knows the parent', ({ git, root, advanceMain }) => {
      execFileSync('git', ['clone', '-q', '--bare', join(root, 'origin'), join(root, 'parent')], { env })
      git('remote', 'add', 'upstream', join(root, 'parent'))
      git('config', 'remote.upstream.gh-resolved', 'base')
      advanceMain()
      git('fetch', '-q', join(root, 'origin'), 'main')
      git('push', '-q', join(root, 'parent'), 'FETCH_HEAD:refs/heads/main')
      git('fetch', '-q', 'upstream')
      git('switch', '-q', '--no-track', '-c', 'mine', 'upstream/main')
      git('commit', '-q', '--allow-empty', '-m', 'one')
    }],
    ['edits in an old clone, after Git removed its old log', ({ git, advanceMain }) => {
      advanceMain()
      git('pull', '-q')
      git('reflog', 'expire', '--expire=now', '--all')
    }],
    ['a plain git pull that makes a merge commit', ({ git, advanceMain }) => {
      git('config', 'pull.rebase', 'false')
      git('commit', '-q', '--allow-empty', '-m', 'mine')
      advanceMain()
      git('pull', '--no-edit')
    }],
    ['an amended commit, when Git shows signatures', ({ git }) => {
      git('config', 'log.showSignature', 'true')
      git('switch', '-q', '-c', 'mine')
      git('commit', '-q', '--allow-empty', '-m', 'one')
      git('commit', '-q', '--amend', '--allow-empty', '-m', 'better')
    }],
    ['a teammate\'s branch of origin, merged into yours', (repo) => {
      pushTeammate(repo, 'theirs')
      repo.git('fetch', '-q')
      repo.git('switch', '-q', '-c', 'mine')
      repo.git('commit', '-q', '--allow-empty', '-m', 'mine')
      repo.git('merge', '-q', '--no-edit', 'origin/theirs')
    }],
    ['a branch from a local copy of origin/next', (repo) => {
      pushTeammate(repo, 'next')
      repo.git('fetch', '-q')
      repo.git('switch', '-q', 'next')
      repo.git('switch', '-q', '-c', 'mine')
      repo.git('commit', '-q', '--allow-empty', '-m', 'mine')
    }],
    ['an amended commit in a detached worktree', ({ git, at, root }) => {
      git('worktree', 'add', '-q', '--detach', join(root, 'tree'))
      at('tree')('commit', '-q', '--allow-empty', '-m', 'one')
      at('tree')('commit', '-q', '--amend', '--allow-empty', '-m', 'better')
      git('switch', '-q', '--detach', at('tree')('rev-parse', 'HEAD'))
    }],
    ['a fetch of main and a pull request in one command', ({ git, advanceMain }) => {
      advanceMain()
      git('fetch', '-q', 'origin', 'main', 'pull/12/head')
      git('switch', '-q', '-c', 'mine', 'origin/main')
    }],
    ['a pushed branch, when the only remote has another name', ({ git }) => {
      git('remote', 'rename', 'origin', 'github')
      git('switch', '-q', '-c', 'mine')
      git('commit', '-q', '--allow-empty', '-m', 'one')
      git('push', '-q', '-u', 'github', 'mine')
      git('reflog', 'expire', '--expire=now', 'refs/heads/mine')
    }],
  ])('allows %s', async (_name, act) => {
    const repo = await clone()
    act(repo)
    expect(await repo.check()).toBeUndefined()
  })

  it('allows a branch that you pushed from another machine', async () => {
    const { git, at, root, check } = await clone()
    git('switch', '-q', '-c', 'mine')
    git('commit', '-q', '--allow-empty', '-m', 'one')
    git('push', '-q', '-u', 'origin', 'mine')
    execFileSync('git', ['clone', '-q', join(root, 'origin'), join(root, 'laptop')], { env })
    at('laptop')('switch', '-q', 'mine')
    expect(await check('laptop')).toBeUndefined()
    expect(await check('laptop', 'origin/mine')).toBeUndefined()
  })

  it('finds a teammate\'s commit below many local branches without a long search', async () => {
    const repo = await clone()
    pushTeammate(repo, 'next')
    repo.git('fetch', '-q')
    for (let index = 0; index < 12; index++) {
      repo.git('switch', '-q', '--no-track', '-c', `aa-${index}`, 'origin/next')
      for (let step = 0; step < 4; step++)
        repo.git('commit', '-q', '--amend', '--allow-empty', '-m', `step ${step}`)
      repo.git('reset', '-q', '--hard', 'origin/next')
    }
    let calls = 0
    expect(await repo.check('app', 'HEAD', () => calls++)).toBeUndefined()
    expect(calls).toBeLessThan(40)
  })

  it('allows a new worktree', async () => {
    const { git, at, root, check } = await clone()
    git('worktree', 'add', '-q', '-b', 'mine', join(root, 'tree'))
    at('tree')('commit', '-q', '--allow-empty', '-m', 'one')
    expect(await check('tree')).toBeUndefined()
  })

  it('allows a repo that never had a remote', async () => {
    const { root, at, check } = await clone()
    execFileSync('git', ['init', '-q', '-b', 'main', join(root, 'solo')], { env })
    at('solo')('commit', '-q', '--allow-empty', '-m', 'one')
    at('solo')('reflog', 'expire', '--expire=now', '--all')
    expect(await check('solo')).toBeUndefined()
  })
})
