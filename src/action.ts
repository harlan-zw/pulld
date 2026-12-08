import type { GitHubAccess, GitHubAppAuth } from './github-auth.ts'
import type { EaseTier, MergeRiskFloorResult, PullRequestFile } from './presets/merge-risk.ts'
import type { PublisherIdentity } from './profile.ts'
import type {
  AgentBackend,
  ConcreteAgentBackend,
  JobEvent,
  JobSpec,
  JobTerminalStatus,
  JobTrigger,
  ModelTier,
  RelayToClientFrame,
  SafeOutputProposal,
  SafeOutputType,
  ToolDescriptor,
  ToolRequestFrame,
  TrustTier,
} from './protocol.ts'
import type { PublishedOutput, SafeOutputsPublisher, TrustedStateAuthorOptions } from './publisher.ts'
import type { RepoPulldConfig } from './repo-policy.ts'
import type { ReviewRiskFlag, ReviewScoreBreakdown } from './review-format.ts'
import type { AnyPulldTool, PulldToolExecutionResult, PulldToolRegistry } from './tools.ts'
import type { JsonObject, Result, TaskFailure, Usage } from './types.ts'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  evaluateBuiltInRoutineGate,
  loadRepoToolModule,
  readRepoFilePinnedToBaseRef,
  resolveGitBaseRefCommit,
  runAutomationModule,
} from './automation.ts'
import { containsRawProposalsPayload, MALFORMED_PROPOSALS_DIAGNOSTIC } from './drivers/proposals.ts'
import { detectRevertTarget } from './finding-scope.ts'
import {
  createGitHubAppAuth,
  githubHttpFailure,
  githubId,
  githubObject,
  githubTransportFailure,
  parseRepositoryName,
  readGitHubJson,
} from './github-auth.ts'
import { parseGitHubCommand } from './github-commands.ts'
import { detectCheckedControls, renderWorkingReviewComment } from './interactive-controls.ts'
import {
  checkPrConformance,
  formatPrConformancePromptInstructions,
  isPrConformanceAuthorAllowed,
  loadRepoPrTemplate,
} from './pr-conformance.ts'
import { evaluateMergeRiskFloor } from './presets/merge-risk.ts'
import { selectEffectiveModelTier } from './presets/policy.ts'
import { assessPullRequest, detectImplementationDrift, hasAdvisoryFindingRisk, isBlockingFinding, worthToValue } from './presets/scoring.ts'
import { probeBwrapAvailable } from './process-runner.ts'
import {
  clampAllowedOutputsForTrustTier,
  clampAllowedToolsForTrustTier,
  isValidGitBranchRef,
  isValidStateKey,
  isValidToolName,
  MAX_ALLOWED_TOOLS,
  MAX_TOOL_ERROR_CHARS,
  MAX_TOOL_OUTPUT_CHARS,
  MAX_VERIFY_OUTPUT_CHARS,
  normalizeStateKey,
  parseRelayToClientFrame,
  VALID_BACKENDS,
  VALID_SAFE_OUTPUTS,
  VALID_TRIGGERS,
  VALID_TRUST_TIERS,
} from './protocol.ts'
import {
  createSafeOutputsPublisher,
  extractPatchPaths,
  formatStateMarker,
  isTrustedBotAuthor,
  isTrustedMaintainerAuthor,
  isTrustedStateAuthor,
  MAX_STATE_ISSUE_PAGES,
  parseGitHubLinkHeader,
  resolvePatchBranchName,
  toSameOriginApiPath,
  validateProposalPolicy,
} from './publisher.ts'
import {
  defaultRepoPulldConfig,
  loadRepoPulldConfig,
  resolveZeroTouchDefaults,
} from './repo-policy.ts'
import {
  extractDismissedFingerprints,
  extractFindingFingerprints,
  extractFindingSummaryByFingerprint,
  extractReviewedSha,
  extractStatusHeadline,
  findingFingerprint,
  formatDismissedMarker,
  formatOverviewMarker,
  formatReviewedShaMarker,
  formatReviewFooter,
  formatTriageMarker,
} from './review-format.ts'
import { redactSecrets, truncateOutput } from './scrubber.ts'
import { buildStrippedSnapshot } from './snapshot.ts'
import {
  createBuiltinReadTools,
  createPulldToolRegistry,
  isReservedPlatformSecretKey,
  isValidToolSecretKey,
  scrubToolText,
  toToolDescriptor,
} from './tools.ts'
import { err, isJsonValue, isPlainObject, ok } from './types.ts'

const execFileAsync = promisify(execFile)

export interface ActionWebSocket {
  readonly readyState: number
  send: (data: string) => void
  close: (code?: number, reason?: string) => void
  addEventListener: (type: 'open' | 'message' | 'close' | 'error', listener: (event: unknown) => void) => void
  removeEventListener?: (type: 'open' | 'message' | 'close' | 'error', listener: (event: unknown) => void) => void
}

export interface VerifyRoundSummary {
  round: number
  passed: boolean
  outputTail: string
}

export interface AgentTraceEntry {
  stream: string
  summary: string
}

export interface VerifyExecutionInput {
  round: number
  proposal: Extract<SafeOutputProposal, { type: 'propose_patch' }>
  /** Earlier patches in the same round forming the ancestor chain when `proposal.baseBranch` stacks on them. */
  ancestorProposals?: readonly Extract<SafeOutputProposal, { type: 'propose_patch' }>[]
  /** Remote base branch to fetch and check out before applying patches when stacking on an existing remote branch. */
  baseRef?: string
  /** Exact commit SHA already resolved for `baseRef` earlier in this verification batch (prevents re-fetching). */
  pinnedBaseSha?: string
  /** Repository slug (`owner/name`) used to construct the canonical HTTPS GitHub fetch URL when `gitAuthToken` is set. */
  repository?: string
  /** GitHub server origin (defaults to `https://github.com`) used to scope authenticated fetches. */
  githubServerUrl?: string
  /** Optional read-only GitHub auth token used only for authenticated `git fetch` of private remote base branches. */
  gitAuthToken?: string
  verifyCommand: string
  workspaceDir: string
  bwrapAvailable?: boolean
  signal?: AbortSignal
}

export interface VerifyExecutionResult {
  passed: boolean
  output: string
  /** Resolved commit SHA of `baseRef` when verifying against a remote stack base. */
  resolvedBaseSha?: string
}

export interface RunActionOptions {
  relayUrl: string
  repository: string
  headSha: string
  prompt?: string
  promptFile?: string
  trigger?: JobTrigger
  trustTier?: TrustTier
  agent?: AgentBackend
  model?: string
  allowedOutputs?: readonly SafeOutputType[]
  allowedTools?: readonly string[]
  toolFiles?: readonly string[]
  toolSecrets?: Readonly<Record<string, string>>
  toolRegistry?: PulldToolRegistry
  maxToolCalls?: number
  baseRef?: string
  prNumber?: number
  issueNumber?: number
  workspaceDir?: string
  skipSnapshot?: boolean
  contextJson?: JsonObject
  verifyCommand?: string
  maxVerifyRounds?: number
  timeoutSec?: number
  maxTurns?: number
  waitForDaemonSec?: number
  queueWaitSec?: number
  priority?: number
  stateKey?: string
  idempotencyKey?: string
  metadata?: JsonObject
  dryRun?: boolean
  inlineFollowUps?: boolean
  allowPushToPrBranch?: boolean
  postWorkingComment?: boolean
  eventName?: string
  eventPayload?: JsonObject
  runUrl?: string
  aiPolicyUrl?: string
  automationScript?: string
  routine?: string
  protectedPaths?: readonly string[]
  privateDetails?: readonly string[]
  relayToken?: string
  oidcRequestUrl?: string
  oidcRequestToken?: string
  oidcAudience?: string
  githubToken?: string
  appPrivateKey?: string
  githubApiUrl?: string
  githubServerUrl?: string
  appAuth?: GitHubAppAuth
  identity?: PublisherIdentity
  publisher?: SafeOutputsPublisher
  summaryPath?: string
  maxReconnects?: number
  reconnectDelayMs?: number
  fetch?: typeof globalThis.fetch
  createWebSocket?: (url: string) => ActionWebSocket
  runVerify?: (input: VerifyExecutionInput) => Promise<VerifyExecutionResult>
  onLog?: (line: string) => void
  signal?: AbortSignal
}

export interface ActionRunResult {
  jobId: string
  status: JobTerminalStatus | 'neutral'
  neutralReason?: 'daemon_offline' | 'daemon_busy' | 'relay_unconfigured' | 'no_op'
  backend?: ConcreteAgentBackend
  model?: string
  message?: string
  usage?: Usage
  verifyRounds: VerifyRoundSummary[]
  proposals: SafeOutputProposal[]
  published: PublishedOutput[]
  shouldFail: boolean
}

export interface LoadStateIssueOptions {
  repository: string
  stateKey: string
  token?: string
  appAuth?: GitHubAppAuth
  identity?: PublisherIdentity
  appId?: number
  githubApiUrl?: string
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}

export interface StateIssueComment {
  id: number
  author: string
  authorAssociation: string
  createdAt: string
  body: string
}

export interface StateIssueContext {
  stateKey: string
  number: number
  title: string
  state: 'open'
  url: string
  updatedAt: string
  labels: string[]
  body: string
  comments: StateIssueComment[]
}

function toStateIssueJson(stateIssue: StateIssueContext): JsonObject {
  return {
    stateKey: stateIssue.stateKey,
    number: stateIssue.number,
    title: stateIssue.title,
    state: stateIssue.state,
    url: stateIssue.url,
    updatedAt: stateIssue.updatedAt,
    labels: [...stateIssue.labels],
    body: stateIssue.body,
    comments: stateIssue.comments.map(comment => ({
      id: comment.id,
      author: comment.author,
      authorAssociation: comment.authorAssociation,
      createdAt: comment.createdAt,
      body: comment.body,
    })),
  }
}

const MAX_STATE_ISSUE_BODY_CHARS = 12_000
const MAX_STATE_COMMENT_BODY_CHARS = 2_000
const MAX_STATE_COMMENTS = 20

export async function loadStateIssue(options: LoadStateIssueOptions): Promise<Result<StateIssueContext | null, TaskFailure>> {
  const parsedRepo = parseRepositoryName(options.repository)
  if (parsedRepo._tag === 'Err')
    return parsedRepo
  const stateKey = normalizeStateKey(options.stateKey)
  if (!isValidStateKey(stateKey))
    return err({ _tag: 'Configuration', message: `Invalid stateKey: "${options.stateKey}".` })

  let authToken: string | undefined
  if (options.appAuth) {
    const credential = await options.appAuth.token(options.repository, 'comment', options.signal)
    if (credential._tag === 'Err')
      return credential
    authToken = credential.value.token
  }
  else if (options.token && options.token.trim().length > 0) {
    authToken = options.token.trim()
  }
  if (!authToken)
    return ok(null)

  const fetchFn = options.fetch ?? globalThis.fetch
  const apiBase = (options.githubApiUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const repoPath = `/repos/${encodeURIComponent(parsedRepo.value.owner)}/${encodeURIComponent(parsedRepo.value.name)}`
  const trustAppId = options.appAuth?.appId ?? options.identity?.appId ?? options.appId
  const trustOptions: TrustedStateAuthorOptions = {
    ...(options.identity?.actorLogin ? { actorLogin: options.identity.actorLogin } : {}),
    ...(trustAppId !== undefined ? { appId: trustAppId } : {}),
  }

  const githubGet = async (path: string): Promise<Result<{ data: unknown, linkHeader: string | null }, TaskFailure>> => {
    const response = await Promise.resolve().then(() => fetchFn(`${apiBase}${path}`, {
      method: 'GET',
      headers: {
        'authorization': `Bearer ${authToken}`,
        'accept': 'application/vnd.github+json',
        'user-agent': 'pulld',
        'x-github-api-version': '2022-11-28',
      },
      signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      redirect: 'error',
    })).then(ok, () => err<TaskFailure>(githubTransportFailure(options.signal)))

    if (response._tag === 'Err')
      return response
    if (!response.value.ok) {
      const failure = githubHttpFailure(response.value, Date.now())
      await response.value.body?.cancel().catch(() => {
        // Response already failed with an HTTP status; cancel errors cannot change the failure.
      })
      return err(failure)
    }
    const linkHeader = response.value.headers.get('link')
    const json = await readGitHubJson(response.value, undefined, options.signal)
    if (json._tag === 'Err')
      return json
    return ok({ data: json.value, linkHeader })
  }

  const stateMarker = formatStateMarker(stateKey)
  let existing: Record<string, unknown> | undefined
  let nextPath: string | null = `${repoPath}/issues?state=open&per_page=100`
  for (let page = 1; page <= MAX_STATE_ISSUE_PAGES && nextPath; page++) {
    const listed = await githubGet(nextPath)
    if (listed._tag === 'Err')
      return listed

    if (Array.isArray(listed.value.data)) {
      existing = listed.value.data
        .map(githubObject)
        .find(item =>
          item !== null
          && !('pull_request' in item)
          && githubId(item.number)
          && typeof item.body === 'string'
          && item.body.includes(stateMarker)
          && isTrustedStateAuthor(item, trustOptions),
        ) ?? undefined
    }
    if (existing)
      break

    const links = parseGitHubLinkHeader(listed.value.linkHeader)
    nextPath = links.next ? toSameOriginApiPath(links.next, apiBase) : null
  }

  if (!existing || !githubId(existing.number))
    return ok(null)

  const extractTrustedComments = (rawData: unknown): StateIssueComment[] => {
    if (!Array.isArray(rawData))
      return []
    const parsed: StateIssueComment[] = []
    for (const rawComment of rawData) {
      const commentObj = githubObject(rawComment)
      // Only human maintainer comments (OWNER/MEMBER/COLLABORATOR) may steer trusted state runs;
      // bot comments (including untrusted fork-review outputs) are excluded to prevent cross-tier injection.
      if (!commentObj || !githubId(commentObj.id) || !isTrustedMaintainerAuthor(commentObj))
        continue
      const userObj = githubObject(commentObj.user)
      parsed.push({
        id: commentObj.id,
        author: typeof userObj?.login === 'string' ? userObj.login : 'unknown',
        authorAssociation: typeof commentObj.author_association === 'string' ? commentObj.author_association : 'NONE',
        createdAt: typeof commentObj.created_at === 'string' ? commentObj.created_at : '',
        body: typeof commentObj.body === 'string' ? truncateOutput(commentObj.body, MAX_STATE_COMMENT_BODY_CHARS) : '',
      })
    }
    return parsed
  }

  const commentsPage1 = await githubGet(`${repoPath}/issues/${existing.number}/comments?per_page=100`)
  if (commentsPage1._tag === 'Err')
    return commentsPage1

  let comments: StateIssueComment[]
  const commentLinks = parseGitHubLinkHeader(commentsPage1.value.linkHeader)
  const lastLinkPath = commentLinks.last ? toSameOriginApiPath(commentLinks.last, apiBase) : null
  const lastPageNumber = commentLinks.last
    ? (() => {
        try {
          return Number(new URL(commentLinks.last, apiBase).searchParams.get('page'))
        }
        catch {
          return Number.NaN
        }
      })()
    : Number.NaN

  if (lastLinkPath && Number.isSafeInteger(lastPageNumber) && lastPageNumber > 1) {
    const lastPageRes = await githubGet(lastLinkPath)
    if (lastPageRes._tag === 'Err')
      return lastPageRes
    const lastTrusted = extractTrustedComments(lastPageRes.value.data)
    if (lastTrusted.length >= MAX_STATE_COMMENTS) {
      comments = lastTrusted.slice(-MAX_STATE_COMMENTS)
    }
    else if (lastPageNumber === 2) {
      comments = [...extractTrustedComments(commentsPage1.value.data), ...lastTrusted].slice(-MAX_STATE_COMMENTS)
    }
    else {
      const prevPageRes = await githubGet(`${repoPath}/issues/${existing.number}/comments?per_page=100&page=${lastPageNumber - 1}`)
      if (prevPageRes._tag === 'Err')
        return prevPageRes
      comments = [...extractTrustedComments(prevPageRes.value.data), ...lastTrusted].slice(-MAX_STATE_COMMENTS)
    }
  }
  else {
    comments = extractTrustedComments(commentsPage1.value.data).slice(-MAX_STATE_COMMENTS)
  }

  const labels: string[] = []
  if (Array.isArray(existing.labels)) {
    for (const rawLabel of existing.labels) {
      if (typeof rawLabel === 'string' && rawLabel.trim().length > 0) {
        labels.push(rawLabel.trim())
      }
      else {
        const labelObj = githubObject(rawLabel)
        if (typeof labelObj?.name === 'string' && labelObj.name.trim().length > 0)
          labels.push(labelObj.name.trim())
      }
    }
  }

  return ok({
    stateKey,
    number: existing.number,
    title: typeof existing.title === 'string' ? existing.title : '',
    state: 'open',
    url: typeof existing.html_url === 'string' ? existing.html_url : '',
    updatedAt: typeof existing.updated_at === 'string' ? existing.updated_at : '',
    labels,
    body: truncateOutput(typeof existing.body === 'string' ? existing.body : '', MAX_STATE_ISSUE_BODY_CHARS),
    comments,
  })
}

function formatStatePromptInstructions(stateKey: string, stateIssue: StateIssueContext | null, canUpsert: boolean): string {
  if (stateIssue) {
    return [
      '## Persistent Issue State',
      `State key: \`${stateKey}\`.`,
      `An open tracking issue exists: #${stateIssue.number} (${stateIssue.title}).`,
      'Read `.pulld-context.json` (`stateIssue`) before acting, including any maintainer comments (`authorAssociation` of `OWNER`, `MEMBER`, or `COLLABORATOR`).',
      ...(canUpsert
        ? [`Use \`upsert_issue\` with \`stateKey: "${stateKey}"\` to update issue #${stateIssue.number} in place, or set \`state: "closed"\` when all findings are resolved.`]
        : []),
    ].join('\n')
  }
  return [
    '## Persistent Issue State',
    `State key: \`${stateKey}\`.`,
    'No open tracking issue exists yet for this state key.',
    ...(canUpsert
      ? [`Use \`upsert_issue\` with \`stateKey: "${stateKey}"\` only if actionable findings remain. If everything is clean, omit \`upsert_issue\` or emit \`state: "closed"\`.`]
      : []),
  ].join('\n')
}

export async function mintGitHubOidcToken(options: {
  requestUrl: string
  requestToken: string
  audience: string
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}): Promise<Result<string, TaskFailure>> {
  const fetchFn = options.fetch ?? globalThis.fetch
  let url: URL
  try {
    url = new URL(options.requestUrl)
  }
  catch {
    return err({ _tag: 'Configuration', message: 'Invalid ACTIONS_ID_TOKEN_REQUEST_URL.' })
  }
  url.searchParams.set('audience', options.audience)

  const response = await Promise.resolve().then(() => fetchFn(url.toString(), {
    method: 'GET',
    headers: {
      authorization: `Bearer ${options.requestToken}`,
      accept: 'application/json',
    },
    signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
  })).then(ok, () => err<TaskFailure>({
    _tag: 'Transient',
    message: 'Failed to contact GitHub Actions OIDC token endpoint.',
  }))
  if (response._tag === 'Err')
    return response
  if (!response.value.ok) {
    return err({
      _tag: 'Authorization',
      message: `GitHub Actions OIDC endpoint returned HTTP ${response.value.status}. Ensure id-token: write permission is granted.`,
    })
  }
  const body = await response.value.json().then(ok, () => err<TaskFailure>({
    _tag: 'Permanent',
    message: 'GitHub Actions OIDC endpoint returned invalid JSON.',
  }))
  if (body._tag === 'Err')
    return body
  if (!isPlainObject(body.value) || typeof body.value.value !== 'string' || body.value.value.trim().length === 0) {
    return err({
      _tag: 'Authorization',
      message: 'GitHub Actions OIDC response did not contain a token value.',
    })
  }
  return ok(body.value.value)
}

function toWebSocketBase(relayUrl: string): Result<string, TaskFailure> {
  let parsed: URL
  try {
    parsed = new URL(relayUrl)
  }
  catch {
    return err({ _tag: 'Configuration', message: `Invalid relayUrl: ${relayUrl}.` })
  }
  if (parsed.protocol === 'https:')
    parsed.protocol = 'wss:'
  else if (parsed.protocol === 'http:')
    parsed.protocol = 'ws:'
  else if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:')
    return err({ _tag: 'Configuration', message: `Unsupported relayUrl protocol: ${parsed.protocol}.` })
  return ok(parsed.toString().replace(/\/+$/, ''))
}

function relayOrigin(relayUrl: string): Result<string, TaskFailure> {
  try {
    return ok(new URL(relayUrl).origin)
  }
  catch {
    return err({ _tag: 'Configuration', message: `Invalid relayUrl: ${relayUrl}.` })
  }
}

function deduplicateFinalProposals(proposals: readonly SafeOutputProposal[]): SafeOutputProposal[] {
  const lastUpsertIndexByKey = new Map<string, number>()
  for (let i = 0; i < proposals.length; i++) {
    const proposal = proposals[i]!
    if (proposal.type === 'upsert_issue') {
      const key = normalizeStateKey(proposal.stateKey) || proposal.stateKey.trim()
      lastUpsertIndexByKey.set(key, i)
    }
  }
  return proposals.filter((proposal, index) => {
    if (proposal.type !== 'upsert_issue')
      return true
    const key = normalizeStateKey(proposal.stateKey) || proposal.stateKey.trim()
    return lastUpsertIndexByKey.get(key) === index
  })
}

async function runGitResetClean(workspaceDir: string): Promise<void> {
  await execFileAsync('git', ['reset', '--hard', 'HEAD'], { cwd: workspaceDir, maxBuffer: 1024 * 1024 }).catch(() => {
    // Best-effort reset before/after verify round.
  })
  await execFileAsync('git', ['clean', '-fd'], { cwd: workspaceDir, maxBuffer: 1024 * 1024 }).catch(() => {
    // Best-effort clean before/after verify round.
  })
}

const SAFE_VERIFY_ENV_EXACT = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'LANG',
  'TMPDIR',
  'TMP',
  'TEMP',
  'CI',
  'NODE_ENV',
  'NODE_OPTIONS',
  'PNPM_HOME',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'GOPATH',
  'GOROOT',
  'VIRTUAL_ENV',
  'TZ',
])

const SAFE_VERIFY_ENV_PREFIXES = ['LC_', 'XDG_', 'COREPACK_']

export interface BuildVerifyEnvOptions {
  /** When true (bwrap read-only rootfs), redirect cache/store/state dirs to writable /tmp. */
  isolated?: boolean
}

/**
 * Returns a minimal sanitized environment for in-runner `verify` commands so
 * agent-edited test scripts cannot exfiltrate GITHUB_TOKEN, OIDC tokens, or app keys.
 */
export function buildVerifyEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  options: BuildVerifyEnvOptions = {},
): Record<string, string> {
  const safe: Record<string, string> = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined)
      continue
    if (/TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|AUTH/i.test(key))
      continue
    if (SAFE_VERIFY_ENV_EXACT.has(key) || SAFE_VERIFY_ENV_PREFIXES.some(prefix => key.startsWith(prefix)))
      safe[key] = value
  }
  const pnpmHome = safe.PNPM_HOME?.trim()
  if (pnpmHome) {
    const pathEntries = (safe.PATH ?? '').split(':').filter(Boolean)
    if (!pathEntries.includes(pnpmHome))
      safe.PATH = [pnpmHome, ...pathEntries].join(':')
  }
  if (options.isolated) {
    safe.TMPDIR = '/tmp'
    safe.XDG_CACHE_HOME = '/tmp/pulld-verify-cache'
    safe.XDG_STATE_HOME = '/tmp/pulld-verify-state'
    safe.XDG_DATA_HOME = '/tmp/pulld-verify-data'
    safe.COREPACK_HOME = '/tmp/pulld-verify-corepack'
    safe.npm_config_cache = '/tmp/pulld-verify-npm-cache'
    safe.pnpm_config_store_dir = '/tmp/pulld-verify-pnpm-store'
    safe.pnpm_config_manage_package_manager_versions = 'false'
    safe.pnpm_config_verify_deps_before_run = 'false'
  }
  return safe
}

export function buildVerifyInvocation(
  verifyCommand: string,
  workspaceDir: string,
  useBwrap: boolean,
): { command: string, args: string[] } {
  if (!useBwrap) {
    return {
      command: 'bash',
      args: ['-lc', verifyCommand],
    }
  }
  const resolvedWorkspace = resolve(workspaceDir)
  // Mount --ro-bind / / before --proc /proc and --dev /dev so the new PID
  // namespace's /proc hides the parent node process's /proc/$PPID/environ, and
  // mount --tmpfs /tmp before --bind workspaceDir so workspaces under /tmp remain visible.
  return {
    command: 'bwrap',
    args: [
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--ro-bind',
      '/',
      '/',
      '--proc',
      '/proc',
      '--dev',
      '/dev',
      '--tmpfs',
      '/tmp',
      '--bind',
      resolvedWorkspace,
      resolvedWorkspace,
      '--chdir',
      resolvedWorkspace,
      '--',
      'bash',
      '-lc',
      verifyCommand,
    ],
  }
}

function resolveTrustedGitHubServerOrigin(githubServerUrl?: string, githubApiUrl?: string): string | undefined {
  const rawServer = githubServerUrl?.trim()
  if (rawServer) {
    try {
      const parsed = new URL(rawServer)
      if (parsed.protocol === 'https:' && parsed.hostname.length > 0 && !parsed.username && !parsed.password)
        return parsed.origin
      return undefined
    }
    catch {
      return undefined
    }
  }
  const rawApi = githubApiUrl?.trim()
  if (rawApi) {
    try {
      const parsed = new URL(rawApi)
      if (parsed.protocol !== 'https:' || parsed.hostname.length === 0 || parsed.username || parsed.password)
        return undefined
      if (parsed.hostname.toLowerCase() === 'api.github.com')
        return 'https://github.com'
      if (parsed.pathname.replace(/\/+$/, '').toLowerCase() === '/api/v3')
        return parsed.origin
      // Unknown custom API URL without explicit githubServerUrl: do not guess github.com and risk leaking Enterprise tokens.
      return undefined
    }
    catch {
      return undefined
    }
  }
  return 'https://github.com'
}

function normalizeActionBaseBranch(baseRef?: string): string {
  const trimmed = baseRef?.trim()
  if (!trimmed)
    return 'main'
  return trimmed
    .replace(/^refs\/remotes\/origin\//, '')
    .replace(/^refs\/heads\//, '')
    .replace(/^origin\//, '')
}

type PatchProposal = Extract<SafeOutputProposal, { type: 'propose_patch' }>

function resolvePatchVerifyChain(
  patches: readonly PatchProposal[],
  index: number,
  defaultBaseBranch: string,
  jobId: string,
  exactBaseRefIndices?: ReadonlySet<number>,
  destinationBranchByIndex?: ReadonlyMap<number, string>,
): { ancestorProposals: PatchProposal[], remoteBaseRef?: string } {
  const findPrecedingParent = (cursor: number, requestedBase: string): number | undefined => {
    const exactOnly = exactBaseRefIndices?.has(cursor) === true
    let aliasMatch: number | undefined
    for (let j = cursor - 1; j >= 0; j--) {
      const earlier = patches[j]!
      const explicitDest = destinationBranchByIndex?.get(j)
      const resolved = explicitDest ?? resolvePatchBranchName(earlier.branchName, earlier.title, jobId)
      if (resolved === requestedBase)
        return j
      if (!exactOnly && !explicitDest && aliasMatch === undefined && earlier.branchName?.trim() === requestedBase)
        aliasMatch = j
    }
    return aliasMatch
  }

  const ancestorsReversed: PatchProposal[] = []
  const visited = new Set<number>([index])
  let cursor = index
  while (true) {
    const requestedBase = patches[cursor]?.baseBranch?.trim()
    if (!requestedBase)
      break
    const parentIdx = findPrecedingParent(cursor, requestedBase)
    if (parentIdx === undefined || visited.has(parentIdx))
      break
    visited.add(parentIdx)
    ancestorsReversed.push(patches[parentIdx]!)
    cursor = parentIdx
  }

  const rootBase = patches[cursor]?.baseBranch?.trim()
  const matchedEarlier = rootBase ? findPrecedingParent(cursor, rootBase) !== undefined : false
  const remoteBaseRef = rootBase && rootBase !== defaultBaseBranch && !matchedEarlier
    ? rootBase
    : undefined

  return {
    ancestorProposals: ancestorsReversed.reverse(),
    ...(remoteBaseRef ? { remoteBaseRef } : {}),
  }
}

async function defaultVerifyPatch(input: VerifyExecutionInput): Promise<VerifyExecutionResult> {
  const tempDir = await mkdtemp(join(tmpdir(), 'pulld-verify-'))
  const originalHeadBranch = await execFileAsync('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
    cwd: input.workspaceDir,
    maxBuffer: 1024 * 1024,
  }).then(({ stdout }) => stdout.trim(), () => '')
  const originalHeadRef = originalHeadBranch || await execFileAsync('git', ['rev-parse', 'HEAD'], {
    cwd: input.workspaceDir,
    maxBuffer: 1024 * 1024,
  }).then(({ stdout }) => stdout.trim(), () => '')
  let switchedBaseRef = false
  let resolvedBaseSha: string | undefined
  await runGitResetClean(input.workspaceDir)
  try {
    if (input.baseRef) {
      if (!isValidGitBranchRef(input.baseRef)) {
        return {
          passed: false,
          output: `Invalid baseBranch "${input.baseRef}" in verify round ${input.round}.`,
        }
      }
      if (input.pinnedBaseSha) {
        const pinnedCheck = await execFileAsync('git', ['rev-parse', '--verify', '--quiet', `${input.pinnedBaseSha}^{commit}`], {
          cwd: input.workspaceDir,
          maxBuffer: 1024 * 1024,
        }).then(({ stdout }) => ok(stdout.trim()), (error: unknown) => {
          const detail = error instanceof Error ? error.message : String(error)
          return err(detail)
        })
        if (pinnedCheck._tag === 'Err') {
          return {
            passed: false,
            output: `Pinned base commit "${input.pinnedBaseSha}" for baseBranch "${input.baseRef}" is unavailable:\n${pinnedCheck.error}`,
          }
        }
        resolvedBaseSha = pinnedCheck.value
      }
      else {
        const serverOrigin = input.githubServerUrl ? resolveTrustedGitHubServerOrigin(input.githubServerUrl) : undefined
        const parsedRepo = input.repository ? parseRepositoryName(input.repository) : null
        const canonicalRepoUrl = input.gitAuthToken && serverOrigin && parsedRepo && parsedRepo._tag === 'Ok'
          ? `${serverOrigin}/${parsedRepo.value.owner}/${parsedRepo.value.name}.git`
          : undefined
        const fetchEnv: NodeJS.ProcessEnv = {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
        }
        const fetchArgs = canonicalRepoUrl
          ? [
              '-c',
              'protocol.allow=never',
              '-c',
              'protocol.https.allow=always',
              '-c',
              'credential.helper=',
              'fetch',
              '--no-tags',
              '--',
              canonicalRepoUrl,
              `refs/heads/${input.baseRef}:refs/remotes/origin/${input.baseRef}`,
            ]
          : ['fetch', '--no-tags', 'origin', `refs/heads/${input.baseRef}:refs/remotes/origin/${input.baseRef}`]
        if (canonicalRepoUrl && input.gitAuthToken) {
          const encoded = Buffer.from(`x-access-token:${input.gitAuthToken}`, 'utf8').toString('base64')
          fetchEnv.GIT_CONFIG_COUNT = '1'
          fetchEnv.GIT_CONFIG_KEY_0 = `http.${serverOrigin}/.extraheader`
          fetchEnv.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${encoded}`
        }
        const fetched = await execFileAsync(
          'git',
          fetchArgs,
          { cwd: input.workspaceDir, env: fetchEnv, maxBuffer: 2 * 1024 * 1024 },
        ).then(() => ok(`refs/remotes/origin/${input.baseRef}`), async (fetchError: unknown) => {
          const remoteTrackingExists = await execFileAsync(
            'git',
            ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${input.baseRef}`],
            { cwd: input.workspaceDir, maxBuffer: 1024 * 1024 },
          ).then(() => true, () => false)
          if (remoteTrackingExists)
            return ok(`refs/remotes/origin/${input.baseRef}`)
          const localExists = await execFileAsync(
            'git',
            ['rev-parse', '--verify', '--quiet', `refs/heads/${input.baseRef}`],
            { cwd: input.workspaceDir, maxBuffer: 1024 * 1024 },
          ).then(() => true, () => false)
          if (localExists)
            return ok(`refs/heads/${input.baseRef}`)
          const detail = typeof fetchError === 'object' && fetchError !== null && 'stderr' in fetchError
            ? String(fetchError.stderr)
            : fetchError instanceof Error
              ? fetchError.message
              : String(fetchError)
          return err(detail)
        })
        if (fetched._tag === 'Err') {
          return {
            passed: false,
            output: `Failed to fetch baseBranch "${input.baseRef}" in verify round ${input.round}:\n${fetched.error}`,
          }
        }
        resolvedBaseSha = await execFileAsync('git', ['rev-parse', '--verify', `${fetched.value}^{commit}`], {
          cwd: input.workspaceDir,
          maxBuffer: 1024 * 1024,
        }).then(({ stdout }) => stdout.trim() || undefined, () => undefined)
      }
      const checkedOut = await execFileAsync('git', ['checkout', '--detach', resolvedBaseSha ?? `refs/remotes/origin/${input.baseRef}`], {
        cwd: input.workspaceDir,
        maxBuffer: 2 * 1024 * 1024,
      }).then(() => ok(undefined), (error: unknown) => {
        const detail = typeof error === 'object' && error !== null && 'stderr' in error
          ? String(error.stderr)
          : error instanceof Error
            ? error.message
            : String(error)
        return err(detail)
      })
      if (checkedOut._tag === 'Err') {
        return {
          passed: false,
          output: `Failed to checkout baseBranch "${input.baseRef}" in verify round ${input.round}:\n${checkedOut.error}`,
        }
      }
      switchedBaseRef = true
    }

    const patchChain = [...(input.ancestorProposals ?? []), input.proposal]
    for (let step = 0; step < patchChain.length; step++) {
      const currentPatch = patchChain[step]!
      const patchPath = join(tempDir, `round-${input.round}-step-${step}.patch`)
      await writeFile(patchPath, currentPatch.diff, 'utf8')
      const applied = await execFileAsync('git', ['apply', patchPath], {
        cwd: input.workspaceDir,
        maxBuffer: 2 * 1024 * 1024,
      }).then(() => ok(undefined), (error: unknown) => {
        const detail = typeof error === 'object' && error !== null && 'stderr' in error
          ? String(error.stderr)
          : error instanceof Error
            ? error.message
            : String(error)
        return err(detail)
      })
      if (applied._tag === 'Err') {
        const isAncestor = step < patchChain.length - 1
        return {
          passed: false,
          output: isAncestor
            ? `Failed to apply ancestor patch "${currentPatch.title}" in verify round ${input.round}:\n${applied.error}`
            : `Failed to apply patch in verify round ${input.round}:\n${applied.error}`,
        }
      }
    }

    const useBwrap = input.bwrapAvailable ?? await probeBwrapAvailable()
    const invocation = buildVerifyInvocation(input.verifyCommand, input.workspaceDir, useBwrap)
    const verifyOutcome = await execFileAsync(invocation.command, invocation.args, {
      cwd: input.workspaceDir,
      env: buildVerifyEnv(process.env, { isolated: useBwrap }),
      maxBuffer: 4 * 1024 * 1024,
      ...(input.signal ? { signal: input.signal } : {}),
    }).then(
      ({ stdout, stderr }) => ({
        passed: true,
        output: `${stdout}${stderr}`.trim(),
        ...(resolvedBaseSha ? { resolvedBaseSha } : {}),
      }),
      (error: unknown) => {
        const stdout = typeof error === 'object' && error !== null && 'stdout' in error ? String(error.stdout) : ''
        const stderr = typeof error === 'object' && error !== null && 'stderr' in error ? String(error.stderr) : ''
        const fallback = error instanceof Error ? error.message : String(error)
        const combined = `${stdout}${stderr}`.trim()
        return {
          passed: false,
          output: combined.length > 0 ? combined : fallback,
          ...(resolvedBaseSha ? { resolvedBaseSha } : {}),
        }
      },
    )
    return verifyOutcome
  }
  finally {
    await runGitResetClean(input.workspaceDir)
    if (switchedBaseRef && originalHeadRef) {
      await execFileAsync('git', ['checkout', '--force', originalHeadRef], {
        cwd: input.workspaceDir,
        maxBuffer: 1024 * 1024,
      }).catch(() => {
        // Best-effort restore of original HEAD after checking out remote baseBranch.
      })
      await runGitResetClean(input.workspaceDir)
    }
    await rm(tempDir, { recursive: true, force: true }).catch(() => {
      // Best-effort cleanup of temp verify patch directory.
    })
  }
}

function decodeWsMessageData(data: unknown): string | null {
  if (typeof data === 'string')
    return data
  if (Buffer.isBuffer(data))
    return data.toString('utf8')
  if (data instanceof ArrayBuffer)
    return Buffer.from(data).toString('utf8')
  if (ArrayBuffer.isView(data))
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
  return null
}

function parseRelayClientFrame(raw: string): RelayToClientFrame | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch {
    return null
  }
  return parseRelayToClientFrame(parsed)
}

const MAX_AGENT_TRACE_ENTRIES = 100
const MAX_AGENT_TRACE_BYTES = 12 * 1024
const MAX_AGENT_TRACE_LINE_CHARS = 400

function sanitizeHttpsRunUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl)
    return undefined
  const trimmed = rawUrl.trim()
  // eslint-disable-next-line no-control-regex
  if (!trimmed.startsWith('https://') || /[\u0000-\u001F\u007F\s]/.test(trimmed))
    return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    return undefined
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.length === 0 || parsed.username.length > 0 || parsed.password.length > 0)
    return undefined
  return trimmed
}

function cleanAgentTraceEntry(entry: AgentTraceEntry, privateDetails?: readonly string[]): AgentTraceEntry {
  const stream = entry.stream.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'log'
  const scrubbed = redactSecrets(
    entry.summary,
    privateDetails ? { privateDetails } : {},
  )
  const summary = scrubbed
    // eslint-disable-next-line no-control-regex
    .replaceAll(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    .replaceAll(/[\r\n]+/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .replaceAll('```', '\'\'\'')
    .trim()
    .slice(0, MAX_AGENT_TRACE_LINE_CHARS)
  return { stream, summary }
}

function renderAgentTraceDetails(
  trace: readonly AgentTraceEntry[],
  privateDetails?: readonly string[],
): string | undefined {
  if (trace.length === 0)
    return undefined
  const maxHeaderBytes = Buffer.byteLength('<details><summary>Agent trace (100 steps)</summary>\n\n````text\n', 'utf8')
  const footer = '\n````\n</details>'
  const footerBytes = Buffer.byteLength(footer, 'utf8')
  const budget = MAX_AGENT_TRACE_BYTES - maxHeaderBytes - footerBytes

  const lines: string[] = []
  let usedBytes = 0
  for (const rawEntry of trace) {
    if (lines.length >= MAX_AGENT_TRACE_ENTRIES)
      break
    const cleaned = cleanAgentTraceEntry(rawEntry, privateDetails)
    if (cleaned.summary.length === 0)
      continue
    const line = `[${cleaned.stream}] ${cleaned.summary}`
    const lineBytes = Buffer.byteLength(lines.length === 0 ? line : `\n${line}`, 'utf8')
    if (usedBytes + lineBytes > budget)
      break
    lines.push(line)
    usedBytes += lineBytes
  }

  if (lines.length === 0)
    return undefined
  const stepLabel = lines.length === 1 ? '1 step' : `${lines.length} steps`
  return `<details><summary>Agent trace (${stepLabel})</summary>\n\n\`\`\`\`text\n${lines.join('\n')}${footer}`
}

export function formatActionSummaryMarkdown(
  result: ActionRunResult,
  trace?: readonly AgentTraceEntry[],
): string {
  const lines: string[] = [
    '## Pulld Run Summary',
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Job ID | \`${result.jobId}\` |`,
    `| Status | **${result.status}**${result.neutralReason ? ` (${result.neutralReason})` : ''} |`,
  ]
  if (result.backend)
    lines.push(`| Backend | \`${result.backend}\`${result.model ? ` (\`${result.model}\`)` : ''} |`)
  if (result.verifyRounds.length > 0) {
    const passed = result.verifyRounds.filter(r => r.passed).length
    lines.push(`| Verify rounds | ${result.verifyRounds.length} (${passed} passed) |`)
  }
  if (result.usage) {
    const cost = result.usage.costUsd !== null ? ` ($${result.usage.costUsd.toFixed(4)})` : ''
    lines.push(`| Usage | ${result.usage.inputTokens} in / ${result.usage.outputTokens} out${cost} |`)
  }
  if (result.published.length > 0) {
    lines.push('', '### Published Outputs', '')
    for (const item of result.published) {
      switch (item.type) {
        case 'comment':
          lines.push(`- Comment #${item.id} (${item.updated ? 'updated' : 'created'})${item.url ? `: ${item.url}` : ''}`)
          break
        case 'post_review':
          lines.push(`- Review #${item.id}${item.url ? `: ${item.url}` : ''}`)
          break
        case 'reply_review_comment':
          lines.push(`- Review reply #${item.id} on PR #${item.prNumber} (comment #${item.commentId})${item.url ? `: ${item.url}` : ''}`)
          break
        case 'set_labels':
          lines.push(`- Labels on #${item.number}: +${item.added.length} / -${item.removed.length}`)
          break
        case 'create_issue':
          lines.push(`- Issue #${item.number} (${item.created ? 'created' : 'existing'})${item.url ? `: ${item.url}` : ''}`)
          break
        case 'upsert_issue':
          if (item.number > 0)
            lines.push(`- State issue #${item.number} (\`${item.stateKey}\`, ${item.action})${item.url ? `: ${item.url}` : ''}`)
          else
            lines.push(`- State issue \`${item.stateKey}\` (${item.action})`)
          break
        case 'propose_patch':
          if (item.pushedToPrBranch) {
            lines.push(`- Patch pushed to PR #${item.prNumber} on \`${item.branch}\`${item.url ? `: ${item.url}` : ''}`)
          }
          else {
            const baseSuffix = item.baseBranch && item.baseBranch !== 'main' && item.baseBranch !== 'master'
              ? ` -> \`${item.baseBranch}\``
              : ''
            lines.push(`- Patch PR #${item.prNumber} on \`${item.branch}\`${baseSuffix} (${item.draft ? 'draft' : 'ready'})${item.url ? `: ${item.url}` : ''}`)
          }
          break
        case 'enable_auto_merge':
          lines.push(`- Auto-merge on PR #${item.prNumber} (\`${item.mergeMethod}\`, ${item.enabled ? 'enabled' : 'disabled'})`)
          break
        case 'triage_issue': {
          const labelsPart = item.labels.length > 0 ? `, labels: ${item.labels.join(', ')}` : ''
          lines.push(`- Issue triage on #${item.issueNumber} (${item.updated ? 'updated' : 'created'}${labelsPart})${item.url ? `: ${item.url}` : ''}`)
          break
        }
        case 'update_pr':
          lines.push(`- PR #${item.prNumber} metadata (${item.updated ? 'updated' : 'unchanged'})${item.url ? `: ${item.url}` : ''}`)
          break
      }
    }
  }
  if (result.message)
    lines.push('', result.message)
  const traceBlock = trace && trace.length > 0 ? renderAgentTraceDetails(trace) : undefined
  if (traceBlock)
    lines.push('', traceBlock)
  lines.push('')
  return lines.join('\n')
}

async function writeSummaryIfConfigured(
  summaryPath: string | undefined,
  result: ActionRunResult,
  trace?: readonly AgentTraceEntry[],
): Promise<void> {
  if (!summaryPath || summaryPath.trim().length === 0)
    return
  await appendFile(summaryPath, formatActionSummaryMarkdown(result, trace), 'utf8').catch(() => {
    // Summary file writes are informational and must not fail the action.
  })
}

const STRUCTURED_REVIEW_PROMPT_ADDENDUM = [
  '## Structured Review Output',
  'Emit one `post_review` proposal with a structured `findings` array (`[]` when clean) and keep `body` empty (`""`) or a single sentence under 160 chars.',
  'Each finding must include `summary`, `proof`, `fix`, `severity` (`"critical" | "high" | "medium" | "low"`), `confidence` (0 to 100), and when applicable `path`, `line`, `side`, `scope` (`"change" | "existing" | "unknown"`), and optional `suggestion`.',
  'Thresholds: `critical >= 75` or `high >= 80` blocks merge; `low` or `< 60` confidence is hidden as noise. Populate PR-level `worth` (0 to 5), `visionFit`, and `scopeFit`; do not explain scores in prose.',
  'Write plain, direct prose with short lines, zero filler intros, and no em dashes or hyphens as dashes.',
].join('\n')

const ZERO_TOUCH_EVENTS = new Set([
  'pull_request',
  'pull_request_target',
  'pull_request_review_comment',
  'issue_comment',
  'issues',
  'workflow_run',
  'release',
])

const PREVIOUS_HEADLINE_SUB_REGEX = /<sub>Previous:[\t ]*([^\t <\r\n][^<\r\n]*)<\/sub>/i
const GIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i

interface GitHubRestResponse {
  status: number
  data: unknown
  linkHeader: string | null
}

type GitHubRestFn = (
  access: GitHubAccess,
  path: string,
  init?: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: unknown },
) => Promise<Result<GitHubRestResponse, TaskFailure>>

function extractEffectivePreviousHeadline(overviewBody: string): string | undefined {
  const headline = extractStatusHeadline(overviewBody)
  if (!headline)
    return undefined
  if (/^(?:Reviewing|Waiting|Skipped|Error)\b/i.test(headline)) {
    const prevMatch = PREVIOUS_HEADLINE_SUB_REGEX.exec(overviewBody)
    return prevMatch?.[1]?.trim() || undefined
  }
  return headline
}

function renderWorkingStatusComment(input: {
  prNumber: number
  statusText: string
  lastReviewedSha?: string
  previousHeadline?: string
  runUrl?: string
  policyUrl?: string
  disclosure?: string
}): string {
  const lines: string[] = [
    formatOverviewMarker(input.prNumber),
    ...(input.lastReviewedSha ? [formatReviewedShaMarker(input.lastReviewedSha)] : []),
    input.statusText,
  ]
  if (input.previousHeadline)
    lines.push('', `<sub>Previous: ${input.previousHeadline}</sub>`)
  lines.push(
    '',
    formatReviewFooter({
      ...(input.runUrl ? { runUrl: input.runUrl } : {}),
      ...(input.policyUrl ? { policyUrl: input.policyUrl } : {}),
      ...(input.disclosure ? { disclosure: input.disclosure } : {}),
      includeMergeNote: false,
    }),
  )
  return lines.join('\n')
}

function renderDeterministicCommandReply(
  commandTag: 'Help' | 'Status' | 'Configuration',
  details: {
    repoConfig: RepoPulldConfig
    agent: AgentBackend
    model?: string
    verifyCommand?: string
    inlineFollowUps: boolean
    allowPushToPrBranch: boolean
    protectedPaths?: readonly string[]
    runUrl?: string
    policyUrl?: string
    disclosure?: string
  },
): string {
  const footer = formatReviewFooter({
    disclosure: details.disclosure ?? 'pulld command response',
    ...(details.runUrl ? { runUrl: details.runUrl } : {}),
    ...(details.policyUrl ? { policyUrl: details.policyUrl } : {}),
    includeMergeNote: false,
  })

  if (commandTag === 'Help') {
    return [
      '⚪ **Pulld commands**',
      '',
      '- `@pulld review`: run an incremental pull request review',
      '- `@pulld review full`: run a full pull request diff review',
      '- `@pulld repair <finding>`: propose a verified fix patch',
      '- `@pulld status`: show active repository settings',
      '- `@pulld configuration`: show loaded `.pulld.yaml` policy',
      '- `@pulld help`: list available commands',
      '',
      footer,
    ].join('\n')
  }

  const lines: string[] = [
    commandTag === 'Status' ? '🟢 **Pulld status**' : '⚪ **Pulld configuration**',
    '',
    `- Policy preset: \`${details.repoConfig.policy.name}\``,
    `- Agent: \`${details.agent}\`${details.model ? ` (\`${details.model}\`)` : ''}`,
    `- Verify command: ${details.verifyCommand ? `\`${details.verifyCommand}\`` : 'none'}`,
    `- Inline follow-ups: ${details.inlineFollowUps ? 'enabled' : 'disabled'}`,
    `- Direct PR branch push: ${details.allowPushToPrBranch ? 'enabled' : 'disabled'}`,
  ]
  if (commandTag === 'Configuration') {
    const labels = details.repoConfig.policy.labels
    lines.push(
      `- Labels: \`${labels.ready}\`, \`${labels.spec}\`, \`${labels.needsInfo}\``,
      `- Protected paths: ${details.protectedPaths?.length ?? 0} extra rule(s)`,
    )
  }
  lines.push('', footer)
  return lines.join('\n')
}

const INCREMENTAL_DIFF_DEFAULT_EXCLUDES: readonly string[] = [
  ':!dist/action.mjs',
  ':(exclude,glob)dist/**',
  ':(exclude,glob)**/dist/**',
  ':(exclude,glob)**/pnpm-lock.yaml',
  ':(exclude,glob)**/pnpm-lock.yml',
  ':(exclude,glob)**/package-lock.json',
  ':(exclude,glob)**/yarn.lock',
  ':(exclude,glob)**/bun.lock',
  ':(exclude,glob)**/bun.lockb',
  ':(exclude,glob)**/Cargo.lock',
  ':(exclude,glob)**/composer.lock',
  ':(exclude,glob)**/Gemfile.lock',
  ':(exclude,glob)**/poetry.lock',
  ':(exclude,glob)**/uv.lock',
]

type IncrementalReviewDiffResult
  = | { _tag: 'Diff', diff: string }
    | { _tag: 'NoReviewableChanges' }
    | { _tag: 'Unavailable' }

function buildIncrementalExcludePathspecs(ignorePaths?: readonly string[]): string[] {
  const specs = [...INCREMENTAL_DIFF_DEFAULT_EXCLUDES]
  if (ignorePaths) {
    for (const rawPattern of ignorePaths) {
      const pattern = rawPattern.trim()
      if (!pattern || pattern.startsWith(':') || pattern.startsWith('-') || pattern.includes('\0'))
        continue
      specs.push(`:(exclude,glob)${pattern}`)
    }
  }
  return specs
}

async function capturePullRequestDiffText(workspaceDir: string, baseRef: string | undefined): Promise<string | undefined> {
  if (!baseRef || !/^[\w./-]{1,256}$/.test(baseRef) || baseRef.startsWith('-') || baseRef.includes('..'))
    return undefined
  const candidates = baseRef.startsWith('origin/') || baseRef.startsWith('refs/')
    ? [baseRef]
    : [`origin/${baseRef}`, baseRef]
  for (const candidate of candidates) {
    const diff = await execFileAsync('git', ['diff', '--no-color', `${candidate}...HEAD`, '--', '.', ':!dist/action.mjs'], {
      cwd: workspaceDir,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    }).then(r => r.stdout, () => null)
    if (diff !== null)
      return diff.length > 0 ? diff.slice(0, 200_000) : undefined
  }
  return undefined
}

async function computeIncrementalReviewDiff(
  workspaceDir: string,
  sinceHeadSha: string,
  options?: { ignorePaths?: readonly string[] },
): Promise<IncrementalReviewDiffResult> {
  if (!GIT_SHA_PATTERN.test(sinceHeadSha))
    return { _tag: 'Unavailable' }
  const isAncestor = await execFileAsync('git', ['merge-base', '--is-ancestor', sinceHeadSha, 'HEAD'], {
    cwd: workspaceDir,
    maxBuffer: 64 * 1024,
  }).then(() => true, () => false)
  if (!isAncestor)
    return { _tag: 'Unavailable' }
  const excludeSpecs = buildIncrementalExcludePathspecs(options?.ignorePaths)
  return execFileAsync('git', ['diff', '--no-color', `${sinceHeadSha}..HEAD`, '--', '.', ...excludeSpecs], {
    cwd: workspaceDir,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  }).then(
    (r): IncrementalReviewDiffResult => r.stdout.trim().length > 0
      ? { _tag: 'Diff', diff: r.stdout.slice(0, 80_000) }
      : { _tag: 'NoReviewableChanges' },
    (): IncrementalReviewDiffResult => ({ _tag: 'Unavailable' }),
  )
}

const INLINE_FINDING_SUMMARY_REGEX = /^[🟠⚪]\s+\*\*([^*]+)\*\*/u

interface PriorFindingEntry {
  fingerprint: string
  path?: string
  line?: number
  summary?: string
}

function extractInlineFindingSummary(body: string): string | undefined {
  let inFence = false
  for (const rawLine of body.replaceAll('\r\n', '\n').split('\n')) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence
      continue
    }
    if (inFence)
      continue
    const match = INLINE_FINDING_SUMMARY_REGEX.exec(trimmed)
    if (match?.[1]) {
      const cleaned = match[1].trim()
      if (cleaned.length > 0)
        return cleaned
    }
  }
  return extractStatusHeadline(body)
}

async function inspectBotPrComments(
  repoPath: string,
  prNumber: number,
  trustOptions: TrustedStateAuthorOptions,
  apiBase: string,
  githubRest: GitHubRestFn,
): Promise<Result<{ overview: { id: number, body: string } | null, dismissedFingerprints: Set<string> }, TaskFailure>> {
  const overviewMarker = formatOverviewMarker(prNumber)
  let overview: { id: number, body: string } | null = null
  const botCommentBodies: string[] = []
  let nextPath: string | null = `${repoPath}/issues/${prNumber}/comments?per_page=100`
  for (let page = 1; page <= MAX_STATE_ISSUE_PAGES && nextPath; page++) {
    const listed = await githubRest('comment', nextPath)
    if (listed._tag === 'Err')
      return listed
    if (Array.isArray(listed.value.data)) {
      for (const rawItem of listed.value.data) {
        const item = githubObject(rawItem)
        if (!item || !githubId(item.id) || typeof item.body !== 'string' || !isTrustedBotAuthor(item, trustOptions))
          continue
        botCommentBodies.push(item.body)
        if (overview === null && item.body.trimStart().startsWith(overviewMarker))
          overview = { id: item.id, body: item.body }
      }
    }
    const links = parseGitHubLinkHeader(listed.value.linkHeader)
    nextPath = links.next ? toSameOriginApiPath(links.next, apiBase) : null
  }
  return ok({
    overview,
    dismissedFingerprints: extractDismissedFingerprints(botCommentBodies),
  })
}

async function fetchOpenBotPriorFindings(
  repoPath: string,
  prNumber: number,
  trustOptions: TrustedStateAuthorOptions,
  dismissedFingerprints: ReadonlySet<string>,
  apiBase: string,
  githubRest: GitHubRestFn,
): Promise<Result<PriorFindingEntry[], TaskFailure>> {
  const findings: PriorFindingEntry[] = []
  const seen = new Set<string>()
  let nextPath: string | null = `${repoPath}/pulls/${prNumber}/comments?per_page=100`
  for (let page = 1; page <= MAX_STATE_ISSUE_PAGES && nextPath; page++) {
    const listed = await githubRest('review', nextPath)
    if (listed._tag === 'Err')
      return listed
    if (Array.isArray(listed.value.data)) {
      for (const rawItem of listed.value.data) {
        const item = githubObject(rawItem)
        if (!item || typeof item.body !== 'string' || !isTrustedBotAuthor(item, trustOptions))
          continue
        if (extractStatusHeadline(item.body)?.startsWith('Fixed in '))
          continue
        const fps = extractFindingFingerprints(item.body)
        const fingerprint = fps[0]
        if (!fingerprint || seen.has(fingerprint) || dismissedFingerprints.has(fingerprint))
          continue
        seen.add(fingerprint)
        const path = typeof item.path === 'string' && item.path.trim().length > 0 ? item.path.trim() : undefined
        const line = typeof item.line === 'number' && Number.isSafeInteger(item.line) && item.line > 0
          ? item.line
          : typeof item.original_line === 'number' && Number.isSafeInteger(item.original_line) && item.original_line > 0
            ? item.original_line
            : undefined
        const summary = extractInlineFindingSummary(item.body)
        findings.push({
          fingerprint,
          ...(path ? { path } : {}),
          ...(line !== undefined ? { line } : {}),
          ...(summary ? { summary } : {}),
        })
      }
    }
    const links = parseGitHubLinkHeader(listed.value.linkHeader)
    nextPath = links.next ? toSameOriginApiPath(links.next, apiBase) : null
  }
  return ok(findings)
}

const PULLD_STATE_MARKER_PATTERN = /<!--\s*pulld:state:[^>]+-->/i
const MAX_RELAY_ERROR_DETAIL_CHARS = 300
const MAX_RELAY_ERROR_BODY_BYTES = 64 * 1024

function hasPulldStateMarker(body: unknown): boolean {
  return typeof body === 'string' && PULLD_STATE_MARKER_PATTERN.test(body)
}

function isBotGitHubActor(actor: Record<string, unknown> | null): boolean {
  if (!actor)
    return false
  const actorType = typeof actor.type === 'string' ? actor.type.trim().toLowerCase() : ''
  if (actorType === 'bot')
    return true
  const login = typeof actor.login === 'string' ? actor.login.trim().toLowerCase() : ''
  return login.endsWith('[bot]')
}

async function readRelayErrorDetail(
  response: Response,
  privateDetails?: readonly string[],
): Promise<string | null> {
  const rawText = await response.text().catch(() => {
    // Unreadable error response body falls back to HTTP status only.
    return ''
  })
  if (!rawText || rawText.length > MAX_RELAY_ERROR_BODY_BYTES)
    return null
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  }
  catch {
    // Non-JSON relay error body (for example proxy HTML) falls back to HTTP status only.
    return null
  }
  if (!isPlainObject(parsed))
    return null
  const errorObj = isPlainObject(parsed.error) ? parsed.error : null
  const rawMessage = typeof errorObj?.message === 'string'
    ? errorObj.message
    : typeof parsed.message === 'string'
      ? parsed.message
      : ''
  const rawCode = typeof errorObj?.code === 'string' ? errorObj.code : ''
  const cleanMessage = rawMessage
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleanMessage)
    return null
  const cleanCode = rawCode
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const combined = cleanCode ? `[${cleanCode}] ${cleanMessage}` : cleanMessage
  const scrubbed = redactSecrets(
    combined,
    privateDetails && privateDetails.length > 0 ? { privateDetails } : {},
  )
  if (scrubbed.length <= MAX_RELAY_ERROR_DETAIL_CHARS)
    return scrubbed
  return `${scrubbed.slice(0, MAX_RELAY_ERROR_DETAIL_CHARS - 1).trimEnd()}…`
}

function isTrustedCommentAuthor(eventPayload: JsonObject | undefined, ownerLogin: string): boolean {
  if (!eventPayload)
    return false
  const comment = githubObject(eventPayload.comment)
  if (comment && isTrustedMaintainerAuthor(comment))
    return true
  const sender = githubObject(eventPayload.sender)
  const senderLogin = typeof sender?.login === 'string' ? sender.login.trim() : undefined
  if (senderLogin && senderLogin.toLowerCase() === ownerLogin.toLowerCase())
    return true
  if (sender && isTrustedMaintainerAuthor(sender))
    return true
  return false
}

async function isTrustedCheckboxEditor(
  eventPayload: JsonObject,
  ownerLogin: string,
  repoPath: string,
  hasGitHubAuth: boolean,
  githubRest: GitHubRestFn,
): Promise<boolean> {
  const sender = githubObject(eventPayload.sender)
  const comment = githubObject(eventPayload.comment)
  const senderLogin = typeof sender?.login === 'string' ? sender.login.trim() : undefined
  const commentUser = githubObject(comment?.user)
  const commentUserLogin = typeof commentUser?.login === 'string' ? commentUser.login.trim() : undefined

  if (senderLogin && senderLogin.toLowerCase() === ownerLogin.toLowerCase())
    return true
  if (sender && isTrustedMaintainerAuthor(sender))
    return true
  if (sender && typeof sender.author_association === 'string')
    return false
  if (comment && isTrustedMaintainerAuthor(comment) && (!senderLogin || (commentUserLogin !== undefined && commentUserLogin.toLowerCase() === senderLogin.toLowerCase())))
    return true
  if (senderLogin && hasGitHubAuth) {
    const permRes = await githubRest('read', `${repoPath}/collaborators/${encodeURIComponent(senderLogin)}/permission`)
    if (permRes._tag === 'Ok') {
      const permission = githubObject(permRes.value.data)?.permission
      if (permission === 'admin' || permission === 'maintain' || permission === 'write')
        return true
    }
  }
  return false
}

async function isTrustedIssueLabeler(
  eventPayload: JsonObject | undefined,
  ownerLogin: string,
  repoPath: string,
  hasGitHubAuth: boolean,
  githubRest: GitHubRestFn,
): Promise<boolean> {
  if (!eventPayload)
    return false
  const sender = githubObject(eventPayload.sender)
  if (!sender || isBotGitHubActor(sender))
    return false
  const senderLogin = typeof sender.login === 'string' ? sender.login.trim() : undefined
  if (senderLogin && senderLogin.toLowerCase() === ownerLogin.toLowerCase())
    return true
  if (isTrustedMaintainerAuthor(sender))
    return true
  if (typeof sender.author_association === 'string')
    return false
  const issue = githubObject(eventPayload.issue)
  const issueUser = githubObject(issue?.user)
  const issueUserLogin = typeof issueUser?.login === 'string' ? issueUser.login.trim() : undefined
  if (issue && isTrustedMaintainerAuthor(issue) && senderLogin && issueUserLogin && issueUserLogin.toLowerCase() === senderLogin.toLowerCase())
    return true
  if (senderLogin && hasGitHubAuth) {
    const permRes = await githubRest('read', `${repoPath}/collaborators/${encodeURIComponent(senderLogin)}/permission`)
    if (permRes._tag === 'Ok') {
      const permission = githubObject(permRes.value.data)?.permission
      if (permission === 'admin' || permission === 'maintain' || permission === 'write')
        return true
    }
  }
  return false
}

const MAX_PR_FILES_PAGES = 5
const VALID_PR_FILE_STATUSES = new Set<PullRequestFile['status']>([
  'added',
  'removed',
  'modified',
  'renamed',
  'copied',
  'changed',
  'unchanged',
])
const TRIAGE_EASE_REGEX = /\bease\s+([0-5])\/5\b/i

async function fetchPullRequestFiles(
  repoPath: string,
  prNumber: number,
  apiBase: string,
  githubRest: GitHubRestFn,
): Promise<Result<{ files: PullRequestFile[], hasBinaryFiles: boolean }, TaskFailure>> {
  const files: PullRequestFile[] = []
  let hasBinaryFiles = false
  let nextPath: string | null = `${repoPath}/pulls/${prNumber}/files?per_page=100`
  let pages = 0
  while (nextPath && pages < MAX_PR_FILES_PAGES) {
    pages++
    const res = await githubRest('read', nextPath)
    if (res._tag === 'Err')
      return res
    if (!Array.isArray(res.value.data)) {
      return err({
        _tag: 'Permanent',
        message: `GitHub returned an invalid file list for PR #${prNumber}.`,
      })
    }
    for (const rawFile of res.value.data) {
      const fileObj = githubObject(rawFile)
      const filename = typeof fileObj?.filename === 'string' && fileObj.filename.trim().length > 0
        ? fileObj.filename.trim()
        : undefined
      if (!filename)
        continue
      const rawStatus = typeof fileObj?.status === 'string' ? fileObj.status.trim().toLowerCase() : 'modified'
      const status: PullRequestFile['status'] = VALID_PR_FILE_STATUSES.has(rawStatus as PullRequestFile['status'])
        ? (rawStatus as PullRequestFile['status'])
        : 'modified'
      const additions = typeof fileObj?.additions === 'number' && Number.isFinite(fileObj.additions) && fileObj.additions >= 0
        ? Math.trunc(fileObj.additions)
        : 0
      const deletions = typeof fileObj?.deletions === 'number' && Number.isFinite(fileObj.deletions) && fileObj.deletions >= 0
        ? Math.trunc(fileObj.deletions)
        : 0
      const previousFilename = typeof fileObj?.previous_filename === 'string' && fileObj.previous_filename.trim().length > 0
        ? fileObj.previous_filename.trim()
        : null
      files.push({
        path: filename,
        status,
        additions,
        deletions,
        previousFilename,
      })
    }
    const links = parseGitHubLinkHeader(res.value.linkHeader)
    nextPath = links.next ? toSameOriginApiPath(links.next, apiBase) : null
  }
  if (nextPath !== null) {
    // Fail closed when PR exceeds 5 file pages so risk floor never underestimates.
    hasBinaryFiles = true
    files.push({
      path: '__pulld_truncated_pr_files__',
      status: 'modified',
      additions: 1000,
      deletions: 0,
      previousFilename: null,
    })
  }
  return ok({ files, hasBinaryFiles })
}

function mapGitStatusCode(rawCode: string): PullRequestFile['status'] {
  const code = rawCode.charAt(0).toUpperCase()
  switch (code) {
    case 'A':
      return 'added'
    case 'D':
      return 'removed'
    case 'R':
      return 'renamed'
    case 'C':
      return 'copied'
    default:
      return 'modified'
  }
}

async function collectPullRequestFilesFromGit(
  workspaceDir: string,
  baseRef: string | undefined,
): Promise<{ files: PullRequestFile[], hasBinaryFiles: boolean } | null> {
  if (!baseRef || !/^[\w./-]{1,256}$/.test(baseRef) || baseRef.startsWith('-') || baseRef.includes('..'))
    return null
  const candidates = baseRef.startsWith('origin/') || baseRef.startsWith('refs/')
    ? [baseRef]
    : [`origin/${baseRef}`, baseRef]
  let resolvedBase: string | null = null
  for (const candidate of candidates) {
    const verified = await execFileAsync('git', ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], {
      cwd: workspaceDir,
      maxBuffer: 64 * 1024,
    }).then(() => candidate, () => null)
    if (verified !== null) {
      resolvedBase = verified
      break
    }
  }
  if (!resolvedBase)
    return null

  const nameStatusRes = await execFileAsync('git', ['diff', '--name-status', '-z', `${resolvedBase}...HEAD`], {
    cwd: workspaceDir,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  }).then(r => r.stdout, () => null)
  const numstatRes = await execFileAsync('git', ['diff', '--numstat', '-z', `${resolvedBase}...HEAD`], {
    cwd: workspaceDir,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  }).then(r => r.stdout, () => null)
  if (nameStatusRes === null || numstatRes === null)
    return null

  const statusByPath = new Map<string, { status: PullRequestFile['status'], previousFilename: string | null }>()
  const nsTokens = nameStatusRes.split('\0')
  for (let i = 0; i < nsTokens.length; i++) {
    const code = nsTokens[i]
    if (!code)
      continue
    const upper = code.charAt(0).toUpperCase()
    if (upper === 'R' || upper === 'C') {
      const oldPath = nsTokens[i + 1] ?? ''
      const newPath = nsTokens[i + 2] ?? ''
      i += 2
      if (newPath)
        statusByPath.set(newPath, { status: mapGitStatusCode(code), previousFilename: oldPath || null })
    }
    else {
      const filePath = nsTokens[i + 1] ?? ''
      i += 1
      if (filePath)
        statusByPath.set(filePath, { status: mapGitStatusCode(code), previousFilename: null })
    }
  }

  const files: PullRequestFile[] = []
  let hasBinaryFiles = false
  const numTokens = numstatRes.split('\0')
  for (let i = 0; i < numTokens.length; i++) {
    const entry = numTokens[i]
    if (!entry)
      continue
    const tabParts = entry.split('\t')
    if (tabParts.length < 3)
      continue
    const rawAdd = tabParts[0] ?? '0'
    const rawDel = tabParts[1] ?? '0'
    let filePath = tabParts.slice(2).join('\t')
    let previousFilename: string | null = null
    if (filePath === '') {
      previousFilename = (numTokens[i + 1] ?? '') || null
      filePath = numTokens[i + 2] ?? ''
      i += 2
    }
    if (!filePath)
      continue
    if (rawAdd === '-' || rawDel === '-')
      hasBinaryFiles = true
    const additions = rawAdd === '-' ? 0 : Math.max(0, Number.parseInt(rawAdd, 10) || 0)
    const deletions = rawDel === '-' ? 0 : Math.max(0, Number.parseInt(rawDel, 10) || 0)
    const statusInfo = statusByPath.get(filePath)
    files.push({
      path: filePath,
      status: statusInfo?.status ?? 'modified',
      additions,
      deletions,
      previousFilename: statusInfo?.previousFilename ?? previousFilename,
    })
  }

  return { files, hasBinaryFiles }
}

function buildPatchPullRequestFiles(diff: string): PullRequestFile[] {
  const filesByPath = new Map<string, PullRequestFile>()
  const lines = diff.replace(/\r\n/g, '\n').split('\n')

  let currentPath: string | null = null
  let currentPrev: string | null = null
  let currentStatus: PullRequestFile['status'] = 'modified'
  let currentAdditions = 0
  let currentDeletions = 0

  const flush = () => {
    if (!currentPath)
      return
    const existing = filesByPath.get(currentPath)
    if (existing) {
      existing.additions += currentAdditions
      existing.deletions += currentDeletions
      if (existing.previousFilename === null && currentPrev !== null)
        existing.previousFilename = currentPrev
    }
    else {
      filesByPath.set(currentPath, {
        path: currentPath,
        status: currentStatus,
        additions: currentAdditions,
        deletions: currentDeletions,
        previousFilename: currentPrev,
      })
    }
    currentPath = null
    currentPrev = null
    currentStatus = 'modified'
    currentAdditions = 0
    currentDeletions = 0
  }

  const stripDiffPrefix = (raw: string, prefix: 'a/' | 'b/'): string => {
    const trimmed = raw.trim().replace(/^"(.*)"$/, '$1')
    if (trimmed === '/dev/null')
      return ''
    return trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed
  }

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flush()
      const sectionPaths = extractPatchPaths(line)
      if (sectionPaths.length >= 2) {
        currentPrev = sectionPaths[0] !== sectionPaths[1] ? sectionPaths[0]! : null
        currentPath = sectionPaths[1]!
      }
      else if (sectionPaths.length === 1) {
        currentPath = sectionPaths[0]!
      }
      continue
    }
    if (line.startsWith('new file mode ')) {
      currentStatus = 'added'
      continue
    }
    if (line.startsWith('deleted file mode ')) {
      currentStatus = 'removed'
      continue
    }
    if (line.startsWith('rename from ')) {
      currentStatus = 'renamed'
      const fromPath = stripDiffPrefix(line.slice('rename from '.length), 'a/')
      if (fromPath)
        currentPrev = fromPath
      continue
    }
    if (line.startsWith('rename to ')) {
      currentStatus = 'renamed'
      const toPath = stripDiffPrefix(line.slice('rename to '.length), 'b/')
      if (toPath)
        currentPath = toPath
      continue
    }
    if (line.startsWith('--- ')) {
      const raw = (line.slice(4).split('\t')[0] ?? '').trim()
      if (raw === '/dev/null') {
        currentStatus = 'added'
      }
      else if (!currentPath) {
        const stripped = stripDiffPrefix(raw, 'a/')
        if (stripped)
          currentPath = stripped
      }
      continue
    }
    if (line.startsWith('+++ ')) {
      const raw = (line.slice(4).split('\t')[0] ?? '').trim()
      if (raw === '/dev/null') {
        currentStatus = 'removed'
      }
      else {
        const stripped = stripDiffPrefix(raw, 'b/')
        if (stripped) {
          if (currentPath && currentPath !== stripped && currentPrev === null)
            currentPrev = currentPath
          currentPath = stripped
        }
      }
      continue
    }
    if (line.startsWith('+') && !line.startsWith('+++'))
      currentAdditions++
    else if (line.startsWith('-') && !line.startsWith('---'))
      currentDeletions++
  }
  flush()

  const coveredPaths = new Set<string>()
  for (const file of filesByPath.values()) {
    coveredPaths.add(file.path)
    if (file.previousFilename)
      coveredPaths.add(file.previousFilename)
  }
  for (const extractedPath of extractPatchPaths(diff)) {
    if (!coveredPaths.has(extractedPath)) {
      coveredPaths.add(extractedPath)
      filesByPath.set(extractedPath, {
        path: extractedPath,
        status: 'modified',
        additions: 1,
        deletions: 0,
        previousFilename: null,
      })
    }
  }

  return [...filesByPath.values()]
}

async function fetchIssueTriageEase(
  repoPath: string,
  issueNumber: number,
  trustOptions: TrustedStateAuthorOptions,
  apiBase: string,
  githubRest: GitHubRestFn,
): Promise<Result<EaseTier | null, TaskFailure>> {
  const triageMarker = formatTriageMarker(issueNumber)
  let nextPath: string | null = `${repoPath}/issues/${issueNumber}/comments?per_page=100`
  for (let page = 1; page <= MAX_STATE_ISSUE_PAGES && nextPath; page++) {
    const listed = await githubRest('comment', nextPath)
    if (listed._tag === 'Err')
      return listed
    if (Array.isArray(listed.value.data)) {
      for (const rawItem of listed.value.data) {
        const item = githubObject(rawItem)
        if (!item || typeof item.body !== 'string' || !isTrustedBotAuthor(item, trustOptions))
          continue
        if (!item.body.trimStart().startsWith(triageMarker))
          continue
        const match = TRIAGE_EASE_REGEX.exec(item.body)
        if (match?.[1])
          return ok(Number(match[1]) as EaseTier)
      }
    }
    const links = parseGitHubLinkHeader(listed.value.linkHeader)
    nextPath = links.next ? toSameOriginApiPath(links.next, apiBase) : null
  }
  return ok(null)
}

function evaluatePostReviewGovernance(input: {
  postReview: Extract<SafeOutputProposal, { type: 'post_review' }> | undefined
  floor: MergeRiskFloorResult | undefined
  trustTier: TrustTier
  dismissedFingerprints: ReadonlySet<string>
  repoConfig: RepoPulldConfig
}): {
  riskFlag: ReviewRiskFlag | undefined
  autoMergeAllowed: boolean
  autoMergeDenyReason: string | undefined
} {
  const { postReview, floor, trustTier, dismissedFingerprints, repoConfig } = input
  const activeFindings = postReview?.findings !== undefined
    ? (dismissedFingerprints.size > 0
        ? postReview.findings.filter(f => !dismissedFingerprints.has(findingFingerprint(f)))
        : postReview.findings)
    : undefined
  const blockingCount = activeFindings !== undefined
    ? activeFindings.filter(isBlockingFinding).length
    : postReview?.event === 'REQUEST_CHANGES'
      ? 1
      : 0
  const advisoryRisk = activeFindings !== undefined ? hasAdvisoryFindingRisk(activeFindings) : false
  const worth = postReview?.worth
  const visionFit = postReview?.visionFit
  const scopeFit = postReview?.scopeFit
  const isHardReject = worth === 0 || visionFit === 'Misaligned' || scopeFit === 'WrongPremise'

  if (floor) {
    assessPullRequest({
      worth: worth ?? 3,
      ...(visionFit !== undefined ? { visionFit } : {}),
      ...(scopeFit !== undefined ? { scopeFit } : {}),
      floor,
      ciStatus: 'pending',
      ...(activeFindings !== undefined ? { findings: activeFindings } : {}),
      isUntrustedAuthor: trustTier === 'untrusted',
      isFork: trustTier === 'untrusted',
      isProseOnly: floor.isProseOnly,
      hasTargetedTest: floor.testFiles > 0,
      policy: repoConfig.policy,
    })
  }

  let riskFlag: ReviewRiskFlag | undefined
  if (blockingCount === 0 && !isHardReject) {
    if (floor?.hasProtectedPaths) {
      riskFlag = {
        kind: 'delicate',
        label: 'protected path',
        ...(floor.reasons[0] ? { reason: floor.reasons[0] } : {}),
      }
    }
    else if (floor?.hasSensitivePaths) {
      riskFlag = {
        kind: 'delicate',
        label: 'sensitive path',
        ...(floor.reasons[0] ? { reason: floor.reasons[0] } : {}),
      }
    }
    else if (worth === 5) {
      riskFlag = {
        kind: 'delicate',
        label: 'critical change',
        reason: 'Critical-worth change requires human sign-off.',
      }
    }
    else if (trustTier === 'untrusted') {
      riskFlag = {
        kind: 'review',
        label: 'fork PR',
        reason: 'External fork pull request requires maintainer review.',
      }
    }
    else if (scopeFit === 'ScopeCreep') {
      riskFlag = {
        kind: 'review',
        label: 'scope creep',
        reason: 'Pull request scope extends beyond its stated goal.',
      }
    }
    else if (visionFit === 'Reconsider') {
      riskFlag = {
        kind: 'review',
        label: 'vision check',
        reason: 'Alignment with repository direction needs confirmation.',
      }
    }
    else if (floor && (floor.risk._tag === 'Sensitive' || floor.easeFloor <= 2)) {
      riskFlag = {
        kind: 'delicate',
        label: 'high risk',
        ...(floor.reasons[0] ? { reason: floor.reasons[0] } : {}),
      }
    }
  }

  let autoMergeDenyReason: string | undefined
  if (!floor)
    autoMergeDenyReason = 'merge risk floor could not be verified'
  else if (floor.risk._tag !== 'Contained')
    autoMergeDenyReason = `merge risk is ${floor.risk._tag} (${floor.reasons[0] ?? floor.risk.reason})`
  else if (floor.hasProtectedPaths)
    autoMergeDenyReason = 'pull request touches protected paths'
  else if (floor.hasSensitivePaths)
    autoMergeDenyReason = 'pull request touches sensitive paths'
  else if (trustTier === 'untrusted')
    autoMergeDenyReason = 'untrusted or external fork pull requests are not eligible'
  else if (blockingCount > 0)
    autoMergeDenyReason = `${blockingCount} blocking finding(s) remain`
  else if (advisoryRisk)
    autoMergeDenyReason = 'advisory finding risk requires human review'
  else if (visionFit !== undefined && visionFit !== 'Aligned')
    autoMergeDenyReason = `visionFit is ${visionFit}`
  else if (scopeFit !== undefined && scopeFit !== 'Focused')
    autoMergeDenyReason = `scopeFit is ${scopeFit}`
  else if (worth !== undefined && (worth <= 1 || worth >= 5))
    autoMergeDenyReason = `worth ${worth} is outside auto-merge range (2 to 4)`
  else if (floor.easeFloor < repoConfig.policy.fastMerge.minEase)
    autoMergeDenyReason = `ease floor ${floor.easeFloor} is below fastMerge.minEase ${repoConfig.policy.fastMerge.minEase}`

  return {
    riskFlag,
    autoMergeAllowed: autoMergeDenyReason === undefined,
    autoMergeDenyReason,
  }
}

function hasBlockingReviewOutcome(
  proposals: readonly SafeOutputProposal[],
  dismissedFingerprints?: ReadonlySet<string>,
): boolean {
  for (const proposal of proposals) {
    if (proposal.type !== 'post_review')
      continue
    if (proposal.worth === 0 || proposal.visionFit === 'Misaligned' || proposal.scopeFit === 'WrongPremise')
      return true
    if (proposal.findings !== undefined) {
      const active = dismissedFingerprints && dismissedFingerprints.size > 0
        ? proposal.findings.filter(f => !dismissedFingerprints.has(findingFingerprint(f)))
        : proposal.findings
      if (active.some(isBlockingFinding))
        return true
    }
    else if (proposal.event === 'REQUEST_CHANGES') {
      return true
    }
  }
  return false
}

export async function runAction(options: RunActionOptions): Promise<Result<ActionRunResult, TaskFailure>> {
  const fetchFn = options.fetch ?? globalThis.fetch
  const log = options.onLog ?? ((line: string) => {
    process.stdout.write(`${line}\n`)
  })
  const parsedRepo = parseRepositoryName(options.repository)
  if (parsedRepo._tag === 'Err')
    return parsedRepo

  const relayBase = options.relayUrl.trim().replace(/\/+$/, '')
  const originResult = relayOrigin(relayBase)
  if (originResult._tag === 'Err')
    return originResult
  const wsBaseResult = toWebSocketBase(relayBase)
  if (wsBaseResult._tag === 'Err')
    return wsBaseResult

  if (options.priority !== undefined && (!Number.isSafeInteger(options.priority) || options.priority < -1000 || options.priority > 1000))
    return err({ _tag: 'Configuration', message: 'priority must be an integer between -1000 and 1000.' })

  const rawStateKey = options.stateKey ? normalizeStateKey(options.stateKey) : ''
  const stateKey = rawStateKey && rawStateKey !== 'none' ? rawStateKey : undefined
  if (stateKey !== undefined && !isValidStateKey(stateKey))
    return err({ _tag: 'Configuration', message: `Invalid stateKey: "${options.stateKey ?? ''}".` })

  const derivedAppAuth = options.appAuth ?? (
    options.identity?.appId && options.identity?.privateKey
      ? createGitHubAppAuth({
          appId: options.identity.appId,
          privateKey: options.identity.privateKey,
          fetch: fetchFn,
          ...(options.githubApiUrl ? { apiUrl: options.githubApiUrl } : {}),
        })
      : undefined
  )
  const actionPrivateDetails: string[] = []
  const addActionPrivateDetail = (value: string | undefined): void => {
    const trimmed = value?.trim()
    if (trimmed && trimmed.length >= 4 && !actionPrivateDetails.includes(trimmed))
      actionPrivateDetails.push(trimmed)
  }
  for (const detail of options.privateDetails ?? [])
    addActionPrivateDetail(detail)
  addActionPrivateDetail(options.githubToken)
  addActionPrivateDetail(options.appPrivateKey)
  addActionPrivateDetail(options.identity?.privateKey)
  addActionPrivateDetail(options.relayToken)
  addActionPrivateDetail(options.oidcRequestToken)
  if (options.toolSecrets) {
    for (const secretValue of Object.values(options.toolSecrets))
      addActionPrivateDetail(secretValue)
  }
  const currentScrubOpts = () => (actionPrivateDetails.length > 0 ? { privateDetails: actionPrivateDetails } : {})
  const apiBase = (options.githubApiUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const repoPath = `/repos/${encodeURIComponent(parsedRepo.value.owner)}/${encodeURIComponent(parsedRepo.value.name)}`
  const hasGitHubAuth = Boolean(derivedAppAuth || options.githubToken?.trim())

  const githubRest: GitHubRestFn = async (access, path, init = {}) => {
    let authToken: string | undefined
    if (derivedAppAuth) {
      const credential = await derivedAppAuth.token(options.repository, access, options.signal)
      if (credential._tag === 'Err')
        return credential
      authToken = credential.value.token
    }
    else if (options.githubToken && options.githubToken.trim().length > 0) {
      authToken = options.githubToken.trim()
    }
    if (!authToken)
      return err({ _tag: 'Authorization', message: 'GitHub credentials are required for this request.' })

    const response = await Promise.resolve().then(() => fetchFn(`${apiBase}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        'authorization': `Bearer ${authToken}`,
        'accept': 'application/vnd.github+json',
        'content-type': 'application/json',
        'user-agent': 'pulld',
        'x-github-api-version': '2022-11-28',
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      redirect: 'error',
    })).then(ok, () => err<TaskFailure>(githubTransportFailure(options.signal)))
    if (response._tag === 'Err')
      return response
    if (!response.value.ok) {
      const failure = githubHttpFailure(response.value, Date.now())
      await response.value.body?.cancel().catch(() => {
        // Response already failed with an HTTP status; cancel errors cannot change the failure.
      })
      return err(failure)
    }
    const linkHeader = response.value.headers.get('link')
    if (response.value.status === 204)
      return ok({ status: 204, data: null, linkHeader })
    const json = await readGitHubJson(response.value, undefined, options.signal)
    if (json._tag === 'Err')
      return json
    return ok({ status: response.value.status, data: json.value, linkHeader })
  }

  let resolvedIdentity: PublisherIdentity | undefined = options.identity
  let botIdentityLookupAttempted = false
  const ensureBotIdentityResolved = async (): Promise<void> => {
    if (botIdentityLookupAttempted)
      return
    botIdentityLookupAttempted = true
    if (!options.githubToken?.trim() || derivedAppAuth || options.identity?.actorLogin?.trim())
      return
    const userRes = await githubRest('read', '/user')
    if (userRes._tag === 'Ok' && userRes.value.status === 200) {
      const userObj = githubObject(userRes.value.data)
      const login = typeof userObj?.login === 'string' ? userObj.login.trim() : ''
      if (login.length > 0) {
        resolvedIdentity = {
          ...(options.identity ?? {}),
          actorLogin: login,
        }
      }
    }
    // Best-effort: GITHUB_TOKEN installation tokens cannot call /user and default to github-actions[bot].
  }

  const getTrustOptions = (): TrustedStateAuthorOptions => {
    const trustAppId = derivedAppAuth?.appId ?? resolvedIdentity?.appId
    return {
      ...(resolvedIdentity?.actorLogin ? { actorLogin: resolvedIdentity.actorLogin } : {}),
      ...(trustAppId !== undefined ? { appId: trustAppId } : {}),
    }
  }

  // Load repository `.pulld.yaml` defaults (best-effort fallback to balanced defaults).
  let repoConfig = defaultRepoPulldConfig()
  if (options.workspaceDir) {
    const loadedConfig = await loadRepoPulldConfig(options.workspaceDir, options.baseRef)
    if (loadedConfig._tag === 'Ok') {
      repoConfig = loadedConfig.value
    }
    else {
      log(`[pulld] system: Warning: failed to load .pulld.yaml (${loadedConfig.error.message}) Falling back to default policy.`)
    }
  }

  let effectiveVerifyCommand = options.verifyCommand?.trim() || repoConfig.verify || undefined
  const effectiveInlineFollowUps = options.inlineFollowUps ?? repoConfig.inlineFollowUps ?? false
  const effectiveAllowPushToPrBranch = options.allowPushToPrBranch ?? repoConfig.allowPushToPrBranch ?? false
  let effectiveAgent: AgentBackend = (options.agent && options.agent !== 'auto')
    ? options.agent
    : (repoConfig.agent ?? options.agent ?? 'auto')
  let effectiveModel = options.model?.trim() || repoConfig.model || undefined
  const mergedProtectedPaths = [...new Set([
    ...(options.protectedPaths ?? []),
    ...(repoConfig.protectedPaths ?? []),
  ])]
  const effectiveProtectedPaths = mergedProtectedPaths.length > 0 ? mergedProtectedPaths : undefined
  const effectivePostWorkingComment = options.postWorkingComment !== false
  const safeRunUrl = sanitizeHttpsRunUrl(options.runUrl)
  const effectivePolicyUrl = options.aiPolicyUrl?.trim() || repoConfig.aiPolicyUrl || undefined

  const jobId = `job-${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const normalizedEventName = options.eventName?.trim().toLowerCase()
  const eventPayload = options.eventPayload
  const eventAction = typeof eventPayload?.action === 'string' ? eventPayload.action.trim().toLowerCase() : undefined
  const payloadIssue = githubObject(eventPayload?.issue)
  const payloadPr = githubObject(eventPayload?.pull_request)
  const payloadComment = githubObject(eventPayload?.comment)
  const payloadIssueNumber = githubId(payloadIssue?.number) ? payloadIssue.number : undefined
  const isPayloadPrComment = Boolean(payloadIssue && githubObject(payloadIssue.pull_request))
  const effectivePrNumber = options.prNumber ?? (githubId(payloadPr?.number) ? payloadPr.number : (isPayloadPrComment ? payloadIssueNumber : undefined))
  const effectiveIssueNumber = options.issueNumber ?? (!isPayloadPrComment ? payloadIssueNumber : undefined)
  const commentTargetNumber = effectivePrNumber ?? effectiveIssueNumber ?? payloadIssueNumber

  const returnNeutralNoOp = async (message: string): Promise<Result<ActionRunResult, TaskFailure>> => {
    const neutral: ActionRunResult = {
      jobId,
      status: 'neutral',
      neutralReason: 'no_op',
      message,
      verifyRounds: [],
      proposals: [],
      published: [],
      shouldFail: false,
    }
    log(`[pulld] system: ${message}`)
    await writeSummaryIfConfigured(options.summaryPath, neutral)
    return ok(neutral)
  }

  let effectivePrompt = options.prompt?.trim() ?? ''
  let resolvedTrigger: JobTrigger | undefined = options.trigger
  let resolvedOutputs: readonly SafeOutputType[] | undefined = options.allowedOutputs && options.allowedOutputs.length > 0
    ? options.allowedOutputs
    : undefined
  let effectivePriority = options.priority
  let effectiveContextJson: JsonObject | undefined = options.contextJson ? { ...options.contextJson } : undefined
  let forceFullReview = false

  // Zero-LLM `@pulld` command router & 1-click checkbox router on `issue_comment` when prompt is empty.
  if (normalizedEventName === 'issue_comment' && effectivePrompt.length === 0) {
    const commentBody = typeof payloadComment?.body === 'string' ? payloadComment.body : ''
    if (eventAction === 'edited') {
      if (!payloadComment)
        return returnNeutralNoOp('Ignoring edited comment not owned by Pulld bot. Exiting neutrally.')

      const changesObj = githubObject(eventPayload?.changes)
      const bodyChanges = githubObject(changesObj?.body)
      const beforeBody = typeof bodyChanges?.from === 'string' ? bodyChanges.from : ''
      const checkedControls = detectCheckedControls(beforeBody, commentBody)
      if (checkedControls.length === 0)
        return returnNeutralNoOp('Comment edit did not check a Pulld action control. Exiting neutrally.')

      await ensureBotIdentityResolved()
      if (!isTrustedBotAuthor(payloadComment, getTrustOptions()))
        return returnNeutralNoOp('Ignoring edited comment not owned by Pulld bot. Exiting neutrally.')

      const trustedEditor = eventPayload
        ? await isTrustedCheckboxEditor(eventPayload, parsedRepo.value.owner, repoPath, hasGitHubAuth, githubRest)
        : false
      if (!trustedEditor)
        return returnNeutralNoOp('Ignoring interactive control check from non-maintainer actor. Exiting neutrally.')

      const control = checkedControls[0]!
      if (control.kind === 'fix') {
        const parts = [
          `Fix the review finding matching fingerprint \`${control.fingerprint}\` with the smallest clean change and targeted tests.`,
        ]
        if (effectiveVerifyCommand)
          parts.push(`Verify with "${effectiveVerifyCommand}".`)
        parts.push('Emit the verified patch using propose_patch, or explain any blocker using comment.')
        effectivePrompt = parts.join(' ')
        resolvedOutputs = resolvedOutputs ?? ['propose_patch', 'comment']
        resolvedTrigger = resolvedTrigger ?? 'repair'
        effectivePriority = effectivePriority ?? 15
        effectiveContextJson = {
          ...(effectiveContextJson ?? {}),
          interactiveControl: { kind: 'fix', fingerprint: control.fingerprint },
        }
      }
      else if (control.kind === 'implement-plan') {
        const parts = [
          'Implement the approved plan from this issue with a focused, minimal change and targeted tests.',
        ]
        if (effectiveVerifyCommand)
          parts.push(`Verify with "${effectiveVerifyCommand}".`)
        parts.push('Open a pull request using propose_patch, or report any blocking ambiguity via comment.')
        effectivePrompt = parts.join(' ')
        resolvedOutputs = resolvedOutputs ?? ['propose_patch', 'comment']
        resolvedTrigger = resolvedTrigger ?? (isPayloadPrComment ? 'repair' : 'issue_opened')
        effectivePriority = effectivePriority ?? 10
        effectiveContextJson = {
          ...(effectiveContextJson ?? {}),
          interactiveControl: { kind: 'implement-plan' },
        }
      }
      else if (control.kind === 'file-issue') {
        const findingDetails = extractFindingSummaryByFingerprint(commentBody, control.fingerprint)
        const issueTitle = findingDetails
          ? `Follow-up: ${findingDetails.summary}`.slice(0, 256)
          : `Follow-up finding (${control.fingerprint.slice(0, 12)})`
        const issueBodyLines: string[] = [
          ...(findingDetails?.summary ? [`**Finding:** ${findingDetails.summary}`] : []),
          ...(findingDetails?.location ? [`**Location:** ${findingDetails.location}`] : []),
          ...(findingDetails?.fix ? [`**Suggested fix:** ${findingDetails.fix}`] : []),
          ...(effectivePrNumber !== undefined ? [`**Source:** PR #${effectivePrNumber}`] : []),
          `**Fingerprint:** \`${control.fingerprint}\``,
        ]
        const publishedItems: PublishedOutput[] = []
        if (hasGitHubAuth && !options.dryRun) {
          const issuePublisher = createSafeOutputsPublisher({
            repository: options.repository,
            allowedOutputs: ['create_issue'],
            ...(options.githubToken ? { token: options.githubToken } : {}),
            ...(derivedAppAuth ? { appAuth: derivedAppAuth } : {}),
            ...(resolvedIdentity ? { identity: resolvedIdentity } : {}),
            ...(actionPrivateDetails.length > 0 ? { privateDetails: actionPrivateDetails } : {}),
            idempotencyKey: `followup-${control.fingerprint}`,
            fetch: fetchFn,
            ...(options.githubApiUrl ? { apiUrl: options.githubApiUrl } : {}),
          })
          const createdRes = await issuePublisher.publish({
            type: 'create_issue',
            title: issueTitle,
            body: issueBodyLines.join('\n\n'),
          }, options.signal)
          if (createdRes._tag === 'Err')
            return createdRes
          publishedItems.push(createdRes.value)
          if (createdRes.value.type === 'create_issue' && commentTargetNumber !== undefined) {
            const issueNum = createdRes.value.number
            const issueUrl = createdRes.value.url
            const filedLine = issueUrl
              ? `🟣 **Filed** · #${issueNum} (${issueUrl})`
              : `🟣 **Filed** · #${issueNum}`
            const posted = await githubRest('comment', `${repoPath}/issues/${commentTargetNumber}/comments`, {
              method: 'POST',
              body: {
                body: `${filedLine}\n\n${formatReviewFooter({
                  disclosure: options.identity?.disclosure ?? 'pulld interactive control',
                  ...(safeRunUrl ? { runUrl: safeRunUrl } : {}),
                  ...(effectivePolicyUrl ? { policyUrl: effectivePolicyUrl } : {}),
                  includeMergeNote: false,
                })}`,
              },
            })
            if (posted._tag === 'Ok') {
              const obj = githubObject(posted.value.data)
              const id = githubId(obj?.id) ? obj.id : 0
              const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
              publishedItems.push({ type: 'comment', id, ...(url ? { url } : {}), updated: false })
            }
            else {
              log(`[pulld] system: Warning: failed to post filed issue acknowledgement: ${posted.error.message}`)
            }
          }
        }
        const result: ActionRunResult = {
          jobId,
          status: 'succeeded',
          message: `Filed follow-up issue for finding ${control.fingerprint} without LLM spend.`,
          verifyRounds: [],
          proposals: [],
          published: publishedItems,
          shouldFail: false,
        }
        log(`[pulld] system: ${result.message}`)
        await writeSummaryIfConfigured(options.summaryPath, result)
        return ok(result)
      }
      else if (control.kind === 'dismiss') {
        const dismissedMarker = formatDismissedMarker(control.fingerprint)
        const dismissBody = [
          dismissedMarker,
          '⚪ **Dismissed** · finding suppressed on future runs.',
          '',
          formatReviewFooter({
            disclosure: options.identity?.disclosure ?? 'pulld interactive control',
            ...(safeRunUrl ? { runUrl: safeRunUrl } : {}),
            ...(effectivePolicyUrl ? { policyUrl: effectivePolicyUrl } : {}),
            includeMergeNote: false,
          }),
        ].join('\n')
        const publishedItems: PublishedOutput[] = []
        if (hasGitHubAuth && commentTargetNumber !== undefined && !options.dryRun) {
          const posted = await githubRest('comment', `${repoPath}/issues/${commentTargetNumber}/comments`, {
            method: 'POST',
            body: { body: dismissBody },
          })
          if (posted._tag === 'Ok') {
            const obj = githubObject(posted.value.data)
            const id = githubId(obj?.id) ? obj.id : 0
            const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
            publishedItems.push({ type: 'comment', id, ...(url ? { url } : {}), updated: false })
          }
          else {
            log(`[pulld] system: Warning: failed to post dismissed finding marker: ${posted.error.message}`)
          }
        }
        const result: ActionRunResult = {
          jobId,
          status: 'succeeded',
          message: `Dismissed finding ${control.fingerprint} without LLM spend.`,
          verifyRounds: [],
          proposals: [],
          published: publishedItems,
          shouldFail: false,
        }
        log(`[pulld] system: ${result.message}`)
        await writeSummaryIfConfigured(options.summaryPath, result)
        return ok(result)
      }
      else {
        const ackText = `⚪ **Release noted** · \`${control.bump}\` release checkbox recorded.`
        if (hasGitHubAuth && commentTargetNumber !== undefined && !options.dryRun) {
          const posted = await githubRest('comment', `${repoPath}/issues/${commentTargetNumber}/comments`, {
            method: 'POST',
            body: {
              body: `${ackText}\n\n${formatReviewFooter({
                disclosure: options.identity?.disclosure ?? 'pulld interactive control',
                ...(safeRunUrl ? { runUrl: safeRunUrl } : {}),
                ...(effectivePolicyUrl ? { policyUrl: effectivePolicyUrl } : {}),
                includeMergeNote: false,
              })}`,
            },
          })
          if (posted._tag === 'Err')
            log(`[pulld] system: Warning: failed to post checkbox acknowledgement: ${posted.error.message}`)
        }
        return returnNeutralNoOp(`Handled interactive control "${control.kind}" deterministically without LLM spend.`)
      }
    }
    else if (!eventAction || eventAction === 'created') {
      let parsedCommand = parseGitHubCommand(commentBody, 'pulld')
      if (parsedCommand._tag === 'Ignored') {
        if (!isTrustedCommentAuthor(eventPayload, parsedRepo.value.owner))
          return returnNeutralNoOp('No @pulld command found in comment. Exiting neutrally.')
        if (/@[a-z0-9]/i.test(commentBody)) {
          await ensureBotIdentityResolved()
          const configuredHandle = resolvedIdentity?.actorLogin?.replace(/\[bot\]$/i, '').trim()
          if (configuredHandle && configuredHandle.toLowerCase() !== 'pulld')
            parsedCommand = parseGitHubCommand(commentBody, configuredHandle)
        }
      }

      if (parsedCommand._tag === 'Ignored')
        return returnNeutralNoOp('No @pulld command found in comment. Exiting neutrally.')

      if (!isTrustedCommentAuthor(eventPayload, parsedRepo.value.owner))
        return returnNeutralNoOp('Ignoring @pulld command from non-maintainer actor. Exiting neutrally.')

      if (parsedCommand._tag === 'Unknown') {
        if (parsedCommand.text.trim().toLowerCase() === 'repair') {
          const defaults = resolveZeroTouchDefaults({
            eventName: 'issue_comment',
            commandKind: 'repair',
            config: repoConfig,
          })
          if (!defaults)
            return returnNeutralNoOp('Repair command did not match an active default. Exiting neutrally.')
          effectivePrompt = defaults.prompt
          resolvedTrigger = resolvedTrigger ?? defaults.trigger
          resolvedOutputs = resolvedOutputs ?? defaults.allowedOutputs
          effectivePriority = effectivePriority ?? defaults.priority
        }
        else {
          return returnNeutralNoOp(`Unrecognized @pulld command "${parsedCommand.text}". Exiting neutrally.`)
        }
      }
      else {
        const command = parsedCommand.command
        if (command._tag === 'Help' || command._tag === 'Status' || command._tag === 'Configuration') {
          const replyBody = renderDeterministicCommandReply(command._tag, {
            repoConfig,
            agent: effectiveAgent,
            ...(effectiveModel ? { model: effectiveModel } : {}),
            ...(effectiveVerifyCommand ? { verifyCommand: effectiveVerifyCommand } : {}),
            inlineFollowUps: effectiveInlineFollowUps,
            allowPushToPrBranch: effectiveAllowPushToPrBranch,
            ...(effectiveProtectedPaths ? { protectedPaths: effectiveProtectedPaths } : {}),
            ...(safeRunUrl ? { runUrl: safeRunUrl } : {}),
            ...(effectivePolicyUrl ? { policyUrl: effectivePolicyUrl } : {}),
            ...(options.identity?.disclosure ? { disclosure: options.identity.disclosure } : {}),
          })
          const deterministicPublished: PublishedOutput[] = []
          if (hasGitHubAuth && commentTargetNumber !== undefined && !options.dryRun) {
            const posted = await githubRest('comment', `${repoPath}/issues/${commentTargetNumber}/comments`, {
              method: 'POST',
              body: { body: replyBody },
            })
            if (posted._tag === 'Ok') {
              const obj = githubObject(posted.value.data)
              const id = githubId(obj?.id) ? obj.id : 0
              const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
              deterministicPublished.push({ type: 'comment', id, ...(url ? { url } : {}), updated: false })
            }
            else {
              log(`[pulld] system: Warning: failed to post @pulld ${command._tag.toLowerCase()} reply: ${posted.error.message}`)
            }
          }
          const result: ActionRunResult = {
            jobId,
            status: 'succeeded',
            message: `Handled @pulld ${command._tag.toLowerCase()} deterministically without LLM spend.`,
            verifyRounds: [],
            proposals: [],
            published: deterministicPublished,
            shouldFail: false,
          }
          log(`[pulld] system: ${result.message}`)
          await writeSummaryIfConfigured(options.summaryPath, result)
          return ok(result)
        }

        if (command._tag === 'Pause' || command._tag === 'Resume' || command._tag === 'Cancel')
          return returnNeutralNoOp(`Control command @pulld ${command._tag.toLowerCase()} acknowledged without LLM spend.`)

        if (command._tag === 'Review') {
          forceFullReview = command.full
          const defaults = resolveZeroTouchDefaults({
            eventName: 'issue_comment',
            commandKind: command.full ? 'review full' : 'review',
            config: repoConfig,
          })
          if (!defaults)
            return returnNeutralNoOp('Review command did not match an active default. Exiting neutrally.')
          effectivePrompt = defaults.prompt
          resolvedTrigger = resolvedTrigger ?? defaults.trigger
          resolvedOutputs = resolvedOutputs ?? defaults.allowedOutputs
          effectivePriority = effectivePriority ?? defaults.priority
        }
        else if (command._tag === 'Repair') {
          const defaults = resolveZeroTouchDefaults({
            eventName: 'issue_comment',
            commandKind: 'repair',
            config: repoConfig,
          })
          if (!defaults)
            return returnNeutralNoOp('Repair command did not match an active default. Exiting neutrally.')
          effectivePrompt = `${defaults.prompt} Focus specifically on finding "${command.finding}".`
          resolvedTrigger = resolvedTrigger ?? defaults.trigger
          resolvedOutputs = resolvedOutputs ?? defaults.allowedOutputs
          effectivePriority = effectivePriority ?? defaults.priority
        }
        else if (command._tag === 'Run') {
          effectivePrompt = `Run the "${command.workflow}" Pulld workflow for this thread and report concrete results.`
          resolvedTrigger = resolvedTrigger ?? 'issue_comment'
          resolvedOutputs = resolvedOutputs ?? ['comment', 'propose_patch']
          effectivePriority = effectivePriority ?? 10
        }
      }
    }
    else {
      return returnNeutralNoOp(`Ignoring issue_comment "${eventAction}" event. Exiting neutrally.`)
    }
  }
  else if (normalizedEventName && ZERO_TOUCH_EVENTS.has(normalizedEventName) && (effectivePrompt.length === 0 || resolvedOutputs === undefined)) {
    if (normalizedEventName === 'issues' && effectivePrompt.length === 0) {
      if (hasPulldStateMarker(payloadIssue?.body) || hasPulldStateMarker(effectiveContextJson?.issueBody))
        return returnNeutralNoOp('Ignoring Pulld state tracking issue. Exiting neutrally.')

      const payloadSender = githubObject(eventPayload?.sender)
      if (isBotGitHubActor(payloadSender))
        return returnNeutralNoOp('Ignoring issues event triggered by bot actor. Exiting neutrally.')

      if (eventAction === 'opened') {
        const issueUser = githubObject(payloadIssue?.user)
        if (isBotGitHubActor(issueUser))
          return returnNeutralNoOp('Ignoring issue opened by bot actor. Exiting neutrally.')
      }
    }
    if (normalizedEventName === 'pull_request_review_comment' && effectivePrompt.length === 0) {
      if (eventAction && eventAction !== 'created')
        return returnNeutralNoOp(`Ignoring pull_request_review_comment "${eventAction}" event. Exiting neutrally.`)

      const payloadSender = githubObject(eventPayload?.sender)
      if (isBotGitHubActor(payloadSender))
        return returnNeutralNoOp('Ignoring pull request review comment from bot actor. Exiting neutrally.')

      if (!isTrustedCommentAuthor(eventPayload, parsedRepo.value.owner))
        return returnNeutralNoOp('Ignoring pull request review comment from non-maintainer actor. Exiting neutrally.')

      await ensureBotIdentityResolved()
      const reviewCommentBody = typeof payloadComment?.body === 'string' ? payloadComment.body : ''
      const configuredHandle = resolvedIdentity?.actorLogin?.replace(/\[bot\]$/i, '').trim()
      const escapedHandle = configuredHandle ? configuredHandle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : ''
      const hasBotMention = parseGitHubCommand(reviewCommentBody, 'pulld')._tag !== 'Ignored'
        || /@pulld\b/i.test(reviewCommentBody)
        || (escapedHandle.length > 0 && new RegExp(`@${escapedHandle}\\b`, 'i').test(reviewCommentBody))

      let isReplyToBotComment = false
      if (!hasBotMention) {
        const inReplyToId = githubId(payloadComment?.in_reply_to_id) ? payloadComment.in_reply_to_id : undefined
        if (inReplyToId !== undefined && hasGitHubAuth) {
          const parentRes = await githubRest('review', `${repoPath}/pulls/comments/${inReplyToId}`)
          if (parentRes._tag === 'Ok') {
            const parentObj = githubObject(parentRes.value.data)
            if (parentObj && isTrustedBotAuthor(parentObj, getTrustOptions()))
              isReplyToBotComment = true
          }
        }
      }

      if (!hasBotMention && !isReplyToBotComment)
        return returnNeutralNoOp('Ignoring human-to-human pull request review comment without @pulld mention or bot parent. Exiting neutrally.')
    }
    const labelObj = githubObject(eventPayload?.label)
    const labelName = typeof labelObj?.name === 'string' ? labelObj.name : undefined
    const defaults = resolveZeroTouchDefaults({
      eventName: normalizedEventName,
      ...(eventAction ? { eventAction } : {}),
      ...(labelName ? { labelName } : {}),
      config: repoConfig,
    })
    if (defaults === null) {
      if (effectivePrompt.length === 0)
        return returnNeutralNoOp(`Event "${normalizedEventName}"${eventAction ? ` (${eventAction})` : ''} does not trigger Pulld work. Exiting neutrally.`)
    }
    else {
      if (normalizedEventName === 'issues' && eventAction === 'labeled' && effectivePrompt.length === 0) {
        if ((options.trustTier ?? 'trusted') !== 'trusted')
          return returnNeutralNoOp('Ignoring issues labeled event with untrusted trustTier. Exiting neutrally.')
        const trustedLabeler = await isTrustedIssueLabeler(eventPayload, parsedRepo.value.owner, repoPath, hasGitHubAuth, githubRest)
        if (!trustedLabeler)
          return returnNeutralNoOp('Ignoring issues labeled event from non-maintainer actor. Exiting neutrally.')
      }
      if (effectivePrompt.length === 0)
        effectivePrompt = defaults.prompt
      if (resolvedOutputs === undefined)
        resolvedOutputs = defaults.allowedOutputs
      if (resolvedTrigger === undefined)
        resolvedTrigger = defaults.trigger
      if (effectivePriority === undefined)
        effectivePriority = defaults.priority
    }
  }

  const automationScript = options.automationScript?.trim() || undefined
  const routineName = options.routine?.trim() || undefined
  const promptFile = options.promptFile?.trim() || undefined
  const eventDefaultBranch = isPlainObject(eventPayload?.repository) && typeof eventPayload.repository.default_branch === 'string'
    ? eventPayload.repository.default_branch.trim() || undefined
    : undefined
  const trustedModuleRef = await resolveTrustedModuleRef(options.workspaceDir, options.baseRef, eventDefaultBranch)

  let sessionBwrapAvailable: boolean | undefined
  const resolveSessionBwrapAvailable = async (): Promise<boolean> => {
    if (sessionBwrapAvailable === undefined)
      sessionBwrapAvailable = await probeBwrapAvailable()
    return sessionBwrapAvailable
  }

  if (effectivePrompt.length === 0 && promptFile) {
    if (!options.workspaceDir)
      return err({ _tag: 'Configuration', message: 'workspaceDir is required to read prompt-file.' })
    const pinnedPrompt = await readRepoFilePinnedToBaseRef(
      options.workspaceDir,
      promptFile,
      trustedModuleRef,
      { label: 'prompt-file' },
    )
    if (pinnedPrompt._tag === 'Err')
      return pinnedPrompt
    effectivePrompt = pinnedPrompt.value.content.trim()
  }

  if (effectivePrompt.length === 0 && !automationScript && !routineName)
    return err({ _tag: 'Configuration', message: 'prompt or prompt-file is required.' })

  await ensureBotIdentityResolved()
  const trustOptions = getTrustOptions()

  // Enrich revert pull requests and inline review comment replies.
  if (normalizedEventName === 'pull_request' || normalizedEventName === 'pull_request_target') {
    const prTitle = typeof payloadPr?.title === 'string'
      ? payloadPr.title
      : typeof effectiveContextJson?.prTitle === 'string'
        ? effectiveContextJson.prTitle
        : ''
    const prBody = typeof payloadPr?.body === 'string'
      ? payloadPr.body
      : typeof effectiveContextJson?.prBody === 'string'
        ? effectiveContextJson.prBody
        : undefined
    const revertTarget = prTitle || prBody ? detectRevertTarget(prTitle, prBody) : null
    if (revertTarget !== null) {
      effectiveContextJson = {
        ...(effectiveContextJson ?? {}),
        revertTarget: {
          ...(revertTarget.targetPrNumber !== undefined ? { targetPrNumber: revertTarget.targetPrNumber } : {}),
          ...(revertTarget.targetSha ? { targetSha: revertTarget.targetSha } : {}),
        },
      }
      if (options.priority === undefined)
        effectivePriority = Math.min(1000, (effectivePriority ?? 10) + 10)
    }
  }

  if (normalizedEventName === 'pull_request_review_comment' && payloadComment) {
    const commentId = githubId(payloadComment.id) ? payloadComment.id : undefined
    const inReplyToId = githubId(payloadComment.in_reply_to_id) ? payloadComment.in_reply_to_id : undefined
    const commentPath = typeof payloadComment.path === 'string' ? payloadComment.path : undefined
    const commentLine = typeof payloadComment.line === 'number' && Number.isSafeInteger(payloadComment.line)
      ? payloadComment.line
      : typeof payloadComment.original_line === 'number' && Number.isSafeInteger(payloadComment.original_line)
        ? payloadComment.original_line
        : undefined
    const commentBody = typeof payloadComment.body === 'string' ? payloadComment.body.slice(0, 16_000) : undefined
    const commentUser = githubObject(payloadComment.user)
    const commentAuthor = typeof commentUser?.login === 'string' ? commentUser.login : undefined
    const replyTargetId = inReplyToId ?? commentId

    effectiveContextJson = {
      ...(effectiveContextJson ?? {}),
      reviewComment: {
        ...(commentId !== undefined ? { id: commentId } : {}),
        ...(inReplyToId !== undefined ? { inReplyToId } : {}),
        ...(commentPath ? { path: commentPath } : {}),
        ...(commentLine !== undefined ? { line: commentLine } : {}),
        ...(commentBody ? { body: commentBody } : {}),
        ...(commentAuthor ? { author: commentAuthor } : {}),
      },
    }
    if (!/\breply_review_comment\b/i.test(effectivePrompt)) {
      const targetDetail = replyTargetId !== undefined ? ` using \`commentId: ${replyTargetId}\`` : ''
      effectivePrompt = `${effectivePrompt.trimEnd()}\n\nReply directly to the inline pull request review comment via \`reply_review_comment\`${targetDetail}.`
    }
  }

  let trustTier: TrustTier = options.trustTier ?? 'trusted'
  const workflowAllowedOutputs: readonly SafeOutputType[] | undefined = options.allowedOutputs && options.allowedOutputs.length > 0
    ? clampAllowedOutputsForTrustTier(options.allowedOutputs, trustTier)
    : undefined
  const explicitTargetNumbers = [effectivePrNumber, effectiveIssueNumber].filter((n): n is number => n !== undefined)
  const allowedTargetNumbers: readonly number[] | undefined = explicitTargetNumbers.length > 0
    ? [...new Set(explicitTargetNumbers)]
    : trustTier === 'untrusted'
      ? []
      : undefined

  let stateIssue: StateIssueContext | null = null
  if (stateKey) {
    const loadedState = await loadStateIssue({
      repository: options.repository,
      stateKey,
      ...(options.githubToken ? { token: options.githubToken } : {}),
      ...(derivedAppAuth ? { appAuth: derivedAppAuth } : {}),
      ...(resolvedIdentity ? { identity: resolvedIdentity } : {}),
      ...(options.githubApiUrl ? { githubApiUrl: options.githubApiUrl } : {}),
      fetch: fetchFn,
      ...(options.signal ? { signal: options.signal } : {}),
    })
    if (loadedState._tag === 'Err') {
      log(`[pulld] system: Warning: failed to load state issue for "${stateKey}": ${loadedState.error.message} Proceeding without prior state.`)
    }
    else {
      stateIssue = loadedState.value
      if (stateIssue)
        log(`[pulld] system: Loaded open state issue #${stateIssue.number} for "${stateKey}" (${stateIssue.comments.length} comment(s)).`)
      else
        log(`[pulld] system: No open state issue found for "${stateKey}".`)
    }

    effectiveContextJson = {
      ...(effectiveContextJson ?? {}),
      stateIssue: stateIssue ? toStateIssueJson(stateIssue) : { stateKey, number: null },
    }
  }

  const handleCloseStateIssueDecision = async (decision: {
    reason?: string
    title?: string
    body?: string
  }): Promise<Result<ActionRunResult, TaskFailure>> => {
    if (workflowAllowedOutputs !== undefined && !workflowAllowedOutputs.includes('upsert_issue')) {
      return err({
        _tag: 'Authorization',
        message: 'Closing state issue requires "upsert_issue" in workflow allowedOutputs.',
      })
    }
    if (!stateKey || !stateIssue)
      return returnNeutralNoOp(decision.reason ?? 'No open state issue exists to close. Exiting neutrally.')

    const closedOutputs: PublishedOutput[] = []
    if (!options.dryRun) {
      const statePublisher = options.publisher ?? createSafeOutputsPublisher({
        repository: options.repository,
        allowedOutputs: ['upsert_issue'],
        ...(options.githubToken ? { token: options.githubToken } : {}),
        ...(derivedAppAuth ? { appAuth: derivedAppAuth } : {}),
        ...(resolvedIdentity ? { identity: resolvedIdentity } : {}),
        ...(actionPrivateDetails.length > 0 ? { privateDetails: actionPrivateDetails } : {}),
        allowedStateKey: stateKey,
        fetch: fetchFn,
        ...(options.githubApiUrl ? { apiUrl: options.githubApiUrl } : {}),
      })
      const closedRes = await statePublisher.publish({
        type: 'upsert_issue',
        stateKey,
        title: decision.title ?? stateIssue.title,
        body: decision.body ?? 'All items resolved.',
        state: 'closed',
      }, options.signal)
      if (closedRes._tag === 'Err')
        return closedRes
      closedOutputs.push(closedRes.value)
    }

    const result: ActionRunResult = {
      jobId,
      status: 'succeeded',
      message: decision.reason ?? `Closed state issue #${stateIssue.number} for "${stateKey}" without LLM spend.`,
      verifyRounds: [],
      proposals: [],
      published: closedOutputs,
      shouldFail: false,
    }
    log(`[pulld] system: ${result.message}`)
    await writeSummaryIfConfigured(options.summaryPath, result)
    return ok(result)
  }

  // Codemode automation script or built-in zero-token routine gate.
  const workflowAllowedTools: readonly string[] | undefined = options.allowedTools !== undefined
    ? clampAllowedToolsForTrustTier(options.allowedTools, trustTier)
    : undefined
  let resolvedAllowedTools: readonly string[] | undefined = options.allowedTools
  const customLoadedTools: AnyPulldTool[] = []

  if (automationScript) {
    if (trustTier !== 'trusted')
      return err({ _tag: 'Authorization', message: 'automationScript requires trustTier "trusted".' })
    if (!options.workspaceDir)
      return err({ _tag: 'Configuration', message: 'workspaceDir is required to execute automationScript.' })

    let automationToken = options.githubToken?.trim() || undefined
    if (!automationToken && derivedAppAuth) {
      const cred = await derivedAppAuth.token(options.repository, 'read', options.signal)
      if (cred._tag === 'Ok')
        automationToken = cred.value.token
    }

    const scriptBwrap = await resolveSessionBwrapAvailable()
    const scriptRes = await runAutomationModule({
      workspaceDir: options.workspaceDir,
      scriptPath: automationScript,
      repository: options.repository,
      headSha: options.headSha,
      ...(trustedModuleRef ? { baseRef: trustedModuleRef } : {}),
      ...(stateKey ? { stateKey } : {}),
      stateIssue,
      ...(automationToken ? { githubToken: automationToken } : {}),
      ...(options.toolSecrets ? { toolSecrets: options.toolSecrets } : {}),
      strictToolSecrets: true,
      bwrapAvailable: scriptBwrap,
      ...(actionPrivateDetails.length > 0 ? { privateDetails: actionPrivateDetails } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      log: msg => log(`[pulld] automation: ${msg}`),
      ...(options.signal ? { signal: options.signal } : {}),
    })
    if (scriptRes._tag === 'Err')
      return scriptRes

    customLoadedTools.push(...scriptRes.value.tools)
    const decision = scriptRes.value.decision
    if (decision._tag === 'Skip')
      return returnNeutralNoOp(decision.reason ? `Automation skipped: ${decision.reason}` : 'Automation script returned skip. Exiting neutrally.')
    if (decision._tag === 'CloseStateIssue')
      return handleCloseStateIssueDecision(decision)

    effectivePrompt = decision.prompt
    if (decision.context) {
      effectiveContextJson = {
        ...(effectiveContextJson ?? {}),
        ...decision.context,
      }
    }
    if (decision.allowedOutputs) {
      if (workflowAllowedOutputs !== undefined) {
        const disallowed = decision.allowedOutputs.filter(output => !workflowAllowedOutputs.includes(output))
        const intersected = decision.allowedOutputs.filter(output => workflowAllowedOutputs.includes(output))
        if (disallowed.length > 0 || intersected.length === 0) {
          return err({
            _tag: 'Authorization',
            message: `automationScript requested disallowed output(s): ${disallowed.length > 0 ? disallowed.join(', ') : 'none'}.`,
          })
        }
        resolvedOutputs = intersected
      }
      else {
        resolvedOutputs = decision.allowedOutputs
      }
    }
    if (decision.allowedTools !== undefined) {
      if (workflowAllowedTools !== undefined) {
        const disallowedTools = decision.allowedTools.filter(tool => !workflowAllowedTools.includes(tool))
        if (disallowedTools.length > 0) {
          return err({
            _tag: 'Authorization',
            message: `automationScript requested disallowed tool(s): ${disallowedTools.join(', ')}.`,
          })
        }
        resolvedAllowedTools = decision.allowedTools
      }
      else {
        resolvedAllowedTools = decision.allowedTools
      }
    }
    if (decision.priority !== undefined)
      effectivePriority = decision.priority
    if (decision.agent)
      effectiveAgent = decision.agent
    if (decision.model)
      effectiveModel = decision.model
    if (decision.verify && !options.verifyCommand?.trim())
      effectiveVerifyCommand = decision.verify
  }
  else if (routineName) {
    const failedRuns = Array.isArray(effectiveContextJson?.failedRuns)
      ? effectiveContextJson.failedRuns
      : undefined
    const openPullRequests = Array.isArray(effectiveContextJson?.openPullRequests)
      ? effectiveContextJson.openPullRequests
      : undefined
    const outdatedDependencies = effectiveContextJson !== undefined && 'outdatedDependencies' in effectiveContextJson
      ? effectiveContextJson.outdatedDependencies
      : undefined
    const gateDecision = evaluateBuiltInRoutineGate({
      routine: routineName,
      hasOpenStateIssue: stateIssue !== null,
      ...(failedRuns !== undefined ? { failedRuns } : {}),
      ...(openPullRequests !== undefined ? { openPullRequests } : {}),
      ...(outdatedDependencies !== undefined ? { outdatedDependencies } : {}),
    })
    if (gateDecision?._tag === 'Skip')
      return returnNeutralNoOp(gateDecision.reason ? `Routine "${routineName}" skipped: ${gateDecision.reason}` : `Routine "${routineName}" skipped. Exiting neutrally.`)
    if (gateDecision?._tag === 'CloseStateIssue')
      return handleCloseStateIssueDecision(gateDecision)
  }

  if (effectivePrompt.length === 0)
    return err({ _tag: 'Configuration', message: 'prompt or prompt-file is required.' })

  const requestedOutputs = resolvedOutputs && resolvedOutputs.length > 0
    ? resolvedOutputs
    : (['comment', 'post_review'] as const)
  let allowedOutputs = clampAllowedOutputsForTrustTier(requestedOutputs, trustTier)
  if (allowedOutputs.length === 0)
    return err({ _tag: 'Configuration', message: 'No permitted outputs remain for this trustTier.' })

  if (stateKey) {
    effectivePrompt = `${effectivePrompt.trimEnd()}\n\n${formatStatePromptInstructions(stateKey, stateIssue, allowedOutputs.includes('upsert_issue'))}`
  }

  const trigger: JobTrigger = resolvedTrigger ?? inferTriggerFromEvent(options.eventName)
  if (trigger === 'pr_review' && allowedOutputs.includes('post_review') && !/\bfindings\b/i.test(effectivePrompt)) {
    effectivePrompt = `${effectivePrompt.trimEnd()}\n\n${STRUCTURED_REVIEW_PROMPT_ADDENDUM}`
  }

  // PR pre-flight deterministic merge risk floor and modelTier routing.
  let mergeRiskFloor: MergeRiskFloorResult | undefined
  let effectiveModelTier: ModelTier | undefined
  let allowedPrConformanceAuthors: readonly string[] | undefined
  const agentTrace: AgentTraceEntry[] = []
  let agentTraceBytes = 0
  const isPrPreFlight = trigger === 'pr_review'
    || (effectivePrNumber !== undefined && (normalizedEventName === 'pull_request' || normalizedEventName === 'pull_request_target'))
  if (isPrPreFlight) {
    let collectedFiles: { files: PullRequestFile[], hasBinaryFiles: boolean } | null = null
    if (hasGitHubAuth && effectivePrNumber !== undefined) {
      const filesRes = await fetchPullRequestFiles(repoPath, effectivePrNumber, apiBase, githubRest)
      if (filesRes._tag === 'Ok')
        collectedFiles = filesRes.value
      else
        log(`[pulld] system: Warning: failed to fetch pull request files for merge risk floor: ${filesRes.error.message}`)
    }
    else if (!hasGitHubAuth && !options.skipSnapshot && options.workspaceDir) {
      collectedFiles = await collectPullRequestFilesFromGit(options.workspaceDir, options.baseRef)
    }

    if (collectedFiles !== null) {
      const hasMergeConflicts = payloadPr?.mergeable_state === 'dirty'
        || effectiveContextJson?.mergeable_state === 'dirty'
        || effectiveContextJson?.mergeableState === 'dirty'
      mergeRiskFloor = evaluateMergeRiskFloor(collectedFiles.files, repoConfig.policy.mergeRisk, {
        ...(effectiveProtectedPaths ? { extraProtectedPaths: effectiveProtectedPaths } : {}),
        ...(repoConfig.policy.mergeRisk.ignorePaths ? { ignorePaths: repoConfig.policy.mergeRisk.ignorePaths } : {}),
        ...(hasMergeConflicts ? { hasMergeConflicts: true } : {}),
        ...(collectedFiles.hasBinaryFiles ? { hasBinaryFiles: true } : {}),
      })
      effectiveContextJson = {
        ...(effectiveContextJson ?? {}),
        mergeRiskFloor: {
          risk: mergeRiskFloor.risk._tag,
          easeFloor: mergeRiskFloor.easeFloor,
          reasons: [...mergeRiskFloor.reasons],
          isProseOnly: mergeRiskFloor.isProseOnly,
          hasSensitivePaths: mergeRiskFloor.hasSensitivePaths,
          hasProtectedPaths: mergeRiskFloor.hasProtectedPaths,
        },
      }
      if (trigger === 'pr_review' && !effectiveModel) {
        effectiveModelTier = selectEffectiveModelTier(repoConfig.policy, {
          ease: mergeRiskFloor.easeFloor,
          worth: 3,
          hasProtectedPaths: mergeRiskFloor.hasProtectedPaths,
          hasSensitivePaths: mergeRiskFloor.hasSensitivePaths,
          isExternalFork: trustTier === 'untrusted',
          isTrivial: mergeRiskFloor.isProseOnly || mergeRiskFloor.prodFiles === 0,
        })
      }
    }
  }

  // Route issue triage and scheduled ci-review scans through modelTier instead of defaulting every non-PR job to flagship.
  if (!effectiveModel && effectiveModelTier === undefined) {
    const isIssueTriage = trigger === 'issue_opened'
      && allowedOutputs.includes('triage_issue')
      && !allowedOutputs.includes('propose_patch')
    const isCiReviewScan = trigger === 'schedule'
      && routineName?.trim().toLowerCase() === 'ci-review'
    if (isIssueTriage || isCiReviewScan) {
      effectiveModelTier = repoConfig.policy.preset === 'frugal' || repoConfig.policy.preset === 'rapid'
        ? 'fast'
        : 'standard'
    }
  }

  // Owner-only PR conformance pre-flight: enable `update_pr` only when trusted, configured, author-allowed, and non-conforming.
  if (trigger === 'pr_review' && trustTier === 'trusted' && effectivePrNumber !== undefined && repoConfig.prConformance) {
    const payloadPrUser = githubObject(payloadPr?.user)
    let prAuthor = typeof payloadPrUser?.login === 'string' && payloadPrUser.login.trim().length > 0
      ? payloadPrUser.login.trim()
      : undefined
    let prTitle = typeof payloadPr?.title === 'string'
      ? payloadPr.title
      : typeof effectiveContextJson?.prTitle === 'string'
        ? effectiveContextJson.prTitle
        : undefined
    let prBody = typeof payloadPr?.body === 'string'
      ? payloadPr.body
      : payloadPr?.body === null
        ? ''
        : typeof effectiveContextJson?.prBody === 'string'
          ? effectiveContextJson.prBody
          : undefined
    const payloadHeadRepo = githubObject(githubObject(payloadPr?.head)?.repo)
    const payloadHeadFullName = typeof payloadHeadRepo?.full_name === 'string' ? payloadHeadRepo.full_name.trim() : ''
    let isForkPr = payloadHeadFullName.length > 0 && payloadHeadFullName.toLowerCase() !== options.repository.toLowerCase()

    if (!isForkPr && hasGitHubAuth && (prAuthor === undefined || prTitle === undefined || prBody === undefined)) {
      const prMetaRes = await githubRest('read', `${repoPath}/pulls/${effectivePrNumber}`)
      if (prMetaRes._tag === 'Ok') {
        const fetchedPr = githubObject(prMetaRes.value.data)
        if (fetchedPr) {
          const fetchedHeadRepo = githubObject(githubObject(fetchedPr.head)?.repo)
          const fetchedHeadFullName = typeof fetchedHeadRepo?.full_name === 'string' ? fetchedHeadRepo.full_name.trim() : ''
          if (fetchedHeadFullName && fetchedHeadFullName.toLowerCase() !== options.repository.toLowerCase())
            isForkPr = true
          if (prAuthor === undefined) {
            const fetchedUser = githubObject(fetchedPr.user)
            if (typeof fetchedUser?.login === 'string' && fetchedUser.login.trim().length > 0)
              prAuthor = fetchedUser.login.trim()
          }
          if (prTitle === undefined && typeof fetchedPr.title === 'string')
            prTitle = fetchedPr.title
          if (prBody === undefined) {
            if (typeof fetchedPr.body === 'string')
              prBody = fetchedPr.body
            else if (fetchedPr.body === null)
              prBody = ''
          }
        }
      }
      else {
        log(`[pulld] system: Warning: failed to fetch PR #${effectivePrNumber} metadata for conformance check: ${prMetaRes.error.message}`)
      }
    }

    if (!isForkPr && prTitle !== undefined && isPrConformanceAuthorAllowed(prAuthor, parsedRepo.value.owner, repoConfig.prConformance)) {
      const resolvedPrBody = prBody ?? ''
      const templateText = options.workspaceDir
        ? await loadRepoPrTemplate(options.workspaceDir, options.baseRef)
        : null
      const conformance = checkPrConformance({
        title: prTitle,
        body: resolvedPrBody,
        templateText,
      })
      if (!conformance.conforms) {
        if (!allowedOutputs.includes('update_pr'))
          allowedOutputs = [...allowedOutputs, 'update_pr']
        allowedPrConformanceAuthors = repoConfig.prConformance === true
          ? [parsedRepo.value.owner]
          : (repoConfig.prConformance.authors && repoConfig.prConformance.authors.length > 0
              ? repoConfig.prConformance.authors
              : [parsedRepo.value.owner])
        effectiveContextJson = {
          ...(effectiveContextJson ?? {}),
          prConformance: {
            violations: conformance.violations.map(violation => ({
              field: violation.field,
              code: violation.code,
              message: violation.message,
            })),
            currentTitle: prTitle,
            currentBody: resolvedPrBody,
          },
        }
        effectivePrompt = `${effectivePrompt.trimEnd()}\n\n${formatPrConformancePromptInstructions({
          prNumber: effectivePrNumber,
          title: prTitle,
          body: resolvedPrBody,
          violations: conformance.violations,
          template: conformance.effectiveTemplate,
        })}`
        log(`[pulld] system: PR #${effectivePrNumber} failed ${conformance.violations.length} PR conformance check(s); enabling update_pr.`)
      }
    }
  }

  // PR review pre-flight: lookup prior overview, dismissed fingerprints, open inline findings, incremental diff, live Reviewing placeholder, and Check Run mirror.
  let lastReviewedSha: string | undefined
  let previousHeadline: string | undefined
  let workingCommentId: number | undefined
  let checkRunId: number | undefined
  let dismissedFingerprints: Set<string> = new Set()
  let incrementalDiffText: string | undefined
  let backend: ConcreteAgentBackend | undefined
  let model: string | undefined
  let terminalUsage: Usage | undefined

  const postNoReviewableChangesCheckRun = async (sinceSha: string): Promise<void> => {
    if (!derivedAppAuth || options.dryRun)
      return
    const createdCheck = await githubRest('check', `${repoPath}/check-runs`, {
      method: 'POST',
      body: {
        name: 'pulld / review',
        head_sha: options.headSha,
        status: 'completed',
        conclusion: 'neutral',
        completed_at: new Date().toISOString(),
        ...(safeRunUrl ? { details_url: safeRunUrl } : {}),
        output: {
          title: 'No reviewable changes since last review',
          summary: `Only ignored or build artifact files changed since \`${sinceSha.slice(0, 7)}\`. Skipped waking daemon (0 LLM spend).`,
        },
      },
    })
    if (createdCheck._tag === 'Err')
      log(`[pulld] system: Warning: failed to post no-op Check Run "pulld / review": ${createdCheck.error.message}`)
  }

  if (trigger === 'pr_review' && effectivePrNumber !== undefined && hasGitHubAuth) {
    const inspectedRes = await inspectBotPrComments(repoPath, effectivePrNumber, trustOptions, apiBase, githubRest)
    let existingOverview: { id: number, body: string } | null = null
    if (inspectedRes._tag === 'Ok') {
      existingOverview = inspectedRes.value.overview
      dismissedFingerprints = inspectedRes.value.dismissedFingerprints
    }
    else {
      log(`[pulld] system: Warning: failed to inspect prior review comments: ${inspectedRes.error.message}`)
    }

    const priorFindingsRes = await fetchOpenBotPriorFindings(
      repoPath,
      effectivePrNumber,
      trustOptions,
      dismissedFingerprints,
      apiBase,
      githubRest,
    )
    if (priorFindingsRes._tag === 'Ok') {
      if (priorFindingsRes.value.length > 0) {
        effectiveContextJson = {
          ...(effectiveContextJson ?? {}),
          priorFindings: priorFindingsRes.value.map(entry => ({
            fingerprint: entry.fingerprint,
            ...(entry.path ? { path: entry.path } : {}),
            ...(entry.line !== undefined ? { line: entry.line } : {}),
            ...(entry.summary ? { summary: entry.summary } : {}),
          })),
        }
        effectivePrompt = `${effectivePrompt.trimEnd()}\n\nReuse the exact summary from priorFindings for any finding that is still open so threads do not duplicate.`
      }
    }
    else {
      log(`[pulld] system: Warning: failed to inspect prior inline review findings: ${priorFindingsRes.error.message}`)
    }

    if (existingOverview) {
      lastReviewedSha = extractReviewedSha(existingOverview.body)
      previousHeadline = extractEffectivePreviousHeadline(existingOverview.body)
    }

    const isAutomaticPrEvent = normalizedEventName === 'pull_request' || normalizedEventName === 'pull_request_target'
    if (lastReviewedSha && !forceFullReview) {
      if (isAutomaticPrEvent && lastReviewedSha.toLowerCase() === options.headSha.toLowerCase()) {
        await postNoReviewableChangesCheckRun(lastReviewedSha)
        return returnNeutralNoOp(`Head ${options.headSha.slice(0, 7)} already reviewed. No reviewable changes since last review.`)
      }
      if (options.workspaceDir) {
        const incrementalResult = await computeIncrementalReviewDiff(options.workspaceDir, lastReviewedSha, {
          ...(repoConfig.policy.mergeRisk.ignorePaths ? { ignorePaths: repoConfig.policy.mergeRisk.ignorePaths } : {}),
        })
        if (incrementalResult._tag === 'NoReviewableChanges' && isAutomaticPrEvent) {
          await postNoReviewableChangesCheckRun(lastReviewedSha)
          return returnNeutralNoOp(`Only ignored or build artifact files changed since ${lastReviewedSha.slice(0, 7)}. No reviewable changes since last review.`)
        }
        if (incrementalResult._tag === 'Diff') {
          incrementalDiffText = incrementalResult.diff
          const contextDiffPreview = incrementalDiffText.length <= 4_000
            ? incrementalDiffText
            : `${incrementalDiffText.slice(0, 4_000)}\n... (truncated; read .pulld-incremental.patch for full diff)`
          effectiveContextJson = {
            ...(effectiveContextJson ?? {}),
            incrementalDiffFile: '.pulld-incremental.patch',
            incrementalReview: {
              sinceHeadSha: lastReviewedSha,
              diffFile: '.pulld-incremental.patch',
              diff: contextDiffPreview,
            },
          }
          effectivePrompt = `${effectivePrompt.trimEnd()}\n\nIncremental review: focus on changes since \`${lastReviewedSha.slice(0, 7)}\` (read \`.pulld-incremental.patch\` first, or see \`incrementalReview\` in \`.pulld-context.json\`) and re-verify prior findings.`
        }
      }
    }

    if (effectivePostWorkingComment && !options.dryRun) {
      const workingBody = renderWorkingReviewComment({
        repository: options.repository,
        headSha: options.headSha,
        ...(lastReviewedSha ? { lastReviewedSha } : {}),
        prNumber: effectivePrNumber,
        ...(options.runUrl ? { runUrl: options.runUrl } : {}),
        ...(effectivePolicyUrl ? { policyUrl: effectivePolicyUrl } : {}),
        ...(previousHeadline ? { previousHeadline } : {}),
        ...(options.identity?.disclosure ? { disclosure: options.identity.disclosure } : {}),
      })
      if (existingOverview) {
        const patched = await githubRest('comment', `${repoPath}/issues/comments/${existingOverview.id}`, {
          method: 'PATCH',
          body: { body: workingBody },
        })
        if (patched._tag === 'Ok')
          workingCommentId = existingOverview.id
        else
          log(`[pulld] system: Warning: failed to update Reviewing status comment: ${patched.error.message}`)
      }
      else {
        const created = await githubRest('comment', `${repoPath}/issues/${effectivePrNumber}/comments`, {
          method: 'POST',
          body: { body: workingBody },
        })
        if (created._tag === 'Ok') {
          const obj = githubObject(created.value.data)
          if (githubId(obj?.id))
            workingCommentId = obj.id
        }
        else {
          log(`[pulld] system: Warning: failed to post Reviewing status comment: ${created.error.message}`)
        }
      }
    }

    if (derivedAppAuth && !options.dryRun) {
      const createdCheck = await githubRest('check', `${repoPath}/check-runs`, {
        method: 'POST',
        body: {
          name: 'pulld / review',
          head_sha: options.headSha,
          status: 'in_progress',
          ...(safeRunUrl ? { details_url: safeRunUrl } : {}),
          output: {
            title: 'Reviewing pull request',
            summary: 'Pulld is reviewing this pull request.',
          },
        },
      })
      if (createdCheck._tag === 'Ok') {
        const obj = githubObject(createdCheck.value.data)
        if (githubId(obj?.id))
          checkRunId = obj.id
      }
      else {
        log(`[pulld] system: Warning: failed to create Check Run "pulld / review": ${createdCheck.error.message}`)
      }
    }
  }

  const updateWorkingCommentStatus = async (statusText: string): Promise<void> => {
    if (workingCommentId === undefined || effectivePrNumber === undefined)
      return
    const statusBody = renderWorkingStatusComment({
      prNumber: effectivePrNumber,
      statusText,
      ...(lastReviewedSha ? { lastReviewedSha } : {}),
      ...(previousHeadline ? { previousHeadline } : {}),
      ...(safeRunUrl ? { runUrl: safeRunUrl } : {}),
      ...(effectivePolicyUrl ? { policyUrl: effectivePolicyUrl } : {}),
      ...(options.identity?.disclosure ? { disclosure: options.identity.disclosure } : {}),
    })
    const patched = await githubRest('comment', `${repoPath}/issues/comments/${workingCommentId}`, {
      method: 'PATCH',
      body: { body: statusBody },
    })
    if (patched._tag === 'Err')
      log(`[pulld] system: Warning: failed to update status comment: ${patched.error.message}`)
  }

  const completeCheckRun = async (conclusion: 'success' | 'neutral', title: string, summary: string): Promise<void> => {
    if (checkRunId === undefined || !derivedAppAuth)
      return
    const telemetryParts: string[] = []
    if (backend || model)
      telemetryParts.push(backend && model ? `${backend} (${model})` : (backend ?? model ?? ''))
    if (terminalUsage) {
      const cost = terminalUsage.costUsd !== null ? ` ($${terminalUsage.costUsd.toFixed(4)})` : ''
      telemetryParts.push(`${terminalUsage.inputTokens} in / ${terminalUsage.outputTokens} out${cost}`)
    }
    const fullSummary = telemetryParts.length > 0
      ? `${summary}\n\n${telemetryParts.join(' · ')}`
      : summary
    const traceText = renderAgentTraceDetails(agentTrace, actionPrivateDetails.length > 0 ? actionPrivateDetails : undefined)
    const patched = await githubRest('check', `${repoPath}/check-runs/${checkRunId}`, {
      method: 'PATCH',
      body: {
        status: 'completed',
        conclusion,
        completed_at: new Date().toISOString(),
        ...(safeRunUrl ? { details_url: safeRunUrl } : {}),
        output: {
          title,
          summary: fullSummary,
          ...(traceText ? { text: traceText } : {}),
        },
      },
    })
    if (patched._tag === 'Err')
      log(`[pulld] system: Warning: failed to complete Check Run "pulld / review": ${patched.error.message}`)
  }

  const cleanupPreFlightFailure = async (statusText: string, checkTitle: string, summary: string): Promise<void> => {
    await updateWorkingCommentStatus(statusText)
    await completeCheckRun('neutral', checkTitle, summary)
  }

  const diffText = options.workspaceDir && options.baseRef && (trigger === 'pr_review' || allowedOutputs.includes('post_review'))
    ? await capturePullRequestDiffText(options.workspaceDir, options.baseRef)
    : undefined

  const snapshotExtraFiles: Record<string, string> = {}
  if (diffText) {
    snapshotExtraFiles['.pulld-diff.patch'] = diffText
    effectiveContextJson = {
      ...(effectiveContextJson ?? {}),
      diffFile: '.pulld-diff.patch',
    }
  }
  if (incrementalDiffText)
    snapshotExtraFiles['.pulld-incremental.patch'] = incrementalDiffText

  // 1. Resolve relay auth token (GitHub Actions OIDC preferred, static token fallback).
  let relayAuthToken = options.relayToken?.trim() ?? ''
  if (!relayAuthToken && options.oidcRequestUrl && options.oidcRequestToken) {
    const audience = options.oidcAudience?.trim() || originResult.value
    const oidc = await mintGitHubOidcToken({
      requestUrl: options.oidcRequestUrl,
      requestToken: options.oidcRequestToken,
      audience,
      fetch: fetchFn,
      ...(options.signal ? { signal: options.signal } : {}),
    })
    if (oidc._tag === 'Err') {
      await cleanupPreFlightFailure('⚪ **Error** · failed to authenticate with Pulld relay', 'Review failed', oidc.error.message)
      return oidc
    }
    relayAuthToken = oidc.value
  }

  const relayHeaders: Record<string, string> = {
    ...(relayAuthToken ? { authorization: `Bearer ${relayAuthToken}` } : {}),
  }
  addActionPrivateDetail(relayAuthToken)

  // 2. Build and upload stripped snapshot unless skipped.
  let snapshotUrl: string | undefined
  if (!options.skipSnapshot && options.workspaceDir) {
    const built = await buildStrippedSnapshot({
      workspaceDir: options.workspaceDir,
      ...(options.baseRef ? { baseRef: options.baseRef } : {}),
      ...(effectiveContextJson ? { contextJson: effectiveContextJson } : {}),
      ...(Object.keys(snapshotExtraFiles).length > 0 ? { extraFiles: snapshotExtraFiles } : {}),
    })
    if (built._tag === 'Err') {
      await cleanupPreFlightFailure('⚪ **Error** · failed to build repository snapshot', 'Review failed', built.error.message)
      return built
    }

    const snapshotId = `snap-${jobId}`
    const uploadEndpoint = `${relayBase}/v1/snapshots/${encodeURIComponent(snapshotId)}`
    const uploadRes = await Promise.resolve().then(() => fetchFn(uploadEndpoint, {
      method: 'PUT',
      headers: {
        ...relayHeaders,
        'content-type': 'application/gzip',
      },
      body: new Uint8Array(built.value.archive),
      ...(options.signal ? { signal: options.signal } : {}),
    })).then(ok, () => err<TaskFailure>({
      _tag: 'Transient',
      message: 'Failed to upload stripped snapshot to relay.',
    }))
    if (uploadRes._tag === 'Err') {
      await cleanupPreFlightFailure('⚪ **Error** · failed to upload repository snapshot', 'Review failed', uploadRes.error.message)
      return uploadRes
    }
    if (!uploadRes.value.ok) {
      const detail = await readRelayErrorDetail(uploadRes.value, actionPrivateDetails)
      const failure: TaskFailure = {
        _tag: uploadRes.value.status >= 500 ? 'Transient' : uploadRes.value.status === 401 || uploadRes.value.status === 403 ? 'Authorization' : 'Permanent',
        message: detail
          ? `Relay snapshot upload failed with HTTP ${uploadRes.value.status}: ${detail}`
          : `Relay snapshot upload failed with HTTP ${uploadRes.value.status}.`,
      }
      await cleanupPreFlightFailure('⚪ **Error** · failed to upload repository snapshot', 'Review failed', failure.message)
      return err(failure)
    }
    const uploadJson = await uploadRes.value.json().catch(() => null)
    if (isPlainObject(uploadJson) && typeof uploadJson.snapshotUrl === 'string')
      snapshotUrl = uploadJson.snapshotUrl
    else if (isPlainObject(uploadJson) && typeof uploadJson.url === 'string')
      snapshotUrl = uploadJson.url
    else
      snapshotUrl = uploadEndpoint
    log(`[pulld] system: Uploaded stripped snapshot (${built.value.includedFiles} files, ${built.value.bytes} bytes, ${built.value.strippedFiles.length} stripped).`)
  }

  if (options.toolFiles && options.toolFiles.length > 0) {
    if (trustTier !== 'trusted') {
      log('[pulld] system: Skipping custom tool files for untrusted job.')
    }
    else {
      if (!options.workspaceDir) {
        const failure: TaskFailure = { _tag: 'Configuration', message: 'workspaceDir is required to load custom tool files.' }
        await cleanupPreFlightFailure('⚪ **Error** · invalid tool configuration', 'Review failed', failure.message)
        return err(failure)
      }
      const toolBwrap = await resolveSessionBwrapAvailable()
      for (const toolFile of options.toolFiles) {
        const trimmedFile = toolFile.trim()
        if (!trimmedFile)
          continue
        const loaded = await loadRepoToolModule({
          scriptPath: trimmedFile,
          workspaceDir: options.workspaceDir,
          ...(trustedModuleRef ? { baseRef: trustedModuleRef } : {}),
          bwrapAvailable: toolBwrap,
          ...(options.signal ? { signal: options.signal } : {}),
        })
        if (loaded._tag === 'Err') {
          await cleanupPreFlightFailure('⚪ **Error** · failed to load custom tool', 'Review failed', loaded.error.message)
          return loaded
        }
        customLoadedTools.push(...loaded.value.tools)
      }
    }
  }

  // 3. Register job via POST /v1/jobs.
  const maxToolCalls = options.maxToolCalls ?? 20
  let allowedTools = clampAllowedToolsForTrustTier(resolvedAllowedTools, trustTier)
  let resolvedToolRegistry: PulldToolRegistry | null = options.toolRegistry ?? null

  if (trustTier === 'trusted' && (customLoadedTools.length > 0 || allowedTools.length > 0)) {
    if (!resolvedToolRegistry) {
      try {
        resolvedToolRegistry = createPulldToolRegistry([
          ...createBuiltinReadTools(),
          ...customLoadedTools,
        ])
      }
      catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        await cleanupPreFlightFailure('⚪ **Error** · invalid tool configuration', 'Review failed', message)
        return err({ _tag: 'Configuration', message })
      }
    }
    else if (customLoadedTools.length > 0) {
      const existingTools = resolvedToolRegistry.list()
        .map(summary => resolvedToolRegistry!.get(summary.name))
        .filter((tool): tool is AnyPulldTool => tool !== undefined)
      try {
        resolvedToolRegistry = createPulldToolRegistry([
          ...existingTools,
          ...customLoadedTools,
        ])
      }
      catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        await cleanupPreFlightFailure('⚪ **Error** · invalid tool configuration', 'Review failed', message)
        return err({ _tag: 'Configuration', message })
      }
    }
  }

  let toolDescriptors: ToolDescriptor[] = []
  if (allowedTools.length > 0 && resolvedToolRegistry) {
    const missingTools = allowedTools.filter(toolName => !resolvedToolRegistry!.get(toolName))
    if (missingTools.length > 0) {
      const failure: TaskFailure = {
        _tag: 'Configuration',
        message: `Unknown allowed tool(s): ${missingTools.join(', ')}. Register them via automation tools or the tools input.`,
      }
      await cleanupPreFlightFailure('⚪ **Error** · invalid tool configuration', 'Review failed', failure.message)
      return err(failure)
    }
    const summariesByName = new Map(resolvedToolRegistry.list().map(summary => [summary.name, summary]))
    toolDescriptors = allowedTools.flatMap((toolName) => {
      const summary = summariesByName.get(toolName)
      return summary ? [toToolDescriptor(summary)] : []
    })
  }

  const jobSpec: JobSpec = {
    id: jobId,
    repo: {
      owner: parsedRepo.value.owner,
      name: parsedRepo.value.name,
      headSha: options.headSha,
      ...(options.baseRef ? { baseRef: options.baseRef } : {}),
      ...(effectivePrNumber !== undefined ? { prNumber: effectivePrNumber } : {}),
      ...(effectiveIssueNumber !== undefined ? { issueNumber: effectiveIssueNumber } : {}),
    },
    trigger,
    trustTier,
    prompt: effectivePrompt,
    ...(snapshotUrl ? { snapshotUrl } : {}),
    backend: effectiveAgent,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    ...(effectiveModelTier ? { modelTier: effectiveModelTier } : {}),
    allowedOutputs,
    ...(allowedTools.length > 0 ? { allowedTools } : {}),
    ...(toolDescriptors.length > 0 ? { toolDescriptors } : {}),
    limits: {
      timeoutSec: options.timeoutSec ?? 900,
      ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
      ...(options.maxVerifyRounds !== undefined ? { maxVerifyRounds: options.maxVerifyRounds } : {}),
      ...(allowedTools.length > 0 ? { maxToolCalls } : {}),
    },
    ...(effectivePriority !== undefined ? { priority: effectivePriority } : {}),
    ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options.metadata ? { metadata: options.metadata } : {}),
  }

  const registerRes = await Promise.resolve().then(() => fetchFn(`${relayBase}/v1/jobs`, {
    method: 'POST',
    headers: {
      ...relayHeaders,
      'content-type': 'application/json',
    },
    body: JSON.stringify(jobSpec),
    ...(options.signal ? { signal: options.signal } : {}),
  })).then(ok, () => err<TaskFailure>({
    _tag: 'Transient',
    message: 'Failed to register job with relay.',
  }))
  if (registerRes._tag === 'Err') {
    await cleanupPreFlightFailure('⚪ **Error** · failed to register job with Pulld relay', 'Review failed', registerRes.error.message)
    return registerRes
  }

  if (registerRes.value.status === 503) {
    await cleanupPreFlightFailure('⚪ **Waiting** · no Pulld daemon online', 'Waiting for daemon', 'No Pulld daemon is currently connected to the relay.')
    const neutral: ActionRunResult = {
      jobId,
      status: 'neutral',
      neutralReason: 'daemon_offline',
      message: 'No Pulld daemon is currently connected to the relay. Exiting neutrally.',
      verifyRounds: [],
      proposals: [],
      published: [],
      shouldFail: false,
    }
    log(`[pulld] system: ${neutral.message}`)
    await writeSummaryIfConfigured(options.summaryPath, neutral, agentTrace)
    return ok(neutral)
  }

  if (!registerRes.value.ok) {
    const detail = await readRelayErrorDetail(registerRes.value, actionPrivateDetails)
    const failure: TaskFailure = {
      _tag: registerRes.value.status >= 500 ? 'Transient' : registerRes.value.status === 401 || registerRes.value.status === 403 ? 'Authorization' : 'Permanent',
      message: detail
        ? `Relay job registration failed with HTTP ${registerRes.value.status}: ${detail}`
        : `Relay job registration failed with HTTP ${registerRes.value.status}.`,
    }
    await cleanupPreFlightFailure('⚪ **Error** · failed to register job with Pulld relay', 'Review failed', failure.message)
    return err(failure)
  }

  const registerJson = await registerRes.value.json().catch(() => null)
  const relayJob = isPlainObject(registerJson) && isPlainObject(registerJson.job) ? registerJson.job : registerJson
  let toolClientToken: string | undefined
  if (isPlainObject(relayJob)) {
    if (relayJob.trustTier === 'untrusted' && trustTier !== 'untrusted') {
      trustTier = 'untrusted'
      allowedOutputs = clampAllowedOutputsForTrustTier(allowedOutputs, 'untrusted')
      allowedTools = []
      log('[pulld] system: Relay downgraded job trustTier to untrusted; clamped local allowedOutputs and allowedTools.')
    }
    if (Array.isArray(relayJob.allowedOutputs)) {
      const relaySet = new Set(
        relayJob.allowedOutputs.filter((item): item is SafeOutputType => typeof item === 'string' && VALID_SAFE_OUTPUTS.has(item as SafeOutputType)),
      )
      allowedOutputs = allowedOutputs.filter(output => relaySet.has(output))
    }
    if (Array.isArray(relayJob.allowedTools)) {
      const relayToolSet = new Set(
        relayJob.allowedTools.filter((item): item is string => typeof item === 'string' && isValidToolName(item)),
      )
      allowedTools = clampAllowedToolsForTrustTier(
        allowedTools.filter(tool => relayToolSet.has(tool)),
        trustTier,
      )
    }
    if (typeof relayJob.toolClientToken === 'string' && relayJob.toolClientToken.trim().length > 0 && trustTier === 'trusted') {
      toolClientToken = relayJob.toolClientToken.trim()
      addActionPrivateDetail(toolClientToken)
    }
  }
  const relayConnectedWorkers = isPlainObject(registerJson) && typeof registerJson.connectedWorkers === 'number'
    ? registerJson.connectedWorkers
    : isPlainObject(relayJob) && typeof relayJob.connectedWorkers === 'number'
      ? relayJob.connectedWorkers
      : undefined
  const daemonOnlineAtQueue = relayConnectedWorkers !== undefined && relayConnectedWorkers > 0
  const offlineWaitSec = options.waitForDaemonSec ?? 30
  const effectiveClaimWaitSec = daemonOnlineAtQueue
    ? (options.queueWaitSec ?? Math.min(options.timeoutSec ?? 900, Math.max(offlineWaitSec, 300)))
    : offlineWaitSec

  const effectiveJobId = isPlainObject(registerJson) && typeof registerJson.id === 'string'
    ? registerJson.id
    : isPlainObject(registerJson) && isPlainObject(registerJson.job) && typeof registerJson.job.id === 'string'
      ? registerJson.job.id
      : jobId
  log(
    daemonOnlineAtQueue
      ? `[pulld] system: Dispatched job ${effectiveJobId} (${trigger}, ${trustTier}; ${relayConnectedWorkers} daemon(s) online, waiting up to ${effectiveClaimWaitSec}s for a slot); streaming events...`
      : `[pulld] system: Dispatched job ${effectiveJobId} (${trigger}, ${trustTier}); streaming events...`,
  )

  // 4. Stream job events over WebSocket with afterSeq reconnect + warm in-runner verify loop.
  const createWs = options.createWebSocket ?? ((url: string) => new WebSocket(url) as unknown as ActionWebSocket)
  const waitForDaemonMs = Math.max(100, effectiveClaimWaitSec * 1000)
  const maxReconnects = options.maxReconnects ?? 5
  const reconnectDelayMs = options.reconnectDelayMs ?? 500
  const verifyCommand = effectiveVerifyCommand
  const verifyExecutor = options.runVerify ?? defaultVerifyPatch

  let lastSeq = 0
  let claimed = false
  let terminalStatus: JobTerminalStatus | undefined
  let terminalMessage: string | undefined
  let neutralOffline = false
  let activeSocket: ActionWebSocket | null = null

  let currentProposalRound = 0
  const nonPatchProposals: SafeOutputProposal[] = []
  let roundPatchProposals: PatchProposal[] = []
  let verifiedPatchProposals: PatchProposal[] = []
  const verifiedBaseCommits = new Map<string, string>()
  const verifiedExpectedBaseBranches = new Map<string, string>()
  const trustedGitHubServerOrigin = resolveTrustedGitHubServerOrigin(options.githubServerUrl, options.githubApiUrl)
  let patchVerified = false
  const verifyRounds: VerifyRoundSummary[] = []
  let malformedProposalsSummary: string | undefined
  let pendingVerifyRound: number | null = null
  let pendingVerifyTimer: ReturnType<typeof setTimeout> | undefined
  const defaultBaseBranch = normalizeActionBaseBranch(options.baseRef)
  const VERIFY_BATCH_SETTLE_MS = 200

  const sendFrame = (frame: unknown): void => {
    if (activeSocket && activeSocket.readyState === 1)
      activeSocket.send(JSON.stringify(frame))
  }

  const maxInvalidToolCalls = 20
  let toolCallCount = 0
  let invalidToolCallCount = 0
  let cachedToolGithubToken: string | undefined = options.githubToken?.trim() || undefined
  let resolvedToolTokenOnce = cachedToolGithubToken !== undefined
  let inFlightToolToken: Promise<string | undefined> | null = null
  const toolAbortController = new AbortController()
  const pendingToolRequests = new Set<Promise<void>>()
  // Serialize verification patch checkout mutations against workspace-reading tools
  // (such as deps-outdated) while letting network-only tools run lock-free.
  let workspaceLockTail: Promise<void> = Promise.resolve()
  const withWorkspaceLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = workspaceLockTail
    let release!: () => void
    workspaceLockTail = new Promise<void>((resolveLock) => {
      release = resolveLock
    })
    await prev
    try {
      return await fn()
    }
    finally {
      release()
    }
  }

  const resolveToolGithubToken = async (): Promise<string | undefined> => {
    if (resolvedToolTokenOnce)
      return cachedToolGithubToken
    if (!derivedAppAuth) {
      resolvedToolTokenOnce = true
      return cachedToolGithubToken
    }
    if (inFlightToolToken)
      return inFlightToolToken
    inFlightToolToken = derivedAppAuth
      .token(options.repository, 'read', toolAbortController.signal)
      .then((cred) => {
        if (cred._tag === 'Ok') {
          cachedToolGithubToken = cred.value.token
          resolvedToolTokenOnce = true
          addActionPrivateDetail(cred.value.token)
          return cachedToolGithubToken
        }
        return undefined
      })
      .catch(() => {
        // Transient token mint failure must not be permanently cached so later tool calls can retry.
        return undefined
      })
      .finally(() => {
        inFlightToolToken = null
      })
    return inFlightToolToken
  }

  const handleToolRequest = async (frame: ToolRequestFrame): Promise<void> => {
    if (frame.jobId !== effectiveJobId)
      return

    const sendToolResult = (result: PulldToolExecutionResult): void => {
      const scrubOpts = currentScrubOpts()
      log(`[pulld] tool-broker: ${frame.tool} -> ${result.ok ? 'ok' : 'err'}`)
      if (result.ok) {
        sendFrame({
          _tag: 'ToolResult',
          type: 'tool.result',
          jobId: effectiveJobId,
          callId: frame.callId,
          ok: true,
          output: truncateOutput(scrubToolText(result.output, scrubOpts), MAX_TOOL_OUTPUT_CHARS),
        })
      }
      else {
        sendFrame({
          _tag: 'ToolResult',
          type: 'tool.result',
          jobId: effectiveJobId,
          callId: frame.callId,
          ok: false,
          error: truncateOutput(scrubToolText(result.error, scrubOpts), MAX_TOOL_ERROR_CHARS),
        })
      }
    }

    if (trustTier !== 'trusted') {
      sendToolResult({ ok: false, error: 'Brokered tools are disabled for untrusted jobs.' })
      return
    }
    if (!allowedTools.includes(frame.tool)) {
      sendToolResult({ ok: false, error: `Tool "${frame.tool}" is not allowed for this job.` })
      return
    }

    if (!resolvedToolRegistry)
      resolvedToolRegistry = createPulldToolRegistry(createBuiltinReadTools())

    const toolDef = resolvedToolRegistry.get(frame.tool)
    if (toolDef) {
      const validation = toolDef.validateInput(frame.args)
      if (validation._tag === 'Err') {
        if (invalidToolCallCount >= maxInvalidToolCalls) {
          sendToolResult({ ok: false, error: `Maximum invalid tool argument attempts (${maxInvalidToolCalls}) exceeded for this job.` })
          return
        }
        invalidToolCallCount += 1
        sendToolResult({ ok: false, error: validation.error.message, validationError: true })
        return
      }
    }

    if (toolCallCount >= maxToolCalls) {
      sendToolResult({ ok: false, error: `Maximum brokered tool call limit (${maxToolCalls}) exceeded for this job.` })
      return
    }
    toolCallCount += 1

    const toolGithubToken = await resolveToolGithubToken()
    const toolBwrap = await resolveSessionBwrapAvailable()
    const executeTool = (): Promise<PulldToolExecutionResult> => resolvedToolRegistry!.execute(frame.tool, frame.args, {
      repository: options.repository,
      workspaceDir: options.workspaceDir ?? process.cwd(),
      ...(toolGithubToken ? { githubToken: toolGithubToken } : {}),
      ...(options.toolSecrets ? { toolSecrets: options.toolSecrets } : {}),
      strictToolSecrets: true,
      bwrapAvailable: toolBwrap,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(actionPrivateDetails.length > 0 ? { privateDetails: actionPrivateDetails } : {}),
      signal: toolAbortController.signal,
    })

    const result = toolDef?.requiresWorkspaceLock !== false
      ? await withWorkspaceLock(executeTool)
      : await executeTool()

    if (!result.ok && result.validationError === true) {
      toolCallCount = Math.max(0, toolCallCount - 1)
      invalidToolCallCount += 1
    }

    sendToolResult(result)
  }

  let eventQueue: Promise<void> = Promise.resolve()

  const clearPendingVerifyTimer = (): void => {
    if (pendingVerifyTimer !== undefined) {
      clearTimeout(pendingVerifyTimer)
      pendingVerifyTimer = undefined
    }
  }

  const flushPendingVerify = async (): Promise<void> => {
    clearPendingVerifyTimer()
    if (!verifyCommand || pendingVerifyRound === null || roundPatchProposals.length === 0)
      return

    const round = pendingVerifyRound
    const batch = [...roundPatchProposals]
    pendingVerifyRound = null

    const passedOutputs: string[] = []
    const batchPinnedBaseCommits = new Map<string, string>()
    const batchExpectedBaseBranches = new Map<string, string>()
    const exactBaseRefIndices = new Set<number>()
    const destinationBranchByIndex = new Map<number, string>()
    const seenDirectPushPrNumbers = new Set<number>()
    const seenDestinationBranches = new Set<string>()
    const resolvedBatch: PatchProposal[] = []
    const failVerifyRound = (message: string): void => {
      const outputTail = truncateOutput(scrubToolText(message, currentScrubOpts()), MAX_VERIFY_OUTPUT_CHARS)
      patchVerified = false
      verifiedPatchProposals = []
      verifiedBaseCommits.clear()
      verifiedExpectedBaseBranches.clear()
      verifyRounds.push({ round, passed: false, outputTail })
      sendFrame({ _tag: 'ClientVerifyResult', jobId: effectiveJobId, round, passed: false, outputTail })
    }
    for (let i = 0; i < batch.length; i++) {
      const rawPatch = batch[i]!
      let effectivePatch = rawPatch
      const resolvedBranch = resolvePatchBranchName(rawPatch.branchName, rawPatch.title, effectiveJobId)
      const isDirectPush = rawPatch.targetPrNumber !== undefined && effectiveAllowPushToPrBranch
      // If pushing directly to a PR head branch, authorize targetPrNumber and resolve its exact head ref before verification.
      if (isDirectPush) {
        if (allowedTargetNumbers !== undefined && !allowedTargetNumbers.includes(rawPatch.targetPrNumber!)) {
          failVerifyRound(`Blocked by protected path policy: propose_patch target #${rawPatch.targetPrNumber} is not permitted for this job.`)
          return
        }
        if (seenDirectPushPrNumbers.has(rawPatch.targetPrNumber!)) {
          failVerifyRound(`Multiple patches in one round cannot target the same PR #${rawPatch.targetPrNumber} for direct push.`)
          return
        }
        seenDirectPushPrNumbers.add(rawPatch.targetPrNumber!)
        if (hasGitHubAuth) {
          const targetPrRes = await githubRest('read', `${repoPath}/pulls/${rawPatch.targetPrNumber}`)
          if (targetPrRes._tag === 'Err') {
            failVerifyRound(`Failed to resolve target PR #${rawPatch.targetPrNumber} before verify: ${targetPrRes.error.message}`)
            return
          }
          const prObj = githubObject(targetPrRes.value.data)
          if (!prObj || prObj.state !== 'open') {
            failVerifyRound(`Target PR #${rawPatch.targetPrNumber} is not open.`)
            return
          }
          const headObj = githubObject(prObj.head)
          const headRepoObj = githubObject(headObj?.repo)
          const headRepoFullName = typeof headRepoObj?.full_name === 'string' ? headRepoObj.full_name.trim() : ''
          if (headRepoFullName.toLowerCase() !== options.repository.toLowerCase()) {
            failVerifyRound(`Target PR #${rawPatch.targetPrNumber} is from a fork and cannot be pushed to directly.`)
            return
          }
          const targetHeadRef = typeof headObj?.ref === 'string' && isValidGitBranchRef(headObj.ref.trim())
            ? headObj.ref.trim()
            : undefined
          if (!targetHeadRef) {
            failVerifyRound(`Target PR #${rawPatch.targetPrNumber} did not return a valid head branch ref.`)
            return
          }
          destinationBranchByIndex.set(i, targetHeadRef)
          exactBaseRefIndices.add(i)
          effectivePatch = { ...rawPatch, baseBranch: targetHeadRef }
        }
      }
      // Whenever the branch-publishing path is used and baseBranch is omitted, resolve any existing open PR's base
      // before verification so verification and publishing use the exact same parent branch.
      else if (rawPatch.baseBranch === undefined && hasGitHubAuth) {
        const existingRes = await githubRest(
          'read',
          `${repoPath}/pulls?state=open&head=${encodeURIComponent(`${parsedRepo.value.owner}:${resolvedBranch}`)}`,
        )
        if (existingRes._tag === 'Err') {
          failVerifyRound(`Failed to look up existing PR base for "${resolvedBranch}" before verify: ${existingRes.error.message}`)
          return
        }
        if (Array.isArray(existingRes.value.data)) {
          const existingPr = existingRes.value.data
            .map(githubObject)
            .find(item => item !== null && githubId(item.number))
          const existingBaseObj = existingPr ? githubObject(existingPr.base) : null
          const existingBaseRef = typeof existingBaseObj?.ref === 'string' && isValidGitBranchRef(existingBaseObj.ref.trim())
            ? existingBaseObj.ref.trim()
            : undefined
          if (existingBaseRef) {
            batchExpectedBaseBranches.set(resolvedBranch, existingBaseRef)
            if (existingBaseRef !== defaultBaseBranch) {
              exactBaseRefIndices.add(i)
              effectivePatch = { ...rawPatch, baseBranch: existingBaseRef }
            }
          }
          else {
            batchExpectedBaseBranches.set(resolvedBranch, defaultBaseBranch)
          }
        }
      }
      const finalDestinationBranch = destinationBranchByIndex.get(i) ?? resolvedBranch
      if (seenDestinationBranches.has(finalDestinationBranch)) {
        failVerifyRound(`Multiple patches in one round cannot target the same destination branch "${finalDestinationBranch}".`)
        return
      }
      seenDestinationBranches.add(finalDestinationBranch)
      resolvedBatch.push(effectivePatch)
    }

    for (let i = 0; i < resolvedBatch.length; i++) {
      const patch = resolvedBatch[i]!
      const policy = validateProposalPolicy(patch, {
        allowedOutputs,
        ...(effectiveProtectedPaths ? { protectedPaths: effectiveProtectedPaths } : {}),
      })
      if (policy._tag === 'Err') {
        const message = resolvedBatch.length === 1
          ? `Blocked by protected path policy: ${policy.error.message}`
          : `Patch ${i + 1} ("${patch.title}") failed verify: blocked by protected path policy: ${policy.error.message}`
        const outputTail = truncateOutput(scrubToolText(message, currentScrubOpts()), MAX_VERIFY_OUTPUT_CHARS)
        patchVerified = false
        verifiedPatchProposals = []
        verifiedBaseCommits.clear()
        verifyRounds.push({ round, passed: false, outputTail })
        log(`[pulld] system: Verify round ${round} blocked by policy: ${policy.error.message}`)
        sendFrame({
          _tag: 'ClientVerifyResult',
          jobId: effectiveJobId,
          round,
          passed: false,
          outputTail,
        })
        return
      }

      if (!options.workspaceDir) {
        const outputTail = truncateOutput(
          scrubToolText('Cannot run verify command without workspaceDir.', currentScrubOpts()),
          MAX_VERIFY_OUTPUT_CHARS,
        )
        patchVerified = false
        verifiedPatchProposals = []
        verifiedBaseCommits.clear()
        verifyRounds.push({ round, passed: false, outputTail })
        sendFrame({
          _tag: 'ClientVerifyResult',
          jobId: effectiveJobId,
          round,
          passed: false,
          outputTail,
        })
        return
      }

      const chain = resolvePatchVerifyChain(resolvedBatch, i, defaultBaseBranch, effectiveJobId, exactBaseRefIndices, destinationBranchByIndex)
      const existingPinnedSha = chain.remoteBaseRef ? batchPinnedBaseCommits.get(chain.remoteBaseRef) : undefined
      let verifyGitAuthToken: string | undefined
      if (chain.remoteBaseRef && !existingPinnedSha && trustedGitHubServerOrigin) {
        if (derivedAppAuth) {
          const cred = await derivedAppAuth.token(options.repository, 'read', options.signal)
          if (cred._tag === 'Ok') {
            verifyGitAuthToken = cred.value.token
            addActionPrivateDetail(verifyGitAuthToken)
          }
        }
        else if (options.githubToken?.trim()) {
          verifyGitAuthToken = options.githubToken.trim()
        }
      }
      if (verifyExecutor === defaultVerifyPatch && sessionBwrapAvailable === undefined)
        sessionBwrapAvailable = await probeBwrapAvailable()
      const label = resolvedBatch.length > 1 ? ` (patch ${i + 1}/${resolvedBatch.length}: ${patch.title})` : ''
      log(`[pulld] system: Running verify round ${round}${label}: ${verifyCommand}`)
      const outcome = await withWorkspaceLock(() => verifyExecutor({
        round,
        proposal: patch,
        ...(chain.ancestorProposals.length > 0 ? { ancestorProposals: chain.ancestorProposals } : {}),
        ...(chain.remoteBaseRef ? { baseRef: chain.remoteBaseRef } : {}),
        ...(existingPinnedSha ? { pinnedBaseSha: existingPinnedSha } : {}),
        repository: options.repository,
        ...(trustedGitHubServerOrigin ? { githubServerUrl: trustedGitHubServerOrigin } : {}),
        ...(verifyGitAuthToken ? { gitAuthToken: verifyGitAuthToken } : {}),
        verifyCommand,
        workspaceDir: options.workspaceDir!,
        ...(verifyExecutor === defaultVerifyPatch && sessionBwrapAvailable !== undefined ? { bwrapAvailable: sessionBwrapAvailable } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      }))
      if (!outcome.passed) {
        const detail = resolvedBatch.length === 1
          ? outcome.output
          : `Patch ${i + 1} ("${patch.title}") failed verify:\n${outcome.output}`
        const outputTail = truncateOutput(scrubToolText(detail, currentScrubOpts()), MAX_VERIFY_OUTPUT_CHARS)
        patchVerified = false
        verifiedPatchProposals = []
        verifiedBaseCommits.clear()
        verifiedExpectedBaseBranches.clear()
        verifyRounds.push({ round, passed: false, outputTail })
        log(`[pulld] system: Verify round ${round}${label} failed.`)
        sendFrame({
          _tag: 'ClientVerifyResult',
          jobId: effectiveJobId,
          round,
          passed: false,
          outputTail,
        })
        return
      }
      if (chain.remoteBaseRef && !existingPinnedSha && outcome.resolvedBaseSha)
        batchPinnedBaseCommits.set(chain.remoteBaseRef, outcome.resolvedBaseSha)
      passedOutputs.push(resolvedBatch.length === 1 ? outcome.output : `Patch ${i + 1} ("${patch.title}"):\n${outcome.output}`)
    }

    const outputTail = truncateOutput(scrubToolText(passedOutputs.join('\n\n'), currentScrubOpts()), MAX_VERIFY_OUTPUT_CHARS)
    verifiedBaseCommits.clear()
    for (const [branch, sha] of batchPinnedBaseCommits)
      verifiedBaseCommits.set(branch, sha)
    verifiedExpectedBaseBranches.clear()
    for (const [branch, expectedBase] of batchExpectedBaseBranches)
      verifiedExpectedBaseBranches.set(branch, expectedBase)
    verifiedPatchProposals = batch
    patchVerified = true
    verifyRounds.push({ round, passed: true, outputTail })
    log(`[pulld] system: Verify round ${round} passed.`)
    sendFrame({
      _tag: 'ClientVerifyResult',
      jobId: effectiveJobId,
      round,
      passed: true,
      outputTail,
    })
  }

  const schedulePendingVerify = (round: number): void => {
    pendingVerifyRound = round
    clearPendingVerifyTimer()
    pendingVerifyTimer = setTimeout(() => {
      pendingVerifyTimer = undefined
      eventQueue = eventQueue.then(() => flushPendingVerify())
    }, VERIFY_BATCH_SETTLE_MS)
  }

  const handleEvent = async (event: JobEvent): Promise<void> => {
    switch (event.type) {
      case 'job.queued':
        log(`[pulld] system: Queued job ${event.jobId} for ${event.repo} (${event.trustTier}).`)
        break

      case 'job.claimed':
        claimed = true
        backend = event.backend
        model = event.model
        log(`[pulld] system: Claimed by daemon ${event.daemonId} using ${event.backend}${event.model ? ` (${event.model})` : ''}.`)
        break

      case 'agent.log': {
        claimed = true
        const scrubbedSummary = scrubToolText(event.summary, currentScrubOpts())
        if (agentTrace.length < MAX_AGENT_TRACE_ENTRIES) {
          const cleaned = cleanAgentTraceEntry({ stream: event.stream, summary: scrubbedSummary })
          if (cleaned.summary.length > 0) {
            const entryBytes = Buffer.byteLength(`[${cleaned.stream}] ${cleaned.summary}\n`, 'utf8')
            if (agentTraceBytes + entryBytes <= MAX_AGENT_TRACE_BYTES - 128) {
              agentTrace.push(cleaned)
              agentTraceBytes += entryBytes
            }
          }
        }
        if (event.stream === 'system' && scrubbedSummary.startsWith('Malformed pulld-proposals JSON'))
          malformedProposalsSummary = scrubbedSummary
        log(`[pulld] ${event.stream}: ${scrubbedSummary}`)
        break
      }

      case 'job.proposal': {
        claimed = true
        if (event.round < currentProposalRound)
          break
        if (event.round > currentProposalRound) {
          await flushPendingVerify()
          currentProposalRound = event.round
          nonPatchProposals.length = 0
          roundPatchProposals = []
          verifiedPatchProposals = []
          verifiedBaseCommits.clear()
          verifiedExpectedBaseBranches.clear()
          patchVerified = false
        }
        const proposal = event.proposal
        if (proposal.type === 'propose_patch') {
          if (verifyCommand) {
            roundPatchProposals.push(proposal)
            patchVerified = false
            verifiedPatchProposals = []
            schedulePendingVerify(event.round)
          }
          else {
            const policy = validateProposalPolicy(proposal, {
              allowedOutputs,
              ...(effectiveProtectedPaths ? { protectedPaths: effectiveProtectedPaths } : {}),
            })
            if (policy._tag === 'Ok') {
              roundPatchProposals.push(proposal)
              verifiedPatchProposals.push(proposal)
              patchVerified = true
            }
            else {
              log(`[pulld] system: Ignoring policy-blocked patch proposal: ${policy.error.message}`)
            }
          }
        }
        else if (proposal.type === 'comment' && containsRawProposalsPayload(proposal.body)) {
          malformedProposalsSummary = MALFORMED_PROPOSALS_DIAGNOSTIC
          log(`[pulld] system: ${MALFORMED_PROPOSALS_DIAGNOSTIC}`)
        }
        else {
          nonPatchProposals.push(proposal)
        }
        break
      }

      case 'job.verify_result':
        claimed = true
        log(`[pulld] system: Verify round ${event.round} result recorded (${event.passed ? 'passed' : 'failed'}).`)
        break

      case 'job.completed':
        claimed = true
        await flushPendingVerify()
        terminalStatus = event.status
        terminalMessage = event.message
        terminalUsage = event.usage
        log(`[pulld] system: Job completed with status "${event.status}"${event.message ? `: ${event.message}` : ''}.`)
        break
    }
  }

  const streamResult = await new Promise<Result<void, TaskFailure>>((resolveStream) => {
    let finished = false
    let reconnects = 0
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined

    const finish = (result: Result<void, TaskFailure>) => {
      if (finished)
        return
      finished = true
      toolAbortController.abort()
      clearPendingVerifyTimer()
      clearTimeout(daemonTimer)
      if (reconnectTimer)
        clearTimeout(reconnectTimer)
      options.signal?.removeEventListener('abort', onAbort)
      if (activeSocket) {
        const sock = activeSocket
        activeSocket = null
        try {
          sock.close(1000, 'done')
        }
        catch {
          // Socket may already be closed.
        }
      }
      resolveStream(result)
    }

    const onAbort = () => {
      sendFrame({ _tag: 'ClientCancel', jobId: effectiveJobId, reason: 'Action aborted by signal.' })
      finish(err({ _tag: 'Permanent', message: 'Pulld action was cancelled.' }))
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    const daemonTimer = setTimeout(() => {
      if (claimed || finished)
        return
      neutralOffline = true
      sendFrame({ _tag: 'ClientCancel', jobId: effectiveJobId, reason: 'No daemon claimed job within wait timeout.' })
      finish(ok(undefined))
    }, waitForDaemonMs)

    const connect = () => {
      if (finished)
        return
      const params = new URLSearchParams({
        jobId: effectiveJobId,
        afterSeq: String(lastSeq),
        cancelOnDisconnect: '1',
      })
      if (relayAuthToken)
        params.set('token', relayAuthToken)

      const wsUrl = `${wsBaseResult.value}/ws/client?${params.toString()}`
      const socket = createWs(wsUrl)
      activeSocket = socket

      socket.addEventListener('open', () => {
        if (finished || activeSocket !== socket)
          return
        sendFrame({
          _tag: 'ClientSubscribe',
          jobId: effectiveJobId,
          afterSeq: lastSeq,
          cancelOnDisconnect: true,
          ...(trustTier === 'trusted' && allowedTools.length > 0 && toolClientToken
            ? { supportsTools: true, toolClientToken }
            : {}),
        })
      })

      socket.addEventListener('message', (msgEvent) => {
        if (finished)
          return
        const rawData = isPlainObject(msgEvent) ? msgEvent.data : (msgEvent as { data?: unknown })?.data
        const text = decodeWsMessageData(rawData)
        if (!text)
          return
        const frame = parseRelayClientFrame(text)
        if (!frame)
          return
        if (frame._tag === 'RelayEvent') {
          if (frame.event.seq <= lastSeq)
            return
          lastSeq = frame.event.seq
          const event = frame.event
          eventQueue = eventQueue.then(() => handleEvent(event)).then(() => {
            if (event.type === 'job.completed')
              finish(ok(undefined))
          })
        }
        else if (frame._tag === 'RelayReplayDone') {
          if (frame.lastSeq > lastSeq)
            lastSeq = frame.lastSeq
          if (frame.state === 'succeeded' || frame.state === 'failed' || frame.state === 'cancelled') {
            eventQueue = eventQueue.then(async () => {
              await flushPendingVerify()
              if (!terminalStatus)
                terminalStatus = frame.state as JobTerminalStatus
              finish(ok(undefined))
            })
          }
        }
        else if (frame._tag === 'ToolRequest') {
          const reqPromise = handleToolRequest(frame)
            .catch((error: unknown) => {
              const msg = error instanceof Error ? error.message : String(error)
              log(`[pulld] tool-broker: unexpected error handling ${frame.tool}: ${scrubToolText(msg, currentScrubOpts())}`)
            })
            .finally(() => {
              pendingToolRequests.delete(reqPromise)
            })
          pendingToolRequests.add(reqPromise)
        }
        else if (frame._tag === 'RelayError') {
          log(`[pulld] system: Relay error: ${frame.message}`)
        }
      })

      socket.addEventListener('error', () => {
        // Error is followed by close; reconnect is handled in close listener.
      })

      socket.addEventListener('close', () => {
        if (finished || activeSocket !== socket)
          return
        activeSocket = null
        if (terminalStatus) {
          eventQueue = eventQueue.then(() => finish(ok(undefined)))
          return
        }
        if (reconnects < maxReconnects) {
          reconnects++
          log(`[pulld] system: WebSocket disconnected at seq ${lastSeq}; reconnecting (${reconnects}/${maxReconnects})...`)
          reconnectTimer = setTimeout(connect, reconnectDelayMs)
        }
        else {
          finish(err({ _tag: 'Transient', message: 'Relay WebSocket disconnected before job completed.' }))
        }
      })
    }

    connect()
  })

  await eventQueue
  if (pendingToolRequests.size > 0)
    await Promise.allSettled([...pendingToolRequests])

  if (streamResult._tag === 'Err') {
    await cleanupPreFlightFailure('⚪ **Error** · lost connection to Pulld relay', 'Review incomplete', streamResult.error.message)
    return streamResult
  }

  if (neutralOffline) {
    const neutralReason = daemonOnlineAtQueue ? 'daemon_busy' : 'daemon_offline'
    const waitingBanner = daemonOnlineAtQueue
      ? `⚪ **Waiting** · Pulld daemon busy (queue timeout after ${effectiveClaimWaitSec}s)`
      : '⚪ **Waiting** · no Pulld daemon online'
    const checkTitle = daemonOnlineAtQueue ? 'Daemon busy' : 'Waiting for daemon'
    const checkSummary = daemonOnlineAtQueue
      ? `Pulld daemon was online but all slots remained busy for ${effectiveClaimWaitSec}s.`
      : `No Pulld daemon claimed job within ${offlineWaitSec}s.`
    const neutralMessage = daemonOnlineAtQueue
      ? `Pulld daemon is online but busy; job was not claimed within ${effectiveClaimWaitSec}s. Exiting neutrally.`
      : `No Pulld daemon claimed job within ${offlineWaitSec}s. Exiting neutrally.`

    await cleanupPreFlightFailure(waitingBanner, checkTitle, checkSummary)
    const neutral: ActionRunResult = {
      jobId: effectiveJobId,
      status: 'neutral',
      neutralReason,
      message: neutralMessage,
      verifyRounds,
      proposals: [],
      published: [],
      shouldFail: false,
    }
    log(`[pulld] system: ${neutral.message}`)
    await writeSummaryIfConfigured(options.summaryPath, neutral, agentTrace)
    return ok(neutral)
  }

  const assembledProposals: SafeOutputProposal[] = [...nonPatchProposals]
  if (patchVerified && verifiedPatchProposals.length > 0)
    assembledProposals.push(...verifiedPatchProposals)
  const finalProposals = deduplicateFinalProposals(assembledProposals)

  const finalStatus: JobTerminalStatus = terminalStatus ?? 'failed'

  // Issue-to-PR implementation drift guard: force draft PR if diff risk dropped sharply from triaged ease.
  if (finalStatus === 'succeeded' && effectiveIssueNumber !== undefined && hasGitHubAuth && finalProposals.some(p => p.type === 'propose_patch')) {
    const easeRes = await fetchIssueTriageEase(repoPath, effectiveIssueNumber, trustOptions, apiBase, githubRest)
    if (easeRes._tag === 'Err') {
      log(`[pulld] system: Warning: failed to inspect issue #${effectiveIssueNumber} triage comments for drift guard: ${easeRes.error.message}`)
    }
    else if (easeRes.value !== null) {
      const initialEase = easeRes.value
      for (let i = 0; i < finalProposals.length; i++) {
        const proposal = finalProposals[i]!
        if (proposal.type !== 'propose_patch')
          continue
        const patchFiles = buildPatchPullRequestFiles(proposal.diff)
        const patchFloor = evaluateMergeRiskFloor(patchFiles, repoConfig.policy.mergeRisk, {
          ...(effectiveProtectedPaths ? { extraProtectedPaths: effectiveProtectedPaths } : {}),
          ...(repoConfig.policy.mergeRisk.ignorePaths ? { ignorePaths: repoConfig.policy.mergeRisk.ignorePaths } : {}),
        })
        const drift = detectImplementationDrift({
          linkedIssueEase: initialEase,
          diffEaseFloor: patchFloor.easeFloor,
        })
        if (drift._tag === 'DemoteToSpec') {
          const warning = `> **Implementation drift detected:** ${drift.reason} Opened as draft for maintainer review.`
          finalProposals[i] = {
            ...proposal,
            draft: true,
            body: proposal.body.trim().length > 0 ? `${warning}\n\n${proposal.body}` : warning,
          }
          log(`[pulld] system: Implementation drift detected on issue #${effectiveIssueNumber}: ${drift.reason} Forcing draft PR.`)
        }
      }
    }
  }

  const published: PublishedOutput[] = []
  let postReviewGovernance: ReturnType<typeof evaluatePostReviewGovernance> | undefined
  let postReviewScoreBreakdown: ReviewScoreBreakdown | undefined

  if (finalStatus === 'succeeded' && !options.dryRun && finalProposals.length > 0) {
    const postReviewProposal = finalProposals.find(
      (proposal): proposal is Extract<SafeOutputProposal, { type: 'post_review' }> => proposal.type === 'post_review',
    )
    const governance = evaluatePostReviewGovernance({
      postReview: postReviewProposal,
      floor: mergeRiskFloor,
      trustTier,
      dismissedFingerprints,
      repoConfig,
    })
    postReviewGovernance = governance

    const reviewScoreBreakdown: ReviewScoreBreakdown | undefined = postReviewProposal
      ? (() => {
          const worth = postReviewProposal.worth
          const visionFit = postReviewProposal.visionFit
          const scopeFit = postReviewProposal.scopeFit
          const isHardReject = worth === 0 || visionFit === 'Misaligned' || scopeFit === 'WrongPremise'
          const value = worth !== undefined
            ? (isHardReject ? 0 : worthToValue(worth, visionFit ?? 'Aligned'))
            : undefined
          return {
            ...(worth !== undefined ? { worth } : {}),
            ...(value !== undefined ? { value } : {}),
            ...(visionFit !== undefined ? { visionFit } : {}),
            ...(scopeFit !== undefined ? { scopeFit } : {}),
            ...(mergeRiskFloor
              ? {
                  easeFloor: mergeRiskFloor.easeFloor,
                  risk: mergeRiskFloor.risk._tag,
                  ...(mergeRiskFloor.reasons.length > 0 ? { riskReasons: [...mergeRiskFloor.reasons] } : {}),
                }
              : {}),
            ...(repoConfig.policy.name ? { preset: repoConfig.policy.name } : {}),
            ...(backend ? { backend } : {}),
            ...(model ? { model } : {}),
            ...(safeRunUrl ? { runUrl: safeRunUrl } : {}),
          }
        })()
      : undefined
    postReviewScoreBreakdown = reviewScoreBreakdown

    const mainProposals = finalProposals.filter(
      proposal => proposal.type !== 'enable_auto_merge' && proposal.type !== 'update_pr',
    )
    const updatePrProposals = finalProposals.filter(
      (proposal): proposal is Extract<SafeOutputProposal, { type: 'update_pr' }> => proposal.type === 'update_pr',
    )
    const autoMergeProposals = finalProposals.filter(
      (proposal): proposal is Extract<SafeOutputProposal, { type: 'enable_auto_merge' }> => proposal.type === 'enable_auto_merge',
    )

    const buildPublisher = (extra: { riskFlag?: ReviewRiskFlag, scoreBreakdown?: ReviewScoreBreakdown, autoMergeEnabled?: boolean } = {}): SafeOutputsPublisher =>
      options.publisher ?? createSafeOutputsPublisher({
        repository: options.repository,
        allowedOutputs,
        ...(options.githubToken ? { token: options.githubToken } : {}),
        ...(derivedAppAuth ? { appAuth: derivedAppAuth } : {}),
        ...(resolvedIdentity ? { identity: resolvedIdentity } : {}),
        ...(effectiveProtectedPaths ? { protectedPaths: effectiveProtectedPaths } : {}),
        ...(actionPrivateDetails.length > 0 ? { privateDetails: actionPrivateDetails } : {}),
        ...(stateKey ? { allowedStateKey: stateKey } : {}),
        ...(allowedTargetNumbers !== undefined ? { allowedTargetNumbers } : {}),
        ...(allowedPrConformanceAuthors ? { allowedPrConformanceAuthors } : {}),
        ...(options.workspaceDir ? { workspaceDir: options.workspaceDir } : {}),
        ...(options.baseRef ? { baseRef: options.baseRef } : {}),
        ...(verifiedBaseCommits.size > 0 ? { verifiedBaseCommits } : {}),
        ...(verifiedExpectedBaseBranches.size > 0 ? { verifiedExpectedBaseBranches } : {}),
        headSha: options.headSha,
        ...(backend ? { backend } : {}),
        ...(model ? { model } : {}),
        ...(safeRunUrl ? { runUrl: safeRunUrl } : {}),
        ...(effectivePolicyUrl ? { policyUrl: effectivePolicyUrl } : {}),
        ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
        inlineFollowUps: effectiveInlineFollowUps,
        allowPushToPrBranch: effectiveAllowPushToPrBranch,
        ...(diffText ? { diffText } : {}),
        ...(dismissedFingerprints.size > 0 ? { dismissedFingerprints } : {}),
        ...(trigger === 'pr_review' ? { showControls: true, commands: ['@pulld review', '@pulld repair'] } : {}),
        ...(extra.riskFlag ? { riskFlag: extra.riskFlag } : {}),
        ...(extra.scoreBreakdown ? { scoreBreakdown: extra.scoreBreakdown } : {}),
        ...(extra.autoMergeEnabled === true ? { autoMergeEnabled: true } : {}),
        mergeRiskPolicy: repoConfig.policy.mergeRisk,
        reviewPolicy: repoConfig.policy,
        jobId: effectiveJobId,
        fetch: fetchFn,
        ...(options.githubApiUrl ? { apiUrl: options.githubApiUrl } : {}),
      })

    if (mainProposals.length > 0) {
      log(`[pulld] system: Publishing ${mainProposals.length} safe output(s)...`)
      const mainPublisher = buildPublisher({
        ...(governance.riskFlag ? { riskFlag: governance.riskFlag } : {}),
        ...(reviewScoreBreakdown ? { scoreBreakdown: reviewScoreBreakdown } : {}),
      })
      const publishRes = await mainPublisher.publishAll(mainProposals, options.signal)
      if (publishRes._tag === 'Err') {
        await cleanupPreFlightFailure('⚪ **Error** · failed to publish review output', 'Publish failed', publishRes.error.message)
        return publishRes
      }
      published.push(...publishRes.value)
    }

    // Publish owner-only PR conformance metadata updates separately after main proposals so a failed
    // PR update never clobbers the posted review comment.
    if (updatePrProposals.length > 0) {
      const updatePrPublisher = buildPublisher()
      for (const updatePrProposal of updatePrProposals) {
        const updatePrRes = await updatePrPublisher.publish(updatePrProposal, options.signal)
        if (updatePrRes._tag === 'Err') {
          log(`[pulld] system: Warning: update_pr failed (non-fatal): ${updatePrRes.error.message}`)
        }
        else {
          published.push(updatePrRes.value)
          if (updatePrRes.value.type === 'update_pr' && updatePrRes.value.updated)
            log(`[pulld] system: Updated PR #${updatePrRes.value.prNumber} to match repository PR conventions.`)
        }
      }
    }

    // Run gated enable_auto_merge only after main proposals succeed so failed review publishes never auto-merge,
    // and treat GraphQL rejections as non-fatal so the posted review is preserved.
    let autoMergeEnabled = false
    const autoMergePublished: PublishedOutput[] = []
    if (autoMergeProposals.length > 0) {
      if (!governance.autoMergeAllowed) {
        log(`[pulld] system: Dropping enable_auto_merge proposal(s): ${governance.autoMergeDenyReason ?? 'safety gate not satisfied'}.`)
      }
      else {
        const autoMergePublisher = buildPublisher()
        for (const autoMergeProposal of autoMergeProposals) {
          const autoMergeRes = await autoMergePublisher.publish(autoMergeProposal, options.signal)
          if (autoMergeRes._tag === 'Err') {
            log(`[pulld] system: Warning: enable_auto_merge failed (non-fatal): ${autoMergeRes.error.message}`)
          }
          else {
            autoMergePublished.push(autoMergeRes.value)
            if (autoMergeRes.value.type === 'enable_auto_merge' && autoMergeRes.value.enabled)
              autoMergeEnabled = true
          }
        }
      }
    }
    published.push(...autoMergePublished)

    if (autoMergeEnabled) {
      const postReviewProposal = mainProposals.find((item): item is Extract<SafeOutputProposal, { type: 'post_review' }> => item.type === 'post_review')
      if (postReviewProposal) {
        const badgePublisher = buildPublisher({
          ...(governance.riskFlag ? { riskFlag: governance.riskFlag } : {}),
          ...(reviewScoreBreakdown ? { scoreBreakdown: reviewScoreBreakdown } : {}),
          autoMergeEnabled: true,
        })
        const badgeRes = await badgePublisher.publish(postReviewProposal, options.signal)
        if (badgeRes._tag === 'Err')
          log(`[pulld] system: Warning: failed to update overview comment with auto-merge badge: ${badgeRes.error.message}`)
      }
    }
  }

  if (finalStatus === 'succeeded') {
    const postReviewPublished = published.some(item => item.type === 'post_review')
    if (workingCommentId !== undefined && !postReviewPublished)
      await updateWorkingCommentStatus('⚪ **Skipped** · review produced no output')
    const blocked = hasBlockingReviewOutcome(finalProposals, dismissedFingerprints)
    if (trigger === 'pr_review' && !postReviewPublished) {
      await completeCheckRun(
        'neutral',
        'Skipped',
        malformedProposalsSummary ?? 'Review produced no post_review output.',
      )
    }
    else if (blocked) {
      await completeCheckRun('neutral', 'Changes needed', 'Blocking review findings remain.')
    }
    else if (postReviewGovernance?.riskFlag) {
      const riskWord = postReviewGovernance.riskFlag.kind === 'delicate' ? 'Delicate' : 'Review'
      const valueSuffix = postReviewScoreBreakdown?.value !== undefined ? ` · V${postReviewScoreBreakdown.value}` : ''
      const riskSummary = postReviewGovernance.riskFlag.reason
        ? `No blocking review findings found (${postReviewGovernance.riskFlag.label}). ${postReviewGovernance.riskFlag.reason}`
        : `No blocking review findings found (${postReviewGovernance.riskFlag.label}).`
      await completeCheckRun('success', `${riskWord}${valueSuffix}`, riskSummary)
    }
    else {
      const valueSuffix = postReviewScoreBreakdown?.value !== undefined ? ` · V${postReviewScoreBreakdown.value}` : ''
      await completeCheckRun('success', `Ready${valueSuffix}`, 'No blocking review findings found.')
    }
  }
  else {
    await cleanupPreFlightFailure(
      '⚪ **Error** · review job did not complete',
      'Review incomplete',
      terminalMessage ?? `Job finished with status "${finalStatus}".`,
    )
  }

  const result: ActionRunResult = {
    jobId: effectiveJobId,
    status: finalStatus,
    ...(backend ? { backend } : {}),
    ...(model ? { model } : {}),
    ...(terminalMessage ? { message: terminalMessage } : {}),
    ...(terminalUsage ? { usage: terminalUsage } : {}),
    verifyRounds,
    proposals: finalProposals,
    published,
    shouldFail: finalStatus === 'failed',
  }

  await writeSummaryIfConfigured(options.summaryPath, result, agentTrace)
  return ok(result)
}

function parseOutputsList(raw: string | undefined): Result<SafeOutputType[], TaskFailure> {
  if (!raw || raw.trim().length === 0)
    return ok(['comment', 'post_review'])
  const out: SafeOutputType[] = []
  for (const part of raw.split(',')) {
    const item = part.trim()
    if (!item)
      continue
    if (!VALID_SAFE_OUTPUTS.has(item as SafeOutputType))
      return err({ _tag: 'Configuration', message: `Unsupported allowed output: "${item}".` })
    if (!out.includes(item as SafeOutputType))
      out.push(item as SafeOutputType)
  }
  return out.length > 0
    ? ok(out)
    : err({ _tag: 'Configuration', message: 'allowed-outputs must include at least one SafeOutputType.' })
}

function parseToolsList(raw: string | undefined): Result<string[], TaskFailure> {
  if (!raw || raw.trim().length === 0)
    return ok([])
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'none')
    return ok([])
  const out: string[] = []
  for (const part of raw.split(',')) {
    const item = part.trim()
    if (!item)
      continue
    if (!isValidToolName(item))
      return err({ _tag: 'Configuration', message: `Invalid allowed tool name: "${item}".` })
    if (!out.includes(item)) {
      out.push(item)
      if (out.length > MAX_ALLOWED_TOOLS)
        return err({ _tag: 'Configuration', message: `allowed-tools supports at most ${MAX_ALLOWED_TOOLS} tools.` })
    }
  }
  return ok(out)
}

function parseToolFilesList(raw: string | undefined): string[] {
  if (!raw || raw.trim().length === 0)
    return []
  const out: string[] = []
  for (const part of raw.split(/[\n,]/)) {
    const trimmed = part.trim()
    if (trimmed.length > 0 && !out.includes(trimmed))
      out.push(trimmed)
  }
  return out
}

/**
 * Parses `tool-secrets` input (multiline KEY=VALUE lines or a JSON object) into a scoped secret map.
 * Never logs raw secret values in error messages.
 */
export function parseToolSecretsInput(raw: string | undefined): Result<Record<string, string>, TaskFailure> {
  if (!raw || raw.trim().length === 0)
    return ok({})

  const trimmed = raw.trim()
  const out: Record<string, string> = {}

  if (trimmed.startsWith('{')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    }
    catch {
      return err({ _tag: 'Configuration', message: 'tool-secrets JSON input is invalid.' })
    }
    if (!isPlainObject(parsed))
      return err({ _tag: 'Configuration', message: 'tool-secrets JSON input must be a flat object mapping secret names to strings.' })
    for (const [key, value] of Object.entries(parsed)) {
      if (!isValidToolSecretKey(key))
        return err({ _tag: 'Configuration', message: `Invalid tool-secrets key name: "${key}".` })
      if (isReservedPlatformSecretKey(key))
        return err({ _tag: 'Authorization', message: `Secret key "${key}" is reserved and cannot be set via tool-secrets.` })
      if (typeof value !== 'string')
        return err({ _tag: 'Configuration', message: `tool-secrets value for "${key}" must be a string.` })
      if (value.trim().length > 0)
        out[key] = value
    }
    return ok(out)
  }

  const lines = raw.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (line.length === 0 || line.startsWith('#'))
      continue
    const normalizedLine = line.startsWith('export ') ? line.slice('export '.length).trim() : line
    const eqIdx = normalizedLine.indexOf('=')
    if (eqIdx === -1)
      return err({ _tag: 'Configuration', message: `Invalid tool-secrets entry on line ${i + 1}: expected KEY=VALUE.` })
    const key = normalizedLine.slice(0, eqIdx).trim()
    if (!isValidToolSecretKey(key))
      return err({ _tag: 'Configuration', message: `Invalid tool-secrets key name on line ${i + 1}: "${key}".` })
    if (isReservedPlatformSecretKey(key))
      return err({ _tag: 'Authorization', message: `Secret key "${key}" is reserved and cannot be set via tool-secrets.` })
    let val = normalizedLine.slice(eqIdx + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2)
      || (val.startsWith('\'') && val.endsWith('\'') && val.length >= 2)
    ) {
      val = val.slice(1, -1)
    }
    if (val.length > 0)
      out[key] = val
  }

  return ok(out)
}

function inferTriggerFromEvent(eventName: string | undefined): JobTrigger {
  switch (eventName) {
    case 'pull_request':
    case 'pull_request_target':
      return 'pr_review'
    case 'pull_request_review_comment':
      return 'review_comment'
    case 'issue_comment':
      return 'issue_comment'
    case 'issues':
      return 'issue_opened'
    case 'workflow_run':
      return 'ci_failure'
    case 'schedule':
      return 'schedule'
    case 'release':
      return 'post_release'
    default:
      return 'manual'
  }
}

async function readEventPayload(eventPath: string | undefined): Promise<JsonObject | undefined> {
  if (!eventPath)
    return undefined
  const raw = await readFile(eventPath, 'utf8').catch(() => '')
  if (!raw)
    return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch {
    return undefined
  }
  if (!isPlainObject(parsed) || !isJsonValue(parsed))
    return undefined
  return parsed as JsonObject
}

async function resolveTrustedModuleRef(
  workspaceDir: string | undefined,
  baseRef: string | undefined,
  defaultBranch: string | undefined,
): Promise<string | undefined> {
  const trimmedBase = baseRef?.trim()
  if (trimmedBase) {
    if (!workspaceDir)
      return trimmedBase
    const resolved = await resolveGitBaseRefCommit(workspaceDir, trimmedBase)
    return resolved._tag === 'Ok' ? resolved.value : trimmedBase
  }
  const trimmedDefault = defaultBranch?.trim()
  if (!trimmedDefault || !workspaceDir)
    return undefined
  const inGitRepo = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: workspaceDir,
    maxBuffer: 16 * 1024,
  }).then(res => res.stdout.trim() === 'true', () => false)
  if (!inGitRepo)
    return undefined
  const resolved = await resolveGitBaseRefCommit(workspaceDir, trimmedDefault)
  return resolved._tag === 'Ok' ? resolved.value : trimmedDefault
}

function extractEventMetadata(parsed: JsonObject | undefined): {
  prNumber?: number
  issueNumber?: number
  headSha?: string
  baseRef?: string
  defaultBranch?: string
  isFork?: boolean
  prTitle?: string
  prBody?: string
  issueTitle?: string
  issueBody?: string
  commentBody?: string
} {
  if (!parsed)
    return {}

  const pr = isPlainObject(parsed.pull_request) ? parsed.pull_request : null
  const issue = isPlainObject(parsed.issue) ? parsed.issue : null
  const comment = isPlainObject(parsed.comment) ? parsed.comment : null
  const repo = isPlainObject(parsed.repository) ? parsed.repository : null
  const workflowRun = isPlainObject(parsed.workflow_run) ? parsed.workflow_run : null
  const prHead = pr && isPlainObject(pr.head) ? pr.head : null
  const prBase = pr && isPlainObject(pr.base) ? pr.base : null
  const prHeadRepo = prHead && isPlainObject(prHead.repo) ? prHead.repo : null
  const wfHeadRepo = workflowRun && isPlainObject(workflowRun.head_repository) ? workflowRun.head_repository : null

  const prNumber = typeof pr?.number === 'number'
    ? pr.number
    : typeof issue?.number === 'number' && isPlainObject(issue.pull_request)
      ? issue.number
      : undefined
  const issueNumber = typeof issue?.number === 'number' && !isPlainObject(issue.pull_request)
    ? issue.number
    : undefined
  const headSha = typeof prHead?.sha === 'string' ? prHead.sha : undefined
  const baseRef = typeof prBase?.ref === 'string' ? prBase.ref : undefined
  const defaultBranch = typeof repo?.default_branch === 'string' && repo.default_branch.trim().length > 0
    ? repo.default_branch.trim()
    : undefined
  const repoFull = typeof repo?.full_name === 'string' && repo.full_name.trim().length > 0
    ? repo.full_name.trim().toLowerCase()
    : undefined
  const headRepoFull = typeof prHeadRepo?.full_name === 'string' && prHeadRepo.full_name.trim().length > 0
    ? prHeadRepo.full_name.trim().toLowerCase()
    : undefined
  const wfHeadRepoFull = typeof wfHeadRepo?.full_name === 'string' && wfHeadRepo.full_name.trim().length > 0
    ? wfHeadRepo.full_name.trim().toLowerCase()
    : undefined
  const isPrFork = pr !== null && (!repoFull || !headRepoFull || repoFull !== headRepoFull)
  const isWorkflowRunFork = workflowRun !== null && (!repoFull || !wfHeadRepoFull || repoFull !== wfHeadRepoFull)
  const isFork = isPrFork || isWorkflowRunFork
  const prTitle = typeof pr?.title === 'string' ? pr.title : undefined
  const prBody = typeof pr?.body === 'string' ? pr.body.slice(0, 16_000) : undefined
  const issueTitle = typeof issue?.title === 'string' ? issue.title : undefined
  const issueBody = typeof issue?.body === 'string' ? issue.body.slice(0, 16_000) : undefined
  const commentBody = typeof comment?.body === 'string' ? comment.body.slice(0, 16_000) : undefined

  return {
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(issueNumber !== undefined ? { issueNumber } : {}),
    ...(headSha ? { headSha } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(defaultBranch ? { defaultBranch } : {}),
    ...(isFork ? { isFork } : {}),
    ...(prTitle ? { prTitle } : {}),
    ...(prBody ? { prBody } : {}),
    ...(issueTitle ? { issueTitle } : {}),
    ...(issueBody ? { issueBody } : {}),
    ...(commentBody ? { commentBody } : {}),
  }
}

async function buildPullRequestDiffContext(workspaceDir: string, baseRef: string | undefined): Promise<{ diffStat?: string, diff?: string }> {
  if (!baseRef || !/^[\w./-]{1,256}$/.test(baseRef) || baseRef.startsWith('-') || baseRef.includes('..'))
    return {}
  const candidates = baseRef.startsWith('origin/') || baseRef.startsWith('refs/')
    ? [baseRef]
    : [`origin/${baseRef}`, baseRef]
  for (const candidate of candidates) {
    const stat = await execFileAsync('git', ['diff', '--stat', `${candidate}...HEAD`], {
      cwd: workspaceDir,
      encoding: 'utf8',
      maxBuffer: 2 * 1024 * 1024,
    }).then(r => r.stdout, () => null)
    if (stat && stat.trim().length > 0) {
      const diff = await execFileAsync('git', ['diff', '--no-color', `${candidate}...HEAD`, '--', '.', ':!dist/action.mjs'], {
        cwd: workspaceDir,
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
      }).then(r => r.stdout.slice(0, 120_000), () => undefined)
      return {
        diffStat: stat.slice(0, 16_000),
        ...(diff ? { diff } : {}),
      }
    }
  }
  return {}
}

export async function runActionFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<RunActionOptions> = {},
): Promise<Result<ActionRunResult, TaskFailure>> {
  const log = overrides.onLog ?? ((line: string) => {
    process.stdout.write(`${line}\n`)
  })
  const summaryPath = overrides.summaryPath ?? (env.GITHUB_STEP_SUMMARY?.trim() || undefined)
  const relayUrl = overrides.relayUrl?.trim() || env.INPUT_RELAY_URL?.trim() || env.PULLD_RELAY_URL?.trim() || ''
  if (!relayUrl) {
    const neutral: ActionRunResult = {
      jobId: 'unconfigured',
      status: 'neutral',
      neutralReason: 'relay_unconfigured',
      message: 'Pulld relay URL is not configured (set relay-url input or PULLD_RELAY_URL). Exiting neutrally.',
      verifyRounds: [],
      proposals: [],
      published: [],
      shouldFail: false,
    }
    log(`[pulld] system: ${neutral.message}`)
    await writeSummaryIfConfigured(summaryPath, neutral)
    return ok(neutral)
  }

  const repository = overrides.repository ?? env.INPUT_REPOSITORY ?? env.GITHUB_REPOSITORY ?? ''
  if (!repository.trim())
    return err({ _tag: 'Configuration', message: 'GITHUB_REPOSITORY is required.' })

  const eventPayload = overrides.eventPayload ?? await readEventPayload(env.GITHUB_EVENT_PATH)
  const eventMeta = extractEventMetadata(eventPayload)
  const eventName = overrides.eventName ?? (env.GITHUB_EVENT_NAME?.trim() || undefined)
  const headSha = overrides.headSha ?? (env.INPUT_HEAD_SHA?.trim() || env.PULLD_HEAD_SHA?.trim() || eventMeta.headSha || env.GITHUB_SHA?.trim() || '')
  if (!headSha.trim())
    return err({ _tag: 'Configuration', message: 'GITHUB_SHA is required.' })

  const baseRef = overrides.baseRef ?? (env.INPUT_BASE_REF?.trim() || env.PULLD_BASE_REF?.trim() || env.GITHUB_BASE_REF?.trim() || eventMeta.baseRef)
  const workspaceDir = overrides.workspaceDir ?? env.GITHUB_WORKSPACE ?? process.cwd()
  const trustedPromptRef = await resolveTrustedModuleRef(workspaceDir, baseRef, eventMeta.defaultBranch)

  let prompt = overrides.prompt ?? env.INPUT_PROMPT ?? ''
  const promptFile = overrides.promptFile ?? (env.INPUT_PROMPT_FILE?.trim() || undefined)
  if (!prompt.trim() && promptFile) {
    const pinnedPrompt = await readRepoFilePinnedToBaseRef(workspaceDir, promptFile, trustedPromptRef, {
      label: 'prompt-file',
    })
    if (pinnedPrompt._tag === 'Err')
      return pinnedPrompt
    prompt = pinnedPrompt.value.content
  }
  const automationScript = overrides.automationScript ?? (env.INPUT_AUTOMATION_SCRIPT?.trim() || undefined)
  const routine = overrides.routine ?? (env.INPUT_ROUTINE?.trim() || undefined)
  const normalizedEventName = eventName?.toLowerCase()
  if (!prompt.trim() && !automationScript && !routine && (!normalizedEventName || !ZERO_TOUCH_EVENTS.has(normalizedEventName)))
    return err({ _tag: 'Configuration', message: 'prompt or prompt-file is required.' })

  const explicitAgentInput = env.INPUT_AGENT?.trim()
  const rawAgent = overrides.agent ?? (explicitAgentInput || undefined)
  if (rawAgent !== undefined && !VALID_BACKENDS.has(rawAgent as AgentBackend))
    return err({ _tag: 'Configuration', message: `Unsupported agent backend: "${rawAgent}".` })

  const rawTrustTier = overrides.trustTier ?? (env.INPUT_TRUST_TIER?.trim() || (eventMeta.isFork ? 'untrusted' : 'trusted'))
  if (!VALID_TRUST_TIERS.has(rawTrustTier as TrustTier))
    return err({ _tag: 'Configuration', message: `trust-tier must be trusted or untrusted, got "${rawTrustTier}".` })
  // Fork PRs are always clamped to untrusted regardless of workflow input.
  const trustTier: TrustTier = eventMeta.isFork ? 'untrusted' : (rawTrustTier as TrustTier)

  let explicitAllowedOutputs: SafeOutputType[] | undefined
  if (overrides.allowedOutputs) {
    explicitAllowedOutputs = [...overrides.allowedOutputs]
  }
  else if (env.INPUT_ALLOWED_OUTPUTS?.trim()) {
    const parsedOutputs = parseOutputsList(env.INPUT_ALLOWED_OUTPUTS)
    if (parsedOutputs._tag === 'Err')
      return parsedOutputs
    explicitAllowedOutputs = parsedOutputs.value
  }

  let explicitAllowedTools: string[] | undefined
  if (overrides.allowedTools) {
    explicitAllowedTools = clampAllowedToolsForTrustTier(overrides.allowedTools, trustTier)
  }
  else if (env.INPUT_ALLOWED_TOOLS?.trim()) {
    const parsedTools = parseToolsList(env.INPUT_ALLOWED_TOOLS)
    if (parsedTools._tag === 'Err')
      return parsedTools
    explicitAllowedTools = clampAllowedToolsForTrustTier(parsedTools.value, trustTier)
  }

  const explicitToolFiles = overrides.toolFiles
    ? [...overrides.toolFiles]
    : parseToolFilesList(env.INPUT_TOOLS)

  let parsedToolSecrets: Readonly<Record<string, string>> | undefined = overrides.toolSecrets
  if (parsedToolSecrets === undefined && env.INPUT_TOOL_SECRETS?.trim()) {
    const parsed = parseToolSecretsInput(env.INPUT_TOOL_SECRETS)
    if (parsed._tag === 'Err')
      return parsed
    if (Object.keys(parsed.value).length > 0)
      parsedToolSecrets = parsed.value
  }

  const parseOptionalInt = (raw: string | undefined): number | undefined => {
    if (!raw || raw.trim().length === 0)
      return undefined
    const n = Number(raw)
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined
  }

  let identity = overrides.identity
  let appAuth = overrides.appAuth
  const appId = parseOptionalInt(env.INPUT_APP_ID)
  const appPrivateKey = env.INPUT_APP_PRIVATE_KEY?.trim()
  if (!identity && (env.INPUT_BOT_NAME || env.INPUT_BOT_EMAIL || env.INPUT_DISCLOSURE || appId)) {
    identity = {
      ...(env.INPUT_BOT_NAME?.trim() ? { actorLogin: env.INPUT_BOT_NAME.trim(), gitName: env.INPUT_BOT_NAME.trim() } : {}),
      ...(env.INPUT_BOT_EMAIL?.trim() ? { gitEmail: env.INPUT_BOT_EMAIL.trim() } : {}),
      ...(env.INPUT_DISCLOSURE?.trim() ? { disclosure: env.INPUT_DISCLOSURE.trim() } : {}),
      ...(appId ? { appId } : {}),
      ...(appPrivateKey ? { privateKey: appPrivateKey } : {}),
    }
  }
  const githubApiUrl = overrides.githubApiUrl ?? (env.GITHUB_API_URL?.trim() || undefined)
  const githubServerUrl = overrides.githubServerUrl ?? (env.GITHUB_SERVER_URL?.trim() || undefined)
  if (!appAuth && appId && appPrivateKey) {
    appAuth = createGitHubAppAuth({
      appId,
      privateKey: appPrivateKey,
      ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
      ...(githubApiUrl ? { apiUrl: githubApiUrl } : {}),
    })
  }

  const skipSnapshot = overrides.skipSnapshot ?? (env.INPUT_SKIP_SNAPSHOT === 'true')
  const verifyCommand = overrides.verifyCommand ?? (env.INPUT_VERIFY?.trim() || undefined)
  const maxVerifyRounds = overrides.maxVerifyRounds ?? parseOptionalInt(env.INPUT_MAX_VERIFY_ROUNDS) ?? 2
  const waitForDaemonSec = overrides.waitForDaemonSec ?? parseOptionalInt(env.INPUT_WAIT_FOR_DAEMON_SEC ?? env.INPUT_WAIT_FOR_DAEMON) ?? 30
  const queueWaitSec = overrides.queueWaitSec ?? parseOptionalInt(env.INPUT_QUEUE_WAIT_SEC)
  const timeoutSec = overrides.timeoutSec ?? parseOptionalInt(env.INPUT_TIMEOUT_SEC) ?? 900
  const dryRun = overrides.dryRun ?? (env.INPUT_DRY_RUN === 'true')
  const inlineFollowUps = overrides.inlineFollowUps ?? (env.INPUT_INLINE_FOLLOW_UPS === 'true' ? true : undefined)
  const allowPushToPrBranch = overrides.allowPushToPrBranch ?? (env.INPUT_ALLOW_PUSH_TO_PR_BRANCH === 'true' ? true : undefined)
  const postWorkingComment = overrides.postWorkingComment ?? (env.INPUT_POST_WORKING_COMMENT !== 'false')
  const model = overrides.model ?? (env.INPUT_MODEL?.trim() || undefined)
  const oidcAudience = overrides.oidcAudience ?? (env.INPUT_OIDC_AUDIENCE?.trim() || undefined)
  const relayToken = overrides.relayToken ?? (env.PULLD_CLIENT_TOKEN?.trim() || undefined)
  const githubToken = overrides.githubToken ?? (env.INPUT_GITHUB_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || undefined)
  const prNumber = overrides.prNumber ?? eventMeta.prNumber
  const issueNumber = overrides.issueNumber ?? eventMeta.issueNumber
  const serverUrl = env.GITHUB_SERVER_URL?.trim().replace(/\/+$/, '')
  const runId = env.GITHUB_RUN_ID?.trim()
  const runUrl = overrides.runUrl ?? (serverUrl && repository.trim() && runId ? `${serverUrl}/${repository.trim()}/actions/runs/${runId}` : undefined)
  const aiPolicyUrl = overrides.aiPolicyUrl ?? (env.INPUT_AI_POLICY_URL?.trim() || env.PULLD_AI_POLICY_URL?.trim() || undefined)

  let priority = overrides.priority
  const rawPriority = env.INPUT_PRIORITY?.trim()
  if (priority === undefined && rawPriority) {
    if (!/^[+-]?\d+$/.test(rawPriority))
      return err({ _tag: 'Configuration', message: 'priority must be an integer between -1000 and 1000.' })
    const parsedPriority = Number(rawPriority)
    if (!Number.isSafeInteger(parsedPriority) || parsedPriority < -1000 || parsedPriority > 1000)
      return err({ _tag: 'Configuration', message: 'priority must be an integer between -1000 and 1000.' })
    priority = parsedPriority === 0 ? 0 : parsedPriority
  }

  const rawStateKey = overrides.stateKey !== undefined ? overrides.stateKey : env.INPUT_STATE_KEY
  const normalizedStateKey = rawStateKey ? normalizeStateKey(rawStateKey) : ''
  const stateKey = normalizedStateKey && normalizedStateKey !== 'none' ? normalizedStateKey : undefined
  if (stateKey !== undefined && !isValidStateKey(stateKey))
    return err({ _tag: 'Configuration', message: `Invalid state-key: "${rawStateKey ?? ''}".` })

  let metadata = overrides.metadata
  const rawMetadataJson = env.INPUT_METADATA_JSON?.trim()
  if (metadata === undefined && rawMetadataJson) {
    let parsedMetadata: unknown
    try {
      parsedMetadata = JSON.parse(rawMetadataJson)
    }
    catch {
      return err({ _tag: 'Configuration', message: 'metadata-json must be valid JSON.' })
    }
    if (!isPlainObject(parsedMetadata) || !isJsonValue(parsedMetadata))
      return err({ _tag: 'Configuration', message: 'metadata-json must be a JSON object.' })
    metadata = parsedMetadata as JsonObject
  }

  let explicitTrigger: JobTrigger | undefined
  if (overrides.trigger !== undefined) {
    explicitTrigger = overrides.trigger
  }
  else {
    const rawTrigger = env.INPUT_TRIGGER?.trim()
    if (rawTrigger) {
      if (!VALID_TRIGGERS.has(rawTrigger as JobTrigger))
        return err({ _tag: 'Configuration', message: `Unsupported trigger: "${rawTrigger}".` })
      explicitTrigger = rawTrigger as JobTrigger
    }
  }

  let fileContextJson: JsonObject | undefined
  const rawContextFile = env.INPUT_CONTEXT_FILE?.trim()
  if (rawContextFile) {
    const fileRes = await readFile(resolve(workspaceDir, rawContextFile), 'utf8').then(ok, () => err<TaskFailure>({
      _tag: 'Configuration',
      message: `Cannot read context-file: ${rawContextFile}.`,
    }))
    if (fileRes._tag === 'Err')
      return fileRes
    let parsedContext: unknown
    try {
      parsedContext = JSON.parse(fileRes.value)
    }
    catch {
      return err({ _tag: 'Configuration', message: 'context-file must contain valid JSON.' })
    }
    if (!isPlainObject(parsedContext) || !isJsonValue(parsedContext))
      return err({ _tag: 'Configuration', message: 'context-file must contain a JSON object.' })
    fileContextJson = parsedContext as JsonObject
  }

  const smokeOutput = env.INPUT_SMOKE_OUTPUT?.trim()

  const prDiffContext = !skipSnapshot && prNumber !== undefined
    ? await buildPullRequestDiffContext(workspaceDir, baseRef)
    : {}
  const eventContextJson: JsonObject = {
    ...(eventName ? { eventName } : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(issueNumber !== undefined ? { issueNumber } : {}),
    ...(eventMeta.prTitle ? { prTitle: eventMeta.prTitle } : {}),
    ...(eventMeta.prBody ? { prBody: eventMeta.prBody } : {}),
    ...(eventMeta.issueTitle ? { issueTitle: eventMeta.issueTitle } : {}),
    ...(eventMeta.issueBody ? { issueBody: eventMeta.issueBody } : {}),
    ...(eventMeta.commentBody ? { commentBody: eventMeta.commentBody } : {}),
    ...(prDiffContext.diffStat ? { diffStat: prDiffContext.diffStat } : {}),
    ...(prDiffContext.diff ? { diff: prDiffContext.diff } : {}),
    ...(fileContextJson ?? {}),
    ...(smokeOutput ? { smokeOutput: smokeOutput.slice(0, MAX_VERIFY_OUTPUT_CHARS) } : {}),
  }
  const mergedContextJson = overrides.contextJson
    ?? (Object.keys(eventContextJson).length > 0 ? eventContextJson : undefined)

  return runAction({
    ...overrides,
    relayUrl,
    repository,
    headSha,
    prompt,
    ...(explicitTrigger !== undefined ? { trigger: explicitTrigger } : {}),
    trustTier,
    ...(rawAgent !== undefined ? { agent: rawAgent as AgentBackend } : {}),
    ...(explicitAllowedOutputs !== undefined ? { allowedOutputs: explicitAllowedOutputs } : {}),
    ...(explicitAllowedTools !== undefined ? { allowedTools: explicitAllowedTools } : {}),
    ...(explicitToolFiles.length > 0 ? { toolFiles: explicitToolFiles } : {}),
    ...(parsedToolSecrets !== undefined ? { toolSecrets: parsedToolSecrets } : {}),
    workspaceDir,
    skipSnapshot,
    maxVerifyRounds,
    waitForDaemonSec,
    ...(queueWaitSec !== undefined ? { queueWaitSec } : {}),
    timeoutSec,
    dryRun,
    postWorkingComment,
    ...(inlineFollowUps !== undefined ? { inlineFollowUps } : {}),
    ...(allowPushToPrBranch !== undefined ? { allowPushToPrBranch } : {}),
    ...(eventName ? { eventName } : {}),
    ...(eventPayload ? { eventPayload } : {}),
    ...(runUrl ? { runUrl } : {}),
    ...(aiPolicyUrl ? { aiPolicyUrl } : {}),
    ...(automationScript ? { automationScript } : {}),
    ...(routine ? { routine } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(model ? { model } : {}),
    ...(verifyCommand ? { verifyCommand } : {}),
    ...(oidcAudience ? { oidcAudience } : {}),
    ...(relayToken ? { relayToken } : {}),
    ...(env.ACTIONS_ID_TOKEN_REQUEST_URL ? { oidcRequestUrl: env.ACTIONS_ID_TOKEN_REQUEST_URL } : {}),
    ...(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ? { oidcRequestToken: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN } : {}),
    ...(githubToken ? { githubToken } : {}),
    ...(appPrivateKey ? { appPrivateKey } : {}),
    ...(githubApiUrl ? { githubApiUrl } : {}),
    ...(githubServerUrl ? { githubServerUrl } : {}),
    ...(appAuth ? { appAuth } : {}),
    ...(identity ? { identity } : {}),
    ...(summaryPath ? { summaryPath } : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(issueNumber !== undefined ? { issueNumber } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(stateKey !== undefined ? { stateKey } : {}),
    ...(mergedContextJson ? { contextJson: mergedContextJson } : {}),
    ...(metadata ? { metadata } : {}),
  })
}
