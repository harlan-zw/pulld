import type { HeadCheckRunInput, HeadCommitStatusInput, RequiredCheckSpec, RequiredContextsRead } from './action/router.ts'
import type { CommitSource } from './commit-download.ts'
import type { OpenThread, ThreadsToCheck } from './core/follow.ts'
import type { ReportedChecks, ReviewOutcome, ReviewReport } from './core/render.ts'
import type { TerminalReview } from './core/terminal.ts'
import type { ReviewTurn } from './drivers/review.ts'
import type { AgentDriver, DriverRunContext } from './drivers/types.ts'
import type { ReviewBranding } from './license.ts'
import type { ReadCommand } from './local-origin.ts'
import type { OnboardExecFn, OnboardExecOptions } from './onboard.ts'
import type { ClassifierMode, ClassifierPolicyDecision } from './presets/classifier.ts'
import type { MergeRiskFloorResult, PullRequestFile } from './presets/merge-risk.ts'
import type { PresetBucket } from './presets/policy.ts'
import type { CiEvidenceStatus, PullRequestAssessment } from './presets/scoring.ts'
import type { DaemonProfile } from './profile.ts'
import type {
  AgentBackend,
  ConcreteAgentBackend,
  JobSpec,
  PriorCheck,
  ReviewFindingProposal,
  ThreadCheck,
} from './protocol.ts'
import type { PublishedReviewComment } from './pull-request-comment.ts'
import type { PolicyFileReader } from './repo-policy.ts'
import type { PartialReview, ReviewRiskFlag } from './review-format.ts'
import type { ReviewTracker } from './review-progress.ts'
import type { PreparedSandbox } from './sandbox.ts'
import type { ReviewedChange } from './trust.ts'
import type { JsonObject, Result, TaskFailure, Usage } from './types.ts'
import { Buffer } from 'node:buffer'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, posix, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { computeHeadCiAssessment, extractEffectivePreviousHeadline, hasBlockingReviewOutcome } from './action/router.ts'
import { MAX_RULE_FILE_CHARS, MAX_TOTAL_RULE_CHARS, PROMPT_RULE_FILES } from './base-rules.ts'
import { renewClaudeLogin } from './claude-readiness.ts'
import { downloadCommit, findCommitInCheckout } from './commit-download.ts'
import { isOwnFailure, leaveOutOptional, reportChecks } from './core/checks.ts'
import { confirmLines, EARLIER_CHECK_SYSTEM_PROMPT, earlierCheckPrompt, NEW_FINDINGS_FILE, newFindingsContext, SHORT_ID_CHARS } from './core/earlier-check.ts'
import { FOLLOW_INSTRUCTION, settleThreads, threadContext, threadsToCheck } from './core/follow.ts'
import { agentName, FOLLOW_FAILED, renderReview, renderReviewLabel, reviewOutcome } from './core/render.ts'
import { buildReviewReport } from './core/report.ts'
import { blocksMerge, rememberChecks } from './core/result.ts'
import { isUncheckedBlocker, openProblems, PRIOR_CHECK_INSTRUCTION, priorFindingContext, settleProblems } from './core/settle.ts'
import { renderTerminalReview } from './core/terminal.ts'
import { isSensitiveCredentialPath } from './credential-path.ts'
import { isEarlyEnd } from './drivers/claude-code-review.ts'
import { buildDriverSystemPrompt } from './drivers/index.ts'
import { mergeUsage, runReviewTurn } from './drivers/review.ts'
import { readSafeWorkspaceTextFile } from './drivers/workspace-file.ts'
import { GIT_DIFF_NAMES, GIT_DIFF_PATCH, gitDiffEnvironment, readGeneratedMarks } from './git-diff.ts'
import { withExplicitGitFolders } from './git-folders.ts'
import { githubObject } from './github-auth.ts'
import { readGitHubCliLogin } from './github-server.ts'
import { hasGitHubPullRequestBinaryFile, mapGitHubPullRequestFiles } from './github.ts'
import { licenseWarning, resolvePulldLicense, reviewBranding } from './license.ts'
import { detectLocalSandbox, findClaudeLogin, formatCannotReview, localProfilePath, probeLocalReview, providerCredential, quoteForShell, watchClaudeLogin } from './local-readiness.ts'
import { findMacLogin } from './mac-login.ts'
import { PROVIDER_TIER_MODELS } from './model-tier.ts'
import { isResultUnconfirmed, takePartialMark } from './partial-review.ts'
import { buildFourAxisClassifierPrompt, evaluateClassifierPolicy, resolveReviewClassification } from './presets/classifier.ts'
import { evaluateMergeRiskFloor } from './presets/merge-risk.ts'
import { isPresetBucket } from './presets/policy.ts'
import {
  assessPullRequest,
  hasAdvisoryFindingRisk,
  isBlockingFinding,
  resolvePullRequestValue,
} from './presets/scoring.ts'
import { mergeFindingsPreferringStricter, shouldRunDedicatedSecurityPass } from './presets/security.ts'
import { loadDaemonProfile } from './profile.ts'
import { MAX_SNAPSHOT_BYTES } from './protocol.ts'
import { readRenames, recallProblems } from './publisher/earlier.ts'
import { publishReviewComment, readReviewComment } from './pull-request-comment.ts'
import { collectPullThreads } from './pull-request-threads.ts'
import { describeUnknownSettings, loadEffectiveRepoPulldConfigFromReader } from './repo-policy.ts'
import { reviewContext } from './review-context.ts'
import { checkPatchReads, isBuiltFile, isGeneratedPath, LARGE_DIFF_CHARS, readingOrder, readReviewDiff, splitDiffFiles } from './review-diff.ts'
import {
  canonicalReview,
  describePartialReview,
  describeUnprovenRead,
  describeUnreadFiles,
  extractReviewedSha,
  GITHUB_BODY_LIMIT,
  isListedFollowUpFinding,
  labelBrand,
  labelFooter,
  NOT_CLEARED_LINE,
  patchReleaseReviewFlag,
  plural,
  programName,
  readFinishedReview,
  UNCHECKED_PROBLEM_LABEL,
} from './review-format.ts'
import { PROVIDER_LABELS, reviewTimeLimit, trackReview } from './review-progress.ts'
import { inspectTarArchiveSafety, MAX_SNAPSHOT_ENTRIES, MAX_SNAPSHOT_UNCOMPRESSED_BYTES, prepareJobSandbox } from './sandbox.ts'
import { neutralizeGitHubMarkdown, proxyLogins, redactSecrets, scrubProposal } from './scrubber.ts'
import { buildStrippedSnapshot, isReviewInstructionPath, isStrippedSnapshotPath, MAX_SNAPSHOT_FILE_BYTES } from './snapshot.ts'
import { readAccountId, readLocalChange, readPullRequestChange, readReviewMachine, readTrustedPerson } from './trust-facts.ts'
import { decideProviderAccess } from './trust.ts'
import { err, isPlainObject, ok } from './types.ts'

const execFileAsync = promisify(execFile)

const MAX_COMMIT_LINK_STEPS = 5
const LOCAL_EXEC_TIMEOUT_MS = 30_000
const MAX_EXEC_OUTPUT_CHARS = 512 * 1024
/** A change is read whole first, so that the files which do not fit can be chosen and named. */
const MAX_CHANGE_CHARS = 32 * 1024 * 1024
const MAX_PATCH_CHARS = 512 * 1024
const TOO_LONG_TO_READ = 'The change is too long to read in full.'
const LOCAL_BRANCH_SYNTHETIC_PR_NUMBER = 1
const MAX_CI_API_PAGES = 10
const CI_API_PAGE_SIZE = 100
const GITHUB_COMPARE_MAX_FILES = 300
const MAX_PR_FILES_PAGES = 30
const PR_FILES_PAGE_SIZE = 100
const DIFF_ONLY_REASON = 'Pulldemon read only the diff, not the whole files.'
const COMMIT_SHA_40_PATTERN = /^[0-9a-f]{40}$/i

export { isSensitiveCredentialPath } from './credential-path.ts'

function unquoteGitDiffPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  return trimmed
}

function stripDiffPrefix(rawPath: string, prefix: 'a/' | 'b/'): string {
  const unquoted = unquoteGitDiffPath(rawPath)
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted
}

function extractDiffSectionPaths(section: string): string[] {
  const paths = new Set<string>()
  const lines = section.split('\n')
  const header = lines[0] ?? ''
  const gitHeaderMatch = /^diff --git (?:"([^"]+)"|(\S+)) (?:"([^"]+)"|(\S+))/.exec(header)
  if (gitHeaderMatch) {
    const rawOld = gitHeaderMatch[1] ?? gitHeaderMatch[2]
    const rawNew = gitHeaderMatch[3] ?? gitHeaderMatch[4]
    if (rawOld)
      paths.add(stripDiffPrefix(rawOld, 'a/'))
    if (rawNew)
      paths.add(stripDiffPrefix(rawNew, 'b/'))
  }
  for (let i = 1; i < Math.min(lines.length, 16); i++) {
    const line = lines[i] ?? ''
    if (line.startsWith('@@ '))
      break
    if (line.startsWith('rename from ')) {
      paths.add(unquoteGitDiffPath(line.slice('rename from '.length)))
    }
    else if (line.startsWith('rename to ')) {
      paths.add(unquoteGitDiffPath(line.slice('rename to '.length)))
    }
    else if (line.startsWith('--- ')) {
      const target = line.slice(4).trim()
      if (target && target !== '/dev/null')
        paths.add(stripDiffPrefix(target, 'a/'))
    }
    else if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim()
      if (target && target !== '/dev/null')
        paths.add(stripDiffPrefix(target, 'b/'))
    }
  }
  return [...paths]
}

/** Strips unified diff sections touching credential, private-key, or `.env*` files before building prompts/snapshots. */
export function stripCredentialDiffHunks(diffText: string): { sanitizedDiff: string, omittedPaths: string[] } {
  if (!diffText)
    return { sanitizedDiff: '', omittedPaths: [] }
  const normalized = diffText.replaceAll('\r\n', '\n')
  const sections = normalized.split(/(?=^diff --git )/m)
  const kept: string[] = []
  const omitted = new Set<string>()

  for (const section of sections) {
    if (!section.startsWith('diff --git ')) {
      kept.push(section)
      continue
    }
    const sectionPaths = extractDiffSectionPaths(section)
    const sensitivePaths = sectionPaths.filter(isSensitiveCredentialPath)
    if (sensitivePaths.length > 0) {
      for (const p of sensitivePaths)
        omitted.add(p)
      continue
    }
    kept.push(section)
  }

  return {
    sanitizedDiff: kept.join(''),
    omittedPaths: [...omitted],
  }
}

async function stripSensitiveCredentialFilesFromDir(rootDir: string, currentDir: string = rootDir): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true }).catch(() => null)
  if (!entries)
    return
  for (const entry of entries) {
    const absPath = join(currentDir, entry.name)
    const relPath = absPath.slice(rootDir.length + 1).replace(/\\/g, '/')
    if (isSensitiveCredentialPath(relPath)) {
      await rm(absPath, { recursive: true, force: true }).catch(() => {
        // Best-effort removal of credential artifact inside temp sandbox.
      })
      continue
    }
    if (entry.isDirectory())
      await stripSensitiveCredentialFilesFromDir(rootDir, absPath)
  }
}

/** Derives whether a GitHub pull request originates from a fork / cross-repository head. */
export function derivePullRequestIsFork(
  prObj: Record<string, unknown> | null,
  repository: string,
): boolean {
  if (!prObj)
    return false
  if (typeof prObj.isCrossRepository === 'boolean')
    return prObj.isCrossRepository
  const baseObj = githubObject(prObj.base)
  const headObj = githubObject(prObj.head)
  if (headObj && 'repo' in headObj && headObj.repo === null)
    return true
  const baseRepoObj = githubObject(baseObj?.repo)
  const headRepoObj = githubObject(headObj?.repo)
  const baseFullName = typeof baseRepoObj?.full_name === 'string' && baseRepoObj.full_name.trim().length > 0
    ? baseRepoObj.full_name.trim().toLowerCase()
    : repository.trim().toLowerCase()
  const headFullName = typeof headRepoObj?.full_name === 'string'
    ? headRepoObj.full_name.trim().toLowerCase()
    : ''
  if (headFullName.length > 0)
    return headFullName !== baseFullName
  const headLabel = typeof headObj?.label === 'string' ? headObj.label.trim() : ''
  const baseLabel = typeof baseObj?.label === 'string' ? baseObj.label.trim() : ''
  const headOwner = headLabel.includes(':') ? headLabel.slice(0, headLabel.indexOf(':')).toLowerCase() : ''
  const baseOwner = baseLabel.includes(':')
    ? baseLabel.slice(0, baseLabel.indexOf(':')).toLowerCase()
    : (baseFullName.split('/')[0] ?? '')
  if (headOwner && baseOwner)
    return headOwner !== baseOwner
  return false
}

export type ParsedReviewTarget
  = | { _tag: 'LocalDiff' }
    | { _tag: 'PullRequest', prNumber: number, repository?: string, hostname?: string }
    | { _tag: 'GitRef', ref: string }

export interface LocalReviewOptions {
  target?: string
  baseRef?: string
  prNumber?: number
  /** Also check the problems that other reviewers and people raised, until each one is gone. It never writes in their threads. */
  followProblems?: boolean
  collectThreads?: (url: string) => Promise<{ author: string, threads: OpenThread[] }>
  post?: boolean
  preset?: PresetBucket | string
  driver?: AgentBackend
  model?: string
  cwd?: string
  env?: NodeJS.ProcessEnv
  profilePath?: string
  profile?: DaemonProfile
  licenseKey?: string
  licensePublicKeyPem?: string
  drivers?: readonly AgentDriver[]
  exec?: OnboardExecFn
  platform?: NodeJS.Platform
  probeSandbox?: (command: string, args: string[]) => boolean
  /** Optional Bubblewrap availability override (probed automatically when omitted). */
  bwrapAvailable?: boolean
  /** Set by a program that starts reviews on its own, such as a watcher. */
  unattended?: boolean
  /** Explicitly opt out of required OS filesystem isolation when unavailable. */
  unsafeNoSandbox?: boolean
  /** Set false to skip running an isolated second security turn (withholds Ready when security pass is required). */
  dedicatedSecurityPass?: boolean
  signal?: AbortSignal
  onLog?: (line: string) => void
  /** Receives a line that the person must see before their code is sent. */
  onNotice?: (line: string) => void
  /** Receives a line for a person when the review starts, and then every few seconds. */
  onProgress?: (line: string) => void
}

export interface LocalReviewResult extends ReviewBranding {
  /** Additional context made available alongside the patch. */
  reviewContext?: string[]
  context?: 'commit' | 'working_tree' | 'diff_only'
  licenseWarning?: string
  /** Problems that did not stop the review. The CLI prints them on stderr. */
  warnings?: string[]
  /** Set when Claude finished, but its last words are new to this version. A newer version can know them. */
  updateHint?: string
  status: 'reviewed' | 'no_changes'
  targetLabel: string
  repository?: string
  prNumber?: number
  baseRef?: string
  baseSha?: string
  headSha?: string
  preset: string
  backend?: ConcreteAgentBackend
  model?: string
  ciStatus?: CiEvidenceStatus
  verdict: 'ready' | 'review' | 'blocked' | 'dismiss' | 'no_changes'
  /** What a person has to do: nothing, read or check something, fix problems, or read the rest. */
  outcome?: ReviewOutcome
  /** The facts behind the text. */
  report?: ReviewReport
  noTest?: boolean
  riskFlag?: ReviewRiskFlag
  /** Set when part of the answer could not be read. The verdict is never `ready` then. */
  partial?: PartialReview
  /** The change needs a separate security check. It did not run, because the first turn found problems to fix. */
  securityCheckSkipped?: true
  /** One sentence about work in this folder that no review saw. The report of a finished review has it too. */
  reading?: { leftOut?: string }
  summary: string
  worth?: number
  value?: number
  easeFloor?: number
  risk?: 'Contained' | 'Reviewable' | 'Sensitive'
  findings: ReviewFindingProposal[]
  blockingCount: number
  followUpCount: number
  /** The agent provider ran its own review. It gives no confidence, so never show one. */
  ownReview?: true
  floor?: MergeRiskFloorResult
  assessment?: PullRequestAssessment
  usage?: Usage
  renderedMarkdown: string
  postedUrl?: string
  postAction?: PublishedReviewComment['action']
  /** Why `--post` could not publish this finished review. */
  postError?: string
  /** The posted comment still blocks for an earlier review, because this review did not cover the whole change. */
  keepsBlocker?: boolean
}

const PR_PATH_PATTERN = /^\/([a-z0-9][a-z0-9-]{0,38}\/[\w.-]{1,100})\/pull\/(\d+)(?:\/.*)?$/i
const PR_NUM_PATTERN = /^#?(\d+)$/

/** Parses an optional positional target into a local diff, PR number/URL, or git ref/range. */
export function parseReviewTarget(target: string | undefined): ParsedReviewTarget {
  const trimmed = target?.trim() ?? ''
  if (!trimmed)
    return { _tag: 'LocalDiff' }

  if (/^https:\/\//i.test(trimmed)) {
    try {
      const parsedUrl = new URL(trimmed)
      const pathMatch = PR_PATH_PATTERN.exec(parsedUrl.pathname)
      // The address of a pull request has no user part.
      if (parsedUrl.protocol === 'https:' && parsedUrl.hostname && !parsedUrl.username && !parsedUrl.password && pathMatch?.[1] && pathMatch[2]) {
        const prNumber = Number.parseInt(pathMatch[2], 10)
        if (Number.isSafeInteger(prNumber) && prNumber > 0) {
          return {
            _tag: 'PullRequest',
            prNumber,
            repository: pathMatch[1],
            hostname: parsedUrl.hostname.toLowerCase(),
          }
        }
      }
    }
    catch {
      // Fall through to git ref handling if URL parsing fails.
    }
  }

  const numMatch = PR_NUM_PATTERN.exec(trimmed)
  if (numMatch?.[1]) {
    const prNumber = Number.parseInt(numMatch[1], 10)
    if (Number.isSafeInteger(prNumber) && prNumber > 0)
      return { _tag: 'PullRequest', prNumber }
  }

  return { _tag: 'GitRef', ref: trimmed }
}

function expandRenameExpression(rawPath: string): { path: string, previousFilename: string | null } {
  const braceMatch = /^(.*)\{([^{}]*) => ([^{}]*)\}(.*)$/.exec(rawPath)
  if (braceMatch) {
    const prefix = braceMatch[1] ?? ''
    const oldPart = braceMatch[2] ?? ''
    const newPart = braceMatch[3] ?? ''
    const suffix = braceMatch[4] ?? ''
    const oldPath = `${prefix}${oldPart}${suffix}`.replaceAll('//', '/').replace(/^\//, '')
    const newPath = `${prefix}${newPart}${suffix}`.replaceAll('//', '/').replace(/^\//, '')
    return { path: newPath, previousFilename: oldPath || null }
  }
  const arrowIdx = rawPath.indexOf(' => ')
  if (arrowIdx !== -1) {
    const oldPath = rawPath.slice(0, arrowIdx).trim()
    const newPath = rawPath.slice(arrowIdx + 4).trim()
    return { path: newPath, previousFilename: oldPath || null }
  }
  return { path: rawPath, previousFilename: null }
}

/** Parses `git diff --numstat` output into structured `PullRequestFile` entries, preserving rename source paths. */
export function parseGitNumstat(output: string): PullRequestFile[] {
  const files: PullRequestFile[] = []
  for (const rawLine of output.replaceAll('\r\n', '\n').split('\n')) {
    if (!rawLine.trim())
      continue
    const parts = rawLine.split('\t')
    if (parts.length < 3)
      continue
    const addRaw = parts[0]!.trim()
    const delRaw = parts[1]!.trim()
    const rawPath = parts.slice(2).join('\t').trim()
    if (!rawPath)
      continue
    const additions = addRaw === '-' ? 0 : (Number.parseInt(addRaw, 10) || 0)
    const deletions = delRaw === '-' ? 0 : (Number.parseInt(delRaw, 10) || 0)
    const expanded = expandRenameExpression(rawPath)
    files.push({
      path: expanded.path.replaceAll('//', '/'),
      status: expanded.previousFilename ? 'renamed' : 'modified',
      additions,
      deletions,
      previousFilename: expanded.previousFilename,
    })
  }
  return files
}

function mapGitStatusCode(code: string): PullRequestFile['status'] {
  const lead = code.trim().charAt(0).toUpperCase()
  switch (lead) {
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

/**
 * Parses NUL-delimited `git diff -M --numstat -z` and optional `git diff -M --name-status -z`
 * output, preserving exact `status`, `previousFilename` on renames/copies, and binary flags.
 */
export function parseGitDiffFilesZ(
  numstatZ: string,
  nameStatusZ?: string,
): { files: PullRequestFile[], hasBinaryFiles: boolean } {
  const statusByPath = new Map<string, { status: PullRequestFile['status'], previousFilename: string | null }>()
  if (nameStatusZ && nameStatusZ.length > 0) {
    const tokens = nameStatusZ.split('\0')
    for (let i = 0; i < tokens.length; i++) {
      const code = tokens[i]
      if (!code)
        continue
      const lead = code.charAt(0).toUpperCase()
      if (lead === 'R' || lead === 'C') {
        const oldPath = tokens[i + 1] ?? ''
        const newPath = tokens[i + 2] ?? ''
        i += 2
        if (newPath)
          statusByPath.set(newPath, { status: mapGitStatusCode(code), previousFilename: oldPath || null })
      }
      else {
        const filePath = tokens[i + 1] ?? ''
        i += 1
        if (filePath)
          statusByPath.set(filePath, { status: mapGitStatusCode(code), previousFilename: null })
      }
    }
  }

  const files: PullRequestFile[] = []
  let hasBinaryFiles = false
  const tokens = numstatZ.split('\0')
  for (let i = 0; i < tokens.length; i++) {
    const record = tokens[i]
    if (!record)
      continue
    const firstTab = record.indexOf('\t')
    const secondTab = firstTab >= 0 ? record.indexOf('\t', firstTab + 1) : -1
    if (firstTab < 0 || secondTab < 0)
      continue
    const addRaw = record.slice(0, firstTab).trim()
    const delRaw = record.slice(firstTab + 1, secondTab).trim()
    const pathField = record.slice(secondTab + 1)
    if (addRaw === '-' && delRaw === '-')
      hasBinaryFiles = true
    const additions = addRaw === '-' ? 0 : (Number.parseInt(addRaw, 10) || 0)
    const deletions = delRaw === '-' ? 0 : (Number.parseInt(delRaw, 10) || 0)

    let path = pathField
    let previousFilename: string | null = null
    let status: PullRequestFile['status'] = 'modified'
    if (pathField === '') {
      // In `git diff --numstat -z`, renames/copies emit `add\tdel\t\0oldPath\0newPath\0`.
      const oldPath = tokens[i + 1] ?? ''
      const newPath = tokens[i + 2] ?? ''
      i += 2
      path = newPath
      previousFilename = oldPath || null
      status = 'renamed'
    }
    if (!path)
      continue
    const fromNameStatus = statusByPath.get(path)
    if (fromNameStatus) {
      status = fromNameStatus.status
      previousFilename = fromNameStatus.previousFilename ?? previousFilename
    }
    files.push({
      path,
      status,
      additions,
      deletions,
      previousFilename,
    })
  }

  return { files, hasBinaryFiles }
}

interface LocalExecResult {
  exitCode: number
  stdout: string
  stderr: string
  stdoutTruncated?: boolean
  stderrTruncated?: boolean
}

export async function defaultLocalExec(
  command: string,
  args: readonly string[],
  options: OnboardExecOptions & { signal?: AbortSignal, env?: NodeJS.ProcessEnv } = {},
): Promise<LocalExecResult> {
  const maxOutputChars = options.maxOutputChars ?? MAX_EXEC_OUTPUT_CHARS
  const timeoutMs = options.timeoutMs ?? LOCAL_EXEC_TIMEOUT_MS
  return new Promise((resolveExec, rejectExec) => {
    const child = spawn(command, [...args], {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.env ? { env: options.env } : {}),
      // `resolveGitRepoRoot` reads what Git says, so Git must say it in English.
      ...(command === 'git' ? { env: { ...withExplicitGitFolders(gitDiffEnvironment(process.env)), LANGUAGE: 'C' } } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let stdoutTruncated = false
    let stderrTruncated = false
    let settled = false

    const timer = setTimeout(() => {
      if (settled)
        return
      settled = true
      child.kill('SIGTERM')
      // A program that it started can live on. Without this, its output would keep us open too.
      child.stdout.destroy()
      child.stderr.destroy()
      rejectExec(new Error(`Command "${command}" timed out after ${timeoutMs}ms.`))
    }, timeoutMs)

    const finishResolve = (result: LocalExecResult) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      resolveExec(result)
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length + chunk.length > maxOutputChars)
        stdoutTruncated = true
      if (stdout.length < maxOutputChars)
        stdout += chunk.slice(0, maxOutputChars - stdout.length)
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length + chunk.length > MAX_EXEC_OUTPUT_CHARS)
        stderrTruncated = true
      if (stderr.length < MAX_EXEC_OUTPUT_CHARS)
        stderr += chunk.slice(0, MAX_EXEC_OUTPUT_CHARS - stderr.length)
    })
    child.stdin.on('error', () => {
      // Ignore EPIPE when child exits before consuming stdin.
    })
    child.on('error', (error) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      rejectExec(error)
    })
    child.on('close', (code) => {
      finishResolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
        ...(stdoutTruncated ? { stdoutTruncated: true } : {}),
        ...(stderrTruncated ? { stderrTruncated: true } : {}),
      })
    })
    if (options.input !== undefined)
      child.stdin.write(options.input)
    child.stdin.end()
  })
}

async function safeExec(
  execFn: OnboardExecFn,
  command: string,
  args: readonly string[],
  options: OnboardExecOptions = {},
): Promise<Result<LocalExecResult, TaskFailure>> {
  return Promise.resolve()
    .then(() => execFn(command, args, options) as Promise<LocalExecResult>)
    .then(ok, (error: unknown) => err<TaskFailure>({
      _tag: 'Transient',
      message: `Failed to execute "${command}": ${error instanceof Error ? error.message : String(error)}`,
    }))
}

function isOutputTruncated(res: LocalExecResult, maxOutputChars = MAX_EXEC_OUTPUT_CHARS): boolean {
  return res.stdoutTruncated === true || res.stdout.length >= maxOutputChars
}

/** The one thing to do next, with one command to copy. */
export interface NextStep {
  text: string
  command: string
}

export function formatNextStep({ text, command }: NextStep): string {
  return `${text}\n  ${command}`
}

export const NO_COMMIT_STEP: NextStep = { text: 'This project has no commit yet. Commit your work first. Then change a file, and review it:', command: 'npx pulldemon review' }
const NO_MAIN_BRANCH_STEP: NextStep = { text: 'Cannot find a main or master branch. Name the branch to compare with, for example --base develop. Or review what you changed since your last commit:', command: 'npx pulldemon review --base HEAD' }

/** Finds the project around a folder. `problem` says what to do when Git does not open one. */
export async function resolveGitRepoRoot(execFn: OnboardExecFn, cwd: string): Promise<{ root?: string, isBare: boolean, problem?: NextStep }> {
  const res = await safeExec(execFn, 'git', ['rev-parse', '--show-toplevel'], { cwd })
  if (res._tag === 'Ok' && res.value.exitCode === 0) {
    const top = res.value.stdout.trim()
    if (top.length > 0 && isAbsolute(top))
      return { root: resolve(top), isBare: false }
  }
  // Git names its setting when it refuses a bare repository. See `withExplicitGitFolders`.
  const isBare = res._tag === 'Ok' && res.value.stderr.includes('safe.bareRepository')
  if (res._tag === 'Err' && res.error.message.includes('ENOENT'))
    return { isBare, problem: { text: 'Pulldemon needs Git. Install it from https://git-scm.com, then run:', command: 'npx pulldemon review' } }
  // Git also refuses a project that another user owns, for example in a container.
  return { isBare, problem: res._tag === 'Ok' && res.value.stderr.includes('not a git repository')
    ? { text: 'This folder is not a Git project. Go to your project folder, then run:', command: 'npx pulldemon review' }
    : { text: 'Git does not open this folder. This command says why:', command: 'git status' } }
}

export async function hasCommit(execFn: OnboardExecFn, cwd: string): Promise<boolean> {
  const head = await safeExec(execFn, 'git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd })
  return head._tag === 'Ok' && head.value.exitCode === 0
}

function ghApiArgs(endpoint: string, hostname?: string, extraArgs: readonly string[] = []): string[] {
  return ['api', ...extraArgs, endpoint, ...(hostname ? ['--hostname', hostname] : [])]
}

/** Turns a failure of GitHub CLI into one next step. */
function explainPullRequestReadFailure(failure: TaskFailure, repository: string, prNumber: number): TaskFailure {
  const detail = failure.message
  if (detail.includes('ENOENT'))
    return { _tag: 'Configuration', message: 'Can\'t review yet. A pull request review needs the GitHub CLI.\n\nInstall it from https://cli.github.com, then run:\n  gh auth login' }
  if (/gh auth login|HTTP 401/.test(detail))
    return { _tag: 'Authorization', message: 'Can\'t review yet. The GitHub CLI is not signed in.\n\nRun this, then try again:\n  gh auth login' }
  if (/HTTP 404/.test(detail))
    return { _tag: 'Permanent', message: `GitHub did not find pull request #${prNumber} in ${repository}. Check the number. If the repository is private, check that your GitHub login can read it.` }
  return { ...failure, message: `Could not read pull request #${prNumber} from GitHub: ${detail}` }
}

/**
 * Reads a patch. New versions of GitHub CLI refuse one with terminal codes, because they expect a terminal.
 * This text goes to the agent, and `plainText` cleans everything that we print. Old versions do not know the option.
 */
async function readPatchViaGh(execFn: OnboardExecFn, cwd: string, path: string, hostname?: string): Promise<Result<LocalExecResult, TaskFailure>> {
  const accept = ['-H', 'Accept: application/vnd.github.v3.diff']
  const execOptions = { cwd, maxOutputChars: MAX_CHANGE_CHARS }
  const first = await safeExec(execFn, 'gh', ghApiArgs(path, hostname, accept), execOptions)
  return first._tag === 'Ok' && first.value.exitCode !== 0 && first.value.stderr.includes('--allow-escape-sequences')
    ? safeExec(execFn, 'gh', ghApiArgs(path, hostname, [...accept, '--allow-escape-sequences']), execOptions)
    : first
}

interface OriginRepository {
  repository: string
  hostname?: string
}

/** Reads the address of `origin`. It asks only Git. */
export async function readOriginRepository(execFn: OnboardExecFn, cwd: string): Promise<OriginRepository | undefined> {
  const res = await safeExec(execFn, 'git', ['remote', 'get-url', 'origin'], { cwd })
  if (res._tag === 'Ok' && res.value.exitCode === 0) {
    const remoteUrl = res.value.stdout.trim()
    const httpsMatch = /^https?:\/\/([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::\d+)?\/([a-z0-9][a-z0-9-]{0,38}\/[\w.-]{1,100}?)(?:\.git)?$/i.exec(remoteUrl)
    if (httpsMatch?.[1] && httpsMatch[2])
      return { repository: httpsMatch[2], hostname: httpsMatch[1].toLowerCase() }
    const sshMatch = /^(?:ssh:\/\/)?(?:[^@\s]+@)?([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)[:/]([a-z0-9][a-z0-9-]{0,38}\/[\w.-]{1,100}?)(?:\.git)?$/i.exec(remoteUrl)
    if (sshMatch?.[1] && sshMatch[2])
      return { repository: sshMatch[2], hostname: sshMatch[1].toLowerCase() }
    const fallbackMatch = /[:/]([a-z0-9][a-z0-9-]{0,38}\/[\w.-]{1,100}?)(?:\.git)?$/i.exec(remoteUrl)
    if (fallbackMatch?.[1])
      return { repository: fallbackMatch[1] }
  }
  return undefined
}

async function detectOriginRepository(execFn: OnboardExecFn, cwd: string): Promise<OriginRepository | undefined> {
  const origin = await readOriginRepository(execFn, cwd)
  if (origin)
    return origin
  const ghRepo = await safeExec(execFn, 'gh', ['repo', 'view', '--json', 'nameWithOwner,url'], { cwd })
  if (ghRepo._tag === 'Ok' && ghRepo.value.exitCode === 0) {
    try {
      const obj = githubObject(JSON.parse(ghRepo.value.stdout))
      if (typeof obj?.nameWithOwner === 'string' && obj.nameWithOwner.includes('/')) {
        let hostname: string | undefined
        if (typeof obj.url === 'string') {
          try {
            hostname = new URL(obj.url).hostname.toLowerCase() || undefined
          }
          catch {
            // Ignore malformed URL.
          }
        }
        return { repository: obj.nameWithOwner.trim(), ...(hostname ? { hostname } : {}) }
      }
    }
    catch {
      // Fall through cleanly when gh repo view is unavailable.
    }
  }
  return undefined
}

export async function detectDefaultBaseRef(execFn: OnboardExecFn, cwd: string): Promise<string | undefined> {
  const symRef = await safeExec(execFn, 'git', ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { cwd })
  if (symRef._tag === 'Ok' && symRef.value.exitCode === 0 && symRef.value.stdout.trim())
    return symRef.value.stdout.trim()

  for (const candidate of ['origin/main', 'main', 'origin/master', 'master']) {
    const check = await safeExec(execFn, 'git', ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], { cwd })
    if (check._tag === 'Ok' && check.value.exitCode === 0)
      return candidate
  }
  return undefined
}

/** One path at a pinned commit. A link that leaves the commit is `Unusable`, never followed. */
type BaseFile
  = | { _tag: 'Missing' }
    | { _tag: 'File', content: string }
    | { _tag: 'Unusable', reason: string }

type BaseFileReader = (relativePath: string) => Promise<Result<BaseFile, TaskFailure>>

function normalizeCommitPath(relativePath: string): string {
  return relativePath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '')
}

type CommitLink = { path: string } | { problem: string }

/** Resolves a link inside its commit. A link must not leave the repository or reach a credential file. */
function resolveCommitLink(linkPath: string, target: string): CommitLink {
  if (!target || target.includes('\0') || target.includes('\\') || posix.isAbsolute(target))
    return { problem: 'links outside the repository' }
  const path = posix.join(posix.dirname(linkPath), target)
  if (path === '.' || path === '..' || path.startsWith('../'))
    return { problem: 'links outside the repository' }
  return isSensitiveCredentialPath(path) ? { problem: 'links to a credential file' } : { path }
}

function createGitCommitFileReader(execFn: OnboardExecFn, cwd: string, commitSha: string): BaseFileReader {
  const shortSha = commitSha.slice(0, 7)
  return async (relativePath) => {
    const requestedPath = normalizeCommitPath(relativePath)
    let path = requestedPath
    for (let step = 0; step <= MAX_COMMIT_LINK_STEPS; step++) {
      const treeRes = await safeExec(execFn, 'git', ['ls-tree', '-z', '--', commitSha, path], { cwd })
      if (treeRes._tag === 'Err')
        return treeRes
      if (treeRes.value.exitCode !== 0)
        return err({ _tag: 'Configuration', message: `Cannot inspect ${path} at base commit ${shortSha}.` })
      // With -z, Git prints each name as it is instead of quoting it.
      const entry = treeRes.value.stdout.split('\0')[0]!.trim()
      if (entry.length === 0) {
        return ok(step === 0
          ? { _tag: 'Missing' }
          : { _tag: 'Unusable', reason: `${requestedPath} at base commit ${shortSha} links to a missing file.` })
      }
      const tabIndex = entry.indexOf('\t')
      const meta = tabIndex >= 0 ? entry.slice(0, tabIndex) : ''
      const pathCol = tabIndex >= 0 ? entry.slice(tabIndex + 1) : ''
      const mode = /^(100644|100755|120000) blob [0-9a-f]+$/.exec(meta)?.[1]
      if (!mode || pathCol !== path)
        return ok({ _tag: 'Unusable', reason: `${requestedPath} at base commit ${shortSha} must be a regular file.` })

      const showRes = await safeExec(execFn, 'git', ['show', `${commitSha}:${path}`], { cwd })
      if (showRes._tag === 'Err')
        return showRes
      if (showRes.value.exitCode !== 0)
        return err({ _tag: 'Configuration', message: `Cannot read ${path} from base commit ${shortSha}.` })
      if (mode !== '120000')
        return ok({ _tag: 'File', content: showRes.value.stdout })

      const link = resolveCommitLink(path, showRes.value.stdout)
      if ('problem' in link)
        return ok({ _tag: 'Unusable', reason: `${requestedPath} at base commit ${shortSha} ${link.problem}.` })
      path = link.path
    }
    return ok({ _tag: 'Unusable', reason: `${requestedPath} at base commit ${shortSha} has more than ${MAX_COMMIT_LINK_STEPS} links to follow.` })
  }
}

function createGhCommitFileReader(
  execFn: OnboardExecFn,
  cwd: string,
  repository: string,
  commitSha: string,
  hostname?: string,
): BaseFileReader {
  const shortSha = commitSha.slice(0, 7)
  const readJson = async (endpoint: string, path: string): Promise<Result<Record<string, unknown> | null | 'missing', TaskFailure>> => {
    const res = await safeExec(execFn, 'gh', ghApiArgs(`repos/${repository}/${endpoint}`, hostname), { cwd })
    if (res._tag === 'Err')
      return res
    if (res.value.exitCode !== 0) {
      const detail = `${res.value.stderr} ${res.value.stdout}`.toLowerCase()
      if (detail.includes('404') || detail.includes('not found'))
        return ok('missing')
      return err({ _tag: 'Permanent', message: `Cannot read ${path} at base commit ${shortSha} via gh api.` })
    }
    try {
      return ok(githubObject(JSON.parse(res.value.stdout)))
    }
    catch {
      return err({ _tag: 'Permanent', message: `Invalid JSON reading ${path} at ${shortSha}.` })
    }
  }

  return async (relativePath) => {
    const requestedPath = normalizeCommitPath(relativePath)
    let path = requestedPath
    for (let step = 0; step <= MAX_COMMIT_LINK_STEPS; step++) {
      const encodedPath = path.split('/').map(encodeURIComponent).join('/')
      const res = await readJson(`contents/${encodedPath}?ref=${encodeURIComponent(commitSha)}`, path)
      if (res._tag === 'Err')
        return res
      if (res.value === 'missing') {
        return ok(step === 0
          ? { _tag: 'Missing' }
          : { _tag: 'Unusable', reason: `${requestedPath} at base commit ${shortSha} links to a missing file.` })
      }
      const file = res.value
      if (!file || file.type !== 'file' || typeof file.content !== 'string' || file.encoding === 'none')
        return ok({ _tag: 'Unusable', reason: `${requestedPath} at base commit ${shortSha} must be a regular file under 1 MB.` })
      const content = file.encoding === 'base64' ? Buffer.from(file.content.replaceAll(/\s+/g, ''), 'base64') : Buffer.from(file.content)
      const hash = createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex')
      if (typeof file.sha !== 'string' || file.sha === hash)
        return ok({ _tag: 'File', content: content.toString('utf8') })

      // GitHub answers a link with the text of its target and the hash of the link itself.
      const blob = await readJson(`git/blobs/${encodeURIComponent(file.sha)}`, path)
      if (blob._tag === 'Err')
        return blob
      const target = blob.value !== 'missing' && typeof blob.value?.content === 'string' ? Buffer.from(blob.value.content, 'base64').toString('utf8') : ''
      const link = resolveCommitLink(path, target)
      if ('problem' in link)
        return ok({ _tag: 'Unusable', reason: `${requestedPath} at base commit ${shortSha} ${link.problem}.` })
      path = link.path
    }
    return ok({ _tag: 'Unusable', reason: `${requestedPath} at base commit ${shortSha} has more than ${MAX_COMMIT_LINK_STEPS} links to follow.` })
  }
}

/** Reads policy. An unusable policy file stops the review. */
function toPolicyFileReader(readCommitFile: BaseFileReader): PolicyFileReader {
  return async (relativePath) => {
    const file = await readCommitFile(relativePath)
    if (file._tag === 'Err')
      return file
    if (file.value._tag === 'Unusable')
      return err({ _tag: 'Configuration', message: file.value.reason })
    return ok(file.value._tag === 'File' ? file.value.content : null)
  }
}

/** Reads rule files. An unusable rule file is skipped with a warning. */
async function loadTrustedRuleContextFromReader(
  readFileAtBase: BaseFileReader,
): Promise<Result<{ rules: Array<{ name: string, content: string }>, warnings: string[] }, TaskFailure>> {
  const rules: Array<{ name: string, content: string }> = []
  const warnings: string[] = []
  const seen = new Set<string>()
  let totalChars = 0
  for (const fileName of PROMPT_RULE_FILES) {
    if (totalChars >= MAX_TOTAL_RULE_CHARS)
      break
    const fileRes = await readFileAtBase(fileName)
    if (fileRes._tag === 'Err')
      return fileRes
    if (fileRes.value._tag === 'Unusable') {
      warnings.push(`Skipped a rule file: ${fileRes.value.reason}`)
      continue
    }
    const trimmed = fileRes.value._tag === 'File' ? fileRes.value.content.trim() : ''
    if (!trimmed || seen.has(trimmed))
      continue
    seen.add(trimmed)
    const remaining = MAX_TOTAL_RULE_CHARS - totalChars
    const snippet = trimmed.slice(0, Math.min(MAX_RULE_FILE_CHARS, remaining))
    rules.push({ name: fileName, content: snippet })
    totalChars += snippet.length
  }
  return ok({ rules, warnings })
}

function parseRequiredAppId(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : undefined
}

/** Also returns how many approvals a ruleset asks for. The number of a classic rule needs an admin. */
export async function fetchRequiredContextsViaGh(
  execFn: OnboardExecFn,
  cwd: string,
  repository: string,
  baseRef: string | undefined,
  hostname?: string,
): Promise<RequiredContextsRead & { approvals?: number }> {
  const branch = baseRef?.trim()
  if (!branch)
    return { _tag: 'Unknown', reason: 'base branch is unknown' }
  const encodedBranch = encodeURIComponent(branch)

  let approvals = 0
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

  for (let page = 1; page <= MAX_CI_API_PAGES; page++) {
    const rulesUrl = `repos/${repository}/rules/branches/${encodedBranch}?per_page=${CI_API_PAGE_SIZE}${page > 1 ? `&page=${page}` : ''}`
    const rulesRes = await safeExec(execFn, 'gh', ghApiArgs(rulesUrl, hostname), { cwd })
    if (rulesRes._tag === 'Err' || rulesRes.value.exitCode !== 0)
      return { _tag: 'Unknown', reason: 'ruleset read failed' }
    let parsedRules: unknown
    try {
      parsedRules = JSON.parse(rulesRes.value.stdout)
    }
    catch {
      return { _tag: 'Unknown', reason: 'ruleset JSON parse failed' }
    }
    if (!Array.isArray(parsedRules))
      return { _tag: 'Unknown', reason: 'ruleset response invalid' }

    for (const rawRule of parsedRules) {
      const rule = githubObject(rawRule)
      if (rule?.type === 'workflows') {
        const workflows = githubObject(rule.parameters)?.workflows
        if (!Array.isArray(workflows) || workflows.length > 0)
          return { _tag: 'Unknown', reason: 'branch ruleset enforces required workflows that cannot be verified locally' }
        continue
      }
      if (rule?.type === 'pull_request')
        approvals = Math.max(approvals, Number(githubObject(rule.parameters)?.required_approving_review_count) || 0)
      if (rule?.type !== 'required_status_checks')
        continue
      const ruleChecks = githubObject(rule.parameters)?.required_status_checks
      for (const rawCheck of Array.isArray(ruleChecks) ? ruleChecks : []) {
        const checkObj = githubObject(rawCheck)
        if (typeof checkObj?.context === 'string')
          pushCheck(checkObj.context, parseRequiredAppId(checkObj.integration_id))
      }
    }

    if (parsedRules.length < CI_API_PAGE_SIZE)
      break
    if (page === MAX_CI_API_PAGES)
      return { _tag: 'Unknown', reason: 'ruleset response truncated after maximum page limit' }
  }

  const branchRes = await safeExec(execFn, 'gh', ghApiArgs(`repos/${repository}/branches/${encodedBranch}`, hostname), { cwd })
  if (branchRes._tag === 'Err' || branchRes.value.exitCode !== 0)
    return { _tag: 'Unknown', reason: 'branch protection read failed' }
  let parsedBranch: unknown
  try {
    parsedBranch = JSON.parse(branchRes.value.stdout)
  }
  catch {
    return { _tag: 'Unknown', reason: 'branch protection JSON parse failed' }
  }
  const classic = githubObject(githubObject(githubObject(parsedBranch)?.protection)?.required_status_checks)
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

  const contexts = [...new Set(checks.map(check => check.context))]
  return { _tag: 'Known', contexts, checks, ...(approvals > 0 ? { approvals } : {}) }
}

/** Names work in this folder that a review does not see. A review of commits leaves out every later edit. */
export async function describeLeftOutWork(execFn: OnboardExecFn, cwd: string, readsEdits: boolean): Promise<string | undefined> {
  if (!readsEdits) {
    const edits = await safeExec(execFn, 'git', [...GIT_DIFF_NAMES, '--quiet', 'HEAD'], { cwd })
    if (edits._tag === 'Ok' && edits.value.exitCode === 1)
      return 'Not reviewed: your uncommitted edits. Commit them to include them.'
  }
  const listed = await safeExec(execFn, 'git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd })
  // Git lists another checkout inside this folder with a slash at the end. A secret does not belong in Git.
  const files = listed._tag === 'Ok' && listed.value.exitCode === 0
    ? listed.value.stdout.split('\0').filter(path => path && !path.endsWith('/') && !isSensitiveCredentialPath(path)).length
    : 0
  if (files === 0)
    return
  const them = files === 1 ? 'it' : 'them'
  const count = listed._tag === 'Ok' && isOutputTruncated(listed.value) ? 'many new files' : plural(files, 'new file')
  return `Not reviewed: ${count}. ${readsEdits ? `Run git add to include ${them}` : `Commit ${them} first`}.`
}

async function fetchPrCiStatusViaGh(
  execFn: OnboardExecFn,
  cwd: string,
  repository: string,
  baseRef: string | undefined,
  headSha: string,
  mergeCommitSha?: string,
  hostname?: string,
  // The base branch says which checks are optional, and we read that file later.
): Promise<(optionalChecks: readonly string[] | undefined) => { status: CiEvidenceStatus, checks: ReportedChecks | undefined }> {
  const readCheckRuns = async (commitSha: string): Promise<{ checkRuns: (HeadCheckRunInput & { url?: string })[], complete: boolean }> => {
    const encodedCommit = encodeURIComponent(commitSha)
    const checkRuns: (HeadCheckRunInput & { url?: string })[] = []
    let complete = true
    let totalRawRuns = 0
    let expectedTotal: number | undefined
    let lastPageCount = 0

    for (let page = 1; page <= MAX_CI_API_PAGES; page++) {
      const url = `repos/${repository}/commits/${encodedCommit}/check-runs?per_page=${CI_API_PAGE_SIZE}${page > 1 ? `&page=${page}` : ''}`
      const res = await safeExec(execFn, 'gh', ghApiArgs(url, hostname), { cwd })
      if (res._tag === 'Err' || res.value.exitCode !== 0) {
        complete = false
        break
      }
      let parsed: Record<string, unknown> | null
      try {
        parsed = githubObject(JSON.parse(res.value.stdout))
      }
      catch {
        complete = false
        break
      }
      const runs = Array.isArray(parsed?.check_runs) ? parsed.check_runs : null
      if (!runs) {
        complete = false
        break
      }
      if (typeof parsed?.total_count === 'number' && Number.isFinite(parsed.total_count))
        expectedTotal = Math.max(expectedTotal ?? 0, parsed.total_count)

      lastPageCount = runs.length
      totalRawRuns += runs.length
      for (const rawRun of runs) {
        const run = githubObject(rawRun)
        if (!run || typeof run.name !== 'string')
          continue
        const appObj = githubObject(run.app)
        checkRuns.push({
          name: run.name,
          status: typeof run.status === 'string' ? run.status : '',
          conclusion: typeof run.conclusion === 'string' ? run.conclusion : null,
          appId: parseRequiredAppId(appObj?.id) ?? null,
          ...(typeof run.html_url === 'string' ? { url: run.html_url } : {}),
        })
      }

      if (runs.length < CI_API_PAGE_SIZE || (expectedTotal !== undefined && totalRawRuns >= expectedTotal))
        break
      if (page === MAX_CI_API_PAGES)
        complete = false
    }

    if (expectedTotal !== undefined && totalRawRuns < expectedTotal)
      complete = false
    if (lastPageCount >= CI_API_PAGE_SIZE && (expectedTotal === undefined || totalRawRuns < expectedTotal))
      complete = false

    return { checkRuns, complete }
  }

  const readCommitStatuses = async (commitSha: string): Promise<{ commitStatuses: (HeadCommitStatusInput & { url?: string })[], complete: boolean }> => {
    const encodedCommit = encodeURIComponent(commitSha)
    const commitStatuses: (HeadCommitStatusInput & { url?: string })[] = []
    let complete = true
    let totalRawStatuses = 0
    let expectedTotal: number | undefined
    let lastPageCount = 0

    for (let page = 1; page <= MAX_CI_API_PAGES; page++) {
      const url = `repos/${repository}/commits/${encodedCommit}/status?per_page=${CI_API_PAGE_SIZE}${page > 1 ? `&page=${page}` : ''}`
      const res = await safeExec(execFn, 'gh', ghApiArgs(url, hostname), { cwd })
      if (res._tag === 'Err' || res.value.exitCode !== 0) {
        complete = false
        break
      }
      let parsed: Record<string, unknown> | null
      try {
        parsed = githubObject(JSON.parse(res.value.stdout))
      }
      catch {
        complete = false
        break
      }
      const statuses = Array.isArray(parsed?.statuses) ? parsed.statuses : null
      if (!statuses) {
        complete = false
        break
      }
      if (typeof parsed?.total_count === 'number' && Number.isFinite(parsed.total_count))
        expectedTotal = Math.max(expectedTotal ?? 0, parsed.total_count)

      lastPageCount = statuses.length
      totalRawStatuses += statuses.length
      for (const rawStatus of statuses) {
        const st = githubObject(rawStatus)
        if (!st || typeof st.context !== 'string' || typeof st.state !== 'string')
          continue
        commitStatuses.push({ context: st.context, state: st.state, ...(typeof st.target_url === 'string' ? { url: st.target_url } : {}) })
      }

      if (statuses.length < CI_API_PAGE_SIZE || (expectedTotal !== undefined && totalRawStatuses >= expectedTotal))
        break
      if (page === MAX_CI_API_PAGES)
        complete = false
    }

    if (expectedTotal !== undefined && totalRawStatuses < expectedTotal)
      complete = false
    if (lastPageCount >= CI_API_PAGE_SIZE && (expectedTotal === undefined || totalRawStatuses < expectedTotal))
      complete = false

    return { commitStatuses, complete }
  }

  const readCommitEvidence = async (commitSha: string): Promise<{
    checkRuns: (HeadCheckRunInput & { url?: string })[]
    commitStatuses: (HeadCommitStatusInput & { url?: string })[]
    readComplete: boolean
  }> => {
    const [checkRunsRead, statusesRead] = await Promise.all([
      readCheckRuns(commitSha),
      readCommitStatuses(commitSha),
    ])
    return {
      checkRuns: checkRunsRead.checkRuns,
      commitStatuses: statusesRead.commitStatuses,
      readComplete: checkRunsRead.complete && statusesRead.complete,
    }
  }

  const validMergeSha = mergeCommitSha && COMMIT_SHA_40_PATTERN.test(mergeCommitSha.trim())
    ? mergeCommitSha.trim()
    : undefined
  const hasDistinctMergeSha = validMergeSha !== undefined
    && validMergeSha.toLowerCase() !== headSha.trim().toLowerCase()

  const [requiredContexts, headEvidence, mergeEvidence] = await Promise.all([
    fetchRequiredContextsViaGh(execFn, cwd, repository, baseRef, hostname),
    readCommitEvidence(headSha),
    hasDistinctMergeSha ? readCommitEvidence(validMergeSha) : Promise.resolve(undefined),
  ])

  // Match the shared test-merge CI gate (review-labels.ts / relay webhook.ts):
  // select `merge_commit_sha` whenever it carries CI evidence of its own, and evaluate every
  // required context strictly on that single revision.
  const mergeHasEvidence = mergeEvidence !== undefined
    && (mergeEvidence.checkRuns.length > 0 || mergeEvidence.commitStatuses.length > 0)
  const chosenEvidence = mergeHasEvidence ? mergeEvidence : headEvidence
  const readComplete = headEvidence.readComplete && (mergeEvidence?.readComplete ?? true)

  return (optionalChecks) => {
    // Our own red check counts only when GitHub waits for it.
    const isRequired = (name: string) => requiredContexts._tag === 'Known' && requiredContexts.contexts.includes(name.trim())
    const checkRuns = chosenEvidence.checkRuns.filter(run => !isOwnFailure(run) || isRequired(run.name))
    const counted = leaveOutOptional({ ...chosenEvidence, checkRuns }, optionalChecks, requiredContexts)
    const { optional } = counted
    const assessment = computeHeadCiAssessment({ ...counted, requiredContexts, excludePulld: false })
    const answer = (status: CiEvidenceStatus) => ({ status, checks: reportChecks(status, counted) ?? (optional.length > 0 ? { state: 'none' as const, optional } : undefined) })
    if (assessment.status === 'failed')
      return answer('failing')
    // Without a valid GitHub test-merge commit, Ready cannot be proven even if head.sha passed.
    if (!validMergeSha || !readComplete || requiredContexts._tag === 'Unknown')
      return answer('missing')
    return answer(assessment.status === 'passed' ? 'passing' : 'pending')
  }
}

function isRepoPulldConfigPath(relPath: string): boolean {
  return relPath === '.pulld.yaml' || relPath.endsWith('/.pulld.yaml')
}

interface CommitFile {
  path: string
  oid: string
  size: number
}

// Read raw blobs in bounded batches. A checkout could run Git filters or change bytes.
async function writeCommitFiles(source: CommitSource, stagingDir: string, files: CommitFile[], signal?: AbortSignal) {
  const batch = execFileAsync('git', ['cat-file', '--batch'], {
    ...source,
    ...(signal ? { signal } : {}),
    encoding: 'buffer',
    timeout: LOCAL_EXEC_TIMEOUT_MS,
    maxBuffer: 10 * 1024 * 1024,
  })
  const [{ stdout }] = await Promise.all([
    batch,
    pipeline(files.map(file => `${file.oid}\n`), batch.child.stdin!),
  ])
  let offset = 0
  for (const file of files) {
    const header = `${file.oid} blob ${file.size}\n`
    const start = offset + header.length
    const end = start + file.size
    if (stdout.toString('ascii', offset, start) !== header || stdout[end] !== 10)
      throw new Error('Git returned an incomplete snapshot.')
    const dest = join(stagingDir, file.path)
    await mkdir(dirname(dest), { recursive: true })
    await writeFile(dest, stdout.subarray(start, end), { flag: 'wx' })
    offset = end + 1
  }
}

async function listCommitFiles(source: CommitSource, sha: string, signal?: AbortSignal): Promise<CommitFile[]> {
  const { stdout } = await execFileAsync('git', ['ls-tree', '-rlz', '--full-tree', sha], {
    ...source,
    ...(signal ? { signal } : {}),
    timeout: LOCAL_EXEC_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
  })
  const files: CommitFile[] = []
  for (const entry of stdout.split('\0')) {
    const match = /^100(?:644|755) blob ([\da-f]{40}) +(\d+)\t(.+)$/s.exec(entry)
    if (!match)
      continue
    const [, oid, length, path] = match
    const size = Number(length)
    if (!oid || !path || size > MAX_SNAPSHOT_FILE_BYTES || path.includes('\\') || path.includes('\uFFFD')
      || path.split('/').some(part => !part || part === '.' || part === '..')
      || isStrippedSnapshotPath(path) || isSensitiveCredentialPath(path)
      || isRepoPulldConfigPath(path) || isReviewInstructionPath(path)) {
      continue
    }
    files.push({ path, oid, size })
  }
  return files
}

/** Says why the sandbox would refuse these files. Many small paths can share one large content, so it counts each path. */
function findSizeProblem(files: readonly CommitFile[]): string | undefined {
  const folders = new Set<string>()
  let bytes = 0
  for (const { path, size } of files) {
    bytes += size
    if (bytes > MAX_SNAPSHOT_UNCOMPRESSED_BYTES)
      return `The files of the repository are over ${MAX_SNAPSHOT_UNCOMPRESSED_BYTES / 1024 / 1024} MB.`
    // Stops at the limit, because deep paths could hold millions of folders.
    for (let folder = posix.dirname(path); folder !== '.' && !folders.has(folder); folder = posix.dirname(folder)) {
      if (folders.add(folder).size + files.length > MAX_SNAPSHOT_ENTRIES)
        break
    }
    if (folders.size + files.length > MAX_SNAPSHOT_ENTRIES)
      return `The repository has over ${MAX_SNAPSHOT_ENTRIES.toLocaleString('en-US')} files and folders.`
  }
  return undefined
}

/** Writes the files of one commit. It checks their number and size first, so a hostile commit cannot fill the disk. */
async function stageCommit(source: CommitSource, stagingDir: string, sha: string, signal?: AbortSignal): Promise<Result<void, TaskFailure>> {
  const unreadable = err<TaskFailure>({ _tag: 'Permanent', message: 'Git could not read the files of the commit.' })
  const files = await listCommitFiles(source, sha, signal).catch(() => undefined)
  if (!files)
    return unreadable
  const problem = findSizeProblem(files)
  if (problem)
    return err({ _tag: 'Capacity', message: problem })

  let batch: CommitFile[] = []
  let bytes = 0
  for (const [index, file] of files.entries()) {
    batch.push(file)
    bytes += file.size
    if (bytes < 8 * 1024 * 1024 && batch.length < 1024 && index < files.length - 1)
      continue
    const written = await writeCommitFiles(source, stagingDir, batch, signal).then(() => true, () => false)
    if (!written)
      return unreadable
    batch = []
    bytes = 0
  }
  return ok(undefined)
}

/** Stages the files of a pull request. Reads them from the checkout when they are there, and downloads them otherwise. */
async function stagePullRequestCommit(input: {
  cwd: string
  url: string
  sha: string
  gitDir: string
  stagingDir: string
  env: NodeJS.ProcessEnv
  signal: AbortSignal | undefined
}): Promise<Result<void, TaskFailure>> {
  const { cwd, url, sha, gitDir, stagingDir, env, signal } = input
  const local = await findCommitInCheckout(cwd, sha)
  const source = local ? ok(local) : await downloadCommit({ url, sha, gitDir, env, ...(signal ? { signal } : {}) })
  if (source._tag === 'Err')
    return source
  return stageCommit(source.value, stagingDir, sha, signal)
}

/**
 * Stages only git-tracked regular files (excluding untracked, gitignored, symlinked,
 * credential, and working-tree rule/policy files) into a clean directory before snapshot packing.
 */
async function stageTrackedLocalWorkspace(options: {
  cwd: string
  stagingDir: string
}): Promise<Result<void, TaskFailure>> {
  const listed = await safeExec(defaultLocalExec, 'git', ['ls-files', '-z'], { cwd: options.cwd })
  if (listed._tag === 'Err')
    return listed
  if (listed.value.exitCode !== 0 || isOutputTruncated(listed.value)) {
    return err({
      _tag: 'Permanent',
      message: 'Failed to enumerate git-tracked files for local review snapshot.',
    })
  }

  const realWorkspaceRoot = await realpath(options.cwd).catch(() => resolve(options.cwd))
  const rootPrefix = realWorkspaceRoot.endsWith(sep) ? realWorkspaceRoot : `${realWorkspaceRoot}${sep}`

  for (const rawEntry of listed.value.stdout.split('\0')) {
    if (!rawEntry)
      continue
    const relPath = rawEntry.replace(/\\/g, '/').replace(/^\/+/, '')
    if (!relPath || relPath.includes('\0'))
      continue
    const segments = relPath.split('/')
    if (segments.some(seg => seg === '' || seg === '.' || seg === '..' || seg === '.git'))
      continue
    // Never stage working-tree copies of repo policy or root rule files; base-pinned copies are written below.
    if (isRepoPulldConfigPath(relPath) || isReviewInstructionPath(relPath))
      continue
    if (isSensitiveCredentialPath(relPath) || isStrippedSnapshotPath(relPath))
      continue

    const fullPath = resolve(options.cwd, relPath)
    const info = await lstat(fullPath).catch(() => null)
    if (!info || info.isSymbolicLink() || !info.isFile())
      continue

    const realFilePath = await realpath(fullPath).catch(() => null)
    if (!realFilePath || !realFilePath.startsWith(rootPrefix))
      continue

    const destPath = join(options.stagingDir, relPath)
    await mkdir(dirname(destPath), { recursive: true })
    await copyFile(realFilePath, destPath)
  }
  return ok(undefined)
}

async function isArchiveRefused(folder: string, archive: Buffer): Promise<boolean> {
  const path = join(folder, 'check.tar.gz')
  await writeFile(path, archive)
  return (await inspectTarArchiveSafety(path))._tag === 'Err'
}

async function packMinimalStrippedArchive(input: {
  contextJson: JsonObject
  diffText: string
  rules: readonly { name: string, content: string }[]
}): Promise<Result<Buffer, TaskFailure>> {
  const tempRoot = await mkdtemp(join(tmpdir(), 'pulld-local-snap-'))
  const stagingDir = join(tempRoot, 'staging')
  const archivePath = join(tempRoot, 'snapshot.tar.gz')
  try {
    await mkdir(stagingDir, { recursive: true })
    await writeFile(join(stagingDir, '.pulld-context.json'), JSON.stringify(input.contextJson, null, 2), 'utf8')
    await writeFile(join(stagingDir, '.pulld-diff.patch'), input.diffText, 'utf8')
    for (const rule of input.rules) {
      const dest = join(stagingDir, rule.name)
      await mkdir(dirname(dest), { recursive: true })
      await writeFile(dest, rule.content, 'utf8')
    }
    const packed = await execFileAsync('tar', ['-czf', archivePath, '-C', stagingDir, '.'], {
      maxBuffer: 1024 * 1024,
    }).then(() => ok(undefined), (error: unknown) => err<TaskFailure>({
      _tag: 'Permanent',
      message: `Failed to pack stripped local review snapshot: ${error instanceof Error ? error.message : String(error)}.`,
    }))
    if (packed._tag === 'Err')
      return packed
    const archive = await readFile(archivePath)
    return ok(archive)
  }
  finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {
      // Best-effort temp archive cleanup.
    })
  }
}

function buildLocalReviewPrompt(input: {
  targetLabel: string
  prNumber: number
  prTitle?: string
  prBody?: string
  preset: string
  reviewers: readonly string[]
  customPrompt?: string
  classifierInstruction?: string
  floor: MergeRiskFloorResult
  rules: readonly { name: string, content: string }[]
  files: readonly PullRequestFile[]
}): string {
  const sections: string[] = [
    `Review the pull request diff for ${input.targetLabel}.`,
    `Policy preset: ${input.preset}. Specialist reviewers: ${input.reviewers.join(', ')}.`,
    `Deterministic merge risk floor: ${input.floor.risk._tag} (ease ${input.floor.easeFloor}/5).`,
    ...(input.floor.reasons.length > 0 ? [`Risk floor reasons: ${input.floor.reasons.join('; ')}.`] : []),
    '',
    'Emit exactly one structured `post_review` proposal inside a `pulld-proposals` JSON fence with:',
    `- "type": "post_review", "prNumber": ${input.prNumber}`,
    '- "event": "APPROVE" | "COMMENT" | "REQUEST_CHANGES"',
    '- "worth": 0..5, "value": 0..100, "visionFit": "Aligned" | "Reconsider" | "Misaligned", "scopeFit": "Focused" | "BatchedFollowUp" | "ScopeCreep" | "WrongPremise"',
    '- "findings": array of { summary, proof, fix?, severity: "critical"|"high"|"medium"|"low", confidence: 0..100, path?, line?, suggestion? }',
    '- "body": one or two short plain sentences that say what the change does. Never put the result, a finding or a score there',
    'Report only concrete, diff-verified defects. Do not fabricate issues.',
  ]

  if (input.classifierInstruction)
    sections.push('', input.classifierInstruction)

  if (input.customPrompt)
    sections.push('', 'Repository review instructions:', input.customPrompt)

  if (input.prTitle || input.prBody) {
    sections.push('', 'Pull request context:')
    if (input.prTitle)
      sections.push(`Title: ${input.prTitle}`)
    if (input.prBody)
      sections.push(input.prBody.slice(0, 4_000))
  }

  if (input.rules.length > 0) {
    sections.push('', 'Trusted base-commit repository rule files:')
    for (const rule of input.rules)
      sections.push(`--- ${rule.name} ---\n${rule.content}`)
  }

  if (input.files.length > 0) {
    sections.push('', `Changed files (${input.files.length}):`)
    for (const file of input.files.slice(0, 100)) {
      const renameSuffix = file.previousFilename ? ` (from ${file.previousFilename})` : ''
      sections.push(`- ${file.path}${renameSuffix} [${file.status}] (+${file.additions} / -${file.deletions})`)
    }
  }

  return sections.join('\n')
}

/** The text for a person in a terminal. `window` holds what the terminal can show. */
export function formatLocalReviewTerminalOutput(result: LocalReviewResult, window: Partial<Pick<TerminalReview, 'color' | 'width'>> = {}): string {
  if (result.status === 'no_changes') {
    const line = result.targetLabel === `${result.baseRef}..HEAD`
      ? `No changes to review. This branch adds nothing to ${result.baseRef}, and you have no uncommitted edits.`
      : `No changes to review (${result.targetLabel}).`
    return `${line}\n${result.reading?.leftOut ? `${result.reading.leftOut}\n` : ''}`
  }

  if (!result.report)
    return ''
  return renderTerminalReview({
    report: result.report,
    target: result.prNumber !== undefined
      ? { kind: 'pull request', number: result.prNumber }
      : result.targetLabel === 'working tree' ? { kind: 'edits' } : { kind: 'branch', base: result.baseRef ?? result.targetLabel },
    ...(result.noTest ? { noTest: true } : {}),
    ...(result.updateHint ? { updateHint: result.updateHint } : {}),
    ...(result.ownReview ? { ownReview: true } : {}),
    ...(result.hideBranding ? { footer: result.reviewBrand ? `${result.reviewBrand.name} ${result.reviewBrand.url}` : labelFooter(result) } : {}),
    ...(result.postedUrl ? { posted: { url: result.postedUrl, updated: result.postAction === 'updated' } } : {}),
    ...window,
  })
}

/**
 * Runs a local-first pull request or branch diff review with zero Cloudflare Relay and zero GitHub Actions.
 * Isolates the driver inside `prepareJobSandbox` (`trustTier: 'untrusted'`) over a stripped snapshot,
 * pins `.pulld.yaml` and trusted rule files to the reviewed base commit SHA, verifies real CI evidence,
 * scrubs output before posting, and re-checks PR head commit binding before `--post`.
 */
export async function runLocalReview(options: LocalReviewOptions = {}): Promise<Result<LocalReviewResult, TaskFailure>> {
  const initialCwd = resolve(options.cwd ?? process.cwd())
  const env = options.env ?? process.env
  const { signal } = options
  const parsedTarget = parseReviewTarget(options.target)
  const typedHostname = parsedTarget._tag === 'PullRequest' ? parsedTarget.hostname : undefined
  let githubLogin = readGitHubCliLogin(typedHostname, true)
  const execFn: OnboardExecFn = options.exec ?? ((command, args, execOptions) =>
    defaultLocalExec(command, args, { ...execOptions, ...(command === 'gh' ? { env: githubLogin.env } : {}), ...(signal ? { signal } : {}) }))
  const stopped = err<TaskFailure>({ _tag: 'Transient', message: 'The review was stopped.' })
  const { root, isBare, problem } = await resolveGitRepoRoot(execFn, initialCwd)
  const cwd = root ?? initialCwd

  const prNumber = options.prNumber ?? (parsedTarget._tag === 'PullRequest' ? parsedTarget.prNumber : undefined)
  if (options.post && prNumber === undefined) {
    return err({
      _tag: 'Configuration',
      message: '--post needs a pull request, for example: npx pulldemon review --pr 12 --post',
    })
  }
  if (options.followProblems && prNumber === undefined) {
    return err({
      _tag: 'Configuration',
      message: '--follow needs a pull request. Run npx pulldemon review --pr <number> --follow.',
    })
  }
  let repository = parsedTarget._tag === 'PullRequest' ? parsedTarget.repository : undefined
  // A pull request comes from GitHub. Every other review reads this folder.
  if (isBare && prNumber === undefined) {
    return err({
      _tag: 'Configuration',
      message: 'This is a bare Git repository, so it has no files to review. Create a worktree of your branch, then start the review in that folder.',
    })
  }
  let githubHostname = typedHostname
  let baseRef = options.baseRef?.trim() || (parsedTarget._tag === 'GitRef' ? parsedTarget.ref : undefined)
  let baseSha: string | undefined
  let policyBaseSha: string | undefined
  let headSha: string | undefined
  let mergeCommitSha: string | undefined
  let prDraft = false
  let prHasMergeConflicts = false
  let prTitle: string | undefined
  let prBody: string | undefined
  let isFork = false
  let diffText = ''
  let files: PullRequestFile[] = []
  let hasBinaryFiles = false
  /** What the reviewer does not get, and why. One plain sentence for each reason. */
  const coverageGaps: string[] = []
  let targetLabel = ''
  let workspaceCommit: string | undefined
  let ciStatus: CiEvidenceStatus = 'missing'
  let checks: ReportedChecks | undefined
  let judgeChecks: Awaited<ReturnType<typeof fetchPrCiStatusViaGh>> | undefined
  let leftOut: string | undefined
  let readBaseFile: BaseFileReader
  let pullRequestUrl: string | undefined
  let change: ReviewedChange

  const readCommand: ReadCommand = async (command, args) => {
    const res = await safeExec(execFn, command, args, { cwd })
    return res._tag === 'Ok' && res.value.exitCode === 0 ? res.value.stdout.trim() : undefined
  }

  const fetchCompletePrFilesViaGh = async (
    repoSlug: string,
    num: number,
    pinnedBaseSha: string,
    pinnedHeadSha: string,
    expectedCount: number | undefined,
  ): Promise<{ rawFiles: unknown[], complete: boolean, reason?: string }> => {
    const collected: unknown[] = []
    let truncatedAtMaxPages = false
    for (let page = 1; page <= MAX_PR_FILES_PAGES; page++) {
      const url = `repos/${repoSlug}/pulls/${num}/files?per_page=${PR_FILES_PAGE_SIZE}${page > 1 ? `&page=${page}` : ''}`
      const res = await safeExec(execFn, 'gh', ghApiArgs(url, githubHostname), { cwd, maxOutputChars: MAX_CHANGE_CHARS })
      if (res._tag === 'Err' || res.value.exitCode !== 0 || isOutputTruncated(res.value, MAX_CHANGE_CHARS)) {
        return { rawFiles: collected, complete: false, reason: `Pull request #${num} file list could not be read completely.` }
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(res.value.stdout)
      }
      catch {
        return { rawFiles: collected, complete: false, reason: `Pull request #${num} file list returned invalid JSON.` }
      }
      if (!Array.isArray(parsed)) {
        return { rawFiles: collected, complete: false, reason: `Pull request #${num} file list response was invalid.` }
      }
      collected.push(...parsed)
      if (parsed.length < PR_FILES_PAGE_SIZE)
        break
      if (page === MAX_PR_FILES_PAGES)
        truncatedAtMaxPages = true
    }

    // Re-verify PR commit SHAs so paginated /pulls/{n}/files is guaranteed bound to baseSha...headSha.
    const pinRes = await safeExec(execFn, 'gh', ghApiArgs(`repos/${repoSlug}/pulls/${num}`, githubHostname), { cwd })
    if (pinRes._tag === 'Err' || pinRes.value.exitCode !== 0) {
      return { rawFiles: collected, complete: false, reason: `Could not re-verify PR #${num} commits for paginated file list.` }
    }
    try {
      const livePr = githubObject(JSON.parse(pinRes.value.stdout))
      const liveBase = typeof githubObject(livePr?.base)?.sha === 'string' ? String(githubObject(livePr?.base)?.sha).trim() : ''
      const liveHead = typeof githubObject(livePr?.head)?.sha === 'string' ? String(githubObject(livePr?.head)?.sha).trim() : ''
      if (liveBase.toLowerCase() !== pinnedBaseSha.toLowerCase() || liveHead.toLowerCase() !== pinnedHeadSha.toLowerCase()) {
        return { rawFiles: collected, complete: false, reason: `PR #${num} commits changed while paginating file list.` }
      }
    }
    catch {
      return { rawFiles: collected, complete: false, reason: `Could not parse PR #${num} commit verification.` }
    }

    if (truncatedAtMaxPages) {
      return { rawFiles: collected, complete: false, reason: `PR #${num} exceeds GitHub file pagination limit (${MAX_PR_FILES_PAGES * PR_FILES_PAGE_SIZE} files).` }
    }
    if (expectedCount !== undefined && collected.length < expectedCount) {
      return { rawFiles: collected, complete: false, reason: `PR #${num} file list returned ${collected.length} of ${expectedCount} changed files.` }
    }
    return { rawFiles: collected, complete: true }
  }

  if (prNumber !== undefined) {
    options.onProgress?.(`Reading pull request #${prNumber} from GitHub.`)
    if (!repository) {
      const detected = await detectOriginRepository(execFn, cwd)
      repository = detected?.repository
      githubHostname ??= detected?.hostname
      githubLogin = readGitHubCliLogin(githubHostname, false)
    }
    if (!repository) {
      return err({
        _tag: 'Configuration',
        message: `Cannot determine owner/repo for PR #${prNumber}. Pass a GitHub PR URL, or run inside a git repo with an origin remote.`,
      })
    }

    const prMetaRes = await safeExec(execFn, 'gh', ghApiArgs(`repos/${repository}/pulls/${prNumber}`, githubHostname), { cwd })
    if (prMetaRes._tag === 'Err')
      return err(explainPullRequestReadFailure(prMetaRes.error, repository, prNumber))
    if (prMetaRes.value.exitCode !== 0) {
      const detail = (prMetaRes.value.stderr || prMetaRes.value.stdout).trim() || `exit code ${prMetaRes.value.exitCode}`
      if (githubLogin.unusedToken && /gh auth login|HTTP 401/.test(detail)) {
        return err({
          _tag: 'Authorization',
          message: `${githubLogin.unusedToken} does not say which server it is for. Only if ${githubHostname} is your GitHub server, run this, then try again. Your token then goes there:\n  export GH_HOST=${githubHostname}`,
        })
      }
      return err(explainPullRequestReadFailure({ _tag: 'Permanent', message: detail }, repository, prNumber))
    }
    let parsedMeta: unknown
    try {
      parsedMeta = JSON.parse(prMetaRes.value.stdout)
    }
    catch {
      return err({ _tag: 'Permanent', message: `gh api returned invalid JSON for PR #${prNumber}.` })
    }
    const prObj = githubObject(parsedMeta)
    const baseObj = githubObject(prObj?.base)
    const headObj = githubObject(prObj?.head)
    prTitle = typeof prObj?.title === 'string' ? prObj.title : undefined
    prBody = typeof prObj?.body === 'string' ? prObj.body : undefined
    const expectedChangedFiles = typeof prObj?.changed_files === 'number'
      && Number.isSafeInteger(prObj.changed_files)
      && prObj.changed_files >= 0
      ? prObj.changed_files
      : undefined
    const prBaseRef = typeof baseObj?.ref === 'string' ? baseObj.ref.trim() : ''
    if (!prBaseRef) {
      return err({
        _tag: 'Permanent',
        message: `PR #${prNumber} did not return a valid base branch ref.`,
      })
    }
    // Always use the PR's actual target branch ref from GitHub for CI requirements and metadata.
    baseRef = prBaseRef
    isFork = derivePullRequestIsFork(prObj, repository)
    change = readPullRequestChange(prObj)
    prDraft = prObj?.draft === true
    prHasMergeConflicts = typeof prObj?.mergeable_state === 'string'
      && prObj.mergeable_state.trim().toLowerCase() === 'dirty'
    const rawInitialMergeSha = typeof prObj?.merge_commit_sha === 'string' ? prObj.merge_commit_sha.trim() : ''
    mergeCommitSha = COMMIT_SHA_40_PATTERN.test(rawInitialMergeSha) ? rawInitialMergeSha : undefined
    baseSha = typeof baseObj?.sha === 'string' ? baseObj.sha.trim() : undefined
    headSha = typeof headObj?.sha === 'string' ? headObj.sha.trim() : undefined
    if (!baseSha || !COMMIT_SHA_40_PATTERN.test(baseSha) || !headSha || !COMMIT_SHA_40_PATTERN.test(headSha)) {
      return err({
        _tag: 'Permanent',
        message: `PR #${prNumber} did not return valid 40-char base and head commit SHAs.`,
      })
    }

    // Fetch pinned file list (with previous_filename & binary flags) and pinned diff for exact baseSha...headSha.
    const comparePath = `repos/${repository}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`
    const [compareJsonRes, compareDiffRes] = await Promise.all([
      safeExec(execFn, 'gh', ghApiArgs(comparePath, githubHostname), { cwd, maxOutputChars: MAX_CHANGE_CHARS }),
      readPatchViaGh(execFn, cwd, comparePath, githubHostname),
    ])
    if (compareJsonRes._tag === 'Err')
      return compareJsonRes
    if (compareJsonRes.value.exitCode !== 0) {
      const detail = (compareJsonRes.value.stderr || compareJsonRes.value.stdout).trim() || `exit code ${compareJsonRes.value.exitCode}`
      return err({ _tag: 'Permanent', message: `Failed to fetch pinned PR #${prNumber} compare metadata: ${detail}` })
    }
    if (compareDiffRes._tag === 'Err')
      return compareDiffRes
    if (compareDiffRes.value.exitCode !== 0) {
      const detail = (compareDiffRes.value.stderr || compareDiffRes.value.stdout).trim() || `exit code ${compareDiffRes.value.exitCode}`
      return err({ _tag: 'Permanent', message: `Failed to fetch pinned PR #${prNumber} diff: ${detail}` })
    }

    if (isOutputTruncated(compareJsonRes.value, MAX_CHANGE_CHARS))
      coverageGaps.push('GitHub\'s list of changed files was too long to read in full.')
    if (isOutputTruncated(compareDiffRes.value, MAX_CHANGE_CHARS))
      coverageGaps.push(TOO_LONG_TO_READ)

    let compareObj: Record<string, unknown> | null = null
    if (!isOutputTruncated(compareJsonRes.value, MAX_CHANGE_CHARS)) {
      try {
        compareObj = githubObject(JSON.parse(compareJsonRes.value.stdout))
      }
      catch {
        return err({ _tag: 'Permanent', message: `gh api compare returned invalid JSON for PR #${prNumber}.` })
      }
    }

    let rawFiles: unknown[] = Array.isArray(compareObj?.files) ? compareObj.files : []
    const compareMayBeTruncated = !Array.isArray(compareObj?.files)
      || rawFiles.length >= GITHUB_COMPARE_MAX_FILES
      || (expectedChangedFiles !== undefined && rawFiles.length < expectedChangedFiles)

    if (compareMayBeTruncated) {
      const paged = await fetchCompletePrFilesViaGh(repository, prNumber, baseSha, headSha, expectedChangedFiles)
      if (paged.rawFiles.length > rawFiles.length)
        rawFiles = paged.rawFiles
      if (!paged.complete)
        coverageGaps.push(paged.reason ?? `PR #${prNumber} file list is incomplete.`)
    }

    files = mapGitHubPullRequestFiles(rawFiles)
    diffText = compareDiffRes.value.stdout
    hasBinaryFiles = hasGitHubPullRequestBinaryFile(rawFiles)
      || /^(?:Binary files .+ differ|GIT binary patch)$/m.test(diffText)
    targetLabel = `${repository}#${prNumber}`
    pullRequestUrl = `https://${githubHostname ?? (process.env.GH_HOST?.trim() || 'github.com')}/${repository}.git`
    judgeChecks = await fetchPrCiStatusViaGh(execFn, cwd, repository, baseRef, headSha, mergeCommitSha, githubHostname)
    readBaseFile = createGhCommitFileReader(execFn, cwd, repository, baseSha, githubHostname)
    policyBaseSha = baseSha
  }
  else {
    const detected = await detectOriginRepository(execFn, cwd)
    repository = detected?.repository
    githubHostname ??= detected?.hostname
    const resolvedBase = baseRef ?? await detectDefaultBaseRef(execFn, cwd)
    if (!resolvedBase)
      return err({ _tag: 'Configuration', message: formatNextStep(problem ?? (await hasCommit(execFn, cwd) ? NO_MAIN_BRANCH_STEP : NO_COMMIT_STEP)) })
    baseRef = resolvedBase

    const [left, operator, right, extra] = resolvedBase.split(/(\.{2,3})/)
    const isExplicitRange = operator !== undefined
    const baseSpec = left?.trim() || 'HEAD'
    const headSpec = right?.trim() || 'HEAD'
    if (baseSpec.startsWith('-') || headSpec.startsWith('-') || extra !== undefined)
      return err({ _tag: 'Configuration', message: 'Choose a Git ref or a single commit range.' })
    const headRes = await safeExec(execFn, 'git', ['rev-parse', '--verify', `${headSpec}^{commit}`], { cwd })
    if (headRes._tag === 'Err')
      return headRes
    headSha = headRes.value.stdout.trim()
    if (headRes.value.exitCode !== 0 || !COMMIT_SHA_40_PATTERN.test(headSha))
      return err({ _tag: 'Configuration', message: problem ? formatNextStep(problem) : `Cannot resolve review commit "${headSpec}".` })
    workspaceCommit = headSha
    change = await readLocalChange(readCommand, headSpec)
    const resolvedBaseShaRes = await safeExec(execFn, 'git', ['rev-parse', '--verify', `${baseSpec}^{commit}`], { cwd })
    if (resolvedBaseShaRes._tag === 'Err')
      return resolvedBaseShaRes
    if (resolvedBaseShaRes.value.exitCode !== 0 || !COMMIT_SHA_40_PATTERN.test(resolvedBaseShaRes.value.stdout.trim())) {
      return err({
        _tag: 'Configuration',
        message: `Cannot resolve base commit "${baseSpec}" in this git repository. Refusing to load policy from the working tree.`,
      })
    }
    policyBaseSha = resolvedBaseShaRes.value.stdout.trim()
    baseSha = policyBaseSha

    const diffRange = `${baseSha}${operator ?? '...'}${headSha}`

    const collectLocalDiff = async (rangeArg: string): Promise<Result<{ diff: string, files: PullRequestFile[], hasBinaryFiles: boolean, truncated: boolean }, TaskFailure>> => {
      const readChange = (args: readonly string[]) => safeExec(execFn, 'git', [...args, rangeArg], { cwd, maxOutputChars: MAX_CHANGE_CHARS })
      const diffRes = await readChange(GIT_DIFF_PATCH)
      if (diffRes._tag === 'Err')
        return diffRes
      if (diffRes.value.exitCode !== 0) {
        const detail = (diffRes.value.stderr || diffRes.value.stdout).trim() || `exit code ${diffRes.value.exitCode}`
        return err({ _tag: 'Configuration', message: `Failed to compute git diff for "${rangeArg}": ${detail}` })
      }
      const [numstatZRes, nameStatusZRes] = await Promise.all([
        readChange([...GIT_DIFF_NAMES, '--numstat', '-z']),
        readChange([...GIT_DIFF_NAMES, '--name-status', '-z']),
      ])
      const diffTruncated = isOutputTruncated(diffRes.value, MAX_CHANGE_CHARS)
      if (numstatZRes._tag === 'Ok' && numstatZRes.value.exitCode === 0) {
        const parsedFiles = parseGitDiffFilesZ(
          numstatZRes.value.stdout,
          nameStatusZRes._tag === 'Ok' && nameStatusZRes.value.exitCode === 0 ? nameStatusZRes.value.stdout : undefined,
        )
        const truncated = diffTruncated
          || isOutputTruncated(numstatZRes.value, MAX_CHANGE_CHARS)
          || (nameStatusZRes._tag === 'Ok' && isOutputTruncated(nameStatusZRes.value, MAX_CHANGE_CHARS))
        return ok({ diff: diffRes.value.stdout, files: parsedFiles.files, hasBinaryFiles: parsedFiles.hasBinaryFiles, truncated })
      }
      const plainNumstatRes = await readChange([...GIT_DIFF_NAMES, '--numstat'])
      const fallbackFiles = plainNumstatRes._tag === 'Ok' && plainNumstatRes.value.exitCode === 0
        ? parseGitNumstat(plainNumstatRes.value.stdout)
        : []
      const fallbackBinary = plainNumstatRes._tag === 'Ok' && /^-\t-\t/m.test(plainNumstatRes.value.stdout)
      const truncated = diffTruncated || (plainNumstatRes._tag === 'Ok' && isOutputTruncated(plainNumstatRes.value, MAX_CHANGE_CHARS))
      return ok({ diff: diffRes.value.stdout, files: fallbackFiles, hasBinaryFiles: fallbackBinary, truncated })
    }

    let collected = await collectLocalDiff(diffRange)
    if (collected._tag === 'Err' && resolvedBase && !isExplicitRange)
      collected = await collectLocalDiff(`${baseSha}..${headSha}`)
    if (collected._tag === 'Err')
      return collected

    diffText = collected.value.diff
    files = collected.value.files
    hasBinaryFiles = collected.value.hasBinaryFiles
    if (collected.value.truncated)
      coverageGaps.push(TOO_LONG_TO_READ)

    // If committed branch diff is empty, inspect unstaged + staged working tree diff against HEAD.
    if (diffText.trim().length === 0 && !isExplicitRange) {
      const wtCollected = await collectLocalDiff(headSha)
      if (wtCollected._tag === 'Err')
        return wtCollected
      if (wtCollected.value.diff.trim().length > 0) {
        workspaceCommit = undefined
        diffText = wtCollected.value.diff
        files = wtCollected.value.files
        hasBinaryFiles = wtCollected.value.hasBinaryFiles
        if (wtCollected.value.truncated)
          coverageGaps.push(TOO_LONG_TO_READ)
        if (headSha && COMMIT_SHA_40_PATTERN.test(headSha))
          baseSha = headSha
        targetLabel = 'working tree'
      }
    }

    if (!isExplicitRange)
      leftOut = await describeLeftOutWork(execFn, cwd, targetLabel === 'working tree' || diffText.trim().length === 0)
    if (!targetLabel)
      targetLabel = isExplicitRange ? resolvedBase : `${resolvedBase}..HEAD`
    hasBinaryFiles = hasBinaryFiles || /^(?:Binary files .+ differ|GIT binary patch)$/m.test(diffText)
    ciStatus = 'missing'
    // Always load `.pulld.yaml` and trusted rule files from the target base commit, even for working-tree diffs.
    readBaseFile = createGitCommitFileReader(execFn, cwd, policyBaseSha)
  }

  // Validate optional --preset (applied strictly as a default when base .pulld.yaml omits `preset`,
  // preserving every explicit base-branch policy requirement).
  let defaultPreset: PresetBucket | undefined
  if (options.preset) {
    const trimmedPreset = options.preset.trim()
    if (!isPresetBucket(trimmedPreset))
      return err({ _tag: 'Configuration', message: `Unsupported preset "${options.preset}". Use strict, balanced, frugal, or rapid.` })
    defaultPreset = trimmedPreset
  }

  const readPolicyFile = toPolicyFileReader(readBaseFile)
  const readPolicyLayer: PolicyFileReader = async (relativePath) => {
    const res = await readPolicyFile(relativePath)
    if (res._tag === 'Err' || !defaultPreset || relativePath !== '.pulld.yaml')
      return res
    if (res.value === null || res.value.trim().length === 0)
      return ok(`preset: ${defaultPreset}\n`)
    let parsed: unknown
    try {
      parsed = parseYaml(res.value)
    }
    catch {
      return res
    }
    if (!isPlainObject(parsed) || parsed.preset !== undefined)
      return res
    return ok(stringifyYaml({ preset: defaultPreset, ...parsed }))
  }

  // Load root + nested `.pulld.yaml` strictly from the pinned base commit SHA (never mutable working tree).
  const touchedPaths = files.flatMap(file => [file.path, ...(file.previousFilename ? [file.previousFilename] : [])])
  const configRes = await loadEffectiveRepoPulldConfigFromReader(touchedPaths, readPolicyLayer)
  if (configRes._tag === 'Err')
    return configRes
  const repoConfig = configRes.value
  if (judgeChecks)
    ({ status: ciStatus, checks } = judgeChecks(repoConfig.optionalChecks))
  const unknownSettings = describeUnknownSettings(repoConfig.unknownSettings)
  if (unknownSettings)
    options.onLog?.(`[pulld] Warning: ${unknownSettings}`)

  if (diffText.trim().length === 0) {
    return ok({
      status: 'no_changes',
      targetLabel,
      ...(repository ? { repository } : {}),
      ...(prNumber !== undefined ? { prNumber } : {}),
      ...(baseRef ? { baseRef } : {}),
      ...(baseSha ? { baseSha } : {}),
      ...(headSha ? { headSha } : {}),
      preset: repoConfig.policy.name,
      ciStatus,
      verdict: 'no_changes',
      ...(leftOut ? { reading: { leftOut } } : {}),
      summary: 'No changes to review.',
      findings: [],
      blockingCount: 0,
      followUpCount: 0,
      renderedMarkdown: '',
    })
  }

  const profilePath = options.profilePath ?? localProfilePath(env)
  const loaded = options.profile ? ok(options.profile) : await loadDaemonProfile(profilePath)
  if (loaded._tag === 'Err')
    return loaded
  const profile = loaded.value

  const floor = evaluateMergeRiskFloor(files, repoConfig.policy.mergeRisk, {
    ...(repoConfig.protectedPaths ? { extraProtectedPaths: repoConfig.protectedPaths } : {}),
    ...(repoConfig.policy.mergeRisk.ignorePaths ? { ignorePaths: repoConfig.policy.mergeRisk.ignorePaths } : {}),
    ...(hasBinaryFiles ? { hasBinaryFiles: true } : {}),
  })

  const rulesRes = await loadTrustedRuleContextFromReader(readBaseFile)
  if (rulesRes._tag === 'Err')
    return rulesRes
  const { rules, warnings } = rulesRes.value

  const effectiveEnvLicenseKey = options.licenseKey ?? env.PULLD_LICENSE_KEY
  const effectiveEnvLicensePublicKey = options.licensePublicKeyPem ?? env.PULLD_LICENSE_PUBLIC_KEY
  const privateDetails = [
    ...profile.privateDetails,
    cwd,
    ...(initialCwd !== cwd ? [initialCwd] : []),
    homedir(),
    ...(env.HOME?.trim() && env.HOME.trim() !== homedir() ? [env.HOME.trim()] : []),
    ...(effectiveEnvLicenseKey ? [effectiveEnvLicenseKey] : []),
    ...(repoConfig.licenseKey ? [repoConfig.licenseKey] : []),
    ...(profile.licenseKey ? [profile.licenseKey] : []),
    ...proxyLogins(env),
  ]

  // Strip credential/private-key diff hunks and redact secrets BEFORE building prompts or snapshots.
  const { sanitizedDiff, omittedPaths } = stripCredentialDiffHunks(diffText)
  const omittedPathSet = new Set(omittedPaths.map(p => p.replace(/\\/g, '/').replace(/^\.\//, '')))
  const credentialTouchedPaths = new Set<string>(omittedPaths)
  let unstrippedCredentialDetected = false
  for (const file of files) {
    const normPath = file.path.replace(/\\/g, '/').replace(/^\.\//, '')
    if (isSensitiveCredentialPath(normPath)) {
      credentialTouchedPaths.add(file.path)
      if (!omittedPathSet.has(normPath))
        unstrippedCredentialDetected = true
    }
    if (file.previousFilename) {
      const normPrev = file.previousFilename.replace(/\\/g, '/').replace(/^\.\//, '')
      if (isSensitiveCredentialPath(normPrev)) {
        credentialTouchedPaths.add(file.previousFilename)
        if (!omittedPathSet.has(normPrev))
          unstrippedCredentialDetected = true
      }
    }
  }
  const secretFilesLine = describeUnreadFiles([...credentialTouchedPaths], 'may hold a secret')
  if (secretFilesLine)
    coverageGaps.push(secretFilesLine)

  const wholeDiffText = unstrippedCredentialDetected && sanitizedDiff.trim().length > 0
    ? '# Diff omitted because credential hunk filtering could not isolate all changed credential files.\n'
    : omittedPaths.length > 0 && sanitizedDiff.trim().length === 0
      ? '# Credential file hunks omitted from review diff for security.\n'
      : sanitizedDiff
  const safePrTitle = prTitle !== undefined ? redactSecrets(prTitle, { privateDetails }) : undefined
  const safePrBody = prBody !== undefined ? redactSecrets(prBody, { privateDetails }) : undefined
  const safeTargetLabel = redactSecrets(targetLabel, { privateDetails })
  const safeRules = rules.map(rule => ({
    name: rule.name,
    content: redactSecrets(rule.content, { privateDetails }),
  }))

  // Credential files are gone before this step, so they cannot take the room of the code.
  const generatedFiles = prNumber === undefined && options.exec === undefined && policyBaseSha
    ? await readGeneratedMarks(cwd, policyBaseSha, files.map(file => file.path))
    : []
  const isGenerated = (path: string): boolean => generatedFiles.includes(path) || isGeneratedPath(path, repoConfig.policy.mergeRisk.ignorePaths)
  const reviewDiff = readReviewDiff(wholeDiffText, MAX_PATCH_CHARS, { ignorePaths: repoConfig.policy.mergeRisk.ignorePaths, generatedFiles })
  // A cut change ends inside its last file, and the files after that point are not in the diff at all.
  const isCut = diffText.length >= MAX_CHANGE_CHARS
  const cutFile = isCut ? splitDiffFiles(wholeDiffText).at(-1)?.path : undefined
  const inDiff = new Set(reviewDiff.files)
  const omittedFiles = readingOrder([
    ...files.map(file => file.path).filter(path => path === cutFile || (!inDiff.has(path) && !credentialTouchedPaths.has(path))),
    ...reviewDiff.omittedFiles,
  ], isGenerated)
  // One file at a time, so that a pattern never reaches the next file.
  const safeDiffText = splitDiffFiles(reviewDiff.diff)
    .map(({ section }) => redactSecrets(section, { privateDetails }))
    .join('')
  // Only what the reviewer gets takes time. Files that are left out, and generated files at the end, do not count.
  const linesToRead = splitDiffFiles(safeDiffText)
    .filter(({ path }) => path === undefined || !isGenerated(path))
    .reduce((total, { section }) => total + (section.match(/^(?:\+(?!\+\+ )|-(?!-- ))/gm)?.length ?? 0), 0)
  const builtFilesLine = describeUnreadFiles(reviewDiff.skippedFiles, reviewDiff.skippedFiles.every(isBuiltFile) ? 'built file' : 'generated file')
  const leftOutLine = reviewDiff.truncated || isCut
    ? describePartialReview({ reason: `The change is over ${MAX_PATCH_CHARS / 1024} KB`, omittedFiles })
    : omittedFiles.length > 0
      ? describePartialReview({ reason: 'The diff does not contain every changed file', omittedFiles })
      : undefined
  if (leftOutLine)
    coverageGaps.push(leftOutLine)

  const effectiveClassifierMode: ClassifierMode | undefined = repoConfig.classifierMode
    ?? (repoConfig.systemProfile !== undefined ? 'observe' : undefined)
  // The provider's own review finds more than our prompt. It cannot follow the repository's own review
  // instructions or fill in the risk classification that a repository can require.
  const usesOwnReview = repoConfig.reviewPrompt === undefined && effectiveClassifierMode !== 'enforce'
  const classifierInstruction = effectiveClassifierMode !== undefined
    ? buildFourAxisClassifierPrompt(repoConfig.systemProfile, { mode: effectiveClassifierMode })
    : undefined

  const isLocalBranchReview = prNumber === undefined
  const driverPrNumber = prNumber ?? LOCAL_BRANCH_SYNTHETIC_PR_NUMBER
  if (options.unsafeNoSandbox === true && isFork) {
    return err({
      _tag: 'Configuration',
      message: `Refusing --unsafe-no-sandbox for PR #${prNumber}: the change comes from a fork. Run the review again without the flag.`,
    })
  }
  const sandbox = detectLocalSandbox(options)
  if (sandbox._tag === 'Err')
    return err({ _tag: 'Configuration', message: formatCannotReview(sandbox.error) })

  const person = await readTrustedPerson(
    async path => readAccountId(await readCommand('gh', ghApiArgs(path, githubHostname))),
    profile,
    profilePath,
    change,
  )
  const platform = sandbox.value === 'bwrap' ? 'linux' : options.platform ?? process.platform
  const access = decideProviderAccess({ change, person, machine: readReviewMachine(env, sandbox.value, platform, options.unattended) })
  if (access.localModel._tag === 'Refused')
    return err({ _tag: 'Configuration', message: access.localModel.reason })

  const model = options.model ?? repoConfig.model
  const reviewCommand = [
    'npx pulldemon review',
    options.target ? quoteForShell(options.target) : (prNumber !== undefined && `--pr ${prNumber}`),
    options.baseRef && `--base ${quoteForShell(options.baseRef)}`,
    options.preset && `--preset ${quoteForShell(options.preset)}`,
    options.post && '--post',
  ].filter(Boolean).join(' ')
  // For the same review once more. Without the agent that the person chose, the code could go to another company.
  const sameReviewCommand = [
    reviewCommand,
    options.driver && `--driver ${options.driver}`,
    options.model && `--model ${quoteForShell(options.model)}`,
  ].filter(Boolean).join(' ')
  const { selection, notice } = await probeLocalReview({
    env,
    profile,
    access,
    platform,
    reviewCommand,
    sandboxed: sandbox.value !== 'none',
    needsOwnReview: usesOwnReview,
    ...(options.driver ? { requested: options.driver } : {}),
    ...(repoConfig.agent ? { repositoryAgent: repoConfig.agent } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(options.drivers ? { drivers: options.drivers } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    onProgress: options.onProgress,
  })
  if (selection._tag === 'Err')
    return err({ _tag: 'Configuration', message: formatCannotReview(selection.error) })
  const selectedDriver = selection.value
  const usesClaudeLogin = selectedDriver.id === 'claude' && sandbox.value !== 'none' && access.planLogin._tag === 'Allowed'
  const macLogin = usesClaudeLogin && platform === 'darwin' ? findMacLogin(env) : undefined
  const login = usesClaudeLogin && !macLogin ? findClaudeLogin(env, platform) : undefined
  const loginFile = login?._tag === 'Ok' ? login.value : undefined
  // On a Mac, Claude Code cannot renew a login inside the sandbox, so a refused login leads to a second try below.
  const renewsLogin = !options.drivers && selectedDriver.id === 'claude' && access.planLogin._tag === 'Allowed' && (platform !== 'darwin' || sandbox.value === 'none')
  // CLI agents read the scrubbed workspace patch. The HTTP driver appends it to the request.
  // Our own comment on the pull request is the only memory. Without it, a review still runs.
  const readBefore = prNumber !== undefined && repository && !signal?.aborted
    ? await readReviewComment({ exec: execFn, cwd, repository, ...(githubHostname ? { hostname: githubHostname } : {}), prNumber })
    : ok(undefined)
  const commentBefore = readBefore._tag === 'Ok' ? readBefore.value : undefined
  const renames = readRenames(files, wholeDiffText)
  /** This route opens no threads, so our comment is all that we remember. */
  const recall = (comment: string | undefined) => recallProblems({ review: readFinishedReview(comment ?? ''), threads: undefined, trustOptions: {}, renames })
  const toCheck = openProblems(recall(commentBefore).problems)

  // Problems of other reviewers cost plan time on every review, so a person turns this on.
  const goneBefore = readFinishedReview(commentBefore ?? '')?.followed ?? []
  let others: ThreadsToCheck | undefined
  let followFailed = false
  if (options.followProblems && prNumber !== undefined && repository && !signal?.aborted) {
    await (options.collectThreads ?? collectPullThreads)(`https://${githubHostname ?? 'github.com'}/${repository}/pull/${prNumber}`)
      .then(({ author, threads }) => { others = threadsToCheck(threads, author, goneBefore) })
      .catch((error: unknown) => {
        followFailed = true
        warnings.push(`${FOLLOW_FAILED} ${redactSecrets(error instanceof Error ? error.message : String(error), { privateDetails })}`)
      })
  }

  const reviewPrompt = buildLocalReviewPrompt({
    targetLabel: safeTargetLabel,
    prNumber: driverPrNumber,
    ...(safePrTitle ? { prTitle: safePrTitle } : {}),
    ...(safePrBody ? { prBody: safePrBody } : {}),
    preset: repoConfig.policy.name,
    reviewers: repoConfig.policy.reviewers,
    ...(repoConfig.reviewPrompt ? { customPrompt: repoConfig.reviewPrompt } : {}),
    ...(classifierInstruction ? { classifierInstruction } : {}),
    floor,
    rules: safeRules,
    files,
  }) + (others?.threads.length ? `\n\n${FOLLOW_INSTRUCTION}` : '') + (toCheck.length > 0 ? `\n\nUse the exact summary from priorFindings in \`.pulld-context.json\` for any finding that is still open.\n${PRIOR_CHECK_INSTRUCTION}` : '')

  const effectiveModel = model ?? profile.models[selectedDriver.id]
  const repoParts = repository?.split('/') ?? ['local', 'workspace']
  const jobSpec: JobSpec = {
    id: `local-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    repo: {
      owner: repoParts[0] || 'local',
      name: repoParts[1] || 'workspace',
      headSha: headSha ?? '0000000000000000000000000000000000000000',
      ...(baseRef ? { baseRef } : {}),
      prNumber: driverPrNumber,
    },
    trigger: 'pr_review',
    // Always run local reviews as untrusted (read-only tools, zero MCPs, stripped workspace).
    trustTier: 'untrusted',
    prompt: reviewPrompt,
    backend: selectedDriver.id,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    allowedOutputs: ['post_review'],
    // The staged files hold only the rule files of the base commit.
    metadata: { instructionsFromBase: true },
    limits: { timeoutSec: reviewTimeLimit(linesToRead) },
  }

  const contextJson: JsonObject = {
    targetLabel: safeTargetLabel,
    ...(repository ? { repository } : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(baseSha ? { baseSha } : {}),
    ...(headSha ? { headSha } : {}),
    ...(safePrTitle ? { prTitle: safePrTitle } : {}),
    ...(isFork ? { isFork: true } : {}),
    ...(omittedPaths.length > 0 ? { omittedCredentialFiles: omittedPaths } : {}),
    preset: repoConfig.policy.name,
    diffFile: '.pulld-diff.patch',
    ...(toCheck.length > 0 ? { priorFindings: toCheck.map(problem => ({ ...priorFindingContext(problem), fingerprint: problem.id.slice(0, SHORT_ID_CHARS) })) } : {}),
    ...(others?.threads.length ? { otherReviewers: threadContext(others, text => redactSecrets(text, { privateDetails })) } : {}),
    ...(omittedFiles.length > 0 ? { diffOmittedFiles: omittedFiles } : {}),
    ...(reviewDiff.skippedFiles.length > 0 ? { diffSkippedFiles: reviewDiff.skippedFiles } : {}),
  }

  let snapshotArchive: Buffer | undefined
  let strippedEntries = 0
  let context: LocalReviewResult['context'] = 'diff_only'
  let missingFilesReason: string | undefined
  if (options.exec === undefined && selectedDriver.id !== 'http') {
    const trackedTempRoot = await mkdtemp(join(tmpdir(), 'pulld-local-tracked-'))
    const trackedStagingDir = join(trackedTempRoot, 'workspace')
    try {
      await mkdir(trackedStagingDir, { recursive: true })
      const staged = pullRequestUrl && headSha
        ? await stagePullRequestCommit({ cwd, url: pullRequestUrl, sha: headSha, gitDir: join(trackedTempRoot, 'commit.git'), stagingDir: trackedStagingDir, env: githubLogin.env, signal: options.signal })
        : workspaceCommit
          ? await stageCommit({ cwd, env: process.env }, trackedStagingDir, workspaceCommit, options.signal)
          : await stageTrackedLocalWorkspace({ cwd, stagingDir: trackedStagingDir })
      if (signal?.aborted)
        return stopped
      if (staged._tag === 'Ok') {
        for (const rule of safeRules)
          await writeFile(join(trackedStagingDir, rule.name), rule.content, 'utf8')
        const builtSnapshot = await buildStrippedSnapshot({
          workspaceDir: trackedStagingDir,
          contextJson,
          extraFiles: { '.pulld-diff.patch': safeDiffText },
        })
        // The sandbox checks each archive. Ask it now, because a refusal there would end the review.
        const refused = builtSnapshot._tag === 'Ok' && await isArchiveRefused(trackedTempRoot, builtSnapshot.value.archive)
        if (builtSnapshot._tag === 'Ok' && !refused) {
          const touchedSet = new Set(touchedPaths.map(p => p.replace(/\\/g, '/').replace(/^\.\//, '')))
          const strippedSecrets = describeUnreadFiles(builtSnapshot.value.strippedFiles.filter(path =>
            touchedSet.has(path) && isSensitiveCredentialPath(path) && !credentialTouchedPaths.has(path)), 'may hold a secret')
          if (strippedSecrets)
            coverageGaps.push(strippedSecrets)
          strippedEntries = builtSnapshot.value.strippedFiles.length
          snapshotArchive = builtSnapshot.value.archive
          context = workspaceCommit || !isLocalBranchReview ? 'commit' : 'working_tree'
        }
        else {
          missingFilesReason = builtSnapshot._tag === 'Err' && builtSnapshot.error._tag === 'Capacity'
            ? `The files of the repository are over ${MAX_SNAPSHOT_BYTES / 1024 / 1024} MB when packed.`
            : 'The files of the repository do not fit in the sandbox.'
        }
      }
      else {
        missingFilesReason = redactSecrets(staged.error.message, { privateDetails })
      }
    }
    finally {
      // A stopped download can still write for a moment.
      await rm(trackedTempRoot, { recursive: true, force: true, maxRetries: 3 }).catch(() => {
        warnings.push(`Could not delete the temporary copy of the repository at ${trackedTempRoot}.`)
      })
    }
  }
  if (signal?.aborted)
    return stopped
  if (missingFilesReason)
    warnings.push(`${DIFF_ONLY_REASON} ${missingFilesReason}`)
  if (!snapshotArchive) {
    const minimal = await packMinimalStrippedArchive({ contextJson, diffText: safeDiffText, rules: safeRules })
    if (minimal._tag === 'Err')
      return minimal
    snapshotArchive = minimal.value
  }

  const sandboxes: PreparedSandbox[] = []

  const abortController = new AbortController()
  const effectiveSignal = options.signal
    ? AbortSignal.any([options.signal, abortController.signal])
    : abortController.signal

  const sanitizeFindings = (rawFindings: readonly ReviewFindingProposal[]): ReviewFindingProposal[] =>
    rawFindings.map(finding => ({
      ...finding,
      summary: neutralizeGitHubMarkdown(finding.summary, { mode: 'pr-body', repository }),
      proof: neutralizeGitHubMarkdown(finding.proof, { mode: finding.fix ? 'comment' : 'pr-body', repository }),
      ...(finding.fix !== undefined ? { fix: neutralizeGitHubMarkdown(finding.fix, { mode: 'pr-body', repository }) } : {}),
      // A pull request comment also holds an encoded copy, which no later step can clean.
      ...((options.post || prNumber !== undefined) && finding.path ? { path: redactSecrets(finding.path, { privateDetails }) } : {}),
    }))

  const ownReview = usesOwnReview ? selectedDriver.review : undefined

  const runPass = async (job: JobSpec, round: number, { kind = 'review', files: turnFiles = {}, ...turn }: Partial<Pick<DriverRunContext, 'model' | 'systemPrompt'>> & { kind?: 'review' | 'security' | 'earlier problems', files?: Record<string, string> } = {}): Promise<Result<ReviewTurn>> => {
    let tracker: ReviewTracker | undefined
    const freshContext = async (): Promise<Result<DriverRunContext>> => {
      if (signal?.aborted)
        return stopped
      const prepared = await prepareJobSandbox({
        job,
        profile: { ...profile, mcps: {}, repoMcps: {} },
        snapshotArchive,
        sandboxBackend: sandbox.value,
        requireSandbox: options.unsafeNoSandbox !== true,
        ...(loginFile ? { loginFile } : {}),
        ...(macLogin ? { macLogin } : {}),
      })
      if (prepared._tag === 'Err')
        return prepared
      sandboxes.push(prepared.value)
      await stripSensitiveCredentialFilesFromDir(prepared.value.workspaceDir)
      for (const [name, text] of Object.entries(turnFiles))
        await writeFile(join(prepared.value.workspaceDir, name), text, 'utf8')
      if (!prepared.value.paths.wrapCommand && options.unsafeNoSandbox !== true) {
        return err({
          _tag: 'Configuration',
          message: 'The sandbox did not provide a local review command wrapper.',
        })
      }
      return ok({
        job,
        trustTier: 'untrusted',
        round,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        // The first prompt can ask for a classification, so it must also show its shape. The security turn asks for none.
        systemPrompt: buildDriverSystemPrompt(job, undefined, round === 1 && effectiveClassifierMode ? { classifierMode: effectiveClassifierMode } : {}),
        userPrompt: job.prompt,
        ...turn,
        sandbox: prepared.value.paths,
        signal: effectiveSignal,
        allowPartialReview: true,
        onEvent: (event) => {
          if (event.type !== 'agent.log')
            return
          if (event.stream === 'tool')
            tracker?.onLook()
          options.onLog?.(redactSecrets(`[pulld] ${event.stream}: ${event.summary}`, { privateDetails }))
        },
      })
    }
    const provider = PROVIDER_LABELS[selectedDriver.id]
    const driver = round === 1 && ownReview ? { ...selectedDriver, run: ownReview } : selectedDriver
    const renewLogin = (): Promise<void> => renewClaudeLogin({ env, signal: effectiveSignal, onProgress: options.onProgress })
    // The question for the login renewed it just before the first turn.
    let isRenewed = round === 1
    const attempt = async (): Promise<Result<ReviewTurn>> => {
      // A stop during a renewal would sign the person out, so do it before the review and not inside it.
      if (renewsLogin && !isRenewed)
        await renewLogin()
      isRenewed = false
      const initial = await freshContext()
      if (initial._tag === 'Err')
        return initial
      // Both lines come here, so that a stopped review prints nothing about a turn that never ran.
      if (!tracker && round === 1 && notice)
        options.onNotice?.(notice)
      tracker ??= trackReview({ provider, changedFiles: files.length, limitSec: job.limits.timeoutSec, turn: kind, onProgress: options.onProgress })
      effectiveSignal.addEventListener('abort', tracker.stop, { once: true })
      const findClash = loginFile ? watchClaudeLogin(loginFile) : undefined
      return runReviewTurn(driver, initial.value, driverPrNumber, { localBranch: isLocalBranchReview, freshContext }).finally(() => {
        const clash = findClash?.()
        if (clash)
          warnings.push(clash)
      })
    }
    const first = await attempt()
    // A token does not change on its own, so trying it again cannot help.
    const canHaveNewLogin = loginFile !== undefined || macLogin === 'keychain'
    let result = first
    if (canHaveNewLogin && first._tag === 'Err' && first.error._tag === 'Authorization' && !effectiveSignal.aborted) {
      if (macLogin === 'keychain')
        await renewLogin()
      // Claude on the host can replace the login during a review. A second sandbox picks up the new one.
      result = await attempt()
    }
    tracker?.stop()
    if (result._tag === 'Ok')
      return result
    // This can hold text of the agent, which can repeat a key from the code.
    const message = redactSecrets(result.error.message, { privateDetails })
    if (!result.error.outOfTime)
      return err({ ...result.error, message })
    const notes = message.replace(/^\w+ turn timed out\./, '').trim()
    const progress = tracker?.progress()
    return err({ ...result.error, message: [
      `Time ran out after ${job.limits.timeoutSec / 60} minutes, before ${provider} listed any problem.${progress ? ` It ${progress.toLowerCase()}.` : ''}`,
      `Try again, or review a smaller change:\n  ${sameReviewCommand}`,
      'No files changed.',
      notes,
    ].filter(Boolean).join('\n\n') })
  }

  // The two reviews are merged by title later, so take the mark from each of them first.
  const unreadReasons: string[] = []
  const readReview = (raw: ReviewTurn['review']): ReviewTurn['review'] => {
    const { review, reason } = takePartialMark(scrubProposal(raw, { privateDetails }) as ReviewTurn['review'])
    if (reason) {
      unreadReasons.push(neutralizeGitHubMarkdown(reason, { mode: 'pr-body', repository }))
      options.onLog?.(`[pulld] Partial review: ${reason}`)
    }
    return review
  }

  let scrubbedProposal: ReviewTurn['review']
  let usage: Usage | undefined
  let securityPassResult: Result<ReviewTurn> | undefined
  let securityPassDecision: ReturnType<typeof shouldRunDedicatedSecurityPass> | undefined
  let securityPassIncompleteReason: string | undefined
  /** What a reviewer said about earlier problems. Missing when nobody answered, which is not the same as "cannot tell". */
  let answers: { priorChecks: PriorCheck[], threadChecks: ThreadCheck[] } | undefined
  let securityCheckSkipped = false
  let firstReads: readonly string[] | undefined

  try {
    const turnResult = await runPass(jobSpec, 1)
    if (turnResult._tag === 'Err') {
      const refused = macLogin === 'token'
        ? { cause: 'Claude did not accept the token in CLAUDE_CODE_OAUTH_TOKEN.', step: 'Make a new one and set it, then try again:\n  claude setup-token' }
        : loginFile || macLogin
          ? { cause: 'Claude did not accept your login.', step: 'Run this, then try again:\n  claude auth login' }
          : selectedDriver.id === 'codex' && providerCredential('codex', env, sandbox.value !== 'none') === 'chatGptLogin'
            ? { cause: 'Codex did not accept your login.', step: 'Run this, then try again:\n  codex login' }
            : undefined
      if (turnResult.error._tag === 'Authorization' && refused) {
        return err({
          _tag: 'Authorization',
          message: `The review stopped. ${refused.cause}\n\n${refused.step}\n\nNo files changed.`,
        })
      }
      if (turnResult.error._tag === 'Authorization' && sandboxes.at(-1)?.paths.wrapCommand) {
        return err({
          _tag: 'Authorization',
          message: `${turnResult.error.message} Sandboxed local reviews keep host CLI credential files outside the sandbox.`,
        })
      }
      return turnResult
    }
    scrubbedProposal = readReview(turnResult.value.review)
    firstReads = turnResult.value.patchReads
    usage = turnResult.value.usage
    const securityCheck = shouldRunDedicatedSecurityPass({
      reviewers: repoConfig.policy.reviewers,
      files,
      floor,
      isAutoMergeCandidate: false,
      ...(isFork ? { isExternalFork: true } : {}),
      ...(repoConfig.protectedPaths ? { protectedPaths: repoConfig.protectedPaths } : {}),
      ...(repoConfig.systemProfile ? { systemProfile: repoConfig.systemProfile } : {}),
    })
    if (hasBlockingReviewOutcome([scrubbedProposal])) {
      securityCheckSkipped = securityCheck._tag === 'Run'
    }
    else {
      securityPassDecision = securityCheck
      if (securityPassDecision._tag === 'Run') {
        // A first turn that ended too early is partial already. A second one would meet the same limit.
        const endedEarly = unreadReasons.some(isEarlyEnd)
        if (endedEarly)
          unreadReasons.push('The security review did not start.')
        if (options.dedicatedSecurityPass === false || endedEarly) {
          securityPassIncompleteReason = `Dedicated security pass required (${securityPassDecision.reasons.join(', ')}) was skipped.`
        }
        else {
          const secPrompt = [
            securityPassDecision.prompt,
            '',
            `Emit exactly one structured \`post_review\` proposal inside a \`pulld-proposals\` JSON fence with "prNumber": ${driverPrNumber}, "event": "COMMENT" | "APPROVE" | "REQUEST_CHANGES", and "findings": [...] (empty array if no concrete security vulnerability exists).`,
          ].join('\n')
          const secJob: JobSpec = {
            ...jobSpec,
            id: `${jobSpec.id}-sec`,
            prompt: secPrompt,
          }
          securityPassResult = await runPass(secJob, 2, { kind: 'security' })
          usage = mergeUsage(usage, securityPassResult._tag === 'Ok' ? securityPassResult.value.usage : securityPassResult.error.usage)
        }
      }
    }
    let answer = ownReview ? undefined : scrubbedProposal
    const found = sanitizeFindings(scrubbedProposal.findings ?? [])
    const questions = { prNumber: driverPrNumber, own: toCheck.length > 0, others: Boolean(others?.threads.length), found: found.length > 0 }
    // "Gone" needs the whole files and a whole review, so do not pay for a question that nobody can answer.
    if (ownReview && (questions.own || questions.others) && coverageGaps.length === 0 && unreadReasons.length === 0 && context !== 'diff_only' && !signal?.aborted
      && !securityPassIncompleteReason && securityPassResult?._tag !== 'Err') {
      const model = effectiveModel ?? PROVIDER_TIER_MODELS[selectedDriver.id].standard
      const earlierCheck = await runPass(
        { ...jobSpec, id: `${jobSpec.id}-earlier`, prompt: earlierCheckPrompt(questions) },
        2,
        {
          kind: 'earlier problems',
          systemPrompt: EARLIER_CHECK_SYSTEM_PROMPT,
          ...(model ? { model } : {}),
          ...(questions.own && questions.found ? { files: { [NEW_FINDINGS_FILE]: JSON.stringify(newFindingsContext(found), null, 2) } } : {}),
        },
      )
      usage = mergeUsage(usage, earlierCheck._tag === 'Ok' ? earlierCheck.value.usage : earlierCheck.error.usage)
      // The review itself is finished and paid for. Keep it, and trust no answer with a gap.
      const read = earlierCheck._tag === 'Ok' ? takePartialMark(scrubProposal(earlierCheck.value.review, { privateDetails }) as ReviewTurn['review']) : undefined
      const failure = earlierCheck._tag === 'Err' ? earlierCheck.error.message : read?.reason
      if (failure)
        warnings.push(`The earlier problems were not checked. ${redactSecrets(failure, { privateDetails })}`)
      else
        answer = read?.review
    }
    if (answer) {
      const { priorChecks = [], threadChecks = [] } = answer
      const read = (path: string) => readSafeWorkspaceTextFile(sandboxes.at(-1)!.paths.workspaceDir, path)
      answers = {
        priorChecks: await confirmLines(priorChecks, id => toCheck.find(problem => problem.id.startsWith(id))?.path, read),
        threadChecks: await confirmLines(threadChecks, id => others?.threads.find(thread => thread.id === id)?.path, read),
      }
    }
  }
  finally {
    for (const prepared of sandboxes) {
      await prepared.cleanup().catch((error: unknown) => {
        options.onLog?.(`[pulld] Review sandbox cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
  }

  // A person who stopped the review does not want its comment.
  if (signal?.aborted)
    return stopped

  let unprovenRead: string | undefined
  if (safeDiffText.length > LARGE_DIFF_CHARS) {
    const read = checkPatchReads(safeDiffText, firstReads)
    const securityRead = securityPassResult?._tag === 'Ok' ? checkPatchReads(safeDiffText, securityPassResult.value.patchReads) : undefined
    if (!read.isWhole)
      unprovenRead = describeUnprovenRead('reviewer', read.unreadFiles)
    else if (securityRead?.isWhole === false)
      unprovenRead = describeUnprovenRead('security check', securityRead.unreadFiles)
    if (unprovenRead)
      coverageGaps.push(unprovenRead)
  }
  const changeDataIncompleteReason = coverageGaps.length > 0 ? coverageGaps.join(' ') : undefined

  let findings: ReviewFindingProposal[] = sanitizeFindings(scrubbedProposal.findings ?? [])
  let effectiveEvent: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' = scrubbedProposal.event

  if (securityPassDecision?._tag === 'Run' && !securityPassIncompleteReason) {
    if (!securityPassResult || securityPassResult._tag === 'Err') {
      const failure = securityPassResult?.error
      const provider = PROVIDER_LABELS[selectedDriver.id]
      const cause = failure?.outOfTime
        ? 'Time ran out'
        : failure?._tag === 'Capacity'
          ? 'A usage limit was reached'
          : failure?._tag === 'Authorization'
            ? 'The login ended'
            : failure?._tag === 'Transient' || /^API Error|too long/i.test(failure?.message ?? '') ? `${provider.charAt(0).toUpperCase()}${provider.slice(1)} had an error` : 'The answer was not complete'
      // Part of the review is missing, so say that before anything else, also for a file that is always sensitive.
      unreadReasons.push(`The security review did not finish. ${cause}.`)
    }
    else {
      const scrubbedSec = readReview(securityPassResult.value.review)
      const secFindings = sanitizeFindings(scrubbedSec.findings ?? [])
      findings = mergeFindingsPreferringStricter(findings, secFindings).findings
      if (scrubbedSec.event === 'REQUEST_CHANGES')
        effectiveEvent = 'REQUEST_CHANGES'
    }
  }
  const partial: PartialReview | undefined = unreadReasons.length > 0 ? { reason: [...new Set(unreadReasons)].join(' ') } : undefined
  // npx keeps no installed program that a person could update.
  const updateHint = !isResultUnconfirmed(unreadReasons)
    ? undefined
    : env.npm_command === 'exec'
      ? 'To use the newest Pulldemon, write npx pulldemon@latest in place of npx pulldemon.'
      : 'To update Pulldemon, run: npm install -g pulldemon@latest'

  const raised = findings
  const settle = (comment: string | undefined) => {
    const { problems, lostBlockers } = recall(comment)
    const { open, closed } = settleProblems({
      before: problems,
      raised,
      // A question without an answer is not a yes. Without a question, nobody looked.
      checks: toCheck.length > 0 ? answers?.priorChecks : undefined,
      ...(headSha ? { headSha } : {}),
      reviewedSha: extractReviewedSha(comment ?? ''),
      // The reviewer names the lines that stop a fault, so an answer counts also when nothing proves that it read all of a large change.
      partial: Boolean(partial) || Boolean(securityPassIncompleteReason) || coverageGaps.some(gap => gap !== unprovenRead),
      unread: [...reviewDiff.skippedFiles, ...omittedFiles],
    })
    return {
      open,
      closed: closed.map((problem) => {
        const line = problem.state === 'fixed' && problem.commit === headSha && answers?.priorChecks.find(check => problem.id.startsWith(check.id) && check.answer === 'gone')?.line
        return line ? { ...problem, proofLine: line } : problem
      }),
      lostBlockers,
    }
  }
  // Earlier problems that are still open count for the result, like new ones.
  const settledBefore = settle(commentBefore)
  findings = settledBefore.open.map(({ id: _id, unconfirmed: _unconfirmed, stillThere: _stillThere, ...finding }) => finding)
  const uncheckedBlocker = settledBefore.lostBlockers > 0 || settledBefore.closed.some(isUncheckedBlocker)

  const blockingCount = findings.filter(isBlockingFinding).length
  const followUpCount = findings.filter(isListedFollowUpFinding).length
  const advisoryRisk = hasAdvisoryFindingRisk(findings)
  const summaryNote = scrubbedProposal.body.trim()
    ? neutralizeGitHubMarkdown(scrubbedProposal.body.trim(), { mode: 'pr-body', repository })
    : ''

  // Evaluate repository classifier evidence gate (enforce requires structured classification).
  const reviewClassification = effectiveClassifierMode === 'enforce'
    ? scrubbedProposal.classification
    : (effectiveClassifierMode !== undefined
        ? resolveReviewClassification(scrubbedProposal.classification, scrubbedProposal.body)
        : undefined)
  let enforceIncompleteReason: string | undefined
  if (effectiveClassifierMode === 'enforce' && !reviewClassification)
    enforceIncompleteReason = 'Classifier enforce mode requires structured post_review classification.'

  const classifierDecision: ClassifierPolicyDecision | undefined = effectiveClassifierMode !== undefined && reviewClassification !== undefined
    ? evaluateClassifierPolicy({
        floor,
        classification: reviewClassification,
        mode: effectiveClassifierMode,
        ...(hasBinaryFiles ? { hasBinaryFiles: true } : {}),
        ...(prHasMergeConflicts ? { hasMergeConflicts: true } : {}),
        ...(changeDataIncompleteReason ? { binaryStatusUnknown: true } : {}),
        findings,
        hasExplicitFindings: scrubbedProposal.findings !== undefined,
        blockingCount,
        mergeRiskPolicy: repoConfig.policy.mergeRisk,
      })
    : undefined

  const effectiveRisk = classifierDecision ? classifierDecision.effectiveRisk : floor.risk
  const effectiveFloor: MergeRiskFloorResult = classifierDecision
    ? { ...floor, risk: effectiveRisk }
    : floor

  const resolvedValue = (
    scrubbedProposal.value !== undefined
    || scrubbedProposal.valueSignals !== undefined
    || scrubbedProposal.worth !== undefined
  )
    ? resolvePullRequestValue({
        ...(scrubbedProposal.value !== undefined ? { value: scrubbedProposal.value } : {}),
        ...(scrubbedProposal.valueSignals !== undefined ? { valueSignals: scrubbedProposal.valueSignals } : {}),
        ...(scrubbedProposal.worth !== undefined ? { worth: scrubbedProposal.worth } : {}),
        ...(scrubbedProposal.visionFit !== undefined ? { visionFit: scrubbedProposal.visionFit } : {}),
        ...(scrubbedProposal.scopeFit !== undefined ? { scopeFit: scrubbedProposal.scopeFit } : {}),
        blockingFindings: blockingCount,
        advisoryRisk,
      })
    : undefined

  const isHardReject = scrubbedProposal.worth === 0
    || scrubbedProposal.value === 0
    || (scrubbedProposal.value === undefined && scrubbedProposal.valueSignals !== undefined && resolvedValue?.rawValue === 0)
    || scrubbedProposal.visionFit === 'Misaligned'
    || scrubbedProposal.scopeFit === 'WrongPremise'

  const changesRequested = effectiveEvent === 'REQUEST_CHANGES'

  // Refresh live PR commit binding and CI requirements right before reporting Ready (and before --post).
  // `movedReason` says that this review no longer describes the pull request exactly.
  let movedReason: string | undefined
  let stalePrReason: string | undefined
  const hasNonCiBlocker = isHardReject
    || blockingCount > 0
    || changesRequested
    || effectiveRisk._tag === 'Sensitive'
    || floor.hasProtectedPaths
    || floor.hasSensitivePaths
    || Boolean(partial)
    || Boolean(enforceIncompleteReason)
    || Boolean(changeDataIncompleteReason)
    || Boolean(missingFilesReason)
    || Boolean(builtFilesLine)
    || Boolean(securityPassIncompleteReason)
    || hasBinaryFiles
    || effectiveRisk._tag === 'Reviewable'
    || advisoryRisk
    || isFork

  if (prNumber !== undefined && repository && headSha && baseSha && (options.post || !hasNonCiBlocker || checks?.state === 'running')) {
    const verifyPrRes = await safeExec(execFn, 'gh', ghApiArgs(`repos/${repository}/pulls/${prNumber}`, githubHostname), { cwd })
    movedReason = `Could not check PR #${prNumber} again after the review.`
    if (verifyPrRes._tag === 'Ok' && verifyPrRes.value.exitCode === 0) {
      let livePrObj: Record<string, unknown> | null = null
      try {
        livePrObj = githubObject(JSON.parse(verifyPrRes.value.stdout))
      }
      catch {
        // `movedReason` already says that the check failed.
      }
      if (livePrObj) {
        movedReason = undefined
        const liveHeadSha = typeof githubObject(livePrObj.head)?.sha === 'string'
          ? String(githubObject(livePrObj.head)?.sha).trim()
          : ''
        const liveBaseSha = typeof githubObject(livePrObj.base)?.sha === 'string'
          ? String(githubObject(livePrObj.base)?.sha).trim()
          : ''
        const liveBaseRef = typeof githubObject(livePrObj.base)?.ref === 'string'
          ? String(githubObject(livePrObj.base)?.ref).trim()
          : ''
        const rawLiveMergeSha = typeof livePrObj.merge_commit_sha === 'string'
          ? livePrObj.merge_commit_sha.trim()
          : ''
        const liveMergeSha = COMMIT_SHA_40_PATTERN.test(rawLiveMergeSha) ? rawLiveMergeSha : undefined
        const liveDraft = livePrObj.draft === true
        const liveHasMergeConflicts = typeof livePrObj.mergeable_state === 'string'
          && livePrObj.mergeable_state.trim().toLowerCase() === 'dirty'

        if (livePrObj.state !== 'open') {
          movedReason = `PR #${prNumber} is no longer open.`
        }
        else if (liveHeadSha.toLowerCase() !== headSha.toLowerCase()) {
          movedReason = `PR #${prNumber} head commit moved from ${headSha.slice(0, 7)} to ${liveHeadSha.slice(0, 7)} during review.`
        }
        else if (baseRef && liveBaseRef && liveBaseRef !== baseRef) {
          movedReason = `PR #${prNumber} base branch changed from ${baseRef} to ${liveBaseRef} during review.`
        }
        else if (liveBaseSha.toLowerCase() !== baseSha.toLowerCase()) {
          movedReason = `PR #${prNumber} base commit moved from ${baseSha.slice(0, 7)} to ${liveBaseSha.slice(0, 7)} during review.`
        }
        else if (mergeCommitSha && liveMergeSha?.toLowerCase() !== mergeCommitSha.toLowerCase()) {
          movedReason = `PR #${prNumber} test-merge commit moved from ${mergeCommitSha.slice(0, 7)} to ${liveMergeSha ? liveMergeSha.slice(0, 7) : 'unavailable'} during review.`
        }
        else {
          if (liveDraft || prDraft)
            stalePrReason = `PR #${prNumber} is still a draft.`
          else if (liveHasMergeConflicts || prHasMergeConflicts)
            stalePrReason = `PR #${prNumber} has merge conflicts.`
          if (!hasNonCiBlocker || checks?.state === 'running') {
            const ci = (await fetchPrCiStatusViaGh(execFn, cwd, repository, liveBaseRef || baseRef, liveHeadSha, liveMergeSha, githubHostname))(repoConfig.optionalChecks)
            checks = ci.checks
            // With another reason to hold the merge, this second look is only for the text.
            if (!hasNonCiBlocker)
              ciStatus = ci.status
          }
        }
      }
    }
  }
  stalePrReason ??= movedReason

  const assessment = assessPullRequest({
    changesRequested,
    worth: scrubbedProposal.worth ?? 3,
    ...(resolvedValue ? { value: resolvedValue.value } : {}),
    ...(scrubbedProposal.valueSignals ? { valueSignals: scrubbedProposal.valueSignals } : {}),
    ...(scrubbedProposal.visionFit ? { visionFit: scrubbedProposal.visionFit } : {}),
    ...(scrubbedProposal.scopeFit ? { scopeFit: scrubbedProposal.scopeFit } : {}),
    ...(isFork ? { isFork: true } : {}),
    ...(changeDataIncompleteReason ? { coverage: 'incomplete' } : {}),
    floor: effectiveFloor,
    findings,
    ciStatus,
    policy: repoConfig.policy,
  })

  // Derive ONE single gated riskFlag and verdict shared by terminal stdout and --post GitHub comment.
  let riskFlag: ReviewRiskFlag | undefined
  if (!isHardReject && blockingCount === 0 && !changesRequested) {
    if (partial) {
      riskFlag = updateHint
        ? { kind: 'review', label: 'result not confirmed', reason: 'Read what Claude said below.' }
        : { kind: 'review', label: 'partial review', reason: 'This review is partial. Run it again.' }
    }
    else if (uncheckedBlocker) {
      riskFlag = { kind: 'review', label: UNCHECKED_PROBLEM_LABEL, reason: 'An earlier problem was not checked on this commit.' }
    }
    else if (effectiveRisk._tag === 'Sensitive' || floor.hasProtectedPaths || floor.hasSensitivePaths) {
      const release = !isFork && !prHasMergeConflicts && !changeDataIncompleteReason && !enforceIncompleteReason && !stalePrReason
        && !securityPassIncompleteReason && findings.length === 0
        ? patchReleaseReviewFlag(floor, scrubbedProposal)
        : undefined
      riskFlag = release ?? {
        kind: 'delicate',
        label: floor.hasProtectedPaths ? 'protected paths' : 'sensitive changes',
        reason: (effectiveRisk._tag === 'Sensitive' ? effectiveRisk.reason : undefined)
          ?? floor.reasons[0]
          ?? 'Sensitive or protected paths require human review.',
      }
    }
    else if (enforceIncompleteReason) {
      riskFlag = {
        kind: 'review',
        label: 'review evidence incomplete',
        reason: enforceIncompleteReason,
      }
    }
    else if (changeDataIncompleteReason) {
      riskFlag = {
        kind: 'review',
        label: changeDataIncompleteReason === unprovenRead ? 'not read in full' : 'incomplete diff',
        reason: changeDataIncompleteReason,
      }
    }
    else if (missingFilesReason) {
      riskFlag = {
        kind: 'review',
        label: 'diff only',
        reason: DIFF_ONLY_REASON,
      }
    }
    else if (builtFilesLine) {
      riskFlag = {
        kind: 'review',
        label: 'file not read',
        reason: builtFilesLine,
      }
    }
    else if (securityPassIncompleteReason) {
      riskFlag = {
        kind: 'review',
        label: 'security review incomplete',
        reason: securityPassIncompleteReason,
      }
    }
    else if (hasBinaryFiles) {
      riskFlag = {
        kind: 'review',
        label: 'binary changes',
        reason: 'Binary changes require manual review.',
      }
    }
    else if (effectiveRisk._tag === 'Reviewable') {
      riskFlag = {
        kind: 'review',
        label: 'needs human review',
        reason: effectiveRisk.reason || floor.reasons[0] || 'Changes require human review.',
      }
    }
    else if (advisoryRisk) {
      riskFlag = {
        kind: 'review',
        label: 'advisory findings',
        reason: 'Advisory findings require human review before merge.',
      }
    }
    else if (isFork) {
      riskFlag = {
        kind: 'review',
        label: 'external fork',
        reason: 'External fork pull requests require human review before merge.',
      }
    }
    else if (stalePrReason) {
      riskFlag = {
        kind: 'review',
        label: 'PR updated during review',
        reason: stalePrReason,
      }
    }
    else if (ciStatus !== 'passing') {
      const ciReason = ciStatus === 'failing'
        ? 'CI checks failed on the reviewed commit.'
        : ciStatus === 'pending'
          ? 'CI checks are still pending on the reviewed commit.'
          : 'CI checks or required branch contexts are not verified for this diff.'
      riskFlag = {
        kind: 'review',
        label: ciStatus === 'failing' ? 'CI failing' : ciStatus === 'pending' ? 'CI pending' : 'CI unverified',
        reason: ciReason,
      }
    }
  }

  const verdict: LocalReviewResult['verdict'] = isHardReject
    ? 'dismiss'
    : blockingCount > 0 || changesRequested
      ? 'blocked'
      : riskFlag !== undefined
        ? 'review'
        : 'ready'

  const resolvedLicense = resolvePulldLicense({
    ...(effectiveEnvLicenseKey ? { envKey: effectiveEnvLicenseKey } : {}),
    ...(repoConfig.licenseKey ? { repoConfigKey: repoConfig.licenseKey } : {}),
    ...(profile.licenseKey ? { profileKey: profile.licenseKey } : {}),
    ...(effectiveEnvLicensePublicKey ? { envPublicKeyPem: effectiveEnvLicensePublicKey } : {}),
  })

  const warning = licenseWarning(resolvedLicense)
  const inputs = reviewContext({
    source: context === 'commit' ? 'Commit files' : context === 'working_tree' ? 'Tracked working tree' : 'Diff and rules only',
    head: headSha,
    base: policyBaseSha,
    files,
    rules: safeRules.map(rule => rule.name),
    policies: repoConfig.sourcePolicyFiles,
    limitations: [
      ...(changeDataIncompleteReason ? ['Partial change data'] : []),
      ...(credentialTouchedPaths.size ? [`Filtered paths · ${credentialTouchedPaths.size}`] : []),
      ...(strippedEntries ? [`Snapshot entries omitted · ${strippedEntries}`] : []),
    ],
  })
  // The line about a missing part of the answer names a security check that ended early.
  const gap = changeDataIncompleteReason
    ?? (enforceIncompleteReason ? 'The reviewer left out an answer that this repository requires' : undefined)
  const unread: ReviewReport['partial'] = gap === undefined ? undefined : { reason: gap, ...(gap === unprovenRead ? { isUnproven: true } : {}) }
  const security: ReviewReport['security'] = securityPassIncompleteReason && !partial && !unread ? { state: 'not run' } : undefined
  const agent = agentName(selectedDriver.id, effectiveModel)
  const branding = reviewBranding(resolvedLicense)
  const label = renderReviewLabel({ ...(agent ? { agent } : {}), brand: labelBrand(branding), footer: labelFooter(branding) })
  const incomplete: PartialReview | undefined = partial ?? unread ?? (security && { reason: 'The security check did not run' })
  const isCutShort = partial !== undefined || security !== undefined || (unread !== undefined && !unread.isUnproven)
  /** `comment` is what our comment says now. Another run may have changed it since this review began. */
  const compose = (comment: string | undefined) => {
    const settled = settle(comment)
    // A review that did not cover everything does not clear what blocked before.
    const previous = isCutShort && comment !== undefined ? readFinishedReview(comment) : undefined
    const notCleared = verdict === 'review' && blocksMerge(previous)
    const followed = others
      ? settleThreads(answers ? others : { ...others, threads: [] }, answers?.threadChecks, { known: goneBefore, ...(headSha ? { headSha } : {}), partial: isCutShort })
          .map(problem => ({ ...problem, problem: neutralizeGitHubMarkdown(redactSecrets(problem.problem, { privateDetails }), { mode: 'pr-body' }) }))
      : undefined
    const report = buildReviewReport({
      ...(repository ? { repository } : {}),
      ...(headSha ? { headSha } : {}),
      review: { ...scrubbedProposal, event: effectiveEvent, body: summaryNote },
      ...settled,
      files: files.length,
      diffText: sanitizedDiff,
      ...(ownReview ? { ownReview: true } : {}),
      ...(reviewDiff.skippedFiles.length > 0 ? { built: reviewDiff.skippedFiles } : {}),
      ...(unread ? { partial: unread } : {}),
      ...(security ? { security } : {}),
      ...(partial ? { lostAnswer: [...new Set(unreadReasons)] } : {}),
      ...(leftOut ? { leftOut } : {}),
      ...(notCleared ? { notCleared } : {}),
      ...(securityCheckSkipped ? { securityCheckSkipped } : {}),
      ...(context === 'diff_only' ? { linesOnly: true } : {}),
      ...(checks ? { checks } : {}),
      ...(safePrTitle ? { title: safePrTitle } : {}),
      ...(followed ? { followed, followedLeft: answers ? others!.left : 0 } : {}),
      ...(followFailed || (others?.threads.length && !answers) ? { followFailed: true } : {}),
      ...(movedReason ? { moved: movedReason } : prHasMergeConflicts ? { moved: 'This pull request has merge conflicts' } : {}),
    })
    const { header } = canonicalReview({
      ...(repository ? { repository } : {}),
      ...(headSha ? { headSha } : {}),
      ...(baseSha ? { reviewedBaseSha: baseSha } : {}),
      ...(baseRef ? { baseRef } : {}),
      prNumber: driverPrNumber,
      findings: settled.open,
      closedProblems: settled.closed,
      followed: followed ?? goneBefore,
      memory: {
        ...rememberChecks(report.checks?.state),
        ...(report.change ? { about: report.change } : {}),
        ...(headSha && !incomplete ? { full: { commit: headSha, since: 0 } } : {}),
      },
      ...(settled.lostBlockers > 0 ? { lostBlockers: settled.lostBlockers } : {}),
      ...(scrubbedProposal.worth !== undefined ? { worth: scrubbedProposal.worth } : {}),
      ...(resolvedValue ? { value: resolvedValue.value } : {}),
      ...(scrubbedProposal.valueSignals ? { valueSignals: scrubbedProposal.valueSignals } : {}),
      ...(scrubbedProposal.visionFit ? { visionFit: scrubbedProposal.visionFit } : {}),
      ...(scrubbedProposal.scopeFit ? { scopeFit: scrubbedProposal.scopeFit } : {}),
      ...(changesRequested ? { changesRequested: true } : {}),
      ...(riskFlag ? { riskFlag } : {}),
      scoreBreakdown: {
        risk: effectiveRisk._tag,
        riskReasons: effectiveFloor.reasons.map(reason => redactSecrets(reason, { privateDetails })),
      },
      ...(incomplete ? { partial: { ...incomplete, ...(notCleared ? { previousBlocked: extractEffectivePreviousHeadline(comment!) ?? 'Blocked', previousReview: previous! } : {}) } } : {}),
    })
    // The comment comes from a person's own account, so the label comes first. Nobody should think that they wrote it.
    const text = `${header}\n${renderReview(report, label, { labelFirst: true, room: GITHUB_BODY_LIMIT - header.length - 100, program: programName(branding) })}`
    return { report, notCleared, markdown: redactSecrets(text, { privateDetails }) }
  }
  const composedBefore = compose(commentBefore)
  const { report, markdown: renderedMarkdown } = composedBefore

  // The review is finished and paid for. A problem with the comment must never hide it.
  let posted: PublishedReviewComment | undefined
  let postError: string | undefined
  let keepsBlocker = false
  if (options.post && prNumber !== undefined && repository && headSha && baseRef) {
    const comment = {
      exec: execFn,
      cwd,
      repository,
      ...(githubHostname ? { hostname: githubHostname } : {}),
      prNumber,
      headSha,
      baseRef,
      body: (current: string | undefined) => {
        const composed = current === commentBefore ? composedBefore : compose(current)
        keepsBlocker = composed.notCleared
        return composed.markdown
      },
    }
    let published = await publishReviewComment(comment)
    if (published._tag === 'Err' && published.error._tag === 'Transient' && !signal?.aborted)
      published = await publishReviewComment(comment)
    if (published._tag === 'Ok') {
      posted = published.value
      if (keepsBlocker)
        warnings.push(NOT_CLEARED_LINE)
    }
    else {
      postError = signal?.aborted
        ? 'It was stopped before GitHub confirmed the comment.'
        : redactSecrets(published.error.message, { privateDetails })
    }
  }

  return ok({
    status: 'reviewed',
    reviewContext: inputs,
    context,
    targetLabel,
    ...(repository ? { repository } : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(baseSha ? { baseSha } : {}),
    ...(headSha ? { headSha } : {}),
    preset: repoConfig.policy.name,
    backend: selectedDriver.id,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    ciStatus,
    verdict,
    outcome: reviewOutcome(report),
    report,
    noTest: floor.testFiles === 0 && floor.prodFiles > 0,
    ...(riskFlag ? { riskFlag } : {}),
    ...(partial ? { partial } : {}),
    ...(securityCheckSkipped ? { securityCheckSkipped } : {}),
    summary: summaryNote,
    ...(scrubbedProposal.worth !== undefined ? { worth: scrubbedProposal.worth } : {}),
    ...(resolvedValue ? { value: resolvedValue.value } : {}),
    easeFloor: effectiveFloor.easeFloor,
    risk: effectiveRisk._tag,
    findings,
    blockingCount,
    followUpCount,
    ...(ownReview ? { ownReview: true as const } : {}),
    floor: effectiveFloor,
    assessment,
    ...(usage ? { usage } : {}),
    renderedMarkdown,
    ...(posted ? { postedUrl: posted.url, postAction: posted.action } : {}),
    ...(options.post && postError ? { postError } : {}),
    ...(posted && keepsBlocker ? { keepsBlocker } : {}),
    ...(warning ? { licenseWarning: warning } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(updateHint ? { updateHint } : {}),
    ...branding,
  })
}
