import type { GitHubAccess, GitHubAppAuth } from './github-auth.ts'
import type { RepositoryPermission } from './github-commands.ts'
import type { PullRequestFile } from './presets/merge-risk.ts'
import type { Actor, RepositoryRef, Result, TaskFailure } from './types.ts'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { githubHttpFailure, githubId, githubObject, githubTransportFailure, parseRepositoryName, readGitHubJson } from './github-auth.ts'
import { err, ok } from './types.ts'

export { createGitHubAppAuth } from './github-auth.ts'
export { authorizeGitHubCommand, parseGitHubCommand } from './github-commands.ts'

export const DEFAULT_GITHUB_MAX_PAGES = 10

const VALID_PR_FILE_STATUSES = new Set<PullRequestFile['status']>([
  'added',
  'removed',
  'modified',
  'renamed',
  'copied',
  'changed',
  'unchanged',
])

export function parseGitHubLinkHeader(header: string | null): Partial<Record<'next' | 'last' | 'prev' | 'first', string>> {
  if (!header)
    return {}
  const links: Partial<Record<'next' | 'last' | 'prev' | 'first', string>> = {}
  for (const part of header.split(',')) {
    const match = /<([^>]+)>[^,]*;\s*rel="(next|last|prev|first)"/i.exec(part.trim())
    if (match?.[1] && match[2]) {
      const rel = match[2].toLowerCase() as 'next' | 'last' | 'prev' | 'first'
      links[rel] = match[1]
    }
  }
  return links
}

export function toSameOriginApiPath(linkUrl: string, apiBase: string): string | null {
  try {
    const base = new URL(apiBase)
    const target = new URL(linkUrl, base)
    if (target.origin !== base.origin)
      return null
    const basePath = base.pathname.replace(/\/+$/, '')
    if (basePath && !target.pathname.startsWith(`${basePath}/`) && target.pathname !== basePath)
      return null
    const relativePath = basePath ? target.pathname.slice(basePath.length) : target.pathname
    return `${relativePath}${target.search}`
  }
  catch {
    return null
  }
}

// Require context from the opening brace. A "version" line alone could belong
// to a nested object. Retain only the new version, never the source patch.
function packagePatchVersion(file: Record<string, unknown>, filename: string): string | undefined {
  if (!/(?:^|\/)package\.json$/.test(filename) || /payment|billing|stripe/i.test(filename)
    || file.filename !== filename || file.status !== 'modified' || file.previous_filename != null
    || file.additions !== 1 || file.deletions !== 1 || (file.changes !== undefined && file.changes !== 2)
    || file.binary === true || file.truncated === true || typeof file.patch !== 'string' || file.patch.length > 8192) {
    return
  }

  const [header, start, ...lines] = file.patch.split(/\r?\n/)
  const size = /^@@ -1,([2-7]) \+1,\1 @@$/.exec(header ?? '')
  if (!size || start !== ' {' || lines.length !== Number(size[1]))
    return
  const index = lines.findIndex(line => line.startsWith('-'))
  if (index < 0 || !lines.slice(0, index).every(line => /^\s+"(?:name|type|description)":\s*"[^"]*",$/.test(line))
    || !lines.slice(index + 2).every(line => line.startsWith(' '))) {
    return
  }
  const before = /^-([ \t]*"version":[ \t]*")((?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.)(0|[1-9]\d{0,8})(",?)$/.exec(lines[index]!)
  if (!before)
    return
  const next = before[2]! + (Number(before[3]) + 1)
  return lines[index + 1] === `+${before[1]}${next}${before[4]}` ? next : undefined
}

export function mapGitHubPullRequestFiles(rawFiles: unknown): PullRequestFile[] {
  if (!Array.isArray(rawFiles))
    return []
  const files: PullRequestFile[] = []
  for (const entry of rawFiles) {
    const obj = githubObject(entry)
    const filename = typeof obj?.filename === 'string' && obj.filename.trim().length > 0
      ? obj.filename.trim()
      : undefined
    if (!filename)
      continue
    const rawStatus = typeof obj?.status === 'string' ? obj.status.trim().toLowerCase() : 'modified'
    const status: PullRequestFile['status'] = VALID_PR_FILE_STATUSES.has(rawStatus as PullRequestFile['status'])
      ? (rawStatus as PullRequestFile['status'])
      : 'modified'
    const additions = typeof obj?.additions === 'number' && Number.isFinite(obj.additions) && obj.additions >= 0
      ? Math.trunc(obj.additions)
      : 0
    const deletions = typeof obj?.deletions === 'number' && Number.isFinite(obj.deletions) && obj.deletions >= 0
      ? Math.trunc(obj.deletions)
      : 0
    const previousFilename = typeof obj?.previous_filename === 'string' && obj.previous_filename.trim().length > 0
      ? obj.previous_filename.trim()
      : null
    const version = obj && packagePatchVersion(obj, filename)
    files.push({
      path: filename,
      ...(version ? { packagePatchVersion: version } : {}),
      status,
      additions,
      deletions,
      previousFilename,
    })
  }
  if (files.length !== rawFiles.length) {
    for (const file of files)
      delete file.packagePatchVersion
  }
  return files
}

/**
 * Detects explicit binary flags from GitHub's `/pulls/{n}/files` payload.
 * Ambiguous patchless zero-line entries (binary files, mode-only changes, submodules, empty files)
 * are flagged separately via `hasAmbiguousZeroLinePullRequestFile` so Git verification can distinguish them.
 */
export function hasGitHubPullRequestBinaryFile(rawFiles: unknown): boolean {
  if (!Array.isArray(rawFiles))
    return false
  for (const entry of rawFiles) {
    const obj = githubObject(entry)
    if (obj?.binary === true)
      return true
  }
  return false
}

/**
 * Returns true when GitHub's `/pulls/{n}/files` payload includes a non-unchanged entry
 * with `additions: 0, deletions: 0` and no textual `patch`, which could be either a binary
 * file or a non-binary mode-only/empty-file change requiring Git `--numstat` verification.
 */
export function hasAmbiguousZeroLinePullRequestFile(rawFiles: unknown): boolean {
  if (!Array.isArray(rawFiles))
    return false
  for (const entry of rawFiles) {
    const obj = githubObject(entry)
    if (!obj)
      continue
    const rawStatus = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : 'modified'
    const additions = typeof obj.additions === 'number' && Number.isFinite(obj.additions) && obj.additions >= 0
      ? Math.trunc(obj.additions)
      : 0
    const deletions = typeof obj.deletions === 'number' && Number.isFinite(obj.deletions) && obj.deletions >= 0
      ? Math.trunc(obj.deletions)
      : 0
    const hasPatch = typeof obj.patch === 'string' && obj.patch.length > 0
    if (rawStatus !== 'unchanged' && additions === 0 && deletions === 0 && !hasPatch)
      return true
  }
  return false
}

/**
 * Returns true when every entry in GitHub's `/pulls/{n}/files` payload carries a non-empty
 * textual `patch` diff (GitHub never emits a textual `patch` for binary files).
 */
export function everyGitHubPullRequestFileHasTextPatch(rawFiles: unknown): boolean {
  if (!Array.isArray(rawFiles) || rawFiles.length === 0)
    return false
  for (const entry of rawFiles) {
    const obj = githubObject(entry)
    if (!obj)
      return false
    if (obj.binary === true)
      return false
    if (typeof obj.patch !== 'string' || obj.patch.length === 0)
      return false
  }
  return true
}

/** Returns true when `git diff --numstat` output contains any binary diff line (`-\t-\t<path>`). */
export function hasBinaryNumstatEntry(numstatOutput: string): boolean {
  for (const rawLine of numstatOutput.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (!line)
      continue
    const parts = line.split('\t')
    if (parts.length >= 3 && parts[0] === '-' && parts[1] === '-')
      return true
  }
  return false
}

const COMMIT_SHA_40_PATTERN = /^[a-f\d]{40}$/i

/** Only a verified three-dot diff can settle an ambiguous GitHub file list. */
export async function checkCommitRangeBinaryStatus(
  workspaceDir: string | undefined,
  baseSha: string | undefined,
  headSha: string | undefined,
  runGit?: (args: string[], cwd: string) => Promise<Result<string, TaskFailure>>,
): Promise<'binary' | 'clean' | 'unknown'> {
  const base = baseSha?.trim()
  const head = headSha?.trim()
  if (!workspaceDir || !runGit || !base || !head || !COMMIT_SHA_40_PATTERN.test(base) || !COMMIT_SHA_40_PATTERN.test(head))
    return 'unknown'
  const diff = await runGit(['diff', '--numstat', `${base}...${head}`], workspaceDir)
  if (diff._tag === 'Err')
    return 'unknown'
  return hasBinaryNumstatEntry(diff.value) ? 'binary' : 'clean'
}

export interface GitHubRestResponse {
  status: number
  data: unknown
  linkHeader: string | null
}

export type GitHubRestFailure = TaskFailure & { status?: number }

export interface GitHubRestRequestInit {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  body?: unknown
  signal?: AbortSignal | undefined
  repository?: string | null
}

export interface GitHubRestPaginateOptions {
  maxPages?: number
  signal?: AbortSignal | undefined
  repository?: string | null
  requireArray?: boolean
  onPage?: (items: readonly unknown[], page: number) => boolean | void
}

export interface GitHubRestHelperOptions {
  repository?: string
  token?: string
  appAuth?: GitHubAppAuth
  apiUrl?: string
  fetch?: typeof globalThis.fetch
  now?: () => number
  signal?: AbortSignal
  allowAnonymousRead?: boolean
  fallbackToTokenOnReadError?: boolean
  missingCredentialsMessage?: string
}

export interface GitHubRestHelper {
  readonly apiBase: string
  resolveToken: (
    access: GitHubAccess,
    options?: { repository?: string | null, signal?: AbortSignal | undefined },
  ) => Promise<Result<string | undefined, TaskFailure>>
  request: (
    access: GitHubAccess,
    path: string,
    init?: GitHubRestRequestInit,
  ) => Promise<Result<GitHubRestResponse, GitHubRestFailure>>
  paginate: (
    access: GitHubAccess,
    initialPath: string,
    options?: GitHubRestPaginateOptions,
  ) => Promise<Result<{ items: unknown[], truncated: boolean }, GitHubRestFailure>>
}

export function createGitHubRestHelper(options: GitHubRestHelperOptions): GitHubRestHelper {
  const fetchFn = options.fetch ?? globalThis.fetch
  const now = options.now ?? Date.now
  const apiBase = (options.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const fallbackToken = options.token?.trim() || undefined
  const missingMessage = options.missingCredentialsMessage ?? 'GitHub credentials are required for this request.'

  const resolveToken: GitHubRestHelper['resolveToken'] = async (access, callOptions = {}) => {
    const effectiveRepo = callOptions.repository !== undefined ? callOptions.repository : options.repository
    const effectiveSignal = callOptions.signal ?? options.signal

    if (options.appAuth && effectiveRepo) {
      const credential = await options.appAuth.token(effectiveRepo, access, effectiveSignal).catch((error: unknown) =>
        err<TaskFailure>({
          _tag: 'Authorization',
          message: `GitHub App token minting failed: ${error instanceof Error ? error.message : String(error)}`,
        }),
      )
      if (credential._tag === 'Ok')
        return ok(credential.value.token)
      const isReadAccess = access === 'read' || access === 'statuses_read'
      if (isReadAccess && !effectiveSignal?.aborted) {
        if (options.fallbackToTokenOnReadError && fallbackToken)
          return ok(fallbackToken)
        if (options.allowAnonymousRead)
          return ok(undefined)
      }
      return credential
    }

    if (fallbackToken)
      return ok(fallbackToken)
    if (options.allowAnonymousRead && (access === 'read' || access === 'statuses_read'))
      return ok(undefined)
    return err({ _tag: 'Authorization', message: missingMessage })
  }

  const resolveRequestUrl = (path: string): string | null => {
    if (!path.startsWith('/') || path.startsWith('//'))
      return null
    let baseUrl: URL
    let targetUrl: URL
    try {
      baseUrl = new URL(apiBase)
      targetUrl = new URL(`${apiBase}${path}`)
    }
    catch {
      return null
    }
    if (targetUrl.origin !== baseUrl.origin)
      return null
    const basePrefix = baseUrl.pathname.replace(/\/+$/, '')
    if (basePrefix.length > 0 && targetUrl.pathname !== basePrefix && !targetUrl.pathname.startsWith(`${basePrefix}/`))
      return null
    return targetUrl.toString()
  }

  const request: GitHubRestHelper['request'] = async (access, path, init = {}) => {
    const requestUrl = resolveRequestUrl(path)
    if (!requestUrl)
      return err({ _tag: 'Configuration', message: `Refused cross-origin or invalid GitHub API path: "${path}".` })

    const effectiveSignal = init.signal ?? options.signal
    const tokenRes = await resolveToken(access, {
      ...(init.repository !== undefined ? { repository: init.repository } : {}),
      ...(effectiveSignal ? { signal: effectiveSignal } : {}),
    })
    if (tokenRes._tag === 'Err')
      return tokenRes

    const timeoutSignal = AbortSignal.timeout(15_000)
    const signal = effectiveSignal ? AbortSignal.any([effectiveSignal, timeoutSignal]) : timeoutSignal
    const response = await Promise.resolve().then(() => fetchFn(requestUrl, {
      method: init.method ?? 'GET',
      headers: {
        'accept': 'application/vnd.github+json',
        'content-type': 'application/json',
        'user-agent': 'pulld',
        'x-github-api-version': '2022-11-28',
        ...(tokenRes.value ? { authorization: `Bearer ${tokenRes.value}` } : {}),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal,
      redirect: 'error',
    })).then(ok, () => err<GitHubRestFailure>(githubTransportFailure(effectiveSignal)))
    if (response._tag === 'Err')
      return response

    if (!response.value.ok) {
      const failure = githubHttpFailure(response.value, now())
      await response.value.body?.cancel().catch(() => {
        // Response already failed with an HTTP status; cancel errors cannot change the failure.
      })
      return err({ ...failure, status: response.value.status })
    }

    const linkHeader = response.value.headers.get('link')
    if (response.value.status === 204)
      return ok({ status: 204, data: null, linkHeader })
    const json = await readGitHubJson(response.value, undefined, effectiveSignal)
    if (json._tag === 'Err')
      return json
    return ok({ status: response.value.status, data: json.value, linkHeader })
  }

  const paginate: GitHubRestHelper['paginate'] = async (access, initialPath, paginateOptions = {}) => {
    const maxPages = paginateOptions.maxPages ?? DEFAULT_GITHUB_MAX_PAGES
    const items: unknown[] = []
    let nextPath: string | null = initialPath

    for (let page = 1; page <= maxPages && nextPath; page++) {
      const res = await request(access, nextPath, {
        ...(paginateOptions.signal ? { signal: paginateOptions.signal } : {}),
        ...(paginateOptions.repository !== undefined ? { repository: paginateOptions.repository } : {}),
      })
      if (res._tag === 'Err')
        return res

      if (!Array.isArray(res.value.data)) {
        if (paginateOptions.requireArray)
          return err({ _tag: 'Permanent', message: 'GitHub returned an invalid paginated response.' })
      }
      else if (paginateOptions.onPage) {
        if (paginateOptions.onPage(res.value.data, page) === false)
          return ok({ items, truncated: false })
      }
      else {
        items.push(...res.value.data)
      }

      const links = parseGitHubLinkHeader(res.value.linkHeader)
      nextPath = links.next ? toSameOriginApiPath(links.next, apiBase) : null
      if (links.next && !nextPath)
        return ok({ items, truncated: true })
    }

    return ok({ items, truncated: nextPath !== null })
  }

  return {
    apiBase,
    resolveToken,
    request,
    paginate,
  }
}

export interface PullRequestSnapshot {
  repository: RepositoryRef
  number: number
  headSha: string
  baseSha: string
  title: string
  body: string
  author: Actor
  draft: boolean
  state: 'open' | 'closed'
  changedFiles: number
  updatedAt: string
  labels: string[]
  headRepository: string | null
}
export interface ChangedFile { path: string, patch: string | null, status: string, truncated: boolean, previousPath?: string, additions: number, deletions: number }
export interface GitHubRepository { ref: RepositoryRef, defaultBranch: string, private: boolean, archived: boolean }
export interface GitHubRequestOptions { method?: 'GET' | 'POST' | 'PATCH', body?: unknown, signal?: AbortSignal | undefined }

export interface GitHubClient {
  auth: GitHubAppAuth
  request: (repository: string, access: GitHubAccess, path: string, options?: GitHubRequestOptions) => Promise<Result<unknown>>
  /** Executes a GitHub GraphQL query or mutation and returns the unwrapped `data` payload. */
  graphql?: (repository: string, access: GitHubAccess, query: string, variables?: Record<string, unknown>, signal?: AbortSignal) => Promise<Result<unknown>>
  paginate: (repository: string, path: string, signal?: AbortSignal) => Promise<Result<unknown[]>>
  repository: (repository: string, signal?: AbortSignal) => Promise<Result<GitHubRepository>>
  snapshot: (repository: string, number: number, signal?: AbortSignal) => Promise<Result<PullRequestSnapshot>>
  files: (repository: string, number: number, signal?: AbortSignal) => Promise<Result<ChangedFile[]>>
  permission: (repository: string, actor: Actor, signal?: AbortSignal) => Promise<Result<RepositoryPermission>>
  readFile: (repository: string, path: string, sha: string, signal?: AbortSignal) => Promise<Result<string | null>>
  readWorkflow: (repository: string, path: string, signal?: AbortSignal) => Promise<Result<{ sha: string, text: string | null }>>
  botIdentity: (repository: string, signal?: AbortSignal) => Promise<Result<Actor>>
}

export function parseGitHubActor(input: unknown): Result<Actor> {
  const actor = githubObject(input)
  return actor && githubId(actor.id) && typeof actor.login === 'string' && ['User', 'Bot'].includes(String(actor.type))
    ? ok({ id: actor.id, login: actor.login, kind: actor.type as Actor['kind'] })
    : err({ _tag: 'Permanent', message: 'GitHub returned an invalid actor identity.' })
}

export function parseGitHubPullRequest(input: unknown, repository: RepositoryRef): Result<PullRequestSnapshot> {
  const value = githubObject(input)
  const head = githubObject(value?.head)
  const base = githubObject(value?.base)
  const actor = parseGitHubActor(value?.user)
  const baseRepo = githubObject(base?.repo)
  if (!value || !githubId(value.number) || typeof head?.sha !== 'string' || !/^[a-f0-9]{40,64}$/i.test(head.sha) || typeof base?.sha !== 'string' || !/^[a-f0-9]{40,64}$/i.test(base.sha) || typeof value.title !== 'string' || !['open', 'closed'].includes(String(value.state)) || actor._tag === 'Err' || baseRepo?.id !== repository.id || String(baseRepo.full_name).toLowerCase() !== repository.fullName.toLowerCase() || typeof value.updated_at !== 'string' || !Number.isFinite(Date.parse(value.updated_at)))
    return err({ _tag: 'Permanent', message: 'GitHub returned an invalid pull request snapshot.' })
  return ok({ repository, number: value.number, headSha: head.sha, baseSha: base.sha, title: value.title, body: typeof value.body === 'string' ? value.body : '', author: actor.value, draft: value.draft === true, state: value.state as 'open' | 'closed', changedFiles: typeof value.changed_files === 'number' ? value.changed_files : 0, updatedAt: value.updated_at, labels: Array.isArray(value.labels) ? value.labels.flatMap(label => typeof githubObject(label)?.name === 'string' ? [githubObject(label)!.name as string] : []) : [], headRepository: typeof githubObject(head.repo)?.full_name === 'string' ? githubObject(head.repo)!.full_name as string : null })
}

export const githubRepositoryPath = (repository: string): string => `/repos/${repository.split('/').map(encodeURIComponent).join('/')}`
export const githubDigest = (value: string): string => createHash('sha256').update(value).digest('hex')

function githubGraphqlFailure(errors: readonly unknown[]): TaskFailure {
  const objects = errors.map(githubObject).filter((item): item is Record<string, unknown> => item !== null)
  const messages = objects
    .map(item => typeof item.message === 'string' ? item.message.trim() : '')
    .filter(message => message.length > 0)
  const message = messages[0] ?? 'GitHub GraphQL request failed.'
  const types = objects.map(item => typeof item.type === 'string' ? item.type.toUpperCase() : '')
  const combined = messages.join(' ')
  if (types.some(type => ['FORBIDDEN', 'UNAUTHORIZED', 'INSUFFICIENT_SCOPES'].includes(type))
    || /\b(?:forbidden|permission|unauthorized|not authorized|resource not accessible)\b/i.test(combined)) {
    return { _tag: 'Authorization', message }
  }
  if (types.some(type => ['RATE_LIMITED', 'RATE_LIMIT'].includes(type))
    || /\b(?:rate limit|abuse detection)\b/i.test(combined)) {
    return { _tag: 'Capacity', message }
  }
  return { _tag: 'Permanent', message }
}

export function createGitHubClient(options: { auth: GitHubAppAuth, fetch?: typeof globalThis.fetch, now?: () => number, apiUrl?: string, maxPages?: number }): GitHubClient {
  const fetch = options.fetch ?? globalThis.fetch
  const now = options.now ?? Date.now
  const base = (options.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const graphqlUrl = base.endsWith('/api/v3') ? `${base.slice(0, -'/api/v3'.length)}/api/graphql` : `${base}/graphql`
  let bot: Actor | undefined
  const request: GitHubClient['request'] = async (repository, access, path, requestOptions = {}) => {
    if (requestOptions.signal?.aborted)
      return err(githubTransportFailure(requestOptions.signal))
    const parsed = parseRepositoryName(repository)
    if (parsed._tag === 'Err')
      return parsed
    const expected = `${githubRepositoryPath(repository)}/`
    if (path !== expected.slice(0, -1) && !path.startsWith(expected) && !/^\/users\/[^/?]+$/.test(path))
      return err({ _tag: 'Authorization', message: 'The GitHub route leaves the configured repository.' })
    const pinnedComparison = /^compare\/(?:[a-f0-9]{40}|[a-f0-9]{64})\.\.\.(?:[a-f0-9]{40}|[a-f0-9]{64})\?per_page=1&page=1$/i.test(path.slice(expected.length))
    if ((path.includes('..') && !pinnedComparison) || path.includes('\\') || path.includes('#'))
      return err({ _tag: 'Configuration', message: 'The GitHub route contains an invalid path.' })
    for (let attempt = 0; attempt < 2; attempt++) {
      const credential = await options.auth.token(repository, access, requestOptions.signal)
      if (credential._tag === 'Err')
        return credential
      const response = await Promise.resolve().then(() => fetch(`${base}${path}`, { method: requestOptions.method ?? 'GET', headers: { 'authorization': `Bearer ${credential.value.token}`, 'accept': 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'pulld', 'x-github-api-version': '2022-11-28' }, ...(requestOptions.body === undefined ? {} : { body: JSON.stringify(requestOptions.body) }), signal: requestOptions.signal ? AbortSignal.any([requestOptions.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000), redirect: 'error' })).then(ok).catch(() => err(githubTransportFailure(requestOptions.signal)))
      if (response._tag === 'Err')
        return response
      if (!response.value.ok) {
        const failure = githubHttpFailure(response.value, now())
        await response.value.body?.cancel().catch(() => {
          // This rejected response already has an HTTP outcome. Discard failures cannot replace it.
        })
        if (response.value.status === 401 && attempt === 0) {
          options.auth.invalidate(repository, access)
          continue
        }
        return err(failure)
      }
      return response.value.status === 204 ? ok(null) : readGitHubJson(response.value, undefined, requestOptions.signal)
    }
    return err({ _tag: 'Authorization', message: 'GitHub rejected the refreshed App credential.' })
  }
  const graphql: NonNullable<GitHubClient['graphql']> = async (repository, access, query, variables, signal) => {
    if (signal?.aborted)
      return err(githubTransportFailure(signal))
    const parsed = parseRepositoryName(repository)
    if (parsed._tag === 'Err')
      return parsed
    const payload = variables === undefined ? { query } : { query, variables }
    for (let attempt = 0; attempt < 2; attempt++) {
      const credential = await options.auth.token(repository, access, signal)
      if (credential._tag === 'Err')
        return credential
      const response = await Promise.resolve().then(() => fetch(graphqlUrl, {
        method: 'POST',
        headers: {
          'authorization': `Bearer ${credential.value.token}`,
          'accept': 'application/vnd.github+json',
          'content-type': 'application/json',
          'user-agent': 'pulld',
        },
        body: JSON.stringify(payload),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
        redirect: 'error',
      })).then(ok).catch(() => err(githubTransportFailure(signal)))
      if (response._tag === 'Err')
        return response
      if (!response.value.ok) {
        const failure = githubHttpFailure(response.value, now())
        await response.value.body?.cancel().catch(() => {
          // This rejected response already has an HTTP outcome. Discard failures cannot replace it.
        })
        if (response.value.status === 401 && attempt === 0) {
          options.auth.invalidate(repository, access)
          continue
        }
        return err(failure)
      }
      const decoded = await readGitHubJson(response.value, undefined, signal)
      if (decoded._tag === 'Err')
        return decoded
      const envelope = githubObject(decoded.value)
      if (!envelope)
        return err({ _tag: 'Permanent', message: 'GitHub returned an invalid GraphQL response.' })
      if (Array.isArray(envelope.errors) && envelope.errors.length > 0)
        return err(githubGraphqlFailure(envelope.errors))
      if (!('data' in envelope))
        return err({ _tag: 'Permanent', message: 'GitHub returned an invalid GraphQL response.' })
      return ok(envelope.data)
    }
    return err({ _tag: 'Authorization', message: 'GitHub rejected the refreshed App credential.' })
  }
  const paginate: GitHubClient['paginate'] = async (repository, path, signal) => {
    const values: unknown[] = []
    const maxPages = options.maxPages ?? 100
    for (let page = 1; page <= maxPages; page++) {
      const result = await request(repository, 'read', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, { signal })
      if (result._tag === 'Err')
        return result
      if (!Array.isArray(result.value))
        return err({ _tag: 'Permanent', message: 'GitHub returned an invalid paginated response.' })
      values.push(...result.value)
      if (result.value.length < 100)
        return ok(values)
    }
    return err({ _tag: 'Capacity', message: 'GitHub pagination exceeds the configured page limit.' })
  }
  const repository: GitHubClient['repository'] = async (name, signal) => {
    const data = await request(name, 'read', githubRepositoryPath(name), { signal })
    if (data._tag === 'Err')
      return data
    const value = githubObject(data.value)
    const token = await options.auth.token(name, 'read', signal)
    if (token._tag === 'Err')
      return token
    if (!value || !githubId(value.id) || typeof value.full_name !== 'string' || value.full_name.toLowerCase() !== name.toLowerCase() || typeof value.default_branch !== 'string')
      return err({ _tag: 'Authorization', message: 'GitHub repository identity does not match the configured repository.' })
    return ok({ ref: { id: value.id, fullName: value.full_name, installationId: token.value.installationId }, defaultBranch: value.default_branch, private: value.private === true, archived: value.archived === true })
  }
  const snapshot: GitHubClient['snapshot'] = async (name, number, signal) => {
    if (!githubId(number))
      return err({ _tag: 'Configuration', message: 'A positive pull request number is required.' })
    const metadata = await repository(name, signal)
    if (metadata._tag === 'Err')
      return metadata
    const data = await request(name, 'read', `${githubRepositoryPath(name)}/pulls/${number}`, { signal })
    return data._tag === 'Err' ? data : parseGitHubPullRequest(data.value, metadata.value.ref)
  }
  const files: GitHubClient['files'] = async (name, number, signal) => {
    const data = await paginate(name, `${githubRepositoryPath(name)}/pulls/${number}/files`, signal)
    if (data._tag === 'Err')
      return data
    if (data.value.length >= 3000)
      return err({ _tag: 'Capacity', message: 'GitHub file listing may exceed its 3000-file limit.' })
    const parsed: ChangedFile[] = []
    for (const raw of data.value) {
      const file = githubObject(raw)
      if (typeof file?.filename !== 'string' || typeof file.status !== 'string' || typeof file.additions !== 'number' || typeof file.deletions !== 'number')
        return err({ _tag: 'Permanent', message: 'GitHub returned an invalid changed file.' })
      const patch = typeof file.patch === 'string' ? file.patch : null
      let additions = 0
      let deletions = 0
      for (const line of patch?.split('\n') ?? []) {
        if (line.startsWith('+'))
          additions++
        if (line.startsWith('-'))
          deletions++
      }
      parsed.push({ path: file.filename, patch, status: file.status, truncated: patch === null || additions < file.additions || deletions < file.deletions, additions: file.additions, deletions: file.deletions, ...(typeof file.previous_filename === 'string' ? { previousPath: file.previous_filename } : {}) })
    }
    return ok(parsed)
  }
  const readFile: GitHubClient['readFile'] = async (name, path, sha, signal) => {
    if (!/^[a-f0-9]{40,64}$/i.test(sha) || path.split('/').some(part => part === '..' || part === '.'))
      return err({ _tag: 'Configuration', message: 'A pinned commit and a repository file path are required.' })
    const data = await request(name, 'read', `${githubRepositoryPath(name)}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${sha}`, { signal })
    if (data._tag === 'Err')
      return data.error.message === 'GitHub returned HTTP 404.' ? ok(null) : data
    const value = githubObject(data.value)
    if (value?.encoding !== 'base64' || typeof value.content !== 'string' || typeof value.size !== 'number' || value.size > 512 * 1024)
      return err({ _tag: 'Permanent', message: 'GitHub configuration file is missing, invalid, or too large.' })
    return ok(Buffer.from(value.content, 'base64').toString('utf8'))
  }
  return {
    auth: options.auth,
    request,
    graphql,
    paginate,
    repository,
    snapshot,
    files,
    readFile,
    async permission(name, actor, signal) {
      const data = await request(name, 'read', `${githubRepositoryPath(name)}/collaborators/${encodeURIComponent(actor.login)}/permission`, { signal })
      if (data._tag === 'Err')
        return data.error.message === 'GitHub returned HTTP 404.' ? ok('none') : data
      const value = githubObject(data.value)
      if (githubObject(value?.user)?.id !== actor.id)
        return err({ _tag: 'Authorization', message: 'The GitHub permission response identifies a different user.' })
      const permission = value?.permission
      return ['none', 'read', 'triage', 'write', 'maintain', 'admin'].includes(String(permission))
        ? ok(permission as RepositoryPermission)
        : err({ _tag: 'Authorization', message: 'GitHub returned an unknown repository permission.' })
    },
    async readWorkflow(name, path, signal) {
      const metadata = await repository(name, signal)
      if (metadata._tag === 'Err')
        return metadata
      const commit = await request(name, 'read', `${githubRepositoryPath(name)}/commits/${encodeURIComponent(metadata.value.defaultBranch)}`, { signal })
      if (commit._tag === 'Err')
        return commit
      const sha = githubObject(commit.value)?.sha
      if (typeof sha !== 'string' || !/^[a-f0-9]{40,64}$/i.test(sha))
        return err({ _tag: 'Permanent', message: 'GitHub returned an invalid trusted branch commit.' })
      const text = await readFile(name, path, sha, signal)
      return text._tag === 'Err' ? text : ok({ sha, text: text.value })
    },
    async botIdentity(name, signal) {
      if (bot)
        return ok(bot)
      const identity = await options.auth.identity(signal)
      if (identity._tag === 'Err')
        return identity
      const user = await request(name, 'read', `/users/${encodeURIComponent(`${identity.value.slug}[bot]`)}`, { signal })
      if (user._tag === 'Err')
        return user
      const parsed = parseGitHubActor(user.value)
      if (parsed._tag === 'Err' || parsed.value.kind !== 'Bot' || parsed.value.login.toLowerCase() !== `${identity.value.slug}[bot]`.toLowerCase())
        return err({ _tag: 'Authorization', message: 'GitHub returned an invalid App bot identity.' })
      bot = parsed.value
      return ok(bot)
    },
  }
}
