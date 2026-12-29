import type { ClosedFinding } from '../core/closing.ts'
import type { Memory } from '../core/memory.ts'
import type { ReviewResult } from '../core/result.ts'
import type { GitHubAccess, GitHubAppAuth } from '../github-auth.ts'
import type { GitHubRestHelper } from '../github.ts'
import type { ReviewBranding } from '../license.ts'
import type { ClassifierMode } from '../presets/classifier.ts'
import type { MergeRiskPolicy } from '../presets/merge-risk.ts'
import type { ReviewPolicy } from '../presets/policy.ts'
import type { PublisherIdentity } from '../profile.ts'
import type { HarnessIssueCategory, SafeOutputProposal, SafeOutputType } from '../protocol.ts'
import type { ObserveShadowMarkerState, PartialReview, RepairLineageState, ReviewRiskFlag, ReviewScoreBreakdown, ReviewVerdict } from '../review-format.ts'
import type { Result, TaskFailure } from '../types.ts'
import type { ReviewFacts } from './review-comment.ts'
import { githubId, githubObject } from '../github-auth.ts'
import { normalizeStateKey } from '../protocol.ts'

export const MAX_STATE_ISSUE_PAGES = 10

const TRUSTED_AUTHOR_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])
const BUILTIN_TRUSTED_BOT_LOGINS = new Set(['github-actions[bot]'])

export interface SafePublisherOptions extends ReviewBranding {
  reviewContext?: string[]
  repository: string
  allowedOutputs: readonly SafeOutputType[]
  token?: string
  appAuth?: GitHubAppAuth
  identity?: PublisherIdentity
  protectedPaths?: readonly string[]
  privateDetails?: readonly string[]
  /** Required when publishing `upsert_issue`: binds the job to one normalized stateKey. */
  allowedStateKey?: string
  /** Optional target PR/issue numbers permitted for comment, post_review, reply_review_comment, set_labels, enable_auto_merge, triage_issue, and update_pr proposals. */
  allowedTargetNumbers?: readonly number[]
  /** The comment of a person that this job answers, as GitHub named it in the event. `isTrusted` is false on a pull request from a fork. */
  replyTo?: { commentId: number, isTrusted: boolean }
  /** When set, every `propose_patch` proposal must explicitly set `targetPrNumber` to this PR number (prevents opening or updating unrelated PRs during automatic repair). */
  requirePatchTargetPrNumber?: number
  workspaceDir?: string
  baseRef?: string
  /** When true, `baseRef` is already a literal GitHub branch name and must not have `origin/` or `refs/` qualifiers stripped. */
  baseRefIsLiteralBranch?: boolean
  baseSha?: string
  /** Exact base commit with verified review policy and file list. */
  reviewedBaseSha?: string
  /** Optional map of remote baseBranch names to exact commit SHAs verified during the warm verify loop. */
  verifiedBaseCommits?: ReadonlyMap<string, string>
  /** Optional map of patch head branch names to the exact base branch resolved during verification. */
  verifiedExpectedBaseBranches?: ReadonlyMap<string, string>
  headSha?: string
  backend?: string
  model?: string
  /** Optional HTTPS GitHub Actions run URL linked in review comment footers. */
  runUrl?: string
  /** Optional HTTPS AI policy URL linked in comment footers. */
  policyUrl?: string
  /** Allowed GitHub author logins for `update_pr` PR conformance edits (required when publishing `update_pr`). */
  allowedPrConformanceAuthors?: readonly string[]
  /** When true, also allows `update_pr` on Pulld-owned patch PRs verified via dedicated bot identity and branch-bound patch marker. */
  allowImplicitOwnedPatchPrConformance?: boolean
  idempotencyKey?: string
  jobId?: string
  /** Whether post_review is allowed to emit event: 'APPROVE' (default false; clamped to COMMENT). */
  allowApprove?: boolean
  /** Whether post_review posts inline review threads for non-blocking follow-up findings (default false; blocking only). */
  inlineFollowUps?: boolean
  /** Whether propose_patch with targetPrNumber may push verified commits directly to a same-repo PR head branch (default false). */
  allowPushToPrBranch?: boolean
  /** Whether automated propose_patch diffs may add or modify `package.json` `scripts` entries (default false). */
  allowManifestScriptsChange?: boolean
  /** Optional unified diff text used to deterministically classify finding.scope on post_review. */
  diffText?: string
  /** Optional dismissed finding fingerprints suppressed from canonical review comments and inline threads. */
  dismissedFingerprints?: ReadonlySet<string>
  /** Those that a person closed, with what is known about them. */
  closed?: readonly ClosedFinding[]
  /** Optional automatic repair round lineage persisted in the canonical PR overview comment. */
  repairLineage?: RepairLineageState
  /** Optional explicit classifier observe-mode shadow state persisted in the canonical PR overview comment. */
  observeShadow?: ObserveShadowMarkerState
  /** Whether structured PR overview comments render 1-click follow-up action checkboxes (default true). */
  showControls?: boolean
  /** A ticked box can fold remarks like this away on the next pull requests. False for a fork, and where nobody listens. */
  remembers?: boolean
  /** What people called intentional on other pull requests. It only moves small remarks into a list of their own. */
  memories?: readonly Memory[]
  /** Optional accepted `@pulld` commands rendered in the review comment footer. */
  commands?: readonly string[]
  /** Optional risk flag displayed in canonical PR overview headlines when zero blocking findings exist. */
  riskFlag?: ReviewRiskFlag
  /** Optional score breakdown rendered in a collapsed `<details>` block above the review comment footer. */
  scoreBreakdown?: ReviewScoreBreakdown
  /** True when auto-merge is enabled for this pull request review. */
  autoMergeEnabled?: boolean
  /** Optional merge risk policy enforced on direct `enable_auto_merge` publication. */
  mergeRiskPolicy?: MergeRiskPolicy
  /** Active 4-axis classifier mode (`observe` | `enforce`). */
  classifierMode?: ClassifierMode
  /** True only when post-review governance in `enforce` mode approved relaxing a soft-floor Reviewable PR to Contained. */
  classifierSoftFloorApproved?: boolean
  /** True when diff inspection detected binary files (always fails closed on auto-merge). */
  hasBinaryFiles?: boolean
  /** Omit the `pulld:reviewed-sha` marker from overview comments when base policy was unverified. */
  omitReviewedShaMarker?: boolean
  /** The review did not cover the whole change. It never approves, and it never closes an earlier thread as fixed. */
  partial?: PartialReview
  /** The release that reviewed cannot answer whether an earlier problem is gone. */
  outdatedReviewer?: boolean
  /** Set when the caller did not read the earlier review, so the publisher keeps a blocker that `partial` does not clear. */
  keepEarlierBlocker?: boolean
  /** Names the files that a rule left out of the review. */
  notRead?: string
  facts?: ReviewFacts
  /** Old names of files in this change. */
  renames?: ReadonlyMap<string, string>
  /** Those files. Nothing in them can be called fixed. */
  unreadFiles?: readonly string[]
  /** The change needs a separate security check, which did not run because of the problems in this review. */
  securityCheckSkipped?: boolean
  /** What this review covers, for the next one. Missing when it did not cover the whole change. */
  coverage?: Pick<ReviewResult, 'full' | 'reviews' | 'settings' | 'covers' | 'judgement'>
  /** Everything apart from the findings of this review allows our auto-merge. */
  wantsAutoMerge?: boolean
  /** Optional review policy used for deterministic `triage_issue` outcome clamping and label syncing. */
  reviewPolicy?: ReviewPolicy
  fetch?: typeof globalThis.fetch
  graphql?: (query: string, variables?: Record<string, unknown>, signal?: AbortSignal) => Promise<Result<unknown, TaskFailure>>
  apiUrl?: string
  runGit?: (args: string[], cwd: string) => Promise<Result<string, TaskFailure>>
  /** Optional binary status verifier injected by Node callers; omits `node:child_process` in Worker runtimes. */
  verifyBinaryStatus?: (
    workspaceDir: string | undefined,
    baseSha: string | undefined,
    headSha: string | undefined,
    runGit?: (args: string[], cwd: string) => Promise<Result<string, TaskFailure>>,
  ) => Promise<'binary' | 'clean' | 'unknown'>
}

export type PublishedOutput
  = | { type: 'comment', id: number, url?: string, updated: boolean }
    | { type: 'post_review', id: number, /** The first line of the comment, for a check. */ title?: string, verdict?: ReviewVerdict, blockingCount?: number, /** A person should see it before the change merges. */ hasSmallerProblem?: true, uncheckedBlocker?: true, url?: string, reviewId?: number, updated?: boolean, resolvedThreads?: number }
    | { type: 'reply_review_comment', id: number, prNumber: number, commentId: number, url?: string, /** What we could not do. The reply itself is there. */ warning?: string }
    | { type: 'set_labels', number: number, added: string[], removed: string[] }
    | { type: 'create_issue', number: number, url?: string, created: boolean }
    | { type: 'upsert_issue', number: number, stateKey: string, url?: string, action: 'created' | 'updated' | 'closed' | 'noop' }
    | { type: 'propose_patch', branch: string, baseBranch?: string, prNumber: number, url?: string, created: boolean, draft: boolean, pushedToPrBranch?: boolean }
    | { type: 'enable_auto_merge', prNumber: number, mergeMethod: 'SQUASH' | 'MERGE' | 'REBASE', enabled: boolean }
    | { type: 'triage_issue', issueNumber: number, commentId: number, url?: string, updated: boolean, labels: string[] }
    | { type: 'update_pr', prNumber: number, url?: string, updated: boolean }
    | { type: 'report_harness_issue', category: HarnessIssueCategory, summary: string, details?: string }

export interface SafeOutputsPublisher {
  publish: (proposal: SafeOutputProposal, signal?: AbortSignal) => Promise<Result<PublishedOutput, TaskFailure>>
  publishAll: (proposals: readonly SafeOutputProposal[], signal?: AbortSignal) => Promise<Result<PublishedOutput[], TaskFailure>>
}

export interface TrustedStateAuthorOptions {
  actorLogin?: string
  appId?: number
}

export interface PublisherContext {
  readonly options: SafePublisherOptions
  readonly owner: string
  readonly name: string
  readonly repoPath: string
  readonly marker: string | undefined
  readonly github: GitHubRestHelper
  readonly githubGraphql: (
    access: GitHubAccess,
    query: string,
    variables?: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<Result<Record<string, unknown> | null, TaskFailure>>
  readonly resolveTrustOptions: (signal?: AbortSignal) => Promise<TrustedStateAuthorOptions>
  readonly publishedBranchAliases: Map<string, string>
  readonly publishedLocalBranches: Set<string>
}

export function formatPatchMarker(repository: string, branchName: string): string {
  return `<!-- pulld:patch:${repository.trim().toLowerCase()}:${branchName.trim()} -->`
}

export function formatIdempotencyMarker(key: string): string {
  return `<!-- pulld:idempotency:${key} -->`
}

export function formatStateMarker(stateKey: string): string {
  return `<!-- pulld:state:${normalizeStateKey(stateKey)} -->`
}

export function isTrustedMaintainerAuthor(item: Record<string, unknown>): boolean {
  return typeof item.author_association === 'string' && TRUSTED_AUTHOR_ASSOCIATIONS.has(item.author_association.toUpperCase())
}

/** A trusted historical comment may belong to another publisher. */
export function isReviewAuthor(item: Record<string, unknown>, options: TrustedStateAuthorOptions): boolean {
  const login = githubObject(item.user)?.login
  const actor = options.actorLogin?.trim().toLowerCase()
  const appId = githubObject(item.performed_via_github_app)?.id
  const author = typeof login === 'string' ? login.trim().toLowerCase() : ''
  if (options.appId !== undefined && githubId(appId))
    return appId === options.appId && (!actor || author === actor)
  if (actor)
    return author === actor
  return options.appId === undefined && BUILTIN_TRUSTED_BOT_LOGINS.has(author)
}

/** A person, or the workflow of somebody else, can write in the same place. So a decision counts only from who we are now. */
export function isOwnAuthor(item: Record<string, unknown>, { actorLogin, appId }: TrustedStateAuthorOptions): boolean {
  // The settings can hold a display name, and that is nobody's login.
  const isLogin = actorLogin !== undefined && /^[a-z\d][a-z\d-]*(?:\[bot\])?$/i.test(actorLogin.trim())
  return isReviewAuthor(item, { ...(isLogin ? { actorLogin } : {}), ...(appId !== undefined ? { appId } : {}) })
}

export function isTrustedBotAuthor(
  item: Record<string, unknown>,
  options: TrustedStateAuthorOptions = {},
): boolean {
  const user = githubObject(item.user)
  if (typeof user?.login === 'string') {
    const login = user.login.trim().toLowerCase()
    if (BUILTIN_TRUSTED_BOT_LOGINS.has(login))
      return true
    const configuredLogin = options.actorLogin?.trim().toLowerCase()
    if (configuredLogin && login === configuredLogin)
      return true
  }

  if (options.appId !== undefined && githubId(options.appId)) {
    const performedVia = githubObject(item.performed_via_github_app)
    if (performedVia && githubId(performedVia.id) && performedVia.id === options.appId)
      return true
  }

  return false
}

export function isTrustedStateAuthor(
  item: Record<string, unknown>,
  options: TrustedStateAuthorOptions = {},
): boolean {
  if (isTrustedMaintainerAuthor(item))
    return true
  return isTrustedBotAuthor(item, options)
}

const AI_DISCLOSURE_BLOCKQUOTE_PATTERN = /^\s*>\s*🤖\s*AI disclosure:/im

function formatSubtleDisclosure(disclosure: string): string {
  const trimmed = disclosure.trim()
  if (!trimmed)
    return ''
  if (/^<sub\b[^>]*>[\s\S]*<\/sub>$/i.test(trimmed) || AI_DISCLOSURE_BLOCKQUOTE_PATTERN.test(trimmed))
    return trimmed
  return `<sub>${trimmed}</sub>`
}

export function decorateBody(body: string, markers: readonly (string | undefined)[], disclosure?: string): string {
  const parts: string[] = [body.trimEnd()]
  const rawDisclosure = disclosure?.trim()
  const formattedDisclosure = rawDisclosure ? formatSubtleDisclosure(rawDisclosure) : ''
  const alreadyHasAiDisclosure = Boolean(
    rawDisclosure
    && AI_DISCLOSURE_BLOCKQUOTE_PATTERN.test(rawDisclosure)
    && AI_DISCLOSURE_BLOCKQUOTE_PATTERN.test(body),
  )
  if (formattedDisclosure && rawDisclosure && !alreadyHasAiDisclosure && !body.includes(rawDisclosure) && !body.includes(formattedDisclosure))
    parts.push(formattedDisclosure)
  const seen = new Set<string>()
  for (const marker of markers) {
    if (marker && !seen.has(marker) && !body.includes(marker)) {
      seen.add(marker)
      parts.push(marker)
    }
  }
  return parts.filter(part => part.length > 0).join('\n\n')
}

export function normalizeBaseBranch(baseRef?: string): string {
  const trimmed = baseRef?.trim()
  if (!trimmed)
    return 'main'
  return trimmed.replace(/^(?:refs\/remotes\/origin\/|refs\/heads\/|origin\/)/, '')
}

export function isUnsafeRawDiffPath(filePath: string): boolean {
  if (filePath.length === 0 || filePath.includes('\0'))
    return true
  if (filePath.startsWith('/') || filePath.startsWith('\\') || /^[a-z]:/i.test(filePath))
    return true
  const segments = filePath.replace(/\\/g, '/').split('/')
  return segments.includes('..')
}
