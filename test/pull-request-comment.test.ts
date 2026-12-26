import type { OpenThread } from '../src/core/follow.ts'
import type { AgentDriver } from '../src/drivers/types.ts'
import type { PriorCheck, ReviewFindingProposal, ThreadCheck } from '../src/protocol.ts'
import type { PullThreads } from '../src/pull-request-threads.ts'
import type { FakeComment, FakeGitHub } from './fixtures/fake-github.ts'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runActionFromEnv } from '../src/action.ts'
import { runCli } from '../src/cli.ts'
import { formatResultMarker } from '../src/core/result.ts'
import { updateChecks } from '../src/core/update-checks.ts'
import { runLocalReview } from '../src/local-review.ts'
import { markPartialReview } from '../src/partial-review.ts'
import { findingFingerprint, readFinishedReview, readReviewResult, renderCanonicalReviewComment } from '../src/review-format.ts'
import { err, ok } from '../src/types.ts'
import { CLAIMS_FIXED, lintReviewText } from './fixtures/comment-lint.ts'
import { fakeGitHub } from './fixtures/fake-github.ts'

const MARKER = '<!-- pulld:cli-review:pr-7 -->'
const ACTION_MARKER = '<!-- pulld:overview:pr-7 -->'
const BUG: ReviewFindingProposal = {
  summary: 'The limit counts bytes, but the value is in kilobytes',
  proof: 'MAX_UPLOAD_BYTES is a number of bytes.',
  fix: 'Multiply the value by 1024.',
  severity: 'high',
  confidence: 95,
  path: 'src/upload.ts',
  line: 1,
}

let github: FakeGitHub

beforeEach(async () => {
  github = await fakeGitHub(
    { 'src/limits.ts': 'export const MAX_UPLOAD_BYTES = 1000\n', 'src/upload.ts': 'export const accepts = () => false\n' },
    { 'src/upload.ts': 'export const accepts = (kilobytes: number) => kilobytes < MAX_UPLOAD_BYTES\n' },
  )
})

afterEach(() => github.remove())

/** Pushes a new commit to the pull request. */
async function change(files: Record<string, string>) {
  const sha = await github.commit(files, 'feat: change')
  github.git(github.author, 'push', '-q', github.server, 'HEAD:feature')
  await github.openPullRequest(sha)
}

let commentCount = 0

function comment(body: string, options: Partial<FakeComment> = {}): FakeComment {
  const id = options.id ?? `IC_${commentCount++}`
  return { id, url: `https://github.com/acme/app/pull/7#issuecomment-${id}`, body, viewerDidAuthor: true, isMinimized: false, ...options }
}

/** How much of the patch the stand-in agent opened. Without it, the agent does not show that. */
type Reads = 'whole' | 'half'

/** The terminal wraps its lines. */
const onOneLine = (text: string) => text.replaceAll(/\s+/g, ' ')

/** Runs the real command with a stand-in agent that reports `findings`. */
async function post(findings: ReviewFindingProposal[] = [], options: { args?: string[], worth?: 0 | 4, during?: () => Promise<void>, priorChecks?: readonly PriorCheck[] | undefined, hideCommentsUntilPost?: boolean, partial?: true, failsAfter?: number, reads?: Reads, securityReads?: Reads } = {}) {
  let runs = 0
  const prompts: string[] = []
  if (options.hideCommentsUntilPost) {
    github.state.refuseReads = 'Bad Gateway (HTTP 502)'
    await github.save()
  }
  const driver: AgentDriver = {
    id: 'claude',
    probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'Fixture' }),
    run: async ({ job, userPrompt, sandbox }) => {
      runs++
      prompts.push(userPrompt)
      await options.during?.()
      if (options.hideCommentsUntilPost) {
        delete github.state.refuseReads
        await github.save()
      }
      if (options.failsAfter !== undefined && runs > options.failsAfter)
        return err({ _tag: 'Permanent', message: 'The agent stopped.' })
      const review = {
        type: 'post_review' as const,
        prNumber: job.repo.prNumber!,
        event: findings.length > 0 ? 'REQUEST_CHANGES' as const : 'APPROVE' as const,
        body: 'Checked the upload limit.',
        comments: [],
        worth: options.worth ?? 4 as const,
        value: options.worth === 0 ? 0 : 80,
        visionFit: 'Aligned' as const,
        scopeFit: 'Focused' as const,
        findings,
        ...(options.priorChecks ? { priorChecks: [...options.priorChecks] } : {}),
      }
      const reads = runs > 1 ? options.securityReads ?? options.reads : options.reads
      const patch = (await readFile(join(sandbox.workspaceDir, '.pulld-diff.patch'), 'utf8')).split('\n').map((line, index) => `${index + 1}\t${line}`)
      return ok({
        finalText: '',
        proposals: [options.partial ? markPartialReview(review, 'One finding could not be read.') : review],
        ...(reads ? { patchReads: [patch.slice(0, reads === 'half' ? patch.length / 2 : undefined).join('\n')] } : {}),
      })
    },
    resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
  }
  let out = ''
  let errOut = ''
  const code = await runCli(['review', ...(options.args ?? ['--pr', '7', '--preset', 'rapid', '--post'])], {
    cwd: github.checkout,
    env: github.env,
    platform: 'linux',
    probeSandbox: () => true,
    drivers: [driver],
    stdout: (text) => { out += text },
    stderr: (text) => { errOut += text },
  })
  return { code, out, errOut, runs, prompts, comments: await github.comments() }
}

describe('review --pr --post', () => {
  it('posts the result in plain words, with the label first because it comes from a person\'s account', async () => {
    const { comments: [posted], out } = await post([BUG])
    const visible = posted!.body.split('\n').filter(line => !line.startsWith('<!-- pulld:')).join('\n')
    expect(visible).toMatch(/^<sub>Automated review by /)
    expect(lintReviewText(visible.split('\n').slice(2).join('\n'), 'comment')).toEqual([])
    expect(visible).toContain('🔴 **Fix 1 problem before you merge.**')
    expect(lintReviewText(out, 'terminal')).toEqual([])
    expect(out).toMatch(/^Fix 1 problem before you merge\.\n/)
    expect(readReviewResult(posted!.body)).toMatchObject({ result: 'blocked', problems: [{ summary: BUG.summary }] })
  })

  describe('the checks on the commit', () => {
    const withChecks = async (runs: object[]) => {
      (github.state.api[`repos/acme/app/commits/${github.headSha}/check-runs?per_page=100`] as { total_count: number, check_runs: object[] }) = { total_count: runs.length, check_runs: runs }
      await github.save()
      const { comments: [posted], out } = await post()
      const json = JSON.parse((await post([], { args: ['--pr', '7', '--json'] })).out) as { outcome: string }
      return { body: posted!.body, out, outcome: json.outcome, stored: readReviewResult(posted!.body)?.result }
    }

    it('claims a pass only after it read one', async () => {
      const { body, out, outcome, stored } = await withChecks([{ name: 'CI / test', status: 'completed', conclusion: 'success' }])
      expect(body).toContain('🟢 **No problems found.**')
      expect(body).toContain('Checks passed.')
      expect(out).toMatch(/^No problems found\.\n/)
      expect([outcome, stored]).toEqual(['clear', 'ready'])
    })

    it('does not count our own red check and job', async () => {
      const red = { status: 'completed', conclusion: 'failure' }
      const { body, outcome } = await withChecks([{ name: 'CI / test', status: 'completed', conclusion: 'success' }, { name: 'pulld / review', ...red }, { name: 'review / pulld', ...red }])
      expect(body).toContain('🟢 **No problems found.**')
      expect(outcome).toBe('clear')
    })

    it('names a failed check and links it', async () => {
      const { body, out, outcome, stored } = await withChecks([
        { name: 'lint', status: 'completed', conclusion: 'success' },
        { name: 'CI / test', status: 'completed', conclusion: 'failure', html_url: 'https://github.com/acme/app/actions/runs/1/job/2' },
      ])
      expect(body).toContain('🟡 **No problems found, but a check failed.**')
      expect(body).toContain('[`CI / test`](https://github.com/acme/app/actions/runs/1/job/2) failed on this commit.')
      expect(out).toContain('CI / test failed on this commit.\n  https://github.com/acme/app/actions/runs/1/job/2')
      expect([outcome, stored]).toEqual(['look', 'review'])
    })

    it('does not count a check that the base branch calls optional, and still names it', async () => {
      await github.remove()
      github = await fakeGitHub({ '.pulld.yaml': 'optionalChecks: [Vercel]\n', 'src/upload.ts': 'export const accepts = () => false\n' }, { 'src/upload.ts': 'export const accepts = () => true\n' })
      const { body, out, outcome, stored } = await withChecks([{ name: 'CI / test', status: 'completed', conclusion: 'success' }, { name: 'Vercel', status: 'completed', conclusion: 'failure' }])
      expect(body).toContain('🟢 **No problems found.**')
      expect(body).toContain('Optional, so not counted: `Vercel` failed.')
      expect(out).toContain('Optional, so not counted: Vercel failed.')
      expect(out).not.toContain('<!--')
      expect([outcome, stored]).toEqual(['clear', 'ready'])
    })

    it('says that a check still runs, and never stores Ready', async () => {
      const { body, outcome, stored } = await withChecks([{ name: 'CI / test', status: 'in_progress', conclusion: null }])
      expect(body).toContain('🟡 **No problems found so far. Checks are still running.**')
      expect([outcome, stored]).toEqual(['running', 'review'])
    })

    it('looks again after the review, so that "still running" is not old news', async () => {
      const path = `repos/acme/app/commits/${github.headSha}/check-runs?per_page=100`
      github.state.api[path] = { total_count: 1, check_runs: [{ name: 'CI / test', status: 'in_progress', conclusion: null }] }
      await github.save()
      const { comments: [posted] } = await post([BUG], {
        during: async () => {
          github.state.api[path] = { total_count: 1, check_runs: [{ name: 'CI / test', status: 'completed', conclusion: 'success' }] }
          await github.save()
        },
      })
      expect(posted!.body).toContain('Checks passed.')
      expect(posted!.body).not.toContain('still running')
      expect(readReviewResult(posted!.body)?.result).toBe('blocked')
    })

    it('takes the result of the checks later, without another review', async () => {
      const { body } = await withChecks([{ name: 'CI / test', status: 'in_progress', conclusion: null }])
      const passed = updateChecks(body, { state: 'passed' })!
      expect(passed).toContain('🟢 **No problems found.**')
      expect(passed).toContain('Checks passed.')
      expect(passed).not.toContain('still running')
      expect(readReviewResult(passed)).toMatchObject({ result: 'review', checks: 'passed', full: { commit: github.headSha, since: 0 } })
      expect(updateChecks(body, { state: 'failed', name: 'CI / test' })).toContain('`CI / test` failed on this commit.')
    })

    it('does not wait for checks that do not exist', async () => {
      const { body, outcome, stored } = await withChecks([])
      expect(body).toContain('🟢 **No problems found.**')
      expect(body).toContain('Tests not run.')
      expect(body).not.toMatch(/still running|Checks passed/)
      expect([outcome, stored]).toEqual(['clear', 'review'])
    })

    it('keeps a hostile check name out of the link', async () => {
      const { body } = await withChecks([{ name: 'x](https://evil.example) @team <b>', status: 'completed', conclusion: 'failure', html_url: 'javascript:alert(1)' }])
      expect(body).not.toMatch(/javascript:|\]\(https:\/\/evil|<b>|@team/)
      expect(body).toContain('failed on this commit.')
    })
  })

  it('keeps one comment, edits it in place, and never touches the words of a person', async () => {
    const others = [
      comment('I will look at this tomorrow.'),
      comment(`> ${MARKER}\n> This is what the bot said.\n\nI do not agree.`),
      comment(`${MARKER}\nA review from another account.`, { viewerDidAuthor: false }),
    ]
    github.state.comments.push(...others)
    await github.save()

    const first = await post([BUG])
    expect(first.comments).toHaveLength(4)
    expect(first.comments.at(-1)!.body).toContain('counts bytes')
    expect(first.out).toContain(`Posted to GitHub:\n  ${first.comments.at(-1)!.url}`)

    github.state.comments = [...first.comments, comment('Thanks, I see it.', { id: 'IC_reply' })]
    await github.save()

    // The second review says nothing about the bug. It is still there, so nothing may call it fixed.
    const second = await post()
    expect(second.comments).toHaveLength(5)
    expect(second.comments[3]).toMatchObject({ id: first.comments[3]!.id, url: first.comments[3]!.url })
    expect(second.comments[3]!.body).not.toBe(first.comments[3]!.body)
    expect(second.comments[3]!.body).not.toMatch(CLAIMS_FIXED)
    expect(second.comments.slice(0, 3)).toEqual(others)
    expect(second.comments[4]!.body).toBe('Thanks, I see it.')
    expect(second.out).toContain(`Your comment on GitHub is up to date:\n  ${first.comments[3]!.url}`)
    expect(second.out).not.toMatch(CLAIMS_FIXED)

    // One comment. No inline comments, no review, no closed threads.
    const writes = (await github.calls()).filter(call => /-X|--method|-f |-F /.test(call) || call.startsWith('pr '))
    expect(writes).toEqual([])
  })

  describe('an earlier problem', () => {
    const id = findingFingerprint(BUG)
    const push = async () => {
      // Saving writes the whole state, so take over what the first review posted.
      github.state.comments = await github.comments()
      const sha = await github.commit({ 'src/other.ts': 'export const more = true\n' }, 'feat: more')
      await github.openPullRequest(sha)
      return sha
    }

    it.each([
      ['is silent', undefined],
      ['cannot tell', [{ id, answer: 'cannot tell' }]],
      ['says that it is still there', [{ id, answer: 'still there' }]],
    ] as const)('stays open when the reviewer %s', async (_, priorChecks) => {
      const first = await post([BUG])
      const sha = await push()
      const result = await post([], { priorChecks })
      const { body } = result.comments[0]!
      expect(result.comments).toHaveLength(1)
      // A person who just pushed must see that we looked again, and never read it on the first review.
      const isThere = priorChecks?.[0]?.answer === 'still there'
      expect(first.comments[0]!.body + first.out).not.toMatch(/Still there|could not tell/)
      expect(body).toContain(isThere ? `Still there as of [\`${sha.slice(0, 7)}\`]` : 'We could not tell if this is fixed.')
      expect(result.out).toContain(isThere ? `Still there as of ${sha.slice(0, 7)}.` : 'We could not tell if this is fixed.')
      expect(body).toContain('🔴 **Fix 1 problem before you merge.**')
      expect(body).toContain('counts bytes')
      expect(`${body}${result.out}`).not.toMatch(CLAIMS_FIXED)
      expect(readReviewResult(body)).toMatchObject({ result: 'blocked', problems: [{ id, state: 'open' }] })
      expect(result.code).toBe(1)
      expect(result.prompts.join('\n')).toContain('priorChecks')
    })

    it('is fixed only after a check on the new commit', async () => {
      await post([BUG])
      const sha = await push()
      const result = await post([], { priorChecks: [{ id, answer: 'gone' }] })
      expect(result.comments[0]!.body).toContain('🟢 **Fixed. No problems left.**')
      expect(result.comments[0]!.body).toContain(`Fixed as of [\`${sha.slice(0, 7)}\`]`)
      expect(result.out).toMatch(/^Fixed\. No problems left\.\n/)
      expect(result.code).toBe(0)
    })

    it('stays open on a "gone" from an answer that we could not read in full', async () => {
      await post([BUG])
      await push()
      const { findings } = markPartialReview({ event: 'COMMENT', findings: [] }, 'One finding could not be read: "The limit is still wrong".')
      const { code, comments: [posted] } = await post(findings!, { priorChecks: [{ id, answer: 'gone' }] })
      expect(posted!.body).toContain('🔴 **Fix 1 problem before you merge.**')
      expect(posted!.body).toContain('A part of this review is missing, so run it again. One finding could not be read: "The limit is still wrong".')
      expect(posted!.body).not.toMatch(CLAIMS_FIXED)
      expect(readReviewResult(posted!.body)?.problems).toMatchObject([{ id, state: 'open' }])
      // A later review of only the new lines must not build on this one.
      expect(readReviewResult(posted!.body)?.full).toBeUndefined()
      expect(code).toBe(1)
    })

    it('stays open through two answers with a gap, and closes after a complete one', async () => {
      await post([BUG])
      await push()
      const { findings } = markPartialReview({ event: 'COMMENT', findings: [] }, 'The answer was cut off.')
      // The second one reads the problem from the first one.
      for (let run = 0; run < 2; run++) {
        const { code, comments: [partial] } = await post(findings!)
        expect(code).toBe(1)
        expect(readFinishedReview(partial!.body)).toMatchObject({ result: 'blocked', problems: [{ id, state: 'open' }] })
        github.state.comments = await github.comments()
        await github.save()
      }
      expect((await post([], { priorChecks: [{ id, answer: 'gone' }] })).comments[0]!.body).toContain('🟢 **Fixed. No problems left.**')
    })

    it('keeps its id for ever, so a finding in other words beside it is a second problem', async () => {
      await post([BUG])
      await push()
      const reworded = { ...BUG, summary: 'Another way to say it' }
      const result = await post([reworded], { priorChecks: [{ id, answer: 'gone' }] })
      const { problems } = readReviewResult(result.comments[0]!.body)!
      expect(problems.map(problem => [problem.id, problem.state]).sort()).toEqual([[id, 'open'], [findingFingerprint(reworded), 'open']].sort())
      expect(result.comments[0]!.body).toContain('🔴 **Fix 2 problems before you merge.**')
      expect(result.comments[0]!.body).not.toMatch(CLAIMS_FIXED)
    })

    it('is never ready while nobody checked it', async () => {
      await post([BUG])
      await push()
      const first = (await github.comments())[0]!
      github.state.comments = [{ ...first, body: first.body.replace(/pulld:result:v1:\S+/, () => {
        const stored = readReviewResult(first.body)!
        return formatResultMarker({ ...stored, problems: [], lostBlockers: 2 }).slice('<!-- '.length, -' -->'.length)
      }) }]
      await github.save()
      const { comments: [posted], out } = await post()
      expect(readReviewResult(posted!.body)?.result).toBe('review')
      expect(posted!.body).toContain('🟡 **Please check the earlier problems.**')
      expect(out.replaceAll(/\s+/g, ' ')).toContain('We lost some problems of an earlier review and cannot tell if they were checked again.')
    })

    it('is not lost when nobody could read the comment before the review', async () => {
      await post([BUG])
      await push()
      const result = await post([], { hideCommentsUntilPost: true })
      expect(result.comments[0]!.body).toContain('🟡 **Please check 1 earlier problem.**')
      expect(result.comments[0]!.body).toContain('Not checked on this commit:')
      expect(result.comments[0]!.body).not.toMatch(CLAIMS_FIXED)
    })

    it('asks nothing on a first review', async () => {
      expect((await post([BUG])).prompts.join('\n')).not.toContain('priorChecks')
    })
  })

  describe('problems of other reviewers', () => {
    const thread = (id: string, author: string, text: string): OpenThread => ({ id, author, text, url: `https://github.com/acme/app/pull/7#discussion_r${id}`, path: 'src/upload.ts', line: 1, replies: [] })
    const threads = [thread('1', 'review-bot', 'The limit is never checked.'), thread('2', 'octocat', 'This retries for ever.'), thread('3', 'octocat', 'Nice!')]
    const review = async (threadChecks: ThreadCheck[] | undefined, collect: () => Promise<PullThreads> = async () => ({ author: 'someone', threads })) => {
      const prompts: string[] = []
      const context: string[] = []
      const result = await runLocalReview({
        prNumber: 7,
        post: true,
        followProblems: true,
        collectThreads: collect,
        cwd: github.checkout,
        env: github.env,
        bwrapAvailable: true,
        drivers: [{
          id: 'claude',
          probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'Fixture' }),
          run: async ({ userPrompt, sandbox }) => {
            prompts.push(userPrompt)
            context.push(await readFile(join(sandbox.workspaceDir, '.pulld-context.json'), 'utf8'))
            return ok({ finalText: '', proposals: [{ type: 'post_review', prNumber: 7, event: 'COMMENT', body: '', comments: [], findings: [], ...(threadChecks ? { threadChecks } : {}) }] })
          },
          resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
        }],
      })
      if (result._tag === 'Err')
        throw new Error(result.error.message)
      github.state.comments = await github.comments()
      return { body: github.state.comments.at(-1)!.body, prompt: prompts.join('\n'), context: context.join('\n'), result: result.value }
    }

    it('says for each one if it is gone, still there two commits later, and writes only our own comment', async () => {
      const theirs = comment('I maintain this.', { viewerDidAuthor: false })
      github.state.comments.push(theirs)
      await github.save()
      const first = await review([{ id: '1', answer: 'gone', problem: 'The limit is never checked' }, { id: '2', answer: 'still there', problem: 'The retry never stops' }, { id: '3', answer: 'not a problem' }])
      expect(first.context).toContain('This retries for ever.')
      expect(first.prompt).toContain('threadChecks')
      for (const name of ['one', 'two'])
        await github.openPullRequest(await github.commit({ [`src/${name}.ts`]: 'export {}\n' }, `feat: ${name}`))
      const later = await review([{ id: '2', answer: 'still there', problem: 'The retry never stops' }])
      expect(later.context).not.toContain('The limit is never checked.')
      expect(later.body).toContain('🟡 **Please check 1 problem from another reviewer.**')
      expect(later.body).toContain('**Still there:** The retry never stops. See [octocat](https://github.com/acme/app/pull/7#discussion_r2).')
      expect(later.body).toContain('- **Fixed:** The limit is never checked.')
      expect(later.body).toContain('- **Cannot tell:** A comment without text.')
      expect(later.result.verdict).not.toBe('blocked')
      expect(github.state.comments[0]).toEqual(theirs)
      expect(github.state.comments).toHaveLength(2)
      const calls = await github.calls()
      expect(calls.filter(call => /-X|--method|-f |-F |resolve|\/replies|^pr /.test(call))).toEqual([])
    })

    it('reviews anyway, and says so, when nobody can read their comments', async () => {
      const { body, result } = await review(undefined, () => Promise.reject(new Error('HTTP 502')))
      expect(body).toContain('🟢 **No problems found.**')
      expect(body).toContain('The comments of other reviewers were not checked.')
      expect(result.warnings?.join(' ')).toContain('HTTP 502')
    })

    // The newest comment goes first, so the start of the key comes before its end.
    it('survives comments that together look like one secret', async () => {
      const split = [thread('1', 'stranger', '-----END PRIVATE KEY-----'), thread('2', 'stranger', '-----BEGIN PRIVATE KEY-----')]
      const { context, result } = await review([{ id: '1', answer: 'not a problem' }, { id: '2', answer: 'not a problem' }], async () => ({ author: 'someone', threads: split }))
      expect(result.status).toBe('reviewed')
      expect((JSON.parse(context) as { otherReviewers: unknown[] }).otherReviewers).toHaveLength(2)
    })

    it('needs a pull request', async () => {
      expect(await runLocalReview({ followProblems: true, cwd: github.checkout, env: github.env })).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('--follow needs a pull request') } })
    })

    it('stays out of the way without the option', async () => {
      expect((await post()).prompts.join('\n')).not.toContain('threadChecks')
    })
  })

  it('never clears a blocker with a partial review, and lets a complete one decide', async () => {
    await post([BUG])
    // The second partial review reads the blocker from the first partial one.
    for (let run = 0; run < 2; run++) {
      const { comments: [partial], ...result } = await post([], { partial: true })
      expect(result.code).toBe(1)
      expect(partial!.body).toContain('🔴 **Fix 1 problem before you merge.**')
      expect(partial!.body).toContain('A part of this review is missing, so run it again.')
      expect(readFinishedReview(partial!.body)).toMatchObject({ result: 'blocked', problems: [{ summary: expect.stringContaining('counts bytes'), state: 'open' }] })
    }
    const { comments } = await post([], { priorChecks: [{ id: findingFingerprint(BUG), answer: 'gone' }] })
    expect(comments).toHaveLength(1)
    expect(comments[0]!.body).toContain('🟢 **Fixed. No problems left.**')
  })

  it('keeps an earlier blocker when the next review could not read the file with the problem', async () => {
    github.state.comments = (await post([BUG])).comments
    const grown = await github.commit({ 'src/upload.ts': '// filler\n'.repeat(60_000) }, 'feat: grow')
    github.git(github.author, 'push', '-q', github.server, 'HEAD:feature')
    await github.openPullRequest(grown)
    // The second review reads the blocker from the first incomplete one.
    for (let run = 0; run < 2; run++) {
      const { code, comments } = await post([], { priorChecks: [{ id: findingFingerprint(BUG), answer: 'gone' }] })
      expect(comments).toHaveLength(1)
      expect(comments[0]!.body).toContain('Left out: `src/upload.ts`')
      expect(comments[0]!.body).toContain('🔴 **Fix 1 problem before you merge.**')
      expect(readFinishedReview(comments[0]!.body)).toMatchObject({ result: 'blocked', problems: [{ summary: expect.stringContaining('counts bytes') }] })
      expect(code).toBe(1)
    }
  })

  it.each([
    ['half', 'We could not confirm that all of it was read. Not read in full: `src/upload.ts`.'],
    // Codex and a stand-in like this one do not show what they read.
    [undefined, 'We could not confirm that all of it was read. '],
  ] as const)('never calls a large change Ready when we saw %s of the reading', async (reads, reason) => {
    await change({ 'src/upload.ts': '// filler\n'.repeat(20_000) })
    const { out, comments } = await post([], reads ? { reads } : {})
    expect(onOneLine(out)).toContain(reason.replaceAll('`', ''))
    expect(comments[0]!.body).toContain(reason)
    expect(comments[0]!.body).toContain('🟡 **Please read this large change yourself. No problems found, but some of it may not have been read.**')
    expect(readFinishedReview(comments[0]!.body)?.result).toBe('review')
  })

  it('needs the same proof from the security check of a large change', async () => {
    await change({ 'src/auth/upload.ts': '// filler\n'.repeat(20_000) })
    const { out, runs } = await post([], { args: ['--pr', '7', '--preset', 'strict'], reads: 'whole', securityReads: 'half' })
    expect(runs).toBe(2)
    expect(onOneLine(out)).toContain('We could not confirm that the security check read all of it. Not read in full: src/auth/upload.ts, src/upload.ts.')
  })

  it('says that the security check did not run on a change that it advises to close', async () => {
    await change({ 'src/auth/upload.ts': 'export const accepts = () => true\n' })
    const { out, comments } = await post([], { worth: 0, args: ['--pr', '7', '--preset', 'strict', '--post'] })
    for (const text of [out, comments[0]!.body]) {
      expect(text).toContain('The separate security check did not run.')
      // Nobody fixes a change that should be closed.
      expect(text).not.toContain('It runs when these problems are fixed.')
    }
  })

  it('says that the classification is missing, also when a protected file needs a person', async () => {
    github.state.api[`repos/acme/app/contents/.pulld.yaml?ref=${github.baseSha}`] = {
      type: 'file',
      encoding: 'base64',
      content: Buffer.from('classifierMode: enforce\n').toString('base64'),
    }
    await change({ '.github/workflows/ci.yml': 'on: push\n' })
    const { out, comments } = await post()
    for (const text of [onOneLine(out), comments[0]!.body])
      expect(text).toContain('The reviewer left out an answer that this repository requires.')
  })

  it('can call a large change Ready when we saw that the reviewer read every line', async () => {
    await change({ 'src/upload.ts': '// filler\n'.repeat(20_000) })
    const { out, errOut, comments } = await post([], { reads: 'whole' })
    for (const text of [out, errOut, comments[0]!.body])
      expect(text).not.toMatch(/part reviewed|partial|left out|not read|could not confirm/i)
    expect(readFinishedReview(comments[0]!.body)?.result).toBe('ready')
  })

  it.each<[string, Record<string, string>, ReviewFindingProposal[]]>([
    ['nothing else needs a person', {}, []],
    ['a protected file needs a person', { '.github/workflows/ci.yml': 'on: push\n' }, []],
    ['it found a problem', {}, [BUG]],
  ])('says what it did not read, and why, when %s', async (_name, files, findings) => {
    await change({ ...files, 'src/upload.ts': '// filler\n'.repeat(60_000), 'docs/dev-cert.pem': 'made up\n' })
    const { out, comments } = await post(findings)
    for (const text of [onOneLine(out), comments[0]!.body.replaceAll('`', '')]) {
      expect(text).toContain('The change is over 512 KB. Left out: src/upload.ts.')
      expect(text).toContain('Not read: docs/dev-cert.pem (may hold a secret).')
    }
  })

  it('keeps an earlier blocker when the security review did not finish', async () => {
    const args = ['--pr', '7', '--post', '--preset', 'strict']
    const risky = await github.commit({ '.github/workflows/ci.yml': 'on: push\n' }, 'ci: add')
    github.git(github.author, 'push', '-q', github.server, 'HEAD:feature')
    await github.openPullRequest(risky)
    github.state.comments = (await post([BUG], { args })).comments
    const { code, runs, comments } = await post([], { args, failsAfter: 1 })
    expect(runs).toBe(2)
    expect(comments[0]!.body).toContain('🔴 **Fix 1 problem before you merge.**')
    expect(comments[0]!.body).toContain('A part of this review is missing, so run it again. The security review did not finish.')
    expect(code).toBe(1)
  })

  it('names binary files, also when a protected file needs a person', async () => {
    await change({ '.github/workflows/ci.yml': 'on: push\n', 'logo.png': '\0\u0001\0' })
    const { out, comments } = await post()
    for (const text of [onOneLine(out), comments[0]!.body.replaceAll('`', '')])
      expect(text).toContain('Not read: logo.png.')
  })

  it('says at once that it reads the pull request, but not in --json', async () => {
    expect((await post()).errOut).toMatch(/^Reading pull request #7 from GitHub\.\n/)
    const json = await post([], { args: ['--pr', '7', '--json'] })
    expect(json.out).toMatch(/^\{/)
    expect(json.errOut).not.toContain('Reading')
  })

  it('finds its comment under a long conversation', async () => {
    const ours = comment(`${MARKER}\nOld review.`, { id: 'IC_ours' })
    github.state.comments.push(ours)
    for (let index = 0; index < 230; index++)
      github.state.comments.push(comment(`Note ${index}`, { id: `IC_note${index}`, viewerDidAuthor: index % 10 === 0 }))
    await github.save()
    const { comments } = await post([BUG])
    expect(comments).toHaveLength(231)
    expect(comments[0]!.body).toContain('counts bytes')
  })

  it('edits the newest one when two runs at the same time left two', async () => {
    github.state.comments.push(comment(`${MARKER}\nFirst.`), comment('A person.'), comment(`${MARKER}\nSecond.`, { id: 'IC_newest' }))
    await github.save()
    const { comments } = await post([BUG])
    expect(comments.map(item => item.body.includes('counts bytes'))).toEqual([false, false, true])
  })

  it('writes a new comment when the old one is hidden, so that the review can be seen', async () => {
    github.state.comments.push(comment(`${MARKER}\nHidden review.`, { isMinimized: true }))
    await github.save()
    const { comments } = await post([BUG])
    expect(comments).toHaveLength(2)
    expect(comments[1]!.body).toContain('counts bytes')
  })

  it('shows the finished review, and posts nothing, when the head moves during the review', async () => {
    const result = await post([BUG], {
      during: async () => {
        github.git(github.author, 'reset', '-q', '--hard', github.baseSha)
        await github.openPullRequest(await github.commit({ 'src/upload.ts': 'replaced\n' }, 'feat: replace'))
      },
    })
    expect(result.comments).toEqual([])
    expect(result.out).toContain('counts bytes')
    expect(result.errOut).toContain('newer commit')
    expect(result.errOut).toContain('npx pulldemon review --pr 7 --post')
    expect(result.code).toBe(1)
  })

  it('shows the finished review when the pull request closes during the review', async () => {
    const result = await post([], {
      during: async () => {
        (github.state.api['repos/acme/app/pulls/7'] as { state: string }).state = 'closed'
        await github.save()
      },
    })
    expect(result.comments).toEqual([])
    expect(result.out).toContain('No problems found.')
    expect(result.errOut).toContain('no longer open')
    expect(result.errOut).not.toContain('npx pulldemon')
    expect(result.code).toBe(1)
  })

  it('shows the finished review when GitHub refuses the comment', async () => {
    github.state.refuseWrites = 'Unable to create comment because issue is locked.'
    await github.save()
    const result = await post([BUG])
    expect(result.comments).toEqual([])
    expect(result.out).toContain('counts bytes')
    expect(result.errOut).toContain('issue is locked')
    expect(result.code).toBe(1)

    const json = await post([BUG], { args: ['--pr', '7', '--post', '--json'] })
    expect(JSON.parse(json.out)).toMatchObject({
      status: 'reviewed',
      postError: expect.stringContaining('issue is locked'),
      renderedMarkdown: expect.stringContaining('counts bytes'),
    })
  })

  it('tries once more when GitHub fails, and runs the agent only once', async () => {
    Object.assign(github.state, { refuseWrites: 'Something went wrong while executing your query.', refusals: 1 })
    await github.save()
    const result = await post([BUG])
    expect(result.comments).toHaveLength(1)
    expect(result.runs).toBe(1)
    expect(result.errOut).not.toContain('not posted')
  })

  describe('when only the base moved', () => {
    const moveBase = async () => {
      (github.state.api['repos/acme/app/pulls/7'] as { base: { sha: string } }).base.sha = 'b'.repeat(40)
      await github.save()
    }

    it.each([
      { result: 'clean', findings: [], code: 0 },
      { result: 'blocked', findings: [BUG], code: 1 },
      { result: 'dismissed', findings: [], worth: 0 as const, code: 1 },
      { result: 'delicate', findings: [], file: '.github/workflows/ci.yml', code: 0 },
    ])('posts a $result review, says why once, and is never Ready', async ({ findings, worth, file, code }) => {
      if (file)
        await github.openPullRequest(await github.commit({ [file]: 'name: CI\n' }, 'ci: change'))
      const result = await post(findings, { during: moveBase, ...(worth === undefined ? {} : { worth }) })
      expect(result.comments).toHaveLength(1)
      const { body } = result.comments[0]!
      expect(readReviewResult(body)).toBeDefined()
      expect(readReviewResult(body)?.result).not.toBe('ready')
      expect(body.split('base commit moved')).toHaveLength(2)
      expect(`${result.out}${result.errOut}`).toContain('base commit moved')
      expect(result.code).toBe(code)
    })
  })

  it.each([
    ['a list', { json: [] }],
    ['null', { json: null }],
    ['an error', { error: 'Bad Gateway (HTTP 502)' }],
  ])('is never Ready when the last read of the pull request returns %s', async (_answer, restPullRequest) => {
    const result = await post([], {
      during: async () => {
        github.state.restPullRequest = restPullRequest
        await github.save()
      },
    })
    expect(readReviewResult(result.comments[0]!.body)).toBeDefined()
    expect(readReviewResult(result.comments[0]!.body)?.result).not.toBe('ready')
    expect(result.comments[0]!.body).toContain('Could not check')
  })

  it.each([undefined, 'Bad Gateway (HTTP 502)'])('posts nothing when the pull request now targets another branch (last read: %s)', async (error) => {
    const result = await post([BUG], {
      during: async () => {
        if (error)
          github.state.restPullRequest = { error }
        Object.assign((github.state.api['repos/acme/app/pulls/7'] as { base: object }).base, { ref: 'next', sha: 'c'.repeat(40) })
        await github.save()
      },
    })
    expect(result.comments).toEqual([])
    expect(result.out).toContain('counts bytes')
    expect(result.errOut).toContain('now targets next')
    expect(result.code).toBe(1)
  })

  it('keeps the finished review and never posts again when the person stops it during the post', async () => {
    github.state.writeDelayMs = 5_000
    await github.save()
    const person = new AbortController()
    const graphqlCalls = async () => (await github.calls()).filter(call => call.includes('graphql')).length
    const running = runLocalReview({
      prNumber: 7,
      post: true,
      cwd: github.checkout,
      env: github.env,
      bwrapAvailable: true,
      signal: person.signal,
      drivers: [{
        id: 'claude',
        probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'Fixture' }),
        run: async () => ok({
          finalText: '',
          proposals: [{ type: 'post_review', prNumber: 7, event: 'REQUEST_CHANGES', body: 'Checked.', comments: [], findings: [BUG] }],
        }),
        resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
      }],
    })
    // One call finds the comment. The second call writes it.
    await vi.waitFor(async () => expect(await graphqlCalls()).toBe(2), { timeout: 10_000, interval: 20 })
    person.abort()
    const result = await running
    expect(result).toMatchObject({ _tag: 'Ok', value: { verdict: 'blocked', postError: expect.stringContaining('stopped') } })
    expect(await graphqlCalls()).toBe(2)
  })

  it('asks for a pull request before it runs an agent', async () => {
    const result = await post([], { args: ['--post'] })
    expect(result.runs).toBe(0)
    expect(result.errOut).toContain('--pr')
    expect(result.code).toBe(1)
  })
})

describe('review --post beside the Action, with one account', () => {
  /** The Action's comment, with a repair round that it must not lose. */
  const actionComment = () => comment(renderCanonicalReviewComment({
    repository: 'acme/app',
    prNumber: 7,
    headSha: github.headSha,
    baseRef: 'main',
    reviewedBaseSha: github.baseSha,
    findings: [BUG],
    repairLineage: { repairRound: 2, priorBlockingFingerprints: [] },
  }))

  it('leaves the comment of the Action byte for byte, and keeps its own', async () => {
    const action = actionComment()
    expect(action.body).toContain('<!-- pulld:repair-round:2 -->')
    github.state.comments.push(action)
    await github.save()

    const first = await post()
    expect(first.comments).toHaveLength(2)
    expect(first.comments[0]).toEqual(action)
    expect(first.comments[1]!.body.startsWith(MARKER)).toBe(true)
    expect(first.comments[1]!.body).not.toContain(ACTION_MARKER)

    github.state.comments = first.comments
    await github.save()
    const second = await post([BUG])
    expect(second.comments).toHaveLength(2)
    expect(second.comments[0]).toEqual(action)
    expect(second.comments[1]).toMatchObject({ id: first.comments[1]!.id, body: expect.stringContaining('counts bytes') })
  })

  it.each(['after', 'before'])('does not turn a blocked label green when its comment comes %s the Action', async (order) => {
    if (order === 'after')
      github.state.comments.push(actionComment())
    await github.save()
    const clean = (await post()).comments
    const comments = order === 'after' ? clean : [...clean, actionComment()]
    expect(readReviewResult(clean.at(-1)!.body)?.result).toBe('ready')

    const labels = new Set(['pulld:blocked'])
    const head = { sha: github.headSha, repo: { full_name: 'acme/app' } }
    const base = { ref: 'main', sha: github.baseSha }
    const listed = comments.map((item, index) => ({ id: index + 1, user: { login: 'github-actions[bot]', type: 'Bot' }, body: item.body }))
    const answers: Record<string, () => unknown> = {
      '/pulls/7': () => ({ number: 7, state: 'open', draft: false, merge_commit_sha: null, head, base, labels: [...labels].map(name => ({ name })) }),
      '/pulls/7/files': () => [{ filename: 'src/upload.ts', status: 'modified', additions: 1, deletions: 1 }],
      '/issues/7/comments': () => listed,
      '/rules/branches/main': () => [],
      '/branches/main': () => ({ protection: { required_status_checks: { checks: [{ context: 'test' }] } } }),
      [`/commits/${github.headSha}/check-runs`]: () => ({ check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] }),
      [`/commits/${github.headSha}/status`]: () => ({ statuses: [] }),
    }
    const refreshed = await runActionFromEnv({
      INPUT_REFRESH_REVIEW_LABEL: 'true',
      INPUT_APP_ID: '',
      GITHUB_TOKEN: 'fixture',
      GITHUB_REPOSITORY: 'acme/app',
      GITHUB_EVENT_NAME: 'workflow_run',
      GITHUB_SHA: github.baseSha,
    }, {
      onLog: () => {},
      eventPayload: {
        action: 'completed',
        workflow_run: {
          event: 'pull_request',
          status: 'completed',
          conclusion: 'success',
          head_sha: github.headSha,
          head_repository: { full_name: 'acme/app' },
          pull_requests: [{ number: 7, head, base }],
        },
      },
      fetch: async (input, init) => {
        const path = new URL(String(input)).pathname.replace('/repos/acme/app', '')
        if (init?.method === 'DELETE')
          labels.delete(decodeURIComponent(path.split('/').at(-1)!))
        else if (path === '/issues/7/labels')
          labels.add((JSON.parse(String(init?.body)) as { labels: string[] }).labels[0]!)
        else if (path.startsWith('/issues/comments/'))
          return Response.json(listed.find(item => String(item.id) === path.split('/').at(-1)))
        const answer = answers[path]
        return answer ? Response.json(answer()) : Response.json({}, { status: init?.method ? 200 : 404 })
      },
    })
    expect(refreshed._tag).toBe('Ok')
    expect([...labels]).toEqual(['pulld:blocked'])
  })
})
