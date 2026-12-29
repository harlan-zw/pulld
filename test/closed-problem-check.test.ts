import type { ReviewFindingProposal, SafeOutputProposal } from '../src/protocol.ts'
import type { ReviewComment, Route } from './fixtures/thread-github.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { renderCanonicalReviewComment } from '../src/review-format.ts'
import { TWO_PASSES } from './fixtures/pull-request.ts'
import { finding, FIRST, JOB_TOKEN, ROUTES, SECOND, threadGitHub } from './fixtures/thread-github.ts'

const fees = finding('Fees are wrong')
const loop = finding('Loop never stops', { path: 'src/b.ts' })
const vetoed = { findings: [fees] as ReviewFindingProposal[], event: 'REQUEST_CHANGES' as const }

type GitHub = ReturnType<typeof threadGitHub>

/** The check on the newest commit, as GitHub uses it for a merge. */
function shown({ state }: GitHub) {
  const { conclusion, output } = state.checks.findLast(({ head_sha: sha }) => sha === state.head)!
  // GitHub holds a merge for every other conclusion.
  return { color: conclusion === 'success' ? 'green' : conclusion === 'neutral' ? 'grey' : 'red', ...output }
}

/** Each way in which a person can close a problem that has a thread. */
const closings: [string, (github: GitHub, thread: ReviewComment) => Promise<unknown>][] = [
  ['replies that it is on purpose', (github, thread) => github.reply(thread, 'We do this on purpose.', { decision: 'on purpose' })],
  ['replies that it can wait', (github, thread) => github.reply(thread, 'Not now.', { decision: 'not now' })],
  ['proves in a reply that it is no problem', (github, thread) => github.reply(thread, 'You are wrong.', { decision: 'not a problem' })],
]

describe.each(ROUTES)('the check after a problem (%s)', (route: Route) => {
  async function start(review: Parameters<GitHub['review']>[0] = { findings: [fees] }) {
    const github = threadGitHub(route)
    github.state.changed = ['src/a.ts', 'src/b.ts', 'test/a.test.ts']
    const { threads } = await github.review(review)
    return { github, thread: threads[0]!, other: threads[1]! }
  }

  it.each([['a comment', { findings: [fees] }], ['a request for changes', vetoed]])('is red when the reviewer writes %s', async (_, review) => {
    const { github } = await start(review)
    expect(shown(github)).toMatchObject({ color: 'red', title: 'Fix 1 problem before you merge.' })
    if (route === 'GitHub Actions')
      expect(github.state.jobFails).toBe(true)
  })

  it.each([
    ['a different head', 'd'.repeat(40), 'b'.repeat(40), [], 'grey'],
    ['a different base', FIRST, 'e'.repeat(40), [], 'grey'],
    ['an earlier blocker without a thread', 'd'.repeat(40), 'b'.repeat(40), [loop], 'red'],
    ['a blocker on the old base', FIRST, 'e'.repeat(40), [loop], 'red'],
    ['a second copy of the dismissed problem', 'd'.repeat(40), 'b'.repeat(40), [fees], 'grey'],
  ] as const)('checks for unresolved findings after dismissal with %s', async (_, head, base, findings, color) => {
    const { github, thread } = await start()
    github.note(renderCanonicalReviewComment({
      repository: 'acme/app',
      prNumber: 7,
      headSha: head,
      baseRef: 'main',
      reviewedBaseSha: base,
      findings: [...findings],
    }))
    await github.reply(thread, 'On purpose.', { decision: 'on purpose' })
    expect(shown(github).color).toBe(color)
  })

  it.each(['stale', 'conflicting'])('keeps the check red when a second overview is %s and a problem remains', async (kind) => {
    const github = threadGitHub(route)
    github.state.changed = ['src/a.ts', 'src/b.ts', 'test/a.test.ts']
    github.state.outsideDiff = ['src/b.ts']
    const { threads: [thread] } = await github.review({ findings: [fees, loop] })
    expect(github.state.comments).toHaveLength(1)
    const ready = (await start({ findings: [] })).github.overview()
    github.note(kind === 'stale' ? ready.replace(github.state.head, 'd'.repeat(40)) : ready)
    await github.reply(thread!, 'On purpose.', { decision: 'on purpose' })
    expect(shown(github).color).toBe('red')
  })

  describe.each(closings)('when a person %s', (_, close) => {
    it('is no longer red, without a new review', async () => {
      const { github, thread } = await start()
      await close(github, thread)
      expect(shown(github)).toEqual({ color: 'grey', title: 'Please run the review again.', summary: 'A person closed the last problem of this review. Look at the change before you merge it.' })
      expect(github.state.checks).toHaveLength(1)
    })

    it('stays red while another problem is open', async () => {
      const { github, thread, other } = await start({ findings: [fees, loop] })
      await close(github, thread)
      expect(shown(github).color).toBe('red')
      await close(github, other)
      expect(shown(github).color).toBe('grey')
    })

    it('stays green in the next review, also when the reviewer asks for the same change again', async () => {
      const { github, thread } = await start(vetoed)
      await close(github, thread)
      const { comment } = await github.review(vetoed)
      expect(comment).toContain('Please check 1 closed problem. No other problems found.')
      expect(shown(github).color).not.toBe('red')
      expect(github.state.jobFails).not.toBe(true)
    })
  })

  it.each<[string, (github: GitHub) => void]>([
    ['GitHub takes no comment on the line', ({ state }) => state.outsideDiff = ['src/a.ts']],
    ['the change comes from a fork, so no reply can close it', ({ state }) => state.headRepository = 'stranger/app'],
  ])('has a box to close the problem when %s', async (_, prepare) => {
    const { github } = await start({ findings: [] })
    prepare(github)
    github.push({}, SECOND)
    const setup = github.state.headRepository === 'acme/app' ? {} : { trustTier: 'untrusted' as const, prompt: 'Review it.', trigger: 'pr_review' as const, allowedOutputs: ['post_review' as const, 'comment' as const] }
    await github.review({ findings: [fees, loop] }, 7, setup)
    expect(shown(github).color).toBe('red')
    await github.tick('Fees are wrong')
    if (github.state.headRepository === 'acme/app') {
      // The other problem has a thread, so its comment stays short.
      expect(github.overview().match(/pulld:action:dismiss:/g)).toHaveLength(1)
      await github.reply(github.state.comments.find(({ path }) => path === 'src/b.ts')!, 'on purpose', { decision: 'on purpose' })
    }
    else {
      expect(shown(github).color).toBe('red')
      await github.tick('Loop never stops')
    }
    expect(shown(github).color).toBe('grey')
  })

  it('is red again when a person opens the problem again', async () => {
    const { github, thread } = await start()
    await github.reply(thread, 'on purpose', { decision: 'on purpose' })
    await github.reply(thread, 'I was wrong.', { decision: 'open again' })
    expect(shown(github)).toEqual({ color: 'red', title: 'Fix the problems of the last review.', summary: 'A closed problem is open again. This check fails while a blocking problem is open.' })
    await github.reply(thread, 'on purpose', { decision: 'on purpose' })
    expect(shown(github).color).toBe('grey')
    // The review after that has a check of its own, and it must follow too.
    await github.review({ findings: [fees] })
    expect(shown(github).color).not.toBe('red')
    await github.reply(thread, 'I was wrong.', { decision: 'open again' })
    expect(shown(github).color).toBe('red')
  })

  it('stops auto-merge for a reopened blocker even when the issue comments are truncated', async () => {
    const { github, thread } = await start()
    await github.reply(thread, 'On purpose.', { decision: 'on purpose' })
    github.state.autoMerge = true
    github.state.before = call => call === 'GET /issues/7/comments'
      ? Response.json([], { headers: { link: '<https://api.github.com/repos/acme/app/issues/7/comments?page=2>; rel="next"' } })
      : undefined
    await github.reply(thread, 'I was wrong.', { decision: 'open again' })
    expect({ color: shown(github).color, autoMerge: github.state.autoMerge }).toEqual({ color: 'red', autoMerge: false })
  })

  it('stays red for a person who cannot push', async () => {
    const { github, thread } = await start()
    await github.reply(thread, 'on purpose', { decision: 'on purpose' }, { login: 'reader', association: 'COLLABORATOR' })
    expect(shown(github).color).toBe('red')
  })

  it('stays red when the review did not cover the whole change', async () => {
    const { github, thread } = await start()
    github.push({}, SECOND)
    github.state.extra = [{ type: 'post_review', prNumber: 7, event: 'COMMENT', body: 'More words.', comments: [] }] as SafeOutputProposal[]
    await github.review({ findings: [fees] })
    expect(shown(github).color).toBe('red')
    await github.reply(thread, 'on purpose', { decision: 'on purpose' })
    expect(shown(github).color).toBe('red')
  })

  it('stays red while our own auto-merge is still on', async () => {
    const { github, thread } = await start()
    github.state.autoMerge = true
    github.state.after = call => call === 'POST /graphql' && github.state.queries.at(-1)!.includes('disablePullRequestAutoMerge') ? Response.json({ message: 'Not now' }, { status: 403 }) : undefined
    await github.reply(thread, 'on purpose', { decision: 'on purpose' })
    expect(shown(github)).toMatchObject({ color: 'red', title: 'Auto-merge may still be on.' })
  })

  it('stays red when the reviewer also rejects the whole change', async () => {
    const rejected = { findings: [fees], visionFit: 'Misaligned' as const }
    const { github, thread } = await start(rejected)
    await github.reply(thread, 'on purpose', { decision: 'on purpose' })
    expect(shown(github).color).toBe('red')
    // A person closed one problem, and that says nothing about the change as a whole. Only a new review does.
    await github.review(rejected)
    expect(shown(github).color).toBe('red')
    await github.review({ findings: [fees] })
    expect(shown(github).color).not.toBe('red')
  })

  it('keeps a request for changes that another answer of the same review makes', async () => {
    const { github, thread } = await start()
    await github.reply(thread, 'on purpose', { decision: 'on purpose' })
    github.state.extra = [{ type: 'post_review', prNumber: 7, event: 'REQUEST_CHANGES', body: '', comments: [], findings: [] }]
    await github.review({ findings: [fees] })
    expect(shown(github).color).toBe('red')
  })

  it('stays red when one answer names a problem, and another one asks for changes without a problem', async () => {
    const { github } = await start({ findings: [] })
    github.push({}, SECOND)
    github.state.extra = [{ type: 'post_review', prNumber: 7, event: 'REQUEST_CHANGES', body: '', comments: [], findings: [] }]
    await github.review({ findings: [fees] })
    await github.reply(github.state.comments[0]!, 'on purpose', { decision: 'on purpose' })
    expect(shown(github).color).toBe('red')
  })

  it('stays red when our comment is gone, because nobody knows what else is open', async () => {
    const { github, thread } = await start({ findings: [] })
    expect(thread).toBeUndefined()
    github.push({}, SECOND)
    github.state.outsideDiff = ['src/b.ts']
    await github.review({ findings: [fees, loop] })
    github.state.overviews.clear()
    await github.reply(github.state.comments[0]!, 'on purpose', { decision: 'on purpose' })
    expect(shown(github).color).toBe('red')
  })

  it('publishes a review, and stays red, when GitHub does not show the threads', async () => {
    const { github } = await start({ findings: [] })
    github.push({}, SECOND)
    github.state.labels.set(7, new Set())
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => warned.mockRestore())
    github.state.after = call => call === 'POST /graphql' && github.state.queries.at(-1)!.includes('reviewThreads(first: 100)') ? Response.json({ data: null, errors: [{ message: 'Something went wrong.' }] }) : undefined
    const { comment } = await github.review({ findings: [fees] })
    expect(comment).toContain('Fix 1 problem before you merge.')
    expect(shown(github).color).toBe('red')
    if (route === 'GitHub App') {
      expect(warned).toHaveBeenCalledWith(expect.stringContaining('the review check stays red'))
      expect([...github.state.labels.get(7)!]).toEqual(['pulld:blocked'])
    }
  })

  it('counts a problem that a person closes before the check is done', async () => {
    const { github } = await start({ findings: [] })
    github.push({}, SECOND)
    let isClosed = false
    github.state.before = async (call) => {
      if (isClosed || !call.startsWith('PATCH /check-runs/') || !github.overview().includes('Fees are wrong'))
        return
      isClosed = true
      await github.reply(github.state.comments[0]!, 'on purpose', { decision: 'on purpose' })
    }
    await github.review({ findings: [fees] })
    expect(isClosed).toBe(true)
    expect(shown(github).color).toBe('grey')
  })

  it('keeps an offline review red after a reply but respects an explicit skip', async () => {
    const { github, thread } = await start()
    github.push({}, SECOND)
    // The App gives no review because the author asked for that, and the Action because no machine is online.
    github.state.body = '[skip review] Only a typo.'
    github.state.isOffline = true
    await github.review({}, 7, { waitForDaemonSec: 0, queueWaitSec: 0, maxReconnects: 0 })
    expect(shown(github).color).toBe('red')
    github.state.isOffline = false
    await github.reply(thread, 'on purpose', { decision: 'on purpose' })
    expect(shown(github).color).toBe(route === 'GitHub Actions' ? 'red' : 'grey')
  })

  it('stays red when a person closes a problem on another pull request with the same commit', async () => {
    const { github, thread } = await start()
    await github.review({ findings: [fees, loop] }, 8)
    expect(shown(github).color).toBe('red')
    await github.reply(thread, 'on purpose', { decision: 'on purpose' })
    expect(shown(github).color).toBe('red')
  })
})

it('stays red in the App for a change that is not worth its risk, whatever a person closed', async () => {
  for (const findings of [[], [fees]]) {
    const github = threadGitHub('GitHub App')
    github.state.changed = ['package.json', 'src/a.ts']
    await github.review({ findings, value: 10 })
    expect(shown(github).color).toBe('red')
    if (findings.length > 0)
      await github.reply(github.state.comments[0]!, 'on purpose', { decision: 'on purpose' })
    expect(shown(github).color).toBe('red')
  }
})

it('waits for the next review when a person says that the problem is fixed', async () => {
  const github = threadGitHub('GitHub Actions')
  github.state.changed = ['src/a.ts', 'src/b.ts', 'test/a.test.ts']
  const { threads: [thread] } = await github.review({ findings: [fees] })
  github.push({ 'src/a.ts': 'export const getUser = read\n' }, SECOND)
  github.state.isOffline = true
  await github.review({}, 7, { waitForDaemonSec: 0, queueWaitSec: 0, maxReconnects: 0 })
  github.state.isOffline = false
  const { text } = await github.reply(thread!, 'Fixed', { decision: 'claims fixed', check: { answer: 'gone', path: 'src/a.ts', line: 1, quote: 'export const getUser = read' } })
  expect(text).toContain('Fixed as of')
  // Nobody has read the rest of this commit.
  expect(shown(github).color).toBe('red')
})

describe('a change that needs the separate security check', () => {
  const VETO = { findings: [], event: 'REQUEST_CHANGES' as const, body: 'The session token is written to the log.' }
  async function start() {
    const github = threadGitHub('GitHub Actions')
    github.state.policy = TWO_PASSES
    const workspaceDir = await mkdtemp(join(tmpdir(), 'pulld-follow-'))
    onTestFinished(() => rm(workspaceDir, { recursive: true, force: true }))
    /** Gives one answer to each job, in order. */
    const review = async (...answers: object[]) => {
      let jobs = 0
      const seen = await github.review(() => answers[jobs++]!, 7, { workspaceDir })
      return { ...seen, jobs }
    }
    return { github, review, first: await review({ findings: [fees] }) }
  }

  it('stays red until a new review runs that check, because the first one left it out', async () => {
    const { github, review, first } = await start()
    expect(first.jobs).toBe(1)
    expect(shown(github)).toMatchObject({ color: 'red', summary: expect.stringContaining('A closed problem is not enough here, because the separate security check did not run. Start a new review then.') })
    await github.reply(first.threads[0]!, 'on purpose', { decision: 'on purpose' })
    expect(shown(github).color).toBe('red')
    expect((await review({ findings: [fees] }, { findings: [] })).jobs).toBe(2)
    expect(shown(github).color).not.toBe('red')
  })

  it('is red for a request of the security check, also when the review repeats a closed problem', async () => {
    const { github, review, first } = await start()
    await github.reply(first.threads[0]!, 'on purpose', { decision: 'on purpose' })
    expect((await review({ findings: [fees] }, VETO)).jobs).toBe(2)
    expect(shown(github).color).toBe('red')
    expect(github.state.jobFails).toBe(true)
    // It names the closed problem only, so there is nothing left to do.
    await review({ findings: [fees] }, { findings: [fees], event: 'REQUEST_CHANGES' })
    expect(shown(github).color).not.toBe('red')
  })
})

describe('without a GitHub App', () => {
  const RERUN = 'After you close the last problem, run the failed job again. It stays red until then.'

  it('says that the job must run again, and that run is green', async () => {
    const github = threadGitHub('GitHub Actions', JOB_TOKEN)
    const { threads: [thread] } = await github.review({ findings: [fees] })
    expect(github.state).toMatchObject({ jobFails: true, checks: [] })
    expect((await github.reply(thread!, 'on purpose', { decision: 'on purpose' })).text).toContain(RERUN)
    await github.review({ findings: [fees] })
    expect(github.state.jobFails).toBe(false)
  })

  it('says so under a ticked box too', async () => {
    const github = threadGitHub('GitHub Actions', JOB_TOKEN)
    github.state.outsideDiff = ['src/a.ts']
    await github.review({ findings: [fees] })
    expect((await github.tick('Fees are wrong'))!.body).toContain(RERUN)
  })

  it('says nothing about the job for a small remark', async () => {
    const github = threadGitHub('GitHub Actions', JOB_TOKEN)
    await github.review({ findings: [finding('No comment', { severity: 'low' })] })
    expect((await github.tick('No comment'))!.body).not.toContain(RERUN)
  })
})

it('sends the event of a ticked box again when GitHub does not take the check', async () => {
  const github = threadGitHub('GitHub App')
  github.state.outsideDiff = ['src/a.ts']
  await github.review({ findings: [fees] })
  const before = github.overview()
  github.state.refuses = /PATCH \/check-runs/
  await expect(github.tick('Fees are wrong')).rejects.toThrow()
  github.state.refuses = undefined
  await github.tick('Fees are wrong', { edit: () => before })
  expect(shown(github).color).toBe('grey')
  expect(github.state.notes).toHaveLength(1)
})
