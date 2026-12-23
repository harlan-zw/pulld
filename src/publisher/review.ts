import type { StoredProblem } from '../core/result.ts'
import type { ReviewFindingProposal, SafeOutputProposal } from '../protocol.ts'
import type { Result, TaskFailure } from '../types.ts'
import type { PublishedOutput, PublisherContext } from './types.ts'
import { readProblemMarker } from '../core/result.ts'
import { isUncheckedBlocker, settleProblems } from '../core/settle.ts'
import { classifyFindingScope, parseAddedDiffLines } from '../finding-scope.ts'
import { githubId, githubObject } from '../github-auth.ts'
import { checkCommitRangeBinaryStatus, everyGitHubPullRequestFileHasTextPatch, hasAmbiguousZeroLinePullRequestFile, hasGitHubPullRequestBinaryFile, mapGitHubPullRequestFiles } from '../github.ts'
import { isPartialReview } from '../partial-review.ts'
import { evaluateMergeRiskFloor, isLockfilePath } from '../presets/merge-risk.ts'
import { isBlockingFinding, resolvePullRequestValue } from '../presets/scoring.ts'
import { isProtectedPath } from '../profile.ts'
import {
  canonicalReview,
  extractFindingFingerprints,
  extractRepairLineage,
  findingFingerprint,
  formatFindingMarker,
  formatOverviewMarker,
  hasRepairLineage,
  isFixedThread,
  isListedFollowUpFinding,
  normalizeBranchRefName,
  readFinishedReview,
  renderInlineFindingComment,
  renderLegacyReviewComment,
  renderResolvedThreadBody,
} from '../review-format.ts'
import { extractClosingIssueRefs, neutralizeGitHubMarkdown, neutralizeGitHubTitle, redactSecrets } from '../scrubber.ts'
import { err, ok } from '../types.ts'
import { isAuthorizedExistingPatchPr } from './patch.ts'
import {
  decorateBody,
  isReviewAuthor,
  isTrustedBotAuthor,
  MAX_STATE_ISSUE_PAGES,
  normalizeBaseBranch,
} from './types.ts'

/** Out of sight in a thread that we closed. Without it, an open thread can also mean that GitHub refused to close it. */
const THREAD_CLOSED_MARKER = '<!-- pulld:thread-closed -->'
const AI_DISCLOSURE_LINE_REGEX = /^\s*>\s*🤖\s*AI disclosure:/i

const PR_REVIEW_THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          id
          isResolved
          comments(first: 1) {
            nodes {
              databaseId
              body
              path
              line
              author {
                __typename
                login
              }
            }
          }
        }
      }
    }
  }
}`

const RESOLVE_REVIEW_THREAD_MUTATION = `mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread {
      id
      isResolved
    }
  }
}`

const ENABLE_AUTO_MERGE_MUTATION = `mutation($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod!) {
  enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $mergeMethod }) {
    pullRequest {
      id
      baseRefName
      baseRefOid
      headRefOid
      autoMergeRequest {
        enabledAt
        mergeMethod
      }
    }
  }
}`

const ENABLE_AUTO_MERGE_WITH_HEAD_MUTATION = `mutation($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod!, $expectedHeadOid: GitObjectID!) {
  enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $mergeMethod, expectedHeadOid: $expectedHeadOid }) {
    pullRequest {
      id
      baseRefName
      baseRefOid
      headRefOid
      autoMergeRequest {
        enabledAt
        mergeMethod
      }
    }
  }
}`

const DISABLE_AUTO_MERGE_MUTATION = `mutation($pullRequestId: ID!) {
  disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) {
    pullRequest {
      id
      autoMergeRequest {
        enabledAt
      }
    }
  }
}`

/**
 * Deterministically deduplicates multiple `> 🤖 AI disclosure:` lines outside fenced code blocks,
 * preserving only the first existing disclosure line.
 */
function deduplicateAiDisclosureLines(body: string): string {
  const normalized = body.replaceAll('\r\n', '\n')
  const lines = normalized.split('\n')
  const kept: string[] = []
  let inFence = false
  let seenDisclosure = false

  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence
      kept.push(line)
      continue
    }
    if (!inFence && AI_DISCLOSURE_LINE_REGEX.test(line)) {
      if (seenDisclosure) {
        // Collapse an extra blank line left immediately before the dropped duplicate disclosure.
        if (kept.length > 0 && kept[kept.length - 1]!.trim() === '')
          kept.pop()
        continue
      }
      seenDisclosure = true
    }
    kept.push(line)
  }

  return kept.join('\n')
}

function normalizeGraphqlAuthorLogin(author: Record<string, unknown> | null): string | undefined {
  if (!author || typeof author.login !== 'string')
    return undefined
  const trimmed = author.login.trim()
  if (!trimmed)
    return undefined
  const typename = typeof author.__typename === 'string' ? author.__typename.trim() : ''
  if (typename === 'Bot' && !trimmed.toLowerCase().endsWith('[bot]'))
    return `${trimmed}[bot]`
  return trimmed
}

/** The problem that one of our threads is about. Older threads carry only its fingerprint. */
function readThreadProblem(comment: Record<string, unknown>): StoredProblem | undefined {
  const body = String(comment.body)
  const id = extractFindingFingerprints(body)[0]
  if (!id)
    return
  return {
    ...(readProblemMarker(body) ?? { severity: 'high', confidence: 100, summary: '', state: isFixedThread(body) ? 'fixed' : 'open' }),
    id,
    ...(typeof comment.path === 'string' ? { path: normalizeInlinePath(comment.path) } : {}),
    ...(typeof comment.line === 'number' ? { line: comment.line } : {}),
  }
}

function normalizeInlinePath(rawPath: string): string {
  let normalized = rawPath.trim().replaceAll('\\', '/')
  while (normalized.startsWith('./'))
    normalized = normalized.slice(2)
  while (normalized.startsWith('/'))
    normalized = normalized.slice(1)
  return normalized
}

export async function publishPostReview(
  ctx: PublisherContext,
  proposal: Extract<SafeOutputProposal, { type: 'post_review' }>,
  signal?: AbortSignal,
): Promise<Result<PublishedOutput, TaskFailure>> {
  const { options, repoPath, github, githubGraphql } = ctx
  const trustOptions = await ctx.resolveTrustOptions(signal)
  const overviewMarker = formatOverviewMarker(proposal.prNumber)
  const baseBranch = options.baseRef ? normalizeBaseBranch(options.baseRef) : undefined

  const addedLines = options.diffText ? parseAddedDiffLines(options.diffText) : undefined
  const safeLegacyComments = proposal.comments.map(comment => ({
    ...comment,
    body: neutralizeGitHubMarkdown(comment.body, { mode: 'comment' }),
  }))
  const neutralizedFindings = proposal.findings?.map(finding => ({
    ...finding,
    summary: neutralizeGitHubMarkdown(finding.summary, { mode: 'pr-body' }),
    // When `fix` is present, `proof` is rendered only inside multi-line inline review comments
    // where comment mode preserves copyable code blocks; without `fix`, `proof` is flattened in overview.
    proof: neutralizeGitHubMarkdown(finding.proof, { mode: finding.fix ? 'comment' : 'pr-body' }),
    ...(finding.fix !== undefined ? { fix: neutralizeGitHubMarkdown(finding.fix, { mode: 'pr-body' }) } : {}),
  }))
  const scopedFindings = neutralizedFindings !== undefined
    ? (addedLines
        ? neutralizedFindings.map(finding => ({
            ...finding,
            scope: classifyFindingScope(finding, addedLines),
          }))
        : neutralizedFindings)
    : undefined
  const dismissed = options.dismissedFingerprints
  const activeScopedFindings = scopedFindings !== undefined && dismissed && dismissed.size > 0
    ? scopedFindings.filter(finding => !dismissed.has(findingFingerprint(finding)))
    : scopedFindings

  // 1. Find existing bot-owned canonical PR overview comment (never overwrite a human comment).
  let existingOverview: Record<string, unknown> | undefined
  const overviewSearch = await github.paginate(
    'comment',
    `${repoPath}/issues/${proposal.prNumber}/comments?per_page=100`,
    {
      maxPages: MAX_STATE_ISSUE_PAGES,
      signal,
      onPage: (items) => {
        existingOverview = items
          .map(githubObject)
          .find(item =>
            item !== null
            && githubId(item.id)
            && typeof item.body === 'string'
            && item.body.trimStart().startsWith(overviewMarker)
            && isReviewAuthor(item, trustOptions),
          ) ?? undefined
        return existingOverview === undefined
      },
    },
  )
  if (overviewSearch._tag === 'Err')
    return overviewSearch

  let threadNodes: unknown[] | undefined
  /** Reads the threads once. An error never blocks the verdict, for example when the token may not read them. */
  const readThreads = async (): Promise<unknown[] | undefined> => {
    if (threadNodes)
      return threadNodes
    const threadsRes = await githubGraphql('review', PR_REVIEW_THREADS_QUERY, { owner: ctx.owner, name: ctx.name, number: proposal.prNumber }, signal)
    if (threadsRes._tag === 'Err')
      return
    const threads = githubObject(githubObject(githubObject(threadsRes.value?.repository)?.pullRequest)?.reviewThreads)
    threadNodes = Array.isArray(threads?.nodes) ? threads.nodes : []
    return threadNodes
  }
  /** One of our own threads that is open, and the problem in it. */
  const readOpenThread = (rawThread: unknown) => {
    const thread = githubObject(rawThread)
    if (!thread || thread.isResolved === true || typeof thread.id !== 'string' || thread.id.trim().length === 0)
      return
    const comments = githubObject(thread.comments)
    const comment = Array.isArray(comments?.nodes) ? githubObject(comments.nodes[0]) : null
    if (!comment || typeof comment.body !== 'string')
      return
    const author = normalizeGraphqlAuthorLogin(githubObject(comment.author))
    const problem = author && isReviewAuthor({ user: { login: author } }, trustOptions) ? readThreadProblem(comment) : undefined
    return problem ? { id: thread.id, comment: { id: comment.databaseId, body: comment.body }, problem } : undefined
  }

  const earlier = readFinishedReview(String(existingOverview?.body ?? ''))
  const before = (earlier?.problems ?? []).filter(problem => !dismissed?.has(problem.id))
  let lostBlockers = earlier?.lostBlockers ?? 0
  if (lostBlockers > 0) {
    // The comment could not hold them, but each one has its own thread.
    const found = (await readThreads() ?? []).flatMap(node => readOpenThread(node)?.problem ?? []).filter(problem => problem.state !== 'fixed' && !dismissed?.has(problem.id) && !before.some(known => known.id === problem.id))
    before.push(...found)
    lostBlockers = Math.max(0, lostBlockers - found.length)
  }
  // The mark can be dismissed like a finding, so look for it in everything that arrived.
  const partial = Boolean(options.partial) || isPartialReview(proposal.findings)
  const settle = (before: readonly StoredProblem[], raised: readonly ReviewFindingProposal[]) => settleProblems({
    before,
    raised,
    checks: proposal.priorChecks,
    partial,
    ...(options.unreadFiles ? { unread: options.unreadFiles } : {}),
    ...(options.headSha ? { headSha: options.headSha } : {}),
  })
  const settled = activeScopedFindings !== undefined ? settle(before, activeScopedFindings) : undefined
  // A review without a list of findings, from an old release, says nothing about earlier problems.
  const closedProblems = settled?.closed ?? settle(before, []).closed
  const uncheckedBlocker = lostBlockers > 0 || closedProblems.some(isUncheckedBlocker)

  const effectiveRepairLineage = options.repairLineage !== undefined
    ? options.repairLineage
    : (existingOverview && typeof existingOverview.body === 'string'
        ? extractRepairLineage(existingOverview.body)
        : undefined)

  const reviewedBaseBranch = options.baseRefIsLiteralBranch && options.baseRef?.trim()
    ? options.baseRef.trim()
    : baseBranch

  const structured = settled !== undefined
    ? canonicalReview({
        repository: options.repository,
        ...(options.reviewContext ? { reviewContext: options.reviewContext } : {}),
        ...(options.reviewedBaseSha ? { reviewedBaseSha: options.reviewedBaseSha } : {}),
        ...(options.headSha ? { headSha: options.headSha } : {}),
        ...(reviewedBaseBranch ? { baseRef: reviewedBaseBranch } : {}),
        prNumber: proposal.prNumber,
        findings: settled.open,
        closedProblems,
        ...(lostBlockers > 0 ? { lostBlockers } : {}),
        suggestUpdate: options.outdatedReviewer === true
          && settled.closed.some(problem => problem.state === 'not checked')
          && !before.some(problem => problem.state === 'not checked'),
        ...(proposal.worth !== undefined ? { worth: proposal.worth } : {}),
        ...(proposal.value !== undefined ? { value: proposal.value } : {}),
        ...(proposal.valueSignals !== undefined ? { valueSignals: proposal.valueSignals } : {}),
        ...(proposal.visionFit !== undefined ? { visionFit: proposal.visionFit } : {}),
        ...(proposal.scopeFit !== undefined ? { scopeFit: proposal.scopeFit } : {}),
        ...(options.riskFlag ? { riskFlag: options.riskFlag } : {}),
        ...(proposal.event === 'REQUEST_CHANGES' ? { changesRequested: true } : {}),
        ...(options.scoreBreakdown ? { scoreBreakdown: options.scoreBreakdown } : {}),
        ...(options.autoMergeEnabled === true ? { autoMergeEnabled: true } : {}),
        ...(proposal.body.trim() ? { summaryNote: neutralizeGitHubMarkdown(proposal.body.trim(), { mode: 'pr-body' }) } : {}),
        ...(options.backend ? { backend: options.backend } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.runUrl ? { runUrl: options.runUrl } : {}),
        ...(options.policyUrl ? { policyUrl: options.policyUrl } : {}),
        ...(options.identity?.disclosure ? { disclosure: options.identity.disclosure } : {}),
        ...(options.commands ? { commands: options.commands } : {}),
        ...(options.hideBranding === true ? { hideBranding: true } : {}),
        ...(options.customFooter ? { customFooter: options.customFooter } : {}),
        ...(options.reviewBrand ? { reviewBrand: options.reviewBrand } : {}),
        showControls: options.showControls ?? true,
        ...(dismissed ? { dismissedFingerprints: dismissed } : {}),
        ...(hasRepairLineage(effectiveRepairLineage) ? { repairLineage: effectiveRepairLineage } : {}),
        ...(options.observeShadow ? { observeShadow: options.observeShadow } : {}),
        ...(options.omitReviewedShaMarker === true ? { omitReviewedShaMarker: true } : {}),
        ...(options.partial ? { partial: options.partial } : {}),
        ...(options.notRead ? { notRead: options.notRead } : {}),
      })
    : undefined
  const overviewBody = structured?.body ?? renderLegacyReviewComment({
    repository: options.repository,
    ...(options.reviewContext ? { reviewContext: options.reviewContext } : {}),
    ...(options.reviewedBaseSha ? { reviewedBaseSha: options.reviewedBaseSha } : {}),
    ...(options.headSha ? { headSha: options.headSha } : {}),
    ...(reviewedBaseBranch ? { baseRef: reviewedBaseBranch } : {}),
    prNumber: proposal.prNumber,
    closedProblems,
    ...(lostBlockers > 0 ? { lostBlockers } : {}),
    event: proposal.event,
    body: neutralizeGitHubMarkdown(proposal.body, { mode: 'pr-body' }),
    comments: proposal.comments.map(comment => ({
      ...comment,
      body: neutralizeGitHubMarkdown(comment.body, { mode: 'pr-body' }),
    })),
    ...(options.backend ? { backend: options.backend } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.riskFlag ? { riskFlag: options.riskFlag } : {}),
    ...(options.omitReviewedShaMarker === true ? { omitReviewedShaMarker: true } : {}),
    ...(options.partial ? { partial: options.partial } : {}),
    ...(options.notRead ? { notRead: options.notRead } : {}),
    ...(options.runUrl ? { runUrl: options.runUrl } : {}),
    ...(options.policyUrl ? { policyUrl: options.policyUrl } : {}),
    ...(options.identity?.disclosure ? { disclosure: options.identity.disclosure } : {}),
    ...(options.commands ? { commands: options.commands } : {}),
    ...(options.hideBranding === true ? { hideBranding: true } : {}),
    ...(options.customFooter ? { customFooter: options.customFooter } : {}),
    ...(options.reviewBrand ? { reviewBrand: options.reviewBrand } : {}),
    ...(hasRepairLineage(effectiveRepairLineage) ? { repairLineage: effectiveRepairLineage } : {}),
  })

  let overviewId = 0
  let overviewUrl: string | undefined
  let overviewUpdated = false
  if (existingOverview && githubId(existingOverview.id)) {
    const updated = await github.request('comment', `${repoPath}/issues/comments/${existingOverview.id}`, {
      method: 'PATCH',
      body: { body: overviewBody },
      signal,
    })
    if (updated._tag === 'Err')
      return updated
    const obj = githubObject(updated.value.data)
    overviewId = existingOverview.id
    overviewUrl = typeof obj?.html_url === 'string'
      ? obj.html_url
      : typeof existingOverview.html_url === 'string'
        ? existingOverview.html_url
        : undefined
    overviewUpdated = true
  }
  else {
    const created = await github.request('comment', `${repoPath}/issues/${proposal.prNumber}/comments`, {
      method: 'POST',
      body: { body: overviewBody },
      signal,
    })
    if (created._tag === 'Err')
      return created
    const obj = githubObject(created.value.data)
    overviewId = githubId(obj?.id) ? obj.id : 0
    overviewUrl = typeof obj?.html_url === 'string' ? obj.html_url : undefined
  }

  // 2. Post deduplicated inline finding threads with an empty review body (zero duplicate timeline boxes).
  interface CandidateInlineComment {
    fingerprint: string
    path: string
    line: number
    side?: 'LEFT' | 'RIGHT'
    body: string
  }
  const candidates: CandidateInlineComment[] = []
  const seenBatchFingerprints = new Set<string>()
  const isInDiffForInline = (path: string, line: number, side?: 'LEFT' | 'RIGHT'): boolean => {
    if (addedLines === undefined || side === 'LEFT')
      return true
    const fileLines = addedLines.get(normalizeInlinePath(path))
    return fileLines !== undefined && fileLines.has(line)
  }
  if (settled !== undefined && activeScopedFindings !== undefined) {
    // The rest of the open list comes from earlier reviews, and those have a thread already.
    for (const finding of settled.open.slice(0, activeScopedFindings.length)) {
      const shouldThread = isBlockingFinding(finding)
        || (options.inlineFollowUps === true && isListedFollowUpFinding(finding))
      if (!shouldThread)
        continue
      if (finding.path === undefined || finding.line === undefined)
        continue
      if (!isInDiffForInline(finding.path, finding.line, finding.side))
        continue
      const fp = finding.id
      if (seenBatchFingerprints.has(fp))
        continue
      seenBatchFingerprints.add(fp)
      const body = renderInlineFindingComment(finding, {
        ...(options.headSha ? { headSha: options.headSha } : {}),
        ...(options.identity?.disclosure ? { disclosure: options.identity.disclosure } : {}),
      })
      candidates.push({
        fingerprint: fp,
        path: finding.path,
        line: finding.line,
        ...(finding.side !== undefined ? { side: finding.side } : {}),
        body,
      })
    }
  }
  else {
    for (const comment of safeLegacyComments) {
      if (!isInDiffForInline(comment.path, comment.line, comment.side))
        continue
      const fp = findingFingerprint({ path: comment.path, summary: comment.body })
      if (seenBatchFingerprints.has(fp))
        continue
      seenBatchFingerprints.add(fp)
      const markerLine = formatFindingMarker(fp)
      const body = comment.body.includes(markerLine) ? comment.body : `${markerLine}\n${comment.body}`
      candidates.push({
        fingerprint: fp,
        path: comment.path,
        line: comment.line,
        ...(comment.side !== undefined ? { side: comment.side } : {}),
        body,
      })
    }
  }

  const resolvedRootCommentIds = new Set<number>()
  const reviewThreadNodes = candidates.length > 0 || (scopedFindings !== undefined && options.headSha) ? await readThreads() : undefined
  for (const rawThread of reviewThreadNodes ?? []) {
    const thread = githubObject(rawThread)
    const comments = githubObject(thread?.comments)
    const comment = Array.isArray(comments?.nodes) ? githubObject(comments.nodes[0]) : null
    if (thread?.isResolved === true && githubId(comment?.databaseId))
      resolvedRootCommentIds.add(comment.databaseId)
  }

  let reviewId: number | undefined
  if (candidates.length > 0) {
    const existingFingerprints = new Set<string>()
    const existingBotLocations: Array<{ path: string, line: number }> = []
    // The reviewer told these apart from what it found now, so a finding beside them is another problem.
    const answered = new Set(proposal.priorChecks?.map(check => check.id))
    const commentsPageRes = await github.paginate(
      'review',
      `${repoPath}/pulls/${proposal.prNumber}/comments?per_page=100`,
      {
        maxPages: MAX_STATE_ISSUE_PAGES,
        signal,
        onPage: (items) => {
          for (const rawItem of items) {
            const item = githubObject(rawItem)
            if (!item || typeof item.body !== 'string' || !isTrustedBotAuthor(item, trustOptions))
              continue
            if (item.in_reply_to_id != null)
              continue
            if (githubId(item.id) && resolvedRootCommentIds.has(item.id))
              continue
            if (isFixedThread(item.body))
              continue
            const fingerprints = extractFindingFingerprints(item.body).filter(fp => !dismissed?.has(fp))
            const [fingerprint] = fingerprints
            if (!fingerprint)
              continue
            for (const fp of fingerprints)
              existingFingerprints.add(fp)
            const activeLine = typeof item.line === 'number' && Number.isSafeInteger(item.line) && item.line > 0
              ? item.line
              : undefined
            if (typeof item.path === 'string' && item.path.trim().length > 0 && activeLine !== undefined && !answered.has(fingerprint))
              existingBotLocations.push({ path: normalizeInlinePath(item.path), line: activeLine })
          }
        },
      },
    )
    if (commentsPageRes._tag === 'Err')
      return commentsPageRes

    const toPost: Array<Omit<CandidateInlineComment, 'fingerprint'>> = []
    for (const { fingerprint, ...comment } of candidates) {
      if (existingFingerprints.has(fingerprint))
        continue
      const path = normalizeInlinePath(comment.path)
      // A nearby thread represents this finding even when the reviewer reworded it.
      if (!existingBotLocations.some(existing => existing.path === path && Math.abs(existing.line - comment.line) <= 5))
        toPost.push(comment)
    }

    if (toPost.length > 0) {
      const reviewRes = await github.request('review', `${repoPath}/pulls/${proposal.prNumber}/reviews`, {
        method: 'POST',
        body: {
          ...(options.headSha ? { commit_id: options.headSha } : {}),
          event: 'COMMENT',
          body: '',
          comments: toPost,
        },
        signal,
      })
      if (reviewRes._tag === 'Ok') {
        const obj = githubObject(reviewRes.value.data)
        if (githubId(obj?.id))
          reviewId = obj.id
      }
      else if (reviewRes.error.message.includes('HTTP 422')) {
        // One or more lines sit outside the diff hunk. Try posting valid comments one by one
        // and skip out-of-diff items cleanly: every finding is already listed in the canonical overview.
        if (toPost.length > 1) {
          for (const single of toPost) {
            const singleRes = await github.request('review', `${repoPath}/pulls/${proposal.prNumber}/reviews`, {
              method: 'POST',
              body: {
                ...(options.headSha ? { commit_id: options.headSha } : {}),
                event: 'COMMENT',
                body: '',
                comments: [single],
              },
              signal,
            })
            if (singleRes._tag === 'Ok') {
              const obj = githubObject(singleRes.value.data)
              if (reviewId === undefined && githubId(obj?.id))
                reviewId = obj.id
            }
            else if (!singleRes.error.message.includes('HTTP 422')) {
              return singleRes
            }
          }
        }
      }
      else {
        return reviewRes
      }
    }
  }

  // 3. Best-effort GraphQL auto-resolve of bot-owned inline threads that a check found fixed, or that a person dismissed.
  // A finding that nobody mentions again keeps its thread open.
  // GitHub's resolveReviewThread mutation requires contents:write in addition to pull_requests:write
  // for GitHub App installation tokens, so try contents_write first and fall back to review once
  // for review-only installations that lack contents:write.
  let resolvedThreads = 0
  // A partial review did not check every earlier finding, so silence proves nothing.
  if (!partial && activeScopedFindings !== undefined && options.headSha && reviewThreadNodes !== undefined) {
    let resolveAccess: 'contents_write' | 'review' = 'contents_write'
    for (const rawThread of reviewThreadNodes) {
      const thread = readOpenThread(rawThread)
      if (!thread)
        continue
      const { problem, comment } = thread
      const { closed } = settle(before.some(({ id }) => id === problem.id) ? before : [...before, problem], activeScopedFindings)
      const fixed = closed.find(({ id }) => id === problem.id)?.state === 'fixed'
      if (!fixed && !dismissed?.has(problem.id))
        continue
      // We closed this thread before, so a person opened it again. Their word counts.
      if (comment.body.includes(THREAD_CLOSED_MARKER))
        continue

      let resolved = await githubGraphql(
        resolveAccess,
        RESOLVE_REVIEW_THREAD_MUTATION,
        { threadId: thread.id },
        signal,
      )
      if (resolved._tag === 'Err' && resolveAccess === 'contents_write') {
        resolveAccess = 'review'
        resolved = await githubGraphql(
          resolveAccess,
          RESOLVE_REVIEW_THREAD_MUTATION,
          { threadId: thread.id },
          signal,
        )
      }
      if (resolved._tag === 'Ok')
        resolvedThreads++
      // Best-effort thread resolution errors (e.g. insufficient scope) must never fail review publication, and neither may this edit.
      const words = fixed && !isFixedThread(comment.body) ? renderResolvedThreadBody(comment.body, options.headSha, options.repository) : comment.body
      const body = resolved._tag === 'Ok' ? `${words}\n${THREAD_CLOSED_MARKER}` : words
      if (githubId(comment.id) && body !== comment.body)
        await github.request('review', `${repoPath}/pulls/comments/${comment.id}`, { method: 'PATCH', body: { body }, signal })
    }
  }

  // 4. Submit explicit APPROVE review only when allowApprove is enabled and zero blocking findings or hard rejections remain.
  const hasBlockingFindings = settled?.open.some(isBlockingFinding) === true
  const hasZeroSignals = proposal.value === undefined
    && proposal.valueSignals !== undefined
    && resolvePullRequestValue({ valueSignals: proposal.valueSignals }).rawValue === 0
  const hasHardReject = proposal.worth === 0
    || proposal.value === 0
    || hasZeroSignals
    || proposal.visionFit === 'Misaligned'
    || proposal.scopeFit === 'WrongPremise'
  if (options.allowApprove === true && !options.partial && !options.notRead && !uncheckedBlocker && proposal.event === 'APPROVE' && !hasBlockingFindings && !hasHardReject) {
    const approveRes = await github.request('review', `${repoPath}/pulls/${proposal.prNumber}/reviews`, {
      method: 'POST',
      body: {
        ...(options.headSha ? { commit_id: options.headSha } : {}),
        event: 'APPROVE',
        body: '',
      },
      signal,
    })
    if (approveRes._tag === 'Err')
      return approveRes
    const obj = githubObject(approveRes.value.data)
    if (githubId(obj?.id))
      reviewId = obj.id
  }

  return ok({
    type: 'post_review',
    id: overviewId,
    ...(structured ? { verdict: structured.verdict, blockingCount: structured.blockingCount } : {}),
    ...(uncheckedBlocker ? { uncheckedBlocker: true } : {}),
    ...(overviewUrl ? { url: overviewUrl } : {}),
    ...(reviewId !== undefined ? { reviewId } : {}),
    updated: overviewUpdated,
    ...(resolvedThreads > 0 ? { resolvedThreads } : {}),
  })
}

export async function publishReplyReviewComment(
  ctx: PublisherContext,
  proposal: Extract<SafeOutputProposal, { type: 'reply_review_comment' }>,
  signal?: AbortSignal,
): Promise<Result<PublishedOutput, TaskFailure>> {
  const safeBody = neutralizeGitHubMarkdown(proposal.body, { mode: 'comment' })
  const body = decorateBody(safeBody, [ctx.marker], ctx.options.identity?.disclosure)
  const created = await ctx.github.request(
    'review',
    `${ctx.repoPath}/pulls/${proposal.prNumber}/comments/${proposal.commentId}/replies`,
    {
      method: 'POST',
      body: { body },
      signal,
    },
  )
  if (created._tag === 'Err')
    return created
  const obj = githubObject(created.value.data)
  const id = githubId(obj?.id) ? obj.id : 0
  const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
  return ok({
    type: 'reply_review_comment',
    id,
    prNumber: proposal.prNumber,
    commentId: proposal.commentId,
    ...(url ? { url } : {}),
  })
}

export async function publishEnableAutoMerge(
  ctx: PublisherContext,
  proposal: Extract<SafeOutputProposal, { type: 'enable_auto_merge' }>,
  signal?: AbortSignal,
): Promise<Result<PublishedOutput, TaskFailure>> {
  const { options, repoPath, github, githubGraphql } = ctx
  const prRes = await github.request('review', `${repoPath}/pulls/${proposal.prNumber}`, { signal })
  if (prRes._tag === 'Err')
    return prRes
  const prObj = githubObject(prRes.value.data)
  if (!prObj) {
    return err({
      _tag: 'Permanent',
      message: `GitHub returned an invalid pull request payload for PR #${proposal.prNumber}.`,
    })
  }
  if (prObj.state !== 'open') {
    return err({
      _tag: 'Permanent',
      message: `Cannot enable auto-merge on PR #${proposal.prNumber}: pull request is not open.`,
    })
  }
  const nodeId = typeof prObj.node_id === 'string' ? prObj.node_id.trim() : ''
  if (!nodeId) {
    return err({
      _tag: 'Permanent',
      message: `GitHub did not return a node_id for PR #${proposal.prNumber}.`,
    })
  }
  const headObj = githubObject(prObj.head)
  const headRepoObj = githubObject(headObj?.repo)
  const headRepoFullName = typeof headRepoObj?.full_name === 'string' ? headRepoObj.full_name.trim() : ''
  if (headRepoFullName.toLowerCase() !== options.repository.toLowerCase()) {
    return err({
      _tag: 'Authorization',
      message: `Cannot enable auto-merge on PR #${proposal.prNumber}: fork pull requests are not eligible.`,
    })
  }
  const liveHeadSha = typeof headObj?.sha === 'string' ? headObj.sha.trim() : ''
  if (options.headSha && liveHeadSha && liveHeadSha.toLowerCase() !== options.headSha.toLowerCase()) {
    return err({
      _tag: 'Authorization',
      message: `Cannot enable auto-merge on PR #${proposal.prNumber}: head commit moved from ${options.headSha.slice(0, 7)} to ${liveHeadSha.slice(0, 7)} since review.`,
    })
  }
  const baseObj = githubObject(prObj.base)
  const expectedBaseRef = options.baseRef
    ? (options.baseRefIsLiteralBranch ? options.baseRef.trim() : normalizeBranchRefName(options.baseRef))
    : ''
  const liveBaseRef = typeof baseObj?.ref === 'string' ? baseObj.ref.trim() : ''
  const liveBaseSha = typeof baseObj?.sha === 'string' ? baseObj.sha.trim() : ''
  if (expectedBaseRef && liveBaseRef && liveBaseRef !== expectedBaseRef) {
    return err({
      _tag: 'Authorization',
      message: `Cannot enable auto-merge on PR #${proposal.prNumber}: base branch changed from "${expectedBaseRef}" to "${liveBaseRef}" since review; fresh review required.`,
    })
  }
  if (options.baseSha && liveBaseSha && liveBaseSha.toLowerCase() !== options.baseSha.toLowerCase()) {
    return err({
      _tag: 'Authorization',
      message: `Cannot enable auto-merge on PR #${proposal.prNumber}: base commit moved since review; fresh review required.`,
    })
  }

  const filesRes = await github.paginate(
    'review',
    `${repoPath}/pulls/${proposal.prNumber}/files?per_page=100`,
    {
      maxPages: MAX_STATE_ISSUE_PAGES,
      signal,
      requireArray: true,
    },
  )
  if (filesRes._tag === 'Err') {
    if (filesRes.error.message === 'GitHub returned an invalid paginated response.') {
      return err({
        _tag: 'Permanent',
        message: `GitHub returned an invalid file list for PR #${proposal.prNumber}.`,
      })
    }
    return filesRes
  }
  if (filesRes.value.truncated) {
    return err({
      _tag: 'Authorization',
      message: `Cannot enable auto-merge on PR #${proposal.prNumber}: pull request exceeds maximum inspectable file pages.`,
    })
  }

  const prFiles = mapGitHubPullRequestFiles(filesRes.value.items)
  const blockedPaths: string[] = []
  for (const file of prFiles) {
    for (const filePath of [file.path, file.previousFilename ?? undefined]) {
      if (filePath && isProtectedPath(filePath, options.protectedPaths) && !blockedPaths.includes(filePath))
        blockedPaths.push(filePath)
    }
  }
  if (blockedPaths.length > 0) {
    return err({
      _tag: 'Authorization',
      message: `Cannot enable auto-merge on PR #${proposal.prNumber}: touches protected path(s): ${blockedPaths.join(', ')}.`,
    })
  }

  if (options.mergeRiskPolicy) {
    const hasMergeConflicts = prObj.mergeable_state === 'dirty'
    let hasBinaryFiles = options.hasBinaryFiles === true
      || hasGitHubPullRequestBinaryFile(filesRes.value.items)
    let binaryStatusUnknownReason: string | undefined
    const wantsEnforceSoftFloor = options.classifierMode === 'enforce' && options.classifierSoftFloorApproved === true
    const hasAmbiguousZeroLineFiles = hasAmbiguousZeroLinePullRequestFile(filesRes.value.items)
    if (!hasBinaryFiles && (hasAmbiguousZeroLineFiles || (wantsEnforceSoftFloor && !everyGitHubPullRequestFileHasTextPatch(filesRes.value.items)))) {
      // GitHub omitted textual patch data for an ambiguous zero-line file or enforce-mode candidate: verify binary status from git, or fail closed.
      const verify = options.verifyBinaryStatus ?? checkCommitRangeBinaryStatus
      const gitBinaryStatus = await verify(
        options.workspaceDir,
        liveBaseSha || options.baseSha,
        liveHeadSha || options.headSha,
        options.runGit,
      )
      if (gitBinaryStatus === 'binary')
        hasBinaryFiles = true
      else if (gitBinaryStatus === 'unknown')
        binaryStatusUnknownReason = 'Binary file status could not be verified for the reviewed commits.'
    }
    const floor = evaluateMergeRiskFloor(prFiles, options.mergeRiskPolicy, {
      ...(options.protectedPaths ? { extraProtectedPaths: options.protectedPaths } : {}),
      ...(options.mergeRiskPolicy.ignorePaths ? { ignorePaths: options.mergeRiskPolicy.ignorePaths } : {}),
      ...(hasMergeConflicts ? { hasMergeConflicts: true } : {}),
      ...(hasBinaryFiles ? { hasBinaryFiles: true } : {}),
    })
    const maxFiles = options.mergeRiskPolicy.maximumChangedFiles
    const maxLines = options.mergeRiskPolicy.maximumChangedLines
    const exceedsHardSizeCap = (maxFiles > 0 && floor.prodFiles > maxFiles * 2)
      || (maxLines > 0 && floor.prodLines > maxLines * 2)
    const hasHardFloorReasons = (floor.hardFloorReasons?.length ?? 0) > 0
    const hardInvariantFailed = floor.hasProtectedPaths
      || floor.hasSensitivePaths
      || hasMergeConflicts
      || hasBinaryFiles
      || binaryStatusUnknownReason !== undefined
      || floor.risk._tag === 'Sensitive'
      || exceedsHardSizeCap
      || hasHardFloorReasons
    const hasTouchedLockfiles = prFiles.some(file => (
      isLockfilePath(file.path) || (file.previousFilename !== null && isLockfilePath(file.previousFilename))
    ))
    const allowEnforceSoftFloor = wantsEnforceSoftFloor
      && floor.risk._tag === 'Reviewable'
      && !hasTouchedLockfiles
      && floor.hasLockfiles !== true
      && floor.lockFiles === 0
      && !hardInvariantFailed
    if (hardInvariantFailed || (floor.risk._tag !== 'Contained' && !allowEnforceSoftFloor)) {
      const detail = binaryStatusUnknownReason
        ?? floor.hardFloorReasons?.[0]
        ?? floor.reasons[0]
        ?? (floor.risk._tag !== 'Contained' ? floor.risk.reason : 'Pull request is not contained.')
      return err({
        _tag: 'Authorization',
        message: `Cannot enable auto-merge on PR #${proposal.prNumber}: ${detail}`,
      })
    }
  }

  const mergeMethod = proposal.mergeMethod ?? 'SQUASH'
  const gqlRes = options.headSha
    ? await githubGraphql(
        'review',
        ENABLE_AUTO_MERGE_WITH_HEAD_MUTATION,
        { pullRequestId: nodeId, mergeMethod, expectedHeadOid: options.headSha },
        signal,
      )
    : await githubGraphql(
        'review',
        ENABLE_AUTO_MERGE_MUTATION,
        { pullRequestId: nodeId, mergeMethod },
        signal,
      )
  if (gqlRes._tag === 'Err')
    return gqlRes

  const gqlData = githubObject(gqlRes.value)
  const gqlPayload = githubObject(gqlData?.enablePullRequestAutoMerge)
  const gqlPr = githubObject(gqlPayload?.pullRequest)
  const returnedBaseRef = typeof gqlPr?.baseRefName === 'string' ? gqlPr.baseRefName.trim() : ''
  const returnedBaseSha = typeof gqlPr?.baseRefOid === 'string' ? gqlPr.baseRefOid.trim() : ''
  const returnedHeadSha = typeof gqlPr?.headRefOid === 'string' ? gqlPr.headRefOid.trim() : ''
  const baseRefDrifted = Boolean(expectedBaseRef && returnedBaseRef && returnedBaseRef !== expectedBaseRef)
  const baseShaDrifted = Boolean(options.baseSha && returnedBaseSha && returnedBaseSha.toLowerCase() !== options.baseSha.toLowerCase())
  const headShaDrifted = Boolean(options.headSha && returnedHeadSha && returnedHeadSha.toLowerCase() !== options.headSha.toLowerCase())
  if (baseRefDrifted || baseShaDrifted || headShaDrifted) {
    const rollbackSignal = AbortSignal.timeout(10_000)
    const disableRes = await githubGraphql('review', DISABLE_AUTO_MERGE_MUTATION, { pullRequestId: nodeId }, rollbackSignal)
    if (disableRes._tag === 'Err') {
      return err({
        _tag: 'Permanent',
        unsafeState: true,
        message: `UNSAFE STATE on PR #${proposal.prNumber}: pull request target branch or head commit changed concurrently and rollback to disable auto-merge failed (${disableRes.error.message}). Disable auto-merge manually immediately.`,
      })
    }
    const disableData = githubObject(disableRes.value)
    const disablePayload = githubObject(disableData?.disablePullRequestAutoMerge)
    const disabledPr = githubObject(disablePayload?.pullRequest)
    if (!disabledPr || (disabledPr.autoMergeRequest !== null && disabledPr.autoMergeRequest !== undefined)) {
      return err({
        _tag: 'Permanent',
        unsafeState: true,
        message: `UNSAFE STATE on PR #${proposal.prNumber}: pull request target branch or head commit changed concurrently and GitHub did not confirm auto-merge was disabled. Disable auto-merge manually immediately.`,
      })
    }
    return err({
      _tag: 'Authorization',
      message: `Cannot enable auto-merge on PR #${proposal.prNumber}: pull request target branch or head commit changed concurrently; auto-merge disabled.`,
    })
  }

  return ok({
    type: 'enable_auto_merge',
    prNumber: proposal.prNumber,
    mergeMethod,
    enabled: true,
  })
}

export async function publishUpdatePr(
  ctx: PublisherContext,
  proposal: Extract<SafeOutputProposal, { type: 'update_pr' }>,
  signal?: AbortSignal,
): Promise<Result<PublishedOutput, TaskFailure>> {
  const { options, repoPath, github } = ctx
  const allowedAuthors = (options.allowedPrConformanceAuthors ?? [])
    .map(author => author.trim().replace(/^@+/, '').toLowerCase())
    .filter(author => author.length > 0)
  const allowImplicitOwnedPatchPr = options.allowImplicitOwnedPatchPrConformance === true
  if (allowedAuthors.length === 0 && !allowImplicitOwnedPatchPr) {
    return err({
      _tag: 'Authorization',
      message: 'update_pr requires allowedPrConformanceAuthors to be configured for this job.',
    })
  }

  const prRes = await github.request('review', `${repoPath}/pulls/${proposal.prNumber}`, { signal })
  if (prRes._tag === 'Err')
    return prRes
  const prObj = githubObject(prRes.value.data)
  if (!prObj) {
    return err({
      _tag: 'Permanent',
      message: `GitHub returned an invalid pull request payload for PR #${proposal.prNumber}.`,
    })
  }
  if (prObj.state !== 'open') {
    return err({
      _tag: 'Permanent',
      message: `Cannot update PR #${proposal.prNumber}: pull request is not open.`,
    })
  }
  const headObj = githubObject(prObj.head)
  const headRepoObj = githubObject(headObj?.repo)
  const headRepoFullName = typeof headRepoObj?.full_name === 'string' ? headRepoObj.full_name.trim() : ''
  if (!headRepoFullName || headRepoFullName.toLowerCase() !== options.repository.toLowerCase()) {
    return err({
      _tag: 'Authorization',
      message: `Cannot update PR #${proposal.prNumber}: fork pull requests are not eligible.`,
    })
  }
  const userObj = githubObject(prObj.user)
  const rawAuthor = typeof userObj?.login === 'string' ? userObj.login.trim() : ''
  const prAuthorLogin = rawAuthor.replace(/^@+/, '').toLowerCase()
  const authorAllowedByList = prAuthorLogin.length > 0 && allowedAuthors.includes(prAuthorLogin)
  let authorAllowed = authorAllowedByList
  if (!authorAllowed && allowImplicitOwnedPatchPr && prAuthorLogin.endsWith('[bot]')) {
    const headRef = typeof headObj?.ref === 'string' ? headObj.ref.trim() : ''
    if (headRef.length > 0) {
      const trustOptions = await ctx.resolveTrustOptions(signal)
      authorAllowed = isAuthorizedExistingPatchPr(prObj, {
        repository: options.repository,
        branchName: headRef,
      }, trustOptions)
    }
  }
  if (!authorAllowed) {
    return err({
      _tag: 'Authorization',
      message: `Cannot update PR #${proposal.prNumber}: author "${rawAuthor || 'unknown'}" is not authorized for PR conformance updates.`,
    })
  }

  const currentTitle = typeof prObj.title === 'string' ? prObj.title : ''
  const currentBody = typeof prObj.body === 'string' ? prObj.body : ''
  const existingClosingRefs = extractClosingIssueRefs(currentBody, options.repository)
  const nextTitle = proposal.title !== undefined ? neutralizeGitHubTitle(proposal.title.trim()) : undefined
  let nextBody = proposal.body !== undefined
    ? neutralizeGitHubMarkdown(deduplicateAiDisclosureLines(proposal.body), {
        mode: 'pr-body',
        repository: options.repository,
        ...(existingClosingRefs.size > 0 ? { allowedClosingRefs: existingClosingRefs } : {}),
      })
    : undefined
  if (nextBody !== undefined) {
    const trustOptions = await ctx.resolveTrustOptions(signal)
    if (isTrustedBotAuthor(prObj, trustOptions)) {
      const scrubOpts = options.privateDetails ? { privateDetails: options.privateDetails } : {}
      const preservedOwnershipMarkers = currentBody
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line =>
          /^<!--\s*pulld:(?:patch(?::[^\s<>]+)?|idempotency:[^\s<>]+)\s*-->$/.test(line)
          && redactSecrets(line, scrubOpts) === line,
        )
      if (preservedOwnershipMarkers.length > 0)
        nextBody = decorateBody(nextBody, preservedOwnershipMarkers)
    }
  }

  const patchPayload: { title?: string, body?: string } = {}
  if (nextTitle !== undefined && nextTitle.length > 0 && nextTitle !== currentTitle)
    patchPayload.title = nextTitle
  if (nextBody !== undefined && nextBody !== currentBody)
    patchPayload.body = nextBody

  const prUrl = typeof prObj.html_url === 'string' ? prObj.html_url : undefined
  if (patchPayload.title === undefined && patchPayload.body === undefined) {
    return ok({
      type: 'update_pr',
      prNumber: proposal.prNumber,
      ...(prUrl ? { url: prUrl } : {}),
      updated: false,
    })
  }

  const updatedRes = await github.request('review', `${repoPath}/pulls/${proposal.prNumber}`, {
    method: 'PATCH',
    body: patchPayload,
    signal,
  })
  if (updatedRes._tag === 'Err')
    return updatedRes
  const updatedObj = githubObject(updatedRes.value.data)
  const finalUrl = typeof updatedObj?.html_url === 'string' ? updatedObj.html_url : prUrl
  return ok({
    type: 'update_pr',
    prNumber: proposal.prNumber,
    ...(finalUrl ? { url: finalUrl } : {}),
    updated: true,
  })
}
