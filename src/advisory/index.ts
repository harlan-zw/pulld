import type { RevertTarget } from '../finding-scope.ts'
import type { GitHubCommand } from '../github-commands.ts'
import type { InteractiveAction } from '../interactive-controls.ts'
import type {
  ApplyMergedPrOutcomeOptions,
  ApplyMergedPrOutcomeResult,
  CircuitBreakerPolicy,
  CircuitBreakerStatus,
  MergedPrWebhookOutcomeInput,
  OutcomeRecord,
} from '../outcomes.ts'
import type { SafeOutputType, TrustTier } from '../protocol.ts'
import type { Result, TaskFailure } from '../types.ts'
import { detectRevertTarget } from '../finding-scope.ts'
import { parseGitHubCommand } from '../github-commands.ts'
import { detectCheckedControls } from '../interactive-controls.ts'
import { applyMergedPrOutcome, DEFAULT_CIRCUIT_BREAKER_POLICY, evaluateOutcomeCircuitBreaker } from '../outcomes.ts'
import { readSkipLine } from '../skip-review.ts'
import { err, isPlainObject, ok } from '../types.ts'

export { applyMergedPrOutcome, DEFAULT_CIRCUIT_BREAKER_POLICY, evaluateOutcomeCircuitBreaker }
export type {
  ApplyMergedPrOutcomeOptions,
  ApplyMergedPrOutcomeResult,
  CircuitBreakerPolicy,
  CircuitBreakerStatus,
  MergedPrWebhookOutcomeInput,
  OutcomeRecord,
}

export const TRUSTED_RULE_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  'GLOSSARY.md',
  'COPY.md',
  'VISION.md',
  'REVIEW.md',
  '.pulld.yaml',
] as const

export type TrustedRuleFileName = typeof TRUSTED_RULE_FILES[number]

export const FORK_ALLOWED_OUTPUTS: readonly SafeOutputType[] = ['post_review', 'comment']

const SHA256_SIGNATURE_PATTERN = /^sha256=([0-9a-f]{64})$/i
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])
const MAX_RULE_FILE_BYTES = 64 * 1024
const SAFE_GIT_REF_PATTERN = /^[\w./-]{1,200}$/
const SHA_PATTERN = /^[0-9a-f]{7,40}$/i

const textEncoder = new TextEncoder()

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(hex.length / 2))
  for (let i = 0; i < bytes.length; i++)
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i++)
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  return diff === 0
}

/**
 * Verifies a GitHub webhook `X-Hub-Signature-256` HMAC-SHA256 signature using WebCrypto.
 * Safe in Cloudflare Workers, browsers, and Node 24+ (< 1 ms CPU).
 */
export async function verifyGitHubWebhookSignature(options: {
  payload: string | Uint8Array
  signatureHeader: string | null | undefined
  secret: string
}): Promise<boolean> {
  const secret = options.secret
  if (!secret || !options.signatureHeader)
    return false

  const match = SHA256_SIGNATURE_PATTERN.exec(options.signatureHeader.trim())
  if (!match?.[1])
    return false

  const expectedBytes = hexToBytes(match[1])
  const rawPayload = typeof options.payload === 'string'
    ? textEncoder.encode(options.payload)
    : options.payload
  const payloadBytes = new Uint8Array(new ArrayBuffer(rawPayload.byteLength))
  payloadBytes.set(rawPayload)

  const key = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, payloadBytes))
  return constantTimeEqual(mac, expectedBytes)
}

/**
 * Computes a GitHub-format `sha256=<hex>` webhook signature using WebCrypto.
 */
export async function signGitHubWebhookPayload(payload: string | Uint8Array, secret: string): Promise<string> {
  const rawPayload = typeof payload === 'string'
    ? textEncoder.encode(payload)
    : payload
  const payloadBytes = new Uint8Array(new ArrayBuffer(rawPayload.byteLength))
  payloadBytes.set(rawPayload)

  const key = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, payloadBytes))
  const hex = Array.from(mac, byte => byte.toString(16).padStart(2, '0')).join('')
  return `sha256=${hex}`
}

export interface PrForkTrustDecision {
  isFork: boolean
  trustTier: TrustTier
  allowedOutputs: SafeOutputType[]
}

/**
 * Clamps trust tier and allowed outputs for cross-repository fork pull requests.
 * When `head.repo.full_name !== base.repo.full_name` (or head repo is missing),
 * trust is always `'untrusted'` and outputs are restricted to `['post_review', 'comment']`.
 */
export function evaluatePrForkTrust(options: {
  baseRepoFullName: string
  headRepoFullName: string | null | undefined
  requestedOutputs?: readonly SafeOutputType[]
}): PrForkTrustDecision {
  const baseNormalized = options.baseRepoFullName.trim().toLowerCase()
  const headNormalized = options.headRepoFullName?.trim().toLowerCase() ?? ''
  const isFork = !baseNormalized || !headNormalized || headNormalized !== baseNormalized

  if (isFork) {
    const requested = options.requestedOutputs ?? FORK_ALLOWED_OUTPUTS
    const clamped = [...new Set(requested)].filter(output => FORK_ALLOWED_OUTPUTS.includes(output))
    return {
      isFork: true,
      trustTier: 'untrusted',
      allowedOutputs: clamped.length > 0 ? clamped : [...FORK_ALLOWED_OUTPUTS],
    }
  }

  const requested = options.requestedOutputs ?? ['post_review', 'comment']
  return {
    isFork: false,
    trustTier: 'trusted',
    allowedOutputs: [...new Set(requested)],
  }
}

export type ExecutionPlane = 'plane1' | 'plane2'

/** Who wrote an issue or pull request, in GitHub's own fields. */
export interface Authored {
  user?: Record<string, unknown>
  author_association?: string
}

function authored(item: Record<string, unknown>): Authored {
  const user = asObj(item.user)
  const association = asNonEmptyString(item.author_association)
  return { ...(user ? { user } : {}), ...(association ? { author_association: association } : {}) }
}

export type ClassifiedWebhookEvent
  = | { _tag: 'Ignore', reason: string }
    | {
      _tag: 'ReviewPr'
      repo: string
      owner: string
      name: string
      prNumber: number
      headSha: string
      baseRef: string
      baseSha?: string
      isFork: boolean
      trustTier: TrustTier
      allowedOutputs: SafeOutputType[]
      fullReview: boolean
      actor?: string
      /** The pull request as GitHub sent it. Set when a push or a new pull request starts the review. */
      authored?: Authored
      /** The author took the `[skip review]` line away. */
      wantsReviewAgain?: true
      installationId?: number
    }
    | {
      _tag: 'CommentCommand'
      repo: string
      owner: string
      name: string
      number: number
      isPr: boolean
      commentId: number
      commentBody: string
      actor: string
      authorAssociation?: string
      command: GitHubCommand
      plane: ExecutionPlane
      installationId?: number
    }
    | {
      _tag: 'InteractiveControl'
      repo: string
      owner: string
      name: string
      number: number
      isPr: boolean
      commentId: number
      actor: string
      actions: InteractiveAction[]
      plane: ExecutionPlane
      installationId?: number
    }
    | {
      _tag: 'ReviewCommentReply'
      repo: string
      owner: string
      name: string
      prNumber: number
      commentId: number
      inReplyToId?: number
      commentBody: string
      actor: string
      authorAssociation?: string
      path?: string
      line?: number
      headSha?: string
      installationId?: number
    }
    | {
      _tag: 'TriageIssue'
      repo: string
      owner: string
      name: string
      issueNumber: number
      title: string
      body: string
      action: 'opened' | 'labeled'
      labelName?: string
      actor: string
      authored: Authored
      plane: ExecutionPlane
      installationId?: number
    }
    | {
      _tag: 'CheckSuiteCompleted'
      repo: string
      owner: string
      name: string
      headSha: string
      conclusion: string | null
      prNumbers: number[]
      checkSuiteId?: number
      installationId?: number
    }
    | {
      _tag: 'MergedPr'
      repo: string
      owner: string
      name: string
      prNumber: number
      title: string
      body: string
      headSha: string
      mergedAt: string
      autoMerged: boolean
      isRevert: boolean
      revertTarget?: RevertTarget
      installationId?: number
    }

export interface ClassifyWebhookEventInput {
  eventName: string
  payload: unknown
  botHandle?: string
}

function asObj(value: unknown): Record<string, unknown> | null {
  return isPlainObject(value) ? value : null
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string')
    return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function asPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function extractRepoContext(payload: Record<string, unknown>): {
  repo: string
  owner: string
  name: string
  defaultBranch?: string
  installationId?: number
} | null {
  const repository = asObj(payload.repository)
  const fullName = asNonEmptyString(repository?.full_name)
  if (!fullName)
    return null
  const parts = fullName.split('/')
  if (parts.length !== 2 || !parts[0] || !parts[1])
    return null
  const installation = asObj(payload.installation)
  const installationId = asPositiveInt(installation?.id)
  const defaultBranch = asNonEmptyString(repository?.default_branch)
  return {
    repo: fullName,
    owner: parts[0],
    name: parts[1],
    ...(defaultBranch !== undefined ? { defaultBranch } : {}),
    ...(installationId !== undefined ? { installationId } : {}),
  }
}

function isBotAccount(value: unknown): boolean {
  const user = asObj(value)
  return asNonEmptyString(user?.type)?.toLowerCase() === 'bot'
    || /\[bot\]$/i.test(asNonEmptyString(user?.login) ?? '')
}

function extractSenderLogin(payload: Record<string, unknown>): string | undefined {
  return asNonEmptyString(asObj(payload.sender)?.login)
}

function parseCommandWithFallback(body: string, botHandle?: string): ReturnType<typeof parseGitHubCommand> {
  const handle = botHandle?.trim().replace(/^@+/, '') || 'pulld'
  const primary = parseGitHubCommand(body, handle)
  if (primary._tag === 'Command')
    return primary
  if (handle.toLowerCase() !== 'pulld') {
    const fallback = parseGitHubCommand(body, 'pulld')
    if (fallback._tag === 'Command')
      return fallback
  }
  return primary
}

function bodyMentionsHandle(body: string, botHandle?: string): boolean {
  const lower = body.toLowerCase()
  if (lower.includes('@pulld'))
    return true
  const handle = botHandle?.trim().replace(/^@+/, '').toLowerCase()
  return Boolean(handle && lower.includes(`@${handle}`))
}

/**
 * Classifies an incoming GitHub webhook delivery into a typed Plane 1 / Plane 2 action
 * while filtering bot loops, drafts, and unactionable noise.
 */
export function classifyWebhookEvent(input: ClassifyWebhookEventInput): ClassifiedWebhookEvent {
  const payload = asObj(input.payload)
  if (!payload)
    return { _tag: 'Ignore', reason: 'Webhook payload is not a JSON object.' }

  const repoCtx = extractRepoContext(payload)
  if (!repoCtx)
    return { _tag: 'Ignore', reason: 'Webhook payload is missing repository context.' }

  const eventName = input.eventName.trim().toLowerCase()
  const action = asNonEmptyString(payload.action)?.toLowerCase() ?? ''
  const actor = extractSenderLogin(payload)
  const baseMeta = {
    repo: repoCtx.repo,
    owner: repoCtx.owner,
    name: repoCtx.name,
    ...(repoCtx.installationId !== undefined ? { installationId: repoCtx.installationId } : {}),
  }

  switch (eventName) {
    case 'pull_request': {
      const pr = asObj(payload.pull_request)
      const prNumber = asPositiveInt(pr?.number)
      if (!pr || prNumber === undefined)
        return { _tag: 'Ignore', reason: 'Missing pull_request payload.' }

      if (action === 'closed') {
        if (pr.merged !== true)
          return { _tag: 'Ignore', reason: 'Pull request closed without merge.' }
        const headSha = asNonEmptyString(asObj(pr.head)?.sha) ?? ''
        const mergedAt = asNonEmptyString(pr.merged_at) ?? new Date().toISOString()
        const title = typeof pr.title === 'string' ? pr.title : ''
        const body = typeof pr.body === 'string' ? pr.body : ''
        const revertTarget = detectRevertTarget(title, body)
        const isRevert = revertTarget !== null
          && (revertTarget.targetRepo === undefined || revertTarget.targetRepo.trim().toLowerCase() === repoCtx.repo.toLowerCase())
        return {
          _tag: 'MergedPr',
          ...baseMeta,
          prNumber,
          title,
          body,
          headSha,
          mergedAt,
          autoMerged: pr.auto_merge !== null && pr.auto_merge !== undefined,
          isRevert,
          ...(isRevert ? { revertTarget } : {}),
        }
      }

      const wantsReviewAgain = action === 'edited' && readSkipLine(asObj(asObj(payload.changes)?.body)?.from) !== undefined && readSkipLine(pr.body) === undefined
      if (!wantsReviewAgain && !['opened', 'synchronize', 'reopened', 'ready_for_review'].includes(action))
        return { _tag: 'Ignore', reason: `Ignored pull_request action "${action}".` }

      if (pr.draft === true)
        return { _tag: 'Ignore', reason: 'Draft pull request.' }

      if (isBotAccount(pr.user))
        return { _tag: 'Ignore', reason: 'A bot opened this pull request.' }

      if (isBotAccount(payload.sender))
        return { _tag: 'Ignore', reason: 'Bot-authored pull_request event ignored to prevent loops.' }

      const headObj = asObj(pr.head)
      const baseObj = asObj(pr.base)
      const headSha = asNonEmptyString(headObj?.sha)
      const baseRef = asNonEmptyString(baseObj?.ref) ?? repoCtx.defaultBranch ?? 'main'
      const baseSha = asNonEmptyString(baseObj?.sha)
      if (!headSha || !SHA_PATTERN.test(headSha))
        return { _tag: 'Ignore', reason: 'Pull request head SHA is missing or invalid.' }

      const headRepoFullName = asNonEmptyString(asObj(headObj?.repo)?.full_name)
      const baseRepoFullName = asNonEmptyString(asObj(baseObj?.repo)?.full_name) ?? repoCtx.repo
      const forkTrust = evaluatePrForkTrust({
        baseRepoFullName,
        headRepoFullName,
        requestedOutputs: ['post_review', 'comment', 'enable_auto_merge'],
      })

      return {
        _tag: 'ReviewPr',
        ...baseMeta,
        prNumber,
        headSha,
        baseRef,
        ...(baseSha !== undefined ? { baseSha } : {}),
        isFork: forkTrust.isFork,
        trustTier: forkTrust.trustTier,
        allowedOutputs: forkTrust.allowedOutputs,
        fullReview: action !== 'synchronize',
        ...(actor !== undefined ? { actor } : {}),
        authored: authored(pr),
        ...(wantsReviewAgain ? { wantsReviewAgain } : {}),
      }
    }

    case 'issue_comment': {
      if (isBotAccount(payload.sender))
        return { _tag: 'Ignore', reason: 'Bot-authored issue_comment ignored to prevent loops.' }

      const comment = asObj(payload.comment)
      const issue = asObj(payload.issue)
      const number = asPositiveInt(issue?.number)
      const commentId = asPositiveInt(comment?.id)
      const commentBody = typeof comment?.body === 'string' ? comment.body : ''
      if (!comment || !issue || number === undefined || commentId === undefined || !actor)
        return { _tag: 'Ignore', reason: 'Missing issue_comment fields.' }

      const isPr = issue.pull_request !== null && issue.pull_request !== undefined

      if (action === 'edited') {
        const beforeBody = typeof asObj(asObj(payload.changes)?.body)?.from === 'string'
          ? String(asObj(asObj(payload.changes)?.body)?.from)
          : ''
        if (!commentBody.includes('<!-- pulld:action:') || !beforeBody.includes('<!-- pulld:action:'))
          return { _tag: 'Ignore', reason: 'Edited comment does not contain interactive Pulld controls.' }
        const checked = detectCheckedControls(beforeBody, commentBody)
        if (checked.length === 0)
          return { _tag: 'Ignore', reason: 'No newly checked Pulld action checkboxes.' }
        const needsPlane2 = checked.some(item => item.kind === 'fix' || item.kind === 'implement-plan')
        return {
          _tag: 'InteractiveControl',
          ...baseMeta,
          number,
          isPr,
          commentId,
          actor,
          actions: checked,
          plane: needsPlane2 ? 'plane2' : 'plane1',
        }
      }

      if (action !== 'created')
        return { _tag: 'Ignore', reason: `Ignored issue_comment action "${action}".` }

      if (commentBody.includes('<!-- pulld:'))
        return { _tag: 'Ignore', reason: 'Comment carries Pulld bot marker.' }

      const parsed = parseCommandWithFallback(commentBody, input.botHandle)
      if (parsed._tag !== 'Command')
        return { _tag: 'Ignore', reason: 'Comment does not contain a recognized Pulld command.' }

      const authorAssociation = asNonEmptyString(comment.author_association)
      const plane: ExecutionPlane = parsed.command._tag === 'Repair' || parsed.command._tag === 'Run'
        ? 'plane2'
        : 'plane1'

      return {
        _tag: 'CommentCommand',
        ...baseMeta,
        number,
        isPr,
        commentId,
        commentBody,
        actor,
        ...(authorAssociation !== undefined ? { authorAssociation } : {}),
        command: parsed.command,
        plane,
      }
    }

    case 'pull_request_review_comment': {
      if (action !== 'created')
        return { _tag: 'Ignore', reason: `Ignored pull_request_review_comment action "${action}".` }
      if (isBotAccount(payload.sender))
        return { _tag: 'Ignore', reason: 'Bot-authored review comment ignored to prevent loops.' }

      const comment = asObj(payload.comment)
      const pr = asObj(payload.pull_request)
      const prNumber = asPositiveInt(pr?.number)
      const commentId = asPositiveInt(comment?.id)
      const commentBody = typeof comment?.body === 'string' ? comment.body : ''
      if (!comment || !pr || prNumber === undefined || commentId === undefined || !actor)
        return { _tag: 'Ignore', reason: 'Missing pull_request_review_comment fields.' }
      if (commentBody.includes('<!-- pulld:'))
        return { _tag: 'Ignore', reason: 'Review comment carries Pulld bot marker.' }

      const authorAssociation = asNonEmptyString(comment.author_association)?.toUpperCase()
      if (!authorAssociation || !TRUSTED_ASSOCIATIONS.has(authorAssociation))
        return { _tag: 'Ignore', reason: 'Review comment author is not a repository maintainer.' }

      const inReplyToId = asPositiveInt(comment.in_reply_to_id)
      if (inReplyToId === undefined && !bodyMentionsHandle(commentBody, input.botHandle))
        return { _tag: 'Ignore', reason: 'Top-level review comment does not mention Pulld.' }

      const path = asNonEmptyString(comment.path)
      const line = asPositiveInt(comment.line) ?? asPositiveInt(comment.original_line)
      const headSha = asNonEmptyString(asObj(pr.head)?.sha)
      return {
        _tag: 'ReviewCommentReply',
        ...baseMeta,
        prNumber,
        commentId,
        ...(inReplyToId !== undefined ? { inReplyToId } : {}),
        commentBody,
        actor,
        authorAssociation,
        ...(path !== undefined ? { path } : {}),
        ...(line !== undefined ? { line } : {}),
        ...(headSha !== undefined ? { headSha } : {}),
      }
    }

    case 'issues': {
      if (isBotAccount(payload.sender))
        return { _tag: 'Ignore', reason: 'Bot-authored issue event ignored to prevent loops.' }

      const issue = asObj(payload.issue)
      const issueNumber = asPositiveInt(issue?.number)
      if (!issue || issueNumber === undefined || !actor)
        return { _tag: 'Ignore', reason: 'Missing issue fields.' }

      const title = typeof issue.title === 'string' ? issue.title : ''
      const body = typeof issue.body === 'string' ? issue.body : ''
      if (body.includes('<!-- pulld:state:'))
        return { _tag: 'Ignore', reason: 'Internal Pulld state issue ignored.' }

      const issueAuthorType = asNonEmptyString(asObj(issue.user)?.type)?.toLowerCase()
      if (action === 'opened') {
        if (issueAuthorType === 'bot')
          return { _tag: 'Ignore', reason: 'Bot-opened issue ignored.' }
        return {
          _tag: 'TriageIssue',
          ...baseMeta,
          issueNumber,
          title,
          body,
          action: 'opened',
          actor,
          authored: authored(issue),
          plane: 'plane1',
        }
      }

      if (action === 'labeled') {
        const labelName = asNonEmptyString(asObj(payload.label)?.name)
        if (labelName !== 'pulld:triage' && labelName !== 'pulld:implement' && labelName !== 'ready')
          return { _tag: 'Ignore', reason: `Ignored issue label "${labelName ?? ''}".` }
        return {
          _tag: 'TriageIssue',
          ...baseMeta,
          issueNumber,
          title,
          body,
          action: 'labeled',
          labelName,
          actor,
          authored: authored(issue),
          plane: labelName === 'pulld:triage' ? 'plane1' : 'plane2',
        }
      }

      return { _tag: 'Ignore', reason: `Ignored issues action "${action}".` }
    }

    case 'check_run': {
      if (action !== 'rerequested')
        return { _tag: 'Ignore', reason: `Ignored check_run action "${action}".` }

      const checkRun = asObj(payload.check_run)
      const checkName = asNonEmptyString(checkRun?.name)?.toLowerCase() ?? ''
      if (!checkName.startsWith('pulld'))
        return { _tag: 'Ignore', reason: `Ignored non-Pulld check_run "${checkName}".` }

      const headSha = asNonEmptyString(checkRun?.head_sha)
      const pullRequests = Array.isArray(checkRun?.pull_requests) ? checkRun.pull_requests : []
      const firstPr = asObj(pullRequests[0])
      const prNumber = asPositiveInt(firstPr?.number)
      if (!headSha || !SHA_PATTERN.test(headSha) || prNumber === undefined)
        return { _tag: 'Ignore', reason: 'Check run rerequest is missing pull request or head SHA.' }

      const headRepoUrl = asNonEmptyString(asObj(asObj(firstPr?.head)?.repo)?.url)
      const baseRepoUrl = asNonEmptyString(asObj(asObj(firstPr?.base)?.repo)?.url)
      const headRepoName = asNonEmptyString(asObj(asObj(firstPr?.head)?.repo)?.full_name)
        ?? (headRepoUrl && baseRepoUrl && headRepoUrl.toLowerCase() === baseRepoUrl.toLowerCase() ? repoCtx.repo : undefined)
      const forkTrust = evaluatePrForkTrust({
        baseRepoFullName: repoCtx.repo,
        headRepoFullName: headRepoName,
        requestedOutputs: ['post_review', 'comment'],
      })
      const baseRef = asNonEmptyString(asObj(firstPr?.base)?.ref) ?? repoCtx.defaultBranch ?? 'main'
      const baseSha = asNonEmptyString(asObj(firstPr?.base)?.sha)

      return {
        _tag: 'ReviewPr',
        ...baseMeta,
        prNumber,
        headSha,
        baseRef,
        ...(baseSha !== undefined ? { baseSha } : {}),
        isFork: forkTrust.isFork,
        trustTier: forkTrust.trustTier,
        allowedOutputs: forkTrust.allowedOutputs,
        fullReview: true,
        ...(actor !== undefined ? { actor } : {}),
      }
    }

    case 'check_suite': {
      if (action !== 'completed')
        return { _tag: 'Ignore', reason: `Ignored check_suite action "${action}".` }

      const suite = asObj(payload.check_suite)
      const headSha = asNonEmptyString(suite?.head_sha)
      if (!headSha || !SHA_PATTERN.test(headSha))
        return { _tag: 'Ignore', reason: 'Check suite is missing valid head_sha.' }

      const pullRequests = Array.isArray(suite?.pull_requests) ? suite.pull_requests : []
      const prNumbers: number[] = []
      for (const rawPr of pullRequests) {
        const num = asPositiveInt(asObj(rawPr)?.number)
        if (num !== undefined && !prNumbers.includes(num))
          prNumbers.push(num)
      }
      if (prNumbers.length === 0)
        return { _tag: 'Ignore', reason: 'Check suite is not associated with any pull request.' }

      const conclusion = typeof suite?.conclusion === 'string' ? suite.conclusion.trim().toLowerCase() : null
      const checkSuiteId = asPositiveInt(suite?.id)
      return {
        _tag: 'CheckSuiteCompleted',
        ...baseMeta,
        headSha,
        conclusion,
        prNumbers,
        ...(checkSuiteId !== undefined ? { checkSuiteId } : {}),
      }
    }

    default:
      return { _tag: 'Ignore', reason: `Unsupported webhook event "${eventName}".` }
  }
}

export interface FetchTrustedDefaultBranchRulesOptions {
  owner: string
  name: string
  token: string
  /** Optional ref override (defaults to `HEAD`, the repository's default branch). */
  ref?: string
  /** Optional list of rule files (defaults to TRUSTED_RULE_FILES). */
  files?: readonly string[]
  apiUrl?: string
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}

export interface TrustedOverlayBundle {
  defaultBranch: string
  commitSha?: string
  files: Record<string, string>
  /** True when GitHub GraphQL returned any error entries alongside partial data. */
  hadPartialErrors?: boolean
  /** Queried paths whose GraphQL object existed but could not be read as a bounded UTF-8 text blob. */
  incompleteFiles?: string[]
}

/**
 * Loads trusted repository rules (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `GLOSSARY.md`,
 * `COPY.md`, `VISION.md`, `REVIEW.md`, `.pulld.yaml`) from the repository's default branch
 * in a single GitHub GraphQL request. Pure fetch/WebCrypto runtime-agnostic helper.
 */
export async function fetchTrustedDefaultBranchRules(
  options: FetchTrustedDefaultBranchRulesOptions,
): Promise<Result<TrustedOverlayBundle, TaskFailure>> {
  const ref = options.ref?.trim() || 'HEAD'
  if (!SAFE_GIT_REF_PATTERN.test(ref) || ref.includes('..')) {
    return err({ _tag: 'Configuration', message: `Invalid git ref for trusted rule loader: "${ref}".` })
  }

  const targetFiles = options.files && options.files.length > 0 ? options.files : TRUSTED_RULE_FILES
  const varDecls = ['$owner: String!', '$name: String!']
  const fieldLines: string[] = []
  const variables: Record<string, string> = {
    owner: options.owner,
    name: options.name,
  }

  for (let i = 0; i < targetFiles.length; i++) {
    const file = targetFiles[i]!
    const varName = `e${i}`
    varDecls.push(`$${varName}: String!`)
    fieldLines.push(`    f${i}: object(expression: $${varName}) { ... on Blob { text byteSize isBinary } }`)
    variables[varName] = `${ref}:${file}`
  }

  const query = [
    `query PulldTrustedRules(${varDecls.join(', ')}) {`,
    '  repository(owner: $owner, name: $name) {',
    '    defaultBranchRef {',
    '      name',
    '      target { ... on Commit { oid } }',
    '    }',
    ...fieldLines,
    '  }',
    '}',
  ].join('\n')

  const fetchFn = options.fetch ?? globalThis.fetch
  const apiBase = (options.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '')

  let response: Response
  try {
    response = await fetchFn(`${apiBase}/graphql`, {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${options.token}`,
        'accept': 'application/vnd.github+json',
        'content-type': 'application/json',
        'user-agent': 'pulld',
        'x-github-api-version': '2022-11-28',
      },
      body: JSON.stringify({ query, variables }),
      ...(options.signal ? { signal: options.signal } : {}),
    })
  }
  catch (cause) {
    const detail = cause instanceof Error && cause.message ? ` (${cause.message})` : ''
    return err({ _tag: 'Transient', message: `Failed to fetch trusted repository rules via GraphQL${detail}.` })
  }

  if (!response.ok) {
    return err({
      _tag: response.status >= 500 ? 'Transient' : [401, 403].includes(response.status) ? 'Authorization' : 'Permanent',
      message: `GitHub GraphQL returned HTTP ${response.status} while loading trusted rules.`,
    })
  }

  let parsed: unknown
  try {
    parsed = await response.json()
  }
  catch {
    return err({ _tag: 'Permanent', message: 'GitHub GraphQL returned invalid JSON while loading trusted rules.' })
  }

  const root = asObj(parsed)
  if (!root)
    return err({ _tag: 'Permanent', message: 'GitHub GraphQL response was not an object.' })

  const graphqlErrors = Array.isArray(root.errors) ? root.errors : []
  const hadPartialErrors = graphqlErrors.length > 0
  if (hadPartialErrors && !asObj(asObj(root.data)?.repository)) {
    const firstMsg = asNonEmptyString(asObj(graphqlErrors[0])?.message) ?? 'unknown GraphQL error'
    return err({ _tag: 'Permanent', message: `GitHub GraphQL error while loading trusted rules: ${firstMsg}.` })
  }

  const repository = asObj(asObj(root.data)?.repository)
  if (!repository)
    return err({ _tag: 'Permanent', message: `Repository ${options.owner}/${options.name} not found in GraphQL response.` })

  const defaultBranchRef = asObj(repository.defaultBranchRef)
  const defaultBranch = asNonEmptyString(defaultBranchRef?.name) ?? 'main'
  const commitSha = asNonEmptyString(asObj(defaultBranchRef?.target)?.oid)

  const files: Record<string, string> = {}
  const incompleteFiles: string[] = []
  for (let i = 0; i < targetFiles.length; i++) {
    const fileName = targetFiles[i]!
    const rawEntry = repository[`f${i}`]
    if (rawEntry === null || rawEntry === undefined)
      continue
    const blob = asObj(rawEntry)
    if (!blob || blob.isBinary === true || typeof blob.text !== 'string') {
      incompleteFiles.push(fileName)
      continue
    }
    const byteSize = typeof blob.byteSize === 'number' && Number.isFinite(blob.byteSize)
      ? blob.byteSize
      : textEncoder.encode(blob.text).byteLength
    if (byteSize > MAX_RULE_FILE_BYTES) {
      incompleteFiles.push(fileName)
      continue
    }
    files[fileName] = blob.text
  }

  return ok({
    defaultBranch,
    ...(commitSha !== undefined ? { commitSha } : {}),
    files,
    ...(hadPartialErrors ? { hadPartialErrors: true } : {}),
    ...(incompleteFiles.length > 0 ? { incompleteFiles } : {}),
  })
}

export type AdvisoryCiStatus = 'passed' | 'failed' | 'pending'

export interface AdvisoryCheckRunInput {
  id?: number
  name: string
  status: string
  conclusion: string | null
  appId?: number | null
}

export interface AdvisoryCommitStatusInput {
  context: string
  state: string
}

export interface AdvisoryRequiredCheckSpec {
  context: string
  appId?: number
}

export type AdvisoryRequiredContextsRead
  = | { _tag: 'Known', contexts: readonly string[], checks?: readonly AdvisoryRequiredCheckSpec[] }
    | { _tag: 'Unknown', reason: string }

export interface AdvisoryCiAssessment {
  status: AdvisoryCiStatus
  hasExternalCi: boolean
}

const ADVISORY_FAILING_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'cancelled',
  'action_required',
  'startup_failure',
  'stale',
])
const ADVISORY_PASSING_CONCLUSIONS = new Set(['success', 'neutral', 'skipped'])
const ADVISORY_PULLD_OWNED_CONTEXTS = new Set([
  'pulld',
  'pulld / review',
  'pulld / repair',
  'pulld / verify',
  'review / pulld',
])

function isPulldOwnedContext(name: string): boolean {
  return ADVISORY_PULLD_OWNED_CONTEXTS.has(name.trim().toLowerCase())
}

function checkRunMatchesRequired(
  run: { name: string, appId?: number | null },
  spec: AdvisoryRequiredCheckSpec,
): boolean {
  if (run.name.trim() !== spec.context)
    return false
  if (spec.appId === undefined)
    return true
  return typeof run.appId === 'number' && run.appId === spec.appId
}

/**
 * Pure, runtime-agnostic full head CI evaluator across all check runs, commit statuses,
 * and required branch protection / ruleset contexts. Fails closed whenever required contexts
 * are unknown, reads are incomplete, or any required/external check is pending or failed.
 */
export function evaluateHeadCiStatus(input: {
  checkRuns: readonly AdvisoryCheckRunInput[]
  commitStatuses?: readonly AdvisoryCommitStatusInput[]
  requiredContexts: AdvisoryRequiredContextsRead
  readComplete?: boolean
  excludePulld?: boolean
  /** Exact in-progress review check run ID to exempt during preflight CI evaluation. */
  exemptCheckRunId?: number
  /** Expected GitHub App ID owning `exemptCheckRunId`. */
  exemptCheckRunAppId?: number
}): AdvisoryCiAssessment {
  const excludePulld = input.excludePulld ?? true
  const rawRequired: readonly AdvisoryRequiredCheckSpec[] = input.requiredContexts._tag === 'Known'
    ? (input.requiredContexts.checks ?? input.requiredContexts.contexts.map(context => ({ context })))
    : []
  const enforcedRequired = rawRequired.filter(spec => spec.context.trim().length > 0)
  const requiredNames = new Set(enforcedRequired.map(spec => spec.context.trim()))

  const exemptRun = input.exemptCheckRunId !== undefined
    ? input.checkRuns.find(run =>
        run.id === input.exemptCheckRunId
        && (input.exemptCheckRunAppId === undefined || run.appId === undefined || run.appId === null || run.appId === input.exemptCheckRunAppId),
      )
    : undefined

  const isExemptRun = (run: AdvisoryCheckRunInput): boolean =>
    exemptRun !== undefined && run === exemptRun

  const isExemptRequiredSpec = (spec: AdvisoryRequiredCheckSpec): boolean => {
    if (!exemptRun)
      return false
    if (exemptRun.name.trim() !== spec.context)
      return false
    if (spec.appId !== undefined) {
      const effectiveAppId = typeof exemptRun.appId === 'number' ? exemptRun.appId : input.exemptCheckRunAppId
      return effectiveAppId !== undefined && effectiveAppId === spec.appId
    }
    return true
  }

  const include = (name: string): boolean => {
    const trimmed = name.trim()
    if (!trimmed)
      return false
    if (requiredNames.has(trimmed))
      return true
    return !(excludePulld && isPulldOwnedContext(trimmed))
  }

  const relevantRuns = input.checkRuns.filter(run => !isExemptRun(run) && include(run.name))
  const relevantStatuses = (input.commitStatuses ?? []).filter(status => include(status.context))
  const hasExternalCi = relevantRuns.some(run => !isPulldOwnedContext(run.name)) || relevantStatuses.length > 0

  const passingRuns: Array<{ name: string, appId?: number | null }> = []
  const unresolvedRuns: Array<{ name: string, appId?: number | null }> = []
  const passingStatuses: Array<{ context: string }> = []
  const unresolvedStatuses: Array<{ context: string }> = []

  let hasPending = input.requiredContexts._tag === 'Unknown' || input.readComplete === false
  if (relevantRuns.length === 0 && relevantStatuses.length === 0)
    hasPending = true

  for (const run of relevantRuns) {
    const status = run.status.trim().toLowerCase()
    const conclusion = run.conclusion?.trim().toLowerCase() ?? ''
    if (status === 'completed') {
      if (ADVISORY_FAILING_CONCLUSIONS.has(conclusion))
        return { status: 'failed', hasExternalCi }
      if (ADVISORY_PASSING_CONCLUSIONS.has(conclusion)) {
        passingRuns.push(run)
      }
      else {
        hasPending = true
        unresolvedRuns.push(run)
      }
    }
    else {
      hasPending = true
      unresolvedRuns.push(run)
    }
  }

  for (const status of relevantStatuses) {
    const state = status.state.trim().toLowerCase()
    if (state === 'failure' || state === 'error')
      return { status: 'failed', hasExternalCi }
    if (state === 'success') {
      passingStatuses.push(status)
    }
    else {
      hasPending = true
      unresolvedStatuses.push(status)
    }
  }

  for (const spec of enforcedRequired) {
    if (isExemptRequiredSpec(spec))
      continue
    const hasPassing = passingRuns.some(run => checkRunMatchesRequired(run, spec))
      || (spec.appId === undefined && passingStatuses.some(s => s.context.trim() === spec.context))
    const hasUnresolved = unresolvedRuns.some(run => checkRunMatchesRequired(run, spec))
      || (spec.appId === undefined && unresolvedStatuses.some(s => s.context.trim() === spec.context))
    if (!hasPassing || hasUnresolved) {
      hasPending = true
      break
    }
  }

  return {
    status: hasPending ? 'pending' : 'passed',
    hasExternalCi,
  }
}
