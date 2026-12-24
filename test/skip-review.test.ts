import type { Scenario } from './fixtures/pull-request.ts'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runAction } from '../src/action.ts'
import { reviewForRevision } from '../src/action/review-status.ts'
import { neutralizeGitHubMarkdown } from '../src/markdown-neutralize.ts'
import { createSafeOutputsPublisher } from '../src/publisher.ts'
import { loadEffectiveRepoPulldConfigFromReader } from '../src/repo-policy.ts'
import { readFinishedReview, readReviewResult, renderCanonicalReviewComment, renderWorkingStatusComment } from '../src/review-format.ts'
import { cleanSkipReason, readSkipLine } from '../src/skip-review.ts'
import { ok } from '../src/types.ts'
import { lintReviewText } from './fixtures/comment-lint.ts'
import { HEAD, reviewed, reviewPullRequest } from './fixtures/pull-request.ts'

const owner = { login: 'lead', type: 'User', association: 'OWNER' }
const LINE = '[skip review] Only a version bump.'
const OLD = '1'.repeat(40)
const AT = `[\`${HEAD.slice(0, 7)}\`](https://github.com/acme/app/commit/${HEAD})`

/** Runs one pull request with the line in its description. */
const run = (scenario: Partial<Scenario> = {}) => reviewPullRequest({ jobs: [reviewed([])], author: owner, description: `Bumps it.\n\n${LINE}`, ...scenario })

describe('the line in the description', () => {
  it.each([
    [LINE, 'Only a version bump.'],
    ['## What\n\nWords.\r\n[Skip Review]\r\n', ''],
    ['   [skip review]\treason', 'reason'],
  ])('counts at the start of a line: %j', (description, reason) => {
    expect(readSkipLine(description)?.reason).toBe(reason)
  })

  it.each([
    undefined,
    null,
    '',
    'Add [skip review] to skip it.',
    '`[skip review]`',
    '> [skip review]',
    '```\n[skip review]\n```',
    '~~~md\n[skip review]\n~~~',
    '    [skip review]',
    '\t[skip review]',
    '<!-- [skip review] -->',
    '<!--\n[skip review]\n-->',
    '- [skip review]',
    '[skip review](https://example.com)',
    '[skip review]: https://example.com',
    '[skip reviews]',
    '[skip-review]',
    '\\[skip review]',
  ])('is only text here: %j', (description) => {
    expect(readSkipLine(description)).toBeUndefined()
  })

  it('shows the reason as short plain text', () => {
    expect(cleanSkipReason('**Docs** only <img src=x onerror=1> ![a](https://x.example/y.png) @lead fixes #12 <!-- pulld:result -->')).toBe('Docs only img src=x onerror=1 !a(https://x.example/y.png) @​lead f​ixes #12 !-- pulld:result --')
    const long = cleanSkipReason(`${'word '.repeat(60)}`)
    expect(long.length).toBeLessThanOrEqual(123)
    expect(long).toMatch(/word\.\.\.$/)
  })
})

describe('a pull request whose author asks for no review', () => {
  it('starts no reviewer, and says so in plain words', async () => {
    const seen = await run()
    expect(seen).toMatchObject({ started: 0, check: 'neutral', jobFails: false, labels: [], autoMerge: false, newComments: 1 })
    expect(seen.comment.split('\n').filter(line => !line.startsWith('<')).join('\n').trim()).toBe([
      '⚪ **Not reviewed. The author asked for no review.**',
      '',
      `Nobody reviewed ${AT}. The author wrote: "Only a version bump." This will not block your merge.`,
      '',
      'To get a review, remove the `[skip review]` line from the description.',
    ].join('\n'))
    expect(lintReviewText(seen.comment, 'comment')).toEqual([])
    expect(seen.checkText).toContain('Not reviewed. The author asked for no review.')
    expect(seen.checkText).not.toMatch(/\bready\b|no problems/i)
    expect(readReviewResult(seen.comment)).toEqual({ result: 'skipped', skippedCommit: HEAD, problems: [] })
    expect(seen.outputs).toMatchObject({ 'review-status': 'skipped', 'review-reason': 'author_asked', 'review-retryable': 'false', 'review-verdict': '' })
  })

  it('needs no reason', async () => {
    expect((await run({ description: '[skip review]' })).comment).toContain(`Nobody reviewed ${AT}. This will not block your merge.`)
  })

  it('changes the same comment after another push', async () => {
    const first = await run()
    const seen = await run({ earlier: { commit: OLD, blocks: false }, edit: () => first.comment.replaceAll(HEAD, OLD) })
    expect(seen).toMatchObject({ started: 0, newComments: 0, check: 'neutral' })
    expect(readReviewResult(seen.comment)?.skippedCommit).toBe(HEAD)
  })

  it('takes away the label of an older review that was ready', async () => {
    const seen = await run({ earlier: { commit: OLD, blocks: false }, label: 'pulld:ready' })
    expect(seen).toMatchObject({ started: 0, check: 'neutral', labels: [] })
    expect(readFinishedReview(seen.comment)?.result).toBe('ready')
  })

  it('keeps the block of an older review, and says it', async () => {
    const seen = await run({ earlier: { commit: OLD, blocks: true } })
    expect(seen).toMatchObject({ started: 0, check: 'failure', jobFails: true, labels: ['pulld:blocked'] })
    expect(seen.comment).toContain('The review check fails until a review finishes. The last review found a problem to fix.')
    expect(seen.comment).not.toContain('will not block')
    expect(lintReviewText(seen.comment, 'comment')).toEqual([])
    expect(readFinishedReview(seen.comment)).toMatchObject({ result: 'blocked', problems: [{ summary: 'Login check is skipped' }] })
    const again = await run({ earlier: { commit: OLD, blocks: true }, edit: () => seen.comment })
    expect(again).toMatchObject({ started: 0, check: 'failure', jobFails: true, labels: ['pulld:blocked'] })
  })

  it('leaves the result of a commit that has a review already', async () => {
    const seen = await run({ earlier: { commit: HEAD, blocks: false } })
    expect(seen).toMatchObject({ started: 0, newComments: 0 })
    expect(readReviewResult(seen.comment)?.result).toBe('ready')
  })

  it.each([
    ['its own', { login: 'pulld-bot[bot]', type: 'Bot' }, false, 'neutral'],
    ['a person\'s', { login: 'teammate', type: 'User' }, true, 'neutral'],
    ['another bot\'s', { login: 'renovate[bot]', type: 'Bot' }, true, 'failure'],
  ])('turns off only its own auto-merge: %s', async (_name, autoMergeBy, autoMerge, check) => {
    const seen = await run({ autoMergeBy })
    expect(seen).toMatchObject({ started: 0, autoMerge, check })
    expect(seen.comment.includes('Auto-merge may still be on.')).toBe(check === 'failure')
  })

  it('never turns on auto-merge', async () => {
    expect(await run({ wantsAutoMerge: true, policy: 'preset: balanced\nautoMerge: true\n' })).toMatchObject({ started: 0, autoMerge: false })
  })
})

describe('who can ask for no review', () => {
  it.each<[string, NonNullable<Scenario['author']>]>([
    ['a teammate', { login: 'mate', type: 'User', association: 'MEMBER' }],
    ['a person who can push, with a private membership', { login: 'mate', type: 'User', association: 'CONTRIBUTOR', permission: 'write' }],
    ['the App of the owner', { login: 'acme-agent[bot]', type: 'Bot', appOwner: { login: 'acme', type: 'Organization' } }],
  ])('works for %s', async (_name, author) => {
    expect((await run({ author })).started).toBe(0)
  })

  it.each<[string, NonNullable<Scenario['author']>]>([
    ['a stranger', { login: 'stranger', type: 'User', association: 'NONE' }],
    ['a person who can only read', { login: 'reader', type: 'User', association: 'CONTRIBUTOR', permission: 'read' }],
    ['the App of somebody else', { login: 'other[bot]', type: 'Bot', appOwner: { login: 'other', type: 'Organization' } }],
    ['an App that GitHub does not show', { login: 'hidden[bot]', type: 'Bot' }],
  ])('does nothing for %s', async (_name, author) => {
    const seen = await run({ author })
    expect(seen.started).toBe(1)
    expect(seen.comment).not.toMatch(/skip|asked/)
  })
})

describe('a pull request that gets its review anyway', () => {
  it.each([
    ['src/auth.ts', 'preset: balanced\n'],
    ['AGENTS.md', 'preset: balanced\n'],
    ['src/fees.ts', 'preset: balanced\nmergeRisk:\n  sensitivePaths: [src/fees.ts]\n'],
    ['deploy/run.ts', 'preset: balanced\nprotectedPaths: [deploy/**]\n'],
  ])('reads %s and says why', async (path, policy) => {
    const seen = await run({ path, policy })
    expect(seen.started).toBe(1)
    expect(seen.comment).toContain(`The author asked to skip this review. A change to \`${path}\` always gets one.`)
    expect(readReviewResult(seen.comment)?.skippedCommit).toBeUndefined()
  })

  it('does not count a patch bump of a package as a change to a listed file', async () => {
    const bump = (patch: string) => run({ path: 'package.json', patch })
    expect((await bump('@@ -1,4 +1,4 @@\n {\n   "name": "app",\n-  "version": "1.2.3",\n+  "version": "1.2.4",\n   "type": "module",')).started).toBe(0)
    expect((await bump('@@ -1,4 +1,4 @@\n {\n   "name": "app",\n-  "postinstall": "a",\n+  "postinstall": "b",\n   "type": "module",')).started).toBe(1)
  })

  it('follows the setting of the owner on the base branch', async () => {
    const seen = await run({ policy: 'preset: balanced\nallowSkipReview: false\n' })
    expect(seen.started).toBe(1)
    expect(seen.comment).toContain('The author asked to skip this review. The settings of this repository do not allow that.')
  })

  it('reviews when it cannot read the settings, and never ends green when it cannot read the earlier result', async () => {
    const seen = await run({ policy: 'allowSkipReview: maybe\n' })
    expect(seen.started).toBe(1)
    expect(seen.comment).toContain('We could not check if this repository allows that.')
    expect(await run({ commentsFail: true })).toMatchObject({ jobFails: true, error: 'GitHub returned HTTP 403.' })
  })

  it.each(['command', 'label', 'button'] as const)('reviews when a person asks with a %s', async (askedBy) => {
    const seen = await run({ askedBy })
    expect(seen.started).toBe(1)
    expect(seen.comment).not.toContain('asked to skip')
  })
})

describe('coming back', () => {
  it('reviews the whole change when the line is gone, also after an older review', async () => {
    const earlier = { commit: OLD, blocks: true }
    const skipped = await run({ earlier })
    // GitHub sends the old description again when a person runs the workflow again.
    const seen = await run({ description: 'Bumps it.', descriptionBefore: LINE, earlier, edit: () => skipped.comment })
    expect(seen).toMatchObject({ started: 1, newComments: 0 })
    expect(JSON.stringify(seen.job)).not.toContain('incremental')
    // The skip in between changes nothing about the open problem.
    expect(JSON.stringify(seen.job)).toContain('Login check is skipped')
    const { check, labels, comment } = await run({ description: 'Bumps it.', earlier })
    expect(seen).toMatchObject({ check, labels, comment })
  })

  it('never stops at "nothing new" while the comment still says that nobody reviewed the commit', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'pulld-skip-'))
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: workspaceDir, encoding: 'utf8' }).trim()
    const commit = async (path: string, text: string) => {
      await mkdir(dirname(join(workspaceDir, path)), { recursive: true })
      await writeFile(join(workspaceDir, path), text)
      git('add', '-A')
      git('commit', '-qm', path)
      return git('rev-parse', 'HEAD')
    }
    git('init', '-q', '-b', 'main')
    const base = await commit('.pulld.yaml', 'mergeRisk:\n  ignorePaths: [generated/**]\n')
    const older = await commit('src/a.ts', 'a')
    const headSha = await commit('generated/schema.json', '{}')
    const review = { repository: 'acme/app', prNumber: 7, headSha: older, baseRef: 'main', reviewedBaseSha: base, findings: [] }
    const ready = renderCanonicalReviewComment(review)
    const skipped = renderWorkingStatusComment({ prNumber: 7, headSha, lastReviewedSha: older, previousReview: readFinishedReview(ready)!, status: { result: 'skipped', state: 'declined' } })
    const pull = { number: 7, state: 'open', draft: false, body: 'Words.', user: { login: 'lead', type: 'User' }, author_association: 'OWNER', labels: [], auto_merge: null, head: { sha: headSha, ref: 'change', repo: { full_name: 'acme/app' } }, base: { sha: base, ref: 'main', repo: { full_name: 'acme/app' } } }
    const countJobs = async (comment: string) => {
      let jobs = 0
      await runAction({
        relayUrl: 'https://relay.example.com',
        repository: 'acme/app',
        headSha,
        baseRef: 'main',
        workspaceDir,
        eventName: 'pull_request',
        eventPayload: { action: 'synchronize', pull_request: pull, repository: { full_name: 'acme/app' } },
        relayToken: 'static-client-token',
        githubToken: 'ghs_test_token',
        onLog: () => {},
        fetch: async (input, init) => {
          const { pathname } = new URL(String(input instanceof Request ? input.url : input))
          if (pathname === '/v1/jobs') {
            jobs++
            return Response.json({}, { status: 503 })
          }
          if (pathname.endsWith('/pulls/7'))
            return Response.json(pull)
          if (pathname.endsWith('/pulls/7/files'))
            return Response.json(['src/a.ts', 'generated/schema.json'].map(filename => ({ filename, status: 'added', additions: 1, deletions: 0, patch: '@@ -0,0 +1 @@\n+a' })))
          if (pathname.endsWith('/issues/7/comments') && init?.method !== 'POST')
            return Response.json([{ id: 91, body: comment, user: { login: 'github-actions[bot]', type: 'Bot' } }])
          return Response.json(pathname.endsWith('/comments') ? [] : { id: 91, body: comment })
        },
      })
      return jobs
    }
    expect(await countJobs(ready)).toBe(0)
    expect(await countJobs(skipped)).toBe(1)
    await rm(workspaceDir, { recursive: true })
  })
})

describe('the stored result', () => {
  it('names a skip on purpose, and an older skip stays what it was', async () => {
    const { comment } = await run()
    const revision = { headSha: HEAD, base: 'main', baseSha: 'b'.repeat(40) }
    expect(reviewForRevision(comment, revision)).toBe('skipped by the author')
    expect(reviewForRevision(comment, { ...revision, headSha: OLD })).toBe('incomplete')
    const superseded = renderWorkingStatusComment({ prNumber: 7, headSha: HEAD, status: { result: 'skipped', state: 'skipped' } })
    expect(readReviewResult(superseded)).toEqual({ result: 'skipped', problems: [] })
    expect(reviewForRevision(superseded, revision)).toBe('incomplete')
  })
})

describe('allowSkipReview', () => {
  const read = async (files: Record<string, string>) => {
    const loaded = await loadEffectiveRepoPulldConfigFromReader(['apps/a/x.ts', 'apps/b/y.ts'], async path => ok(files[path] ?? null))
    return loaded._tag === 'Ok' ? loaded.value.allowSkipReview !== false : loaded.error.message
  }

  it('is on until any file on the way to a changed file turns it off', async () => {
    expect(await read({})).toBe(true)
    expect(await read({ '.pulld.yaml': 'allowSkipReview: false\n' })).toBe(false)
    expect(await read({ 'apps/b/.pulld.yaml': 'allowSkipReview: false\n' })).toBe(false)
    expect(await read({ '.pulld.yaml': 'allowSkipReview: false\n', 'apps/a/.pulld.yaml': 'allowSkipReview: true\n', 'apps/b/.pulld.yaml': 'allowSkipReview: true\n' })).toBe(false)
    expect(await read({ '.pulld.yaml': 'allowSkipReview: maybe\n' })).toBe('allowSkipReview must be a boolean.')
  })
})

it('is never in a text that our own agent writes', () => {
  const body = neutralizeGitHubMarkdown(`Fixes the fee.\n\n${LINE}\n  [SKIP REVIEW]`, { mode: 'pr-body' })
  expect(readSkipLine(body)).toBeUndefined()
  expect(body.replaceAll('​', '')).toContain(LINE)
})

it('stays when our agent edits a description that has it, and never appears by such an edit', async () => {
  const edit = async (before: string, body: string) => {
    let after = ''
    const publisher = createSafeOutputsPublisher({
      repository: 'acme/app',
      allowedOutputs: ['update_pr'],
      allowedPrConformanceAuthors: ['lead'],
      token: 'ghs_test_token',
      fetch: async (_input, init) => {
        after = init?.method === 'PATCH' ? JSON.parse(String(init.body)).body : after
        return Response.json({ state: 'open', title: 'fix: fee', body: before, user: { login: 'lead' }, head: { repo: { full_name: 'acme/app' } } })
      },
    })
    expect((await publisher.publish({ type: 'update_pr', prNumber: 7, body }))._tag).toBe('Ok')
    return readSkipLine(after)
  }
  expect(await edit('Old words.', `New words.\n\n${LINE}`)).toBeUndefined()
  expect(await edit(LINE, `New words.\n\n${LINE}`)).toEqual({ reason: 'Only a version bump.' })
})
