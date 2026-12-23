import type { AgentDriver } from '../src/drivers/types.ts'
import type { ReviewFindingProposal } from '../src/protocol.ts'
import type { FakeComment, FakeGitHub } from './fixtures/fake-github.ts'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runCli } from '../src/cli.ts'
import { err, ok } from '../src/types.ts'
import { fakeGitHub } from './fixtures/fake-github.ts'

const MARKER = '<!-- pulld:overview:pr-7 -->'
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

let commentCount = 0

function comment(body: string, options: Partial<FakeComment> = {}): FakeComment {
  const id = options.id ?? `IC_${commentCount++}`
  return { id, url: `https://github.com/acme/app/pull/7#issuecomment-${id}`, body, viewerDidAuthor: true, isMinimized: false, ...options }
}

/** Runs the real command with a stand-in agent that reports `findings`. */
async function post(findings: ReviewFindingProposal[] = [], options: { args?: string[], during?: () => Promise<void> } = {}) {
  let runs = 0
  const driver: AgentDriver = {
    id: 'claude',
    probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'Fixture' }),
    run: async ({ job }) => {
      runs++
      await options.during?.()
      return ok({
        finalText: '',
        proposals: [{
          type: 'post_review',
          prNumber: job.repo.prNumber!,
          event: findings.length > 0 ? 'REQUEST_CHANGES' : 'APPROVE',
          body: 'Checked the upload limit.',
          comments: [],
          worth: 4,
          value: 80,
          visionFit: 'Aligned',
          scopeFit: 'Focused',
          findings,
        }],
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
  return { code, out, errOut, runs, comments: await github.comments() }
}

describe('review --pr --post', () => {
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
    expect(first.out).toContain(`Posted review comment: ${first.comments.at(-1)!.url}`)

    github.state.comments = [...first.comments, comment('Thanks, I see it.', { id: 'IC_reply' })]
    await github.save()

    // The second review says nothing about the bug. It is still there, so nothing may call it fixed.
    const second = await post()
    expect(second.comments).toHaveLength(5)
    expect(second.comments[3]).toMatchObject({ id: first.comments[3]!.id, url: first.comments[3]!.url })
    expect(second.comments[3]!.body).not.toBe(first.comments[3]!.body)
    expect(second.comments[3]!.body).not.toMatch(/fixed|previous blocker/i)
    expect(second.comments.slice(0, 3)).toEqual(others)
    expect(second.comments[4]!.body).toBe('Thanks, I see it.')
    expect(second.out).toContain(`Updated review comment: ${first.comments[3]!.url}`)
    expect(second.out).not.toMatch(/fixed/i)

    // One comment. No inline comments, no review, no closed threads.
    const writes = (await github.calls()).filter(call => /-X|--method|-f |-F /.test(call) || call.startsWith('pr '))
    expect(writes).toEqual([])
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

  it('edits the newest one when an older version left several', async () => {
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
    expect(result.out).toContain('Checked the upload limit.')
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

  it('posts the review when only the base moved, but never as Ready', async () => {
    const result = await post([], {
      during: async () => {
        (github.state.api['repos/acme/app/pulls/7'] as { base: { sha: string } }).base.sha = 'b'.repeat(40)
        await github.save()
      },
    })
    expect(result.comments).toHaveLength(1)
    expect(result.comments[0]!.body).not.toContain('🟢 **Ready**')
    expect(result.comments[0]!.body).toContain('base commit moved')
    expect(result.code).toBe(0)
  })

  it('posts nothing when the pull request now targets another branch', async () => {
    const result = await post([BUG], {
      during: async () => {
        Object.assign((github.state.api['repos/acme/app/pulls/7'] as { base: object }).base, { ref: 'next', sha: 'c'.repeat(40) })
        await github.save()
      },
    })
    expect(result.comments).toEqual([])
    expect(result.out).toContain('counts bytes')
    expect(result.errOut).toContain('now targets next')
    expect(result.code).toBe(1)
  })

  it('asks for a pull request before it runs an agent', async () => {
    const result = await post([], { args: ['--post'] })
    expect(result.runs).toBe(0)
    expect(result.errOut).toContain('--pr')
    expect(result.code).toBe(1)
  })
})
