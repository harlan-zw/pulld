import type { ReviewFindingProposal } from '../src/protocol.ts'
import { describe, expect, it } from 'vitest'
import { readResultMarker } from '../src/core/result.ts'
import { firstLine } from './fixtures/one-answer.ts'
import { finding, ROUTES, threadGitHub } from './fixtures/thread-github.ts'

const small = (summary: string, more: Partial<ReviewFindingProposal> = {}) => finding(summary, { severity: 'medium', confidence: 90, ...more })
const STAYS_OFF = 'Auto-merge stays off because of the smaller problem. Fix it, or merge yourself.'

describe.each(ROUTES)('auto-merge beside a smaller problem (%s)', (route) => {
  /** Reviews a change that may merge by itself. The policy, the label and the agent all ask for it. */
  async function review(found: ReviewFindingProposal[], { isOn = false } = {}) {
    const github = threadGitHub(route)
    github.state.changed = route === 'GitHub App' ? ['docs/fees.md'] : ['src/a.ts', 'test/a.test.ts']
    github.state.policy = 'preset: rapid\nautoMerge: true\n'
    github.state.labels.set(7, new Set(['pulld:auto-merge']))
    github.state.autoMerge = isOn
    github.state.extra = [{ type: 'enable_auto_merge', prNumber: 7, mergeMethod: 'SQUASH' }]
    const { comment } = await github.review({ value: 90, visionFit: 'Aligned', scopeFit: 'Focused', findings: found.map(one => ({ ...one, path: github.state.changed[0]! })) })
    return { comment, autoMerge: github.state.autoMerge, check: github.state.check, labels: [...github.state.labels.get(7)!], result: readResultMarker(comment)?.result }
  }

  it('waits for a person, and changes nothing else', async () => {
    const clean = await review([])
    expect(clean).toMatchObject({ autoMerge: true, result: 'ready' })
    expect(clean.comment).not.toContain('Auto-merge stays off')

    const { comment, autoMerge, ...rest } = await review([small('Free shipping leaves out exactly 5000 cents')])
    expect(autoMerge).toBe(false)
    expect(firstLine(comment)).toBe('🟢 No blocking problems found. 1 smaller problem.')
    expect(comment).toContain(STAYS_OFF)
    expect(rest).toEqual({ check: clean.check, labels: clean.labels, result: clean.result })
  })

  it('ends the auto-merge that we turned on for an earlier commit', async () => {
    expect((await review([small('Free shipping leaves out exactly 5000 cents')], { isOn: true })).autoMerge).toBe(false)
  })

  it.each<[string, Partial<ReviewFindingProposal>]>([
    ['a small remark', { severity: 'low' }],
    ['a guess', { confidence: 50 }],
  ])('does not wait for %s', async (_, more) => {
    const { comment, autoMerge } = await review([small('A comment has a typo', more)])
    expect(autoMerge).toBe(true)
    expect(comment).not.toContain('Auto-merge stays off')
  })
})
