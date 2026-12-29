import type { ManifestDependencySpecs, WorkspaceLockfileConfig } from '../manifest-guard.ts'
import type { SafeOutputProposal } from '../protocol.ts'
import type { Result, TaskFailure } from '../types.ts'
import type { PublishedOutput, PublisherContext, TrustedStateAuthorOptions } from './types.ts'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix as posixPath } from 'node:path'
import { promisify } from 'node:util'
import { githubId, githubObject } from '../github-auth.ts'
import {
  checkManifestChange,
  discoverWorkspaceImporters,
  extractLockfileBaselineImporters,
  extractManifestDependencySpecs,
  extractNpmLockfileBaselineImporters,
  extractNpmWorkspacePatterns,
  extractPnpmWorkspacePatterns,
  extractWorkspaceLockfileConfig,
  hasPackageDependencyChanges,
  hasWorkspaceConfigChanges,
  isGuardedManifestPath,
  matchWorkspaceMember,
  resolvePathThroughSymlinks,
  resolveSymlinkAliasedPaths,
} from '../manifest-guard.ts'
import { formatPrPatchDisclosure } from '../pr-conformance.ts'
import { isProtectedPath } from '../profile.ts'
import { gitHubLogin, projectGitArgs, projectGitEnv, withMachinePath } from '../project-git.ts'
import { isValidGitBranchRef } from '../protocol.ts'
import { neutralizeGitHubMarkdown, neutralizeGitHubTitle, redactSecrets } from '../scrubber.ts'
import { err, ok } from '../types.ts'
import {
  decorateBody,
  formatPatchMarker,
  isUnsafeRawDiffPath,
  MAX_STATE_ISSUE_PAGES,
  normalizeBaseBranch,
} from './types.ts'

function isStrictPulldPatchAuthor(
  pr: Record<string, unknown>,
  trustOptions: TrustedStateAuthorOptions,
): boolean {
  const configuredLogin = trustOptions.actorLogin?.trim().toLowerCase()
  const configuredAppId = trustOptions.appId !== undefined && githubId(trustOptions.appId)
    ? trustOptions.appId
    : undefined
  // Fail closed unless a dedicated GitHub App / non-shared actor identity is configured.
  // Never accept the shared github-actions[bot] login for automatic branch replacement.
  if (!configuredLogin && configuredAppId === undefined)
    return false
  if (configuredLogin === 'github-actions[bot]')
    return false

  const user = githubObject(pr.user)
  const prLogin = typeof user?.login === 'string' ? user.login.trim().toLowerCase() : ''
  if (configuredLogin && prLogin === configuredLogin)
    return true
  if (configuredAppId !== undefined) {
    const performedVia = githubObject(pr.performed_via_github_app)
    if (performedVia && githubId(performedVia.id) && performedVia.id === configuredAppId)
      return true
  }
  return false
}

function hasBoundPatchOwnershipMarker(
  rawBody: string,
  repository: string,
  branchName: string,
): boolean {
  const expectedMarker = formatPatchMarker(repository, branchName)
  for (const line of rawBody.split(/\r?\n/)) {
    if (line.trim() === expectedMarker)
      return true
  }
  return false
}

export function isAuthorizedExistingPatchPr(
  pr: Record<string, unknown>,
  options: {
    repository: string
    branchName: string
  },
  trustOptions: TrustedStateAuthorOptions,
): boolean {
  const prNumber = githubId(pr.number) ? pr.number : undefined
  if (!prNumber)
    return false
  const headObj = githubObject(pr.head)
  const headRepoObj = githubObject(headObj?.repo)
  const headRepoFullName = typeof headRepoObj?.full_name === 'string' ? headRepoObj.full_name.trim() : ''
  if (!headRepoFullName || headRepoFullName.toLowerCase() !== options.repository.toLowerCase())
    return false
  const headRef = typeof headObj?.ref === 'string' ? headObj.ref.trim() : ''
  if (!headRef || headRef !== options.branchName)
    return false
  const headSha = typeof headObj?.sha === 'string' ? headObj.sha.trim() : ''
  if (!/^[0-9a-f]{40}$/i.test(headSha))
    return false
  const rawBody = typeof pr.body === 'string' ? pr.body : ''
  if (!hasBoundPatchOwnershipMarker(rawBody, options.repository, options.branchName))
    return false
  return isStrictPulldPatchAuthor(pr, trustOptions)
}

const execFileAsync = promisify(execFile)
const UTF8_DECODER_KEEP_BOM = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true })

function isMissingGitBlobError(message: string): boolean {
  return /does not exist|exists on disk, but not in|invalid object name|not in the index/i.test(message)
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"'))
    return trimmed

  const inner = trimmed.slice(1, -1)
  const bytes: number[] = []
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (ch === '\\' && i + 1 < inner.length) {
      const oct = inner.slice(i + 1, i + 4)
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(Number.parseInt(oct, 8) & 0xFF)
        i += 3
        continue
      }
      const next = inner[i + 1]!
      switch (next) {
        case 'a':
          bytes.push(0x07)
          i++
          continue
        case 'b':
          bytes.push(0x08)
          i++
          continue
        case 'f':
          bytes.push(0x0C)
          i++
          continue
        case 'n':
          bytes.push(0x0A)
          i++
          continue
        case 'r':
          bytes.push(0x0D)
          i++
          continue
        case 't':
          bytes.push(0x09)
          i++
          continue
        case 'v':
          bytes.push(0x0B)
          i++
          continue
        case '\\':
          bytes.push(0x5C)
          i++
          continue
        case '"':
          bytes.push(0x22)
          i++
          continue
        case '\'':
          bytes.push(0x27)
          i++
          continue
        default: {
          for (const b of Buffer.from(next, 'utf8'))
            bytes.push(b)
          i++
          continue
        }
      }
    }
    const code = inner.codePointAt(i)!
    const charStr = code > 0xFFFF ? inner.slice(i, i + 2) : ch
    if (code > 0xFFFF)
      i++
    for (const b of Buffer.from(charStr, 'utf8'))
      bytes.push(b)
  }
  return Buffer.from(bytes).toString('utf8')
}

function extractDiffCandidatePaths(rawPath: string, prefixes: readonly string[], allowP1Strip = true): string[] {
  const unquoted = unquoteGitPath(rawPath)
  if (unquoted.length === 0 || unquoted === '/dev/null')
    return []
  const candidates: string[] = []
  let matchedExplicit = false
  for (const prefix of prefixes) {
    if (unquoted.startsWith(prefix)) {
      candidates.push(unquoted.slice(prefix.length))
      matchedExplicit = true
      break
    }
  }
  if (!matchedExplicit) {
    candidates.push(unquoted)
    // `git apply` defaults to `-p1` on diff/---/+++ headers, stripping ANY first path component (e.g. `z/.pulld.yaml` -> `.pulld.yaml`).
    if (allowP1Strip) {
      const slashIdx = unquoted.indexOf('/')
      if (slashIdx > 0 && slashIdx < unquoted.length - 1) {
        const p1Stripped = unquoted.slice(slashIdx + 1)
        if (!candidates.includes(p1Stripped))
          candidates.push(p1Stripped)
      }
    }
  }
  return candidates
}

function splitDiffGitPaths(rest: string): [string, string] | null {
  const tokens: string[] = []
  let i = 0
  while (i < rest.length && tokens.length < 2) {
    while (i < rest.length && rest[i] === ' ')
      i++
    if (i >= rest.length)
      break
    if (rest[i] === '"') {
      let end = i + 1
      while (end < rest.length) {
        if (rest[end] === '\\') {
          end += 2
          continue
        }
        if (rest[end] === '"') {
          end++
          break
        }
        end++
      }
      tokens.push(rest.slice(i, end))
      i = end
    }
    else {
      const nextSpace = rest.indexOf(' ', i)
      if (nextSpace === -1) {
        tokens.push(rest.slice(i))
        i = rest.length
      }
      else {
        tokens.push(rest.slice(i, nextSpace))
        i = nextSpace + 1
      }
    }
  }
  if (tokens.length === 2)
    return [tokens[0]!, tokens[1]!]
  return null
}

/**
 * Extracts every file path referenced by a unified diff (`diff --git`, `---`, `+++`,
 * `rename from/to`, `copy from/to`).
 */
export function extractPatchPaths(diff: string): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  const addAll = (candidates: readonly string[]) => {
    for (const candidate of candidates) {
      if (!candidate || seen.has(candidate))
        continue
      seen.add(candidate)
      paths.push(candidate)
    }
  }

  for (const rawLine of diff.replace(/\r\n/g, '\n').split('\n')) {
    if (rawLine.startsWith('diff --git ')) {
      const pair = splitDiffGitPaths(rawLine.slice('diff --git '.length).trim())
      if (pair) {
        addAll(extractDiffCandidatePaths(pair[0], ['a/']))
        addAll(extractDiffCandidatePaths(pair[1], ['b/']))
      }
      continue
    }
    if (rawLine.startsWith('--- ')) {
      const value = rawLine.slice(4).split('\t')[0] ?? ''
      addAll(extractDiffCandidatePaths(value, ['a/']))
      continue
    }
    if (rawLine.startsWith('+++ ')) {
      const value = rawLine.slice(4).split('\t')[0] ?? ''
      addAll(extractDiffCandidatePaths(value, ['b/']))
      continue
    }
    if (rawLine.startsWith('rename from ')) {
      addAll(extractDiffCandidatePaths(rawLine.slice('rename from '.length), ['a/'], false))
      continue
    }
    if (rawLine.startsWith('rename to ')) {
      addAll(extractDiffCandidatePaths(rawLine.slice('rename to '.length), ['b/'], false))
      continue
    }
    if (rawLine.startsWith('copy from ')) {
      addAll(extractDiffCandidatePaths(rawLine.slice('copy from '.length), ['a/'], false))
      continue
    }
    if (rawLine.startsWith('copy to ')) {
      addAll(extractDiffCandidatePaths(rawLine.slice('copy to '.length), ['b/'], false))
    }
  }

  return paths
}

export function resolvePatchBranchName(branchName: string | undefined, title: string, jobId?: string): string {
  const raw = branchName?.trim() || title.trim()
  const withoutPrefix = raw.replace(/^pulld\//i, '')
  const slug = withoutPrefix
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-/]+|[-/]+$/g, '')
    .slice(0, 64)
  if (slug.length > 0)
    return `pulld/${slug}`
  const fallback = (jobId ?? 'change').toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 32)
  return `pulld/patch-${fallback || 'change'}`
}

/** The web address of the GitHub server that the token belongs to. */
function gitHubServer(apiUrl: string): string {
  const api = new URL(apiUrl)
  if (/^api\.(?:github\.com|[\w-]+\.ghe\.com)$/.test(api.hostname))
    return api.origin.replace('://api.', '://')
  // A proxy for the API says nothing about the server, but Actions does.
  const server = process.env.GITHUB_SERVER_URL?.trim()
  return /\/api\/v3\/?$/.test(api.pathname) ? api.origin : new URL(server ? (/^https?:\/\//.test(server) ? server : `https://${server}`) : api.origin).origin
}

function createDefaultGitRunner(apiUrl: string, authToken?: string): (args: string[], cwd: string) => Promise<Result<string, TaskFailure>> {
  let login: Promise<Result<Record<string, string>, TaskFailure>> | undefined
  const findLogin = async (token: string, cwd: string, env: NodeJS.ProcessEnv) => {
    const server = gitHubServer(apiUrl)
    const address = await execFileAsync('git', projectGitArgs(['remote', 'get-url', '--push', 'origin']), { cwd, env }).then(({ stdout }) => stdout.trim(), () => server)
    return gitHubLogin({ server, token, address, cwd, env })
  }
  return async (args, cwd) => {
    // A patch holds the pointer of a large file, so Git LFS has nothing to download.
    const env: NodeJS.ProcessEnv = { ...withMachinePath(projectGitEnv(process.env)), GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1' }
    if (authToken) {
      login ??= findLogin(authToken, cwd, { ...env }).then(ok, () => err<TaskFailure>({ _tag: 'Configuration', message: `Pulldemon cannot read the address of the GitHub API or server: ${apiUrl}` }))
      const found = await login
      if (found._tag === 'Err')
        return found
      Object.assign(env, found.value)
    }
    return execFileAsync('git', projectGitArgs(args), {
      cwd,
      env,
      maxBuffer: 4 * 1024 * 1024,
    }).then(
      ({ stdout }) => ok(stdout.trim()),
      (error: unknown) => {
        const stderr = typeof error === 'object' && error !== null && 'stderr' in error
          ? String(error.stderr).trim()
          : error instanceof Error
            ? error.message
            : String(error)
        return err<TaskFailure>({
          _tag: 'Permanent',
          message: `git ${args[0] ?? ''} failed: ${stderr || 'unknown error'}.`,
        })
      },
    )
  }
}

export async function publishProposePatch(
  ctx: PublisherContext,
  proposal: Extract<SafeOutputProposal, { type: 'propose_patch' }>,
  signal?: AbortSignal,
): Promise<Result<PublishedOutput, TaskFailure>> {
  const { options, owner, repoPath, marker, github, publishedBranchAliases, publishedLocalBranches } = ctx
  if (!options.workspaceDir) {
    return err({
      _tag: 'Configuration',
      message: 'workspaceDir is required to publish propose_patch outputs.',
    })
  }
  const tokenResult = await github.resolveToken('contents_write', { signal })
  if (tokenResult._tag === 'Err')
    return tokenResult
  if (!tokenResult.value) {
    return err({
      _tag: 'Authorization',
      message: 'GitHub credentials are required to publish safe outputs.',
    })
  }

  const runGit = options.runGit ?? createDefaultGitRunner(options.apiUrl ?? 'https://api.github.com', tokenResult.value)
  const baseBranch = normalizeBaseBranch(options.baseRef)
  const gitName = options.identity?.gitName ?? options.identity?.actorLogin ?? 'pulld[bot]'
  const gitEmail = options.identity?.gitEmail ?? `${gitName.replace(/[^\w.+-]/g, '-')}@users.noreply.github.com`
  const safeTitle = neutralizeGitHubTitle(proposal.title)
  const safeBody = neutralizeGitHubMarkdown(proposal.body, { mode: 'pr-body', repository: ctx.options.repository })

  const applyAndStage = async (): Promise<Result<void, TaskFailure>> => {
    const tempDir = await mkdtemp(join(tmpdir(), 'pulld-patch-'))
    const patchFile = join(tempDir, 'proposal.patch')
    try {
      await writeFile(patchFile, proposal.diff, 'utf8')
      const applied = await runGit(['apply', '--index', patchFile], options.workspaceDir!)
      if (applied._tag === 'Err')
        return applied
    }
    finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {
        // Best-effort cleanup of temp patch file.
      })
    }

    const staged = await runGit(['diff', '--cached', '--name-only', '-z'], options.workspaceDir!)
    if (staged._tag === 'Err') {
      await runGit(['reset', '--hard', 'HEAD'], options.workspaceDir!)
      return staged
    }
    const stagedPaths = staged.value.split('\0').filter(path => path.length > 0)
    const REGULAR_FILE_MODES = new Set(['000000', '100644', '100755'])
    const allStagedPaths = new Set<string>(stagedPaths)
    const nonRegularModeProblems: string[] = []
    const runInspectGit = async (
      args: string[],
      maxBuffer: number,
      preserveRawUtf8 = false,
    ): Promise<Result<string, TaskFailure>> => {
      if (options.runGit)
        return options.runGit(args, options.workspaceDir!)
      return execFileAsync('git', projectGitArgs(args), {
        cwd: options.workspaceDir!,
        env: withMachinePath(projectGitEnv(process.env)),
        encoding: 'buffer',
        maxBuffer,
      }).then(({ stdout }) => ok(preserveRawUtf8 ? stdout.toString('utf8') : UTF8_DECODER_KEEP_BOM.decode(stdout)), (error: unknown) => {
        const stderr = typeof error === 'object' && error !== null && 'stderr' in error
          ? String(error.stderr).trim()
          : error instanceof Error
            ? error.message
            : String(error)
        return err<TaskFailure>({
          _tag: 'Permanent',
          message: `git ${args[0]} failed: ${stderr || 'unknown error'}.`,
        })
      })
    }

    const rawStaged = await runInspectGit(['diff', '--cached', '--raw', '--no-renames', '-z'], 4 * 1024 * 1024, true)
    if (rawStaged._tag === 'Err') {
      await runGit(['reset', '--hard', 'HEAD'], options.workspaceDir!)
      return rawStaged
    }
    const rawTokens = rawStaged.value.split('\0')
    const rawModeByPath = new Map<string, { oldMode: string, newMode: string }>()
    for (let idx = 0; idx < rawTokens.length; idx++) {
      const header = rawTokens[idx]!
      if (!header.startsWith(':'))
        continue
      const parts = header.slice(1).split(' ')
      const oldMode = parts[0] ?? ''
      const newMode = parts[1] ?? ''
      const filePath = rawTokens[idx + 1] ?? ''
      idx += 1
      if (!filePath)
        continue
      allStagedPaths.add(filePath)
      rawModeByPath.set(filePath, { oldMode, newMode })
      if (!REGULAR_FILE_MODES.has(oldMode) || !REGULAR_FILE_MODES.has(newMode)) {
        const label = isGuardedManifestPath(filePath) ? 'non-regular manifest file mode' : 'non-regular file mode'
        nonRegularModeProblems.push(`${filePath}: ${label} (${oldMode} -> ${newMode})`)
      }
    }

    if (nonRegularModeProblems.length > 0) {
      await runGit(['reset', '--hard', 'HEAD'], options.workspaceDir!)
      return err({
        _tag: 'Authorization',
        message: `Staged patch contains disallowed non-regular file mode(s): ${nonRegularModeProblems.join('; ')}.`,
      })
    }

    const collectTreeSnapshot = async (
      listArgs: string[],
      kind: 'ls-tree' | 'ls-files',
    ): Promise<Result<{ symlinks: Map<string, string>, treePaths: string[], blobOids: Map<string, string>, populated: boolean }, TaskFailure>> => {
      const listRes = await runInspectGit(listArgs, 16 * 1024 * 1024, true)
      if (listRes._tag === 'Err')
        return listRes
      const symlinks = new Map<string, string>()
      const treePaths: string[] = []
      const blobOids = new Map<string, string>()
      for (const record of listRes.value.split('\0')) {
        const tabIdx = record.indexOf('\t')
        if (tabIdx === -1)
          continue
        const entryPath = record.slice(tabIdx + 1)
        if (!entryPath)
          continue
        const meta = record.slice(0, tabIdx).split(/\s+/)
        const mode = meta[0] ?? ''
        const oid = kind === 'ls-tree' ? (meta[2] ?? '') : (meta[1] ?? '')
        const stage = kind === 'ls-files' ? (meta[2] ?? '0') : '0'
        if (kind === 'ls-files' && stage !== '0')
          continue
        treePaths.push(entryPath)
        if (oid)
          blobOids.set(entryPath, oid)
        if (mode !== '120000')
          continue
        if (!oid) {
          return err<TaskFailure>({
            _tag: 'Permanent',
            message: `Missing object id for tracked symlink ${entryPath}.`,
          })
        }
        const targetRes = await runInspectGit(['cat-file', 'blob', oid], 64 * 1024, true)
        if (targetRes._tag === 'Err')
          return targetRes
        symlinks.set(entryPath, targetRes.value)
      }
      return ok({ symlinks, treePaths, blobOids, populated: listRes.value.length > 0 })
    }
    const changedPathList = [...allStagedPaths]
    const [headSnapshotRes, stagedSnapshotRes] = await Promise.all([
      collectTreeSnapshot(['ls-tree', '-r', '-z', 'HEAD'], 'ls-tree'),
      collectTreeSnapshot(['ls-files', '--stage', '-z'], 'ls-files'),
    ])
    if (headSnapshotRes._tag === 'Err') {
      await runGit(['reset', '--hard', 'HEAD'], options.workspaceDir!)
      return headSnapshotRes
    }
    if (stagedSnapshotRes._tag === 'Err') {
      await runGit(['reset', '--hard', 'HEAD'], options.workspaceDir!)
      return stagedSnapshotRes
    }
    const headSymlinks = headSnapshotRes.value.symlinks
    const stagedSymlinks = stagedSnapshotRes.value.symlinks
    const headBlobOids = headSnapshotRes.value.blobOids
    const stagedBlobOids = stagedSnapshotRes.value.blobOids
    const headSnapshotPopulated = headSnapshotRes.value.populated
    const stagedSnapshotPopulated = stagedSnapshotRes.value.populated
    const stagedTreePaths = stagedSnapshotRes.value.treePaths
    const symlinkAliases = resolveSymlinkAliasedPaths(
      changedPathList,
      headSymlinks,
      stagedSymlinks,
      headSnapshotRes.value.treePaths,
      stagedTreePaths,
    )

    const truncatedSymlinkAliases = symlinkAliases.filter(alias => alias.truncated)
    if (truncatedSymlinkAliases.length > 0) {
      await runGit(['reset', '--hard', 'HEAD'], options.workspaceDir!)
      return err({
        _tag: 'Authorization',
        message: `Staged patch symlink alias scan exceeded safety limits (${[...new Set(truncatedSymlinkAliases.map(a => a.effectivePath))].slice(0, 5).join(', ')}).`,
      })
    }

    const escapedSymlinkAliases = symlinkAliases.filter(alias => alias.escaped)
    if (escapedSymlinkAliases.length > 0) {
      await runGit(['reset', '--hard', 'HEAD'], options.workspaceDir!)
      return err({
        _tag: 'Authorization',
        message: `Staged patch contains symlink chain escaping repository root (${[...new Set(escapedSymlinkAliases.map(a => a.effectivePath))].slice(0, 5).join(', ')}).`,
      })
    }

    const blockedStaged = [
      ...[...allStagedPaths].filter(path => isUnsafeRawDiffPath(path) || isProtectedPath(path, options.protectedPaths)),
      ...symlinkAliases
        .filter(alias => isProtectedPath(alias.effectivePath, options.protectedPaths))
        .map(alias => `${alias.effectivePath} (via symlink target ${alias.targetPath})`),
    ]
    if (blockedStaged.length > 0) {
      await runGit(['reset', '--hard', 'HEAD'], options.workspaceDir!)
      return err({
        _tag: 'Authorization',
        message: `Staged patch touches protected path(s): ${[...new Set(blockedStaged)].join(', ')}.`,
      })
    }

    interface GuardedManifestTarget {
      beforePath: string | null
      afterPath: string | null
      guardPath: string
      escapedSymlink?: boolean
    }
    const guardedManifestTargets: GuardedManifestTarget[] = [...allStagedPaths]
      .filter(isGuardedManifestPath)
      .map(p => ({ beforePath: p, afterPath: p, guardPath: p }))
    const seenGuardedTargets = new Set(guardedManifestTargets.map(t => `${t.guardPath}\0${t.beforePath ?? ''}\0${t.afterPath ?? ''}`))
    for (const alias of symlinkAliases) {
      if (!isGuardedManifestPath(alias.effectivePath))
        continue
      const pairKey = `${alias.effectivePath}\0${alias.beforeTargetPath ?? ''}\0${alias.afterTargetPath ?? ''}`
      if (!seenGuardedTargets.has(pairKey)) {
        seenGuardedTargets.add(pairKey)
        guardedManifestTargets.push({
          beforePath: alias.beforeTargetPath,
          afterPath: alias.afterTargetPath,
          guardPath: alias.effectivePath,
          ...(alias.escaped ? { escapedSymlink: true } : {}),
        })
      }
    }
    if (guardedManifestTargets.length > 0) {
      const manifestProblems: string[] = []
      if (manifestProblems.length === 0) {
        const readGitBlobOrMissing = async (
          objectSpec: string,
          maxBuffer = 2 * 1024 * 1024,
          required = false,
        ): Promise<Result<string | null, string>> => {
          const isHead = objectSpec.startsWith('HEAD:')
          const rawRel = isHead ? objectSpec.slice('HEAD:'.length) : (objectSpec.startsWith(':') ? objectSpec.slice(1) : objectSpec)
          const symlinkMap = isHead ? headSymlinks : stagedSymlinks
          let resolvedRel = rawRel
          if (symlinkMap.size > 0 && (isHead || objectSpec.startsWith(':'))) {
            const resolved = resolvePathThroughSymlinks(rawRel, symlinkMap)
            if (resolved.escaped || resolved.resolved === null)
              return err(`symlink path ${rawRel} escapes repository root`)
            resolvedRel = resolved.resolved
          }
          const blobOids = isHead ? headBlobOids : stagedBlobOids
          const oid = blobOids.get(resolvedRel)
          if (oid) {
            const blobRes = await runInspectGit(['cat-file', 'blob', oid], maxBuffer, false)
            if (blobRes._tag === 'Err')
              return err(blobRes.error.message || `unknown git cat-file error for ${resolvedRel}`)
            return ok<string | null>(blobRes.value)
          }
          const snapshotPopulated = isHead ? headSnapshotPopulated : stagedSnapshotPopulated
          if (snapshotPopulated || !options.runGit) {
            if (required)
              return err(`missing git object id for ${resolvedRel}`)
            return ok<string | null>(null)
          }
          const fallbackSpec = isHead ? `HEAD:${resolvedRel}` : `:0:${resolvedRel}`
          const blobRes = await runInspectGit(['show', fallbackSpec], maxBuffer, false)
          if (blobRes._tag === 'Err') {
            if (isMissingGitBlobError(blobRes.error.message))
              return ok<string | null>(null)
            return err(blobRes.error.message || 'unknown git show error')
          }
          return ok<string | null>(blobRes.value)
        }
        const validatedLockfiles = new Set<string>()
        const changedDepManifests: Array<{ path: string, after: string }> = []
        const changedWorkspaceConfigs: Array<{ path: string, after: string }> = []
        const readStagedWorkspaceConfig = async (dir: string): Promise<WorkspaceLockfileConfig | undefined> => {
          const wsPath = dir ? `${dir}/pnpm-workspace.yaml` : 'pnpm-workspace.yaml'
          const wsRes = await readGitBlobOrMissing(`:${wsPath}`)
          if (wsRes._tag === 'Err') {
            manifestProblems.push(`${wsPath}: failed to read staged workspace config (${wsRes.error})`)
            return undefined
          }
          if (wsRes.value === null)
            return {}
          return extractWorkspaceLockfileConfig(wsRes.value) ?? {}
        }
        const readStagedWorkspacePatterns = async (dir: string, isPnpmLock: boolean): Promise<string[] | null> => {
          const cfgPath = isPnpmLock
            ? (dir ? `${dir}/pnpm-workspace.yaml` : 'pnpm-workspace.yaml')
            : (dir ? `${dir}/package.json` : 'package.json')
          const cfgRes = await readGitBlobOrMissing(`:${cfgPath}`)
          if (cfgRes._tag === 'Err') {
            manifestProblems.push(`${cfgPath}: failed to read staged workspace patterns (${cfgRes.error})`)
            return null
          }
          if (cfgRes.value === null)
            return null
          return isPnpmLock
            ? extractPnpmWorkspacePatterns(cfgRes.value)
            : extractNpmWorkspacePatterns(cfgRes.value)
        }
        const stagedTreeWithAliases = [
          ...stagedTreePaths,
          ...symlinkAliases.filter(a => a.afterTargetPath !== null).map(a => a.effectivePath),
        ]
        for (const { beforePath, afterPath, guardPath: manifestPath, escapedSymlink } of guardedManifestTargets) {
          if (escapedSymlink) {
            manifestProblems.push(`${manifestPath}: symlink chain escapes repository root`)
            continue
          }
          let before: string | null = null
          let after: string | null = null
          if (beforePath !== null) {
            const modeInfo = rawModeByPath.get(beforePath)
            const beforeRequired = modeInfo !== undefined && modeInfo.oldMode !== '000000'
            const beforeRes = await readGitBlobOrMissing(`HEAD:${beforePath}`, 16 * 1024 * 1024, beforeRequired)
            if (beforeRes._tag === 'Err') {
              await runGit(['reset', '--hard', 'HEAD'], options.workspaceDir!)
              return err({ _tag: 'Permanent', message: `Failed to read base manifest ${beforePath}: ${beforeRes.error}.` })
            }
            before = beforeRes.value
          }
          if (afterPath !== null) {
            const modeInfo = rawModeByPath.get(afterPath)
            const afterRequired = modeInfo !== undefined && modeInfo.newMode !== '000000'
            const afterRes = await readGitBlobOrMissing(`:${afterPath}`, 16 * 1024 * 1024, afterRequired)
            if (afterRes._tag === 'Err') {
              await runGit(['reset', '--hard', 'HEAD'], options.workspaceDir!)
              return err({ _tag: 'Permanent', message: `Failed to read staged manifest ${afterPath}: ${afterRes.error}.` })
            }
            after = afterRes.value
          }
          const pair = { value: { before, after } }
          let workspacePackageNames: Map<string, string> | undefined
          let importerManifestDeps: Map<string, ManifestDependencySpecs> | undefined
          let workspaceConfig: WorkspaceLockfileConfig | undefined
          const lowerManifestPath = manifestPath.toLowerCase()
          const isPnpmLock = lowerManifestPath === 'pnpm-lock.yaml' || lowerManifestPath.endsWith('/pnpm-lock.yaml')
          const isNpmLock = lowerManifestPath === 'package-lock.json'
            || lowerManifestPath.endsWith('/package-lock.json')
            || lowerManifestPath === 'npm-shrinkwrap.json'
            || lowerManifestPath.endsWith('/npm-shrinkwrap.json')
          const isPackageJson = lowerManifestPath === 'package.json' || lowerManifestPath.endsWith('/package.json')
          const isWorkspaceYaml = lowerManifestPath === 'pnpm-workspace.yaml' || lowerManifestPath.endsWith('/pnpm-workspace.yaml')
          if (isPackageJson && pair.value.after !== null && (pair.value.before === null || hasPackageDependencyChanges(pair.value.before, pair.value.after)))
            changedDepManifests.push({ path: manifestPath, after: pair.value.after })
          if (isWorkspaceYaml && pair.value.after !== null && hasWorkspaceConfigChanges(pair.value.before, pair.value.after))
            changedWorkspaceConfigs.push({ path: manifestPath, after: pair.value.after })
          if (isPnpmLock || isNpmLock) {
            validatedLockfiles.add(manifestPath)
            const lockDir = manifestPath.includes('/') ? manifestPath.slice(0, manifestPath.lastIndexOf('/')) : ''
            if (isPnpmLock)
              workspaceConfig = await readStagedWorkspaceConfig(lockDir)
            const importers = isPnpmLock
              ? new Set([...extractLockfileBaselineImporters(pair.value.before), ...extractLockfileBaselineImporters(pair.value.after)])
              : new Set([...extractNpmLockfileBaselineImporters(pair.value.before), ...extractNpmLockfileBaselineImporters(pair.value.after)])
            const wsPatterns = await readStagedWorkspacePatterns(lockDir, isPnpmLock)
            if (wsPatterns !== null) {
              for (const wsImporter of discoverWorkspaceImporters(lockDir, wsPatterns, stagedTreeWithAliases, stagedSymlinks))
                importers.add(wsImporter)
            }
            if (isPnpmLock && pair.value.before !== null)
              workspacePackageNames = new Map<string, string>()
            const loadedManifestDeps = new Map<string, ManifestDependencySpecs>()
            for (const importer of importers) {
              const pkgRel = importer === '.'
                ? (lockDir ? `${lockDir}/package.json` : 'package.json')
                : posixPath.normalize(lockDir ? `${lockDir}/${importer}/package.json` : `${importer}/package.json`)
              if (pkgRel.startsWith('../') || pkgRel.startsWith('/'))
                continue
              if (workspacePackageNames) {
                const basePkgRes = await readGitBlobOrMissing(`HEAD:${pkgRel}`)
                if (basePkgRes._tag === 'Err') {
                  manifestProblems.push(`${pkgRel}: failed to read baseline package.json (${basePkgRes.error})`)
                }
                else if (basePkgRes.value !== null) {
                  try {
                    const parsed = JSON.parse(basePkgRes.value) as { name?: unknown }
                    if (typeof parsed.name === 'string' && parsed.name.trim().length > 0)
                      workspacePackageNames.set(importer, parsed.name.trim().toLowerCase())
                  }
                  catch {
                    // Ignore unparseable baseline importer package.json.
                  }
                }
              }
              const stagedPkgRes = await readGitBlobOrMissing(`:${pkgRel}`)
              if (stagedPkgRes._tag === 'Err') {
                manifestProblems.push(`${pkgRel}: failed to read staged package.json (${stagedPkgRes.error})`)
              }
              else if (stagedPkgRes.value !== null) {
                const depSpecs = extractManifestDependencySpecs(stagedPkgRes.value)
                if (depSpecs === null)
                  manifestProblems.push(`${pkgRel}: is not a valid JSON object`)
                else
                  loadedManifestDeps.set(importer, depSpecs)
              }
            }
            if (loadedManifestDeps.size > 0)
              importerManifestDeps = loadedManifestDeps
          }
          manifestProblems.push(
            ...checkManifestChange(
              manifestPath,
              pair.value.before,
              pair.value.after,
              {
                ...(options.allowManifestScriptsChange ? { allowScriptsChange: true } : {}),
                ...(workspacePackageNames ? { workspacePackageNames } : {}),
                ...(importerManifestDeps ? { importerManifestDeps } : {}),
                ...(workspaceConfig ? { workspaceConfig } : {}),
              },
            ),
          )
        }
        // When a patch changes dependencies/overrides in package.json without updating its governing lockfile,
        // validate that lockfile against the staged package.json specifiers, overrides, and workspace config.
        for (const changed of changedDepManifests) {
          const depSpecs = extractManifestDependencySpecs(changed.after)
          if (!depSpecs)
            continue
          const pkgDir = changed.path.includes('/') ? changed.path.slice(0, changed.path.lastIndexOf('/')) : ''
          const ancestorDirs: string[] = []
          let cur = pkgDir
          while (true) {
            ancestorDirs.push(cur)
            if (cur === '')
              break
            const slash = cur.lastIndexOf('/')
            cur = slash === -1 ? '' : cur.slice(0, slash)
          }
          for (const lockDir of ancestorDirs) {
            const importerKey = lockDir === ''
              ? (pkgDir || '.')
              : (pkgDir === lockDir ? '.' : pkgDir.slice(lockDir.length + 1))
            let npmShrinkwrapActive = false
            for (const lockName of ['pnpm-lock.yaml', 'npm-shrinkwrap.json', 'package-lock.json'] as const) {
              if (lockName === 'package-lock.json' && npmShrinkwrapActive)
                continue
              const lockPath = lockDir ? `${lockDir}/${lockName}` : lockName
              if (validatedLockfiles.has(lockPath)) {
                if (lockName === 'npm-shrinkwrap.json')
                  npmShrinkwrapActive = true
                continue
              }
              const lockRes = await readGitBlobOrMissing(`:${lockPath}`, 16 * 1024 * 1024)
              if (lockRes._tag === 'Err') {
                manifestProblems.push(`${lockPath}: failed to read staged lockfile (${lockRes.error})`)
                continue
              }
              const lockText = lockRes.value
              if (lockText === null)
                continue
              if (lockName === 'npm-shrinkwrap.json')
                npmShrinkwrapActive = true
              const isPnpmLock = lockName === 'pnpm-lock.yaml'
              const lockImporters = isPnpmLock
                ? extractLockfileBaselineImporters(lockText)
                : extractNpmLockfileBaselineImporters(lockText)
              const inLockfile = lockImporters.includes(importerKey)
              let inWorkspace = importerKey === '.'
              if (!inLockfile && !inWorkspace) {
                const wsPatterns = await readStagedWorkspacePatterns(lockDir, isPnpmLock)
                if (wsPatterns !== null && matchWorkspaceMember(importerKey, wsPatterns))
                  inWorkspace = true
              }
              if (!inLockfile && !inWorkspace)
                continue
              const depsMap = new Map<string, ManifestDependencySpecs>([[importerKey, depSpecs]])
              if (importerKey !== '.') {
                const rootPkgPath = lockDir ? `${lockDir}/package.json` : 'package.json'
                const rootPkgRes = await readGitBlobOrMissing(`:${rootPkgPath}`)
                if (rootPkgRes._tag === 'Err') {
                  manifestProblems.push(`${rootPkgPath}: failed to read staged root manifest (${rootPkgRes.error})`)
                }
                else if (rootPkgRes.value !== null) {
                  const rootSpecs = extractManifestDependencySpecs(rootPkgRes.value)
                  if (rootSpecs)
                    depsMap.set('.', rootSpecs)
                }
              }
              const wsConfig = isPnpmLock ? await readStagedWorkspaceConfig(lockDir) : undefined
              manifestProblems.push(...checkManifestChange(lockPath, lockText, lockText, {
                importerManifestDeps: depsMap,
                ...(wsConfig ? { workspaceConfig: wsConfig } : {}),
              }))
            }
          }
        }
        // When a patch changes packages, overrides, or catalogs in pnpm-workspace.yaml without updating
        // pnpm-lock.yaml, validate the governing pnpm-lock.yaml against the staged workspace config and members.
        for (const changedWs of changedWorkspaceConfigs) {
          const wsConfig = extractWorkspaceLockfileConfig(changedWs.after)
          if (!wsConfig)
            continue
          const wsDir = changedWs.path.includes('/') ? changedWs.path.slice(0, changedWs.path.lastIndexOf('/')) : ''
          const lockPath = wsDir ? `${wsDir}/pnpm-lock.yaml` : 'pnpm-lock.yaml'
          if (validatedLockfiles.has(lockPath))
            continue
          const lockRes = await readGitBlobOrMissing(`:${lockPath}`, 16 * 1024 * 1024)
          if (lockRes._tag === 'Err') {
            manifestProblems.push(`${lockPath}: failed to read staged lockfile (${lockRes.error})`)
            continue
          }
          if (lockRes.value === null)
            continue
          const wsDepsMap = new Map<string, ManifestDependencySpecs>()
          const wsPatterns = extractPnpmWorkspacePatterns(changedWs.after)
          const wsImporters = new Set<string>(['.'])
          if (wsPatterns !== null) {
            for (const imp of discoverWorkspaceImporters(wsDir, wsPatterns, stagedTreeWithAliases, stagedSymlinks))
              wsImporters.add(imp)
          }
          for (const imp of wsImporters) {
            const pkgPath = imp === '.'
              ? (wsDir ? `${wsDir}/package.json` : 'package.json')
              : posixPath.normalize(wsDir ? `${wsDir}/${imp}/package.json` : `${imp}/package.json`)
            const pkgRes = await readGitBlobOrMissing(`:${pkgPath}`)
            if (pkgRes._tag === 'Err') {
              manifestProblems.push(`${pkgPath}: failed to read staged workspace manifest (${pkgRes.error})`)
            }
            else if (pkgRes.value !== null) {
              const specs = extractManifestDependencySpecs(pkgRes.value)
              if (specs)
                wsDepsMap.set(imp, specs)
            }
          }
          manifestProblems.push(...checkManifestChange(lockPath, lockRes.value, lockRes.value, {
            workspaceConfig: wsConfig,
            ...(wsDepsMap.size > 0 ? { importerManifestDeps: wsDepsMap } : {}),
          }))
        }
      }
      if (manifestProblems.length > 0) {
        await runGit(['reset', '--hard', 'HEAD'], options.workspaceDir!)
        return err({
          _tag: 'Authorization',
          message: `Staged patch violates manifest guard: ${manifestProblems.join('; ')}.`,
        })
      }
    }
    return ok(undefined)
  }

  const commitAndPush = async (targetBranch: string, expectedRemoteSha?: string): Promise<Result<void, TaskFailure>> => {
    const committed = await runGit(
      ['-c', `user.name=${gitName}`, '-c', `user.email=${gitEmail}`, 'commit', '-m', safeTitle],
      options.workspaceDir!,
    )
    if (committed._tag === 'Err')
      return committed

    const leaseArg = expectedRemoteSha !== undefined
      ? `--force-with-lease=refs/heads/${targetBranch}:${expectedRemoteSha}`
      : '--force-with-lease'
    const pushed = await runGit(
      ['push', leaseArg, 'origin', `HEAD:refs/heads/${targetBranch}`],
      options.workspaceDir!,
    )
    if (pushed._tag === 'Err')
      return pushed

    return ok(undefined)
  }

  type PatchPushPlan
    = | { _tag: 'Push', expectedRemoteSha?: string }
      | { _tag: 'ReuseExistingCommit', remoteSha: string }

  const applyCommitAndPush = async (
    targetBranch: string,
    expectedRemoteShaOrPlan?: string | (() => Promise<Result<PatchPushPlan, TaskFailure>>),
  ): Promise<Result<{ reusedRemoteSha?: string }, TaskFailure>> => {
    const stagedResult = await applyAndStage()
    if (stagedResult._tag === 'Err')
      return stagedResult
    if (typeof expectedRemoteShaOrPlan === 'function') {
      const planRes = await expectedRemoteShaOrPlan()
      if (planRes._tag === 'Err') {
        await runGit(['reset', '--hard', 'HEAD'], options.workspaceDir!)
        return planRes
      }
      if (planRes.value._tag === 'ReuseExistingCommit') {
        const expectedSha = planRes.value.remoteSha.toLowerCase()
        await runGit(['reset', '--hard', 'HEAD'], options.workspaceDir!)
        const fetchedExisting = await runGit(
          ['fetch', 'origin', `refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`],
          options.workspaceDir!,
        )
        if (fetchedExisting._tag === 'Err')
          return fetchedExisting
        const fetchedTip = await runGit(
          ['rev-parse', '--verify', `refs/remotes/origin/${targetBranch}^{commit}`],
          options.workspaceDir!,
        )
        if (fetchedTip._tag === 'Err' || fetchedTip.value.trim().toLowerCase() !== expectedSha) {
          return err({
            _tag: 'Permanent',
            message: `Remote branch "${targetBranch}" moved concurrently before PR creation; aborting retry.`,
          })
        }
        const checkedOut = await runGit(['checkout', '-B', targetBranch, expectedSha], options.workspaceDir!)
        if (checkedOut._tag === 'Err')
          return checkedOut
        const checkedHead = await runGit(['rev-parse', '--verify', 'HEAD^{commit}'], options.workspaceDir!)
        if (checkedHead._tag === 'Err' || checkedHead.value.trim().toLowerCase() !== expectedSha) {
          return err({
            _tag: 'Permanent',
            message: `Failed to verify checked-out commit for "${targetBranch}".`,
          })
        }
        return ok({ reusedRemoteSha: expectedSha })
      }
      const pushed = await commitAndPush(targetBranch, planRes.value.expectedRemoteSha)
      return pushed._tag === 'Err' ? pushed : ok({})
    }
    const pushed = await commitAndPush(targetBranch, expectedRemoteShaOrPlan)
    return pushed._tag === 'Err' ? pushed : ok({})
  }

  if (proposal.targetPrNumber !== undefined && options.allowPushToPrBranch === true) {
    const prRes = await github.request('contents_write', `${repoPath}/pulls/${proposal.targetPrNumber}`, { signal })
    if (prRes._tag === 'Err')
      return prRes
    const prObj = githubObject(prRes.value.data)
    if (!prObj) {
      return err({
        _tag: 'Permanent',
        message: `GitHub returned an invalid pull request payload for PR #${proposal.targetPrNumber}.`,
      })
    }
    if (prObj.state !== 'open') {
      return err({
        _tag: 'Permanent',
        message: `Cannot push patch to PR #${proposal.targetPrNumber}: pull request is not open.`,
      })
    }
    const headObj = githubObject(prObj.head)
    const headRepoObj = githubObject(headObj?.repo)
    const headRepoFullName = typeof headRepoObj?.full_name === 'string' ? headRepoObj.full_name.trim() : ''
    if (headRepoFullName.toLowerCase() !== options.repository.toLowerCase()) {
      return err({
        _tag: 'Authorization',
        message: `Cannot push patch to PR #${proposal.targetPrNumber}: fork pull requests cannot be pushed to.`,
      })
    }
    const headRef = typeof headObj?.ref === 'string' ? headObj.ref.trim() : ''
    const prBaseObj = githubObject(prObj.base)
    const prBaseRef = typeof prBaseObj?.ref === 'string' ? normalizeBaseBranch(prBaseObj.ref) : undefined
    const forbiddenBranches = new Set(
      ['main', 'master', baseBranch, prBaseRef]
        .filter((ref): ref is string => Boolean(ref))
        .map(ref => ref.toLowerCase()),
    )
    if (!headRef || headRef.startsWith('-') || headRef.includes('..') || /\s/.test(headRef)) {
      return err({
        _tag: 'Authorization',
        message: `Cannot push patch to PR #${proposal.targetPrNumber}: invalid head branch ref.`,
      })
    }
    if (forbiddenBranches.has(headRef.toLowerCase())) {
      return err({
        _tag: 'Authorization',
        message: `Cannot push patch to PR #${proposal.targetPrNumber}: refusing to push directly to protected branch "${headRef}".`,
      })
    }

    const fetched = await runGit(
      ['fetch', 'origin', `refs/heads/${headRef}:refs/remotes/origin/${headRef}`],
      options.workspaceDir,
    )
    if (fetched._tag === 'Err')
      return fetched

    const pinnedTargetSha = options.verifiedBaseCommits?.get(headRef)
    let checkoutTarget = `origin/${headRef}`
    if (pinnedTargetSha) {
      const remoteHeadSha = await runGit(['rev-parse', '--verify', `refs/remotes/origin/${headRef}^{commit}`], options.workspaceDir)
      if (remoteHeadSha._tag === 'Err' || remoteHeadSha.value.trim() !== pinnedTargetSha) {
        return err({
          _tag: 'Permanent',
          message: `PR #${proposal.targetPrNumber} head branch "${headRef}" moved since verification; aborting direct push.`,
        })
      }
      checkoutTarget = pinnedTargetSha
    }

    const checkout = await runGit(['checkout', '-B', headRef, checkoutTarget], options.workspaceDir)
    if (checkout._tag === 'Err')
      return checkout

    const pushedResult = await applyCommitAndPush(headRef, pinnedTargetSha)
    if (pushedResult._tag === 'Err')
      return pushedResult

    publishedLocalBranches.add(headRef)

    const url = typeof prObj.html_url === 'string' ? prObj.html_url : undefined
    return ok({
      type: 'propose_patch',
      branch: headRef,
      prNumber: proposal.targetPrNumber,
      ...(url ? { url } : {}),
      created: false,
      draft: Boolean(prObj.draft),
      pushedToPrBranch: true,
    })
  }

  const branchName = resolvePatchBranchName(proposal.branchName, proposal.title, options.jobId)
  const rawBaseBranch = proposal.baseBranch?.trim()
  if (rawBaseBranch !== undefined && !isValidGitBranchRef(rawBaseBranch)) {
    return err({
      _tag: 'Configuration',
      message: `Invalid propose_patch baseBranch ref: "${rawBaseBranch}".`,
    })
  }

  const checkoutBranchFromBase = async (targetBaseBranch: string): Promise<Result<void, TaskFailure>> => {
    if (!isValidGitBranchRef(targetBaseBranch)) {
      return err({
        _tag: 'Configuration',
        message: `Invalid propose_patch baseBranch ref: "${targetBaseBranch}".`,
      })
    }
    if (branchName.toLowerCase() === targetBaseBranch.toLowerCase()) {
      return err({
        _tag: 'Configuration',
        message: `propose_patch branchName "${branchName}" cannot equal baseBranch "${targetBaseBranch}".`,
      })
    }
    let checkoutArgs: string[]
    if (targetBaseBranch === baseBranch) {
      if (options.baseRef) {
        checkoutArgs = ['checkout', '-B', branchName, options.baseRef]
      }
      else if (publishedLocalBranches.size > 0) {
        const localDefaultRef = await runGit(
          ['rev-parse', '--verify', '--quiet', `refs/heads/${baseBranch}`],
          options.workspaceDir!,
        )
        checkoutArgs = localDefaultRef._tag === 'Ok'
          ? ['checkout', '-B', branchName, `refs/heads/${baseBranch}`]
          : ['checkout', '-B', branchName]
      }
      else {
        checkoutArgs = ['checkout', '-B', branchName]
      }
    }
    else if (publishedLocalBranches.has(targetBaseBranch)) {
      checkoutArgs = ['checkout', '-B', branchName, `refs/heads/${targetBaseBranch}`]
    }
    else {
      const verifiedBaseSha = options.verifiedBaseCommits?.get(targetBaseBranch)
      if (verifiedBaseSha) {
        const verifiedCommit = await runGit(
          ['rev-parse', '--verify', '--quiet', `${verifiedBaseSha}^{commit}`],
          options.workspaceDir!,
        )
        if (verifiedCommit._tag === 'Err') {
          return err({
            _tag: 'Permanent',
            message: `Verified base commit "${verifiedBaseSha}" for baseBranch "${targetBaseBranch}" is no longer available locally.`,
          })
        }
        checkoutArgs = ['checkout', '-B', branchName, verifiedBaseSha]
      }
      else {
        const fetchedBase = await runGit(
          ['fetch', 'origin', `refs/heads/${targetBaseBranch}:refs/remotes/origin/${targetBaseBranch}`],
          options.workspaceDir!,
        )
        if (fetchedBase._tag === 'Ok') {
          checkoutArgs = ['checkout', '-B', branchName, `refs/remotes/origin/${targetBaseBranch}`]
        }
        else {
          const remoteTrackingRef = await runGit(
            ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${targetBaseBranch}`],
            options.workspaceDir!,
          )
          if (remoteTrackingRef._tag === 'Ok') {
            checkoutArgs = ['checkout', '-B', branchName, `refs/remotes/origin/${targetBaseBranch}`]
          }
          else {
            const localBaseRef = await runGit(
              ['rev-parse', '--verify', '--quiet', `refs/heads/${targetBaseBranch}`],
              options.workspaceDir!,
            )
            if (localBaseRef._tag === 'Ok')
              checkoutArgs = ['checkout', '-B', branchName, `refs/heads/${targetBaseBranch}`]
            else
              return fetchedBase
          }
        }
      }
    }
    const checkoutRes = await runGit(checkoutArgs, options.workspaceDir!)
    return checkoutRes._tag === 'Err' ? checkoutRes : ok(undefined)
  }

  const lookupExistingOpenPr = async (): Promise<Result<Record<string, unknown> | undefined, TaskFailure>> => {
    const existingPrs = await github.paginate(
      'contents_write',
      `${repoPath}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branchName}`)}&per_page=100`,
      { maxPages: MAX_STATE_ISSUE_PAGES, requireArray: true, signal },
    )
    if (existingPrs._tag === 'Err')
      return existingPrs
    if (existingPrs.value.truncated) {
      return err({
        _tag: 'Permanent',
        message: `Open pull request lookup for branch "${branchName}" was truncated after ${MAX_STATE_ISSUE_PAGES} pages; refusing to overwrite branch.`,
      })
    }
    const openPrs = existingPrs.value.items
      .map(githubObject)
      .filter((item): item is Record<string, unknown> => item !== null && githubId(item.number))
    if (openPrs.length === 0)
      return ok(undefined)
    const trustOptions = await ctx.resolveTrustOptions(signal)
    const unauthorized = openPrs.find(pr => !isAuthorizedExistingPatchPr(pr, {
      repository: options.repository,
      branchName,
    }, trustOptions))
    if (unauthorized && githubId(unauthorized.number)) {
      return err({
        _tag: 'Authorization',
        message: `Refusing to replace branch "${branchName}" on existing open PR #${unauthorized.number}: pull request is not owned by Pulldemon. Set targetPrNumber with allowPushToPrBranch to append commits on top of an allowlisted PR head.`,
      })
    }
    return ok(openPrs[0])
  }

  if (branchName.toLowerCase() === baseBranch.toLowerCase()) {
    return err({
      _tag: 'Configuration',
      message: `propose_patch branchName "${branchName}" cannot equal baseBranch "${baseBranch}".`,
    })
  }

  let effectiveBaseBranch = rawBaseBranch !== undefined
    ? (publishedLocalBranches.has(rawBaseBranch)
        ? rawBaseBranch
        : (publishedBranchAliases.get(rawBaseBranch) ?? rawBaseBranch))
    : baseBranch

  const lookupRemoteBranchRef = async (): Promise<Result<string, TaskFailure>> => {
    const encodedRefPath = branchName.split('/').map(encodeURIComponent).join('/')
    const refRes = await github.request('contents_write', `${repoPath}/git/ref/heads/${encodedRefPath}`, { signal })
    if (refRes._tag === 'Err') {
      if (refRes.error.status === 404)
        return ok('')
      return refRes
    }
    const refObj = githubObject(refRes.value.data)
    const objectObj = githubObject(refObj?.object)
    const sha = typeof objectObj?.sha === 'string' ? objectObj.sha.trim() : ''
    return ok(/^[0-9a-f]{40}$/i.test(sha) ? sha : '')
  }

  const resolvePinnedPushPlan = async (
    initialRemoteRefRes: Result<string, TaskFailure>,
    pr: Record<string, unknown> | undefined,
  ): Promise<Result<PatchPushPlan, TaskFailure>> => {
    if (initialRemoteRefRes._tag === 'Err')
      return initialRemoteRefRes
    if (pr) {
      const headObj = githubObject(pr.head)
      const sha = typeof headObj?.sha === 'string' ? headObj.sha.trim() : ''
      const existingPrHeadSha = /^[0-9a-f]{40}$/i.test(sha) ? sha : undefined
      if (existingPrHeadSha !== undefined) {
        if (initialRemoteRefRes.value === '') {
          return err({
            _tag: 'Permanent',
            message: `Remote branch "${branchName}" appeared concurrently after ref lookup; aborting push.`,
          })
        }
        if (initialRemoteRefRes.value.toLowerCase() !== existingPrHeadSha.toLowerCase()) {
          return err({
            _tag: 'Permanent',
            message: `Remote branch "${branchName}" head moved concurrently (${initialRemoteRefRes.value.slice(0, 7)} -> ${existingPrHeadSha.slice(0, 7)}); aborting push.`,
          })
        }
      }
      // Re-verify open PR ownership immediately before pushing to minimize the post-staging race window.
      const recheckRes = await lookupExistingOpenPr()
      if (recheckRes._tag === 'Err')
        return recheckRes
      const recheckedHeadObj = recheckRes.value ? githubObject(recheckRes.value.head) : null
      const recheckedSha = typeof recheckedHeadObj?.sha === 'string' ? recheckedHeadObj.sha.trim() : ''
      if (existingPrHeadSha !== undefined && recheckedSha.toLowerCase() !== existingPrHeadSha.toLowerCase()) {
        return err({
          _tag: 'Permanent',
          message: `Remote branch "${branchName}" head moved before push (${existingPrHeadSha.slice(0, 7)} -> ${recheckedSha.slice(0, 7) || 'unknown'}); aborting push.`,
        })
      }
      return ok({ _tag: 'Push', ...(existingPrHeadSha !== undefined ? { expectedRemoteSha: existingPrHeadSha } : {}) })
    }
    if (initialRemoteRefRes.value === '')
      return ok({ _tag: 'Push', expectedRemoteSha: '' })

    // An existing remote branch has no open PR: only resume PR creation without force-pushing
    // when the remote commit's tree and sole parent exactly match our verified staged patch.
    const [stagedTreeRes, localHeadRes, remoteCommitRes] = await Promise.all([
      runGit(['write-tree'], options.workspaceDir!),
      runGit(['rev-parse', '--verify', 'HEAD^{commit}'], options.workspaceDir!),
      github.request('contents_write', `${repoPath}/git/commits/${initialRemoteRefRes.value}`, { signal }),
    ])
    if (stagedTreeRes._tag === 'Ok' && localHeadRes._tag === 'Ok' && remoteCommitRes._tag === 'Ok') {
      const stagedTree = stagedTreeRes.value.trim().toLowerCase()
      const localBaseSha = localHeadRes.value.trim().toLowerCase()
      const commitObj = githubObject(remoteCommitRes.value.data)
      const treeObj = githubObject(commitObj?.tree)
      const remoteTree = typeof treeObj?.sha === 'string' ? treeObj.sha.trim().toLowerCase() : ''
      const remoteParents = Array.isArray(commitObj?.parents)
        ? commitObj.parents
            .map(p => githubObject(p))
            .map(p => typeof p?.sha === 'string' ? p.sha.trim().toLowerCase() : '')
            .filter(sha => /^[0-9a-f]{40}$/.test(sha))
        : []
      if (
        /^[0-9a-f]{40}$/.test(stagedTree)
        && /^[0-9a-f]{40}$/.test(localBaseSha)
        && remoteTree === stagedTree
        && remoteParents.length === 1
        && remoteParents[0] === localBaseSha
      ) {
        return ok({ _tag: 'ReuseExistingCommit', remoteSha: initialRemoteRefRes.value })
      }
    }
    return err({
      _tag: 'Permanent',
      message: `Remote branch "${branchName}" already exists with no open PR and does not match the verified patch; refusing to overwrite.`,
    })
  }

  let existingPr: Record<string, unknown> | undefined
  let reusedRemoteSha: string | undefined
  if (rawBaseBranch !== undefined) {
    const initialRemoteRefRes = await lookupRemoteBranchRef()
    const lookupRes = await lookupExistingOpenPr()
    if (lookupRes._tag === 'Err')
      return lookupRes
    existingPr = lookupRes.value
    const checkedOut = await checkoutBranchFromBase(effectiveBaseBranch)
    if (checkedOut._tag === 'Err')
      return checkedOut
    const pushedResult = await applyCommitAndPush(branchName, () => resolvePinnedPushPlan(initialRemoteRefRes, existingPr))
    if (pushedResult._tag === 'Err')
      return pushedResult
    reusedRemoteSha = pushedResult.value.reusedRemoteSha
  }
  else {
    const initialRemoteRefRes = await lookupRemoteBranchRef()
    const lookupRes = await lookupExistingOpenPr()
    if (lookupRes._tag === 'Err')
      return lookupRes
    existingPr = lookupRes.value
    const existingBaseObj = existingPr ? githubObject(existingPr.base) : null
    const existingPrBaseRef = typeof existingBaseObj?.ref === 'string' && isValidGitBranchRef(existingBaseObj.ref.trim())
      ? existingBaseObj.ref.trim()
      : undefined
    const verifiedExpectedBase = options.verifiedExpectedBaseBranches?.get(branchName)
    const observedBase = existingPrBaseRef ?? baseBranch
    if (verifiedExpectedBase !== undefined && observedBase !== verifiedExpectedBase) {
      return err({
        _tag: 'Permanent',
        message: `PR base branch for "${branchName}" changed from verified "${verifiedExpectedBase}" to "${observedBase}"; aborting publish.`,
      })
    }
    if (existingPrBaseRef && existingPrBaseRef !== effectiveBaseBranch)
      effectiveBaseBranch = existingPrBaseRef

    const checkedOut = await checkoutBranchFromBase(effectiveBaseBranch)
    if (checkedOut._tag === 'Err')
      return checkedOut
    const pushedResult = await applyCommitAndPush(branchName, () => resolvePinnedPushPlan(initialRemoteRefRes, existingPr))
    if (pushedResult._tag === 'Err')
      return pushedResult
    reusedRemoteSha = pushedResult.value.reusedRemoteSha
  }

  publishedLocalBranches.add(branchName)
  if (proposal.branchName?.trim() && proposal.branchName.trim() !== branchName)
    publishedBranchAliases.set(proposal.branchName.trim(), branchName)

  const patchMarker = formatPatchMarker(options.repository, branchName)
  const rawDisclosure = options.identity?.disclosure
    ?? (options.policyUrl ? formatPrPatchDisclosure({ policyUrl: options.policyUrl }) : undefined)
  const effectiveDisclosure = rawDisclosure
    ? redactSecrets(rawDisclosure, options.privateDetails ? { privateDetails: options.privateDetails } : {})
    : undefined
  const body = decorateBody(safeBody, [patchMarker, marker], effectiveDisclosure)
  const draft = proposal.draft ?? true

  if (existingPr && githubId(existingPr.number)) {
    const updated = await github.request('contents_write', `${repoPath}/pulls/${existingPr.number}`, {
      method: 'PATCH',
      body: {
        title: safeTitle,
        body,
        ...(rawBaseBranch !== undefined ? { base: effectiveBaseBranch } : {}),
      },
      signal,
    })
    if (updated._tag === 'Err')
      return updated
    const obj = githubObject(updated.value.data)
    const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
    const isDraft = typeof obj?.draft === 'boolean' ? obj.draft : draft
    return ok({
      type: 'propose_patch',
      branch: branchName,
      baseBranch: effectiveBaseBranch,
      prNumber: existingPr.number,
      ...(url ? { url } : {}),
      created: false,
      draft: isDraft,
    })
  }

  const opened = await github.request('contents_write', `${repoPath}/pulls`, {
    method: 'POST',
    body: {
      title: safeTitle,
      body,
      head: branchName,
      base: effectiveBaseBranch,
      draft,
    },
    signal,
  })
  if (opened._tag === 'Err')
    return opened
  const obj = githubObject(opened.value.data)
  const prNumber = githubId(obj?.number) ? obj.number : 0
  if (reusedRemoteSha !== undefined) {
    const createdHeadObj = githubObject(obj?.head)
    const createdHeadSha = typeof createdHeadObj?.sha === 'string' ? createdHeadObj.sha.trim().toLowerCase() : ''
    if (createdHeadSha !== reusedRemoteSha) {
      let cleanupNote = 'no PR cleanup required'
      if (prNumber > 0) {
        const closeRes = await github.request('contents_write', `${repoPath}/pulls/${prNumber}`, {
          method: 'PATCH',
          body: { state: 'closed' },
          signal,
        })
        cleanupNote = closeRes._tag === 'Ok'
          ? `closed PR #${prNumber}`
          : `failed to close PR #${prNumber} (${closeRes.error.message})`
      }
      return err({
        _tag: 'Permanent',
        message: `Created PR #${prNumber} head (${createdHeadSha ? createdHeadSha.slice(0, 7) : 'unknown'}) did not match verified commit ${reusedRemoteSha.slice(0, 7)}; ${cleanupNote}.`,
      })
    }
  }
  const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
  return ok({
    type: 'propose_patch',
    branch: branchName,
    baseBranch: effectiveBaseBranch,
    prNumber,
    ...(url ? { url } : {}),
    created: true,
    draft,
  })
}
