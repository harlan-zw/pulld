import type { ClassifiedWebhookEvent } from '../../src/advisory/index.ts'
import type { GitHubAccess, GitHubAppAuth } from '../../src/github-auth.ts'
import type { JobSpec, SafeOutputProposal, SafeOutputType } from '../../src/protocol.ts'
import type { PublishedOutput, PublisherContext, SafePublisherOptions, TrustedStateAuthorOptions } from '../../src/publisher/types.ts'
import type { JsonObject, Result, TaskFailure } from '../../src/types.ts'
import { evaluatePrForkTrust, fetchTrustedDefaultBranchRules } from '../../src/advisory/index.ts'
import { createGitHubAppAuth, githubId, githubObject, parseRepositoryName } from '../../src/github-auth.ts'
import { createGitHubRestHelper } from '../../src/github.ts'
import { clampAllowedOutputsForTrustTier, MAX_SNAPSHOT_BYTES, SNAPSHOT_TTL_MS } from '../../src/protocol.ts'
import {
  publishComment,
  publishCreateIssue,
  publishSetLabels,
  publishTriageIssue,
  publishUpsertIssue,
} from '../../src/publisher/issue.ts'
import {
  publishEnableAutoMerge,
  publishPostReview,
  publishReplyReviewComment,
  publishUpdatePr,
} from '../../src/publisher/review.ts'
import { formatIdempotencyMarker, isTrustedBotAuthor } from '../../src/publisher/types.ts'
import { extractReviewedSha, extractStatusHeadline, formatOverviewMarker } from '../../src/review-format.ts'
import { scrubProposal } from '../../src/scrubber.ts'
import { err, ok } from '../../src/types.ts'

export interface WebhookEnvLike {
  PULLD_WEBHOOK_SECRET?: string
  PULLD_APP_ID?: string
  PULLD_APP_PRIVATE_KEY?: string
  PULLD_BOT_HANDLE?: string
  PULLD_GITHUB_API_URL?: string
  PULLD_CODELOAD_BASE_URL?: string
  PULLD_EXEC_WORKFLOW_FILE?: string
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
  lazySnapshot?: LazySnapshotRegistration
}

export interface WebhookJobRecord {
  jobId: string
  repo: string
  prNumber?: number
  issueNumber?: number
  headSha?: string
  baseRef?: string
  checkRunId?: number
  isFork: boolean
  allowedOutputs: SafeOutputType[]
}

const DEFAULT_API_URL = 'https://api.github.com'
const DEFAULT_CODELOAD_BASE_URL = 'https://codeload.github.com'
const DEFAULT_EXEC_WORKFLOW_FILE = 'pulld-exec.yml'
const MAINTAINER_PERMISSIONS = new Set(['write', 'maintain', 'admin'])

const PULLD_STATUS_LABELS = {
  'pulld:working': { color: '1d76db', description: 'Pulld is reviewing, repairing or waiting for checks.' },
  'pulld:ready': { color: '0e8a16', description: 'Pulld marked this revision ready and CI passed.' },
  'pulld:needs-review': { color: 'fb8c00', description: 'Check the review or CI before merging.' },
  'pulld:blocked': { color: 'd73a4a', description: 'A review finding or failed check blocks this change.' },
} as const

type PulldStatusLabel = keyof typeof PULLD_STATUS_LABELS

const FAILED_CHECK_SUITE_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'startup_failure',
  'action_required',
])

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
        summary: 'Pulld is reviewing this pull request.',
      },
    },
  })
  if (res._tag === 'Err')
    return undefined
  const data = githubObject(res.value.data)
  return githubId(data?.id) ? data.id : undefined
}

async function completeReviewCheckRun(options: {
  repo: string
  checkRunId: number
  conclusion: 'success' | 'failure' | 'neutral' | 'cancelled' | 'action_required'
  title: string
  summary: string
  appAuth: GitHubAppAuth
  apiUrl: string
  fetchFn: typeof globalThis.fetch
}): Promise<void> {
  const parsed = parseRepositoryName(options.repo)
  if (parsed._tag === 'Err')
    return
  const github = createGitHubRestHelper({
    repository: options.repo,
    appAuth: options.appAuth,
    apiUrl: options.apiUrl,
    fetch: options.fetchFn,
  })
  await github.request(
    'check',
    `/repos/${encodeURIComponent(parsed.value.owner)}/${encodeURIComponent(parsed.value.name)}/check-runs/${options.checkRunId}`,
    {
      method: 'PATCH',
      body: {
        status: 'completed',
        conclusion: options.conclusion,
        output: {
          title: options.title,
          summary: options.summary,
        },
      },
    },
  )
}

function sanitizeIdFragment(raw: string): string {
  const cleaned = raw.replace(/[^\w-]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '')
  return cleaned.slice(0, 48) || crypto.randomUUID().replaceAll('-', '').slice(0, 16)
}

function buildReviewPrompt(options: {
  repo: string
  prNumber: number
  headSha: string
  baseRef: string
  isFork: boolean
  fullReview: boolean
  overlayFiles: Record<string, string>
}): string {
  const ruleNames = Object.keys(options.overlayFiles)
  return [
    `Review pull request #${options.prNumber} on ${options.repo} (head ${options.headSha.slice(0, 12)}, base ${options.baseRef}).`,
    options.isFork ? 'This is an external fork pull request. Trust tier is untrusted; only post_review or comment outputs are permitted.' : '',
    options.fullReview ? 'Run a full review against repository rules and diff context.' : 'Review incremental changes since the previous push.',
    ruleNames.length > 0 ? `Trusted default-branch overlay files loaded: ${ruleNames.join(', ')}.` : '',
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

/**
 * Prepares a Plane 1 advisory JobSpec (Check Run + GraphQL default-branch trusted overlay +
 * lazy codeload snapshot metadata) for enqueueing in `BridgeRelay`.
 */
export async function preparePlane1WebhookJob(options: {
  event: Extract<ClassifiedWebhookEvent, { _tag: 'ReviewPr' | 'CommentCommand' | 'ReviewCommentReply' | 'TriageIssue' }>
  deliveryId: string
  origin: string
  pool: string
  appAuth: GitHubAppAuth
  autoMergePaused: boolean
  apiUrl?: string
  fetch?: typeof globalThis.fetch
  nowMs?: number
}): Promise<Result<PreparedWebhookJob, TaskFailure>> {
  const fetchFn = options.fetch ?? globalThis.fetch
  const apiUrl = (options.apiUrl?.trim() || DEFAULT_API_URL).replace(/\/+$/, '')
  const now = options.nowMs ?? Date.now()
  const fragment = sanitizeIdFragment(options.deliveryId)
  const jobId = `wh_${fragment}`

  const readTokenRes = await options.appAuth.token(options.event.repo, 'read', undefined)
  if (readTokenRes._tag === 'Err')
    return readTokenRes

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

  if (options.event._tag === 'ReviewPr') {
    const checkRunId = await createReviewCheckRun({
      repo: options.event.repo,
      headSha: options.event.headSha,
      appAuth: options.appAuth,
      apiUrl,
      fetchFn,
    })

    const snapshotId = `snap_wh_${fragment}`
    const snapParams = new URLSearchParams({ jobId })
    if (options.pool !== 'default')
      snapParams.set('pool', options.pool)
    const snapshotUrl = `${options.origin}/v1/snapshots/${encodeURIComponent(snapshotId)}?${snapParams.toString()}`

    const baseAllowed = options.event.isFork
      ? (['post_review', 'comment'] as SafeOutputType[])
      : options.autoMergePaused
        ? (['post_review', 'comment'] as SafeOutputType[])
        : options.event.allowedOutputs
    const allowedOutputs = clampAllowedOutputsForTrustTier(baseAllowed, options.event.trustTier)

    const spec: JobSpec = {
      id: jobId,
      repo: {
        owner: options.event.owner,
        name: options.event.name,
        headSha: options.event.headSha,
        baseRef: options.event.baseRef,
        prNumber: options.event.prNumber,
      },
      trigger: 'pr_review',
      trustTier: options.event.trustTier,
      prompt: buildReviewPrompt({
        repo: options.event.repo,
        prNumber: options.event.prNumber,
        headSha: options.event.headSha,
        baseRef: options.event.baseRef,
        isFork: options.event.isFork,
        fullReview: options.event.fullReview,
        overlayFiles,
      }),
      snapshotUrl,
      backend: 'auto',
      allowedOutputs,
      limits: { timeoutSec: 300 },
      idempotencyKey: `webhook:${options.deliveryId}`,
      metadata: {
        webhookOrigin: true,
        deliveryId: options.deliveryId,
        stripTopLevelDir: true,
        trustedOverlay: overlayJson,
        ...(checkRunId !== undefined ? { checkRunId } : {}),
        ...(options.event.isFork ? { isFork: true } : {}),
        ...(options.event.baseSha !== undefined ? { baseSha: options.event.baseSha } : {}),
      },
    }

    return ok({
      spec,
      allowedOutputs,
      ...(checkRunId !== undefined ? { checkRunId } : {}),
      isFork: options.event.isFork,
      lazySnapshot: {
        snapshotId,
        jobId,
        repo: options.event.repo,
        refSha: options.event.headSha,
        ...(options.event.installationId !== undefined ? { installationId: options.event.installationId } : {}),
        expiresAt: now + SNAPSHOT_TTL_MS,
      },
    })
  }

  if (options.event._tag === 'TriageIssue') {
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
    const allowedOutputs: SafeOutputType[] = ['reply_review_comment', 'comment']
    const headSha = options.event.headSha || (overlayRes._tag === 'Ok' && overlayRes.value.commitSha ? overlayRes.value.commitSha : '0'.repeat(40))
    const spec: JobSpec = {
      id: jobId,
      repo: {
        owner: options.event.owner,
        name: options.event.name,
        headSha,
        baseRef: defaultBranch,
        prNumber: options.event.prNumber,
      },
      trigger: 'review_comment',
      trustTier: 'trusted',
      prompt: buildReviewReplyPrompt({
        repo: options.event.repo,
        prNumber: options.event.prNumber,
        commentId: options.event.commentId,
        commentBody: options.event.commentBody,
        ...(options.event.path !== undefined ? { path: options.event.path } : {}),
        ...(options.event.line !== undefined ? { line: options.event.line } : {}),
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
        commentId: options.event.commentId,
      },
    }
    return ok({ spec, allowedOutputs, isFork: false })
  }

  // CommentCommand (plane1)
  const github = createGitHubRestHelper({
    repository: options.event.repo,
    appAuth: options.appAuth,
    apiUrl,
    fetch: fetchFn,
  })
  let headSha = overlayRes._tag === 'Ok' && overlayRes.value.commitSha ? overlayRes.value.commitSha : '0'.repeat(40)
  let baseRef = defaultBranch
  let isFork = false
  let trustTier: 'trusted' | 'untrusted' = 'untrusted'
  let lazySnapshot: LazySnapshotRegistration | undefined
  let checkRunId: number | undefined

  if (options.event.isPr) {
    const prRes = await github.request(
      'read',
      `/repos/${encodeURIComponent(options.event.owner)}/${encodeURIComponent(options.event.name)}/pulls/${options.event.number}`,
    )
    if (prRes._tag === 'Ok') {
      const prObj = githubObject(prRes.value.data)
      const headObj = githubObject(prObj?.head)
      const baseObj = githubObject(prObj?.base)
      if (typeof headObj?.sha === 'string' && /^[0-9a-f]{7,40}$/i.test(headObj.sha))
        headSha = headObj.sha
      if (typeof baseObj?.ref === 'string' && baseObj.ref.trim())
        baseRef = baseObj.ref.trim()
      const headRepo = typeof githubObject(headObj?.repo)?.full_name === 'string'
        ? String(githubObject(headObj?.repo)?.full_name)
        : undefined
      const forkDecision = evaluatePrForkTrust({
        baseRepoFullName: options.event.repo,
        headRepoFullName: headRepo,
        requestedOutputs: ['post_review', 'comment'],
      })
      isFork = forkDecision.isFork
      trustTier = forkDecision.trustTier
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
  }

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
      ...(checkRunId !== undefined ? { checkRunId } : {}),
      ...(isFork ? { isFork: true } : {}),
    },
  }

  return ok({
    spec,
    allowedOutputs,
    ...(checkRunId !== undefined ? { checkRunId } : {}),
    isFork,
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
export async function publishWebhookJobOutputs(options: {
  record: WebhookJobRecord
  proposals: readonly SafeOutputProposal[]
  status: 'succeeded' | 'failed' | 'cancelled'
  message?: string
  appAuth: GitHubAppAuth
  autoMergePaused: boolean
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

  const allowedSet = new Set<SafeOutputType>(options.record.allowedOutputs)
  if (options.record.isFork || options.autoMergePaused)
    allowedSet.delete('enable_auto_merge')
  // Plane 1 Worker never executes local git patch publication.
  allowedSet.delete('propose_patch')

  const allowedTargetNumbers = [
    ...(options.record.prNumber !== undefined ? [options.record.prNumber] : []),
    ...(options.record.issueNumber !== undefined ? [options.record.issueNumber] : []),
  ]

  const publisherOptions: SafePublisherOptions = {
    repository: options.record.repo,
    allowedOutputs: [...allowedSet],
    appAuth: options.appAuth,
    ...(allowedTargetNumbers.length > 0 ? { allowedTargetNumbers } : {}),
    ...(options.record.baseRef ? { baseRef: options.record.baseRef } : {}),
    ...(options.record.headSha ? { headSha: options.record.headSha } : {}),
    jobId: options.record.jobId,
    apiUrl,
    fetch: fetchFn,
  }

  let cachedTrustOptions: TrustedStateAuthorOptions | undefined
  const resolveTrustOptions = async (signal?: AbortSignal): Promise<TrustedStateAuthorOptions> => {
    if (cachedTrustOptions)
      return cachedTrustOptions
    const identityRes = await options.appAuth.identity(signal)
    const slug = identityRes._tag === 'Ok' ? identityRes.value.slug.trim() : ''
    const actorLogin = slug ? (slug.toLowerCase().endsWith('[bot]') ? slug : `${slug}[bot]`) : undefined
    cachedTrustOptions = {
      ...(actorLogin ? { actorLogin } : {}),
      appId: options.appAuth.appId,
    }
    return cachedTrustOptions
  }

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
    repoPath: `/repos/${encodeURIComponent(parsedRepo.value.owner)}/${encodeURIComponent(parsedRepo.value.name)}`,
    marker: formatIdempotencyMarker(`job-${options.record.jobId}`),
    github,
    githubGraphql,
    resolveTrustOptions,
    publishedBranchAliases: new Map(),
    publishedLocalBranches: new Set(),
  }

  const published: PublishedOutput[] = []
  let hasBlockingFindings = false

  if (options.status === 'succeeded') {
    for (const rawProposal of options.proposals) {
      if (!allowedSet.has(rawProposal.type))
        continue
      const proposal = scrubProposal(rawProposal)
      if (proposal.type === 'post_review' && proposal.findings?.some(f => f.severity === 'critical' || f.severity === 'high'))
        hasBlockingFindings = true

      let res: Result<PublishedOutput, TaskFailure> | null = null
      switch (proposal.type) {
        case 'post_review':
          if (allowedTargetNumbers.length === 0 || allowedTargetNumbers.includes(proposal.prNumber))
            res = await publishPostReview(ctx, proposal)
          break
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
        case 'enable_auto_merge':
          if (allowedTargetNumbers.length === 0 || allowedTargetNumbers.includes(proposal.prNumber))
            res = await publishEnableAutoMerge(ctx, proposal)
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
    }
  }

  if (options.record.checkRunId !== undefined) {
    const conclusion = options.status === 'cancelled'
      ? 'cancelled'
      : options.status === 'failed'
        ? 'failure'
        : hasBlockingFindings
          ? 'action_required'
          : 'success'
    const title = options.status === 'succeeded'
      ? (hasBlockingFindings ? '🟠 Findings require attention' : '🟢 Review complete')
      : options.status === 'cancelled'
        ? '⚪ Review cancelled'
        : '🔴 Review failed'
    const summary = options.message
      || (published.length > 0
        ? `Published ${published.length} safe output(s).`
        : `Job finished with status ${options.status}.`)
    await completeReviewCheckRun({
      repo: options.record.repo,
      checkRunId: options.record.checkRunId,
      conclusion,
      title,
      summary,
      appAuth: options.appAuth,
      apiUrl,
      fetchFn,
    })
  }

  return ok(published)
}

/**
 * Reactively updates `pulld:*` PR status labels when a `check_suite.completed` webhook arrives,
 * replacing 4-minute Actions polling loops.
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

  const identityRes = await options.appAuth.identity()
  const appSlug = identityRes._tag === 'Ok' ? identityRes.value.slug.trim() : ''
  const trustOptions: TrustedStateAuthorOptions = {
    ...(appSlug ? { actorLogin: appSlug.toLowerCase().endsWith('[bot]') ? appSlug : `${appSlug}[bot]` } : {}),
    appId: options.appAuth.appId,
  }

  const updatedPrs: Array<{ prNumber: number, label: PulldStatusLabel }> = []

  for (const prNumber of options.event.prNumbers.slice(0, 5)) {
    const prRes = await github.request('read', `${repoPath}/pulls/${prNumber}`)
    if (prRes._tag === 'Err')
      continue
    const pr = githubObject(prRes.value.data)
    if (!pr || pr.state !== 'open' || pr.draft === true)
      continue
    const liveHeadSha = typeof githubObject(pr.head)?.sha === 'string' ? String(githubObject(pr.head)?.sha) : ''
    if (liveHeadSha.toLowerCase() !== options.event.headSha.toLowerCase())
      continue
    const headRepo = typeof githubObject(githubObject(pr.head)?.repo)?.full_name === 'string'
      ? String(githubObject(githubObject(pr.head)?.repo)?.full_name)
      : ''
    if (headRepo.toLowerCase() !== options.event.repo.toLowerCase())
      continue

    let nextLabel: PulldStatusLabel | null = null
    if (options.event.conclusion && FAILED_CHECK_SUITE_CONCLUSIONS.has(options.event.conclusion)) {
      nextLabel = 'pulld:blocked'
    }
    else if (options.event.conclusion === 'success') {
      const commentsRes = await github.request('read', `${repoPath}/issues/${prNumber}/comments?per_page=100`)
      if (commentsRes._tag === 'Ok' && Array.isArray(commentsRes.value.data)) {
        const marker = formatOverviewMarker(prNumber)
        const overview = commentsRes.value.data
          .map(githubObject)
          .find(item =>
            item !== null
            && typeof item.body === 'string'
            && item.body.includes(marker)
            && isTrustedBotAuthor(item, trustOptions),
          )
        const overviewBody = typeof overview?.body === 'string' ? overview.body : ''
        if (overviewBody && extractReviewedSha(overviewBody)?.toLowerCase() === options.event.headSha.toLowerCase()) {
          const verdict = extractStatusHeadline(overviewBody)?.split(' · ')[0]
          if (verdict === 'Blocked' || verdict === 'Changes needed' || verdict === 'Dismissal recommended')
            nextLabel = 'pulld:blocked'
          else if (verdict === 'Ready')
            nextLabel = 'pulld:ready'
          else if (verdict === 'Review' || verdict === 'Delicate')
            nextLabel = 'pulld:needs-review'
        }
      }
    }

    if (!nextLabel)
      continue

    const existingStatusLabels: PulldStatusLabel[] = Array.isArray(pr.labels)
      ? pr.labels
          .map(githubObject)
          .map(l => (typeof l?.name === 'string' ? l.name.toLowerCase() : ''))
          .filter(isStatusLabel)
      : []

    for (const old of existingStatusLabels) {
      if (old !== nextLabel)
        await github.request('comment', `${repoPath}/issues/${prNumber}/labels/${encodeURIComponent(old)}`, { method: 'DELETE' })
    }

    if (!existingStatusLabels.includes(nextLabel)) {
      const addRes = await github.request('comment', `${repoPath}/issues/${prNumber}/labels`, {
        method: 'POST',
        body: { labels: [nextLabel] },
      })
      if (addRes._tag === 'Ok')
        updatedPrs.push({ prNumber, label: nextLabel })
    }
  }

  return ok({ updatedPrs })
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
