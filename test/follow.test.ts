import type { OpenThread } from '../src/core/follow.ts'
import { describe, expect, it } from 'vitest'
import { settleThreads, threadContext, threadsToCheck } from '../src/core/follow.ts'
import { renderReview, reviewOutcome } from '../src/core/render.ts'
import { formatResultMarker, readResultMarker } from '../src/core/result.ts'
import { renderTerminalReview } from '../src/core/terminal.ts'
import { parseSafeOutputProposal } from '../src/protocol.ts'
import { scrubProposal } from '../src/scrubber.ts'

const headSha = 'c'.repeat(40)
function thread(id: number, extra: Partial<OpenThread> = {}): OpenThread {
  return {
    id: String(id),
    author: 'other-bot[bot]',
    url: `https://github.com/acme/app/pull/5#discussion_r${id}`,
    path: 'src/login.ts',
    line: 42,
    text: '**Potential issue**\nThe token is written to the log. Remove it.',
    replies: [],
    ...extra,
  }
}
const report = { repository: 'acme/app', headSha, problems: [], possible: [], notes: [], files: 2 }

describe('problems that other reviewers raised', () => {
  it('checks threads of others, newest first, and skips the author, our own and those found gone', () => {
    const all = [thread(1), thread(2, { author: 'alice' }), thread(3, { text: 'A bug. Automated review by Pulldemon' }), thread(4), thread(5)]
    const known = settleThreads({ threads: [thread(4)], left: 0 }, [{ id: '4', answer: 'gone' }], { headSha })
    expect(threadsToCheck(all, 'alice', known)).toMatchObject({ threads: [{ id: '5' }, { id: '1' }], left: 0 })
    expect(threadsToCheck(Array.from({ length: 34 }, (_, index) => thread(index + 1)), 'alice').left).toBe(4)
  })

  it('gives the reviewer short data, never the whole discussion', () => {
    const [context] = threadContext({ threads: [thread(1, { line: undefined, firstLine: 9, text: 'x'.repeat(9000), replies: Array.from({ length: 9 }, () => ({ author: 'a', text: 'y'.repeat(9000) })) })], left: 0 })
    expect(context).toMatchObject({ id: '1', line: 9 })
    expect(JSON.stringify(context).length).toBeLessThan(6_500)
  })

  it('never says gone without an answer, or after a partial review', () => {
    const open = { threads: [thread(1), thread(2)], left: 0 }
    expect(settleThreads(open, undefined, { headSha }).map(problem => problem.state)).toEqual(['cannot tell', 'cannot tell'])
    expect(settleThreads(open, [{ id: '1', answer: 'gone' }], { headSha, partial: true }).map(problem => problem.state)).toEqual(['cannot tell', 'cannot tell'])
    expect(settleThreads(open, [{ id: '9', answer: 'gone' }], { headSha }).map(problem => problem.state)).toEqual(['cannot tell', 'cannot tell'])
  })

  it('uses the words of the check, or the first real sentence of the comment', () => {
    const settled = settleThreads({ threads: [thread(1), thread(2)], left: 0 }, [{ id: '1', answer: 'still there', problem: 'The log shows the token', line: 51 }], { headSha })
    expect(settled).toMatchObject([{ problem: 'The log shows the token', line: 51 }, { problem: 'The token is written to the log.' }])
    expect(settleThreads({ threads: [thread(3)], left: 0 }, [{ id: '3', answer: 'not a problem' }])).toEqual([])
  })

  it.each([
    ['[image] Major · Functional Correctness · Quick win\n\n**Close the stream before you return.**\n\nThe reader waits.', 'Close the stream before you return.'],
    ['CodeQL / Bad HTML filtering regexp\n\nThis expression does not match upper case script tags.', 'This expression does not match upper case script tags.'],
    ['P1 **Retry never stops**', 'Retry never stops'],
    ['Should this be `<=`?', 'Should this be <=?'],
    ['```ts\nconst a = 1\n```\nThis constant is never read by anything.', 'This constant is never read by anything.'],
    ['👍', 'A comment without text'],
  ])('finds the problem in %j when no check gave shorter words', (text, problem) => {
    expect(settleThreads({ threads: [thread(1, { text })], left: 0 }, undefined)[0]!.problem).toBe(problem)
  })

  it('says it for each problem, two commits later', () => {
    const first = settleThreads({ threads: [thread(1), thread(2), thread(3)], left: 0 }, [{ id: '1', answer: 'gone', problem: 'The token reaches the log' }, { id: '2', answer: 'still there', problem: 'A timeout sends the email twice' }], { headSha: 'b'.repeat(40) })
    const remembered = readResultMarker(`${formatResultMarker({ result: 'review', problems: [], followed: first })}\ntext`)!.followed!
    expect(remembered.map(problem => problem.id)).toEqual(['1'])
    const second = settleThreads(threadsToCheck([thread(1), thread(2), thread(3)], 'alice', remembered), [{ id: '2', answer: 'still there', problem: 'A timeout sends the email twice' }], { known: remembered, headSha })
    const text = renderReview({ ...report, followed: second, followedLeft: 2 }, '')
    expect(text).toMatch(/^🟡 \*\*Please check 1 problem from another reviewer\.\*\*/u)
    expect(text).toContain('**Still there:** A timeout sends the email twice. See [other-bot](https://github.com/acme/app/pull/5#discussion_r2)')
    expect(text).toContain('- **Cannot tell:** The token is written to the log.')
    expect(text).toContain('- **Fixed:** The token reaches the log.')
    expect(text).toContain('2 older comments were not checked.')
    // A name with an at sign would notify that person on every review.
    expect(text).not.toContain('@')
  })

  it('stays green when nothing is left, and lets our own problems come first', () => {
    const gone = settleThreads({ threads: [thread(1)], left: 0 }, [{ id: '1', answer: 'gone' }], { headSha })
    expect(reviewOutcome({ ...report, followed: gone })).toBe('clear')
    const open = settleThreads({ threads: [thread(1)], left: 0 }, [{ id: '1', answer: 'still there' }], { headSha })
    const own = { summary: 'It crashes', proof: 'x', severity: 'high' as const, confidence: 95 }
    expect(renderReview({ ...report, problems: [own], followed: open }, '')).toMatch(/^🔴 \*\*Fix 1 problem before you merge\.\*\*[\s\S]+\*\*Still there:\*\*/u)
    expect(renderTerminalReview({ report: { ...report, followed: open }, target: { kind: 'pull request', number: 5 } }))
      .toContain('\n\n  src/login.ts:42\n  Still there: The token is written to the log.\n  Raised by other-bot.\n\n')
  })

  it('removes a secret that a check repeats', () => {
    const secret = `ghp_${'a1B2c3D4'.repeat(5).slice(0, 36)}`
    const parsed = parseSafeOutputProposal({ type: 'post_review', prNumber: 5, event: 'COMMENT', findings: [], threadChecks: [{ id: '1', answer: 'still there', problem: `The key ${secret} is public` }, { id: 'x', answer: 'gone' }, { id: '2', answer: 'fine' }] })
    if (parsed._tag === 'Err' || parsed.value.type !== 'post_review')
      throw new Error('Expected a review.')
    expect(parsed.value.threadChecks).toHaveLength(1)
    expect(JSON.stringify(parsed.value)).toContain(secret)
    expect(JSON.stringify(scrubProposal(parsed.value))).not.toContain(secret)
  })
})
