import { describe, expect, it } from 'vitest'
import {
  applyMergedPrOutcome,
  classifyWebhookEvent,
  evaluateHeadCiStatus,
  evaluatePrForkTrust,
  fetchTrustedDefaultBranchRules,
  signGitHubWebhookPayload,
  TRUSTED_RULE_FILES,
  verifyGitHubWebhookSignature,
} from '../src/advisory/index.ts'

const HEAD_SHA = 'a'.repeat(40)
const BASE_SHA = 'b'.repeat(40)

describe('advisory core', () => {
  it('verifies GitHub HMAC-SHA256 webhook signatures and rejects tampered payloads or bad headers', async () => {
    const secret = 'whsec_test_secret_123'
    const body = JSON.stringify({ action: 'opened', number: 42 })
    const validSig = await signGitHubWebhookPayload(body, secret)

    expect(validSig).toMatch(/^sha256=[0-9a-f]{64}$/)
    expect(await verifyGitHubWebhookSignature({ payload: body, signatureHeader: validSig, secret })).toBe(true)
    expect(await verifyGitHubWebhookSignature({
      payload: new TextEncoder().encode(body),
      signatureHeader: validSig,
      secret,
    })).toBe(true)

    expect(await verifyGitHubWebhookSignature({ payload: `${body} `, signatureHeader: validSig, secret })).toBe(false)
    expect(await verifyGitHubWebhookSignature({ payload: body, signatureHeader: validSig, secret: 'wrong' })).toBe(false)
    expect(await verifyGitHubWebhookSignature({ payload: body, signatureHeader: 'sha1=deadbeef', secret })).toBe(false)
    expect(await verifyGitHubWebhookSignature({ payload: body, signatureHeader: null, secret })).toBe(false)
    expect(await verifyGitHubWebhookSignature({ payload: body, signatureHeader: validSig, secret: '' })).toBe(false)
  })

  it('clamps cross-repo fork PRs to untrusted and post_review/comment outputs only', () => {
    const fork = evaluatePrForkTrust({
      baseRepoFullName: 'harlan-zw/pulld',
      headRepoFullName: 'external/pulld',
      requestedOutputs: ['post_review', 'comment', 'propose_patch', 'enable_auto_merge'],
    })
    expect(fork).toEqual({
      isFork: true,
      trustTier: 'untrusted',
      allowedOutputs: ['post_review', 'comment'],
    })

    const deletedForkHead = evaluatePrForkTrust({
      baseRepoFullName: 'harlan-zw/pulld',
      headRepoFullName: null,
      requestedOutputs: ['propose_patch'],
    })
    expect(deletedForkHead).toEqual({
      isFork: true,
      trustTier: 'untrusted',
      allowedOutputs: ['post_review', 'comment'],
    })

    const sameRepo = evaluatePrForkTrust({
      baseRepoFullName: 'harlan-zw/pulld',
      headRepoFullName: 'Harlan-ZW/pulld',
      requestedOutputs: ['post_review', 'comment', 'enable_auto_merge'],
    })
    expect(sameRepo).toEqual({
      isFork: false,
      trustTier: 'trusted',
      allowedOutputs: ['post_review', 'comment', 'enable_auto_merge'],
    })
  })

  it('classifies pull_request events, clamps forks, detects revert merges, and ignores drafts and bot loops', () => {
    const forkOpened = classifyWebhookEvent({
      eventName: 'pull_request',
      payload: {
        action: 'opened',
        repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
        sender: { login: 'contributor', type: 'User' },
        pull_request: {
          number: 77,
          draft: false,
          head: { sha: HEAD_SHA, repo: { full_name: 'contributor/pulld' } },
          base: { ref: 'main', sha: BASE_SHA, repo: { full_name: 'harlan-zw/pulld' } },
        },
      },
    })
    expect(forkOpened).toMatchObject({
      _tag: 'ReviewPr',
      prNumber: 77,
      isFork: true,
      trustTier: 'untrusted',
      allowedOutputs: ['post_review', 'comment'],
      fullReview: true,
    })

    const draft = classifyWebhookEvent({
      eventName: 'pull_request',
      payload: {
        action: 'opened',
        repository: { full_name: 'harlan-zw/pulld' },
        sender: { login: 'harlan-zw', type: 'User' },
        pull_request: {
          number: 78,
          draft: true,
          head: { sha: HEAD_SHA, repo: { full_name: 'harlan-zw/pulld' } },
          base: { ref: 'main', repo: { full_name: 'harlan-zw/pulld' } },
        },
      },
    })
    expect(draft._tag).toBe('Ignore')

    const botPr = classifyWebhookEvent({
      eventName: 'pull_request',
      payload: {
        action: 'synchronize',
        repository: { full_name: 'harlan-zw/pulld' },
        sender: { login: 'pulld[bot]', type: 'Bot' },
        pull_request: {
          number: 79,
          draft: false,
          head: { sha: HEAD_SHA, repo: { full_name: 'harlan-zw/pulld' } },
          base: { ref: 'main', repo: { full_name: 'harlan-zw/pulld' } },
        },
      },
    })
    expect(botPr._tag).toBe('Ignore')

    const revertMerge = classifyWebhookEvent({
      eventName: 'pull_request',
      payload: {
        action: 'closed',
        repository: { full_name: 'harlan-zw/pulld' },
        sender: { login: 'harlan-zw', type: 'User' },
        pull_request: {
          number: 90,
          merged: true,
          merged_at: '2026-12-13T12:00:00Z',
          title: 'Revert "feat: add cache" (#88)',
          body: 'Reverts #88',
          head: { sha: HEAD_SHA },
        },
      },
    })
    expect(revertMerge).toMatchObject({
      _tag: 'MergedPr',
      prNumber: 90,
      isRevert: true,
      revertTarget: { targetPrNumber: 88 },
    })
  })

  it('routes issue_comment commands and interactive checkboxes across Plane 1 and Plane 2 while filtering bot markers', () => {
    const reviewCmd = classifyWebhookEvent({
      eventName: 'issue_comment',
      payload: {
        action: 'created',
        repository: { full_name: 'harlan-zw/pulld' },
        sender: { login: 'harlan-zw', type: 'User' },
        issue: { number: 12, pull_request: {} },
        comment: { id: 501, body: '@pulld review', author_association: 'OWNER' },
      },
    })
    expect(reviewCmd).toMatchObject({
      _tag: 'CommentCommand',
      plane: 'plane1',
      command: { _tag: 'Review', full: false },
    })

    const repairCmd = classifyWebhookEvent({
      eventName: 'issue_comment',
      payload: {
        action: 'created',
        repository: { full_name: 'harlan-zw/pulld' },
        sender: { login: 'harlan-zw', type: 'User' },
        issue: { number: 12, pull_request: {} },
        comment: { id: 502, body: '@pulld repair fp_abc123', author_association: 'OWNER' },
      },
    })
    expect(repairCmd).toMatchObject({
      _tag: 'CommentCommand',
      plane: 'plane2',
      command: { _tag: 'Repair', finding: 'fp_abc123' },
    })

    const botEcho = classifyWebhookEvent({
      eventName: 'issue_comment',
      payload: {
        action: 'created',
        repository: { full_name: 'harlan-zw/pulld' },
        sender: { login: 'harlan-zw', type: 'User' },
        issue: { number: 12, pull_request: {} },
        comment: { id: 503, body: '<!-- pulld:overview:pr-12 -->\n@pulld review' },
      },
    })
    expect(botEcho._tag).toBe('Ignore')

    const fixCheckbox = classifyWebhookEvent({
      eventName: 'issue_comment',
      payload: {
        action: 'edited',
        repository: { full_name: 'harlan-zw/pulld' },
        sender: { login: 'harlan-zw', type: 'User' },
        issue: { number: 12, pull_request: {} },
        changes: {
          body: { from: '- [ ] Fix this finding <!-- pulld:action:fix:fp_99 -->' },
        },
        comment: {
          id: 504,
          body: '- [x] Fix this finding <!-- pulld:action:fix:fp_99 -->',
        },
      },
    })
    expect(fixCheckbox).toMatchObject({
      _tag: 'InteractiveControl',
      plane: 'plane2',
      actions: [{ kind: 'fix', fingerprint: 'fp_99' }],
    })
  })

  it('classifies review comments, issues, check_run.rerequested, and check_suite.completed events', () => {
    const reviewReply = classifyWebhookEvent({
      eventName: 'pull_request_review_comment',
      payload: {
        action: 'created',
        repository: { full_name: 'harlan-zw/pulld' },
        sender: { login: 'harlan-zw', type: 'User' },
        pull_request: { number: 33, head: { sha: HEAD_SHA } },
        comment: {
          id: 901,
          in_reply_to_id: 900,
          body: 'Why did you flag this?',
          author_association: 'OWNER',
          path: 'src/app.ts',
          line: 14,
        },
      },
    })
    expect(reviewReply).toMatchObject({
      _tag: 'ReviewCommentReply',
      prNumber: 33,
      commentId: 901,
      inReplyToId: 900,
    })

    const issueOpened = classifyWebhookEvent({
      eventName: 'issues',
      payload: {
        action: 'opened',
        repository: { full_name: 'harlan-zw/pulld' },
        sender: { login: 'alice', type: 'User' },
        issue: { number: 44, title: 'Bug report', body: 'Details', user: { type: 'User' } },
      },
    })
    expect(issueOpened).toMatchObject({
      _tag: 'TriageIssue',
      issueNumber: 44,
      plane: 'plane1',
    })

    const issueImplement = classifyWebhookEvent({
      eventName: 'issues',
      payload: {
        action: 'labeled',
        repository: { full_name: 'harlan-zw/pulld' },
        sender: { login: 'harlan-zw', type: 'User' },
        label: { name: 'pulld:implement' },
        issue: { number: 44, title: 'Feature', body: 'Spec', user: { type: 'User' } },
      },
    })
    expect(issueImplement).toMatchObject({
      _tag: 'TriageIssue',
      issueNumber: 44,
      plane: 'plane2',
    })

    const checkRerequest = classifyWebhookEvent({
      eventName: 'check_run',
      payload: {
        action: 'rerequested',
        repository: { full_name: 'harlan-zw/pulld', default_branch: 'main' },
        sender: { login: 'harlan-zw', type: 'User' },
        check_run: {
          name: 'pulld / review',
          head_sha: HEAD_SHA,
          pull_requests: [{ number: 55, base: { ref: 'main' }, head: { repo: { url: 'https://api.github.com/repos/harlan-zw/pulld' } } }],
        },
      },
    })
    expect(checkRerequest).toMatchObject({
      _tag: 'ReviewPr',
      prNumber: 55,
      fullReview: true,
    })

    const suiteCompleted = classifyWebhookEvent({
      eventName: 'check_suite',
      payload: {
        action: 'completed',
        repository: { full_name: 'harlan-zw/pulld' },
        sender: { login: 'github-actions[bot]', type: 'Bot' },
        check_suite: {
          id: 777,
          head_sha: HEAD_SHA,
          conclusion: 'success',
          pull_requests: [{ number: 55 }],
        },
      },
    })
    expect(suiteCompleted).toMatchObject({
      _tag: 'CheckSuiteCompleted',
      headSha: HEAD_SHA,
      conclusion: 'success',
      prNumbers: [55],
    })
  })

  it('loads trusted default-branch rules in one GraphQL call and skips binary or oversized files', async () => {
    let requestCount = 0
    let seenVariables: Record<string, unknown> = {}
    const res = await fetchTrustedDefaultBranchRules({
      owner: 'harlan-zw',
      name: 'pulld',
      token: 'ghs_test_token',
      fetch: async (_url, init) => {
        requestCount++
        const body = JSON.parse(String(init?.body ?? '{}')) as { variables: Record<string, unknown> }
        seenVariables = body.variables
        return new Response(JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: {
                name: 'main',
                target: { oid: BASE_SHA },
              },
              f0: { text: '# Agents rules', byteSize: 14, isBinary: false },
              f1: { text: '# Claude rules', byteSize: 14, isBinary: false },
              f2: null,
              f3: { text: '# Glossary', byteSize: 10, isBinary: false },
              f4: { text: 'binary-bytes', byteSize: 12, isBinary: true },
              f5: { text: 'x'.repeat(70_000), byteSize: 70_000, isBinary: false },
              f6: null,
              f7: { text: 'preset: balanced\n', byteSize: 17, isBinary: false },
            },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })

    expect(requestCount).toBe(1)
    expect(seenVariables.e0).toBe(`HEAD:${TRUSTED_RULE_FILES[0]}`)
    expect(seenVariables.e7).toBe(`HEAD:${TRUSTED_RULE_FILES[7]}`)
    expect(res._tag).toBe('Ok')
    if (res._tag === 'Ok') {
      expect(res.value.defaultBranch).toBe('main')
      expect(res.value.commitSha).toBe(BASE_SHA)
      expect(res.value.files).toEqual({
        'AGENTS.md': '# Agents rules',
        'CLAUDE.md': '# Claude rules',
        'GLOSSARY.md': '# Glossary',
        '.pulld.yaml': 'preset: balanced\n',
      })
    }

    const badRef = await fetchTrustedDefaultBranchRules({
      owner: 'harlan-zw',
      name: 'pulld',
      token: 'ghs_test_token',
      ref: '../bad',
    })
    expect(badRef._tag).toBe('Err')
  })

  it('auto-trips outcome circuit breaker to pause_auto_merge when a revert PR merges', () => {
    const first = applyMergedPrOutcome([], {
      repo: 'harlan-zw/pulld',
      prNumber: 101,
      title: 'feat: speed up parser',
      headSha: HEAD_SHA,
      mergedAt: '2026-12-13T10:00:00Z',
      autoMerged: true,
    })
    expect(first.status._tag).toBe('Ok')
    expect(first.status.recommendedAction).toBe('keep')

    const reverted = applyMergedPrOutcome(first.records, {
      repo: 'harlan-zw/pulld',
      prNumber: 102,
      title: 'Revert "feat: speed up parser"',
      body: 'Reverts #101',
      headSha: BASE_SHA,
      mergedAt: '2026-12-13T10:30:00Z',
    })
    expect(reverted.isRevert).toBe(true)
    expect(reverted.revertedPrNumber).toBe(101)
    expect(reverted.trippedOnRevert).toBe(true)
    expect(reverted.status._tag).toBe('Tripped')
    expect(reverted.status.recommendedAction).toBe('pause_auto_merge')
    expect(reverted.records.find(r => r.prNumber === 101)?.outcome).toBe('reverted')
  })

  it('evaluates full head required CI contexts fail-closed across check runs and commit statuses', () => {
    // Missing or pending required check blocks passed even when another check succeeded
    const pendingRequired = evaluateHeadCiStatus({
      requiredContexts: { _tag: 'Known', contexts: ['ci', 'lint'] },
      checkRuns: [
        { name: 'ci', status: 'completed', conclusion: 'success' },
        { name: 'lint', status: 'in_progress', conclusion: null },
      ],
      commitStatuses: [],
      readComplete: true,
    })
    expect(pendingRequired.status).toBe('pending')

    // Failing required commit status returns failed
    const failedRequired = evaluateHeadCiStatus({
      requiredContexts: { _tag: 'Known', contexts: ['ci', 'security/scan'] },
      checkRuns: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
      commitStatuses: [{ context: 'security/scan', state: 'failure' }],
      readComplete: true,
    })
    expect(failedRequired.status).toBe('failed')

    // Incomplete API read fails closed (pending, never passed)
    const incomplete = evaluateHeadCiStatus({
      requiredContexts: { _tag: 'Known', contexts: ['ci'] },
      checkRuns: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
      commitStatuses: [],
      readComplete: false,
    })
    expect(incomplete.status).toBe('pending')

    // Unknown required contexts fails closed (pending, never passed)
    const unknownRequired = evaluateHeadCiStatus({
      requiredContexts: { _tag: 'Unknown', reason: '403' },
      checkRuns: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
      commitStatuses: [],
      readComplete: true,
    })
    expect(unknownRequired.status).toBe('pending')

    // All required checks passing (with non-required Pulld self-check ignored) returns passed
    const passed = evaluateHeadCiStatus({
      requiredContexts: { _tag: 'Known', contexts: ['ci'] },
      checkRuns: [
        { name: 'ci', status: 'completed', conclusion: 'success' },
        { name: 'Pulld / Review', status: 'in_progress', conclusion: null },
      ],
      commitStatuses: [],
      readComplete: true,
    })
    expect(passed.status).toBe('passed')

    // Explicitly required Pulld context MUST NOT be filtered out by excludePulld
    const requiredPulldPending = evaluateHeadCiStatus({
      requiredContexts: { _tag: 'Known', contexts: ['ci', 'Pulld / Review'] },
      checkRuns: [
        { name: 'ci', status: 'completed', conclusion: 'success' },
        { name: 'Pulld / Review', status: 'in_progress', conclusion: null },
      ],
      commitStatuses: [],
      readComplete: true,
    })
    expect(requiredPulldPending.status).toBe('pending')

    const requiredPulldFailed = evaluateHeadCiStatus({
      requiredContexts: { _tag: 'Known', contexts: ['ci', 'Pulld / Review'] },
      checkRuns: [
        { name: 'ci', status: 'completed', conclusion: 'success' },
        { name: 'Pulld / Review', status: 'completed', conclusion: 'failure' },
      ],
      commitStatuses: [],
      readComplete: true,
    })
    expect(requiredPulldFailed.status).toBe('failed')

    const requiredPulldPassed = evaluateHeadCiStatus({
      requiredContexts: { _tag: 'Known', contexts: ['ci', 'Pulld / Review'] },
      checkRuns: [
        { name: 'ci', status: 'completed', conclusion: 'success' },
        { name: 'Pulld / Review', status: 'completed', conclusion: 'success' },
      ],
      commitStatuses: [],
      readComplete: true,
    })
    expect(requiredPulldPassed.status).toBe('passed')
  })
})
