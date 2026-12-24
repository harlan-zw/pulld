import type { SafeOutputProposal } from '../src/protocol.ts'
import { describe, expect, it } from 'vitest'
import { publishWebhookJobOutputs } from '../relay/src/webhook.ts'
import { markPartialReview } from '../src/partial-review.ts'
import { extractReviewedSha, findingFingerprint, formatDismissedMarker, readReviewResult, renderCanonicalReviewComment, renderInlineFindingComment } from '../src/review-format.ts'
import { ok } from '../src/types.ts'
import { contradictions } from './fixtures/one-answer.ts'

type Review = Extract<SafeOutputProposal, { type: 'post_review' }>

const [headSha, baseSha, oldSha] = ['a', 'b', 'c'].map(letter => letter.repeat(40)) as [string, string, string]
const auth = { summary: 'Auth is bypassed', proof: 'An empty token passes.', severity: 'high' as const, confidence: 95, path: 'src/a.ts', line: 1 }
const slow = { summary: 'Slow query', proof: 'It scans the table.', severity: 'medium' as const, confidence: 70, path: 'src/a.ts', line: 1 }
const review = (findings: Review['findings'] = []): Review => ({ type: 'post_review', prNumber: 12, event: 'COMMENT', body: '', comments: [], value: 90, visionFit: 'Aligned', scopeFit: 'Focused', findings })

/** The relay publishes a review as the GitHub App. An earlier review found a problem, and its thread is still open. */
async function publish(proposals: SafeOutputProposal[], earlier = true, { notes = [], checksEarlier = true, isLargeChange = false, checks = [{ name: 'ci', status: 'completed', conclusion: 'success' }], required = [], record = {}, status = 'succeeded', merges = false, refuses = false }: { record?: object, notes?: string[], checksEarlier?: boolean, isLargeChange?: boolean, checks?: { name: string, status: string, conclusion: string | null }[], required?: string[], status?: 'succeeded' | 'failed' | 'cancelled', merges?: boolean, refuses?: boolean } = {}) {
  const author = { user: { login: 'pulld-test[bot]', type: 'Bot' }, performed_via_github_app: { id: 123 } }
  const overview = renderCanonicalReviewComment({ repository: 'acme/repo', prNumber: 12, headSha: oldSha, baseRef: 'main', reviewedBaseSha: baseSha, findings: [auth] })
  const thread = renderInlineFindingComment(auth, { headSha: oldSha })
  const seen = { comment: '', threadChanged: false, threadClosed: false, merged: false, merges, labels: [earlier ? 'pulld:blocked' : 'pulld:ready'], check: undefined as { conclusion?: string, output?: { title: string, summary: string, text?: string } } | undefined }
  const repo = { full_name: 'acme/repo' }
  const path = earlier ? 'src/a.ts' : 'docs/fees.md'
  const file = { filename: path, path, status: 'modified', previousFilename: null, additions: 1, deletions: 1 }
  await publishWebhookJobOutputs({
    record: { trustedPolicyYaml: 'preset: rapid\nautoMerge: true\n', nestedPolicies: [], jobId: 'j', repo: 'acme/repo', prNumber: 12, checkRunId: 42, headSha, baseSha, baseRef: 'main', isFork: false, allowedOutputs: ['post_review', 'comment', 'enable_auto_merge'], changedFiles: [file], isLargeChange, securityPassCompleted: true, ...record } as never,
    proposals,
    checksEarlier,
    status,
    autoMergePaused: false,
    appAuth: { appId: 123, token: async () => ok({ token: 't', expiresAt: '2099-01-01T00:00:00Z', installationId: 1 }), identity: async () => ok({ id: 123, slug: 'pulld-test' }), invalidate: () => {} },
    fetch: async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname.replace('/repos/acme/repo', '')
      const method = init?.method ?? 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      if (path === '/graphql') {
        seen.threadClosed ||= String(body.query).includes('resolveReviewThread')
        seen.merged ||= String(body.query).includes('enablePullRequestAutoMerge')
        if (String(body.query).includes('disablePullRequestAutoMerge')) {
          seen.merges = false
          return Response.json({ data: { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } } })
        }
        const nodes = earlier ? [{ id: 'T', isResolved: false, comments: { nodes: [{ databaseId: 900, body: thread, author: { __typename: 'Bot', login: 'pulld-test' } }] } }] : []
        return Response.json({ data: { resolveReviewThread: { thread: { id: 'T', isResolved: true } }, repository: { pullRequest: { reviewThreads: { nodes } } } } })
      }
      if (path === '/pulls/12')
        return Response.json({ state: 'open', number: 12, node_id: 'PR', head: { sha: headSha, repo }, base: { ref: 'main', sha: baseSha, repo }, labels: seen.labels.map(name => ({ name })), auto_merge: seen.merges ? { enabled_by: { login: 'pulld-test[bot]', type: 'Bot' } } : null })
      if (path === '/pulls/12/files')
        return Response.json([file])
      if (path === '/issues/12/comments' && method === 'GET')
        return Response.json([...earlier ? [overview] : [], ...notes].map((body, index) => ({ id: 91 + index, body, ...author })))
      if (path === '/pulls/12/comments')
        return Response.json(earlier ? [{ id: 900, body: thread, path: 'src/a.ts', line: 40, ...author }] : [])
      if (/^\/issues\/(?:12\/comments|comments\/91)$/.test(path) && refuses)
        return Response.json({}, { status: 422 })
      if (/^\/issues\/(?:12\/comments|comments\/91)$/.test(path))
        seen.comment = body.body
      seen.threadChanged ||= path === '/pulls/comments/900'
      if (path === '/issues/12/labels')
        seen.labels.push(...body.labels)
      if (method === 'DELETE' && path.startsWith('/issues/12/labels/'))
        seen.labels = seen.labels.filter(name => name !== decodeURIComponent(path.split('/').at(-1)!))
      if (path === '/check-runs/42')
        seen.check = body
      if (path.endsWith('/check-runs'))
        return Response.json({ total_count: checks.length, check_runs: checks })
      if (path.endsWith('/status'))
        return Response.json({ state: 'success', statuses: [], total_count: 0 })
      if (path.includes('/rules/'))
        return Response.json(required.length > 0 ? [{ type: 'required_status_checks', parameters: { required_status_checks: required.map(context => ({ context })) } }] : [])
      return Response.json({ id: 42, protected: false })
    },
  })
  return seen
}

it('keeps an open problem open when a review could only be read in part', async () => {
  const seen = await publish([markPartialReview(review([slow]), '1 problem could not be read in full: "Auth is bypassed".\nPing @acme/admins and @octocat.')])
  expect(seen).toMatchObject({ threadChanged: false, threadClosed: false, labels: ['pulld:blocked'] })
  expect(seen.comment).toContain('Slow query')
  expect(seen.comment).toContain('- 1 problem could not be read in full: "Auth is bypassed".\n')
  expect(seen.comment).toContain('This still blocks the merge. Not checked on this commit: Auth is bypassed.')
  expect(seen.comment).not.toMatch(/Fixed|Part of this review could not be read|@acme\/admins|@octocat/)
  // The commit was not reviewed in full, so the next run reviews it again.
  expect(extractReviewedSha(seen.comment)).toBeUndefined()
  expect(readReviewResult(seen.comment)).toMatchObject({ partial: true, previous: { result: 'blocked' } })
  expect(seen.check).toMatchObject({ conclusion: 'action_required', output: { title: 'Please run the review again. A part of it is missing.', summary: 'Part of the answer could not be read. Run the review again.' } })
})

it('never calls a partly read review Ready, and never merges after it', async () => {
  const merge: SafeOutputProposal = { type: 'enable_auto_merge', prNumber: 12 }
  expect(await publish([review(), merge], false)).toMatchObject({ merged: true, labels: ['pulld:ready'], check: { conclusion: 'success' } })
  expect(await publish([markPartialReview(review(), 'A part of the review could not be read: value: 74/100.'), merge], false))
    .toMatchObject({ merged: false, labels: ['pulld:needs-review'], check: { conclusion: 'action_required' } })
})

it.each([
  ['still there', 'Still there as of [`aaaaaaa`]'],
  ['cannot tell', 'We could not tell if this is fixed.'],
] as const)('says what it learned about an earlier problem that is open: %s', async (answer, text) => {
  const { comment } = await publish([{ ...review([slow]), priorChecks: [{ id: findingFingerprint(auth), answer }] }])
  expect(comment.match(/Still there as of \[`aaaaaaa`\]|We could not tell if this is fixed\./g)).toEqual([text])
})

it('closes the thread after a check, and not on silence', async () => {
  const gone = { ...review([slow]), priorChecks: [{ id: findingFingerprint(auth), answer: 'gone' as const }] }
  expect(await publish([gone])).toMatchObject({ threadClosed: true, labels: ['pulld:needs-review'], check: { conclusion: 'neutral' } })
  expect(await publish([review([slow])])).toMatchObject({ threadClosed: false, check: { conclusion: 'neutral' } })
})

it.each([
  ['the answer says so', { ...review(), priorChecks: [{ id: findingFingerprint(auth), answer: 'still there' as const }] }],
  ['it comes back with a lower rating', review([{ ...auth, severity: 'low', confidence: 30 }])],
])('gives the check and the label the result of the comment when an earlier blocker stands: %s', async (_, proposal) => {
  const seen = await publish([proposal, { type: 'enable_auto_merge', prNumber: 12 }])
  expect(readReviewResult(seen.comment)?.result).toBe('blocked')
  expect(seen).toMatchObject({ labels: ['pulld:blocked'], merged: false, check: { conclusion: 'action_required', output: { title: 'Fix 1 problem before you merge.' } } })
})

it('believes the most careful of two reviews about an earlier problem', async () => {
  const says = (answer: 'gone' | 'still there') => ({ ...review(), priorChecks: [{ id: findingFingerprint(auth), answer }] })
  for (const proposals of [[says('gone'), says('still there')], [says('still there'), says('gone')]]) {
    const seen = await publish(proposals)
    expect(readReviewResult(seen.comment)?.result).toBe('blocked')
    expect(seen).toMatchObject({ threadClosed: false, labels: ['pulld:blocked'] })
  }
})

it('leaves out a problem that a person dismissed, also when the reviewer raises it again', async () => {
  const again = [review([auth])]
  expect(await publish(again)).toMatchObject({ labels: ['pulld:blocked'], check: { conclusion: 'action_required' } })
  const seen = await publish(again, true, { notes: [formatDismissedMarker(findingFingerprint(auth))] })
  // A person can stop it from blocking. They cannot make the pull request ready with that.
  expect(seen).toMatchObject({ labels: ['pulld:needs-review'], check: { conclusion: 'neutral' } })
  expect(seen.comment).toContain('Closed, dismissed: Auth is bypassed.')
  expect(seen.comment).not.toContain('**Auth is bypassed')
})

it.each([
  ['the checks passed', [{ name: 'ci', status: 'completed', conclusion: 'success' }], '🟢 **No problems found.**', 'Checks passed.'],
  ['a check still runs', [{ name: 'ci', status: 'in_progress', conclusion: null }], '🟡 **No problems found so far. Checks are still running.**', undefined],
  ['there is no check', [], '🟡 **No problems found, but no test ran.**', undefined],
  ['every check was skipped', [{ name: 'ci', status: 'completed', conclusion: 'skipped' }], '🟢 **No problems found.**', 'Tests not run.'],
])('says what is true about the checks when %s', async (_, checks, headline, line) => {
  const { comment } = await publish([review()], false, { checks })
  expect(comment).toContain(headline)
  if (line)
    expect(comment).toContain(line)
})

it('follows a problem that moved on an old daemon, and says how to get the check', async () => {
  const moved = [review([{ ...auth, line: 200 }])]
  expect(readReviewResult((await publish(moved, true, { checksEarlier: false })).comment)?.problems).toMatchObject([{ line: 200 }])
  // A new daemon could have said where the problem is now, so its silence is a doubt.
  expect(readReviewResult((await publish(moved)).comment)?.problems).toMatchObject([{ line: 200, unsure: true }, { line: 1, unsure: true }])
  expect((await publish([review()], true, { checksEarlier: false })).comment).toContain('Update Pulldemon on the machine that runs your reviews to 0.30.1.')
})

it('never calls a large change Ready, and never merges it', async () => {
  const clean = [review(), { type: 'enable_auto_merge' as const, prNumber: 12 }]
  expect(await publish(clean, false)).toMatchObject({ merged: true, labels: ['pulld:ready'], check: { conclusion: 'success' } })
  const seen = await publish(clean, false, { isLargeChange: true })
  expect(seen).toMatchObject({ merged: false, labels: ['pulld:needs-review'], check: { conclusion: 'neutral' } })
  expect(readReviewResult(seen.comment)?.result).toBe('review')
  expect(seen.comment.match(/We could not confirm that all of it was read\./g)).toHaveLength(1)
  // A problem to fix still comes first.
  const blocked = await publish([review([auth])], false, { isLargeChange: true })
  expect(blocked).toMatchObject({ labels: ['pulld:blocked'], check: { conclusion: 'action_required' } })
  expect(blocked.comment).toContain('We could not confirm that all of it was read')
})

it.each([
  ['a failed check', [review()], [{ name: 'ci', status: 'completed', conclusion: 'failure' }], 'pulld:blocked', 'large change', '`ci` failed on this commit'],
  ['a review without its findings', [review(), { ...review(), findings: undefined }], undefined, 'pulld:needs-review', 'partial review', 'Another part of the answer could not be read.'],
])('does not hide %s behind a large change', async (_name, proposals, checks, label, flag, text) => {
  const seen = await publish(proposals as SafeOutputProposal[], false, { isLargeChange: true, ...(checks ? { checks } : {}) })
  expect(seen).toMatchObject({ merged: false, labels: [label] })
  expect(readReviewResult(seen.comment)).toMatchObject({ result: 'review', flag })
  expect(seen.comment).toContain(text)
  expect(seen.comment).toContain('We could not confirm that all of it was read.')
})

const ci = (conclusion: string | null) => [{ name: 'ci', status: conclusion ? 'completed' : 'in_progress', conclusion }]
const code = [{ filename: 'src/a.ts', path: 'src/a.ts', previousFilename: null, status: 'modified', additions: 1, deletions: 1 }]
it.each<[string, SafeOutputProposal[], boolean, Parameters<typeof publish>[2]]>([
  ['nothing found', [review()], false, {}],
  ['two sure notes', [review([{ ...slow, confidence: 85 }, { ...slow, summary: 'No test', confidence: 85 }])], false, {}],
  ['a possible problem', [review([{ ...auth, confidence: 70 }])], false, {}],
  ['a problem', [review([auth])], false, {}],
  ['a check still runs', [review()], false, { checks: ci(null) }],
  ['a check failed', [review()], false, { checks: ci('failure') }],
  ['every check was skipped', [review()], false, { checks: ci('skipped') }],
  ['no check', [review()], false, { checks: [] }],
  ['code without a test', [review()], false, { record: { changedFiles: code } }],
  ['a sensitive path', [review()], false, { record: { changedFiles: code, trustedPolicyYaml: 'preset: balanced\nmergeRisk:\n  sensitivePaths: [src/a.ts]\n' } }],
  ['no security check', [review()], false, { record: { changedFiles: code, securityPassCompleted: false, trustedPolicyYaml: 'preset: strict\nmergeRisk:\n  sensitivePaths: [src/a.ts]\n' } }],
  ['a large change', [review()], false, { isLargeChange: true }],
  ['a doubt', [{ ...review(), scopeFit: 'WrongPremise' }], false, {}],
  ['a part is missing', [markPartialReview(review(), 'A part of the review could not be read: value.')], false, {}],
  ['part of the diff is missing', [review()], false, { record: { compareComplete: false } }],
  ['earlier fixed', [{ ...review(), priorChecks: [{ id: findingFingerprint(auth), answer: 'gone' }] }], true, {}],
  ['earlier still there', [{ ...review(), priorChecks: [{ id: findingFingerprint(auth), answer: 'still there' }] }], true, {}],
  ['earlier silent', [review()], true, {}],
  ['earlier silent, old daemon', [review()], true, { checksEarlier: false }],
])('gives the comment, the label and the check of the App one answer: %s', async (_name, proposals, earlier, options) => {
  const { comment, labels, check } = await publish(proposals, earlier, options)
  expect(contradictions({ comment, labels, title: check!.output!.title })).toEqual([])
  // GitHub counts "neutral" as passed. Only a problem or a missing part may hold the merge.
  expect(check!.conclusion === 'success').toBe(labels[0] === 'pulld:ready')
})

it.each([
  ['a red optional check', { name: 'Vercel', status: 'completed', conclusion: 'failure' }, '`Vercel` failed'],
  ['an unfinished optional check', { name: 'Vercel', status: 'in_progress', conclusion: null }, '`Vercel` had not finished'],
])('does not count %s, shows it, and still does not merge by itself', async (_, optional, line) => {
  const checks = [{ name: 'ci', status: 'completed', conclusion: 'success' }, optional]
  const merge: SafeOutputProposal = { type: 'enable_auto_merge', prNumber: 12 }
  const trustedPolicyYaml = 'preset: rapid\nautoMerge: true\noptionalChecks: [Vercel]\n'
  const seen = await publish([review(), merge], false, { checks, record: { trustedPolicyYaml } })
  expect(seen.comment).toContain('🟢 **No problems found.**')
  expect(seen.comment).toContain(line)
  expect(seen).toMatchObject({ labels: ['pulld:ready'], merged: false, check: { conclusion: 'success' } })
  expect(contradictions({ ...seen, title: seen.check!.output!.title })).toEqual([])

  // GitHub requires it, so the list does not help.
  const held = await publish([review(), merge], false, { checks, required: ['Vercel'], record: { trustedPolicyYaml } })
  expect(held.comment).toContain('🟡')
  expect(held).toMatchObject({ merged: false })
  expect(held.labels).not.toContain('pulld:ready')
})

describe('the rules of every ending, in the App', () => {
  const { findings: _findings, ...rest } = review()
  const text: SafeOutputProposal = { ...rest, body: 'The fee is added twice.' }

  it.each<[string, SafeOutputProposal[], Parameters<typeof publish>[2], string]>([
    ['a text without a list of problems', [text], {}, 'The reviewer gave no list of problems.'],
    ['a text beside a list', [review([slow]), text], {}, 'A part of the answer has no list of problems. It wrote: The fee is added twice.'],
    ['an answer before the run failed', [review([slow])], { status: 'failed' }, 'The run stopped after this answer.'],
    ['an answer before somebody cancelled the run', [review([slow])], { status: 'cancelled' }, 'The run stopped after this answer.'],
  ])('shows %s, and never merges after it', async (_name, proposals, options, line) => {
    const seen = await publish([...proposals, { type: 'enable_auto_merge', prNumber: 12 }], false, options)
    expect(seen.comment).toContain(line)
    expect(seen.comment).toContain(proposals[0] === text ? 'The fee is added twice.' : 'Slow query')
    expect(seen).toMatchObject({ merged: false, labels: ['pulld:needs-review'], check: { conclusion: 'action_required', output: { title: 'Please run the review again. A part of it is missing.' } } })
  })

  it('shows the review in the check when GitHub takes no comment', async () => {
    const { check } = await publish([review([auth])], false, { refuses: true })
    expect(check).toMatchObject({ conclusion: 'action_required', output: { title: 'Please read this review below.' } })
    expect(check!.output!.text).toMatch(/^🔴 \*\*Fix 1 problem before you merge\.\*\*\n\n\*\*Auth is bypassed\.\*\*/)
  })

  it.each<[string, SafeOutputProposal[], Parameters<typeof publish>[2]]>([
    ['a problem', [review([auth])], {}],
    ['a missing part', [markPartialReview(review(), 'A part of the review could not be read: value.')], {}],
    ['a run that failed', [], { status: 'failed' }],
  ])('turns off its own auto-merge after %s', async (_name, proposals, options) => {
    expect(await publish(proposals, false, { ...options, merges: true })).toMatchObject({ merges: false })
  })

  it('keeps its auto-merge after a ready review', async () => {
    expect(await publish([review()], false, { merges: true })).toMatchObject({ merges: true, check: { conclusion: 'success' } })
  })

  it.each(['failed', 'cancelled'] as const)('is never green without a review, and keeps the label of an open blocker (%s)', async (status) => {
    const seen = await publish([], true, { status })
    expect(seen).toMatchObject({ comment: '', labels: ['pulld:blocked'], check: { conclusion: status === 'failed' ? 'failure' : 'cancelled' } })
  })
})
