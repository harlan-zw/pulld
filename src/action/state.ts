import type { GitHubAppAuth } from '../github-auth.ts'
import type { GitHubRestHelper } from '../github.ts'
import type { EaseTier, PullRequestFile } from '../presets/merge-risk.ts'
import type { PublisherIdentity } from '../profile.ts'
import type { TrustedStateAuthorOptions } from '../publisher.ts'
import type { PolicyFileReader } from '../repo-policy.ts'
import type { ReviewDiff } from '../review-diff.ts'
import type { JsonObject, Result, TaskFailure } from '../types.ts'
import type { GovernanceCiStatus, HeadCheckRunInput, HeadCiAssessment, HeadCommitStatusInput, RequiredCheckSpec, RequiredContextsRead } from './router.ts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { githubId, githubObject, parseRepositoryName } from '../github-auth.ts'
import {
  createGitHubRestHelper,
  everyGitHubPullRequestFileHasTextPatch,
  hasAmbiguousZeroLinePullRequestFile,
  hasGitHubPullRequestBinaryFile,
  mapGitHubPullRequestFiles,
  parseGitHubLinkHeader,
  toSameOriginApiPath,
} from '../github.ts'
import { extractRelatedRefs } from '../markdown-neutralize.ts'
import { isKnownInsideAuthor } from '../outside-authors.ts'
import { isValidStateKey, normalizeStateKey } from '../protocol.ts'
import {
  extractPatchPaths,
  formatStateMarker,
  isTrustedBotAuthor,
  isTrustedMaintainerAuthor,
  isTrustedStateAuthor,
  MAX_STATE_ISSUE_PAGES,
} from '../publisher.ts'
import { isReviewAuthor } from '../publisher/types.ts'
import { MAX_PULLD_CONFIG_FILE_BYTES } from '../repo-policy.ts'
import { fitReviewDiff, isGeneratedPath, readingOrder, splitDiffFiles } from '../review-diff.ts'
import {
  extractDismissedFingerprints,
  extractFindingFingerprints,
  extractStatusHeadline,
  formatOverviewMarker,
  formatTriageMarker,
} from '../review-format.ts'
import { redactSecrets, truncateOutput } from '../scrubber.ts'
import { err, ok } from '../types.ts'
import { computeHeadCiAssessment } from './router.ts'

const execFileAsync = promisify(execFile)

const MAX_STATE_ISSUE_BODY_CHARS = 12_000
const MAX_STATE_COMMENT_BODY_CHARS = 2_000
const MAX_STATE_COMMENTS = 20
const MAX_PR_FILES_PAGES = 5
const GIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i
const INLINE_FINDING_SUMMARY_REGEX = /^[🟠⚪]\s+\*\*([^*]+)\*\*/u
const TRIAGE_EASE_REGEX = /\bease\s+([0-5])\/5\b/i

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

export interface PriorFindingEntry {
  fingerprint: string
  path?: string
  line?: number
  summary?: string
}

export type IncrementalReviewDiffResult
  = | { _tag: 'Diff', diff: string, truncated: boolean }
    | { _tag: 'NoReviewableChanges' }
    | { _tag: 'Unavailable' }

export function toStateIssueJson(stateIssue: StateIssueContext): JsonObject {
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

export async function loadStateIssue(options: LoadStateIssueOptions): Promise<Result<StateIssueContext | null, TaskFailure>> {
  const parsedRepo = parseRepositoryName(options.repository)
  if (parsedRepo._tag === 'Err')
    return parsedRepo
  const stateKey = normalizeStateKey(options.stateKey)
  if (!isValidStateKey(stateKey))
    return err({ _tag: 'Configuration', message: `Invalid stateKey: "${options.stateKey}".` })

  if (!options.appAuth && !options.token?.trim())
    return ok(null)

  const github = createGitHubRestHelper({
    repository: options.repository,
    ...(options.token ? { token: options.token } : {}),
    ...(options.appAuth ? { appAuth: options.appAuth } : {}),
    ...(options.githubApiUrl ? { apiUrl: options.githubApiUrl } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  })

  const repoPath = `/repos/${encodeURIComponent(parsedRepo.value.owner)}/${encodeURIComponent(parsedRepo.value.name)}`
  const trustAppId = options.appAuth?.appId ?? options.identity?.appId ?? options.appId
  const trustOptions: TrustedStateAuthorOptions = {
    ...(options.identity?.actorLogin ? { actorLogin: options.identity.actorLogin } : {}),
    ...(trustAppId !== undefined ? { appId: trustAppId } : {}),
  }

  const stateMarker = formatStateMarker(stateKey)
  let existing: Record<string, unknown> | undefined
  const listedRes = await github.paginate(
    'comment',
    `${repoPath}/issues?state=open&per_page=100`,
    {
      maxPages: MAX_STATE_ISSUE_PAGES,
      onPage: (items) => {
        existing = items
          .map(githubObject)
          .find(item =>
            item !== null
            && !('pull_request' in item)
            && githubId(item.number)
            && typeof item.body === 'string'
            && item.body.includes(stateMarker)
            && isTrustedStateAuthor(item, trustOptions),
          ) ?? undefined
        return existing === undefined
      },
    },
  )
  if (listedRes._tag === 'Err')
    return listedRes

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

  const commentsPage1 = await github.request('comment', `${repoPath}/issues/${existing.number}/comments?per_page=100`)
  if (commentsPage1._tag === 'Err')
    return commentsPage1

  let comments: StateIssueComment[]
  const commentLinks = parseGitHubLinkHeader(commentsPage1.value.linkHeader)
  const lastLinkPath = commentLinks.last ? toSameOriginApiPath(commentLinks.last, github.apiBase) : null
  const lastPageNumber = commentLinks.last
    ? (() => {
        try {
          return Number(new URL(commentLinks.last, github.apiBase).searchParams.get('page'))
        }
        catch {
          return Number.NaN
        }
      })()
    : Number.NaN

  if (lastLinkPath && Number.isSafeInteger(lastPageNumber) && lastPageNumber > 1) {
    const lastPageRes = await github.request('comment', lastLinkPath)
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
      const prevPageRes = await github.request('comment', `${repoPath}/issues/${existing.number}/comments?per_page=100&page=${lastPageNumber - 1}`)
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

export function formatStatePromptInstructions(stateKey: string, stateIssue: StateIssueContext | null, canUpsert: boolean): string {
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

export function buildIncrementalExcludePathspecs(ignorePaths?: readonly string[]): string[] {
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

export const MAX_CAPTURED_PR_DIFF_CHARS = 200_000

export async function isWorkspaceCheckedOutAtSha(
  workspaceDir: string,
  headSha: string | undefined,
): Promise<boolean> {
  if (!headSha || !GIT_SHA_PATTERN.test(headSha.trim()))
    return false
  const checkedOut = await execFileAsync('git', ['rev-parse', 'HEAD'], {
    cwd: workspaceDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024,
  }).then(r => r.stdout.trim(), () => null)
  return checkedOut !== null && checkedOut.toLowerCase() === headSha.trim().toLowerCase()
}

export type CapturedPullRequestDiff = ReviewDiff

export async function capturePullRequestDiffText(
  workspaceDir: string,
  baseRef: string | undefined,
  options?: { baseSha?: string, headSha?: string, ignorePaths?: readonly string[] },
): Promise<CapturedPullRequestDiff | undefined> {
  const verifiedBaseSha = options?.baseSha && GIT_SHA_PATTERN.test(options.baseSha.trim())
    ? options.baseSha.trim()
    : undefined
  const verifiedHeadSha = options?.headSha && GIT_SHA_PATTERN.test(options.headSha.trim())
    ? options.headSha.trim()
    : undefined

  const ranges: string[] = []
  if (verifiedBaseSha && verifiedHeadSha) {
    // Strictly pin both verified commits; never fall back to mutable HEAD.
    ranges.push(`${verifiedBaseSha}...${verifiedHeadSha}`)
  }
  else if (verifiedHeadSha) {
    // Verified headSha without baseSha: only diff baseRef against the pinned headSha.
    if (baseRef && /^[\w./-]{1,256}$/.test(baseRef) && !baseRef.startsWith('-') && !baseRef.includes('..')) {
      const candidates = baseRef.startsWith('origin/') || baseRef.startsWith('refs/')
        ? [baseRef]
        : [`origin/${baseRef}`, baseRef]
      for (const candidate of candidates)
        ranges.push(`${candidate}...${verifiedHeadSha}`)
    }
  }
  else {
    if (verifiedBaseSha)
      ranges.push(`${verifiedBaseSha}...HEAD`)
    if (baseRef && /^[\w./-]{1,256}$/.test(baseRef) && !baseRef.startsWith('-') && !baseRef.includes('..')) {
      const candidates = baseRef.startsWith('origin/') || baseRef.startsWith('refs/')
        ? [baseRef]
        : [`origin/${baseRef}`, baseRef]
      for (const candidate of candidates)
        ranges.push(`${candidate}...HEAD`)
    }
  }

  return readPullRequestDiff(workspaceDir, ranges, 'review', options?.ignorePaths)
}

/** Reads `linguist-generated` marks at the base, because a pull request must not decide what its reviewer reads last. */
async function readGeneratedMarks(workspaceDir: string, baseRef: string, paths: string[]): Promise<Set<string>> {
  const read = execFileAsync('git', ['check-attr', '--source', baseRef, '--stdin', '-z', 'linguist-generated'], {
    cwd: workspaceDir,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  })
  read.child.stdin?.on('error', () => {
    // An older Git can exit before it reads the paths. The result below decides.
  })
  read.child.stdin?.end(paths.join('\0'))
  // The marks change only the order of files, so a failed read is safe.
  const fields = await read.then(result => result.stdout.split('\0'), () => [])
  const marked = new Set<string>()
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (fields[i + 2] === 'set' || fields[i + 2] === 'true')
      marked.add(fields[i]!)
  }
  return marked
}

async function readPullRequestDiff(workspaceDir: string, ranges: string[], purpose: 'review' | 'preview', ignorePaths?: readonly string[]): Promise<CapturedPullRequestDiff | undefined> {
  for (const range of ranges) {
    const diffOutcome = await execFileAsync('git', ['diff', '--no-color', range, '--', '.', ':!dist/action.mjs'], {
      cwd: workspaceDir,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }).then(
      r => ({ stdout: r.stdout, maxBufferExceeded: false }),
      (error: unknown) => {
        const errObj = error as { code?: unknown, stdout?: unknown } | null
        if (purpose === 'review' && errObj?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          return {
            stdout: typeof errObj.stdout === 'string' ? errObj.stdout : '',
            maxBufferExceeded: true,
          }
        }
        return null
      },
    )
    if (diffOutcome !== null) {
      if (!diffOutcome.maxBufferExceeded && diffOutcome.stdout.length === 0)
        return undefined
      if (diffOutcome.stdout.length <= MAX_CAPTURED_PR_DIFF_CHARS)
        return { diff: diffOutcome.stdout, truncated: false, omittedFiles: [] }
      const names = await execFileAsync('git', ['diff', '--name-only', '-z', range, '--', '.', ':!dist/action.mjs'], {
        cwd: workspaceDir,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      }).then(r => r.stdout.split('\0').filter(Boolean), () => [])
      const marked = await readGeneratedMarks(workspaceDir, range.slice(0, range.indexOf('...')), names)
      const isGenerated = (path: string): boolean => marked.has(path) || isGeneratedPath(path, ignorePaths)
      // When Git printed too much, its last file is cut and later files are missing.
      const lastFile = diffOutcome.stdout.lastIndexOf('\ndiff --git ')
      const whole = diffOutcome.maxBufferExceeded && lastFile >= 0 ? diffOutcome.stdout.slice(0, lastFile + 1) : diffOutcome.stdout
      const fitted = fitReviewDiff(whole, MAX_CAPTURED_PR_DIFF_CHARS, isGenerated)
      const omitted = new Set(fitted.omittedFiles)
      const shown = new Set(splitDiffFiles(fitted.diff).flatMap(file => file.path === undefined || omitted.has(file.path) ? [] : file.path))
      return { diff: fitted.diff, truncated: true, omittedFiles: readingOrder([...omitted, ...names.filter(name => !shown.has(name))], isGenerated) }
    }
  }
  return undefined
}

export async function fetchPullRequestDiffFromGitHub(options: {
  repoPath: string
  prNumber?: number
  baseSha?: string
  headSha?: string
  ignorePaths?: readonly string[]
  github: GitHubRestHelper
  apiUrl?: string
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}): Promise<CapturedPullRequestDiff | undefined> {
  const tokenRes = await options.github.resolveToken('read', {
    ...(options.signal ? { signal: options.signal } : {}),
  })
  if (tokenRes._tag === 'Err')
    return undefined

  const verifiedBaseSha = options.baseSha && GIT_SHA_PATTERN.test(options.baseSha.trim())
    ? options.baseSha.trim()
    : undefined
  const verifiedHeadSha = options.headSha && GIT_SHA_PATTERN.test(options.headSha.trim())
    ? options.headSha.trim()
    : undefined
  const path = verifiedBaseSha && verifiedHeadSha
    ? `${options.repoPath}/compare/${verifiedBaseSha}...${verifiedHeadSha}`
    : (!verifiedHeadSha && options.prNumber !== undefined)
        ? `${options.repoPath}/pulls/${options.prNumber}`
        : null
  if (!path)
    return undefined

  const apiBase = (options.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const fetchImpl = options.fetch ?? globalThis.fetch
  const timeoutSignal = AbortSignal.timeout(15_000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal

  const response = await Promise.resolve().then(() => fetchImpl(`${apiBase}${path}`, {
    method: 'GET',
    headers: {
      'accept': 'application/vnd.github.v3.diff',
      'user-agent': 'pulld',
      'x-github-api-version': '2022-11-28',
      ...(tokenRes.value ? { authorization: `Bearer ${tokenRes.value}` } : {}),
    },
    signal,
    redirect: 'error',
  })).catch(() => null)
  if (!response || !response.ok)
    return undefined

  const text = await response.text().catch(() => '')
  if (text.trim().length === 0)
    return undefined
  return fitReviewDiff(text, MAX_CAPTURED_PR_DIFF_CHARS, path => isGeneratedPath(path, options.ignorePaths))
}

export async function computeIncrementalReviewDiff(
  workspaceDir: string,
  sinceHeadSha: string,
  options?: { headSha?: string, ignorePaths?: readonly string[] },
): Promise<IncrementalReviewDiffResult> {
  if (!GIT_SHA_PATTERN.test(sinceHeadSha))
    return { _tag: 'Unavailable' }
  const targetRef = options?.headSha !== undefined ? options.headSha.trim() : 'HEAD'
  if (options?.headSha !== undefined && !GIT_SHA_PATTERN.test(targetRef))
    return { _tag: 'Unavailable' }
  const isAncestor = await execFileAsync('git', ['merge-base', '--is-ancestor', sinceHeadSha, targetRef], {
    cwd: workspaceDir,
    maxBuffer: 64 * 1024,
  }).then(() => true, () => false)
  if (!isAncestor)
    return { _tag: 'Unavailable' }
  const excludeSpecs = buildIncrementalExcludePathspecs(options?.ignorePaths)
  return execFileAsync('git', ['diff', '--no-color', `${sinceHeadSha}..${targetRef}`, '--', '.', ...excludeSpecs], {
    cwd: workspaceDir,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  }).then(
    (r): IncrementalReviewDiffResult => r.stdout.trim().length > 0
      ? { _tag: 'Diff', diff: r.stdout.slice(0, 80_000), truncated: r.stdout.length > 80_000 }
      : { _tag: 'NoReviewableChanges' },
    (): IncrementalReviewDiffResult => ({ _tag: 'Unavailable' }),
  )
}

export interface PullRequestDiffContext {
  diffStat?: string
  diff?: string
  pinned?: { baseSha: string, headSha: string, patch: CapturedPullRequestDiff }
}

export async function buildPullRequestDiffContext(
  workspaceDir: string,
  baseRef: string | undefined,
  options?: { baseSha?: string, headSha?: string },
): Promise<PullRequestDiffContext> {
  const verifiedBaseSha = options?.baseSha && GIT_SHA_PATTERN.test(options.baseSha.trim())
    ? options.baseSha.trim()
    : undefined
  const verifiedHeadSha = options?.headSha && GIT_SHA_PATTERN.test(options.headSha.trim())
    ? options.headSha.trim()
    : undefined

  const ranges: string[] = []
  if (verifiedBaseSha && verifiedHeadSha) {
    ranges.push(`${verifiedBaseSha}...${verifiedHeadSha}`)
  }
  else if (verifiedHeadSha) {
    if (baseRef && /^[\w./-]{1,256}$/.test(baseRef) && !baseRef.startsWith('-') && !baseRef.includes('..')) {
      const candidates = baseRef.startsWith('origin/') || baseRef.startsWith('refs/')
        ? [baseRef]
        : [`origin/${baseRef}`, baseRef]
      for (const candidate of candidates)
        ranges.push(`${candidate}...${verifiedHeadSha}`)
    }
  }
  else if (baseRef && /^[\w./-]{1,256}$/.test(baseRef) && !baseRef.startsWith('-') && !baseRef.includes('..')) {
    const candidates = baseRef.startsWith('origin/') || baseRef.startsWith('refs/')
      ? [baseRef]
      : [`origin/${baseRef}`, baseRef]
    for (const candidate of candidates)
      ranges.push(`${candidate}...HEAD`)
  }

  for (const range of ranges) {
    const stat = await execFileAsync('git', ['diff', '--stat', range], {
      cwd: workspaceDir,
      encoding: 'utf8',
      maxBuffer: 2 * 1024 * 1024,
    }).then(r => r.stdout, () => null)
    if (stat && stat.trim().length > 0) {
      const patch = await readPullRequestDiff(workspaceDir, [range], 'preview')
      const diff = patch?.diff.slice(0, 120_000)
      return {
        diffStat: stat.slice(0, 16_000),
        ...(diff ? { diff } : {}),
        ...(verifiedBaseSha?.length === 40 && verifiedHeadSha?.length === 40 && patch && !patch.truncated
          ? { pinned: { baseSha: verifiedBaseSha, headSha: verifiedHeadSha, patch } }
          : {}),
      }
    }
  }
  return {}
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

export function gitHubPolicyReader(github: GitHubRestHelper, repoPath: string, commitSha: string): PolicyFileReader {
  return async (relativePath) => {
    const normalized = relativePath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '')
    if (!normalized)
      return err({ _tag: 'Configuration', message: `Invalid repository policy path: ${relativePath}.` })
    const encodedPath = normalized.split('/').map(encodeURIComponent).join('/')
    const res = await github.request('read', `${repoPath}/contents/${encodedPath}?ref=${encodeURIComponent(commitSha)}`)
    if (res._tag === 'Err') {
      if (res.error.status === 404)
        return ok(null)
      return err(res.error)
    }
    const obj = githubObject(res.value.data)
    if (!obj || Array.isArray(res.value.data) || obj.type !== 'file')
      return err({ _tag: 'Configuration', message: `${normalized} at ${commitSha.slice(0, 7)} must be a regular file.` })
    if (typeof obj.size !== 'number' || !Number.isFinite(obj.size) || obj.size < 0 || obj.size > MAX_PULLD_CONFIG_FILE_BYTES)
      return err({ _tag: 'Configuration', message: `${normalized} exceeds the ${MAX_PULLD_CONFIG_FILE_BYTES} byte limit.` })
    if (obj.size === 0)
      return ok('')
    if (obj.encoding !== 'base64' || typeof obj.content !== 'string')
      return err({ _tag: 'Configuration', message: `${normalized} at ${commitSha.slice(0, 7)} returned unsupported content encoding.` })
    const decoded = Buffer.from(obj.content.replaceAll(/\s+/g, ''), 'base64')
    if (decoded.byteLength > MAX_PULLD_CONFIG_FILE_BYTES)
      return err({ _tag: 'Configuration', message: `${normalized} exceeds the ${MAX_PULLD_CONFIG_FILE_BYTES} byte limit.` })
    return ok(decoded.toString('utf8'))
  }
}

export async function inspectBotPrComments(
  repoPath: string,
  prNumber: number,
  trustOptions: TrustedStateAuthorOptions,
  github: GitHubRestHelper,
): Promise<Result<{ overview: { id: number, body: string } | null, dismissedFingerprints: Set<string>, truncated: boolean }, TaskFailure>> {
  const overviewMarker = formatOverviewMarker(prNumber)
  let overview: { id: number, body: string } | null = null
  const botCommentBodies: string[] = []
  const listedRes = await github.paginate(
    'comment',
    `${repoPath}/issues/${prNumber}/comments?per_page=100`,
    {
      maxPages: MAX_STATE_ISSUE_PAGES,
      onPage: (items) => {
        for (const rawItem of items) {
          const item = githubObject(rawItem)
          if (!item || !githubId(item.id) || typeof item.body !== 'string' || !isTrustedBotAuthor(item, trustOptions))
            continue
          botCommentBodies.push(item.body)
          if (overview === null && isReviewAuthor(item, trustOptions) && item.body.trimStart().startsWith(overviewMarker))
            overview = { id: item.id, body: item.body }
        }
      },
    },
  )
  if (listedRes._tag === 'Err')
    return listedRes
  return ok({
    overview,
    dismissedFingerprints: extractDismissedFingerprints(botCommentBodies),
    truncated: listedRes.value.truncated,
  })
}

export async function fetchOpenBotPriorFindings(
  repoPath: string,
  prNumber: number,
  trustOptions: TrustedStateAuthorOptions,
  dismissedFingerprints: ReadonlySet<string>,
  github: GitHubRestHelper,
): Promise<Result<PriorFindingEntry[], TaskFailure>> {
  const findings: PriorFindingEntry[] = []
  const seen = new Set<string>()
  const listedRes = await github.paginate(
    'review',
    `${repoPath}/pulls/${prNumber}/comments?per_page=100`,
    {
      maxPages: MAX_STATE_ISSUE_PAGES,
      onPage: (items) => {
        for (const rawItem of items) {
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
      },
    },
  )
  if (listedRes._tag === 'Err')
    return listedRes
  return ok(findings)
}

export async function fetchRelatedWork(input: {
  repository: string
  repoPath: string
  prNumber: number
  text: string
  github: GitHubRestHelper
  privateDetails: readonly string[]
  signal?: AbortSignal
  log: (line: string) => void
}) {
  const numbers = new Set<number>()
  for (const ref of extractRelatedRefs(input.text, input.repository)) {
    if (!ref.startsWith('#'))
      continue
    const number = Number(ref.slice(1))
    if (Number.isSafeInteger(number) && number > 0 && number !== input.prNumber)
      numbers.add(number)
    if (numbers.size === 3)
      break
  }
  if (!numbers.size)
    return []

  const timeout = AbortSignal.timeout(3000)
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout
  const items = await Promise.all([...numbers].map(async (number) => {
    const result = await input.github.request('read', `${input.repoPath}/issues/${number}`, { signal })
    const data = result._tag === 'Ok' ? githubObject(result.value.data) : undefined
    if (data?.number !== number || typeof data.title !== 'string' || (data.state !== 'open' && data.state !== 'closed')) {
      input.log(`[pulld] system: Skipped unavailable reference #${number}.`)
      return undefined
    }
    return {
      number,
      kind: githubObject(data.pull_request) ? 'pr' : 'issue',
      state: data.state,
      ...(await isKnownInsideAuthor(data, { owner: input.repository.split('/')[0]!, repoPath: input.repoPath, github: input.github })
        ? { title: redactSecrets(data.title, { privateDetails: input.privateDetails }).replaceAll(/\s+/g, ' ').trim().slice(0, 120) }
        : {}),
    } as const
  }))
  return items.filter(item => item !== undefined)
}

export interface ReviewFileList {
  files: PullRequestFile[]
  hasBinaryFiles: boolean
  truncated?: boolean
  allFilesHaveTextPatch?: boolean
  hasAmbiguousZeroLineFiles?: boolean
}

export async function fetchPullRequestFiles(
  repoPath: string,
  prNumber: number,
  github: GitHubRestHelper,
): Promise<Result<ReviewFileList, TaskFailure>> {
  const pageRes = await github.paginate(
    'read',
    `${repoPath}/pulls/${prNumber}/files?per_page=100`,
    {
      maxPages: MAX_PR_FILES_PAGES,
      requireArray: true,
    },
  )
  if (pageRes._tag === 'Err') {
    if (pageRes.error.message === 'GitHub returned an invalid paginated response.') {
      return err({
        _tag: 'Permanent',
        message: `GitHub returned an invalid file list for PR #${prNumber}.`,
      })
    }
    return pageRes
  }

  const files = mapGitHubPullRequestFiles(pageRes.value.items)
  let hasBinaryFiles = hasGitHubPullRequestBinaryFile(pageRes.value.items)
  if (pageRes.value.truncated) {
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
  return ok({
    files,
    hasBinaryFiles,
    truncated: pageRes.value.truncated,
    allFilesHaveTextPatch: !pageRes.value.truncated && everyGitHubPullRequestFileHasTextPatch(pageRes.value.items),
    hasAmbiguousZeroLineFiles: !pageRes.value.truncated && hasAmbiguousZeroLinePullRequestFile(pageRes.value.items),
  })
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

export async function collectPullRequestFilesFromGit(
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

export function buildPatchPullRequestFiles(diff: string): PullRequestFile[] {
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

export async function fetchIssueTriageEase(
  repoPath: string,
  issueNumber: number,
  trustOptions: TrustedStateAuthorOptions,
  github: GitHubRestHelper,
): Promise<Result<EaseTier | null, TaskFailure>> {
  const triageMarker = formatTriageMarker(issueNumber)
  let foundEase: EaseTier | null = null
  const listedRes = await github.paginate(
    'comment',
    `${repoPath}/issues/${issueNumber}/comments?per_page=100`,
    {
      maxPages: MAX_STATE_ISSUE_PAGES,
      onPage: (items) => {
        for (const rawItem of items) {
          const item = githubObject(rawItem)
          if (!item || typeof item.body !== 'string' || !isTrustedBotAuthor(item, trustOptions))
            continue
          if (!item.body.trimStart().startsWith(triageMarker))
            continue
          const match = TRIAGE_EASE_REGEX.exec(item.body)
          if (match?.[1]) {
            foundEase = Number(match[1]) as EaseTier
            return false
          }
        }
        return true
      },
    },
  )
  if (listedRes._tag === 'Err')
    return listedRes
  return ok(foundEase)
}

export async function findOpenPullRequestByHeadSha(
  repoPath: string,
  headSha: string,
  github: GitHubRestHelper,
): Promise<Result<Record<string, unknown> | null, TaskFailure>> {
  const res = await github.request('read', `${repoPath}/commits/${encodeURIComponent(headSha)}/pulls`)
  if (res._tag === 'Err')
    return res
  if (!Array.isArray(res.value.data))
    return ok(null)

  const normalizedSha = headSha.trim().toLowerCase()
  let fallbackOpen: Record<string, unknown> | null = null
  for (const rawItem of res.value.data) {
    const pr = githubObject(rawItem)
    if (!pr || !githubId(pr.number) || pr.state !== 'open')
      continue
    const head = githubObject(pr.head)
    const prHeadSha = typeof head?.sha === 'string' ? head.sha.trim().toLowerCase() : ''
    if (prHeadSha === normalizedSha)
      return ok(pr)
    fallbackOpen ??= pr
  }
  return ok(fallbackOpen)
}

const MAX_CI_READ_PAGES = 10

function parseRequiredAppId(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

/**
 * Reads the required status check contexts that GitHub enforces on `baseBranch`: active rulesets plus
 * classic branch protection. Any failed or truncated read yields `Unknown`, so CI can never read passed.
 */
export async function fetchRequiredContexts(
  repoPath: string,
  baseBranch: string | undefined,
  github: GitHubRestHelper,
  repository?: string,
): Promise<RequiredContextsRead> {
  const branch = baseBranch?.trim()
  if (!branch)
    return { _tag: 'Unknown', reason: 'base branch is unknown' }
  const encodedBranch = encodeURIComponent(branch)
  const init = repository !== undefined ? { repository } : {}

  const checks: RequiredCheckSpec[] = []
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
    ...init,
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
          const context = checkObj?.context
          if (typeof context === 'string')
            pushCheck(context, parseRequiredAppId(checkObj?.integration_id))
        }
      }
    },
  })
  if (rulesRes._tag === 'Err')
    return { _tag: 'Unknown', reason: `ruleset read failed (${rulesRes.error.message})` }
  if (rulesRes.value.truncated)
    return { _tag: 'Unknown', reason: 'ruleset read exceeded the page limit' }

  const branchRes = await github.request('read', `${repoPath}/branches/${encodedBranch}`, init)
  if (branchRes._tag === 'Err')
    return { _tag: 'Unknown', reason: `branch protection read failed (${branchRes.error.message})` }
  const classic = githubObject(githubObject(githubObject(branchRes.value.data)?.protection)?.required_status_checks)
  const classicCheckContexts = new Set<string>()
  for (const rawCheck of Array.isArray(classic?.checks) ? classic.checks : []) {
    const checkObj = githubObject(rawCheck)
    const context = checkObj?.context
    if (typeof context === 'string' && context.trim().length > 0) {
      classicCheckContexts.add(context.trim())
      pushCheck(context, parseRequiredAppId(checkObj?.app_id))
    }
  }
  for (const context of Array.isArray(classic?.contexts) ? classic.contexts : []) {
    if (typeof context === 'string' && !classicCheckContexts.has(context.trim()))
      pushCheck(context)
  }

  const contexts = [...new Set(checks.map(check => check.context))]
  return { _tag: 'Known', contexts, checks }
}

/**
 * Reads the head CI assessment from every page of check runs and combined commit statuses.
 * A failed or truncated read still preserves any observed failure, and never reads `passed`
 * or `pendingBlockedByGitHub`.
 */
export async function fetchHeadCiAssessment(
  repoPath: string,
  headSha: string,
  github: GitHubRestHelper,
  requiredContexts: RequiredContextsRead,
  repository?: string,
): Promise<HeadCiAssessment> {
  const { checkRuns, commitStatuses, readComplete } = await fetchHeadCiEvidence(repoPath, headSha, github, repository)
  const assessment = computeHeadCiAssessment({ checkRuns, commitStatuses, requiredContexts })
  if (!readComplete) {
    return {
      status: assessment.status === 'failed' ? 'failed' : 'pending',
      pendingBlockedByGitHub: false,
    }
  }
  return assessment
}

export async function fetchHeadCiEvidence(
  repoPath: string,
  headSha: string,
  github: GitHubRestHelper,
  repository?: string,
) {
  const encodedSha = encodeURIComponent(headSha)
  const init = repository !== undefined ? { repository } : {}
  let readComplete = true

  const checkRuns: (HeadCheckRunInput & { id?: number, detailsUrl?: string, isActions: boolean })[] = []
  let checkRunsComplete = false
  let seenCheckRuns = 0
  for (let page = 1; page <= MAX_CI_READ_PAGES; page++) {
    const pageRes = await github.request('read', `${repoPath}/commits/${encodedSha}/check-runs?per_page=100&page=${page}`, init)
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
      checkRuns.push({
        name: run.name,
        ...(githubId(run.id) ? { id: run.id } : {}),
        isActions: githubObject(run.app)?.slug === 'github-actions',
        ...(typeof run.details_url === 'string' ? { detailsUrl: run.details_url } : {}),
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

  const commitStatuses: HeadCommitStatusInput[] = []
  let statusesComplete = false
  let seenStatuses = 0
  for (let page = 1; page <= MAX_CI_READ_PAGES; page++) {
    const statusRes = await github.request('statuses_read', `${repoPath}/commits/${encodedSha}/status?per_page=100&page=${page}`, init)
    if (statusRes._tag === 'Err')
      break
    const statusBody = githubObject(statusRes.value.data)
    if (!statusBody || !Array.isArray(statusBody.statuses))
      break
    for (const rawStatus of statusBody.statuses) {
      const status = githubObject(rawStatus)
      if (!status || typeof status.context !== 'string' || typeof status.state !== 'string')
        continue
      commitStatuses.push({
        context: status.context,
        state: status.state,
      })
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

/**
 * Reads the head CI status from every page of check runs and combined commit statuses.
 * A failed or truncated read can still prove `failed`, but never `passed`.
 */
export async function fetchHeadCiStatus(
  repoPath: string,
  headSha: string,
  github: GitHubRestHelper,
  requiredContexts: RequiredContextsRead,
  repository?: string,
): Promise<GovernanceCiStatus> {
  return (await fetchHeadCiAssessment(repoPath, headSha, github, requiredContexts, repository)).status
}

/**
 * Confirms that GitHub is actively blocking the pull request for the exact `headSha`
 * and that the test merge commit (when distinct from `headSha`) has neither passed
 * required checks nor failed CI.
 */
export async function verifyPendingCiBlockedByGitHub(
  repoPath: string,
  prNumber: number,
  headSha: string,
  github: GitHubRestHelper,
  requiredContexts: RequiredContextsRead,
  repository?: string,
): Promise<{ blocked: boolean, failed: boolean }> {
  const init = repository !== undefined ? { repository } : {}
  const prRes = await github.request('read', `${repoPath}/pulls/${prNumber}`, init)
  if (prRes._tag === 'Err')
    return { blocked: false, failed: false }
  const pr = githubObject(prRes.value.data)
  if (!pr || pr.state !== 'open')
    return { blocked: false, failed: false }

  const prHeadSha = typeof githubObject(pr.head)?.sha === 'string'
    ? String(githubObject(pr.head)?.sha).trim().toLowerCase()
    : ''
  if (prHeadSha.length > 0 && prHeadSha !== headSha.trim().toLowerCase())
    return { blocked: false, failed: false }

  const mergeableState = typeof pr.mergeable_state === 'string' ? pr.mergeable_state.trim().toLowerCase() : ''
  if (mergeableState !== 'blocked')
    return { blocked: false, failed: false }

  const mergeCommitSha = typeof pr.merge_commit_sha === 'string' ? pr.merge_commit_sha.trim() : ''
  if (GIT_SHA_PATTERN.test(mergeCommitSha) && mergeCommitSha.toLowerCase() !== headSha.trim().toLowerCase()) {
    const mergeAssessment = await fetchHeadCiAssessment(repoPath, mergeCommitSha, github, requiredContexts, repository)
    if (mergeAssessment.status === 'failed')
      return { blocked: false, failed: true }
    if (!mergeAssessment.pendingBlockedByGitHub)
      return { blocked: false, failed: false }
  }

  return { blocked: true, failed: false }
}
