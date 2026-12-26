import type {
  AdvisoryCheckRunInput,
  AdvisoryCommitStatusInput,
  AdvisoryRequiredCheckSpec,
  AdvisoryRequiredContextsRead,
  ClassifiedWebhookEvent,
} from '../../src/advisory/index.ts'
import type { ClosedFinding } from '../../src/core/closing.ts'
import type { Missing, PullRequestFacts, ReviewEnding, ReviewerFacts } from '../../src/core/ending.ts'
import type { ReviewResult, StoredProblem } from '../../src/core/result.ts'
import type { GitHubAccess, GitHubAppAuth } from '../../src/github-auth.ts'
import type { GitHubRestHelper } from '../../src/github.ts'
import type { ReviewBranding } from '../../src/license.ts'
import type { OutsideAuthors } from '../../src/outside-authors.ts'
import type { PullRequestFile } from '../../src/presets/merge-risk.ts'
import type { ReviewPolicy } from '../../src/presets/policy.ts'
import type { PullRequestAssessment } from '../../src/presets/scoring.ts'
import type { JobSpec, SafeOutputProposal, SafeOutputType } from '../../src/protocol.ts'
import type { PublishedOutput, PublisherContext, SafePublisherOptions, TrustedStateAuthorOptions } from '../../src/publisher/types.ts'
import type { PolicyFileReader } from '../../src/repo-policy.ts'
import type { JsonObject, Result, TaskFailure } from '../../src/types.ts'
import { stopOwnAutoMerge } from '../../src/action/plan-limit.ts'
import { openProblemMark } from '../../src/action/show-ending.ts'
import {
  evaluateHeadCiStatus,
  evaluatePrForkTrust,
  fetchTrustedDefaultBranchRules,
  TRUSTED_RULE_FILES,
} from '../../src/advisory/index.ts'
import { leaveOutOptional, reportChecks } from '../../src/core/checks.ts'
import { closedBlockers } from '../../src/core/closing.ts'
import { allowsAutoMerge, endReview } from '../../src/core/ending.ts'
import { replyQuestion } from '../../src/core/reply.ts'
import { blocksMerge } from '../../src/core/result.ts'
import { asksWithoutProblem, CLOSED_REMARKS_PROMPT, EARLIER_PROBLEMS_PROMPT, hasOpenBlocker, openProblems, priorFindingContext } from '../../src/core/settle.ts'
import { updateChecks, waitsForChecks } from '../../src/core/update-checks.ts'
import { createGitHubAppAuth, githubHttpFailure, githubId, githubObject, parseRepositoryName, readGitHubJson } from '../../src/github-auth.ts'
import { createGitHubRestHelper, packagePatchVersion } from '../../src/github.ts'
import { resolvePulldLicense, reviewBranding } from '../../src/license.ts'
import { allowsOutsideAuthor, canPush, isInsideAuthor } from '../../src/outside-authors.ts'
import { hasAnswer, PARTIAL_ANSWER_REASON, readUnreadParts, takePartialMark } from '../../src/partial-review.ts'
import { evaluateMergeRiskFloor } from '../../src/presets/merge-risk.ts'
import { BUILTIN_REVIEW_POLICIES } from '../../src/presets/policy.ts'
import { assessPullRequest, hasAdvisoryFindingRisk, isBlockingFinding, resolvePullRequestValue } from '../../src/presets/scoring.ts'
import { mergeFindingsPreferringStricter, shouldRunDedicatedSecurityPass } from '../../src/presets/security.ts'
import { containsNestedProposals } from '../../src/proposal-payload.ts'
import { clampAllowedOutputsForTrustTier, MAX_SNAPSHOT_BYTES, SNAPSHOT_TTL_MS } from '../../src/protocol.ts'
import { closedContext, leaveOutClosed, readClosed, readEarlierComment, readRenames, readReviewThreads, recallProblems } from '../../src/publisher/earlier.ts'
import { followOpenProblems } from '../../src/publisher/follow-check.ts'
import {
  publishComment,
  publishCreateIssue,
  publishSetLabels,
  publishTriageIssue,
  publishUpsertIssue,
} from '../../src/publisher/issue.ts'
import { answerBox, memoryContext, readMemories } from '../../src/publisher/memory.ts'
import { publishReplyReviewComment, readReplyThread } from '../../src/publisher/reply.ts'
import {
  publishEnableAutoMerge,
  publishPostReview,
  publishUpdatePr,
} from '../../src/publisher/review.ts'
import { formatIdempotencyMarker, isReviewAuthor } from '../../src/publisher/types.ts'
import { gitHubPolicyReader, loadEffectiveRepoPulldConfigFromReader, parseRepoPulldConfigYaml, PULLD_CONFIG_FILENAME } from '../../src/repo-policy.ts'
import { reviewContext } from '../../src/review-context.ts'
import { quoteAnswer } from '../../src/review-findings.ts'
import {
  describeUnprovenRead,
  extractReviewedBaseRef,
  extractReviewedBaseSha,
  extractReviewedSha,
  formatOverviewMarker,
  formatReviewFooter,
  readFinishedReview,
  readReviewResult,
} from '../../src/review-format.ts'
import { scrubProposal } from '../../src/scrubber.ts'
import { changesOnlyDocs, decideSkip, publishSkip } from '../../src/skip-review.ts'
import { err, ok } from '../../src/types.ts'

export interface WebhookEnvLike {
  PULLD_WEBHOOK_SECRET?: string
  PULLD_APP_ID?: string
  PULLD_APP_PRIVATE_KEY?: string
  PULLD_BOT_HANDLE?: string
  PULLD_GITHUB_API_URL?: string
  PULLD_CODELOAD_BASE_URL?: string
  PULLD_EXEC_WORKFLOW_FILE?: string
  PULLD_LICENSE_KEY?: string
  PULLD_LICENSE_PUBLIC_KEY?: string
}

export interface LazySnapshotRegistration {
  snapshotId: string
  jobId: string
  repo: string
  refSha: string
  installationId?: number
  expiresAt: number
}

export interface PreparedWebhookJob {
  spec: JobSpec
  allowedOutputs: SafeOutputType[]
  checkRunId?: number
  isFork: boolean
  baseSha?: string
  trustedPolicyYaml?: string
  nestedPolicies?: Record<string, string>
  changedFiles?: PullRequestFile[]
  compareComplete?: boolean
  policyCoverageComplete?: boolean
  lazySnapshot?: LazySnapshotRegistration
}

export interface WebhookJobRecord {
  jobId: string
  repo: string
  prNumber?: number
  issueNumber?: number
  headSha?: string
  baseRef?: string
  baseSha?: string
  /** The rule files that the prompt held. Undefined when the daemon does not say it. */
  ruleFiles?: string[]
  trustedPolicyYaml?: string
  nestedPolicies?: Record<string, string>
  changedFiles?: PullRequestFile[]
  /** The diff is so long that nobody can assume that the reviewer read all of it. */
  isLargeChange?: boolean
  compareComplete?: boolean
  policyCoverageComplete?: boolean
  securityPassCompleted?: boolean
  checkRunId?: number
  /** The comment of a person that this job answers. */
  replyTo?: SafePublisherOptions['replyTo']
  isFork: boolean
  allowedOutputs: SafeOutputType[]
}

const DEFAULT_API_URL = 'https://api.github.com'
const DEFAULT_CODELOAD_BASE_URL = 'https://codeload.github.com'
const DEFAULT_EXEC_WORKFLOW_FILE = 'pulld-exec.yml'
const MAX_CI_READ_PAGES = 5
const MAX_WEBHOOK_PR_DIFF_BYTES = 256 * 1024
const MAX_CHECK_TEXT_CHARS = 60_000
const MAINTAINER_PERMISSIONS = new Set(['write', 'maintain', 'admin'])

const PULLD_STATUS_LABELS = {
  'pulld:working': { color: '1d76db', description: 'Pulldemon is reviewing, repairing or waiting for checks.' },
  'pulld:ready': { color: '0e8a16', description: 'Pulldemon marked this revision ready and CI passed.' },
  'pulld:needs-review': { color: 'fb8c00', description: 'Check the review or CI before merging.' },
  'pulld:blocked': { color: 'd73a4a', description: 'A review finding or failed check blocks this change.' },
} as const

type PulldStatusLabel = keyof typeof PULLD_STATUS_LABELS

function isStatusLabel(name: string): name is PulldStatusLabel {
  return Object.hasOwn(PULLD_STATUS_LABELS, name)
}

function normalizePrivateKey(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.includes('\\n') && !trimmed.includes('\n'))
    return trimmed.replaceAll('\\n', '\n')
  return trimmed
}

export function resolveGitHubAppAuth(
  env: WebhookEnvLike,
  fetchFn: typeof globalThis.fetch = globalThis.fetch,
): GitHubAppAuth | null {
  const rawAppId = env.PULLD_APP_ID?.trim()
  const rawPrivateKey = env.PULLD_APP_PRIVATE_KEY?.trim()
  if (!rawAppId || !rawPrivateKey)
    return null
  const appId = Number(rawAppId)
  if (!Number.isSafeInteger(appId) || appId <= 0)
    return null
  const apiUrl = (env.PULLD_GITHUB_API_URL?.trim() || DEFAULT_API_URL).replace(/\/+$/, '')
  return createGitHubAppAuth({
    appId,
    privateKey: normalizePrivateKey(rawPrivateKey),
    fetch: fetchFn,
    apiUrl,
  })
}

/**
 * Zero-decompression byte-cap TransformStream for streaming `codeload.github.com` tarballs
 * directly through Cloudflare Workers without inflating memory or exceeding Free Plan CPU limits.
 */
export function createByteCapTransformStream(
  maxBytes = MAX_SNAPSHOT_BYTES,
): TransformStream<Uint8Array, Uint8Array> {
  let totalBytes = 0
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      totalBytes += chunk.byteLength
      if (totalBytes > maxBytes) {
        controller.error(new Error(`Snapshot exceeds ${maxBytes} byte limit.`))
        return
      }
      controller.enqueue(chunk)
    },
  })
}

/**
 * Lazily proxies a GitHub repository tarball from `codeload.github.com` with a streaming
 * byte cap (default 25 MiB) and zero gunzip work inside the Worker.
 */
export async function proxyCodeloadSnapshot(options: {
  repo: string
  refSha: string
  appAuth?: GitHubAppAuth
  token?: string
  codeloadBaseUrl?: string
  maxBytes?: number
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}): Promise<Response> {
  const parsedRepo = parseRepositoryName(options.repo)
  if (parsedRepo._tag === 'Err') {
    return new Response(JSON.stringify({ ok: false, error: { code: 'invalid_request_error', message: parsedRepo.error.message } }), {
      status: 400,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    })
  }

  let bearerToken = options.token?.trim()
  if (!bearerToken && options.appAuth) {
    const cred = await options.appAuth.token(options.repo, 'read', options.signal)
    if (cred._tag === 'Err') {
      return new Response(JSON.stringify({ ok: false, error: { code: 'authorization_error', message: cred.error.message } }), {
        status: 502,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })
    }
    bearerToken = cred.value.token
  }

  const maxBytes = options.maxBytes ?? MAX_SNAPSHOT_BYTES
  const fetchFn = options.fetch ?? globalThis.fetch
  const baseUrl = (options.codeloadBaseUrl?.trim() || DEFAULT_CODELOAD_BASE_URL).replace(/\/+$/, '')
  const upstreamUrl = `${baseUrl}/${encodeURIComponent(parsedRepo.value.owner)}/${encodeURIComponent(parsedRepo.value.name)}/tar.gz/${encodeURIComponent(options.refSha)}`

  let upstream: Response
  try {
    upstream = await fetchFn(upstreamUrl, {
      method: 'GET',
      headers: {
        ...(bearerToken ? { authorization: `token ${bearerToken}` } : {}),
        'user-agent': 'pulld-relay',
        'accept': 'application/gzip, application/octet-stream',
      },
      redirect: 'follow',
      ...(options.signal ? { signal: options.signal } : {}),
    })
  }
  catch (cause) {
    const detail = cause instanceof Error && cause.message ? cause.message : 'Upstream codeload fetch failed.'
    return new Response(JSON.stringify({ ok: false, error: { code: 'upstream_error', message: detail } }), {
      status: 502,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    })
  }

  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => {
      // Upstream already rejected with a non-2xx HTTP status.
    })
    return new Response(JSON.stringify({ ok: false, error: { code: 'upstream_error', message: `GitHub codeload returned HTTP ${upstream.status}.` } }), {
      status: upstream.status === 404 ? 404 : 502,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    })
  }

  const contentLengthHeader = upstream.headers.get('content-length')
  if (contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader)
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await upstream.body?.cancel().catch(() => {
        // Declared payload exceeds limit; discard upstream stream.
      })
      return new Response(JSON.stringify({ ok: false, error: { code: 'payload_too_large', message: `Snapshot exceeds ${maxBytes} byte limit.` } }), {
        status: 413,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })
    }
  }

  if (!upstream.body) {
    return new Response(new Uint8Array(0), {
      status: 200,
      headers: {
        'content-type': 'application/gzip',
        'cache-control': 'no-store',
        'x-pulld-strip-top-level-dir': '1',
      },
    })
  }

  const cappedStream = upstream.body.pipeThrough(createByteCapTransformStream(maxBytes))
  return new Response(cappedStream, {
    status: 200,
    headers: {
      'content-type': upstream.headers.get('content-type') || 'application/gzip',
      'cache-control': 'no-store',
      'x-pulld-strip-top-level-dir': '1',
    },
  })
}

async function createReviewCheckRun(options: {
  repo: string
  headSha: string
  appAuth: GitHubAppAuth
  apiUrl: string
  fetchFn: typeof globalThis.fetch
}): Promise<number | undefined> {
  const parsed = parseRepositoryName(options.repo)
  if (parsed._tag === 'Err')
    return undefined
  const github = createGitHubRestHelper({
    repository: options.repo,
    appAuth: options.appAuth,
    apiUrl: options.apiUrl,
    fetch: options.fetchFn,
  })
  const res = await github.request('check', `/repos/${encodeURIComponent(parsed.value.owner)}/${encodeURIComponent(parsed.value.name)}/check-runs`, {
    method: 'POST',
    body: {
      name: 'pulld / review',
      head_sha: options.headSha,
      status: 'in_progress',
      output: {
        title: '⚪ Reviewing',
        summary: 'Pulldemon is reviewing this pull request.',
      },
    },
  })
  if (res._tag === 'Err')
    return undefined
  const data = githubObject(res.value.data)
  return githubId(data?.id) ? data.id : undefined
}

export async function completeReviewCheckRun(options: {
  repo: string
  checkRunId: number
  conclusion: 'success' | 'failure' | 'neutral' | 'cancelled' | 'action_required'
  title: string
  summary: string
  /** Shown under the summary. Our hidden lines stay out of it. */
  text?: string
  /** The check is red only for a problem that a person can close on this pull request. */
  untilClosed?: boolean | undefined
  prNumber?: number | undefined
  appAuth: GitHubAppAuth
  apiUrl?: string
  fetchFn?: typeof globalThis.fetch
}): Promise<Result<void, TaskFailure>> {
  const parsed = parseRepositoryName(options.repo)
  if (parsed._tag === 'Err')
    return parsed
  const github = createGitHubRestHelper({
    repository: options.repo,
    appAuth: options.appAuth,
    apiUrl: (options.apiUrl?.trim() || DEFAULT_API_URL).replace(/\/+$/, ''),
    fetch: options.fetchFn ?? globalThis.fetch,
  })
  const res = await github.request(
    'check',
    `/repos/${encodeURIComponent(parsed.value.owner)}/${encodeURIComponent(parsed.value.name)}/check-runs/${options.checkRunId}`,
    {
      method: 'PATCH',
      body: {
        status: 'completed',
        conclusion: options.conclusion,
        ...(options.untilClosed && options.prNumber !== undefined ? { external_id: openProblemMark(options.prNumber) } : {}),
        output: {
          title: options.title,
          summary: options.summary,
          ...(options.text ? { text: options.text.replaceAll(/^<!--.*-->\n/gm, '').trim().slice(0, MAX_CHECK_TEXT_CHARS) } : {}),
        },
      },
    },
  )
  if (res._tag === 'Err')
    return res
  return ok(undefined)
}

function sanitizeIdFragment(raw: string): string {
  const cleaned = raw.replace(/[^\w-]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '')
  return cleaned.slice(0, 48) || crypto.randomUUID().replaceAll('-', '').slice(0, 16)
}

async function appTrust(appAuth: GitHubAppAuth, signal?: AbortSignal): Promise<TrustedStateAuthorOptions> {
  const identity = await appAuth.identity(signal)
  const slug = identity._tag === 'Ok' ? identity.value.slug.trim() : ''
  return { ...(slug ? { actorLogin: slug.toLowerCase().endsWith('[bot]') ? slug : `${slug}[bot]` } : {}), appId: appAuth.appId }
}

/** Asks GraphQL a question about reviews. */
function askWith(github: GitHubRestHelper) {
  return async (query: string, variables: Record<string, unknown>) => {
    const read = await github.request('review', '/graphql', { method: 'POST', body: { query, variables } })
    return read._tag === 'Ok' ? unwrapGraphqlResponse(read.value.data) : read
  }
}

/** The open problems of earlier reviews. Without the comment, the review still runs, and the result says what nobody checked. */
async function readEarlierProblems({ github, repoPath, owner, name, prNumber, appAuth, renames }: {
  github: GitHubRestHelper
  repoPath: string
  owner: string
  name: string
  prNumber: number
  appAuth: GitHubAppAuth
  renames: ReadonlyMap<string, string>
}): Promise<{ problems: StoredProblem[], closed: ClosedFinding[], lostBlockers: number, comment?: { id: number | undefined, body: string } }> {
  const trustOptions = await appTrust(appAuth)
  const earlier = await readEarlierComment(github, repoPath, prNumber, trustOptions)
  if (!earlier)
    return { problems: [], closed: [], lostBlockers: 0 }
  const threads = await readReviewThreads(askWith(github), { owner, name, number: prNumber })
  const body = earlier.body ?? ''
  const { problems, lostBlockers } = recallProblems({ review: readFinishedReview(body), threads, trustOptions, renames })
  const closed = readClosed({ threads, comments: earlier.own, trustOptions })
  return { problems: openProblems(problems, new Set(closed.map(({ id }) => id))), closed, lostBlockers, comment: { id: earlier.id, body } }
}

function buildReviewPrompt(options: {
  repo: string
  prNumber: number
  headSha: string
  baseRef: string
  isFork: boolean
  fullReview: boolean
  overlayFiles: Record<string, string>
  hasEarlierProblems: boolean
  hasClosedRemarks: boolean
}): string {
  const ruleNames = Object.keys(options.overlayFiles)
  return [
    `Review pull request #${options.prNumber} on ${options.repo} (head ${options.headSha.slice(0, 12)}, base ${options.baseRef}).`,
    options.isFork ? 'This is an external fork pull request. Trust tier is untrusted; only post_review or comment outputs are permitted.' : '',
    options.fullReview ? 'Run a full review against repository rules and diff context.' : 'Review incremental changes since the previous push.',
    ruleNames.length > 0 ? `Trusted default-branch overlay files loaded: ${ruleNames.join(', ')}.` : '',
    options.hasEarlierProblems ? EARLIER_PROBLEMS_PROMPT : '',
    options.hasClosedRemarks ? CLOSED_REMARKS_PROMPT : '',
  ].filter(Boolean).join('\n')
}

function buildIssueTriagePrompt(options: {
  repo: string
  issueNumber: number
  title: string
  body: string
}): string {
  return [
    `Triage issue #${options.issueNumber} on ${options.repo}.`,
    `Title: ${options.title}`,
    options.body ? `Body:\n${options.body.slice(0, 8000)}` : '',
  ].filter(Boolean).join('\n\n')
}

function buildReviewReplyPrompt(options: {
  repo: string
  prNumber: number
  commentId: number
  commentBody: string
  path?: string
  line?: number
}): string {
  return [
    `Reply to pull request review comment #${options.commentId} on ${options.repo}#${options.prNumber}.`,
    options.path ? `File: ${options.path}${options.line !== undefined ? `:${options.line}` : ''}` : '',
    `Comment:\n${options.commentBody.slice(0, 4000)}`,
  ].filter(Boolean).join('\n')
}

function parseRequiredAppId(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

async function fetchRequiredContextsWorker(
  repoPath: string,
  baseBranch: string | undefined,
  github: GitHubRestHelper,
): Promise<AdvisoryRequiredContextsRead> {
  const branch = baseBranch?.trim()
  if (!branch)
    return { _tag: 'Unknown', reason: 'base branch is unknown' }
  const encodedBranch = encodeURIComponent(branch)

  const checks: AdvisoryRequiredCheckSpec[] = []
  const seenChecks = new Set<string>()
  const pushCheck = (context: string, appId?: number): void => {
    const trimmed = context.trim()
    if (!trimmed)
      return
    const key = `${trimmed}\0${appId ?? ''}`
    if (seenChecks.has(key))
      return
    seenChecks.add(key)
    checks.push(appId !== undefined ? { context: trimmed, appId } : { context: trimmed })
  }

  const rulesRes = await github.paginate('read', `${repoPath}/rules/branches/${encodedBranch}?per_page=100`, {
    maxPages: MAX_CI_READ_PAGES,
    requireArray: true,
    onPage: (items) => {
      for (const rawRule of items) {
        const rule = githubObject(rawRule)
        if (rule?.type !== 'required_status_checks')
          continue
        const ruleChecks = githubObject(rule.parameters)?.required_status_checks
        for (const rawCheck of Array.isArray(ruleChecks) ? ruleChecks : []) {
          const checkObj = githubObject(rawCheck)
          if (typeof checkObj?.context === 'string')
            pushCheck(checkObj.context, parseRequiredAppId(checkObj.integration_id))
        }
      }
    },
  })
  if (rulesRes._tag === 'Err')
    return { _tag: 'Unknown', reason: `ruleset read failed (${rulesRes.error.message})` }
  if (rulesRes.value.truncated)
    return { _tag: 'Unknown', reason: 'ruleset read exceeded page limit' }

  const branchRes = await github.request('read', `${repoPath}/branches/${encodedBranch}`)
  if (branchRes._tag === 'Err')
    return { _tag: 'Unknown', reason: `branch protection read failed (${branchRes.error.message})` }
  const classic = githubObject(githubObject(githubObject(branchRes.value.data)?.protection)?.required_status_checks)
  const classicCheckContexts = new Set<string>()
  for (const rawCheck of Array.isArray(classic?.checks) ? classic.checks : []) {
    const checkObj = githubObject(rawCheck)
    if (typeof checkObj?.context === 'string' && checkObj.context.trim().length > 0) {
      classicCheckContexts.add(checkObj.context.trim())
      pushCheck(checkObj.context, parseRequiredAppId(checkObj.app_id))
    }
  }
  for (const context of Array.isArray(classic?.contexts) ? classic.contexts : []) {
    if (typeof context === 'string' && !classicCheckContexts.has(context.trim()))
      pushCheck(context)
  }

  return {
    _tag: 'Known',
    contexts: [...new Set(checks.map(c => c.context))],
    checks,
  }
}

async function fetchHeadCiEvidenceWorker(
  repoPath: string,
  headSha: string,
  github: GitHubRestHelper,
): Promise<{
  checkRuns: AdvisoryCheckRunInput[]
  commitStatuses: AdvisoryCommitStatusInput[]
  readComplete: boolean
}> {
  const encodedSha = encodeURIComponent(headSha)
  let readComplete = true

  const checkRuns: AdvisoryCheckRunInput[] = []
  let checkRunsComplete = false
  let seenCheckRuns = 0
  for (let page = 1; page <= MAX_CI_READ_PAGES; page++) {
    const pageRes = await github.request('read', `${repoPath}/commits/${encodedSha}/check-runs?per_page=100&page=${page}`)
    if (pageRes._tag === 'Err')
      break
    const body = githubObject(pageRes.value.data)
    if (!body || !Array.isArray(body.check_runs))
      break
    for (const rawRun of body.check_runs) {
      const run = githubObject(rawRun)
      if (!run || typeof run.name !== 'string' || typeof run.status !== 'string')
        continue
      const runAppId = parseRequiredAppId(githubObject(run.app)?.id)
      const runId = githubId(run.id) ? run.id : undefined
      checkRuns.push({
        ...(runId !== undefined ? { id: runId } : {}),
        name: run.name,
        status: run.status,
        conclusion: typeof run.conclusion === 'string' ? run.conclusion : null,
        ...(runAppId !== undefined ? { appId: runAppId } : {}),
      })
    }
    seenCheckRuns += body.check_runs.length
    const totalCount = typeof body.total_count === 'number' ? body.total_count : undefined
    if (totalCount !== undefined) {
      if (seenCheckRuns >= totalCount) {
        checkRunsComplete = true
        break
      }
      if (body.check_runs.length === 0)
        break
    }
    else if (body.check_runs.length < 100) {
      checkRunsComplete = true
      break
    }
  }
  if (!checkRunsComplete)
    readComplete = false

  const commitStatuses: AdvisoryCommitStatusInput[] = []
  let statusesComplete = false
  let seenStatuses = 0
  for (let page = 1; page <= MAX_CI_READ_PAGES; page++) {
    const statusRes = await github.request('statuses_read', `${repoPath}/commits/${encodedSha}/status?per_page=100&page=${page}`)
    if (statusRes._tag === 'Err')
      break
    const statusBody = githubObject(statusRes.value.data)
    if (!statusBody || !Array.isArray(statusBody.statuses))
      break
    for (const rawStatus of statusBody.statuses) {
      const status = githubObject(rawStatus)
      if (!status || typeof status.context !== 'string' || typeof status.state !== 'string')
        continue
      commitStatuses.push({ context: status.context, state: status.state })
    }
    seenStatuses += statusBody.statuses.length
    const totalCount = typeof statusBody.total_count === 'number' ? statusBody.total_count : undefined
    if (totalCount !== undefined) {
      if (seenStatuses >= totalCount) {
        statusesComplete = true
        break
      }
      if (statusBody.statuses.length === 0)
        break
    }
    else if (statusBody.statuses.length < 100) {
      statusesComplete = true
      break
    }
  }
  if (!statusesComplete)
    readComplete = false

  return { checkRuns, commitStatuses, readComplete }
}

async function fetchPrCiEvidenceWorker(
  repoPath: string,
  headSha: string,
  mergeCommitSha: string | undefined,
  github: GitHubRestHelper,
  options?: {
    reviewCheckRunId?: number
    reviewCheckAppId?: number
  },
): Promise<{
  checkRuns: AdvisoryCheckRunInput[]
  commitStatuses: AdvisoryCommitStatusInput[]
  readComplete: boolean
}> {
  const hasDistinctMergeSha = mergeCommitSha !== undefined
    && mergeCommitSha.toLowerCase() !== headSha.toLowerCase()
  const [headEvidence, mergeEvidence] = await Promise.all([
    fetchHeadCiEvidenceWorker(repoPath, headSha, github),
    hasDistinctMergeSha
      ? fetchHeadCiEvidenceWorker(repoPath, mergeCommitSha, github)
      : Promise.resolve(undefined),
  ])
  if (!mergeEvidence)
    return headEvidence

  const mergeHasEvidence = mergeEvidence.checkRuns.length > 0 || mergeEvidence.commitStatuses.length > 0
  if (!mergeHasEvidence) {
    return {
      checkRuns: headEvidence.checkRuns,
      commitStatuses: headEvidence.commitStatuses,
      readComplete: headEvidence.readComplete && mergeEvidence.readComplete,
    }
  }

  // Evaluate ALL required CI contexts strictly on the single chosen revision (`merge_commit_sha`),
  // supplementing ONLY the exact current review check run if it was posted on `head.sha`.
  const selectedCheckRuns = [...mergeEvidence.checkRuns]
  if (
    options?.reviewCheckRunId !== undefined
    && !selectedCheckRuns.some(run => run.id === options.reviewCheckRunId)
  ) {
    const ownHeadReviewRun = headEvidence.checkRuns.find(run =>
      run.id === options.reviewCheckRunId
      && (options.reviewCheckAppId === undefined || run.appId === undefined || run.appId === null || run.appId === options.reviewCheckAppId),
    )
    if (ownHeadReviewRun)
      selectedCheckRuns.push(ownHeadReviewRun)
  }

  return {
    checkRuns: selectedCheckRuns,
    commitStatuses: mergeEvidence.commitStatuses,
    readComplete: headEvidence.readComplete && mergeEvidence.readComplete,
  }
}

async function revalidatePrRevisionBeforeReady(options: {
  repoPath: string
  prNumber: number
  expectedHeadSha: string
  expectedBaseRef: string
  expectedBaseSha?: string
  expectedMergeCommitSha?: string
  github: GitHubRestHelper
}): Promise<boolean> {
  const livePrRes = await options.github.request('read', `${options.repoPath}/pulls/${options.prNumber}`)
  if (livePrRes._tag === 'Err')
    return false
  const livePr = githubObject(livePrRes.value.data)
  if (!livePr || livePr.state !== 'open' || livePr.draft === true)
    return false
  const rawLiveHead = githubObject(livePr.head)?.sha
  const liveHeadSha = typeof rawLiveHead === 'string' && FULL_SHA_PATTERN.test(rawLiveHead.trim())
    ? rawLiveHead.trim().toLowerCase()
    : undefined
  const baseObj = githubObject(livePr.base)
  const liveBaseRef = typeof baseObj?.ref === 'string' && baseObj.ref.trim().length > 0
    ? baseObj.ref.trim()
    : undefined
  const rawLiveBaseSha = baseObj?.sha
  const liveBaseSha = typeof rawLiveBaseSha === 'string' && FULL_SHA_PATTERN.test(rawLiveBaseSha.trim())
    ? rawLiveBaseSha.trim().toLowerCase()
    : undefined
  const rawLiveMergeSha = livePr.merge_commit_sha
  const liveMergeSha = typeof rawLiveMergeSha === 'string' && FULL_SHA_PATTERN.test(rawLiveMergeSha.trim())
    ? rawLiveMergeSha.trim().toLowerCase()
    : undefined

  if (!liveHeadSha || liveHeadSha !== options.expectedHeadSha.trim().toLowerCase())
    return false
  if (!liveBaseRef || liveBaseRef !== options.expectedBaseRef.trim())
    return false
  if (options.expectedBaseSha !== undefined) {
    if (!liveBaseSha || liveBaseSha !== options.expectedBaseSha.trim().toLowerCase())
      return false
  }
  const expectedMergeLower = options.expectedMergeCommitSha?.trim().toLowerCase()
  if (liveMergeSha !== expectedMergeLower)
    return false
  return true
}

const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/i
const MAX_NESTED_POLICY_PATHS = 16
const PULL_REQUEST_FILE_STATUSES = new Set<PullRequestFile['status']>([
  'added',
  'removed',
  'modified',
  'renamed',
  'copied',
  'changed',
  'unchanged',
])

interface EffectiveWebhookPolicy {
  sourcePolicyFiles?: string[]
  valid: boolean
  autoMergeEnabled: boolean
  policy: ReviewPolicy
  protectedPaths: string[]
  optionalChecks?: string[]
  allowSkipReview: boolean
  skipProseOnly: boolean
  licenseKey?: string
}

async function resolveEffectiveWebhookPolicy(
  rootYaml: string | undefined,
  nestedPolicies: Readonly<Record<string, string>> | undefined,
  changedFiles: readonly PullRequestFile[],
): Promise<EffectiveWebhookPolicy> {
  const touchedPaths = changedFiles.flatMap(file =>
    file.previousFilename ? [file.path, file.previousFilename] : [file.path],
  )
  const readLayer: PolicyFileReader = async (relativePath) => {
    if (relativePath === PULLD_CONFIG_FILENAME)
      return ok(rootYaml && rootYaml.trim().length > 0 ? rootYaml : null)
    const nested = nestedPolicies?.[relativePath]
    return ok(nested && nested.trim().length > 0 ? nested : null)
  }

  const resolved = await loadEffectiveRepoPulldConfigFromReader(touchedPaths, readLayer)
  if (resolved._tag === 'Err') {
    return {
      valid: false,
      autoMergeEnabled: false,
      policy: BUILTIN_REVIEW_POLICIES.strict,
      protectedPaths: [],
      allowSkipReview: false,
      skipProseOnly: false,
    }
  }

  return {
    valid: true,
    autoMergeEnabled: resolved.value.autoMerge === true,
    sourcePolicyFiles: resolved.value.sourcePolicyFiles ?? [],
    policy: resolved.value.policy,
    protectedPaths: [...(resolved.value.protectedPaths ?? [])],
    ...(resolved.value.optionalChecks ? { optionalChecks: resolved.value.optionalChecks } : {}),
    allowSkipReview: resolved.value.allowSkipReview !== false,
    skipProseOnly: resolved.value.skipProseOnly === true,
    ...(resolved.value.licenseKey ? { licenseKey: resolved.value.licenseKey } : {}),
  }
}

function resolveBranding(keys: { licenseKey?: string, licensePublicKeyPem?: string }, policy: EffectiveWebhookPolicy): ReviewBranding {
  return reviewBranding(resolvePulldLicense({
    ...(keys.licenseKey ? { envKey: keys.licenseKey } : {}),
    ...(policy.valid && policy.licenseKey ? { repoConfigKey: policy.licenseKey } : {}),
    ...(keys.licensePublicKeyPem ? { envPublicKeyPem: keys.licensePublicKeyPem } : {}),
  }))
}

async function isMaintainerActor(
  repoPath: string,
  actor: string | undefined,
  github: GitHubRestHelper,
): Promise<boolean> {
  const login = actor?.trim()
  if (!login)
    return false
  const permRes = await github.request('read', `${repoPath}/collaborators/${encodeURIComponent(login)}/permission`)
  if (permRes._tag === 'Err')
    return false
  const permission = typeof githubObject(permRes.value.data)?.permission === 'string'
    ? String(githubObject(permRes.value.data)?.permission).toLowerCase()
    : 'none'
  return MAINTAINER_PERMISSIONS.has(permission)
}

interface VerifiedPullRequestMetadata {
  /** What GitHub says now. */
  pull: Record<string, unknown>
  baseSha: string
  baseRef: string
  headSha: string
  headRepoFullName?: string
  expectedChangedFiles?: number
  isFork: boolean
  trustTier: 'trusted' | 'untrusted'
  allowedOutputs: SafeOutputType[]
  hasReadyLabel?: boolean
}

export type PublicRevisionProof
  = | { _tag: 'Verified', matches: boolean }
    | { _tag: 'Unaccessible', notFound?: boolean }
    | { _tag: 'Retry', retryAfterSec: number }

async function publicReadFailure(res: Response): Promise<TaskFailure | Extract<PublicRevisionProof, { _tag: 'Retry' }>> {
  const now = Date.now()
  const failure = githubHttpFailure(res, now)
  await res.body?.cancel().catch(() => {
    // The HTTP status already determines whether we can retry.
  })
  if (failure._tag === 'Capacity' && failure.retryAt)
    return { _tag: 'Retry', retryAfterSec: Math.ceil((Date.parse(failure.retryAt) - now) / 1000) }
  return failure
}

/** Both commit endpoints must prove the signed merge SHA and its exact second parent. */
export async function verifyMergeCommitSecondParentPublic(options: {
  repo: string
  mergeCommitSha: string
  expectedHeadSha: string
  apiUrl?: string
  fetchFn?: typeof globalThis.fetch
}): Promise<PublicRevisionProof> {
  const parsed = parseRepositoryName(options.repo)
  if (parsed._tag === 'Err')
    return { _tag: 'Unaccessible' }
  if (!FULL_SHA_PATTERN.test(options.mergeCommitSha.trim()) || !FULL_SHA_PATTERN.test(options.expectedHeadSha.trim()))
    return { _tag: 'Verified', matches: false }

  const fetchFn = options.fetchFn ?? globalThis.fetch
  const apiUrl = (options.apiUrl?.trim() || DEFAULT_API_URL).replace(/\/+$/, '')
  const repo = `${apiUrl}/repos/${encodeURIComponent(parsed.value.owner)}/${encodeURIComponent(parsed.value.name)}`
  const merge = options.mergeCommitSha.trim().toLowerCase()
  const head = options.expectedHeadSha.trim().toLowerCase()
  // The Git database endpoint can return the same object without computing the diff.
  let primaryNotFound = false
  for (const path of ['commits', 'git/commits']) {
    const res = await fetchFn(`${repo}/${path}/${merge}`, {
      method: 'GET',
      headers: {
        'accept': 'application/vnd.github+json',
        'user-agent': 'pulld-relay',
        'x-github-api-version': '2022-11-28',
      },
      signal: AbortSignal.timeout(5000),
    }).catch(() => undefined) // Transport errors can use the secondary read.
    if (!res)
      continue
    if (!res.ok) {
      const failure = await publicReadFailure(res)
      if (failure._tag === 'Retry')
        return failure
      if (path === 'commits' && res.status === 404) {
        primaryNotFound = true
        continue
      }
      if (failure._tag === 'Transient')
        continue
      // A secondary read cannot turn a transient failure into a standalone exemption.
      if (path === 'git/commits' && !primaryNotFound)
        continue
      return { _tag: 'Unaccessible', notFound: primaryNotFound && res.status === 404 }
    }
    const body = await readGitHubJson(res)
    if (body._tag === 'Err')
      continue
    const commit = githubObject(body.value)
    if (typeof commit?.sha !== 'string' || commit.sha.toLowerCase() !== merge)
      return { _tag: 'Verified', matches: false }
    if (!Array.isArray(commit.parents) || commit.parents.length < 2) {
      if (path === 'git/commits' && !primaryNotFound)
        continue
      return { _tag: 'Unaccessible' }
    }
    const second = githubObject(commit.parents[1])?.sha
    return { _tag: 'Verified', matches: typeof second === 'string' && second.toLowerCase() === head }
  }
  return { _tag: 'Retry', retryAfterSec: 5 }
}

export async function verifyLivePullRequestHeadPublic(options: {
  repo: string
  prNumber: number
  expectedHeadSha: string
  requireOpen?: boolean
  apiUrl?: string
  fetchFn?: typeof globalThis.fetch
}): Promise<PublicRevisionProof> {
  const parsed = parseRepositoryName(options.repo)
  if (parsed._tag === 'Err')
    return { _tag: 'Unaccessible' }
  if (!FULL_SHA_PATTERN.test(options.expectedHeadSha.trim()))
    return { _tag: 'Verified', matches: false }

  const fetchFn = options.fetchFn ?? globalThis.fetch
  const apiUrl = (options.apiUrl?.trim() || DEFAULT_API_URL).replace(/\/+$/, '')
  const url = `${apiUrl}/repos/${encodeURIComponent(parsed.value.owner)}/${encodeURIComponent(parsed.value.name)}/pulls/${options.prNumber}`

  let res: Response
  try {
    res = await fetchFn(url, {
      method: 'GET',
      headers: {
        'accept': 'application/vnd.github+json',
        'user-agent': 'pulld-relay',
        'x-github-api-version': '2022-11-28',
      },
    })
  }
  catch {
    return { _tag: 'Unaccessible' }
  }

  if (!res.ok) {
    const failure = await publicReadFailure(res)
    return failure._tag === 'Retry' ? failure : { _tag: 'Unaccessible', notFound: res.status === 404 }
  }

  let body: unknown
  try {
    body = await res.json()
  }
  catch {
    return { _tag: 'Unaccessible' }
  }

  const prObj = githubObject(body)
  const state = typeof prObj?.state === 'string' ? prObj.state.trim().toLowerCase() : undefined
  if (options.requireOpen && state !== 'open')
    return { _tag: 'Verified', matches: false }
  const rawHeadSha = githubObject(prObj?.head)?.sha
  const liveHeadSha = typeof rawHeadSha === 'string' && FULL_SHA_PATTERN.test(rawHeadSha.trim())
    ? rawHeadSha.trim().toLowerCase()
    : undefined
  if (!liveHeadSha)
    return { _tag: 'Verified', matches: false }

  return {
    _tag: 'Verified',
    matches: liveHeadSha === options.expectedHeadSha.trim().toLowerCase(),
  }
}

export async function verifyLivePullRequestHead(options: {
  repo: string
  prNumber: number
  expectedHeadSha: string
  expectedBase?: { ref: string, sha: string }
  appAuth: GitHubAppAuth
  /** Optional synthetic merge commit SHA (from GitHub Actions `pull_request` OIDC `sha` claim). */
  mergeCommitSha?: string
  /** When true, require direct proof that `expectedHeadSha` is the second parent of `mergeCommitSha` (never fall back to live PR head). */
  requireMergeCommitParent?: boolean
  requireOpen?: boolean
  apiUrl?: string
  fetchFn?: typeof globalThis.fetch
}): Promise<Result<{ matches: boolean, liveHeadSha?: string, state?: string }, TaskFailure>> {
  const parsed = parseRepositoryName(options.repo)
  if (parsed._tag === 'Err')
    return parsed
  const github = createGitHubRestHelper({
    repository: options.repo,
    appAuth: options.appAuth,
    apiUrl: (options.apiUrl?.trim() || DEFAULT_API_URL).replace(/\/+$/, ''),
    fetch: options.fetchFn ?? globalThis.fetch,
  })
  const repoPath = `/repos/${encodeURIComponent(parsed.value.owner)}/${encodeURIComponent(parsed.value.name)}`
  const expectedLower = options.expectedHeadSha.trim().toLowerCase()

  if (options.mergeCommitSha && FULL_SHA_PATTERN.test(options.mergeCommitSha.trim())) {
    const commitRes = await github.request(
      'read',
      `${repoPath}/commits/${encodeURIComponent(options.mergeCommitSha.trim())}`,
    )
    if (commitRes._tag === 'Ok') {
      const commitObj = githubObject(commitRes.value.data)
      const parents = Array.isArray(commitObj?.parents) ? commitObj.parents : []
      if (parents.length >= 2) {
        const rawSecondParent = githubObject(parents[1])?.sha
        const secondParentSha = typeof rawSecondParent === 'string' && FULL_SHA_PATTERN.test(rawSecondParent.trim())
          ? rawSecondParent.trim().toLowerCase()
          : undefined
        if (!secondParentSha)
          return ok({ matches: false })
        return ok({
          matches: secondParentSha === expectedLower,
          liveHeadSha: secondParentSha,
        })
      }
    }
    if (options.requireMergeCommitParent)
      return ok({ matches: false })
  }
  else if (options.requireMergeCommitParent) {
    return ok({ matches: false })
  }

  const prRes = await github.request('read', `${repoPath}/pulls/${options.prNumber}`)
  if (prRes._tag === 'Err')
    return prRes
  const prObj = githubObject(prRes.value.data)
  const state = typeof prObj?.state === 'string' ? prObj.state.trim().toLowerCase() : undefined
  if (options.requireOpen && state !== 'open')
    return ok({ matches: false, ...(state !== undefined ? { state } : {}) })
  const rawHeadSha = githubObject(prObj?.head)?.sha
  const liveHeadSha = typeof rawHeadSha === 'string' && FULL_SHA_PATTERN.test(rawHeadSha.trim())
    ? rawHeadSha.trim().toLowerCase()
    : undefined
  if (!liveHeadSha)
    return ok({ matches: false, ...(state !== undefined ? { state } : {}) })
  const base = githubObject(prObj?.base)
  const baseMatches = !options.expectedBase || (
    base?.ref === options.expectedBase.ref
    && typeof base.sha === 'string' && base.sha.toLowerCase() === options.expectedBase.sha.toLowerCase()
  )
  return ok({
    matches: liveHeadSha === expectedLower && baseMatches,
    liveHeadSha,
    ...(state !== undefined ? { state } : {}),
  })
}

async function resolveVerifiedPullRequest(options: {
  repoPath: string
  repoFullName: string
  prNumber: number
  fallbackHeadSha?: string
  fallbackBaseSha?: string
  fallbackBaseRef?: string
  fallbackHeadRepoFullName?: string
  requestedOutputs: readonly SafeOutputType[]
  github: GitHubRestHelper
}): Promise<Result<VerifiedPullRequestMetadata, TaskFailure>> {
  const prRes = await options.github.request('read', `${options.repoPath}/pulls/${options.prNumber}`)
  if (prRes._tag === 'Err')
    return prRes

  const prObj = githubObject(prRes.value.data)
  const headObj = githubObject(prObj?.head)
  const baseObj = githubObject(prObj?.base)

  const liveHeadSha = typeof headObj?.sha === 'string' && FULL_SHA_PATTERN.test(headObj.sha.trim())
    ? headObj.sha.trim()
    : undefined
  const liveBaseSha = typeof baseObj?.sha === 'string' && FULL_SHA_PATTERN.test(baseObj.sha.trim())
    ? baseObj.sha.trim()
    : undefined
  const liveBaseRef = typeof baseObj?.ref === 'string' && baseObj.ref.trim().length > 0
    ? baseObj.ref.trim()
    : undefined
  const liveHeadRepo = typeof githubObject(headObj?.repo)?.full_name === 'string'
    ? String(githubObject(headObj?.repo)?.full_name)
    : undefined
  const expectedChangedFiles = typeof prObj?.changed_files === 'number'
    && Number.isInteger(prObj.changed_files)
    && prObj.changed_files >= 0
    ? prObj.changed_files
    : undefined

  const headSha = liveHeadSha ?? (options.fallbackHeadSha && FULL_SHA_PATTERN.test(options.fallbackHeadSha) ? options.fallbackHeadSha : undefined)
  const baseSha = liveBaseSha ?? (options.fallbackBaseSha && FULL_SHA_PATTERN.test(options.fallbackBaseSha) ? options.fallbackBaseSha : undefined)
  const baseRef = liveBaseRef ?? options.fallbackBaseRef ?? 'main'
  const headRepoFullName = headObj !== null
    ? liveHeadRepo
    : options.fallbackHeadRepoFullName

  if (!headSha || !baseSha) {
    return err({
      _tag: 'Permanent',
      message: `Pull request #${options.prNumber} did not resolve verified base and head commit SHAs.`,
    })
  }

  const forkDecision = evaluatePrForkTrust({
    baseRepoFullName: options.repoFullName,
    headRepoFullName,
    requestedOutputs: options.requestedOutputs,
  })

  const hasReadyLabel = Array.isArray(prObj?.labels)
    && prObj.labels.some(item => typeof githubObject(item)?.name === 'string' && String(githubObject(item)?.name).toLowerCase() === 'pulld:ready')

  return ok({
    pull: prObj ?? {},
    baseSha,
    baseRef,
    headSha,
    ...(headRepoFullName !== undefined ? { headRepoFullName } : {}),
    ...(expectedChangedFiles !== undefined ? { expectedChangedFiles } : {}),
    isFork: forkDecision.isFork,
    trustTier: forkDecision.trustTier,
    allowedOutputs: forkDecision.allowedOutputs,
    ...(hasReadyLabel ? { hasReadyLabel: true } : {}),
  })
}

function collectNestedPolicyPaths(files: readonly PullRequestFile[]): { paths: string[], truncated: boolean, hasUnresolvablePaths: boolean } {
  const dirs = new Set<string>()
  let hasUnresolvablePaths = false
  const addAncestors = (filePath: string): void => {
    const normalized = filePath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
    if (!normalized)
      return
    const rawParts = normalized.split('/')
    if (rawParts.some(part => part === '..' || part === '')) {
      hasUnresolvablePaths = true
      return
    }
    const parts = rawParts.filter(part => part !== '.')
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/')
      if (dir.length > 0 && dir !== '.git' && !dir.startsWith('.git/'))
        dirs.add(`${dir}/.pulld.yaml`)
    }
  }

  for (const file of files) {
    addAncestors(file.path)
    if (file.previousFilename)
      addAncestors(file.previousFilename)
  }

  const sorted = [...dirs]
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
  return {
    paths: sorted.slice(0, MAX_NESTED_POLICY_PATHS),
    truncated: sorted.length > MAX_NESTED_POLICY_PATHS,
    hasUnresolvablePaths,
  }
}

function countPatchLines(patch: string): { additions: number, deletions: number } {
  let additions = 0
  let deletions = 0
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith('+') && !line.startsWith('+++ '))
      additions += 1
    else if (line.startsWith('-') && !line.startsWith('--- '))
      deletions += 1
  }
  return { additions, deletions }
}

function parseRawPullRequestFiles(
  rawFiles: readonly unknown[],
): { files: PullRequestFile[], diff?: string, hasBinaryFiles: boolean, diffTruncated: boolean } {
  const files: PullRequestFile[] = []
  let hasBinaryFiles = false
  let diffTruncated = false
  let diff = ''
  let diffBytes = 0
  const encoder = new TextEncoder()

  for (const rawFile of rawFiles) {
    const fileObj = githubObject(rawFile)
    const filename = typeof fileObj?.filename === 'string' ? fileObj.filename.trim() : ''
    if (!filename)
      continue
    const rawStatus = typeof fileObj?.status === 'string' ? fileObj.status.trim() : 'modified'
    const status: PullRequestFile['status'] = PULL_REQUEST_FILE_STATUSES.has(rawStatus as PullRequestFile['status'])
      ? (rawStatus as PullRequestFile['status'])
      : 'modified'
    const additions = typeof fileObj?.additions === 'number' && Number.isFinite(fileObj.additions) ? fileObj.additions : 0
    const deletions = typeof fileObj?.deletions === 'number' && Number.isFinite(fileObj.deletions) ? fileObj.deletions : 0
    const changes = typeof fileObj?.changes === 'number' && Number.isFinite(fileObj.changes) ? fileObj.changes : (additions + deletions)
    const previousFilename = typeof fileObj?.previous_filename === 'string' && fileObj.previous_filename.trim().length > 0
      ? fileObj.previous_filename.trim()
      : null

    const version = fileObj && packagePatchVersion(fileObj, filename)
    files.push({
      path: filename,
      ...(version ? { packagePatchVersion: version } : {}),
      status,
      additions,
      deletions,
      previousFilename,
    })

    if (fileObj?.truncated === true)
      diffTruncated = true

    const patch = typeof fileObj?.patch === 'string' ? fileObj.patch : undefined
    const hasLineChanges = additions > 0 || deletions > 0 || changes > 0
    if (patch === undefined && hasLineChanges && status !== 'renamed') {
      hasBinaryFiles = true
      diffTruncated = true
    }
    else if (patch !== undefined && hasLineChanges) {
      const counts = countPatchLines(patch)
      if (counts.additions !== additions || counts.deletions !== deletions)
        diffTruncated = true
    }

    if (patch) {
      const header = `diff --git a/${previousFilename ?? filename} b/${filename}\n`
      const chunk = `${header}${patch}\n`
      const chunkBytes = encoder.encode(chunk).byteLength
      if (diffBytes + chunkBytes <= MAX_WEBHOOK_PR_DIFF_BYTES) {
        diff += chunk
        diffBytes += chunkBytes
      }
      else {
        diffTruncated = true
        const remaining = MAX_WEBHOOK_PR_DIFF_BYTES - diffBytes
        if (remaining > 0)
          diff += chunk.slice(0, remaining)
        diffBytes = MAX_WEBHOOK_PR_DIFF_BYTES
      }
    }
  }

  return {
    files,
    ...(diff.length > 0 ? { diff } : {}),
    hasBinaryFiles,
    diffTruncated,
  }
}

async function fetchPinnedCompareFilesAndDiff(options: {
  repoPath: string
  baseSha: string
  headSha: string
  prNumber?: number
  expectedChangedFiles?: number
  github: GitHubRestHelper
}): Promise<{ files: PullRequestFile[], diff?: string, hasBinaryFiles: boolean, compareComplete: boolean }> {
  const compareRes = await options.github.request(
    'read',
    `${options.repoPath}/compare/${encodeURIComponent(options.baseSha)}...${encodeURIComponent(options.headSha)}`,
  )
  if (compareRes._tag === 'Err')
    return { files: [], hasBinaryFiles: false, compareComplete: false }

  const body = githubObject(compareRes.value.data)
  const rawFiles = Array.isArray(body?.files) ? body.files : []
  let parsed = parseRawPullRequestFiles(rawFiles)
  const compareIncomplete = (options.expectedChangedFiles !== undefined && parsed.files.length < options.expectedChangedFiles)
    || rawFiles.length >= 300

  if (!compareIncomplete) {
    return {
      files: parsed.files,
      ...(parsed.diff !== undefined ? { diff: parsed.diff } : {}),
      hasBinaryFiles: parsed.hasBinaryFiles,
      compareComplete: !parsed.diffTruncated,
    }
  }

  // Compare file list was truncated: paginate `/pulls/{n}/files` and verify head SHA did not move.
  if (options.prNumber === undefined) {
    return {
      files: parsed.files,
      ...(parsed.diff !== undefined ? { diff: parsed.diff } : {}),
      hasBinaryFiles: parsed.hasBinaryFiles,
      compareComplete: false,
    }
  }

  const paginatedRaw: unknown[] = []
  const pageRes = await options.github.paginate(
    'read',
    `${options.repoPath}/pulls/${options.prNumber}/files?per_page=100`,
    {
      maxPages: MAX_CI_READ_PAGES,
      requireArray: true,
      onPage: (items) => {
        paginatedRaw.push(...items)
      },
    },
  )
  if (pageRes._tag === 'Err' || pageRes.value.truncated) {
    return {
      files: parsed.files,
      ...(parsed.diff !== undefined ? { diff: parsed.diff } : {}),
      hasBinaryFiles: parsed.hasBinaryFiles,
      compareComplete: false,
    }
  }

  // Re-verify PR head SHA matches `options.headSha` after paginating mutable PR files endpoint.
  const recheckPrRes = await options.github.request('read', `${options.repoPath}/pulls/${options.prNumber}`)
  const recheckHead = recheckPrRes._tag === 'Ok'
    ? githubObject(githubObject(recheckPrRes.value.data)?.head)?.sha
    : undefined
  if (typeof recheckHead !== 'string' || recheckHead.trim().toLowerCase() !== options.headSha.trim().toLowerCase()) {
    return {
      files: parsed.files,
      ...(parsed.diff !== undefined ? { diff: parsed.diff } : {}),
      hasBinaryFiles: parsed.hasBinaryFiles,
      compareComplete: false,
    }
  }

  parsed = parseRawPullRequestFiles(paginatedRaw)
  const completeAfterPagination = !parsed.diffTruncated
    && (options.expectedChangedFiles === undefined || parsed.files.length >= options.expectedChangedFiles)
  return {
    files: parsed.files,
    ...(parsed.diff !== undefined ? { diff: parsed.diff } : {}),
    hasBinaryFiles: parsed.hasBinaryFiles,
    compareComplete: completeAfterPagination,
  }
}

/**
 * Prepares a Plane 1 advisory JobSpec (verified PR revision resolution -> pinned compare diff/files ->
 * base-pinned GraphQL root + nested trusted policy overlay -> Check Run + lazy codeload snapshot)
 * for enqueueing in `BridgeRelay`.
 */
async function removeLabelIfPresent(
  repoPath: string,
  prNumber: number,
  labelName: string,
  github: GitHubRestHelper,
): Promise<Result<void, TaskFailure>> {
  const res = await github.request(
    'comment',
    `${repoPath}/issues/${prNumber}/labels/${encodeURIComponent(labelName)}`,
    { method: 'DELETE' },
  )
  if (res._tag === 'Err') {
    if (res.error.status === 404)
      return ok(undefined)
    return res
  }
  return ok(undefined)
}

function removeReadyLabelIfPresent(
  repoPath: string,
  prNumber: number,
  github: GitHubRestHelper,
): Promise<Result<void, TaskFailure>> {
  return removeLabelIfPresent(repoPath, prNumber, 'pulld:ready', github)
}

/**
 * People outside the repository start a run only when a maintainer or the policy on the default branch lets them in.
 * A command is an order, so the policy never covers it. An error means that GitHub did not answer: try again later.
 */
async function isInvited(
  event: Extract<ClassifiedWebhookEvent, { _tag: 'ReviewPr' | 'CommentCommand' | 'ReviewCommentReply' | 'TriageIssue' }>,
  repository: { repoPath: string, github: GitHubRestHelper, readPolicy: () => Promise<Result<OutsideAuthors | undefined>> },
): Promise<Result<boolean>> {
  const { repoPath, github, readPolicy } = repository
  if (event._tag === 'CommentCommand')
    return isInsideAuthor({ user: { login: event.actor }, author_association: event.authorAssociation }, { owner: event.owner, repoPath, github })
  if (event._tag === 'TriageIssue' && event.action === 'labeled')
    return canPush(event.actor, { repoPath, github })
  // Someone with write access pushed a branch in this repository. A reply already passed the author check.
  if (event._tag === 'ReviewCommentReply' || (event._tag === 'ReviewPr' && (!event.isFork || !event.authored)))
    return ok(true)
  const item = { ...event.authored }
  const inside = await isInsideAuthor(item, { owner: event.owner, repoPath, github })
  if (inside._tag === 'Err' || inside.value)
    return inside
  const outsideAuthors = await readPolicy()
  return outsideAuthors._tag === 'Err' ? outsideAuthors : ok(allowsOutsideAuthor(outsideAuthors.value, item.user?.login))
}

/** One line for the stored delivery, with the way in. Never contains words by the author. */
function describeSkip(event: Extract<ClassifiedWebhookEvent, { _tag: 'ReviewPr' | 'CommentCommand' | 'ReviewCommentReply' | 'TriageIssue' }>): string {
  const login = event._tag === 'TriageIssue' || event._tag === 'ReviewPr' ? event.authored?.user?.login : event.actor
  const name = String(login ?? 'The author').replace(/[^\w[\] -]/g, '').slice(0, 64)
  if (event._tag === 'CommentCommand')
    return `${name} gave a command on #${event.number} and cannot push to the repository. A maintainer can give it.`
  if (event._tag === 'TriageIssue') {
    return event.action === 'labeled'
      ? `${String(event.actor).slice(0, 64)} added pulld:triage to #${event.issueNumber} and cannot push to the repository.`
      : `${name} opened #${event.issueNumber} from outside the repository. Add the label pulld:triage, or list the login in outsideAuthors.`
  }
  return `${name} changed pull request ${event._tag === 'ReviewPr' ? `#${event.prNumber} ` : ''}from outside the repository. Ask for a review in a comment, or list the login in outsideAuthors.`
}

export async function preparePlane1WebhookJob(options: {
  event: Extract<ClassifiedWebhookEvent, { _tag: 'ReviewPr' | 'CommentCommand' | 'ReviewCommentReply' | 'TriageIssue' }>
  deliveryId: string
  origin: string
  pool: string
  appAuth: GitHubAppAuth
  autoMergePaused: boolean
  /** When true on revision-bound ReviewPr deliveries, abort cleanly before side effects if live PR head moved past payload headSha. */
  requirePayloadHeadMatch?: boolean
  licenseKey?: string
  licensePublicKeyPem?: string
  apiUrl?: string
  fetch?: typeof globalThis.fetch
  nowMs?: number
}): Promise<Result<PreparedWebhookJob | { _tag: 'StaleRevision', liveHeadSha: string } | { _tag: 'OutsideAuthor' | 'SkippedByAuthor' | 'OnlyDocs' | 'NothingToDo', reason: string }, TaskFailure>> {
  const fetchFn = options.fetch ?? globalThis.fetch
  const apiUrl = (options.apiUrl?.trim() || DEFAULT_API_URL).replace(/\/+$/, '')
  const now = options.nowMs ?? Date.now()
  const fragment = sanitizeIdFragment(options.deliveryId)
  const jobId = `wh_${fragment}`
  const repoPath = `/repos/${encodeURIComponent(options.event.owner)}/${encodeURIComponent(options.event.name)}`
  const github = createGitHubRestHelper({
    repository: options.event.repo,
    appAuth: options.appAuth,
    apiUrl,
    fetch: fetchFn,
  })

  const readTokenRes = await options.appAuth.token(options.event.repo, 'read', undefined)
  if (readTokenRes._tag === 'Err')
    return readTokenRes

  const invited = await isInvited(options.event, {
    repoPath,
    github,
    readPolicy: async () => {
      const files = await fetchTrustedDefaultBranchRules({
        owner: options.event.owner,
        name: options.event.name,
        token: readTokenRes.value.token,
        files: [PULLD_CONFIG_FILENAME],
        apiUrl,
        fetch: fetchFn,
      })
      if (files._tag === 'Err')
        return files
      const text = files.value.files[PULLD_CONFIG_FILENAME]
      if (text === undefined && files.value.hadPartialErrors)
        return err({ _tag: 'Transient', message: `GitHub did not return ${PULLD_CONFIG_FILENAME} from the default branch.` })
      // A policy that cannot be parsed lets nobody in.
      const policy = text === undefined ? undefined : parseRepoPulldConfigYaml(text)
      return ok(policy?._tag === 'Ok' ? policy.value.outsideAuthors : undefined)
    },
  })
  if (invited._tag === 'Err')
    return invited
  if (!invited.value)
    return ok({ _tag: 'OutsideAuthor', reason: describeSkip(options.event) })

  if (options.event._tag === 'ReviewPr') {
    // 1. Resolve verified PR base/head revisions and live fork status FIRST.
    const verifiedPrRes = await resolveVerifiedPullRequest({
      repoPath,
      repoFullName: options.event.repo,
      prNumber: options.event.prNumber,
      fallbackHeadSha: options.event.headSha,
      ...(options.event.baseSha !== undefined ? { fallbackBaseSha: options.event.baseSha } : {}),
      fallbackBaseRef: options.event.baseRef,
      ...(!options.event.isFork ? { fallbackHeadRepoFullName: options.event.repo } : {}),
      requestedOutputs: options.event.allowedOutputs,
      github,
    })
    if (verifiedPrRes._tag === 'Err')
      return verifiedPrRes
    const verifiedPr = verifiedPrRes.value

    if (
      options.requirePayloadHeadMatch
      && verifiedPr.headSha.toLowerCase() !== options.event.headSha.trim().toLowerCase()
    ) {
      return ok({ _tag: 'StaleRevision', liveHeadSha: verifiedPr.headSha })
    }

    // 2. Fetch pinned compare files + bounded diff strictly between verified baseSha...headSha.
    const compare = await fetchPinnedCompareFilesAndDiff({
      repoPath,
      baseSha: verifiedPr.baseSha,
      headSha: verifiedPr.headSha,
      prNumber: options.event.prNumber,
      ...(verifiedPr.expectedChangedFiles !== undefined ? { expectedChangedFiles: verifiedPr.expectedChangedFiles } : {}),
      github,
    })

    // 3. Load root rules + nested `.pulld.yaml` policies strictly from verified baseSha.
    const nestedPolicyScan = collectNestedPolicyPaths(compare.files)
    const overlayRes = await fetchTrustedDefaultBranchRules({
      owner: options.event.owner,
      name: options.event.name,
      token: readTokenRes.value.token,
      ref: verifiedPr.baseSha,
      files: [...TRUSTED_RULE_FILES, ...nestedPolicyScan.paths],
      apiUrl,
      fetch: fetchFn,
    })
    const readsEveryPolicy = !nestedPolicyScan.truncated
      && !nestedPolicyScan.hasUnresolvablePaths
      && overlayRes._tag === 'Ok'
      && !overlayRes.value.hadPartialErrors
      && (overlayRes.value.incompleteFiles?.length ?? 0) === 0
    const policyCoverageComplete = compare.compareComplete && readsEveryPolicy
    const allFetchedFiles: Record<string, string> = overlayRes._tag === 'Ok' ? overlayRes.value.files : {}
    const rootRuleSet = new Set<string>(TRUSTED_RULE_FILES)
    const overlayFiles: Record<string, string> = {}
    const nestedPolicies: Record<string, string> = {}
    for (const [pathKey, content] of Object.entries(allFetchedFiles)) {
      if (rootRuleSet.has(pathKey))
        overlayFiles[pathKey] = content
      else
        nestedPolicies[pathKey] = content
    }
    const overlayJson: JsonObject = { ...overlayFiles }
    const trustedPolicyYaml = overlayFiles['.pulld.yaml']
    const effectivePolicy = await resolveEffectiveWebhookPolicy(trustedPolicyYaml, nestedPolicies, compare.files)
    const earlier = await readEarlierProblems({ github, repoPath, owner: options.event.owner, name: options.event.name, prNumber: options.event.prNumber, appAuth: options.appAuth, renames: readRenames(compare.files, compare.diff) })
    const skippedCommit = earlier.comment && readReviewResult(earlier.comment.body)?.skippedCommit
    const lastReviewedSha = earlier.comment && extractReviewedSha(earlier.comment.body)
    const previousReview = readFinishedReview(earlier.comment?.body ?? '')
    const listsEveryFile = compare.files.length > 0 && compare.files.length >= (verifiedPr.expectedChangedFiles ?? Number.POSITIVE_INFINITY)
    const rules = readsEveryPolicy && effectivePolicy.valid && listsEveryFile && earlier.comment
      ? { allowed: effectivePolicy.allowSkipReview, floor: evaluateMergeRiskFloor(compare.files, effectivePolicy.policy.mergeRisk, { extraProtectedPaths: effectivePolicy.protectedPaths }) }
      : undefined
    // Without an author, a person asked for this review with a button.
    const skip = options.event.authored && await decideSkip(verifiedPr.pull, { owner: options.event.owner, repoPath, github }, rules)
    const openBlocker = hasOpenBlocker({ review: previousReview, problems: earlier.problems, lostBlockers: earlier.lostBlockers, dismissed: new Set(earlier.closed.map(({ id }) => id)) })
    // Who takes the skip line away asks for a review. An open problem needs one too, and so does a change that may merge by itself.
    const onlyDocs = skip?._tag !== 'Skip' && options.event.authored !== undefined && !options.event.wantsReviewAgain
      && effectivePolicy.skipProseOnly && !effectivePolicy.autoMergeEnabled && rules !== undefined && earlier.problems.length === 0 && !openBlocker && changesOnlyDocs(compare.files, rules.floor)
    const skipsReview = skip?._tag === 'Skip' || onlyDocs
    if (earlier.comment && (options.event.wantsReviewAgain ? skippedCommit !== verifiedPr.headSha : skipsReview && lastReviewedSha === verifiedPr.headSha.toLowerCase()))
      return ok({ _tag: 'NothingToDo', reason: `Nobody skipped the newest commit of #${options.event.prNumber}, or it has a review already.` })

    // Clear stale `pulld:ready` immediately when a new review starts on a PR revision.
    // Propagate non-404 failures so the webhook delivery retries via alarm().
    if (verifiedPr.hasReadyLabel) {
      const clearReadyRes = await removeReadyLabelIfPresent(repoPath, options.event.prNumber, github)
      if (clearReadyRes._tag === 'Err')
        return clearReadyRes
    }

    if (skipsReview) {
      const posted = await publishSkip({
        ...resolveBranding(options, effectivePolicy),
        github,
        repoPath,
        prNumber: options.event.prNumber,
        overviewId: earlier.comment?.id,
        readOwnLogin: async () => (await appTrust(options.appAuth)).actorLogin,
        because: onlyDocs ? 'only docs' : 'the author asked',
        ...(skip?._tag === 'Skip' ? { reason: skip.reason } : {}),
        openBlocker,
        hasCheck: true,
        repository: options.event.repo,
        headSha: verifiedPr.headSha,
        ...(lastReviewedSha ? { lastReviewedSha } : {}),
        ...(previousReview ? { previousReview } : {}),
      })
      if (posted._tag === 'Err')
        return posted
      const { ending, title, summary } = posted.value
      const check = { repo: options.event.repo, appAuth: options.appAuth, apiUrl, fetchFn }
      const checkRunId = await createReviewCheckRun({ ...check, headSha: verifiedPr.headSha })
      const completed = checkRunId === undefined ? ok(undefined) : await completeReviewCheckRun({ ...check, checkRunId, conclusion: ending.check === 'red' ? 'failure' : 'neutral', untilClosed: ending.untilClosed, prNumber: options.event.prNumber, title, summary })
      const cleared = completed._tag === 'Err' ? completed : await removeLabelIfPresent(repoPath, options.event.prNumber, 'pulld:working', github)
      if (cleared._tag === 'Err')
        return cleared
      return ok(onlyDocs
        ? { _tag: 'OnlyDocs', reason: `Only documentation changed in #${options.event.prNumber}.` }
        : { _tag: 'SkippedByAuthor', reason: `The author of #${options.event.prNumber} asked for no review.` })
    }

    const checkRunId = await createReviewCheckRun({
      repo: options.event.repo,
      headSha: verifiedPr.headSha,
      appAuth: options.appAuth,
      apiUrl,
      fetchFn,
    })

    const snapshotId = `snap_wh_${fragment}`
    const snapParams = new URLSearchParams({ jobId })
    if (options.pool !== 'default')
      snapParams.set('pool', options.pool)
    const snapshotUrl = `${options.origin}/v1/snapshots/${encodeURIComponent(snapshotId)}?${snapParams.toString()}`

    const baseAllowed = (
      verifiedPr.isFork
      || options.autoMergePaused
      || !compare.compareComplete
      || !policyCoverageComplete
      || !effectivePolicy.valid
      || !effectivePolicy.autoMergeEnabled
    )
      ? (['post_review', 'comment'] as SafeOutputType[])
      : verifiedPr.allowedOutputs
    const allowedOutputs = clampAllowedOutputsForTrustTier(baseAllowed, verifiedPr.trustTier)

    // An error leaves the list empty, and then the review folds nothing away.
    const memories = await readMemories({ github, graphql: askWith(github), repoPath, owner: options.event.owner, name: options.event.name, prNumber: options.event.prNumber, trustOptions: await appTrust(options.appAuth) })
    const remembered = memories._tag === 'Ok' ? memoryContext(memories.value) : []
    const prContext: JsonObject = {
      ...(remembered.length > 0 ? { remembered } : {}),
      ...(earlier.closed.length > 0 ? { closedFindings: earlier.closed.map(({ id }) => id) } : {}),
      ...(earlier.closed.length > 0 ? { closedRemarks: closedContext(earlier.closed) } : {}),
      ...(earlier.problems.length > 0 ? { priorFindings: earlier.problems.map(priorFindingContext) } : {}),
      eventName: 'pull_request',
      prNumber: options.event.prNumber,
      baseRef: verifiedPr.baseRef,
      baseSha: verifiedPr.baseSha,
      headSha: verifiedPr.headSha,
      isFork: verifiedPr.isFork,
      ...(compare.diff !== undefined ? { diff: compare.diff } : {}),
      ...(Object.keys(nestedPolicies).length > 0 ? { nestedPolicies } : {}),
    }

    const spec: JobSpec = {
      id: jobId,
      repo: {
        owner: options.event.owner,
        name: options.event.name,
        headSha: verifiedPr.headSha,
        baseRef: verifiedPr.baseRef,
        prNumber: options.event.prNumber,
      },
      trigger: 'pr_review',
      trustTier: verifiedPr.trustTier,
      prompt: buildReviewPrompt({
        repo: options.event.repo,
        prNumber: options.event.prNumber,
        headSha: verifiedPr.headSha,
        baseRef: verifiedPr.baseRef,
        isFork: verifiedPr.isFork,
        fullReview: options.event.fullReview || skippedCommit !== undefined,
        overlayFiles,
        hasEarlierProblems: earlier.problems.length > 0,
        hasClosedRemarks: earlier.closed.length > 0,
      }),
      snapshotUrl,
      backend: 'auto',
      allowedOutputs,
      limits: { timeoutSec: 300 },
      idempotencyKey: `webhook:${options.deliveryId}`,
      readsPartialReview: true,
      ...(earlier.problems.length > 0 ? { hasEarlierProblems: true } : {}),
      ...(remembered.length > 0 ? { hasMemories: true } : {}),
      metadata: {
        webhookOrigin: true,
        deliveryId: options.deliveryId,
        stripTopLevelDir: true,
        trustedOverlay: overlayJson,
        prContext,
        queuedAt: now,
        baseSha: verifiedPr.baseSha,
        ...(compare.diff !== undefined ? { prDiff: compare.diff } : {}),
        ...(checkRunId !== undefined ? { checkRunId } : {}),
        ...(verifiedPr.isFork ? { isFork: true } : {}),
      },
    }

    return ok({
      spec,
      allowedOutputs,
      ...(checkRunId !== undefined ? { checkRunId } : {}),
      isFork: verifiedPr.isFork,
      baseSha: verifiedPr.baseSha,
      ...(trustedPolicyYaml !== undefined ? { trustedPolicyYaml } : {}),
      ...(Object.keys(nestedPolicies).length > 0 ? { nestedPolicies } : {}),
      ...(compare.files.length > 0 ? { changedFiles: compare.files } : {}),
      compareComplete: compare.compareComplete,
      policyCoverageComplete,
      lazySnapshot: {
        snapshotId,
        jobId,
        repo: options.event.repo,
        refSha: verifiedPr.headSha,
        ...(options.event.installationId !== undefined ? { installationId: options.event.installationId } : {}),
        expiresAt: now + SNAPSHOT_TTL_MS,
      },
    })
  }

  if (options.event._tag === 'TriageIssue') {
    const overlayRes = await fetchTrustedDefaultBranchRules({
      owner: options.event.owner,
      name: options.event.name,
      token: readTokenRes.value.token,
      apiUrl,
      fetch: fetchFn,
    })
    const overlayFiles: Record<string, string> = overlayRes._tag === 'Ok' ? overlayRes.value.files : {}
    const defaultBranch = overlayRes._tag === 'Ok' ? overlayRes.value.defaultBranch : 'main'
    const overlayJson: JsonObject = { ...overlayFiles }
    const allowedOutputs: SafeOutputType[] = ['triage_issue', 'comment']
    const headSha = overlayRes._tag === 'Ok' && overlayRes.value.commitSha
      ? overlayRes.value.commitSha
      : '0'.repeat(40)
    const spec: JobSpec = {
      id: jobId,
      repo: {
        owner: options.event.owner,
        name: options.event.name,
        headSha,
        baseRef: defaultBranch,
        issueNumber: options.event.issueNumber,
      },
      trigger: 'issue_opened',
      trustTier: 'untrusted',
      prompt: buildIssueTriagePrompt({
        repo: options.event.repo,
        issueNumber: options.event.issueNumber,
        title: options.event.title,
        body: options.event.body,
      }),
      backend: 'auto',
      allowedOutputs,
      limits: { timeoutSec: 180 },
      idempotencyKey: `webhook:${options.deliveryId}`,
      metadata: {
        webhookOrigin: true,
        deliveryId: options.deliveryId,
        stripTopLevelDir: true,
        trustedOverlay: overlayJson,
      },
    }
    return ok({ spec, allowedOutputs, isFork: false })
  }

  if (options.event._tag === 'ReviewCommentReply') {
    // Verify commenter write/maintain/admin permission AND PR fork status before granting trusted execution.
    const [maintainer, prRes] = await Promise.all([
      isMaintainerActor(repoPath, options.event.actor, github),
      resolveVerifiedPullRequest({
        repoPath,
        repoFullName: options.event.repo,
        prNumber: options.event.prNumber,
        ...(options.event.headSha !== undefined ? { fallbackHeadSha: options.event.headSha } : {}),
        requestedOutputs: ['reply_review_comment', 'comment'],
        github,
      }),
    ])
    const isFork = prRes._tag === 'Ok' ? prRes.value.isFork : true
    const trustTier: 'trusted' | 'untrusted' = maintainer && !isFork ? 'trusted' : 'untrusted'
    const pinnedRef = prRes._tag === 'Ok' ? prRes.value.baseSha : undefined
    const overlayRes = await fetchTrustedDefaultBranchRules({
      owner: options.event.owner,
      name: options.event.name,
      token: readTokenRes.value.token,
      ...(pinnedRef ? { ref: pinnedRef } : {}),
      apiUrl,
      fetch: fetchFn,
    })
    const overlayFiles: Record<string, string> = overlayRes._tag === 'Ok' ? overlayRes.value.files : {}
    const defaultBranch = overlayRes._tag === 'Ok' ? overlayRes.value.defaultBranch : 'main'
    const overlayJson: JsonObject = { ...overlayFiles }
    const allowedOutputs: SafeOutputType[] = ['reply_review_comment', 'comment']
    const headSha = prRes._tag === 'Ok'
      ? prRes.value.headSha
      : (options.event.headSha || (overlayRes._tag === 'Ok' && overlayRes.value.commitSha ? overlayRes.value.commitSha : '0'.repeat(40)))
    const baseRef = prRes._tag === 'Ok' ? prRes.value.baseRef : defaultBranch
    // Without the thread, the agent still answers, and that answer closes nothing.
    const thread = await readReplyThread({ github, repoPath, prNumber: options.event.prNumber, commentId: options.event.commentId, trustOptions: await appTrust(options.appAuth) })
    // The agent must read the newest code before it agrees that something is fixed.
    const lazySnapshot = prRes._tag === 'Ok'
      ? { snapshotId: `snap_wh_${fragment}`, jobId, repo: options.event.repo, refSha: headSha, ...(options.event.installationId !== undefined ? { installationId: options.event.installationId } : {}), expiresAt: now + SNAPSHOT_TTL_MS }
      : undefined

    const spec: JobSpec = {
      id: jobId,
      repo: {
        owner: options.event.owner,
        name: options.event.name,
        headSha,
        baseRef,
        prNumber: options.event.prNumber,
      },
      trigger: 'review_comment',
      trustTier,
      prompt: thread._tag === 'Ok' && thread.value
        ? replyQuestion({ repository: options.event.repo, prNumber: options.event.prNumber, thread: thread.value })
        : buildReviewReplyPrompt({
            repo: options.event.repo,
            prNumber: options.event.prNumber,
            commentId: options.event.commentId,
            commentBody: options.event.commentBody,
            ...(options.event.path !== undefined ? { path: options.event.path } : {}),
            ...(options.event.line !== undefined ? { line: options.event.line } : {}),
          }),
      ...(lazySnapshot ? { snapshotUrl: `${options.origin}/v1/snapshots/${encodeURIComponent(lazySnapshot.snapshotId)}?${new URLSearchParams({ jobId, ...(options.pool !== 'default' ? { pool: options.pool } : {}) })}` } : {}),
      backend: 'auto',
      allowedOutputs,
      limits: { timeoutSec: 300 },
      idempotencyKey: `webhook:${options.deliveryId}`,
      metadata: {
        webhookOrigin: true,
        deliveryId: options.deliveryId,
        stripTopLevelDir: true,
        trustedOverlay: overlayJson,
        commentId: options.event.commentId,
        ...(isFork ? { isFork: true } : {}),
      },
    }
    return ok({ spec, allowedOutputs, isFork, ...(lazySnapshot ? { lazySnapshot } : {}) })
  }

  // CommentCommand (plane1)
  const maintainer = await isMaintainerActor(repoPath, options.event.actor, github)
  let headSha = '0'.repeat(40)
  let baseRef = 'main'
  let baseSha: string | undefined
  let isFork = false
  let trustTier: 'trusted' | 'untrusted' = 'untrusted'
  let lazySnapshot: LazySnapshotRegistration | undefined
  let checkRunId: number | undefined
  let overlayFiles: Record<string, string> = {}
  const nestedPolicies: Record<string, string> = {}
  let changedFiles: PullRequestFile[] = []
  let compareComplete = true
  let policyCoverageComplete = true
  let prDiff: string | undefined

  if (options.event.isPr) {
    const verifiedPrRes = await resolveVerifiedPullRequest({
      repoPath,
      repoFullName: options.event.repo,
      prNumber: options.event.number,
      requestedOutputs: ['post_review', 'comment'],
      github,
    })
    if (verifiedPrRes._tag === 'Err')
      return verifiedPrRes
    const verifiedPr = verifiedPrRes.value
    headSha = verifiedPr.headSha
    baseRef = verifiedPr.baseRef
    baseSha = verifiedPr.baseSha
    isFork = verifiedPr.isFork
    // Only maintainers on same-repo PRs receive trusted execution.
    trustTier = maintainer && !isFork ? 'trusted' : 'untrusted'

    const compare = await fetchPinnedCompareFilesAndDiff({
      repoPath,
      baseSha: verifiedPr.baseSha,
      headSha: verifiedPr.headSha,
      prNumber: options.event.number,
      ...(verifiedPr.expectedChangedFiles !== undefined ? { expectedChangedFiles: verifiedPr.expectedChangedFiles } : {}),
      github,
    })
    changedFiles = compare.files
    compareComplete = compare.compareComplete
    prDiff = compare.diff
    const nestedPolicyScan = collectNestedPolicyPaths(compare.files)

    const overlayRes = await fetchTrustedDefaultBranchRules({
      owner: options.event.owner,
      name: options.event.name,
      token: readTokenRes.value.token,
      ref: verifiedPr.baseSha,
      files: [...TRUSTED_RULE_FILES, ...nestedPolicyScan.paths],
      apiUrl,
      fetch: fetchFn,
    })
    policyCoverageComplete = compare.compareComplete
      && !nestedPolicyScan.truncated
      && !nestedPolicyScan.hasUnresolvablePaths
      && overlayRes._tag === 'Ok'
      && !overlayRes.value.hadPartialErrors
      && (overlayRes.value.incompleteFiles?.length ?? 0) === 0
    const allFetched = overlayRes._tag === 'Ok' ? overlayRes.value.files : {}
    const rootRuleSet = new Set<string>(TRUSTED_RULE_FILES)
    for (const [pathKey, content] of Object.entries(allFetched)) {
      if (rootRuleSet.has(pathKey))
        overlayFiles[pathKey] = content
      else
        nestedPolicies[pathKey] = content
    }

    if (options.event.command._tag === 'Review') {
      checkRunId = await createReviewCheckRun({
        repo: options.event.repo,
        headSha,
        appAuth: options.appAuth,
        apiUrl,
        fetchFn,
      })
    }
    const snapshotId = `snap_wh_${fragment}`
    lazySnapshot = {
      snapshotId,
      jobId,
      repo: options.event.repo,
      refSha: headSha,
      ...(options.event.installationId !== undefined ? { installationId: options.event.installationId } : {}),
      expiresAt: now + SNAPSHOT_TTL_MS,
    }
  }
  else {
    const overlayRes = await fetchTrustedDefaultBranchRules({
      owner: options.event.owner,
      name: options.event.name,
      token: readTokenRes.value.token,
      apiUrl,
      fetch: fetchFn,
    })
    overlayFiles = overlayRes._tag === 'Ok' ? overlayRes.value.files : {}
    if (overlayRes._tag === 'Ok') {
      baseRef = overlayRes.value.defaultBranch
      if (overlayRes.value.commitSha)
        headSha = overlayRes.value.commitSha
    }
  }

  const overlayJson: JsonObject = { ...overlayFiles }
  const trustedPolicyYaml = overlayFiles['.pulld.yaml']
  const allowedOutputs: SafeOutputType[] = options.event.isPr && options.event.command._tag === 'Review'
    ? ['post_review', 'comment']
    : ['comment']
  const snapParams = new URLSearchParams({ jobId })
  if (options.pool !== 'default')
    snapParams.set('pool', options.pool)

  const spec: JobSpec = {
    id: jobId,
    repo: {
      owner: options.event.owner,
      name: options.event.name,
      headSha,
      baseRef,
      ...(options.event.isPr ? { prNumber: options.event.number } : { issueNumber: options.event.number }),
    },
    trigger: 'issue_comment',
    trustTier,
    prompt: `Handle @pulld command "${options.event.command._tag}" requested by @${options.event.actor} on ${options.event.repo}#${options.event.number}.\n\nComment:\n${options.event.commentBody.slice(0, 4000)}`,
    ...(lazySnapshot ? { snapshotUrl: `${options.origin}/v1/snapshots/${encodeURIComponent(lazySnapshot.snapshotId)}?${snapParams.toString()}` } : {}),
    backend: 'auto',
    allowedOutputs,
    limits: { timeoutSec: 300 },
    idempotencyKey: `webhook:${options.deliveryId}`,
    metadata: {
      webhookOrigin: true,
      deliveryId: options.deliveryId,
      stripTopLevelDir: true,
      trustedOverlay: overlayJson,
      ...(baseSha !== undefined ? { baseSha } : {}),
      ...(prDiff !== undefined ? { prDiff } : {}),
      ...(checkRunId !== undefined ? { checkRunId } : {}),
      ...(isFork ? { isFork: true } : {}),
    },
  }

  return ok({
    spec,
    allowedOutputs,
    ...(checkRunId !== undefined ? { checkRunId } : {}),
    isFork,
    ...(baseSha !== undefined ? { baseSha } : {}),
    ...(trustedPolicyYaml !== undefined ? { trustedPolicyYaml } : {}),
    ...(Object.keys(nestedPolicies).length > 0 ? { nestedPolicies } : {}),
    ...(changedFiles.length > 0 ? { changedFiles } : {}),
    compareComplete,
    policyCoverageComplete,
    ...(lazySnapshot ? { lazySnapshot } : {}),
  })
}

function unwrapGraphqlResponse(raw: unknown): Result<Record<string, unknown> | null, TaskFailure> {
  const payload = githubObject(raw)
  if (!payload)
    return ok(null)
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    const messages = payload.errors
      .map(githubObject)
      .map(item => (typeof item?.message === 'string' ? item.message.trim() : ''))
      .filter(Boolean)
    return err({ _tag: 'Permanent', message: `GitHub GraphQL error: ${messages.join('; ') || 'unknown'}.` })
  }
  if ('data' in payload)
    return ok(githubObject(payload.data))
  return ok(payload)
}

/**
 * Publishes SafeOutput proposals for a completed Plane 1 webhook job directly via
 * `publisher/review.ts` and `publisher/issue.ts` using the GitHub App installation token
 * (no `child_process` or `publisher/patch.ts` dependency).
 */
type PostReviewProposal = Extract<SafeOutputProposal, { type: 'post_review' }>

const VISION_FIT_STRICTER_RANK: Record<NonNullable<PostReviewProposal['visionFit']>, number> = {
  Aligned: 0,
  Reconsider: 1,
  Misaligned: 2,
}

const SCOPE_FIT_STRICTER_RANK: Record<NonNullable<PostReviewProposal['scopeFit']>, number> = {
  Focused: 0,
  BatchedFollowUp: 1,
  ScopeCreep: 2,
  WrongPremise: 3,
}

function combineReviewProposals(proposals: readonly PostReviewProposal[]): PostReviewProposal {
  if (proposals.length === 1)
    return proposals[0]!

  let combinedFindings: NonNullable<PostReviewProposal['findings']> = []
  const combinedComments: NonNullable<PostReviewProposal['comments']> = []
  const seenComments = new Set<string>()
  const bodyParts: string[] = []
  const seenBodies = new Set<string>()

  let hasRequestChanges = false
  let allApprove = true
  let strictestVisionFit: PostReviewProposal['visionFit']
  let strictestScopeFit: PostReviewProposal['scopeFit']
  let strictestWorth: PostReviewProposal['worth']
  let lowestValue: number | undefined

  for (const proposal of proposals) {
    if (proposal.findings && proposal.findings.length > 0)
      combinedFindings = mergeFindingsPreferringStricter(combinedFindings, proposal.findings).findings
    if (proposal.comments) {
      for (const comment of proposal.comments) {
        const key = `${comment.path}:${comment.line}:${comment.body.trim()}`
        if (!seenComments.has(key)) {
          seenComments.add(key)
          combinedComments.push(comment)
        }
      }
    }
    const trimmedBody = proposal.body.trim()
    if (trimmedBody && !seenBodies.has(trimmedBody)) {
      seenBodies.add(trimmedBody)
      bodyParts.push(trimmedBody)
    }
    if (proposal.event === 'REQUEST_CHANGES')
      hasRequestChanges = true
    if (proposal.event !== 'APPROVE')
      allApprove = false
    if (
      proposal.visionFit !== undefined
      && (strictestVisionFit === undefined || VISION_FIT_STRICTER_RANK[proposal.visionFit] > VISION_FIT_STRICTER_RANK[strictestVisionFit])
    ) {
      strictestVisionFit = proposal.visionFit
    }
    if (
      proposal.scopeFit !== undefined
      && (strictestScopeFit === undefined || SCOPE_FIT_STRICTER_RANK[proposal.scopeFit] > SCOPE_FIT_STRICTER_RANK[strictestScopeFit])
    ) {
      strictestScopeFit = proposal.scopeFit
    }
    if (
      proposal.worth !== undefined
      && (strictestWorth === undefined || proposal.worth < strictestWorth)
    ) {
      strictestWorth = proposal.worth
    }
    if (typeof proposal.value === 'number' && Number.isFinite(proposal.value))
      lowestValue = lowestValue === undefined ? proposal.value : Math.min(lowestValue, proposal.value)
  }

  const hasBlocking = combinedFindings.some(f => isBlockingFinding(f))
  const event: PostReviewProposal['event'] = (hasRequestChanges || hasBlocking)
    ? 'REQUEST_CHANGES'
    : allApprove
      ? 'APPROVE'
      : 'COMMENT'

  const { findings: _findings, ...base } = proposals[0]!
  // Every review can answer about an earlier problem. The most careful answer wins later.
  const answered = proposals.filter(proposal => proposal.priorChecks !== undefined)
  return {
    ...base,
    ...(answered.length > 0 ? { priorChecks: answered.flatMap(proposal => proposal.priorChecks!) } : {}),
    event,
    body: bodyParts.join('\n\n') || base.body,
    comments: combinedComments,
    // Without any list, an empty one would claim that nothing was found.
    ...(proposals.some(proposal => proposal.findings) ? { findings: combinedFindings } : {}),
    ...(strictestVisionFit !== undefined ? { visionFit: strictestVisionFit } : {}),
    ...(strictestScopeFit !== undefined ? { scopeFit: strictestScopeFit } : {}),
    ...(strictestWorth !== undefined ? { worth: strictestWorth } : {}),
    ...(lowestValue !== undefined ? { value: lowestValue } : {}),
  }
}

type PrCiEvidence = Awaited<ReturnType<typeof fetchPrCiEvidenceWorker>>

/** What the checks say to a person, without the optional ones, and if every check passed. Only the last answer may turn on auto-merge. */
function judgeCi(
  evidence: PrCiEvidence,
  requiredContexts: AdvisoryRequiredContextsRead,
  optionalChecks: readonly string[] | undefined,
  exempt: Pick<Parameters<typeof evaluateHeadCiStatus>[0], 'exemptCheckRunId' | 'exemptCheckRunAppId'> = {},
) {
  const evaluate = (checks: Pick<PrCiEvidence, 'checkRuns' | 'commitStatuses'>) =>
    evaluateHeadCiStatus({ ...checks, requiredContexts, readComplete: evidence.readComplete, ...exempt })
  const counted = leaveOutOptional(evidence, optionalChecks, requiredContexts)
  const ci = evaluate(counted)
  const all = counted.optional.length > 0 ? evaluate(evidence) : ci
  const isKnown = evidence.readComplete && requiredContexts._tag === 'Known'
  const ciStatus = ci.status === 'failed'
    ? 'failing' as const
    : !isKnown || ci.status === 'pending' ? 'pending' as const : ci.hasExternalCi ? 'passing' as const : 'missing' as const
  return { ci, ciStatus, everyCheckPassed: isKnown && all.status === 'passed' && all.hasExternalCi, evidence: { ...counted, readComplete: evidence.readComplete } }
}

async function evaluateFreshPrRevisionAndCi(options: {
  repoPath: string
  prNumber: number
  expectedHeadSha: string
  expectedBaseRef: string
  expectedBaseSha?: string
  expectedMergeCommitSha?: string
  exemptCheckRunId?: number
  exemptCheckRunAppId?: number
  reviewCheckRunId?: number
  reviewCheckAppId?: number
  optionalChecks: readonly string[] | undefined
  github: GitHubRestHelper
}): Promise<
  | { _tag: 'Stale' }
  | ReturnType<typeof judgeCi> & {
    _tag: 'Current'
    requiredContexts: AdvisoryRequiredContextsRead
    readComplete: boolean
  }
> {
  const stillCurrent = await revalidatePrRevisionBeforeReady({
    repoPath: options.repoPath,
    prNumber: options.prNumber,
    expectedHeadSha: options.expectedHeadSha,
    expectedBaseRef: options.expectedBaseRef,
    ...(options.expectedBaseSha !== undefined ? { expectedBaseSha: options.expectedBaseSha } : {}),
    ...(options.expectedMergeCommitSha !== undefined ? { expectedMergeCommitSha: options.expectedMergeCommitSha } : {}),
    github: options.github,
  })
  if (!stillCurrent)
    return { _tag: 'Stale' }

  const [requiredContexts, headEvidence] = await Promise.all([
    fetchRequiredContextsWorker(options.repoPath, options.expectedBaseRef, options.github),
    fetchPrCiEvidenceWorker(options.repoPath, options.expectedHeadSha, options.expectedMergeCommitSha, options.github, {
      ...(options.reviewCheckRunId !== undefined ? { reviewCheckRunId: options.reviewCheckRunId } : {}),
      ...(options.reviewCheckAppId !== undefined ? { reviewCheckAppId: options.reviewCheckAppId } : {}),
    }),
  ])

  return {
    _tag: 'Current',
    ...judgeCi(headEvidence, requiredContexts, options.optionalChecks, {
      ...(options.exemptCheckRunId !== undefined ? { exemptCheckRunId: options.exemptCheckRunId } : {}),
      ...(options.exemptCheckRunAppId !== undefined ? { exemptCheckRunAppId: options.exemptCheckRunAppId } : {}),
    }),
    requiredContexts,
    readComplete: headEvidence.readComplete,
  }
}

export async function publishWebhookJobOutputs(options: {
  record: WebhookJobRecord
  proposals: readonly SafeOutputProposal[]
  /** The daemon knows the question about earlier problems. */
  checksEarlier: boolean
  status: 'succeeded' | 'failed' | 'cancelled'
  message?: string
  appAuth: GitHubAppAuth
  autoMergePaused: boolean
  licenseKey?: string
  licensePublicKeyPem?: string
  apiUrl?: string
  fetch?: typeof globalThis.fetch
}): Promise<Result<PublishedOutput[], TaskFailure>> {
  const parsedRepo = parseRepositoryName(options.record.repo)
  if (parsedRepo._tag === 'Err')
    return parsedRepo

  const fetchFn = options.fetch ?? globalThis.fetch
  const apiUrl = (options.apiUrl?.trim() || DEFAULT_API_URL).replace(/\/+$/, '')

  const github = createGitHubRestHelper({
    repository: options.record.repo,
    appAuth: options.appAuth,
    apiUrl,
    fetch: fetchFn,
  })

  const changedFiles = options.record.changedFiles ?? []
  const effectivePolicy = await resolveEffectiveWebhookPolicy(
    options.record.trustedPolicyYaml,
    options.record.nestedPolicies,
    changedFiles,
  )
  const compareComplete = options.record.compareComplete !== false
  const policyCoverageComplete = options.record.policyCoverageComplete !== false
  const fullCoverageComplete = compareComplete && policyCoverageComplete
  const isLargeChange = options.record.isLargeChange === true
  const floor = evaluateMergeRiskFloor(changedFiles, effectivePolicy.policy.mergeRisk, {
    extraProtectedPaths: effectivePolicy.protectedPaths,
  })
  const securityDecision = shouldRunDedicatedSecurityPass({
    reviewers: effectivePolicy.policy.reviewers,
    files: changedFiles,
    floor,
    isAutoMergeCandidate: effectivePolicy.valid && effectivePolicy.autoMergeEnabled && fullCoverageComplete && !isLargeChange && !options.record.isFork && !options.autoMergePaused,
    isExternalFork: options.record.isFork,
    protectedPaths: effectivePolicy.protectedPaths,
  })
  const securityPassPending = securityDecision._tag === 'Run' && options.record.securityPassCompleted !== true

  const repoPath = `/repos/${encodeURIComponent(parsedRepo.value.owner)}/${encodeURIComponent(parsedRepo.value.name)}`

  // Stale-revision guard: verify the pull request still matches the reviewed head SHA, base ref, and base SHA.
  let existingPrStatusLabels: PulldStatusLabel[] | undefined
  let liveMergeCommitSha: string | undefined
  let liveRevisionVerified = true
  let livePull: Record<string, unknown> | null = null
  if (options.record.prNumber !== undefined && options.record.headSha) {
    const livePrRes = await github.request('read', `${repoPath}/pulls/${options.record.prNumber}`)
    if (livePrRes._tag === 'Ok') {
      const livePr = githubObject(livePrRes.value.data)
      livePull = livePr
      const rawLiveHead = githubObject(livePr?.head)?.sha
      const liveHeadSha = typeof rawLiveHead === 'string' && FULL_SHA_PATTERN.test(rawLiveHead.trim())
        ? rawLiveHead.trim()
        : undefined
      const rawLiveMerge = livePr?.merge_commit_sha
      liveMergeCommitSha = typeof rawLiveMerge === 'string' && FULL_SHA_PATTERN.test(rawLiveMerge.trim())
        ? rawLiveMerge.trim()
        : undefined
      const liveBaseObj = githubObject(livePr?.base)
      const rawLiveBaseRef = liveBaseObj?.ref
      const liveBaseRef = typeof rawLiveBaseRef === 'string' && rawLiveBaseRef.trim().length > 0
        ? rawLiveBaseRef.trim()
        : undefined
      const rawLiveBaseSha = liveBaseObj?.sha
      const liveBaseSha = typeof rawLiveBaseSha === 'string' && FULL_SHA_PATTERN.test(rawLiveBaseSha.trim())
        ? rawLiveBaseSha.trim()
        : undefined

      let staleReason: string | undefined
      if (liveHeadSha && liveHeadSha.toLowerCase() !== options.record.headSha.toLowerCase()) {
        staleReason = `Pull request #${options.record.prNumber} moved from ${options.record.headSha.slice(0, 7)} to ${liveHeadSha.slice(0, 7)}. Stale review outputs were discarded.`
      }
      else if (
        options.record.baseRef
        && liveBaseRef
        && liveBaseRef !== options.record.baseRef.trim()
      ) {
        staleReason = `Pull request #${options.record.prNumber} retargeted from ${options.record.baseRef} to ${liveBaseRef}. Stale review outputs were discarded.`
      }
      else if (
        options.record.baseSha
        && liveBaseSha
        && liveBaseSha.toLowerCase() !== options.record.baseSha.toLowerCase()
      ) {
        staleReason = `Pull request #${options.record.prNumber} base commit changed from ${options.record.baseSha.slice(0, 7)} to ${liveBaseSha.slice(0, 7)}. Stale review outputs were discarded.`
      }

      // The answer to a person holds on every commit. "Fixed" is checked against the newest one on its own.
      if (staleReason !== undefined && !options.record.replyTo) {
        if (options.record.checkRunId !== undefined) {
          await completeReviewCheckRun({
            repo: options.record.repo,
            checkRunId: options.record.checkRunId,
            conclusion: 'cancelled',
            title: '⚪ Review superseded',
            summary: staleReason,
            appAuth: options.appAuth,
            apiUrl,
            fetchFn,
          })
        }
        return ok([])
      }

      if (
        !liveHeadSha
        || (options.record.baseRef !== undefined && !liveBaseRef)
        || (options.record.baseSha !== undefined && !liveBaseSha)
      ) {
        liveRevisionVerified = false
      }

      if (Array.isArray(livePr?.labels)) {
        existingPrStatusLabels = livePr.labels
          .map(githubObject)
          .map(l => (typeof l?.name === 'string' ? l.name.toLowerCase() : ''))
          .filter(isStatusLabel)
      }
    }
    else {
      liveRevisionVerified = false
    }
  }

  const coverageAndRevisionVerified = fullCoverageComplete && liveRevisionVerified

  const allowedSet = new Set<SafeOutputType>(options.record.allowedOutputs)
  if (
    options.record.isFork
    || options.autoMergePaused
    || !coverageAndRevisionVerified
    || isLargeChange
    || !effectivePolicy.valid
    || !effectivePolicy.autoMergeEnabled
    || securityPassPending
  ) {
    allowedSet.delete('enable_auto_merge')
  }
  // Plane 1 Worker never executes local git patch publication.
  allowedSet.delete('propose_patch')

  const allowedTargetNumbers = [
    ...(options.record.prNumber !== undefined ? [options.record.prNumber] : []),
    ...(options.record.issueNumber !== undefined ? [options.record.issueNumber] : []),
  ]

  const privateDetails = [
    ...(options.licenseKey?.trim() ? [options.licenseKey.trim()] : []),
    ...(effectivePolicy.valid && effectivePolicy.licenseKey ? [effectivePolicy.licenseKey] : []),
  ]

  const publisherOptions: SafePublisherOptions = {
    ...(options.checksEarlier ? {} : { outdatedReviewer: true }),
    ...(isLargeChange ? { notRead: describeUnprovenRead('reviewer', []) } : {}),
    renames: readRenames(options.record.changedFiles, undefined),
    repository: options.record.repo,
    allowedOutputs: [...allowedSet],
    appAuth: options.appAuth,
    ...resolveBranding(options, effectivePolicy),
    ...(privateDetails.length > 0 ? { privateDetails } : {}),
    ...(allowedTargetNumbers.length > 0 ? { allowedTargetNumbers } : {}),
    ...(options.record.baseRef ? { baseRef: options.record.baseRef, baseRefIsLiteralBranch: true } : {}),
    ...(options.record.baseSha ? { baseSha: options.record.baseSha, reviewedBaseSha: options.record.baseSha } : {}),
    ...(options.record.headSha ? { headSha: options.record.headSha } : {}),
    ...(options.record.replyTo ? { replyTo: options.record.replyTo } : {}),
    reviewContext: reviewContext({
      source: 'GitHub App',
      head: options.record.headSha,
      base: options.record.baseSha,
      files: options.record.changedFiles,
      rules: options.record.ruleFiles,
      policies: effectivePolicy.sourcePolicyFiles,
      limitations: [
        ...(!compareComplete ? ['Partial comparison'] : []),
        ...(!policyCoverageComplete || !effectivePolicy.valid ? ['Base policy incomplete'] : []),
      ],
    }),
    remembers: !options.record.isFork,
    mergeRiskPolicy: effectivePolicy.policy.mergeRisk,
    ...(effectivePolicy.protectedPaths.length > 0 ? { protectedPaths: effectivePolicy.protectedPaths } : {}),
    jobId: options.record.jobId,
    apiUrl,
    fetch: fetchFn,
  }

  let cachedTrustOptions: TrustedStateAuthorOptions | undefined
  const resolveTrustOptions = async (signal?: AbortSignal): Promise<TrustedStateAuthorOptions> => cachedTrustOptions ??= await appTrust(options.appAuth, signal)

  const githubGraphql = async (
    access: GitHubAccess,
    query: string,
    variables?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Result<Record<string, unknown> | null, TaskFailure>> => {
    const res = await github.request(access, '/graphql', {
      method: 'POST',
      body: variables === undefined ? { query } : { query, variables },
      signal,
    })
    if (res._tag === 'Err')
      return res
    return unwrapGraphqlResponse(res.value.data)
  }

  const ctx: PublisherContext = {
    options: publisherOptions,
    owner: parsedRepo.value.owner,
    name: parsedRepo.value.name,
    repoPath,
    marker: formatIdempotencyMarker(`job-${options.record.jobId}`),
    github,
    githubGraphql,
    resolveTrustOptions,
    publishedBranchAliases: new Map(),
    publishedLocalBranches: new Set(),
  }

  const published: PublishedOutput[] = []
  /** What people closed on this pull request. */
  let closed: ClosedFinding[] = []
  /** A problem of an earlier review that nobody cleared. */
  let openBlocker = false
  let hasBlockingFindings = false
  /** The review holds the merge for more than its problems, so nobody can close that. */
  let rejectsChange = false
  let publishedPostReview = false
  /** Nobody checked an earlier blocker on this commit, so nothing here may call it ready. */
  let uncheckedBlocker = false
  /** A finished review that GitHub did not take. Our check shows it. */
  let unposted: string | undefined
  /** The first line of the comment, and the result behind it. The check and the label say the same. */
  let shown: Extract<PublishedOutput, { type: 'post_review' }> | undefined
  let primaryReviewProposal: Extract<SafeOutputProposal, { type: 'post_review' }> | undefined
  let preCiStatus: 'passing' | 'failing' | 'missing' | 'pending' = 'pending'
  let preCiChecked = false
  /** What GitHub said about each check. The status alone is too careful for a person: "pending" can also mean that there is no check. */
  let checkEvidence: ReturnType<typeof judgeCi>['evidence'] | undefined
  let writeFailure: TaskFailure | undefined
  const deferredAutoMerge: Array<Extract<SafeOutputProposal, { type: 'enable_auto_merge' }>> = []

  const isAuthorizedTargetPr = (prNumber: number): boolean =>
    options.record.prNumber !== undefined
      ? prNumber === options.record.prNumber
      : (allowedTargetNumbers.length === 0 || allowedTargetNumbers.includes(prNumber))

  // Read live external CI status BEFORE rendering the overview comment or Review Check Run so
  // neither Ready nor Check Run success is ever published while required checks are pending, missing, or failing.
  // A legacy daemon can send a conflicting verdict in a disabled output. Then only the reviews still count, and each one is partial.
  const readable = options.proposals.filter(proposal => !containsNestedProposals(proposal))
  const nestedVerdict = readable.length < options.proposals.length
  const hasReviewProposal = readable.some(p =>
    p.type === 'post_review'
    && allowedSet.has('post_review')
    && isAuthorizedTargetPr(p.prNumber)
    && hasAnswer(p),
  )
  const isWhole = options.status === 'succeeded' && !nestedVerdict
  const proposals = isWhole ? options.proposals : hasReviewProposal ? readable.filter(({ type }) => type === 'post_review') : []
  if (hasReviewProposal && options.record.prNumber !== undefined && options.record.headSha && options.record.baseRef) {
    const [preRequiredContexts, preHeadEvidence] = await Promise.all([
      fetchRequiredContextsWorker(repoPath, options.record.baseRef, github),
      fetchPrCiEvidenceWorker(repoPath, options.record.headSha, liveMergeCommitSha, github, {
        ...(options.record.checkRunId !== undefined
          ? { reviewCheckRunId: options.record.checkRunId, reviewCheckAppId: options.appAuth.appId }
          : {}),
      }),
    ])
    // Exempt ONLY the exact in-progress review check run by checkRunId (and appId) during preflight CI,
    // never by name string so another app's required check can never be silently exempted.
    const preCi = judgeCi(preHeadEvidence, preRequiredContexts, effectivePolicy.optionalChecks, options.record.checkRunId !== undefined
      ? { exemptCheckRunId: options.record.checkRunId, exemptCheckRunAppId: options.appAuth.appId }
      : {})
    preCiChecked = true
    checkEvidence = preCi.evidence
    preCiStatus = preCi.ciStatus
  }

  const evaluateProposalAssessment = (
    proposal: Extract<SafeOutputProposal, { type: 'post_review' }>,
    ciStatus: 'passing' | 'failing' | 'missing' | 'pending',
  ): PullRequestAssessment => {
    const blockingCount = proposal.findings?.filter(f => isBlockingFinding(f)).length ?? 0
    const resolvedVal = resolvePullRequestValue({
      ...(proposal.value !== undefined ? { value: proposal.value } : {}),
      ...(proposal.valueSignals !== undefined ? { valueSignals: proposal.valueSignals } : {}),
      ...(proposal.worth !== undefined ? { worth: proposal.worth } : {}),
      ...(proposal.visionFit !== undefined ? { visionFit: proposal.visionFit } : {}),
      ...(proposal.scopeFit !== undefined ? { scopeFit: proposal.scopeFit } : {}),
      blockingFindings: blockingCount,
      isProseOnly: floor.isProseOnly,
    })
    return assessPullRequest({
      value: resolvedVal.value,
      ...(proposal.valueSignals !== undefined ? { valueSignals: proposal.valueSignals } : {}),
      ...(proposal.worth !== undefined ? { worth: proposal.worth } : {}),
      ...(proposal.visionFit !== undefined ? { visionFit: proposal.visionFit } : {}),
      ...(proposal.scopeFit !== undefined ? { scopeFit: proposal.scopeFit } : {}),
      floor,
      ciStatus,
      coverage: coverageAndRevisionVerified ? 'complete' : 'incomplete',
      isProseOnly: floor.isProseOnly,
      ...(proposal.findings !== undefined ? { findings: proposal.findings } : {}),
      mergeProofEligible: !securityPassPending && coverageAndRevisionVerified && !isLargeChange,
      isFork: options.record.isFork,
      isUntrustedAuthor: options.record.isFork,
      policy: effectivePolicy.policy,
    })
  }

  let revisionMovedDuringPublish = false
  /** What this review lacks. Such a review is never Ready, and it closes no earlier problem. */
  const missing: Missing[] = [
    ...(securityPassPending && securityDecision._tag === 'Run' ? [{ part: 'security check' as const, why: `Dedicated security review is required (${securityDecision.reasons.join('; ')}). Ready and auto-merge are withheld.` }] : []),
    ...(compareComplete ? [] : [{ part: 'change' as const, why: 'Pull request diff was truncated or incomplete. Ready and auto-merge are withheld.' }]),
    ...(policyCoverageComplete ? [] : [{ part: 'settings' as const, why: 'Nested policy coverage was incomplete across touched directories. Ready and auto-merge are withheld.' }]),
    ...(liveRevisionVerified ? [] : [{ part: 'commit' as const, why: 'Could not verify the live pull request head and base revision. Ready and auto-merge are withheld.' }]),
  ]
  const unreadParts: string[] = []
  /** The reviewer wrote some of these words, so they must not ping a person or show a secret. */
  const missAnswer = (words: string | undefined) => {
    for (const why of readUnreadParts(words, options.record.repo)) {
      if (!unreadParts.includes(why))
        unreadParts.push(why)
    }
  }

  /** What this review could not see. The comment says so, and no other reason may hide it. */
  const findReviewGap = (): SafePublisherOptions['riskFlag'] => {
    if (!compareComplete) {
      return {
        kind: 'review',
        label: 'incomplete diff coverage',
        reason: 'GitHub did not send the whole change.',
      }
    }
    if (!policyCoverageComplete) {
      return {
        kind: 'review',
        label: 'incomplete policy coverage',
        reason: 'Some settings in `.pulld.yaml` could not be read.',
      }
    }
    if (!liveRevisionVerified) {
      return {
        kind: 'review',
        label: 'unverified pull request revision',
        reason: 'We could not confirm that this is the newest commit. Run the review again.',
      }
    }
    return undefined
  }

  const computeReviewRiskFlag = (review: PostReviewProposal): SafePublisherOptions['riskFlag'] => {
    if (securityPassPending && securityDecision._tag === 'Run') {
      return {
        kind: floor.easeFloor <= effectivePolicy.policy.delicateMaxEase ? 'delicate' : 'review',
        label: 'security pass pending',
        reason: `Dedicated security review required (${securityDecision.reasons.join('; ')}).`,
      }
    }
    const gap = findReviewGap()
    if (gap)
      return gap
    // The comment names this in a line of its own, so it hides none of the reasons above.
    if (isLargeChange)
      return { kind: 'review', label: unreadParts.length > 0 ? 'partial review' : 'large change' }
    if (closedBlockers(closed).length > 0)
      return { kind: 'review', label: 'closed problem' }
    if (review.findings && hasAdvisoryFindingRisk(review.findings))
      return { kind: 'review', label: 'advisory findings' }
    // The checks say nothing about the review, and they can run again. The comment and the label take their result.
    const { verdict } = evaluateProposalAssessment(review, 'passing')
    if (verdict !== 'Delicate' && verdict !== 'Review' && verdict !== 'Unproven')
      return undefined
    if (options.record.isFork && !floor.reasons[0])
      return { kind: 'review', label: 'fork PR' }
    return { kind: verdict === 'Delicate' ? 'delicate' : 'review', label: verdict.toLowerCase(), ...(floor.reasons[0] ? { reason: floor.reasons[0] } : {}) }
  }

  if (options.status === 'succeeded' || hasReviewProposal) {
    if (nestedVerdict)
      missAnswer('Another part of the answer could not be read.')
    if (options.status !== 'succeeded')
      missAnswer('The run stopped after this answer.')
    const validReviewProposals: PostReviewProposal[] = []
    const nonReviewProposals: Exclude<SafeOutputProposal, PostReviewProposal | Extract<SafeOutputProposal, { type: 'enable_auto_merge' }>>[] = []

    for (const rawProposal of proposals) {
      if (!allowedSet.has(rawProposal.type))
        continue
      const scrubbed = scrubProposal(rawProposal)
      // Enforce target PR / issue ownership BEFORE scoring or deferring any proposal.
      if (
        (scrubbed.type === 'post_review'
          || scrubbed.type === 'enable_auto_merge'
          || scrubbed.type === 'reply_review_comment'
          || scrubbed.type === 'update_pr')
        && !isAuthorizedTargetPr(scrubbed.prNumber)
      ) {
        continue
      }
      if (
        (scrubbed.type === 'comment' || scrubbed.type === 'set_labels')
        && allowedTargetNumbers.length > 0
        && !allowedTargetNumbers.includes(scrubbed.number)
      ) {
        continue
      }
      if (
        scrubbed.type === 'triage_issue'
        && allowedTargetNumbers.length > 0
        && !allowedTargetNumbers.includes(scrubbed.issueNumber)
      ) {
        continue
      }
      if (scrubbed.type === 'enable_auto_merge') {
        deferredAutoMerge.push(scrubbed)
        continue
      }
      if (scrubbed.type === 'post_review') {
        if (!hasAnswer(scrubbed)) {
          missAnswer('Another part of the answer could not be read.')
          continue
        }
        // The mark also sets the event, and nothing may read that as a request for changes.
        const { review, reason } = takePartialMark(scrubbed)
        missAnswer(reason)
        validReviewProposals.push(review)
        continue
      }
      nonReviewProposals.push(scrubbed)
    }

    // Combine ALL valid `post_review` proposals into ONE canonical review before publishing so
    // a later clean proposal can never clear or overwrite an earlier blocking review.
    if (validReviewProposals.length > 0) {
      const { prNumber } = options.record
      // Read now, because a person can reply while the review runs.
      if (prNumber !== undefined) {
        const trustOptions = await resolveTrustOptions()
        const [earlier, threads] = await Promise.all([
          readEarlierComment(github, repoPath, prNumber, trustOptions),
          readReviewThreads((query, variables) => githubGraphql('review', query, variables), { owner: ctx.owner, name: ctx.name, number: prNumber }),
        ])
        closed = earlier ? readClosed({ threads, comments: earlier.own, trustOptions }) : []
        const review = readFinishedReview(earlier?.body ?? '')
        const recalled = recallProblems({ review, threads, trustOptions, ...(publisherOptions.renames ? { renames: publisherOptions.renames } : {}) })
        openBlocker = earlier
          ? hasOpenBlocker({ review, ...recalled, dismissed: new Set(closed.map(({ id }) => id)) })
          : existingPrStatusLabels?.includes('pulld:blocked') === true
      }
      if (prNumber !== undefined && validReviewProposals.some(({ findings }) => findings?.some(({ memory }) => memory))) {
        const memories = await readMemories({ github, graphql: askWith(github), repoPath, owner: ctx.owner, name: ctx.name, prNumber, trustOptions: await resolveTrustOptions() })
        if (memories._tag === 'Ok')
          publisherOptions.memories = memories.value
      }
      const dismissed = new Set(closed.map(({ id }) => id))
      if (dismissed.size > 0)
        Object.assign(publisherOptions, { dismissedFingerprints: dismissed, closed })
      const reviews = await Promise.all(validReviewProposals.map(review => leaveOutClosed(github, repoPath, options.record.headSha, review, closed)))
      rejectsChange = reviews.some(asksWithoutProblem)
      const combinedReview = combineReviewProposals(reviews)
      for (const review of reviews.filter(review => !review.findings))
        missAnswer(combinedReview.findings ? `A part of the answer has no list of problems. ${quoteAnswer(review)}` : 'The reviewer gave no list of problems.')
      let effectiveCiChecked = preCiChecked
      let effectiveCiStatus = preCiStatus

      let assessment = evaluateProposalAssessment(combinedReview, effectiveCiChecked ? effectiveCiStatus : 'pending')
      const blocksByFinding = combinedReview.findings?.some(f => isBlockingFinding(f)) === true
      const blocksByDecision = combinedReview.event === 'REQUEST_CHANGES'
        || combinedReview.visionFit === 'Misaligned'
        || combinedReview.scopeFit === 'WrongPremise'
        || assessment.verdict === 'Blocked'
        || assessment.verdict === 'Reject'
      if (blocksByFinding || blocksByDecision)
        hasBlockingFindings = true
      // The scores can reject a change too. A named problem hides that, so this asks what is left without one.
      rejectsChange ||= evaluateProposalAssessment({ ...combinedReview, findings: combinedReview.findings?.filter(finding => !isBlockingFinding(finding)) ?? [] }, 'passing').verdict === 'Reject'

      let reviewRiskFlag = computeReviewRiskFlag(combinedReview)

      // Before publishing a Ready (unflagged, non-blocking) review overview, revalidate BOTH the
      // live PR revision AND live required CI evidence so stale/regressed CI never renders Ready.
      if (
        !hasBlockingFindings
        && reviewRiskFlag === undefined
        && options.record.prNumber !== undefined
        && options.record.headSha !== undefined
        && options.record.baseRef !== undefined
      ) {
        const fresh = await evaluateFreshPrRevisionAndCi({
          repoPath,
          optionalChecks: effectivePolicy.optionalChecks,
          prNumber: options.record.prNumber,
          expectedHeadSha: options.record.headSha,
          expectedBaseRef: options.record.baseRef,
          ...(options.record.baseSha !== undefined ? { expectedBaseSha: options.record.baseSha } : {}),
          ...(liveMergeCommitSha !== undefined ? { expectedMergeCommitSha: liveMergeCommitSha } : {}),
          ...(options.record.checkRunId !== undefined
            ? {
                exemptCheckRunId: options.record.checkRunId,
                exemptCheckRunAppId: options.appAuth.appId,
                reviewCheckRunId: options.record.checkRunId,
                reviewCheckAppId: options.appAuth.appId,
              }
            : {}),
          github,
        })
        if (fresh._tag === 'Stale') {
          revisionMovedDuringPublish = true
        }
        else {
          effectiveCiChecked = true
          effectiveCiStatus = fresh.ciStatus
          preCiChecked = true
          preCiStatus = fresh.ciStatus
          checkEvidence = fresh.evidence
          assessment = evaluateProposalAssessment(combinedReview, effectiveCiStatus)
          reviewRiskFlag = computeReviewRiskFlag(combinedReview)
        }
      }

      if (!revisionMovedDuringPublish) {
        const clampedReview: PostReviewProposal = (
          hasBlockingFindings
          || securityPassPending
          || !coverageAndRevisionVerified
          || unreadParts.length > 0
          || (effectiveCiChecked && effectiveCiStatus !== 'passing')
        ) && combinedReview.event === 'APPROVE'
          ? { ...combinedReview, event: hasBlockingFindings ? 'REQUEST_CHANGES' : 'COMMENT' }
          : combinedReview

        primaryReviewProposal = clampedReview

        if (allowedTargetNumbers.length === 0 || allowedTargetNumbers.includes(clampedReview.prNumber)) {
          const checks = checkEvidence && reportChecks(effectiveCiStatus, { ...checkEvidence, checkRuns: checkEvidence.checkRuns.filter(run => run.appId !== options.appAuth.appId) })
          const partial = unreadParts.length > 0
            ? { reason: PARTIAL_ANSWER_REASON, unreadParts, ...(options.record.headSha !== undefined ? { failedCommit: options.record.headSha } : {}) }
            : undefined
          const skip = livePull && effectivePolicy.valid ? await decideSkip(livePull, { owner: parsedRepo.value.owner, repoPath, github }, { allowed: effectivePolicy.allowSkipReview, floor }) : undefined
          // The checks can still run now, so this asks what happens when they pass.
          const passed = evaluateProposalAssessment(clampedReview, 'passing')
          const wantsAutoMerge = deferredAutoMerge.length > 0 && !options.autoMergePaused && effectivePolicy.valid && effectivePolicy.autoMergeEnabled && passed.verdict === 'Fast' && passed.fastEligible
          const reviewCtx: PublisherContext = {
            ...ctx,
            options: {
              ...ctx.options,
              ...(reviewRiskFlag ? { riskFlag: reviewRiskFlag } : {}),
              facts: {
                files: options.record.changedFiles?.length ?? 0,
                ...(skip?._tag === 'Refused' ? { skipRefused: skip.why } : {}),
                gap: findReviewGap()?.reason,
                ...(securityPassPending ? { security: { state: 'not run' as const, cause: `${/`[^`]+`/.test(floor.reasons[0] ?? '') ? `A change to ${/`[^`]+`/.exec(floor.reasons[0]!)![0]}` : 'This change'} needs one, and the App does not run it. So the review check does not pass.` } } : {}),
                ...(isLargeChange ? { unproven: describeUnprovenRead('reviewer', []) } : {}),
                // The label asks a person to look, or waits, when no check passed. So the text is not green either.
                ...(checkEvidence ? { checks: checks ?? { state: checkEvidence.readComplete ? 'none' as const : 'unread' as const, ...(checkEvidence.optional.length > 0 ? { optional: checkEvidence.optional } : {}) } } : {}),
              },
              ...(partial ? { partial, keepEarlierBlocker: true } : {}),
              ...(wantsAutoMerge ? { wantsAutoMerge: true } : {}),
            },
          }
          const res = await publishPostReview(reviewCtx, clampedReview)
          if (res._tag === 'Ok') {
            published.push(res.value)
            publishedPostReview = true
            if (res.value.type === 'post_review') {
              uncheckedBlocker = res.value.uncheckedBlocker === true
              shown = res.value
              // The comment can keep a blocker that this review did not raise. Nothing below may say less than the comment.
              hasBlockingFindings ||= (res.value.blockingCount ?? 0) > 0
            }
          }
          else {
            writeFailure ??= res.error
            // The comment is out when only something beside it failed. The next try sends the rest.
            const { output, body } = res.error.review ?? {}
            unposted = output ? undefined : body
            if (output?.type === 'post_review') {
              publishedPostReview = true
              uncheckedBlocker = output.uncheckedBlocker === true
              shown = output
              hasBlockingFindings ||= (output.blockingCount ?? 0) > 0
            }
          }
        }
      }
    }

    if (!revisionMovedDuringPublish) {
      for (const proposal of nonReviewProposals) {
        let res: Result<PublishedOutput, TaskFailure> | null = null
        switch (proposal.type) {
          case 'comment':
            if (allowedTargetNumbers.length === 0 || allowedTargetNumbers.includes(proposal.number))
              res = await publishComment(ctx, proposal)
            break
          case 'reply_review_comment':
            if (allowedTargetNumbers.length === 0 || allowedTargetNumbers.includes(proposal.prNumber))
              res = await publishReplyReviewComment(ctx, proposal)
            break
          case 'triage_issue':
            if (allowedTargetNumbers.length === 0 || allowedTargetNumbers.includes(proposal.issueNumber))
              res = await publishTriageIssue(ctx, proposal)
            break
          case 'set_labels':
            if (allowedTargetNumbers.length === 0 || allowedTargetNumbers.includes(proposal.number))
              res = await publishSetLabels(ctx, proposal)
            break
          case 'create_issue':
            res = await publishCreateIssue(ctx, proposal)
            break
          case 'upsert_issue':
            res = await publishUpsertIssue(ctx, proposal)
            break
          case 'update_pr':
            if (allowedTargetNumbers.length === 0 || allowedTargetNumbers.includes(proposal.prNumber))
              res = await publishUpdatePr(ctx, proposal)
            break
          default:
            break
        }

        if (res && res._tag === 'Ok')
          published.push(res.value)
        else if (res && res._tag === 'Err')
          writeFailure ??= res.error
      }
    }
  }

  const expectsReview = options.record.prNumber !== undefined && options.record.allowedOutputs.includes('post_review')
  /** The same decision as in the Action. The checks of others and the words of the App come on top of it. */
  const decideEnding = async (): Promise<ReviewEnding> => {
    const facts: ReviewerFacts = revisionMovedDuringPublish
      ? { reviewer: 'gave no answer', stop: { why: 'not needed', cause: 'The pull request has changed since.' } }
      : publishedPostReview || unposted
        ? {
            reviewer: 'answered',
            missing: [...missing, ...unreadParts.map(why => ({ part: 'answer' as const, why })), ...(unposted ? [{ part: 'comment' as const, why: 'GitHub did not take the comment of this review.' }] : [])],
            verdict: hasBlockingFindings && shown?.verdict !== 'dismiss' ? 'blocked' : shown?.verdict,
            needsReview: rejectsChange,
            leavesBlocker: uncheckedBlocker,
            needsPerson: isLargeChange || closedBlockers(closed).length > 0,
            hasSmallerProblem: shown?.hasSmallerProblem,
          }
        : { reviewer: 'gave no answer', stop: options.status === 'cancelled' ? { why: 'cancelled' } : { why: 'failed' } }
    const pull: PullRequestFacts = { openBlocker, hasCheck: true, autoMerge: 'nobody' }
    const ending = endReview(facts, pull)
    const { prNumber } = options.record
    if (allowsAutoMerge(ending) || revisionMovedDuringPublish || prNumber === undefined || !expectsReview)
      return ending
    // A push keeps the auto-merge that we turned on for an earlier commit, and only a ready review may keep it on.
    return endReview(facts, { ...pull, autoMerge: await stopOwnAutoMerge({ github, repoPath, prNumber, headSha: options.record.headSha, readOwnLogin: async () => (await resolveTrustOptions()).actorLogin }) })
  }
  const ending = await decideEnding()

  // Complete the review check run BEFORE re-checking required CI for auto-merge and PR labels so that
  // explicitly required `Pulld / Review` contexts reflect the completed check run.
  if (options.record.checkRunId !== undefined) {
    const { prNumber } = options.record
    let ciFailing = preCiChecked && preCiStatus === 'failing'
    let ciNotPassing = preCiChecked && preCiStatus !== 'passing'
    let conclusion: 'cancelled' | 'failure' | 'action_required' | 'neutral' | 'success' = ending.is === 'not reviewed'
      ? ending.stop.why === 'failed' ? 'failure' : 'cancelled'
      : ending.check === 'red' || hasBlockingFindings || ciFailing
        ? 'action_required'
        : !ending.mayMerge || ciNotPassing ? 'neutral' : 'success'

    // Before writing a `success` review Check Run, revalidate BOTH live PR revision and live CI evidence.
    if (
      conclusion === 'success'
      && options.record.prNumber !== undefined
      && options.record.headSha !== undefined
      && options.record.baseRef !== undefined
    ) {
      const freshForCheck = await evaluateFreshPrRevisionAndCi({
        repoPath,
        optionalChecks: effectivePolicy.optionalChecks,
        prNumber: options.record.prNumber,
        expectedHeadSha: options.record.headSha,
        expectedBaseRef: options.record.baseRef,
        ...(options.record.baseSha !== undefined ? { expectedBaseSha: options.record.baseSha } : {}),
        ...(liveMergeCommitSha !== undefined ? { expectedMergeCommitSha: liveMergeCommitSha } : {}),
        exemptCheckRunId: options.record.checkRunId,
        exemptCheckRunAppId: options.appAuth.appId,
        reviewCheckRunId: options.record.checkRunId,
        reviewCheckAppId: options.appAuth.appId,
        github,
      })
      if (freshForCheck._tag === 'Stale') {
        revisionMovedDuringPublish = true
        conclusion = 'cancelled'
      }
      else if (freshForCheck.ciStatus !== 'passing') {
        preCiChecked = true
        preCiStatus = freshForCheck.ciStatus
        ciFailing = freshForCheck.ciStatus === 'failing'
        ciNotPassing = true
        conclusion = ciFailing ? 'action_required' : 'neutral'
      }
    }

    const title = revisionMovedDuringPublish
      ? '⚪ Review superseded'
      : ending.is === 'not reviewed'
        ? { cancelled: '⚪ Review cancelled', failed: '🔴 Review failed', succeeded: '🔴 Review incomplete' }[options.status]
        : unposted ? 'Please read this review below.' : shown?.title ?? '⚪ Review complete'
    const gap = ending.is === 'partly reviewed' ? ending.missing[0] : undefined
    const summary = revisionMovedDuringPublish
      ? `Pull request #${options.record.prNumber} changed before review finished. Stale review outputs were discarded.`
      : ending.is === 'not reviewed'
        ? options.status === 'succeeded'
          ? 'Review task finished without publishing a review comment. Re-run the review check.'
          : options.message || `Task finished with status ${options.status}.`
        : ending.hold === 'auto_merge'
          ? 'Could not confirm that auto-merge is off. Turn it off before you merge.'
          : unreadParts.length > 0
            ? PARTIAL_ANSWER_REASON
            : gap?.why ?? (ciFailing
              ? 'Required CI checks failed on this commit. Fix the failing checks before merging.'
              : ciNotPassing
                ? 'Required CI checks are pending or missing. Wait for checks to pass before merging.'
                : options.message || `Published ${published.length} GitHub output(s).`)
    // Failing checks of others keep it red too, and closing a problem does not change those.
    const untilClosed = ending.untilClosed && !ciFailing
    const checkRes = await completeReviewCheckRun({
      repo: options.record.repo,
      checkRunId: options.record.checkRunId,
      conclusion,
      title,
      summary,
      ...(unposted ? { text: unposted } : {}),
      untilClosed,
      prNumber,
      appAuth: options.appAuth,
      apiUrl,
      fetchFn,
    })
    // A person can close the problem after the comment is out, and before the check is done.
    const followed = checkRes._tag === 'Ok' && untilClosed && prNumber !== undefined
      ? await followOpenProblems({ ...ctx, graphql: askWith(github), appAuth: options.appAuth, prNumber, trustOptions: await resolveTrustOptions() })
      : undefined
    if (checkRes._tag === 'Err')
      writeFailure ??= checkRes.error
    // The review is out and its check is right, so this must not start it again.
    else if (followed?._tag === 'Err')
      console.warn(`[pulld] Job ${options.record.jobId}: the review check stays red, because we could not see if a person closed a problem. ${followed.error.message}`)
  }

  // Re-evaluate required CI AFTER Check Run completion to drive both gated `pulld:*` PR labels
  // and `enable_auto_merge` strictly from the gated verdict.
  const shouldEvaluatePostReviewCi = !revisionMovedDuringPublish
    && writeFailure === undefined
    && publishedPostReview
    && primaryReviewProposal !== undefined
    && options.record.prNumber !== undefined
    && options.record.headSha !== undefined
    && options.record.baseRef !== undefined
    && !options.record.isFork
    && (deferredAutoMerge.length > 0 || existingPrStatusLabels !== undefined)

  if (shouldEvaluatePostReviewCi) {
    const freshPostReview = await evaluateFreshPrRevisionAndCi({
      repoPath,
      optionalChecks: effectivePolicy.optionalChecks,
      prNumber: options.record.prNumber!,
      expectedHeadSha: options.record.headSha!,
      expectedBaseRef: options.record.baseRef!,
      ...(options.record.baseSha !== undefined ? { expectedBaseSha: options.record.baseSha } : {}),
      ...(liveMergeCommitSha !== undefined ? { expectedMergeCommitSha: liveMergeCommitSha } : {}),
      ...(options.record.checkRunId !== undefined
        ? { reviewCheckRunId: options.record.checkRunId, reviewCheckAppId: options.appAuth.appId }
        : {}),
      github,
    })
    if (freshPostReview._tag === 'Stale') {
      if (existingPrStatusLabels?.includes('pulld:ready')) {
        const clearReadyRes = await removeReadyLabelIfPresent(repoPath, options.record.prNumber!, github)
        if (clearReadyRes._tag === 'Err')
          writeFailure ??= clearReadyRes.error
      }
      if (writeFailure !== undefined)
        return err(writeFailure)
      return ok(published)
    }

    const { ci, everyCheckPassed, requiredContexts, readComplete, ciStatus: liveCiStatus } = freshPostReview
    const finalAssessment = evaluateProposalAssessment(primaryReviewProposal!, liveCiStatus)

    let readyRevisionAndCiStillCurrent = false
    if (existingPrStatusLabels !== undefined) {
      let nextLabel: PulldStatusLabel | null
      if (hasBlockingFindings || finalAssessment.verdict === 'Blocked' || finalAssessment.verdict === 'Reject' || ci.status === 'failed') {
        nextLabel = 'pulld:blocked'
      }
      else if (ending.is === 'partly reviewed') {
        nextLabel = ending.label
      }
      else if (
        !ending.mayMerge
        || !readComplete
        || requiredContexts._tag === 'Unknown'
        || finalAssessment.verdict === 'Delicate'
        || finalAssessment.verdict === 'Review'
        || finalAssessment.verdict === 'Unproven'
      ) {
        nextLabel = 'pulld:needs-review'
      }
      else if (ci.status === 'pending' || !ci.hasExternalCi) {
        nextLabel = 'pulld:working'
      }
      else if (ci.status === 'passed' && finalAssessment.verdict === 'Fast' && finalAssessment.fastEligible) {
        const recheckForReady = await evaluateFreshPrRevisionAndCi({
          repoPath,
          optionalChecks: effectivePolicy.optionalChecks,
          prNumber: options.record.prNumber!,
          expectedHeadSha: options.record.headSha!,
          expectedBaseRef: options.record.baseRef!,
          ...(options.record.baseSha !== undefined ? { expectedBaseSha: options.record.baseSha } : {}),
          ...(liveMergeCommitSha !== undefined ? { expectedMergeCommitSha: liveMergeCommitSha } : {}),
          ...(options.record.checkRunId !== undefined
            ? { reviewCheckRunId: options.record.checkRunId, reviewCheckAppId: options.appAuth.appId }
            : {}),
          github,
        })
        if (recheckForReady._tag === 'Stale') {
          if (existingPrStatusLabels.includes('pulld:ready')) {
            const clearReadyRes = await removeReadyLabelIfPresent(repoPath, options.record.prNumber!, github)
            if (clearReadyRes._tag === 'Err')
              writeFailure ??= clearReadyRes.error
          }
          nextLabel = null
        }
        else if (recheckForReady.ciStatus !== 'passing') {
          nextLabel = recheckForReady.ciStatus === 'failing' ? 'pulld:blocked' : 'pulld:working'
        }
        else {
          readyRevisionAndCiStillCurrent = recheckForReady.everyCheckPassed
          nextLabel = 'pulld:ready'
        }
      }
      else {
        nextLabel = 'pulld:needs-review'
      }

      if (nextLabel !== null) {
        for (const oldLabel of existingPrStatusLabels) {
          if (oldLabel !== nextLabel) {
            const delRes = await removeLabelIfPresent(repoPath, options.record.prNumber!, oldLabel, github)
            if (delRes._tag === 'Err')
              writeFailure ??= delRes.error
          }
        }
        if (!existingPrStatusLabels.includes(nextLabel)) {
          const addRes = await github.request('comment', `${repoPath}/issues/${options.record.prNumber}/labels`, {
            method: 'POST',
            body: { labels: [nextLabel] },
          })
          if (addRes._tag === 'Err')
            writeFailure ??= addRes.error
        }
      }
    }

    if (
      deferredAutoMerge.length > 0
      && allowsAutoMerge(ending)
      && !options.autoMergePaused
      && effectivePolicy.valid
      && effectivePolicy.autoMergeEnabled
      && everyCheckPassed
      && finalAssessment.verdict === 'Fast'
      && finalAssessment.fastEligible
    ) {
      let canEnableAutoMerge = readyRevisionAndCiStillCurrent
      if (!canEnableAutoMerge) {
        const freshForAutoMerge = await evaluateFreshPrRevisionAndCi({
          repoPath,
          optionalChecks: effectivePolicy.optionalChecks,
          prNumber: options.record.prNumber!,
          expectedHeadSha: options.record.headSha!,
          expectedBaseRef: options.record.baseRef!,
          ...(options.record.baseSha !== undefined ? { expectedBaseSha: options.record.baseSha } : {}),
          ...(liveMergeCommitSha !== undefined ? { expectedMergeCommitSha: liveMergeCommitSha } : {}),
          ...(options.record.checkRunId !== undefined
            ? { reviewCheckRunId: options.record.checkRunId, reviewCheckAppId: options.appAuth.appId }
            : {}),
          github,
        })
        canEnableAutoMerge = freshForAutoMerge._tag === 'Current' && freshForAutoMerge.everyCheckPassed
      }

      if (canEnableAutoMerge) {
        for (const autoMergeProposal of deferredAutoMerge) {
          if (allowedTargetNumbers.length > 0 && !allowedTargetNumbers.includes(autoMergeProposal.prNumber))
            continue
          const amRes = await publishEnableAutoMerge(ctx, autoMergeProposal)
          if (amRes._tag === 'Ok')
            published.push(amRes.value)
          else
            writeFailure ??= amRes.error
        }
      }
    }
  }

  if (writeFailure !== undefined)
    return err(writeFailure)

  return ok(published)
}

/** Answers a ticked box under a remark, like the Action does. No agent runs. The other boxes do nothing in the App. */
export async function answerBoxWebhook(options: {
  event: Extract<ClassifiedWebhookEvent, { _tag: 'InteractiveControl' }>
  appAuth: GitHubAppAuth
  apiUrl?: string
  fetch?: typeof globalThis.fetch
}): Promise<Result<void, TaskFailure>> {
  const { owner, name, repo, number, commentId, actor, actions, isPr } = options.event
  const box = actions.find(action => action.kind === 'dismiss' || action.kind === 'remember')
  if (!box || !isPr)
    return ok(undefined)
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
  const github = createGitHubRestHelper({ repository: repo, appAuth: options.appAuth, apiUrl: (options.apiUrl?.trim() || DEFAULT_API_URL).replace(/\/+$/, ''), fetch: options.fetch ?? globalThis.fetch })
  const pushes = await canPush(actor, { repoPath, github })
  if (pushes._tag === 'Err' || !pushes.value)
    return pushes._tag === 'Err' ? pushes : ok(undefined)
  const read = await github.request('comment', `${repoPath}/issues/comments/${commentId}`)
  if (read._tag === 'Err')
    return read
  const trustOptions = await appTrust(options.appAuth)
  const comment = githubObject(read.value.data)
  if (!comment || !isReviewAuthor(comment, trustOptions))
    return ok(undefined)
  const [comments, threads] = await Promise.all([readEarlierComment(github, repoPath, number, trustOptions), readReviewThreads(askWith(github), { owner, name, number })])
  // The event of a bot never gets here.
  const answered = await answerBox({ github, repoPath, prNumber: number, trustOptions }, box, {
    comment,
    closed: readClosed({ threads, comments: comments?.own ?? [], trustOptions }),
    person: { login: actor, isPerson: true },
    hasCheck: true,
    footer: formatReviewFooter({ disclosure: 'Pulldemon interactive control', includeMergeNote: false }),
  })
  return answered._tag === 'Err' ? answered : followOpenProblems({ github, graphql: askWith(github), appAuth: options.appAuth, repoPath, owner, name, prNumber: number, trustOptions })
}

/**
 * Reactively updates `pulld:*` PR status labels when a `check_suite.completed` webhook arrives,
 * recomputing full required CI contexts, check runs, and commit statuses across the PR head
 * before ever marking a PR `pulld:ready` or clearing `pulld:blocked`.
 */
export async function handleCheckSuiteCompletedWebhook(options: {
  event: Extract<ClassifiedWebhookEvent, { _tag: 'CheckSuiteCompleted' }>
  appAuth: GitHubAppAuth
  apiUrl?: string
  fetch?: typeof globalThis.fetch
}): Promise<Result<{ updatedPrs: Array<{ prNumber: number, label: PulldStatusLabel }> }, TaskFailure>> {
  const parsedRepo = parseRepositoryName(options.event.repo)
  if (parsedRepo._tag === 'Err')
    return parsedRepo

  const fetchFn = options.fetch ?? globalThis.fetch
  const apiUrl = (options.apiUrl?.trim() || DEFAULT_API_URL).replace(/\/+$/, '')
  const repoPath = `/repos/${encodeURIComponent(parsedRepo.value.owner)}/${encodeURIComponent(parsedRepo.value.name)}`
  const github = createGitHubRestHelper({
    repository: options.event.repo,
    appAuth: options.appAuth,
    apiUrl,
    fetch: fetchFn,
  })

  const trustOptions = await appTrust(options.appAuth)

  const updatedPrs: Array<{ prNumber: number, label: PulldStatusLabel }> = []
  let commentFailure: TaskFailure | undefined

  for (const prNumber of options.event.prNumbers.slice(0, 5)) {
    const prRes = await github.request('read', `${repoPath}/pulls/${prNumber}`)
    if (prRes._tag === 'Err')
      continue
    const pr = githubObject(prRes.value.data)
    if (!pr || pr.state !== 'open' || pr.draft === true)
      continue
    const liveHeadSha = typeof githubObject(pr.head)?.sha === 'string' ? String(githubObject(pr.head)?.sha).trim() : ''
    const mergeSha = typeof pr.merge_commit_sha === 'string' && FULL_SHA_PATTERN.test(pr.merge_commit_sha.trim())
      ? pr.merge_commit_sha.trim()
      : undefined
    const suiteShaLower = options.event.headSha.trim().toLowerCase()
    const matchesHead = liveHeadSha.length > 0 && liveHeadSha.toLowerCase() === suiteShaLower
    const matchesMerge = mergeSha !== undefined && mergeSha.toLowerCase() === suiteShaLower
    if (!matchesHead && !matchesMerge)
      continue
    const headRepo = typeof githubObject(githubObject(pr.head)?.repo)?.full_name === 'string'
      ? String(githubObject(githubObject(pr.head)?.repo)?.full_name)
      : ''
    if (headRepo.toLowerCase() !== options.event.repo.toLowerCase())
      continue
    const baseObj = githubObject(pr.base)
    const baseRef = typeof baseObj?.ref === 'string' ? baseObj.ref.trim() : ''
    const liveBaseSha = typeof baseObj?.sha === 'string' && FULL_SHA_PATTERN.test(baseObj.sha.trim())
      ? baseObj.sha.trim()
      : undefined
    if (!baseRef || !liveHeadSha)
      continue

    const [requiredContexts, combinedEvidence, commentsRes] = await Promise.all([
      fetchRequiredContextsWorker(repoPath, baseRef, github),
      fetchPrCiEvidenceWorker(repoPath, liveHeadSha, mergeSha, github),
      github.request('read', `${repoPath}/issues/${prNumber}/comments?per_page=100`),
    ])

    let review: ReviewResult | undefined
    let waiting: { id: number, body: string } | undefined
    if (commentsRes._tag === 'Ok' && Array.isArray(commentsRes.value.data)) {
      const marker = formatOverviewMarker(prNumber)
      const overview = commentsRes.value.data
        .map(githubObject)
        .find(item =>
          item !== null
          && typeof item.body === 'string'
          && item.body.trimStart().startsWith(marker)
          && isReviewAuthor(item, trustOptions),
        )
      const overviewBody = typeof overview?.body === 'string' ? overview.body : ''
      if (overviewBody) {
        const reviewedSha = extractReviewedSha(overviewBody)
        const reviewedBaseRef = extractReviewedBaseRef(overviewBody)
        const reviewedBaseSha = extractReviewedBaseSha(overviewBody)
        const headMatches = reviewedSha?.toLowerCase() === liveHeadSha.toLowerCase()
        const baseRefMatches = reviewedBaseRef !== undefined
          && reviewedBaseRef === baseRef
        const baseShaMatches = reviewedBaseSha !== undefined
          && liveBaseSha !== undefined
          && reviewedBaseSha.toLowerCase() === liveBaseSha.toLowerCase()
        if (headMatches && baseRefMatches && baseShaMatches) {
          review = readReviewResult(overviewBody)
          if (githubId(overview?.id) && waitsForChecks(overviewBody))
            waiting = { id: overview!.id as number, body: overviewBody }
        }
      }
    }

    const readComplete = combinedEvidence.readComplete
    let judged = judgeCi(combinedEvidence, requiredContexts, undefined)
    // The list matters only when a check did not pass.
    if (!judged.everyCheckPassed && liveBaseSha !== undefined) {
      const config = await loadEffectiveRepoPulldConfigFromReader([], gitHubPolicyReader(github, repoPath, liveBaseSha))
      if (config._tag === 'Err' && config.error._tag === 'Transient')
        return config
      judged = judgeCi(combinedEvidence, requiredContexts, config._tag === 'Ok' ? config.value.optionalChecks : undefined)
    }
    const { ci } = judged

    // The comment waited for these checks, so it says what they said. No reviewer runs again.
    if (waiting) {
      const { ciStatus, evidence } = judged
      const checks = ciStatus === 'failing' || ciStatus === 'passing'
        ? reportChecks(ciStatus, { ...evidence, checkRuns: evidence.checkRuns.filter(run => run.appId !== options.appAuth.appId) })
        : undefined
      const next = checks && updateChecks(waiting.body, checks)
      const commentPath = `${repoPath}/issues/comments/${waiting.id}`
      if (next) {
        const current = await github.request('comment', commentPath)
        // Another review can write the comment while we read the checks.
        const written = current._tag === 'Ok' && githubObject(current.value.data)?.body === waiting.body
          ? await github.request('comment', commentPath, { method: 'PATCH', body: { body: next } })
          : current
        // A failure waits until the labels are set. Then the delivery runs again for the comment.
        if (written._tag === 'Err')
          commentFailure ??= written.error
      }
    }

    const existingStatusLabels: PulldStatusLabel[] = Array.isArray(pr.labels)
      ? pr.labels
          .map(githubObject)
          .map(l => (typeof l?.name === 'string' ? l.name.toLowerCase() : ''))
          .filter(isStatusLabel)
      : []

    let nextLabel: PulldStatusLabel | null = null
    if (blocksMerge(review) || ci.status === 'failed') {
      nextLabel = 'pulld:blocked'
    }
    else if (review === undefined) {
      // Clear stale `pulld:ready` when the live PR revision lacks current review evidence
      // (e.g., new push, retargeted base branch, or advanced base SHA).
      // Propagate non-404 failures so the webhook delivery retries via alarm().
      if (existingStatusLabels.includes('pulld:ready')) {
        const clearReadyRes = await removeReadyLabelIfPresent(repoPath, prNumber, github)
        if (clearReadyRes._tag === 'Err')
          return clearReadyRes
      }
      continue
    }
    else if (!readComplete || requiredContexts._tag === 'Unknown') {
      nextLabel = 'pulld:needs-review'
    }
    else if (ci.status === 'pending' || !ci.hasExternalCi) {
      nextLabel = review.result === 'ready' ? 'pulld:working' : 'pulld:needs-review'
    }
    else if (ci.status === 'passed') {
      if (review.result === 'ready')
        nextLabel = 'pulld:ready'
      else if (review.result === 'review' || review.result === 'delicate')
        nextLabel = 'pulld:needs-review'
    }

    if (!nextLabel)
      continue

    if (nextLabel === 'pulld:ready') {
      const stillCurrent = await revalidatePrRevisionBeforeReady({
        repoPath,
        prNumber,
        expectedHeadSha: liveHeadSha,
        expectedBaseRef: baseRef,
        ...(liveBaseSha !== undefined ? { expectedBaseSha: liveBaseSha } : {}),
        ...(mergeSha !== undefined ? { expectedMergeCommitSha: mergeSha } : {}),
        github,
      })
      if (!stillCurrent) {
        if (existingStatusLabels.includes('pulld:ready')) {
          const clearReadyRes = await removeReadyLabelIfPresent(repoPath, prNumber, github)
          if (clearReadyRes._tag === 'Err')
            return clearReadyRes
        }
        continue
      }
    }

    for (const old of existingStatusLabels) {
      if (old !== nextLabel) {
        const delRes = await removeLabelIfPresent(repoPath, prNumber, old, github)
        if (delRes._tag === 'Err')
          return delRes
      }
    }

    if (!existingStatusLabels.includes(nextLabel)) {
      const addRes = await github.request('comment', `${repoPath}/issues/${prNumber}/labels`, {
        method: 'POST',
        body: { labels: [nextLabel] },
      })
      if (addRes._tag === 'Err')
        return addRes
      updatedPrs.push({ prNumber, label: nextLabel })
    }
  }

  return commentFailure ? err(commentFailure) : ok({ updatedPrs })
}

/**
 * Verifies maintainer write permission and dispatches Plane 2 (`pulld-exec.yml`) via
 * GitHub Actions `workflow_dispatch` when a maintainer triggers `@pulld repair`,
 * `@pulld run`, a `Fix` / `Implement` checkbox, or the `pulld:implement` label.
 */
export async function dispatchPlane2Workflow(options: {
  event: Extract<ClassifiedWebhookEvent, { _tag: 'CommentCommand' | 'InteractiveControl' | 'TriageIssue' }>
  deliveryId: string
  appAuth: GitHubAppAuth
  workflowFile?: string
  defaultBranch?: string
  apiUrl?: string
  fetch?: typeof globalThis.fetch
}): Promise<Result<{ dispatched: boolean, workflowFile: string, inputs: Record<string, string> }, TaskFailure>> {
  const parsedRepo = parseRepositoryName(options.event.repo)
  if (parsedRepo._tag === 'Err')
    return parsedRepo

  const fetchFn = options.fetch ?? globalThis.fetch
  const apiUrl = (options.apiUrl?.trim() || DEFAULT_API_URL).replace(/\/+$/, '')
  const repoPath = `/repos/${encodeURIComponent(parsedRepo.value.owner)}/${encodeURIComponent(parsedRepo.value.name)}`
  const github = createGitHubRestHelper({
    repository: options.event.repo,
    appAuth: options.appAuth,
    apiUrl,
    fetch: fetchFn,
  })

  // Fail closed unless the triggering actor has repository write/maintain/admin permission.
  const permRes = await github.request('read', `${repoPath}/collaborators/${encodeURIComponent(options.event.actor)}/permission`)
  if (permRes._tag === 'Err')
    return permRes
  const permission = typeof githubObject(permRes.value.data)?.permission === 'string'
    ? String(githubObject(permRes.value.data)?.permission).toLowerCase()
    : 'none'
  if (!MAINTAINER_PERMISSIONS.has(permission)) {
    return err({
      _tag: 'Authorization',
      message: `Actor "${options.event.actor}" lacks write permission to dispatch Plane 2 execution.`,
    })
  }

  let action = 'repair'
  let prNumber = ''
  let issueNumber = ''
  let finding = ''

  if (options.event._tag === 'CommentCommand') {
    if (options.event.command._tag === 'Repair') {
      action = 'repair'
      finding = options.event.command.finding
    }
    else if (options.event.command._tag === 'Run') {
      action = 'run'
      finding = options.event.command.workflow
    }
    if (options.event.isPr)
      prNumber = String(options.event.number)
    else
      issueNumber = String(options.event.number)
  }
  else if (options.event._tag === 'InteractiveControl') {
    const fixAction = options.event.actions.find(item => item.kind === 'fix')
    if (fixAction && fixAction.kind === 'fix') {
      action = 'repair'
      finding = fixAction.fingerprint
    }
    else {
      action = 'implement'
    }
    if (options.event.isPr)
      prNumber = String(options.event.number)
    else
      issueNumber = String(options.event.number)
  }
  else {
    action = 'implement'
    issueNumber = String(options.event.issueNumber)
  }

  const workflowFile = options.workflowFile?.trim() || DEFAULT_EXEC_WORKFLOW_FILE
  const ref = options.defaultBranch?.trim() || 'main'
  const inputs: Record<string, string> = {
    action,
    pr_number: prNumber,
    issue_number: issueNumber,
    finding,
    actor: options.event.actor,
    delivery_id: options.deliveryId,
  }

  const dispatchRes = await github.request(
    'actions_write',
    `${repoPath}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`,
    {
      method: 'POST',
      body: { ref, inputs },
    },
  )
  if (dispatchRes._tag === 'Err')
    return dispatchRes

  return ok({ dispatched: true, workflowFile, inputs })
}
